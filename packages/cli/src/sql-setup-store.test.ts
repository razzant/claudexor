import { mkdtempSync, realpathSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bindCredentialMutationWindow, credentialMutationWindowOpen } from "@claudexor/core";
import {
  BlobFiles,
  EngineStore,
  SqlEventLedger,
  currentGeneration,
  encodeJournalCursor,
  importSetupBindingInTx,
} from "@claudexor/daemon";
import { hashJson } from "@claudexor/util";
import { ControlSetupJob } from "@claudexor/schema";
import { queuedSetupJob } from "./test-support/queued-setup-job.js";
import { insertEventInTx, restoreEventSequenceInTx } from "../../daemon/src/store/retention.js";
import { SetupJobStore as FrozenSetupJobStore } from "../../daemon/src/store/test-support/fixtures/legacy/cli/setup-job-store.js";
import { SqlSetupJobStore } from "./sql-setup-store.js";
import * as CredentialWindow from "./setup-credential-window.js";
import type { SetupJournalPayload } from "./setup-job-persistence.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const TIME = "2026-10-10T12:00:00.000Z";
const EPOCH = "e".repeat(32);
let root: string;
const stores: EngineStore[] = [];
const legacyStores: FrozenSetupJobStore[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sql-setup-")));
});
afterEachClosed(async () => {
  vi.restoreAllMocks();
  for (const old of legacyStores.splice(0)) old.journal.close();
  for (const store of stores.splice(0)) await store.close();
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
});

const job = (jobId: string) => queuedSetupJob(jobId, TIME);

async function fixture(epoch = EPOCH) {
  const dataRoot = join(root, "sql");
  const store = await EngineStore.open({
    daemonDir: dataRoot,
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
    flusherHooks: { manualTick: true },
    now: () => new Date(TIME),
  });
  stores.push(store);
  if (!currentGeneration(store, "global"))
    store.transaction(() => {
      const row = store
        .prepare(
          "INSERT INTO partition(name,epoch,status,next_seq,created_at) VALUES('global',?,'ready',1,?)",
        )
        .run(epoch, TIME);
      store
        .prepare("INSERT INTO meta(key,value) VALUES('global_pid',?)")
        .run(String(row.lastInsertRowid));
    });
  const generation = currentGeneration(store, "global")!;
  const blobs = new BlobFiles(store);
  const ledger = new SqlEventLedger(store, blobs, generation);
  const api = new SqlSetupJobStore(dataRoot, store, ledger);
  return { store, generation, blobs, ledger, api, dataRoot };
}

describe("SQL setup persistence with the shared lifecycle projection", () => {
  it("keeps SQL-authoritative create/extend bindings across restart, distinct owner keys and no journal files", async () => {
    const f = await fixture();
    const create = { key: "same-key", client: "fixture", request: { action: "create" } };
    const extend = { ...create, request: { action: "extend" } };
    f.api.create(job("setup-main"), create);
    f.api.update("setup-main", { message: "extended" }, extend);
    expect(f.api.resolveCreate(create)?.message).toBe("extended");
    expect(f.api.resolveExtend(extend)?.message).toBe("extended");
    expect(() => f.api.resolveCreate({ ...create, request: { action: "other" } })).toThrow(
      /different request/,
    );
    expect(
      f.store
        .prepare(
          "SELECT owner,pid,key_digest,operation,created_at FROM idempotency ORDER BY operation",
        )
        .all(),
    ).toEqual([
      {
        owner: "setup",
        pid: f.generation.pid,
        key_digest: hashJson({
          client: create.client,
          partition: "global",
          operation: "setup.job.create",
          key: create.key,
        }),
        operation: "setup.job.create",
        created_at: TIME,
      },
      {
        owner: "setup",
        pid: f.generation.pid,
        key_digest: hashJson({
          client: extend.client,
          partition: "global",
          operation: "setup.job.extend",
          key: extend.key,
        }),
        operation: "setup.job.extend",
        created_at: TIME,
      },
    ]);
    expect("journal" in f.api).toBe(false);
    expect(readdirSync(f.dataRoot)).not.toContain("journal");
    expect(readdirSync(f.api.paths("setup-main").dir)).toEqual([]);
    await f.store.close();
    const reopened = await fixture();
    expect(reopened.api.resolveCreate(create)?.message).toBe("extended");
    expect(reopened.api.resolveExtend(extend)?.message).toBe("extended");
    reopened.store.transaction(() =>
      reopened.store.prepare("DELETE FROM idempotency WHERE owner='setup'").run(),
    );
    expect(reopened.api.resolveCreate(create)).toBeNull();
    const missing = new SqlSetupJobStore(reopened.dataRoot, reopened.store, reopened.ledger);
    expect(missing.recoveryState().status).toBe("recovery_required");
    expect(() => missing.status("setup-main")).toThrow(/requires recovery/);
  });

  it.each(["create", "bind", "extend"] as const)(
    "atomically rolls back the %s binding, event, sequence and live maps on SQL failure",
    async (kind) => {
      const f = await fixture();
      if (kind !== "create") f.api.create(job("setup-main"));
      const binding = { key: `${kind}-key`, client: "fixture", request: { kind } };
      const before = f.api.list();
      const seq = currentGeneration(f.store, "global")!.nextSeq;
      const type = kind === "bind" ? "setup.job.create_bound" : "setup.job.saved";
      f.store.transaction(() =>
        f.store
          .prepare(
            `CREATE TEMP TRIGGER fail_setup BEFORE INSERT ON event WHEN NEW.type = '${type}' BEGIN SELECT RAISE(ABORT, 'setup rollback probe'); END`,
          )
          .run(),
      );
      const action = () =>
        kind === "create"
          ? f.api.create(job("setup-main"), binding)
          : kind === "bind"
            ? f.api.bindCreate("setup-main", binding)
            : f.api.update("setup-main", { message: "extended" }, binding);
      expect(action).toThrow(/setup rollback probe/);
      expect(f.api.list()).toEqual(before);
      expect(currentGeneration(f.store, "global")!.nextSeq).toBe(seq);
      expect(
        f.store.prepare("SELECT count(*) AS n FROM idempotency WHERE owner='setup'").get(),
      ).toEqual({ n: 0 });
      expect(
        kind === "extend" ? f.api.resolveExtend(binding) : f.api.resolveCreate(binding),
      ).toBeNull();
      f.store.transaction(() => f.store.prepare("DROP TRIGGER fail_setup").run());
      action();
      expect(
        kind === "extend"
          ? f.api.resolveExtend(binding)?.jobId
          : f.api.resolveCreate(binding)?.jobId,
      ).toBe("setup-main");
      expect(currentGeneration(f.store, "global")!.nextSeq).toBe(seq + 1);
    },
  );

  it("imports frozen legacy saved/create-bound/extend digests and sparse original cursors without guessing operation", async () => {
    let legacyTick = 0;
    const old = new FrozenSetupJobStore(join(root, "legacy"), {
      now: () => new Date(Date.parse(TIME) + ++legacyTick * 1000),
    });
    legacyStores.push(old);
    const create = { key: "create", client: "fixture", request: { a: 1 } };
    const bind = { key: "bound", client: "fixture", request: { a: 2 } };
    const extend = { key: "extend", client: "fixture", request: { a: 3 } };
    old.create(job("setup-main"), create);
    old.journal.append("unrelated", { note: "gap" });
    const after = old.journal.currentCursor();
    old.appendLog("setup-main", "log gap");
    old.update("setup-main", { message: "second" }, extend);
    old.bindCreate("setup-main", bind);
    old.journal.append("unrelated", {});
    old.update("setup-main", {
      state: "failed",
      phase: "completed",
      outcome: { reason: "launch_failed" },
      finishedAt: TIME,
    });
    old.journal.append("thread.entities_upserted", {});
    const records = old.journal.records<SetupJournalPayload>();
    const f = await fixture(records[0]!.epoch);
    f.store.transaction(() => {
      for (const record of records) {
        insertEventInTx(f.store, f.generation.pid, record);
        importSetupBindingInTx(f.store, f.generation.pid, record);
      }
      restoreEventSequenceInTx(f.store, f.generation.pid, old.journal.currentSequence() + 1);
    });
    const imported = new SqlSetupJobStore(f.dataRoot, f.store, f.ledger);
    expect(imported.list()).toEqual(old.list());
    expect(imported.snapshot("setup-main")).toEqual(old.snapshot("setup-main"));
    expect(imported.events("setup-main", after)).toEqual(old.events("setup-main", after));
    expect(imported.resolveCreate(create)).toEqual(old.resolveCreate(create));
    expect(imported.resolveCreate(bind)).toEqual(old.resolveCreate(bind));
    expect(imported.resolveExtend(extend)).toEqual(old.resolveExtend(extend));
    const bindings = records
      .filter((r) => r.payload?.binding !== undefined)
      .map((r) => ({ ...(r.payload.binding as object), createdAt: r.time }));
    expect(
      f.store
        .prepare(
          "SELECT key_digest AS keyDigest,request_digest AS requestDigest,target_id AS jobId,created_at AS createdAt FROM idempotency ORDER BY key_digest",
        )
        .all(),
    ).toEqual(bindings.sort((a, b) => (a as any).keyDigest.localeCompare((b as any).keyDigest)));
    expect(f.store.prepare("SELECT DISTINCT operation FROM idempotency").all()).toEqual([
      { operation: "setup.legacy_unknown" },
    ]);
    expect(f.ledger.records(0, ["setup.job.log"])).toEqual([]);
    expect(f.ledger.records(0, ["setup.job.saved"])).toHaveLength(3);
    expect(() => imported.events("setup-main", encodeJournalCursor("global", "other", 0))).toThrow(
      expect.objectContaining({ code: "journal_cursor_invalid" }),
    );
    await f.store.close();
    expect((await fixture()).api.events("setup-main", after)).toEqual(
      old.events("setup-main", after),
    );
  });

  it("addresses only the requested saved group through sparse global sequence, including large bodies", async () => {
    const f = await fixture();
    f.api.create(job("setup-main"));
    const snapshot = f.api.snapshot("setup-main");
    f.ledger.append("unrelated", { detail: "x".repeat(90_000) });
    f.api.update("setup-main", { message: "m".repeat(70_000) });
    f.ledger.append("setup.job.saved", {
      job: { ...job("setup-other-large"), message: "z".repeat(80_000) },
    });
    let previousCount = 0;
    for (const count of [20, 200]) {
      for (let i = previousCount; i < count; i++)
        f.ledger.append("setup.job.saved", { job: job(`setup-other-${i}`) });
      previousCount = count;
      const prepare = vi.spyOn(f.store, "prepare");
      const read = vi.spyOn(f.blobs, "read");
      const saved = f.api.events("setup-main", snapshot.cursor);
      expect(saved).toHaveLength(1);
      expect(saved[0]!.previousCursor).toBe(snapshot.cursor);
      expect(saved[0]!.sequence).toBe(snapshot.sequence + 2);
      expect(saved[0]!.message).toBe("m".repeat(70_000));
      expect(read).toHaveBeenCalledTimes(1);
      read.mockRestore();
      // Explain the SELECT and bound arguments the real reader just used.
      const queries = prepare.mock.results
        .flatMap((result) => (result.type === "return" ? [result.value.expandedSQL] : []))
        .filter((sql) => /\bFROM\s+event\b/i.test(sql));
      prepare.mockRestore();
      expect(queries).toHaveLength(1);
      const plan = f.store.prepare(`EXPLAIN QUERY PLAN ${queries[0]}`).all() as Array<{
        detail: string;
      }>;
      expect(plan.map((row) => row.detail).join("\n")).toMatch(
        /SEARCH event USING INDEX event_group/,
      );
    }
    expect(f.api.snapshot("setup-main").sequence).toBeGreaterThan(
      f.api.events("setup-main").at(-1)!.sequence,
    );
  });

  it.each(["invalid payload", "immutable field"])(
    "requires recovery for %s and refuses old global generations",
    async (problem) => {
      const f = await fixture();
      f.api.create(job("setup-main"));
      const next =
        problem === "invalid payload"
          ? { ...job("setup-main"), harness: "claude" }
          : ControlSetupJob.parse({ ...job("setup-main"), createdAt: "2026-10-10T12:00:01.000Z" });
      f.ledger.append("setup.job.saved", { job: next });
      const invalid = new SqlSetupJobStore(f.dataRoot, f.store, f.ledger);
      expect(invalid.recoveryState()).toMatchObject({
        status: "recovery_required",
        location: { kind: "cursor", epoch: f.generation.epoch, seq: 2 },
        reason:
          problem === "invalid payload"
            ? "invalid setup.job.saved payload at journal seq 2"
            : "invalid setup lifecycle transition at journal seq 2: setup field 'createdAt' is immutable",
      });
      expect(() => invalid.update("setup-main", { message: "must not save" })).toThrow(
        /requires recovery/,
      );
      f.store.transaction(() =>
        f.store
          .prepare("UPDATE partition SET status='quarantined' WHERE id=?")
          .run(f.generation.pid),
      );
      expect(() => f.api.create(job("setup-late"))).toThrow(/requires recovery/);
    },
  );

  it("keeps a missing create-bound SQL row in the typed semantic recovery plane", async () => {
    const f = await fixture();
    f.api.create(job("setup-main"));
    const event = f.ledger.append("setup.job.create_bound", {
      binding: {
        keyDigest: hashJson({ key: "opaque" }),
        requestDigest: hashJson({ request: "opaque" }),
        jobId: "setup-main",
      },
    });
    expect(() => new SqlSetupJobStore(f.dataRoot, f.store, f.ledger)).toThrow(
      expect.objectContaining({
        code: "journal_recovery_required",
        recovery: expect.objectContaining({
          location: { kind: "cursor", epoch: event.epoch, seq: event.seq },
        }),
      }),
    );
  });

  it("reads credentialMutationWindowOpen in O(open windows) regardless of settled history", async () => {
    const f = await fixture();
    const exec = {
      executionId: "exec-1",
      commandDigest: "a".repeat(64),
      manifestDigest: "b".repeat(64),
      processGroup: {
        schemaVersion: 1 as const,
        pgid: 41,
        leader: {
          status: "known" as const,
          pid: 41,
          platform: "darwin" as const,
          source: "proc_pidinfo" as const,
          startToken: "darwin:1710000000:000001",
          processGroupId: 41,
        },
      },
      observedAt: TIME,
    };
    const make = (id: string, harness: "codex" | "claude" | "agy", profileId: string) => {
      const base = job(id);
      return {
        ...base,
        harness,
        profileId,
        authCapability: base.authCapability && {
          ...base.authCapability,
          disclosure: { ...base.authCapability.disclosure, harness },
        },
      };
    };
    const permit = (id: string) => {
      f.api.update(id, { state: "waiting_for_input", phase: "launching", startedAt: TIME });
      f.api.update(id, { execution: exec });
      f.api.update(id, { phase: "awaiting_user", execution: { ...exec, permitIssuedAt: TIME } });
    };
    for (let i = 0; i < 8; i += 1) {
      const id = `setup-done-${i}`;
      f.api.create(make(id, i % 2 === 0 ? "codex" : "claude", `p-${i}`));
      permit(id);
      f.api.update(id, {
        state: "succeeded",
        phase: "completed",
        finishedAt: TIME,
        outcome: { reason: "completed" },
      });
    }
    let inspected = 0;
    const countOpen = (harness?: string, profileId?: string | null, platform?: NodeJS.Platform) => {
      inspected = 0;
      return CredentialWindow.open(
        {
          some: () => {
            throw new Error("unexpected setup history scan");
          },
          someOpenWindow: (predicate) =>
            f.api.someOpenWindow((row) => {
              inspected++;
              return predicate(row);
            }),
        },
        harness,
        profileId,
        platform,
      );
    };
    expect([countOpen("codex"), inspected, countOpen(), inspected]).toEqual([false, 0, false, 0]);
    f.api.create(make("setup-unpermitted", "claude", "alpha"));
    expect([countOpen("claude", "alpha"), inspected]).toEqual([false, 0]);

    f.api.create(make("setup-agy-open", "agy", "p1"));
    permit("setup-agy-open");
    f.api.create(make("setup-unconfirmed", "claude", "beta"));
    permit("setup-unconfirmed");
    f.api.update("setup-unconfirmed", {
      state: "failed",
      phase: "completed",
      finishedAt: TIME,
      outcome: { reason: "termination_unconfirmed" },
    });
    expect([countOpen("agy", "p2", "darwin"), inspected]).toEqual([false, 2]);
    expect(countOpen("agy", "p2", "win32")).toBe(true);
    expect(countOpen("claude", "beta")).toBe(true);
    expect(inspected).toBeLessThanOrEqual(2);

    const rebuilt = new SqlSetupJobStore(f.dataRoot, f.store, f.ledger);
    const visit = vi.fn(() => false);
    rebuilt.someOpenWindow(visit);
    expect(visit).toHaveBeenCalledTimes(2);
    expect(CredentialWindow.open(rebuilt, "claude", "beta")).toBe(true);

    f.api.update("setup-unconfirmed", {
      terminationReconciliation: { status: "empty", observedAt: TIME },
    });
    expect([countOpen("claude", "beta"), inspected]).toEqual([false, 1]);
    f.api.update("setup-agy-open", {
      state: "cancelled",
      phase: "completed",
      finishedAt: TIME,
      outcome: { reason: "cancelled_by_user" },
    });
    expect([countOpen(), inspected]).toEqual([false, 0]);

    bindCredentialMutationWindow(CredentialWindow.mutationOpen(f.api));
    try {
      expect(credentialMutationWindowOpen("claude")).toBe(false);
      f.store.transaction(() =>
        f.store
          .prepare("UPDATE partition SET status='quarantined' WHERE id=?")
          .run(f.generation.pid),
      );
      expect(() => CredentialWindow.open(f.api, "claude")).toThrow(/requires recovery/);
      expect(credentialMutationWindowOpen("claude")).toBe(true);
    } finally {
      bindCredentialMutationWindow(null);
    }
  });
});
