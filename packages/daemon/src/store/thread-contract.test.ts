import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DurableJournal } from "./test-support/fixtures/legacy/journal/index.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BlobFiles } from "./blob-files.js";
import { setGlobalGenerationInTx } from "./generations.js";
import { Obligations } from "./obligations.js";
import { runMutation } from "./mutation.js";
import { createPartition } from "./partitions.js";
import { readJournalEvents } from "./cursors.js";
import { EngineStore } from "./store.js";
import { SqlThreadStore } from "./threads.js";
import { legacyOracle } from "./test-support/legacy-oracle.js";
import { observeReads } from "./test-support/observed-reads.js";
import {
  applyImportedHeadRevision,
  applyThreadMutation,
  prepareThreadMutation,
} from "./thread-rows.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";
import { makeLaneCheckpoint } from "../thread-lane-checkpoints.js";

const clock = vi.hoisted(() => ({ at: "2030-01-01T00:00:00.000Z", id: 0 }));
vi.mock("@claudexor/util", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@claudexor/util")>()),
  nowIso: () => clock.at,
  newId: (prefix: string) => `${prefix}-${++clock.id}`,
}));
vi.mock("./test-support/fixtures/legacy/util/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./test-support/fixtures/legacy/util/index.js")>()),
  nowIso: () => clock.at,
  newId: (prefix: string) => `${prefix}-${++clock.id}`,
}));

let root: string, store: EngineStore, obligations: Obligations, sql: SqlThreadStore;
let journal: DurableJournal, legacy: InstanceType<typeof legacyOracle.daemonThreads.ThreadStore>;
let heads: InstanceType<typeof legacyOracle.daemonThreadHeadPing.ThreadHeadPingEmitter>;
beforeEach(async () => {
  clock.id = 0;
  clock.at = "2030-01-01T00:00:00.000Z";
  root = realpathSync(mkdtempSync(join(tmpdir(), "cx-sql-threads-")));
  store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    now: () => new Date(clock.at),
    workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
    flusherHooks: { manualTick: true },
  });
  obligations = new Obligations(store);
  const generation = store.transaction(() => {
    const g = createPartition(store, "global");
    setGlobalGenerationInTx(store, g.pid);
    return g;
  });
  sql = new SqlThreadStore(store, new BlobFiles(store), generation, obligations);
  journal = new DurableJournal({
    rootDir: join(root, "legacy"),
    partition: "global",
    deferCompaction: true,
    now: () => new Date(clock.at),
  });
  heads = new legacyOracle.daemonThreadHeadPing.ThreadHeadPingEmitter(journal);
  legacy = new legacyOracle.daemonThreads.ThreadStore(journal, (ping) => heads.ping(ping));
});
afterEachClosed(async () => {
  journal?.close();
  obligations?.close();
  await store?.close();
  return () => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  };
});

function both<T>(
  fn: (
    s: Pick<
      SqlThreadStore,
      Exclude<
        keyof InstanceType<typeof legacyOracle.daemonThreads.ThreadStore>,
        "validateProjection" | "recordLaneCheckpoint"
      >
    >,
  ) => T,
): T {
  const start = clock.id;
  const expected = fn(legacy);
  const end = clock.id;
  clock.id = start;
  const actual = fn(sql);
  expect(actual).toEqual(expected);
  expect(clock.id).toBe(end);
  return actual;
}

function parity(id: string): void {
  expect(sql.getThread(id)).toEqual(legacy.getThread(id));
  expect(sql.turnsFor(id)).toEqual(legacy.turnsFor(id));
  expect(sql.sessionsForThread(id)).toEqual(legacy.sessionsForThread(id));
  expect(sql.laneCheckpointsForThread(id)).toEqual(legacy.laneCheckpointsForThread(id));
  expect(sql.resumeMapAuto(id)).toEqual(legacy.resumeMapAuto(id));
  expect(sql.accountBindings(id)).toEqual(legacy.accountBindings(id));
  expect(sql.revision(id)).toBe(heads.revision(id));
}

/** A lane's session answers a turn. In the frozen reference the caller marks the lane itself. */
function answer(
  threadId: string,
  harnessId: string,
  session: string,
  profileId: string | null,
  turnId: string,
): void {
  legacy.recordLaneCheckpoint(threadId, harnessId, profileId, turnId);
  sql.recordSession(threadId, harnessId, session, null, profileId, turnId);
}

async function reopen(): Promise<void> {
  const generation = sql.generation;
  obligations.close();
  await store.close();
  store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../dist/store/flusher-worker.js"),
    flusherHooks: { manualTick: true },
  });
  obligations = new Obligations(store);
  sql = new SqlThreadStore(store, new BlobFiles(store), generation, obligations);
}

describe("SQL conversation parity with frozen 820e849cd", () => {
  it("preserves complete turns, initial ordinals, bind conflict and sanitized refusals", () => {
    const thread = both((s) =>
      s.createThread({
        title: "",
        repoRoot: "/fixture",
        workspace: "isolated",
        idempotency: { key: "thread", client: "test", request: { root: "/fixture" } },
      }),
    );
    const prompt = "first\n" + "large conversation 😀\n".repeat(5000);
    const turn = both((s) =>
      s.createTurn(thread.id, prompt, {
        idempotency: { key: "turn", client: "test", request: { prompt } },
      }),
    );
    const second = both((s) => s.createTurn(thread.id, "second"));
    expect([turn.kind, second.kind]).toEqual(["initial", "followup"]);
    const token = "Bearer " + "f".repeat(32);
    both((s) => {
      s.setTurnEnqueueError(turn.id, {
        message: `trust refused ${token}`,
        code: "trust",
        retryable: true,
        required_actions: [`retry ${token}`],
        context: { message: `detail ${token}` },
      });
    });
    const refusal = sql.getTurn(turn.id)?.enqueue_error;
    expect(refusal).toEqual({
      message: "trust refused [redacted]",
      code: "trust",
      retryable: true,
      required_actions: ["retry [redacted]"],
      context: { message: "detail [redacted]" },
      failed_at: clock.at,
    });
    expect(refusal).toEqual(legacy.getTurn(turn.id)?.enqueue_error);
    both((s) => s.bindTurnRun(turn.id, "run-1"));
    expect(sql.getTurn(turn.id)?.enqueue_error).toBeNull();
    const revision = sql.revision(thread.id);
    both((s) => s.bindTurnRun(turn.id, "run-1"));
    expect(sql.revision(thread.id)).toBe(revision);
    for (const s of [legacy, sql])
      expect(() => s.bindTurnRun(turn.id, "run-2")).toThrow("already bound");
    parity(thread.id);
    const row = store
      .prepare("SELECT body,prompt_sha,ordinal FROM turn WHERE id=?")
      .get(turn.id) as { body: Uint8Array; prompt_sha: string; ordinal: number };
    expect(JSON.parse(Buffer.from(row.body).toString("utf8"))).not.toHaveProperty("prompt");
    expect(row.ordinal).toBe(0);
    expect(sql.getTurn(turn.id)?.prompt).toBe(prompt);
    expect(
      store.prepare("SELECT count(*) AS n FROM event WHERE type='thread.entities_upserted'").get(),
    ).toEqual({ n: 0 });
    const before = sql.revision(thread.id);
    both((s) =>
      s.createTurn(thread.id, prompt, {
        idempotency: { key: "turn", client: "test", request: { prompt } },
      }),
    );
    expect(sql.revision(thread.id)).toBe(before);
  });

  it("keeps folder-only recency, lifecycle no-ops, conversation and keys after purge", () => {
    const thread = both((s) =>
      s.createThread({ idempotency: { key: "thread", client: "test", request: {} } }),
    );
    const turn = both((s) =>
      s.createTurn(thread.id, "retained", {
        idempotency: { key: "turn", client: "test", request: { prompt: "retained" } },
      }),
    );
    clock.at = "2030-01-02T00:00:00.000Z";
    both((s) => s.updateThread(thread.id, { folder: "kept" }));
    expect(sql.getThread(thread.id)?.updated_at).toBe(thread.updated_at);
    both((s) => s.trashThread(thread.id));
    const revision = sql.revision(thread.id);
    both((s) => s.trashThread(thread.id));
    expect(sql.revision(thread.id)).toBe(revision);
    both((s) => s.restoreThread(thread.id));
    both((s) => s.trashThread(thread.id));
    both((s) => s.purgeThread(thread.id));
    both((s) => s.purgeThread(thread.id));
    parity(thread.id);
    expect(sql.listThreads()).toEqual([]);
    expect(sql.getTurn(turn.id)?.prompt).toBe("retained");
    expect(obligations.open()).toMatchObject([
      { kind: "purge_fs", key: thread.id, state: "pending" },
    ]);
    both((s) => s.createThread({ idempotency: { key: "thread", client: "test", request: {} } }));
    both((s) =>
      s.createTurn(thread.id, "retained", {
        idempotency: { key: "turn", client: "test", request: { prompt: "retained" } },
      }),
    );
    expect(store.prepare("SELECT owner FROM idempotency ORDER BY owner").all()).toEqual([
      { owner: "thread" },
      { owner: "turn" },
    ]);
  });

  it("preserves insertion order on tied session/checkpoint times and profile roundtrip", () => {
    const thread = both((s) => s.createThread({}));
    const turn = both((s) => s.createTurn(thread.id, "turn"));
    both((s) => s.recordSession(thread.id, "codex", "native-z", null, "z"));
    both((s) => s.recordSession(thread.id, "codex", "native-a", null, "a"));
    both((s) => s.recordSession(thread.id, "claude", "native-default"));
    answer(thread.id, "codex", "native-z", "z", turn.id);
    answer(thread.id, "codex", "native-a", "a", turn.id);
    answer(thread.id, "claude", "native-default", null, turn.id);
    expect(sql.resumeMapAuto(thread.id).codex?.profileId).toBe("z");
    parity(thread.id);
    const session = sql.sessionsForThread(thread.id).find((s) => s.harness_id === "claude")!;
    both((s) => s.migrateNullProfileContinuity("claude", "named"));
    parity(thread.id);
    expect(sql.sessionsForThread(thread.id).find((s) => s.harness_id === "claude")?.id).toBe(
      session.id,
    );
    expect(sql.laneCheckpoint(thread.id, "claude", null)).toBe(turn.id);
    both((s) => s.rollbackProfileContinuity("claude", "named"));
    parity(thread.id);
    both((s) => s.migrateNullProfileContinuity("claude", "named"));
    parity(thread.id);
    both((s) => s.invalidateCredentialProfile("claude", "named"));
    parity(thread.id);
  });

  it("preserves both session entities but retires the runner-up when login names merge", () => {
    const thread = both((s) => s.createThread({}));
    both((s) => s.recordSession(thread.id, "claude", "old-default"));
    both((s) => s.recordSession(thread.id, "claude", "existing-named", null, "named"));
    const before = legacy.sessionsForThread(thread.id);
    const expectRows = (profile: string | null, sid: string) => {
      const rows = sql.sessionsForThread(thread.id);
      expect(rows.map((s) => s.id)).toEqual(before.map((s) => s.id));
      expect(rows.map((s) => s.profile_id)).toEqual([profile, profile]);
      expect(rows.map((s) => s.native_session_id)).toEqual([sid, null]);
    };
    sql.migrateNullProfileContinuity("claude", "named");
    expectRows("named", "old-default");
    sql.recordSession(thread.id, "claude", "next-named", null, "named");
    expectRows("named", "next-named");
    sql.rollbackProfileContinuity("claude", "named");
    expectRows(null, "next-named");
  });

  it("rolls back entities, binding, prompt ownership and head together", () => {
    const thread = sql.createThread({});
    const before = sql.getThread(thread.id);
    const revision = sql.revision(thread.id);
    store
      .prepare(
        "CREATE TEMP TRIGGER deny_head BEFORE INSERT ON event WHEN new.type='thread.head.updated' BEGIN SELECT RAISE(ABORT,'head fault'); END",
      )
      .run();
    expect(() =>
      sql.createTurn(thread.id, "lost".repeat(30000), {
        idempotency: { key: "rolled", client: "test", request: {} },
      }),
    ).toThrow("head fault");
    expect(sql.turnsFor(thread.id)).toEqual([]);
    expect(sql.getThread(thread.id)).toEqual(before);
    expect(sql.revision(thread.id)).toBe(revision);
    expect(store.prepare("SELECT count(*) AS n FROM idempotency WHERE owner='turn'").get()).toEqual(
      { n: 0 },
    );
    expect(store.prepare("SELECT count(*) AS n FROM blob").get()).toEqual({ n: 0 });
  });

  it("pure imports retain ordinal when a turn is updated, and never advance head", () => {
    const thread = legacy.createThread({});
    legacy.createTurn(thread.id, "one");
    legacy.createTurn(thread.id, "two");
    const turn = legacy.turnsFor(thread.id)[0]!;
    legacy.bindTurnRun(turn.id, "bound");
    for (const record of journal.records(0, ["thread.entities_upserted"])) {
      const prepared = prepareThreadMutation(sql.blobs, record.payload as never);
      store.transaction(() =>
        applyThreadMutation(store, sql.generation.pid, prepared, record.time),
      );
    }
    expect(sql.turnsFor(thread.id)).toEqual(legacy.turnsFor(thread.id));
    expect(sql.revision(thread.id)).toBe(0);
    expect(store.prepare("SELECT ordinal FROM turn ORDER BY ordinal").all()).toEqual([
      { ordinal: 0 },
      { ordinal: 1 },
    ]);
    store.transaction(() => applyImportedHeadRevision(store, thread.id, heads.revision(thread.id)));
    expect(sql.revision(thread.id)).toBe(heads.revision(thread.id));
  });

  it("reopening keeps native sessions, prompts, bindings and exact head revision", async () => {
    const thread = both((s) =>
      s.createThread({ idempotency: { key: "thread", client: "test", request: {} } }),
    );
    const turn = both((s) => s.createTurn(thread.id, "retained prompt"));
    both((s) => s.recordSession(thread.id, "codex", "native"));
    answer(thread.id, "codex", "native", null, turn.id);
    await reopen();
    parity(thread.id);
    expect(sql.findThreadCreation({ key: "thread", client: "test", request: {} })).toEqual(
      legacy.getThread(thread.id),
    );
  });

  it("keeps legacy null/default checkpoint identity and tied order", () => {
    const thread = both((s) => s.createThread({}));
    const one = both((s) => s.createTurn(thread.id, "one"));
    const two = both((s) => s.createTurn(thread.id, "two"));
    both((s) => s.recordSession(thread.id, "codex", "native-null"));
    both((s) => s.recordSession(thread.id, "codex", "native-named", null, "default"));
    answer(thread.id, "codex", "native-null", null, one.id);
    answer(thread.id, "codex", "native-named", "default", two.id);
    parity(thread.id);
    expect(sql.laneCheckpoint(thread.id, "codex", null)).toBeNull();
    expect(sql.laneCheckpoint(thread.id, "codex", "default")).toBe(two.id);
    answer(thread.id, "codex", "native-null", null, one.id);
    parity(thread.id);
    sql.rejectSession(thread.id, "codex", "default", "native-named");
    expect(sql.laneCheckpoint(thread.id, "codex", null)).toBe(one.id);
  });

  it("preserves cross-thread ping order during profile migration", () => {
    clock.id = 8;
    const first = both((s) => s.createThread({})),
      second = both((s) => s.createThread({}));
    // th-10 sorts before th-9, but its session was inserted second.
    both((s) => s.recordSession(first.id, "claude", "first"));
    both((s) => s.recordSession(second.id, "claude", "second"));
    both((s) => s.migrateNullProfileContinuity("claude", "named"));
    const expected = journal
      .records(0, ["thread.head.updated"])
      .slice(-2)
      .map(({ seq, time, type, payload }) => ({ seq, time, type, payload }));
    const actual = readJournalEvents(store, "global")
      .filter((e) => e.type === "thread.head.updated")
      .map((e) => ({
        seq: (JSON.parse(Buffer.from(e.cursor, "base64url").toString("utf8")) as { s: number }).s,
        time: e.observedAt,
        type: e.type,
        payload: e.payload,
      }));
    expect(actual).toEqual(expected);
    parity(first.id);
    parity(second.id);
  });

  it("addressed reads hydrate only the chosen prompt across unrelated history", () => {
    const thread = sql.createThread({}),
      turn = sql.createTurn(thread.id, "selected");
    const read = vi.spyOn(sql.blobs, "read");
    for (const count of [100, 1000]) {
      store.transaction(() => {
        const insert = store.prepare(
          "INSERT INTO turn(id,pid,thread_id,ordinal,created_at,prompt_sha,body) VALUES(?,999,?,?,'2000','unavailable',x'00')",
        );
        for (let n = 0; n < count; n++)
          insert.run(`unrelated-${count}-${n}`, `foreign-${count}`, n);
      });
      const { reads, result } = observeReads(store, () => sql.getTurn(turn.id));
      expect(result?.prompt).toBe("selected");
      expect(read).toHaveBeenCalledTimes(1);
      read.mockClear();
      const turns = reads.filter((read) => /\bFROM\s+turn\b/i.test(read.sql));
      expect(turns).toHaveLength(1);
      expect(turns[0]!.rows).toBe(1);
      expect(turns[0]!.plan()).toMatch(/SEARCH turn USING INDEX \S+ \(id=\?\)/);
    }
  });

  it("releases the last inline prompt with its row and restores both on rollback", () => {
    const thread = sql.createThread({});
    const first = sql.createTurn(thread.id, "shared");
    const second = sql.createTurn(thread.id, "shared");
    const old = (
      store.prepare("SELECT prompt_sha FROM turn WHERE id=?").get(first.id) as {
        prompt_sha: string;
      }
    ).prompt_sha;
    const replace = (turn: typeof first, prompt: string) => {
      const prepared = sql.prepare({ turns: [{ ...turn, prompt }] });
      runMutation(store, (tx) => sql.applyInTx(tx, prepared));
    };
    replace(first, "new-first");
    expect(sql.blobs.read(old).toString("utf8")).toBe("shared");
    store
      .prepare(
        "CREATE TEMP TRIGGER fail_replacement BEFORE INSERT ON event WHEN new.type='thread.head.updated' BEGIN SELECT RAISE(ABORT,'replacement fault'); END",
      )
      .run();
    expect(() => replace(second, "new-second")).toThrow("replacement fault");
    expect(sql.getTurn(second.id)?.prompt).toBe("shared");
    expect(sql.blobs.read(old).toString("utf8")).toBe("shared");
    store.prepare("DROP TRIGGER fail_replacement").run();
    replace(second, "new-second");
    expect(store.prepare("SELECT 1 FROM blob WHERE sha256=?").get(old)).toBeUndefined();
    expect(sql.getTurn(first.id)?.prompt).toBe("new-first");
    expect(sql.getTurn(second.id)?.prompt).toBe("new-second");
  });
});

describe("SQL thread prompts are working content (INV-146)", () => {
  it("stores and returns a credential-shaped turn prompt exactly", () => {
    const thread = sql.createThread({ title: "", repoRoot: "/fixture", workspace: "isolated" });
    // Synthetic fixture assembled at runtime; never a real credential.
    const prompt = `review: expect(auth).toBe("Bearer ${"f".repeat(32)}") and sk-${"a".repeat(24)}`;
    const turn = sql.createTurn(thread.id, prompt);
    expect(sql.getTurn(turn.id)?.prompt).toBe(prompt);
    expect(sql.turnsFor(thread.id).map((row) => row.prompt)).toEqual([prompt]);
  });
});

// SQL only: the frozen reference still carries an observed model into a new session.
it("keeps a lane's observed model across reopen only for the same native session", async () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  sql.recordSession(t.id, "claude", "kept", "observed-a", "a");
  sql.recordSession(t.id, "claude", "replaced", "observed-b", "b");
  sql.recordSession(t.id, "claude", "kept", null, "a");
  sql.recordSession(t.id, "claude", "replacement", null, "b");
  await reopen();
  expect(sql.sessionsForThread(t.id)).toMatchObject([
    { profile_id: "a", native_session_id: "kept", last_observed_model: "observed-a" },
    { profile_id: "b", native_session_id: "replacement", last_observed_model: null },
  ]);
});

// SQL only: the frozen reference predates the recorded folder.
it("hands a turn its session's creation folder across reopen, never an earlier session's", async () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const resumes = () => [sql.resumeMap(t.id, "a").agy, sql.resumeMapAuto(t.id).agy];
  sql.recordSession(t.id, "agy", "first", null, "a", null, "/tmp/proj");
  await reopen();
  const first = { sessionId: "first", profileId: "a", originCwd: "/tmp/proj" };
  expect(resumes()).toEqual([first, first]);
  sql.recordSession(t.id, "agy", "second", null, "a");
  const second = { sessionId: "second", profileId: "a" };
  expect(resumes()).toEqual([second, second]);
});

// SQL only: the frozen reference predates a delivery that failed.
it("keeps on a turn, across reopen, that earlier messages were not passed to its model", async () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const fresh = {
    kind: "fresh",
    packet_turns: 0,
    summarized: false,
    lane_switched_from: null,
  } as const;
  const stamps = [fresh, { ...fresh, degraded: true as const }];
  for (const stamp of stamps) sql.setTurnContinuity(sql.createTurn(t.id, "message").id, stamp);
  await reopen();
  expect(sql.turnsFor(t.id).map(({ continuity }) => continuity)).toEqual(stamps);
});

it("atomically transfers a Claude native binding with its checkpoint and only stales the matching source", () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const turn = sql.createTurn(t.id, "verified moved session");
  sql.recordSession(t.id, "claude", "moved", null, "a", turn.id);
  sql.recordSession(t.id, "claude", "untouched", null, "c");
  sql.recordSession(t.id, "codex", "moved", null, "a");
  sql.recordSession(t.id, "claude", "moved", null, "b");
  expect(sql.resumeMap(t.id, "a")).toEqual({ codex: { sessionId: "moved", profileId: "a" } });
  expect(sql.resumeMap(t.id, "b").claude).toEqual({ sessionId: "moved", profileId: "b" });
  expect(sql.resumeMap(t.id, "c").claude?.sessionId).toBe("untouched");
  expect(sql.laneCheckpoint(t.id, "claude", "b")).toBe(turn.id);
});

// SQL only: in the frozen reference no session moves.
it("records a moved session, in one write, where it stands and not where its new lane stood", () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const seen = sql.createTurn(t.id, "seen").id;
  const later = sql.createTurn(t.id, "later").id;
  const lane = (profileId: string) => [
    sql.laneCheckpoint(t.id, "claude", profileId),
    sql.resumeMap(t.id, profileId).claude?.sessionId,
  ];
  // a's session has seen the first turn, c's no turn yet. b and d stand at the second.
  sql.recordSession(t.id, "claude", "from-a", null, "a", seen);
  sql.recordSession(t.id, "claude", "from-c", null, "c");
  sql.recordSession(t.id, "claude", "b-own", null, "b", later);
  sql.recordSession(t.id, "claude", "d-own", null, "d", later);
  const revision = sql.revision(t.id);
  sql.recordSession(t.id, "claude", "from-a", null, "b");
  expect(sql.revision(t.id)).toBe(revision + 1);
  sql.recordSession(t.id, "claude", "from-c", null, "d");
  expect(sql.revision(t.id)).toBe(revision + 2);
  expect(["a", "b", "c", "d"].map(lane)).toEqual([
    [null, undefined],
    [seen, "from-a"],
    [null, undefined],
    [null, "from-c"],
  ]);
});

// SQL only: in the frozen reference the caller sets a lane's mark, apart from its session.
it("keeps a lane at the last turn its own session has seen, until that session answers one", async () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const [first, second] = ["first", "second"].map((prompt) => sql.createTurn(t.id, prompt).id);
  const record = (session: string, answered?: string) => {
    const revision = sql.revision(t.id);
    sql.recordSession(t.id, "claude", session, null, "a", answered);
    expect(sql.revision(t.id)).toBe(revision + 1);
    return lane();
  };
  const lane = () => [
    sql.laneCheckpoint(t.id, "claude", "a"),
    sql.resumeMap(t.id, "a").claude?.sessionId,
  ];
  expect(record("one")).toEqual([null, "one"]);
  expect(record("one", first)).toEqual([first, "one"]);
  // The second turn resumes that session, then opens another one in its place.
  expect(record("one")).toEqual([first, "one"]);
  expect(record("two")).toEqual([null, "two"]);
  await reopen();
  expect(lane()).toEqual([null, "two"]);
  expect(record("two", second)).toEqual([second, "two"]);
});

/** Where each account's lane stands: its mark, the date of that mark, its live session. */
function lanes(threadId: string, accounts: string[]) {
  const marks = sql.laneCheckpointsForThread(threadId);
  return accounts.map((profileId) => {
    const mark = marks.find((row) => row.harness_id === "claude" && row.profile_id === profileId);
    return [mark?.turn_id, mark?.updated_at, sql.resumeMap(threadId, profileId).claude?.sessionId];
  });
}
const minute = (n: number) => `2030-01-01T00:0${n}:00.000Z`;

// SQL only: in the frozen reference no session moves.
it.each([
  { since: "nothing else happened", holder: "a" },
  { since: "it moved to b", holder: "b", move: ["thread's", "b"] },
  { since: "a losing candidate opened one on its lane", holder: "a", move: ["another", "a"] },
] as const)("records an answer where its session is now, when $since", async ({ holder, move }) => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const [first, second] = ["first", "second"].map((prompt) => sql.createTurn(t.id, prompt).id);
  sql.recordSession(t.id, "claude", "thread's", null, "a", first);
  // The second turn resumes the session on a.
  clock.at = minute(1);
  sql.recordSession(t.id, "claude", "thread's", null, "a");
  if (move) sql.recordSession(t.id, "claude", move[0], null, move[1]);
  clock.at = minute(2);
  sql.recordSession(t.id, "claude", "thread's", "answered-with", "a", second);
  const stands = [second, minute(2), "thread's"];
  const empty = [undefined, undefined, undefined];
  expect(lanes(t.id, ["a", "b"])).toEqual(holder === "a" ? [stands, empty] : [empty, stands]);
  // The next message without a pinned account goes on there.
  expect(sql.accountBindings(t.id)).toEqual({ claude: holder });
  expect(sql.resumeMapAuto(t.id).claude).toEqual({ sessionId: "thread's", profileId: holder });
  await reopen();
  expect(sql.sessionsForThread(t.id).filter(({ state }) => state === "live")).toMatchObject([
    { profile_id: holder, last_observed_model: "answered-with" },
  ]);
});

// SQL only: the frozen reference dates a mark when it is written.
it("dates a lane's mark by the answer, not by a later start or move", () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const [first, second] = ["first", "second"].map((prompt) => sql.createTurn(t.id, prompt).id);
  sql.recordSession(t.id, "claude", "one", null, "a", first);
  clock.at = minute(1);
  sql.recordSession(t.id, "claude", "two", null, "b", second);
  const b = [second, minute(1), "two"];
  // a tries again, on its lane and then on c, and answers neither time.
  clock.at = minute(2);
  sql.recordSession(t.id, "claude", "one", null, "a");
  expect(lanes(t.id, ["a", "b", "c"])).toEqual([
    [first, minute(0), "one"],
    b,
    [undefined, undefined, undefined],
  ]);
  clock.at = minute(3);
  sql.recordSession(t.id, "claude", "one", null, "c");
  expect(lanes(t.id, ["a", "b", "c"])).toEqual([
    [undefined, undefined, undefined],
    b,
    [first, minute(0), "one"],
  ]);
});

// An older engine could leave one session live on two lanes.
it.each([
  { marks: "at the same turn", a: "first", b: "first", kept: "first" },
  { marks: "at different turns", a: "first", b: "second", kept: null },
  { marks: "at a turn and at none", a: "first", b: null, kept: null },
])("leaves one live lane of a session that stood on two, $marks", ({ a, b, kept }) => {
  for (const start of ["a", "b", "c"]) {
    const t = sql.createThread({ repoRoot: "/tmp/proj" });
    const turns = ["first", "second"].map((prompt) => sql.createTurn(t.id, prompt));
    const turnId = (name: string | null) => turns.find(({ prompt }) => prompt === name)?.id;
    sql.recordSession(t.id, "claude", "shared", null, "a", turnId(a));
    const second = { ...sql.sessionsForThread(t.id)[0]!, id: `second-${start}`, profile_id: "b" };
    const seen = turnId(b);
    const prepared = prepareThreadMutation(sql.blobs, {
      sessions: [second],
      checkpoints: seen ? [makeLaneCheckpoint(t.id, "claude", "b", seen)] : [],
    });
    store.transaction(() => applyThreadMutation(store, sql.generation.pid, prepared, clock.at));
    expect(["a", "b"].map((lane) => sql.resumeMap(t.id, lane).claude?.sessionId)).toEqual([
      "shared",
      "shared",
    ]);
    for (const lane of ["a", "b"]) {
      expect(sql.laneCheckpoint(t.id, "claude", lane)).toBe(turnId(kept) ?? null);
    }
    sql.recordSession(t.id, "claude", "shared", null, start);
    expect(lanes(t.id, ["a", "b", "c"]).map(([mark, , session]) => [mark, session])).toEqual(
      ["a", "b", "c"].map((lane) =>
        lane === start ? [turnId(kept), "shared"] : [undefined, undefined],
      ),
    );
  }
});

// SQL only: in the frozen reference an answer says nothing of its session.
it("leaves a session out of use whose account was removed before it answered", () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const [first, second] = ["first", "second"].map((prompt) => sql.createTurn(t.id, prompt).id);
  sql.recordSession(t.id, "claude", "own", null, "a", first);
  // The second turn resumes it.
  sql.recordSession(t.id, "claude", "own", null, "a");
  sql.invalidateCredentialProfile("claude", "a");
  const removed = sql.sessionsForThread(t.id);
  sql.recordSession(t.id, "claude", "own", null, "a", second);
  expect(sql.sessionsForThread(t.id)).toEqual(removed);
  expect(lanes(t.id, ["a"])).toEqual([[first, minute(0), undefined]]);
  // An account with that id is there again.
  sql.recordSession(t.id, "claude", "new", null, "a");
  sql.recordSession(t.id, "claude", "new", null, "a", second);
  expect(lanes(t.id, ["a"])).toEqual([[second, minute(0), "new"]]);
});

// SQL only: the frozen reference resumes one of the two sessions where the other one stood.
it.each([
  { rows: [null, "named"], last: null },
  { rows: [null, "named"], last: "named" },
  { rows: ["named", null], last: null },
  { rows: ["named", null], last: "named" },
])("goes on with the last to answer once $rows are one account: $last", ({ rows, last }) => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const [first, second, third] = ["first", "second", "third"].map(
    (prompt) => sql.createTurn(t.id, prompt).id,
  );
  const session = (login: string | null) => `session of ${login}`;
  const answers = (login: string | null, turnId: string | undefined) =>
    sql.recordSession(t.id, "claude", session(login), null, login, turnId);
  for (const login of rows) sql.recordSession(t.id, "claude", session(login), null, login);
  clock.at = minute(1);
  answers(last === null ? "named" : null, first);
  clock.at = minute(2);
  answers(last, second);
  clock.at = minute(3);
  sql.migrateNullProfileContinuity("claude", "named");
  const own = { claude: { sessionId: session(last), profileId: "named" } };
  const resumed = () => [sql.resumeMap(t.id, "named"), sql.resumeMapAuto(t.id)];
  expect(resumed()).toEqual([own, own]);
  expect(lanes(t.id, ["named"])).toEqual([[second, minute(2), session(last)]]);
  // Its next answer is its own, in its own row.
  clock.at = minute(4);
  sql.recordSession(t.id, "claude", session(last), null, "named", third);
  expect(resumed()).toEqual([own, own]);
  expect(lanes(t.id, ["named"])).toEqual([[third, minute(4), session(last)]]);
  expect(sql.sessionsForThread(t.id).map((row) => row.native_session_id)).toEqual(
    rows.map((login) => (login === last ? session(last) : null)),
  );
  clock.at = minute(5);
  sql.rollbackProfileContinuity("claude", "named");
  expect(sql.resumeMap(t.id, null).claude?.sessionId).toBe(session(last));
  expect(sql.laneCheckpoint(t.id, "claude", null)).toBe(third);
  sql.migrateNullProfileContinuity("claude", "named");
  expect(resumed()).toEqual([own, own]);
  expect(lanes(t.id, ["named"])).toEqual([[third, minute(4), session(last)]]);
});

it.each([null, "named"])(
  "carries only the last starter's own mark through both directions (%s)",
  (last) => {
    for (const answered of [false, true]) {
      const t = sql.createThread({});
      const first = sql.createTurn(t.id, "first").id;
      const second = sql.createTurn(t.id, "second").id;
      clock.at = minute(0);
      sql.recordSession(t.id, "claude", "winner", null, last, answered ? first : undefined);
      clock.at = minute(1);
      sql.recordSession(t.id, "claude", "other", null, last === null ? "named" : null, second);
      clock.at = minute(2);
      sql.recordSession(t.id, "claude", "winner", null, last);
      clock.at = minute(3);
      for (const to of ["named", null, "named"]) {
        if (to) sql.migrateNullProfileContinuity("claude", to);
        else sql.rollbackProfileContinuity("claude", "named");
        expect(sql.resumeMap(t.id, to).claude?.sessionId).toBe("winner");
        expect(sql.laneCheckpoint(t.id, "claude", to)).toBe(answered ? first : null);
        expect(sql.sessionsForThread(t.id).filter((r) => r.state === "live")).toMatchObject([
          { native_session_id: "winner", updated_at: minute(2) },
        ]);
      }
    }
  },
);

it.each(["start", "move", "rollback", "migrate"])(
  "hydrates an ambiguous imported lane before and after %s",
  (operation) => {
    const t = sql.createThread({});
    const first = sql.createTurn(t.id, "first").id;
    sql.recordSession(t.id, "claude", "first-sid", null, "named", first);
    const extra = {
      ...sql.sessionsForThread(t.id)[0]!,
      id: "legacy-second",
      native_session_id: "latest",
      updated_at: minute(1),
    };
    const prepared = prepareThreadMutation(sql.blobs, { sessions: [extra] });
    store.transaction(() => applyThreadMutation(store, sql.generation.pid, prepared, clock.at));
    expect(sql.resumeMap(t.id, "named").claude?.sessionId).toBe("latest");
    expect(sql.laneCheckpointsForThread(t.id)).toEqual([]);
    const to = operation === "rollback" ? null : operation === "move" ? "new" : "named";
    if (operation === "rollback") sql.rollbackProfileContinuity("claude", "named");
    else if (operation === "migrate") sql.migrateNullProfileContinuity("claude", "named");
    else sql.recordSession(t.id, "claude", "latest", null, to);
    expect(sql.resumeMap(t.id, to).claude?.sessionId).toBe("latest");
    expect(sql.laneCheckpointsForThread(t.id)).toEqual([]);
    expect(sql.sessionsForThread(t.id).filter((r) => r.state === "live")).toHaveLength(1);
  },
);

it("retires only a rejected session still held by that exact lane", async () => {
  const t = sql.createThread({});
  const first = sql.createTurn(t.id, "first").id;
  sql.recordSession(t.id, "claude", "old", null, "a", first);
  sql.recordSession(t.id, "claude", "old", null, "b");
  sql.recordSession(t.id, "claude", "replacement", null, "a");
  sql.recordSession(t.id, "claude", "replacement", null, "a", first);
  sql.recordSession(t.id, "codex", "old", null, "b", first);
  const revision = sql.revision(t.id);
  sql.rejectSession(t.id, "claude", "a", "old");
  expect(sql.revision(t.id)).toBe(revision);
  sql.rejectSession(t.id, "claude", "b", "old");
  sql.rejectSession(t.id, "claude", "b", "old");
  await reopen();
  expect(sql.revision(t.id)).toBe(revision + 1);
  expect(lanes(t.id, ["a", "b"])).toEqual([
    [first, minute(0), "replacement"],
    [undefined, undefined, undefined],
  ]);
  expect(sql.resumeMap(t.id, "b").codex?.sessionId).toBe("old");
  expect(sql.laneCheckpoint(t.id, "codex", "b")).toBe(first);
});

// SQL only: in the frozen reference the login that gets its id comes out as the latest account.
it("goes on with the account that answered last after another login got its id", () => {
  const t = sql.createThread({ repoRoot: "/tmp/proj" });
  const [first, second] = ["first", "second"].map((prompt) => sql.createTurn(t.id, prompt).id);
  sql.recordSession(t.id, "claude", "unnamed's", null, null, first);
  clock.at = minute(1);
  sql.recordSession(t.id, "claude", "b's", null, "b", second);
  clock.at = minute(2);
  sql.migrateNullProfileContinuity("claude", "named");
  expect(sql.accountBindings(t.id)).toEqual({ claude: "b" });
  expect(sql.resumeMapAuto(t.id).claude?.sessionId).toBe("b's");
  expect(lanes(t.id, ["named"])).toEqual([[first, minute(0), "unnamed's"]]);
});
