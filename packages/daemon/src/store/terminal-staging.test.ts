import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import {
  RunEvent,
  RunTelemetry,
  SCHEMA_VERSION,
  makeOutcomeFacts,
  requiredActionsFor,
  validateRunFactsInvariants,
} from "@claudexor/schema";
import { readArtifact, listArtifacts } from "../../../control-api/src/artifact-read.js";
import { orderedAppender, processTiming } from "@claudexor/util";
import { describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import { BlobFiles } from "./blob-files.js";
import { SqlCommandPruner } from "./command-prune.js";
import { SqlCommandStore } from "./commands.js";
import { MaintenanceController } from "./maintenance.js";
import { Obligations } from "./obligations.js";
import { setGlobalGenerationInTx } from "./generations.js";
import { createPartition } from "./partitions.js";
import { storedTerminal } from "./run-events.js";
import { EngineStore } from "./store.js";
import { SqlTerminalFiles } from "./terminal-files.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

/** The pool-side writes (the paths they opened, and a gate that holds their
 * data) and the whole-file reads. */
const pool = vi.hoisted(() => ({
  pauseRename: null as { target: string; gate: Promise<void> } | null,
  pauseLog: null as Promise<void> | null,
  hold: null as Promise<void> | null,
  held: [] as string[],
  wholeReads: [] as string[],
  renames: [] as [string, string][],
  renameError: "",
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
    pool.wholeReads.push(String(args[0]));
    if (String(args[0]).endsWith("events.jsonl") && pool.pauseLog) await pool.pauseLog;
    return actual.readFile(...args);
  }) as typeof actual.readFile;
  const open = async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    const write = handle.write.bind(handle) as (...input: unknown[]) => Promise<unknown>;
    return Object.assign(handle, {
      write: async (...input: unknown[]) => {
        if (pool.hold) {
          pool.held.push(String(args[0]));
          await pool.hold;
        }
        return write(...input);
      },
    });
  };
  const rename: typeof actual.rename = async (from, to) => {
    pool.renames.push([String(from), String(to)]);
    if (pool.pauseRename?.target === to) await pool.pauseRename.gate;
    if (pool.renameError) {
      const code = pool.renameError;
      pool.renameError = "";
      throw Object.assign(new Error(code), { code });
    }
    await actual.rename(from, to);
  };
  return { ...actual, open, readFile, rename, default: { ...actual, open, readFile, rename } };
});

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => (resolve = release));
  return { promise, resolve };
}

const TIME = "2026-11-02T00:00:00.000Z";
const dist = (file: string) => resolve(import.meta.dirname, "../../dist/store", file);
const cleanup: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  Object.assign(pool, {
    pauseRename: null,
    pauseLog: null,
    hold: null,
    held: [],
    wholeReads: [],
    renames: [],
    renameError: "",
  });
  for (const fn of cleanup.splice(0).reverse()) await fn();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

function facts(generatedAt = TIME) {
  const outcome = makeOutcomeFacts("failed", { reason: "harness_failed" });
  return validateRunFactsInvariants({
    schema_version: SCHEMA_VERSION,
    run_id: "run",
    task_id: "task",
    mode: "agent",
    outcome,
    deliverable: { present: false, kind: null, path: null, producer_attempt_id: null },
    participants: { planners: 0, attempts: [] },
    gates: {
      configured: false,
      required: 0,
      total: 0,
      executed: false,
      state: "not_configured",
      receipt_attempt_id: null,
    },
    review: { state: "not_run", blocker_ids: [], blockers: 0 },
    apply: { eligibility: null, operator_decision_present: false },
    required_actions: requiredActionsFor(outcome, false),
    generated_at: generatedAt,
  });
}
/** A legacy-shaped hook telemetry carrying the retired `run_facts` mirror: the
 * terminal-files owner ignores it, never staging or writing telemetry.yaml. */
function telemetry() {
  return RunTelemetry.parse({
    schema_version: SCHEMA_VERSION,
    run_id: "run",
    task_id: "task",
    mode: "agent",
    requested_access: "full",
    effective_access: "full",
    external_context_policy: "off",
    effective_web_mode: "off",
    web: {},
    attempts: [],
    generated_at: TIME,
    run_facts: facts(),
  });
}
/** A failed terminal whose journal copy is a large body (its error text). */
function terminal(generatedAt = TIME) {
  const value = facts(generatedAt);
  return RunEvent.parse({
    seq: 2,
    ts: TIME,
    run_id: "run",
    task_id: "task",
    type: "run.failed",
    payload: {
      lifecycle: value.outcome.lifecycle,
      facts: value.outcome,
      reason: value.outcome.reason,
      run_facts: value,
      error: "e".repeat(70_000),
    },
  });
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cx-terminal-staging-"));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const runDir = join(root, "run");
  mkdirSync(join(runDir, "final"), { recursive: true });
  writeFileSync(
    join(runDir, "events.jsonl"),
    `${JSON.stringify({ seq: 1, ts: TIME, run_id: "run", task_id: "task", type: "run.created", payload: {} })}\n`,
  );
  const daemonDir = join(root, "daemon");
  const store = await EngineStore.open({
    daemonDir,
    workerEntry: dist("flusher-worker.js"),
    flusherHooks: { manualTick: true },
  });
  cleanup.push(() => store.close());
  const generation = store.transaction(() => createPartition(store, "global"));
  const blobs = new BlobFiles(store),
    obligations = new Obligations(store),
    files = new SqlTerminalFiles(store, obligations);
  const commands = new SqlCommandStore(store, blobs, generation, {
    isLive: () => true,
    obligations,
    terminalFiles: files,
    pruner: new SqlCommandPruner(store, blobs),
  });
  commands.accept({
    id: "job",
    params: { mode: "agent", prompt: "fixture" },
    idempotencyKey: "key",
    clientId: "fixture",
  });
  commands.update("job", { state: "running", runId: "run", taskId: "task", runDir });
  // Every external write reports what it did: wrote bytes, or adopted staged ones.
  vi.spyOn(processTiming, "recordSync").mockReturnValue(true);
  const log = vi.spyOn(store, "logSlowWrite");
  const writes = () =>
    log.mock.calls.map(([line]) =>
      JSON.parse(String(line).slice("store.external_write ".length)),
    ) as Array<{ purpose: string; written: boolean; staged?: true; bytes: number }>;
  const temps = () => readdirSync(blobs.dir).filter((name) => name.endsWith(".tmp"));
  const publish = async (event = terminal()) => {
    const saved = commands.persistTerminal("job", event, telemetry());
    if (saved.state === "pending") throw saved.error;
    await saved.completion;
  };
  return {
    root,
    runDir,
    daemonDir,
    store,
    generation,
    blobs,
    files,
    commands,
    writes,
    temps,
    publish,
  };
}

describe("terminal SQL body staging and file publication", () => {
  it("adopts the staged journal body and reads the log once during publication", async () => {
    const f = await fixture();
    await f.commands.stageTerminal("job", terminal(), telemetry());
    expect(f.temps()).toEqual([]);
    expect(existsSync(join(f.runDir, "final", "run_facts.yaml"))).toBe(false);
    // File work starts only after the decision commits.
    expect(pool.wholeReads.filter((path) => path.endsWith("events.jsonl"))).toEqual([]);

    await f.publish();
    expect(pool.wholeReads.filter((path) => path.endsWith("events.jsonl"))).toHaveLength(1);
    const bodies = f.writes().filter((write) => write.purpose === "blob_body");
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((write) => write.written === false)).toBe(true);
    expect(f.temps()).toEqual([]);
    const receipt = parseYaml(readFileSync(join(f.runDir, "final", "run_facts.yaml"), "utf8"));
    expect(validateRunFactsInvariants(receipt)).toEqual(facts());
    // The retired telemetry mirror is not written from the hook's telemetry.
    expect(existsSync(join(f.runDir, "final", "telemetry.yaml"))).toBe(false);
    expect(readFileSync(join(f.runDir, "events.jsonl"), "utf8")).toContain('"type":"run.failed"');
    expect(f.files.pending("run")).toBe(false);
  });

  it("keeps the request thread serving while the terminal's staged writes wait on the drive", async () => {
    const f = await fixture();
    let release!: () => void;
    pool.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const staging = f.commands.stageTerminal("job", terminal(), telemetry());
    let ticks = 0;
    const timer = setInterval(() => ticks++, 2);
    try {
      // Staging writes only the large body.
      const held = () => pool.held.map((path) => basename(path));
      await vi.waitFor(() => {
        expect(held()).toEqual(
          expect.arrayContaining([expect.stringMatching(/^\.[0-9a-f]{64}\./)]),
        );
      });
      expect(held().every((name) => /^\.[0-9a-f]{64}\./.test(name))).toBe(true);
      const before = ticks;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(ticks - before).toBeGreaterThan(3);
      // The request thread still answers from SQL; nothing is committed or visible.
      expect(f.commands.get("job")?.state).toBe("running");
      expect(storedTerminal(f.store, "run", f.generation.pid)).toBeUndefined();
      expect(existsSync(join(f.runDir, "final", "run_facts.yaml"))).toBe(false);
    } finally {
      clearInterval(timer);
      release();
      await staging;
    }
    await f.publish();
    expect(pool.wholeReads.filter((path) => path.endsWith("events.jsonl"))).toHaveLength(1);
  });

  it("holds the receipt data write only after the SQL decision", async () => {
    const f = await fixture();
    await f.commands.stageTerminal("job", terminal(), null);
    const gate = latch();
    pool.hold = gate.promise;
    const done = f.publish();
    try {
      await vi.waitFor(() =>
        expect(pool.held.some((p) => basename(p).startsWith(".run_facts.yaml."))).toBe(true),
      );
      expect(storedTerminal(f.store, "run")).toEqual(terminal());
      expect(f.files.pending("job")).toBe(true);
      expect(f.commands.get("job")?.state).toBe("running");
    } finally {
      gate.resolve();
      await done;
    }
  });

  it("lets another appender write while two publishers read their logs", async () => {
    vi.stubEnv("UV_THREADPOOL_SIZE", "4");
    const gate = latch();
    const first = await fixture(),
      second = await fixture();
    pool.pauseLog = gate.promise;
    const finished = Promise.all([first.publish(), second.publish()]);
    try {
      await vi.waitFor(() =>
        expect(pool.wholeReads.filter((p) => p.endsWith("events.jsonl"))).toHaveLength(2),
      );
      const path = join(first.root, "progress");
      orderedAppender.append(path, "progress");
      await vi.waitFor(() =>
        expect(existsSync(path) && readFileSync(path, "utf8")).toBe("progress"),
      );
      await orderedAppender.settled(path);
    } finally {
      gate.resolve();
      await finished;
      vi.unstubAllEnvs();
    }
  });

  it.each(["events.jsonl", "final/run_facts.yaml"])(
    "hides the publisher temp during rename of %s and after a crash",
    async (file) => {
      const f = await fixture();
      const target = join(f.runDir, file);
      const gate = latch();
      pool.pauseRename = { target, gate: gate.promise };
      if (file === "events.jsonl")
        writeFileSync(target, JSON.stringify(terminal()).slice(0, 80), { flag: "a" });
      const done = f.publish();
      const temporary = () => pool.renames.find(([, to]) => to === target)?.[0];
      const fetch = (relative: string, unpublished: boolean) =>
        readArtifact({ kind: "fetch", root: f.runDir, runArtifact: true, relative, unpublished });
      const hidden = (name: string, unpublished: boolean) => {
        expect.soft(listArtifacts(f.runDir, true).map((x) => x.path)).not.toContain(name);
        expect.soft(fetch("./" + name, unpublished).kind).toBe("error");
      };
      try {
        await vi.waitFor(() => expect(temporary()).toBeDefined());
        expect(f.files.pending("job")).toBe(true);
        expect(readFileSync(temporary()!, "utf8")).toContain("harness_failed");
        hidden(relative(f.runDir, temporary()!).split(sep).join("/"), true);
      } finally {
        gate.resolve();
        await done;
      }
      expect(existsSync(temporary()!)).toBe(false);
      writeFileSync(temporary()!, "orphan");
      hidden(relative(f.runDir, temporary()!).split(sep).join("/"), false);
      expect(fetch(file, false).kind).toBe("body");
    },
  );

  it("repairs a torn terminal in one pass after the first commit", async () => {
    const f = await fixture();
    const created = readFileSync(join(f.runDir, "events.jsonl"), "utf8");
    // A crash left a prefix of the terminal line without its newline.
    const line = JSON.stringify(terminal());
    writeFileSync(join(f.runDir, "events.jsonl"), created + line.slice(0, 80));
    await f.commands.stageTerminal("job", terminal(), telemetry());
    expect(f.temps()).toEqual([]);
    expect(pool.wholeReads).toEqual([]);
    await f.publish();
    expect(pool.wholeReads.filter((path) => path.endsWith("events.jsonl"))).toHaveLength(1);
    expect(readFileSync(join(f.runDir, "events.jsonl"), "utf8")).toBe(`${created}${line}\n`);
    expect(f.temps()).toEqual([]);
  });

  it("commits the command as it is at the commit, also when its row changed after the stage", async () => {
    const f = await fixture();
    await f.commands.stageTerminal("job", terminal(), telemetry());
    f.commands.update("job", { startedAt: "2026-11-02T00:00:00.500Z" });
    await f.publish();
    expect(pool.wholeReads.filter((path) => path.endsWith("events.jsonl"))).toHaveLength(1);
    expect(f.commands.get("job")).toMatchObject({
      state: "failed",
      startedAt: "2026-11-02T00:00:00.500Z",
    });
  });

  it.each(["EXDEV", "ENOENT"])("retries a sibling rename on the pool after %s", async (code) => {
    const f = await fixture();
    await f.commands.stageTerminal("job", terminal(), telemetry());
    pool.renameError = code;
    await f.publish();
    const target = join(f.runDir, "final", "run_facts.yaml");
    expect(pool.renames.map(([, to]) => to)).toEqual([target, target]);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual(facts());
    expect(f.temps()).toEqual([]);
  });

  it("writes changed facts through a sibling temp on the pool", async () => {
    const f = await fixture();
    await f.commands.stageTerminal("job", terminal(), telemetry());
    const changed = terminal("2026-11-02T00:00:01.000Z");
    await f.publish(changed);
    expect(pool.renames).toEqual([
      [
        expect.stringContaining(join(f.runDir, "final", ".run_facts.yaml.")),
        join(f.runDir, "final", "run_facts.yaml"),
      ],
    ]);
    const receipt = parseYaml(readFileSync(join(f.runDir, "final", "run_facts.yaml"), "utf8"));
    expect(validateRunFactsInvariants(receipt)).toEqual(facts("2026-11-02T00:00:01.000Z"));
    expect(f.temps()).toEqual([]);
  });

  it("reclaims staged bodies after a crash before the terminal commit", async () => {
    const f = await fixture();
    const log = join(f.runDir, "events.jsonl");
    const original = readFileSync(log);
    f.store.transaction(() => setGlobalGenerationInTx(f.store, f.generation.pid));
    await f.store.close();

    const child = `
      import {readFileSync,writeSync} from "node:fs";
      import {EngineStore,createSqlDaemonServices} from ${JSON.stringify(pathToFileURL(dist("../index.js")).href)};
      const {daemonDir,event,telemetry} = JSON.parse(readFileSync(0,"utf8"));
      const store=await EngineStore.open({daemonDir,workerEntry:${JSON.stringify(dist("flusher-worker.js"))},flusherHooks:{manualTick:true}});
      const graph=createSqlDaemonServices(store,{purgeFiles:async()=>[]});
      await graph.commands.current().stageTerminal("job",event,telemetry);
      writeSync(1,"terminal-staged");
      process.kill(process.pid,"SIGKILL");
      process.exit(19);
    `;
    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      input: JSON.stringify({ daemonDir: f.daemonDir, event: terminal(), telemetry: telemetry() }),
      encoding: "utf8",
      timeout: 15000,
    });
    expect(killed.stdout, killed.stderr).toBe("terminal-staged");
    if (process.platform === "win32") expect(killed.status, killed.stderr).toBe(1);
    else expect(killed.signal, killed.stderr).toBe("SIGKILL");
    const staged = f.temps();
    expect(staged).toEqual([]);
    const bodies = readdirSync(f.blobs.dir).filter((name) => !name.endsWith(".tmp"));
    expect(bodies.length).toBeGreaterThan(0);
    const store = await EngineStore.open({
      daemonDir: f.daemonDir,
      workerEntry: dist("flusher-worker.js"),
    });
    cleanup.push(() => store.close());
    expect(storedTerminal(store, "run", f.generation.pid)).toBeUndefined();
    expect(store.prepare("SELECT state FROM command WHERE id='job'").get()).toEqual({
      state: "running",
    });
    expect(readFileSync(log)).toEqual(original);
    expect(existsSync(join(f.runDir, "final", "run_facts.yaml"))).toBe(false);
    expect(existsSync(join(f.runDir, "final", "telemetry.yaml"))).toBe(false);
    const maintenance = new MaintenanceController(store, {
      workerEntry: dist("maintenance-worker.js"),
      processStartedAt: Date.now() + 1_000,
    });
    cleanup.push(() => maintenance.stop());
    const report = await maintenance.sweepOrphans();
    expect(report.removedTemps.map((path) => basename(path)).sort()).toEqual([...staged].sort());
    expect(f.temps()).toEqual([]);
    // The staged journal body was published but never owned: the sweep takes it too.
    expect(report.removedBlobs.sort()).toEqual([...bodies].sort());
    expect(readdirSync(f.blobs.dir)).toEqual([]);
  });
});

it("never reads a large request across staging and both commits", async () => {
  const f = await fixture();
  const input = { mode: "agent", prompt: "p".repeat(100_000) };
  f.commands.accept({ id: "large", params: input, idempotencyKey: "large", clientId: "fixture" });
  f.commands.update("large", {
    state: "running",
    runId: "large",
    taskId: "task",
    runDir: f.runDir,
  });
  const event = terminal();
  event.run_id = "large";
  event.payload["run_facts"] = { ...facts(), run_id: "large" };
  writeFileSync(join(f.runDir, "events.jsonl"), "");
  const read = vi.spyOn(f.blobs, "read");
  await f.commands.stageTerminal("large", event, null);
  const saved = f.commands.persistTerminal("large", event, null);
  if (saved.state !== "publishing") throw saved.error;
  await saved.completion;
  expect(read).not.toHaveBeenCalled();
  expect(f.commands.get("large")?.params).toEqual(input);
});
