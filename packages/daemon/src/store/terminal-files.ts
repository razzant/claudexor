import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { validateRunFactsInvariants, type RunEvent } from "@claudexor/schema";
import { withPoolWriteSlot, hashJson } from "@claudexor/util";
import { parse as parseYaml } from "yaml";
import type { JobRecord } from "../job-record.js";
import {
  lstatOrNull,
  normalizedTerminalEvents,
  recoveredTerminalFacts,
} from "../terminal-authority.js";
import { runMutation } from "./mutation.js";
import { commandSummary } from "./command-rows.js";
import { publishTerminalFile, externalWriteFlags } from "./external-files.js";
import type { Obligations, ObligationRow } from "./obligations.js";
import { storedTerminal } from "./run-events.js";
import type { EngineStore } from "./store.js";

const receipt = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

/** What a terminal needs of its per-run log: nothing, its line appended, or a rewrite. */
function eventsRepair(
  bytes: Buffer,
  event: RunEvent,
  terminalSeq: number,
): null | "append" | Buffer {
  const normalized = Buffer.from(normalizedTerminalEvents(bytes, event, terminalSeq));
  if (bytes.equals(normalized)) return null;
  const added = Buffer.from(`${JSON.stringify(event)}\n`);
  return normalized.equals(Buffer.concat([bytes, added])) ? "append" : normalized;
}

async function appendTerminal(path: string, line: string) {
  const handle = await withPoolWriteSlot(undefined, () =>
    open(
      path,
      externalWriteFlags(constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT),
      0o600,
    ),
  );
  try {
    await withPoolWriteSlot(undefined, () => handle.writeFile(line + "\n"));
  } finally {
    await withPoolWriteSlot(undefined, () => handle.close());
  }
}

/** One publisher per run, shared across all partition views and recovery. */
export class SqlTerminalFiles {
  constructor(
    private readonly store: EngineStore,
    private readonly obligations: Obligations,
    private readonly io: {
      write?: typeof publishTerminalFile;
      append?: typeof appendTerminal;
    } = {},
  ) {}

  registerRecovery(
    owner: (pid: number) => { recoverDurableTerminal(id: string): Promise<JobRecord | null> },
  ): void {
    this.obligations.registerHandler("terminal_files", async ({ key, pid }) => {
      const row = this.store
        .prepare("SELECT id FROM command WHERE run_id=? AND pid=?")
        .get(key, pid) as { id: string } | undefined;
      if (!row || !(await owner(pid).recoverDurableTerminal(row.id)))
        throw new Error("terminal obligation has no canonical command/event");
      return "materialized" as const;
    });
  }

  /** Older writers could retire the files without clearing the repair error.
   * Only an interrupted command can still be waiting for publication. */
  recoverMissingObligations(): void {
    const rows = this.store
      .prepare(
        `SELECT c.run_id,c.pid FROM command c INDEXED BY command_list_state
      WHERE live=1 AND kind='product' AND state='interrupted'
      AND error IS NOT NULL AND run_id IS NOT NULL AND json_valid(CAST(error AS TEXT))
      AND json_extract(CAST(error AS TEXT),'$.errorCode')='terminal_recovery_required'
      AND EXISTS (SELECT 1 FROM run_terminal t WHERE t.run_id=c.run_id AND t.pid=c.pid)
      AND NOT EXISTS (SELECT 1 FROM effect_obligation WHERE kind='terminal_files' AND key=c.run_id)`,
      )
      .all() as Array<{ run_id: string; pid: number }>;
    for (const row of rows)
      runMutation(this.store, () =>
        this.obligations.create("terminal_files", row.run_id, row.pid, {}),
      );
  }

  pending(runIdOrCommandId: string): boolean {
    return !!this.store
      .prepare(
        "SELECT 1 FROM effect_obligation WHERE kind='terminal_files' AND key=coalesce((SELECT run_id FROM command WHERE id=?1),?1) AND state='pending'",
      )
      .get(runIdOrCommandId);
  }

  publish(runId: string, commit: (generation: number, event: RunEvent) => void): Promise<void> {
    return this.store.publishTerminal(runId, async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.materialize(runId, commit);
        } catch (error) {
          // A cleanup error after readiness cannot justify another event.
          if (!this.pending(runId)) return;
          if (attempt === 3) throw error;
        }
      }
    });
  }

  async materialize(runId: string, commit: (generation: number, event: RunEvent) => void) {
    const row = this.obligations.get("terminal_files", runId);
    if (row?.state !== "pending") return;
    const { event, dirs } = await this.writeFiles(row);
    let generation: number | undefined;
    for (const dir of dirs)
      generation = this.obligations.registerEffect("terminal_files", runId, dir);
    commit(generation ?? this.store.mark(), event);
  }

  private async writeFiles(row: ObligationRow) {
    const event = storedTerminal(this.store, row.key, row.pid);
    const raw = this.store
      .prepare("SELECT summary FROM command WHERE run_id=? AND pid=?")
      .get(row.key, row.pid) as { summary: Uint8Array } | undefined;
    if (!event || !raw) throw new Error("terminal obligation has no canonical command/event");
    const record = commandSummary(raw);
    const { facts, terminalSeq } = recoveredTerminalFacts(record, event);
    const root = record.runDir!;
    const finalDir = join(root, "final");
    for (const dir of [root, finalDir]) {
      const stat = await lstatOrNull(dir);
      // Retention may have reclaimed either directory. Publish SQL alone in that case.
      if (!stat) return { event, dirs: [] };
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("durable terminal run directory is not a canonical directory");
    }
    const factsPath = join(finalDir, "run_facts.yaml");
    const prior = await lstatOrNull(factsPath);
    const expected = receipt(facts);
    let matches = false;
    if (prior) {
      if (!prior.isFile() || prior.isSymbolicLink())
        throw new Error("durable terminal RunFacts receipt is not a regular file");
      const text = await readFile(factsPath, "utf8");
      matches = text === expected.toString("utf8");
      let value: unknown;
      try {
        value = parseYaml(text);
      } catch {
        value = undefined;
      }
      if (value !== undefined && hashJson(validateRunFactsInvariants(value)) !== hashJson(facts))
        throw new Error("durable terminal RunFacts receipt does not match SQL authority");
    }
    if (!matches)
      await (this.io.write ?? publishTerminalFile)(factsPath, {
        dir: finalDir,
        name: "run_facts.yaml",
        bytes: expected,
      });
    const eventsPath = join(root, "events.jsonl");
    const existing = await lstatOrNull(eventsPath);
    if (existing && (!existing.isFile() || existing.isSymbolicLink()))
      throw new Error("durable terminal event log is not a regular file");
    const bytes = existing ? await readFile(eventsPath) : Buffer.alloc(0);
    const repair = eventsRepair(bytes, event, terminalSeq);
    if (repair === "append")
      await (this.io.append ?? appendTerminal)(eventsPath, JSON.stringify(event));
    else if (repair)
      await (this.io.write ?? publishTerminalFile)(eventsPath, {
        dir: root,
        name: "events.jsonl",
        bytes: repair,
      });
    return { event, dirs: [finalDir, root] };
  }
}
