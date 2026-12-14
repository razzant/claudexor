/**
 * Start claims (razzant/ouroboros#5147) on the real SQL owners: issue, the acceptance that
 * consumes a claim in its own transaction, settle, the seal that refuses every later
 * acceptance, history retention and the flusher barrier. No socket, HTTP or harness.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hashJson } from "@claudexor/util";
import { queryPlan } from "./retention.js";
import { RETENTION_AGE_REVISIT_MS } from "./retention-pages.js";
import { StartClaimPruner } from "./start-claim-retention.js";
import type { StartClaimRecord, StartClaimSettle } from "./start-claims.js";
import { sourceSqlFixture } from "./test-support/source-sql-fixture.js";
import { afterEachClosed } from "../../../cli/src/test-support/after-each-closed.js";

const cleanup: Array<() => void | Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const fn of cleanup.splice(0).reverse()) await fn();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

async function fixture(now?: () => Date) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-start-claims-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  return openFixture(root, now);
}

async function openFixture(root: string, now?: () => Date) {
  const f = await sourceSqlFixture(root, now);
  cleanup.push(() => f.close());
  return {
    ...f,
    root,
    records: () =>
      (f.store.prepare("SELECT id FROM command ORDER BY rowid").all() as Array<{ id: string }>).map(
        ({ id }) => f.graph.commands.findById(id)!.get(id)!,
      ),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const RUN = { mode: "ask", prompt: "Review the staged candidate", scope: { kind: "none" } };
const KEY = "attempt-1";
const DAY = 86_400_000;

const issueRun = (f: Fixture, request: unknown = RUN, key = KEY) =>
  f.graph.threads.issueStartClaim({ operation: "run.create", threadId: null, key, request });

/** A one-shot acceptance exactly as the claimed control route records it. */
const acceptRun = (
  f: Fixture,
  id: string,
  options: { request?: unknown; key?: string; startClaim?: string } = {},
) =>
  f.graph.commands.current().accept({
    id,
    params: options.request ?? RUN,
    idempotencyKey: options.key ?? KEY,
    clientId: "control-api",
    ...(options.startClaim === undefined ? {} : { startClaim: options.startClaim }),
  });

const settle = (
  f: Fixture,
  claim: StartClaimRecord,
  key = KEY,
  overrides: Partial<Omit<StartClaimSettle, "claimId" | "key">> = {},
) =>
  f.graph.threads.settleStartClaim({
    claimId: claim.claimId,
    operation: claim.operation,
    threadId: claim.threadId,
    key,
    requestDigest: claim.requestDigest,
    ...overrides,
  });

const claimRow = (f: Fixture, id: string) =>
  f.store.prepare("SELECT state,target_kind,target_id FROM start_claim WHERE id=?").get(id);
const count = (f: Fixture, table: string) =>
  (f.store.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const pruneClaims = (f: Fixture, now: number) => f.graph.commands.pruneHistory(500, 30 * DAY, now);

const refusal = (code: string, extra: Record<string, unknown> = {}) =>
  expect.objectContaining({ code, ...extra });

describe("start claims of one-shot runs", () => {
  it("issues one claim per key and request, binding the digest the create records", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    expect(claim).toMatchObject({
      operation: "run.create",
      threadId: null,
      state: "open",
      target: null,
      decidedAt: null,
      requestDigest: hashJson(RUN),
    });
    expect(claim.claimId).toMatch(/^sc-[0-9a-f]{32}$/);
    expect(issueRun(f)).toEqual(claim);
    expect(() => issueRun(f, { ...RUN, prompt: "another request" })).toThrow(
      refusal("idempotency_conflict", { status: 409 }),
    );
    expect(count(f, "start_claim")).toBe(1);
  });

  it("is consumed by the acceptance that records its request, and settle answers that job", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    expect(acceptRun(f, "job-1", { startClaim: claim.claimId }).reused).toBe(false);
    expect(claimRow(f, claim.claimId)).toEqual({
      state: "consumed",
      target_kind: "command",
      target_id: "job-1",
    });
    const decision = settle(f, claim);
    expect(decision).toMatchObject({
      claimId: claim.claimId,
      state: "consumed",
      target: { kind: "command", id: "job-1" },
      availability: "available",
      commandId: "job-1",
    });
    expect(settle(f, claim)).toEqual(decision);
    // A replayed claimed create answers the same job and leaves the decision as it was.
    expect(acceptRun(f, "job-2", { startClaim: claim.claimId })).toMatchObject({
      reused: true,
      record: { id: "job-1" },
    });
    expect(count(f, "command")).toBe(1);
    expect(settle(f, claim)).toEqual(decision);
  });

  it("seals an open claim on settle; no acceptance carrying it or its key follows", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    const decision = settle(f, claim);
    expect(decision).toMatchObject({
      state: "settled",
      target: null,
      commandId: null,
    });
    expect(decision.decidedAt).toEqual(expect.any(String));
    expect(() => acceptRun(f, "late", { startClaim: claim.claimId })).toThrow(
      refusal("start_claim_settled", { status: 409 }),
    );
    // The plain create under the claimed key cannot outflank the seal.
    expect(() => acceptRun(f, "late-plain")).toThrow(refusal("start_claim_settled"));
    expect(() => f.graph.threads.matchStartClaim(claim.claimId, issueInput())).toThrow(
      refusal("start_claim_settled"),
    );
    expect(count(f, "command")).toBe(0);
    expect(count(f, "idempotency")).toBe(0);
    expect(settle(f, claim)).toEqual(decision);
    // Issuing again answers the sealed claim, never a fresh one for the same attempt.
    expect(issueRun(f)).toMatchObject({ claimId: claim.claimId, state: "settled" });
  });

  it("is consumed by a plain create of the same request; another request under its key conflicts", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    expect(() => acceptRun(f, "other", { request: { ...RUN, prompt: "another request" } })).toThrow(
      refusal("idempotency_conflict"),
    );
    acceptRun(f, "plain");
    expect(settle(f, claim)).toMatchObject({
      state: "consumed",
      target: { kind: "command", id: "plain" },
      commandId: "plain",
    });
  });

  it("observes a plain run without changing its work admission or exact replay", async () => {
    const f = await fixture();
    acceptRun(f, "first");
    const claim = issueRun(f);
    expect(claim).toMatchObject({ state: "consumed", target: { kind: "command", id: "first" } });
    expect(f.graph.threads.proveClaimedStart("first")).toBeNull();
    for (const options of [{}, { startClaim: claim.claimId }])
      expect(acceptRun(f, "replay", options)).toMatchObject({
        reused: true,
        record: { id: "first" },
      });
    expect(f.records().map((job) => job.id)).toEqual(["first"]);
    expect(settle(f, claim)).toMatchObject({
      state: "consumed",
      availability: "available",
      commandId: "first",
    });
  });

  it("checks the claim's tuple before every decision", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    const cases = [
      [{ operation: "thread.turn.create" }, KEY, "operation"],
      [{ threadId: "th-other" }, KEY, "threadId"],
      [{}, "another-key", "idempotencyKey"],
      [{ requestDigest: `sha256:${"0".repeat(64)}` }, KEY, "requestDigest"],
    ] as const;
    for (const [overrides, key, field] of cases)
      expect(() => settle(f, claim, key, overrides)).toThrow(
        refusal("start_claim_mismatch", { status: 409, context: { field } }),
      );
    expect(() => settle(f, { ...claim, claimId: "sc-missing" })).toThrow(
      refusal("start_claim_not_found", { status: 404 }),
    );
    expect(() => acceptRun(f, "x", { key: "another-key", startClaim: claim.claimId })).toThrow(
      refusal("start_claim_mismatch", { context: { field: "idempotencyKey" } }),
    );
    expect(() =>
      acceptRun(f, "y", { request: { ...RUN, prompt: "another" }, startClaim: claim.claimId }),
    ).toThrow(refusal("start_claim_mismatch", { context: { field: "requestDigest" } }));
    expect(() => acceptRun(f, "z", { startClaim: "sc-missing" })).toThrow(
      refusal("start_claim_not_found"),
    );
    expect(claimRow(f, claim.claimId)).toMatchObject({ state: "open" });
    expect(count(f, "command")).toBe(0);
  });

  it("matches a claimed create only in the claim's own partition generation", async () => {
    const f = await fixture();
    const project = join(f.root, "project");
    mkdirSync(project);
    f.graph.threads.registerProject({ root: project, idempotencyKey: project, clientId: "test" });
    const inProject = { ...RUN, scope: { kind: "project", root: project } };
    const claim = issueRun(f, inProject);
    expect(f.graph.threads.matchStartClaim(claim.claimId, issueInput(inProject))).toEqual(claim);
    expect(() => f.graph.threads.matchStartClaim(claim.claimId, issueInput())).toThrow(
      refusal("start_claim_mismatch", { context: { field: "generation" } }),
    );
    expect(() =>
      f.graph.threads.matchStartClaim(claim.claimId, { ...issueInput(inProject), key: "other" }),
    ).toThrow(refusal("start_claim_mismatch", { context: { field: "idempotencyKey" } }));
  });
});

function issueInput(request: unknown = RUN) {
  return { operation: "run.create" as const, threadId: null, key: KEY, request };
}

describe("start claims of thread turns", () => {
  function turnRequest(f: Fixture) {
    const thread = f.graph.threads.createThread({});
    const body = { prompt: "Check the candidate" };
    const request = { threadId: thread.id, body };
    const issue = () =>
      f.graph.threads.issueStartClaim({
        operation: "thread.turn.create",
        threadId: thread.id,
        key: KEY,
        request,
      });
    const create = (startClaim?: string) =>
      f.graph.threads.createTurn(thread.id, body.prompt, {
        idempotency: {
          key: KEY,
          client: "control-api",
          request,
          ...(startClaim === undefined ? {} : { startClaim }),
        },
      });
    return { thread, body, request, issue, create };
  }

  function turnClaim(f: Fixture) {
    const turn = turnRequest(f);
    return { ...turn, claim: turn.issue() };
  }

  it("observes a plain turn's first job without governing it or following its Retry", async () => {
    const f = await fixture();
    const { thread, body, request, issue, create } = turnRequest(f);
    const turn = create();
    const commands = f.graph.commands.current();
    const input = {
      id: "plain-original",
      params: { ...RUN, prompt: body.prompt, threadId: thread.id, turnId: turn.id },
      idempotencyKey: KEY,
      clientId: "control-api",
      operation: "thread.turn.create",
      idempotencyParams: request,
    };
    commands.accept(input);
    const claim = issue();
    expect(f.graph.threads.proveClaimedStart(input.id)).toBeNull();
    expect(commands.find({ ...input, startClaim: claim.claimId })?.id).toBe(input.id);
    commands.update(input.id, { state: "cancelled", finishedAt: new Date().toISOString() });
    commands.prune([input.id]);
    commands.accept({
      ...input,
      id: "explicit-retry",
      operation: "thread.turn.retry",
      idempotencyKey: "retry",
    });
    expect(() => commands.find({ ...input, startClaim: claim.claimId })).toThrow(
      refusal("thread_turn_initial_dispatch_closed"),
    );
    expect(settle(f, claim)).toMatchObject({
      commandId: input.id,
      availability: "unretained",
      sealedAt: null,
    });
    expect(f.records().map((job) => job.id)).toEqual(["explicit-retry"]);
  });

  it("keeps the first command's identity after cancel, prune, restart and explicit Retry", async () => {
    const f = await fixture();
    const { thread, body, request, claim, create } = turnClaim(f);
    const turn = create(claim.claimId);
    const input = {
      id: "original",
      params: { ...RUN, prompt: body.prompt, threadId: thread.id, turnId: turn.id },
      idempotencyKey: KEY,
      clientId: "control-api",
      operation: "thread.turn.create",
      idempotencyParams: request,
    };
    const store = f.graph.commands.current();
    store.accept({ ...input, startClaim: claim.claimId });
    store.update(input.id, { state: "cancelled", finishedAt: new Date().toISOString() });
    store.prune([input.id]);
    expect(settle(f, claim)).toMatchObject({
      commandId: input.id,
      availability: "unretained",
      sealedAt: null,
    });
    await f.store.flushed();
    await f.close();
    const restored = await openFixture(f.root);
    const next = restored.graph.commands.current();
    for (const startClaim of [undefined, claim.claimId])
      expect(() =>
        next.accept({ ...input, id: "late", ...(startClaim ? { startClaim } : {}) }),
      ).toThrow(refusal("thread_turn_initial_dispatch_closed"));
    next.accept({
      ...input,
      id: "explicit-retry",
      operation: "thread.turn.retry",
      idempotencyKey: "retry",
    });
    expect(settle(restored, claim)).toMatchObject({
      commandId: input.id,
      availability: "unretained",
      sealedAt: null,
    });
    expect(restored.records().map((job) => job.id)).toEqual(["explicit-retry"]);
  });

  it("is consumed by the turn write; the turn's dispatch is admitted as the turn's", async () => {
    const f = await fixture();
    const { thread, body, request, claim, create } = turnClaim(f);
    const turn = create(claim.claimId);
    expect(claimRow(f, claim.claimId)).toEqual({
      state: "consumed",
      target_kind: "turn",
      target_id: turn.id,
    });
    // A watcher cannot decide the first command while preflight is still open.
    expect(() => settle(f, claim, KEY, { observeOnly: true })).toThrow(
      refusal("start_claim_pending"),
    );
    f.graph.commands.current().accept({
      id: "job-turn",
      params: { ...RUN, prompt: body.prompt, threadId: thread.id, turnId: turn.id },
      idempotencyKey: KEY,
      clientId: "control-api",
      operation: "thread.turn.create",
      idempotencyParams: request,
    });
    expect(settle(f, claim)).toMatchObject({
      state: "consumed",
      target: { kind: "turn", id: turn.id },
      commandId: "job-turn",
    });
    // A replayed claimed create answers the recorded turn without another write.
    expect(create(claim.claimId).id).toBe(turn.id);
    expect(f.graph.threads.turnsFor(thread.id)).toHaveLength(1);
  });

  it("refuses the turn write, claimed or plain, once settle has sealed the claim", async () => {
    const f = await fixture();
    const { thread, claim, create } = turnClaim(f);
    expect(settle(f, claim)).toMatchObject({ state: "settled", target: null });
    expect(() => create(claim.claimId)).toThrow(refusal("start_claim_settled"));
    expect(() => create()).toThrow(refusal("start_claim_settled"));
    expect(f.graph.threads.turnsFor(thread.id)).toEqual([]);
  });

  it("is consumed by a plain turn create of the same request", async () => {
    const f = await fixture();
    const { claim, create } = turnClaim(f);
    const turn = create();
    expect(settle(f, claim)).toMatchObject({
      state: "consumed",
      target: { kind: "turn", id: turn.id },
    });
  });

  it("binds its thread on settle; a trashed or missing thread takes no new claim", async () => {
    const f = await fixture();
    const { thread, request, claim } = turnClaim(f);
    expect(() => settle(f, claim, KEY, { threadId: null })).toThrow(
      refusal("start_claim_mismatch", { context: { field: "threadId" } }),
    );
    expect(() => settle(f, claim, KEY, { operation: "run.create" })).toThrow(
      refusal("start_claim_mismatch", { context: { field: "operation" } }),
    );
    f.graph.threads.trashThread(thread.id);
    const issue = (threadId: string, key: string) => () =>
      f.graph.threads.issueStartClaim({
        operation: "thread.turn.create",
        threadId,
        key,
        request: { ...request, threadId },
      });
    expect(issue(thread.id, "next")).toThrow(refusal("thread_trashed", { status: 409 }));
    expect(issue("th-missing", "missing")).toThrow(refusal("thread_not_found", { status: 404 }));
    // The claim issued before the trash still settles: nothing carried it, so it is refused.
    expect(settle(f, claim)).toMatchObject({ state: "settled", target: null });
  });
});

describe("start claim retention", () => {
  it("ages out a purged runless turn's claim without reviving its create", async () => {
    const old = new Date("2026-12-01T00:00:00.000Z");
    const f = await fixture(() => old);
    const { id: threadId } = f.graph.threads.createThread({});
    const request = { threadId, body: { prompt: "retire this turn" } };
    const claim = f.graph.threads.issueStartClaim({
      operation: "thread.turn.create",
      threadId,
      key: KEY,
      request,
    });
    const turn = f.graph.threads.createTurn(threadId, request.body.prompt, {
      idempotency: { key: KEY, client: "control-api", request, startClaim: claim.claimId },
    });
    f.graph.threads.setTurnEnqueueError(turn.id, {
      code: "preflight_unavailable",
      message: "Temporarily refused before enqueue.",
      retryable: true,
      required_actions: [],
      context: {},
    });
    const now = old.getTime() + 40 * DAY;
    pruneClaims(f, now);
    expect(claimRow(f, claim.claimId)).toBeDefined(); // Active, still admissible.
    const { digest } = (await f.graph.threads.threadClosure(threadId))!;
    f.graph.threads.retireThread(
      threadId,
      {
        operationId: "purge-before-aging",
        exportId: `sha256:${"e".repeat(64)}`,
        closureDigest: digest,
        contentDigest: `sha256:${"c".repeat(64)}`,
        laneDigest: `sha256:${"f".repeat(64)}`,
      },
      [],
    );
    expect(f.graph.threads.getThread(threadId)?.state).toBe("purged");
    const frozenRead = () => ({
      thread: f.store.prepare("SELECT * FROM thread WHERE id=?").get(threadId),
      turn: f.store.prepare("SELECT * FROM turn WHERE id=?").get(turn.id),
      events: count(f, "event"),
    });
    const frozen = frozenRead();
    expect(settle(f, claim)).toMatchObject({
      target: { kind: "turn", id: turn.id },
      sealedAt: expect.any(String),
    });
    expect(frozenRead()).toEqual(frozen);
    const refused = {
      code: "late_callback",
      message: "A late report",
      retryable: true,
      required_actions: [],
      context: {},
    };
    f.graph.threads.setTurnEnqueueError(turn.id, refused, true);
    f.graph.threads.setTurnEnqueueError(turn.id, refused);
    expect(frozenRead()).toEqual(frozen);
    pruneClaims(f, now + RETENTION_AGE_REVISIT_MS);
    expect(claimRow(f, claim.claimId)).toBeUndefined();
    expect(() => settle(f, claim)).toThrow(refusal("start_claim_not_found"));
    expect(() =>
      f.graph.commands.current().accept({
        id: "late-dispatch",
        params: { ...RUN, threadId, turnId: turn.id },
        operation: "thread.turn.create",
        idempotencyKey: KEY,
        clientId: "control-api",
        idempotencyParams: request,
      }),
    ).toThrow(refusal("thread_purged"));
    expect(count(f, "command")).toBe(0);
  });

  it("forgets claims unchanged for the retention; a forgotten claim refuses its create and proves nothing", async () => {
    let clock = new Date("2026-12-01T00:00:00.000Z");
    const f = await fixture(() => clock);
    const open = issueRun(f, RUN, "open-key");
    const sealedClaim = issueRun(f, RUN, "sealed-key");
    settle(f, sealedClaim, "sealed-key");
    // A real claimed create can pass this check, then lose its claim while
    // preflight is still pending. The later acceptance must still refuse it.
    expect(
      f.graph.threads.matchStartClaim(open.claimId, { ...issueInput(), key: "open-key" }),
    ).toEqual(open);
    clock = new Date("2026-12-20T00:00:00.000Z");
    const fresh = issueRun(f, RUN, "fresh-key");

    // A pass with nothing aged reads and writes nothing else.
    const transaction = vi.spyOn(f.store, "transaction");
    pruneClaims(f, Date.parse("2026-12-31T00:00:00.000Z"));
    expect(transaction).not.toHaveBeenCalled();
    transaction.mockRestore();

    pruneClaims(f, Date.parse("2027-01-05T00:00:00.000Z"));
    expect(f.graph.commands.hasMoreBacklog()).toBe(false);
    expect(
      (f.store.prepare("SELECT id FROM start_claim").all() as Array<{ id: string }>).map(
        (row) => row.id,
      ),
    ).toEqual([fresh.claimId]);

    for (const [claim, key] of [
      [open, "open-key"],
      [sealedClaim, "sealed-key"],
    ] as const) {
      expect(() => settle(f, claim, key)).toThrow(
        refusal("start_claim_not_found", { status: 404 }),
      );
      expect(() => acceptRun(f, `late-${key}`, { key, startClaim: claim.claimId })).toThrow(
        refusal("start_claim_not_found"),
      );
    }
    expect(count(f, "command")).toBe(0);
    // Forgetting the old claim does not permanently reserve its key. Issuing
    // again can mint a new claim, but the old claim ID still cannot start work.
    const reissued = issueRun(f, RUN, "sealed-key");
    expect(reissued.claimId).not.toBe(sealedClaim.claimId);
    expect(reissued.state).toBe("open");
    expect(() =>
      acceptRun(f, "old-id", { key: "sealed-key", startClaim: sealedClaim.claimId }),
    ).toThrow(refusal("start_claim_not_found"));
    expect(count(f, "command")).toBe(0);
  });

  it("walks protected equal-age pages on the router's real prune path without rescanning them", async () => {
    const old = "2026-12-01T00:00:00.000Z";
    const f = await fixture(() => new Date(old));
    const thread = f.graph.threads.createThread({});
    const { pid } = f.store.prepare("SELECT pid FROM thread WHERE id=?").get(thread.id) as {
      pid: number;
    };
    // Old but still protected by distinct runless turns. Seed in bulk so the
    // fixture exercises the query, rather than the cost of creating API turns.
    const sequence =
      "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<205)";
    f.store.transaction(() => {
      f.store
        .prepare(
          `${sequence} INSERT INTO turn(id,pid,thread_id,ordinal,created_at,prompt_sha,body)
          SELECT printf('tn-fixture-%03d',n),?1,?2,n,?3,'',x'7b7d' FROM seq`,
        )
        .run(pid, thread.id, old);
      f.store
        .prepare(
          `${sequence} INSERT INTO start_claim
        (id,pid,key_digest,operation,request_digest,thread_id,state,target_kind,target_id,issued_at,decided_at,updated_at)
        SELECT printf('sc-0-%03d',n),?1,printf('key-%03d',n),'thread.turn.create','digest',?2,
          'consumed','turn',printf('tn-fixture-%03d',n),?3,?3,?3 FROM seq`,
        )
        .run(pid, thread.id, old);
    });
    const victim = issueRun(f); // Same timestamp; its actual claim ID sorts after the prefix.

    // Observe the SELECT actually used by the history path, including its query
    // plan and page contents. LIMIT on *eligible* results alone could still scan.
    const prepare = f.store.prepare.bind(f.store);
    let inspectPages: (() => unknown[][]) | undefined;
    const statements = vi.spyOn(f.store, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (!inspectPages && sql.startsWith("SELECT") && sql.includes("FROM start_claim c")) {
        const read = vi.spyOn(statement, "all");
        inspectPages = () =>
          read.mock.results.flatMap((result) =>
            result.type === "return" ? [result.value.map((row) => row["id"])] : [],
          );
      }
      return statement;
    });
    const now = Date.parse("2027-01-05T00:00:00.000Z");
    const transaction = vi.spyOn(f.store, "transaction");
    for (const step of [0, 1]) {
      pruneClaims(f, now + step * 2_000);
      expect(transaction).not.toHaveBeenCalled();
      expect(f.graph.commands.hasMoreBacklog()).toBe(true);
      expect(claimRow(f, victim.claimId)).toBeDefined();
    }

    pruneClaims(f, now + 4_000);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(claimRow(f, victim.claimId)).toBeUndefined();
    expect(count(f, "start_claim")).toBe(205);
    expect(f.graph.commands.hasMoreBacklog()).toBe(false);
    const inspected = inspectPages?.() ?? [];
    expect(inspected.map((page) => page.length)).toEqual([100, 100, 6]);
    expect(new Set(inspected.flat()).size).toBe(206);

    const sql = statements.mock.calls.map(([text]) => text);
    const reads = sql.filter((text) => text.includes("FROM start_claim c"));
    expect(reads).toHaveLength(3);
    const plan = queryPlan(f.store, reads[0]!).join("\n");
    expect(plan).toMatch(/SEARCH c USING INDEX start_claim_age/);
    expect(plan).toMatch(/\(updated_at,\s*id\)\s*>\s*\(\?,\s*\?\)/);
    expect(plan).toMatch(
      /SEARCH command USING (?:COVERING )?INDEX command_nonterminal_turn \(turn_id=\?\)/,
    );
    expect(plan).not.toMatch(/\bSCAN\b|TEMP B-TREE/);
    const deleteSql = sql.find((text) => text.startsWith("DELETE FROM start_claim AS c"));
    expect(queryPlan(f.store, deleteSql!).join("\n")).toMatch(/SEARCH c USING INDEX \S+ \(id=\?\)/);

    pruneClaims(f, now + 6_000);
    expect(f.graph.commands.hasMoreBacklog()).toBe(false);
    expect(inspectPages?.()).toHaveLength(3); // No extra sweep or idle backlog timer.
  });

  it("keeps a consumed claim, whatever its age, while the work it governs may still start", async () => {
    let clock = new Date("2026-12-01T00:00:00.000Z");
    const f = await fixture(() => clock);
    const commands = f.graph.commands.current();
    const finish = (id: string, state: "succeeded" | "cancelled") =>
      commands.update(id, { state, finishedAt: clock.toISOString() });
    // A run's claim, consumed by its accepted job.
    const queued = issueRun(f, RUN, "queued-key");
    acceptRun(f, "job-queued", { key: "queued-key", startClaim: queued.claimId });
    const done = issueRun(f, RUN, "done-key");
    acceptRun(f, "job-done", { key: "done-key", startClaim: done.claimId });
    finish("job-done", "succeeded");
    // A turn's claim, consumed by its turn; the turn's dispatch jobs are admitted under it.
    const claimedTurn = (key: string) => {
      const thread = f.graph.threads.createThread({});
      const request = { threadId: thread.id, body: { prompt: key } };
      const claim = f.graph.threads.issueStartClaim({
        operation: "thread.turn.create",
        threadId: thread.id,
        key,
        request,
      });
      const turn = f.graph.threads.createTurn(thread.id, key, {
        idempotency: { key, client: "control-api", request, startClaim: claim.claimId },
      });
      const dispatch = (id: string) =>
        commands.accept({
          id,
          params: { ...RUN, prompt: key, threadId: thread.id, turnId: turn.id },
          idempotencyKey: key,
          clientId: "control-api",
          operation: "thread.turn.create",
          idempotencyParams: request,
        });
      return { claim, turn, dispatch };
    };
    // Runless: a first dispatch, Retry or a replayed create may still start it.
    const runless = claimedTurn("runless-key");
    const running = claimedTurn("running-key");
    running.dispatch("job-running");
    f.graph.threads.bindTurnRun(running.turn.id, "run-running");
    const finished = claimedTurn("finished-key");
    finished.dispatch("job-finished");
    f.graph.threads.bindTurnRun(finished.turn.id, "run-finished");
    finish("job-finished", "succeeded");

    // A clock far ahead or a retention near zero: a pass forgets only what may no longer start.
    clock = new Date("2027-06-01T00:00:00.000Z");
    const farFuture = Date.parse("2099-01-01T00:00:00.000Z");
    const kept = () =>
      (f.store.prepare("SELECT id FROM start_claim").all() as Array<{ id: string }>)
        .map((row) => row.id)
        .sort();
    pruneClaims(f, farFuture);
    expect(kept()).toEqual([queued.claimId, runless.claim.claimId, running.claim.claimId].sort());
    expect(f.graph.commands.hasMoreBacklog()).toBe(false);
    // The history router also prunes command events. Count only claim-page transactions.
    const pruner = new StartClaimPruner(f.store);
    const prune = (now: number) => pruner.prune(now, 30 * DAY);
    const transaction = vi.spyOn(f.store, "transaction");
    const reads = vi.spyOn(f.store, "prepare");
    expect(prune(farFuture + RETENTION_AGE_REVISIT_MS)).toBe(false);
    expect(reads.mock.calls.filter(([sql]) => sql.includes("FROM start_claim c"))).toHaveLength(1);
    expect(transaction).not.toHaveBeenCalled();
    reads.mockRestore();

    // So the queued job still finds its claim when it starts, and waits for the barrier.
    const flushed = vi.spyOn(f.store, "flushed");
    await f.graph.threads.proveClaimedStart("job-queued");
    expect(flushed).toHaveBeenCalledTimes(1);

    // The next age sweep revisits the protected prefix. Finished jobs no longer
    // hold claims; a runless turn still does.
    finish("job-queued", "cancelled");
    finish("job-running", "succeeded");
    transaction.mockClear();
    expect(prune(farFuture + 2 * RETENTION_AGE_REVISIT_MS)).toBe(false);
    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockRestore();
    expect(kept()).toEqual([runless.claim.claimId]);
  });
});

describe("start claim barrier", () => {
  const unavailable = () =>
    Object.assign(new Error("the flusher worker exited"), { code: "store_flush_unavailable" });

  it("holds a claimed job's start for a real barrier and lets an unclaimed one go at once", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    acceptRun(f, "job-claimed", { startClaim: claim.claimId });
    acceptRun(f, "job-plain", { key: "plain" });
    const flushed = vi.spyOn(f.store, "flushed");
    expect(f.graph.threads.proveClaimedStart("job-plain")).toBeNull();
    expect(flushed).not.toHaveBeenCalled();
    const before = f.store.facts().flusher.generation;
    await f.graph.threads.proveClaimedStart("job-claimed");
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(f.store.facts().flusher.acknowledged_generation).toBeGreaterThan(before);
  });

  it("waits for the barrier before the work, and retries a dead worker once", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    acceptRun(f, "job-claimed", { startClaim: claim.claimId });
    let release = () => {};
    const flushed = vi
      .spyOn(f.store, "flushed")
      .mockRejectedValueOnce(unavailable())
      .mockImplementationOnce(
        () =>
          new Promise<void>((done) => {
            release = () => done();
          }),
      );
    let proven = false;
    const proving = f.graph.threads.proveClaimedStart("job-claimed")?.then(() => {
      proven = true;
    });
    await vi.waitFor(() => expect(flushed).toHaveBeenCalledTimes(2));
    await new Promise((done) => setTimeout(done, 20));
    expect(proven).toBe(false);
    release();
    await proving;
    expect(proven).toBe(true);
  });

  it("ends a claimed start before its work when no barrier can be proven", async () => {
    const f = await fixture();
    const claim = issueRun(f);
    acceptRun(f, "job-claimed", { startClaim: claim.claimId });
    vi.spyOn(f.store, "flushed").mockRejectedValue(unavailable());
    await expect(f.graph.threads.proveClaimedStart("job-claimed")).rejects.toMatchObject({
      code: "store_flush_unavailable",
      status: 503,
      retryable: true,
      requiredActions: [
        "Settle this exact start claim with its recorded tuple and key before taking another action.",
      ],
    });
    // Any other failure is no barrier either, and keeps its own code.
    vi.spyOn(f.store, "flushed").mockRejectedValue(
      Object.assign(new Error("closing"), { code: "store_closed" }),
    );
    await expect(f.graph.threads.proveClaimedStart("job-claimed")).rejects.toMatchObject({
      code: "store_closed",
      status: 503,
    });
  });

  it("governs a turn's job through the turn its claim consumed", async () => {
    const f = await fixture();
    const thread = f.graph.threads.createThread({});
    const request = { threadId: thread.id, body: { prompt: "Check" } };
    const claim = f.graph.threads.issueStartClaim({
      operation: "thread.turn.create",
      threadId: thread.id,
      key: KEY,
      request,
    });
    const turn = f.graph.threads.createTurn(thread.id, "Check", {
      idempotency: { key: KEY, client: "control-api", request, startClaim: claim.claimId },
    });
    const flushed = vi.spyOn(f.store, "flushed");
    expect(f.graph.threads.proveClaimedStart("job-unknown")).toBeNull();
    const command = {
      params: { ...RUN, threadId: thread.id, turnId: turn.id },
      clientId: "control-api",
    };
    f.graph.commands.current().accept({
      ...command,
      id: "original",
      idempotencyKey: KEY,
      operation: "thread.turn.create",
      idempotencyParams: request,
      startClaim: claim.claimId,
    });
    await f.graph.threads.proveClaimedStart("original");
    expect(flushed).toHaveBeenCalledTimes(1);
    expect(f.graph.threads.proveClaimedStart("explicit-retry")).toBeNull();
  });
});
