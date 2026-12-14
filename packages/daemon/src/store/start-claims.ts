import { randomUUID } from "node:crypto";
import { hashJson } from "@claudexor/util";
import { idempotencyWireProjection } from "../idempotency-wire-projection.js";
import { idempotencyConflict, type ThreadMutation } from "../thread-store-support.js";
import { isServedPid } from "./generations.js";
import { lookupIdempotency } from "./idempotency.js";
import { requireTransaction, type SqlWriteContext } from "./mutation.js";
import { partitionById } from "./partitions.js";

type Reader = Pick<SqlWriteContext, "prepare">;
export type StartClaimOperation = "run.create" | "thread.turn.create";
export interface StartClaimTarget {
  kind: "command" | "turn";
  id: string;
}
export interface StartClaimRecord {
  claimId: string;
  pid: number;
  operation: StartClaimOperation;
  threadId: string | null;
  requestDigest: string;
  state: "open" | "consumed" | "settled";
  target: StartClaimTarget | null;
  issuedAt: string;
  decidedAt: string | null;
}
export interface StartClaimDecision extends StartClaimRecord {
  commandId: string | null;
  availability: "available" | "unretained" | "generation_unavailable" | "first_dispatch_unknown";
  sealedAt: string | null;
}
export interface StartClaimIssue {
  operation: StartClaimOperation;
  threadId: string | null;
  key: string;
  request: unknown;
  /** Validate the submitted run shape before reading its continuation predecessor. */
  submittedRequest?: unknown;
}
export interface StartClaimSettle {
  claimId: string;
  operation: StartClaimOperation;
  threadId: string | null;
  key: string;
  requestDigest: string;
  observeOnly?: true;
}

interface Row {
  id: string;
  pid: number;
  key_digest: string;
  operation: StartClaimOperation;
  request_digest: string;
  submitted_digest: string | null;
  thread_id: string | null;
  state: StartClaimRecord["state"];
  target_kind: StartClaimTarget["kind"] | null;
  target_id: string | null;
  first_job_id: string | null;
  dispatch_sealed_at: string | null;
  issued_at: string;
  decided_at: string | null;
}
interface Binding {
  operation: StartClaimOperation;
  pid?: number;
  threadId?: string | null;
  keyDigest: string;
  requestDigest?: string;
  submittedDigest?: string;
}

const keyDigestOf = (partition: string, operation: StartClaimOperation, key: string) =>
  hashJson({ client: "control-api", partition, operation, key });
export const submittedStartDigest = (request: unknown) =>
  hashJson(idempotencyWireProjection(request));

/** Same key and canonical request as command and turn acceptance. */
export function startClaimDigests(
  partition: string,
  operation: StartClaimOperation,
  key: string,
  request: unknown,
) {
  return {
    keyDigest: keyDigestOf(partition, operation, key),
    requestDigest: submittedStartDigest(request),
  };
}

const problem = (
  code: string,
  status: number,
  message: string,
  context?: object,
  retryable = false,
) => Object.assign(new Error(message), { code, status, retryable, ...(context && { context }) });
const mismatch = (id: string, field: string) =>
  problem("start_claim_mismatch", 409, `start claim ${id} binds a different ${field}`, { field });
const settleOriginal = ["Settle this exact start claim to observe the original decision."];
const firstDispatchClosed = (claimed = false) =>
  Object.assign(
    problem(
      "thread_turn_initial_dispatch_closed",
      409,
      "This turn cannot start through its original create.",
    ),
    claimed && { requiredActions: settleOriginal },
  );
const claimConsumed = (id: string) =>
  Object.assign(
    problem("start_claim_consumed", 409, `start claim ${id} already accepted a record`),
    {
      requiredActions: settleOriginal,
    },
  );
const pending = () =>
  problem(
    "start_claim_pending",
    409,
    "The original dispatch has no recorded decision yet.",
    undefined,
    true,
  );

function view(row: Row): StartClaimRecord {
  return {
    claimId: row.id,
    pid: Number(row.pid),
    operation: row.operation,
    threadId: row.thread_id,
    requestDigest: row.request_digest,
    state: row.state,
    target: row.target_kind && row.target_id ? { kind: row.target_kind, id: row.target_id } : null,
    issuedAt: row.issued_at,
    decidedAt: row.decided_at,
  };
}
function requireClaim(sql: Reader, id: string): Row {
  const row = sql.prepare("SELECT * FROM start_claim WHERE id=?").get(id) as Row | undefined;
  if (!row) throw problem("start_claim_not_found", 404, `this store retains no start claim ${id}`);
  return row;
}
const byKey = (sql: Reader, pid: number, keyDigest: string) =>
  sql.prepare("SELECT * FROM start_claim WHERE pid=? AND key_digest=?").get(pid, keyDigest) as
    Row | undefined;

function assertBinds(row: Row, input: Binding): void {
  if (row.operation !== input.operation) throw mismatch(row.id, "operation");
  if (input.threadId !== undefined && row.thread_id !== input.threadId)
    throw mismatch(row.id, "threadId");
  if (input.pid !== undefined && Number(row.pid) !== input.pid)
    throw mismatch(row.id, "generation");
  if (row.key_digest !== input.keyDigest) throw mismatch(row.id, "idempotencyKey");
  if (
    (input.requestDigest !== undefined && row.request_digest !== input.requestDigest) ||
    (input.submittedDigest !== undefined && row.submitted_digest !== input.submittedDigest)
  )
    throw mismatch(row.id, "requestDigest");
}
function assertNotRefused(row: Row): void {
  if (row.state === "settled")
    throw problem("start_claim_settled", 409, `start claim ${row.id} was settled as refused`);
}
function ownPartitionName(sql: Reader, row: Row): string {
  const partition = partitionById(sql, Number(row.pid));
  if (!partition) throw new Error(`start claim ${row.id} names a missing partition`);
  return partition.name;
}

export function matchSubmittedRunClaim(
  sql: Reader,
  claimId: string,
  key: string,
  request: unknown,
): StartClaimRecord {
  const row = requireClaim(sql, claimId);
  assertBinds(row, {
    operation: "run.create",
    threadId: null,
    keyDigest: keyDigestOf(ownPartitionName(sql, row), "run.create", key),
    submittedDigest: submittedStartDigest(request),
  });
  assertNotRefused(row);
  return view(row);
}

/** A named replay must bind exactly. Null means the exact command lookup missed;
 * a known acceptance or seal then refuses redispatch before preflight. */
export function matchStartClaim(
  sql: Reader,
  claimId: string,
  input: Binding,
  replay?: StartClaimTarget | null,
): StartClaimRecord {
  const row = requireClaim(sql, claimId);
  assertBinds(row, input);
  assertNotRefused(row);
  if (replay === null) {
    if (row.first_job_id || row.dispatch_sealed_at) throw firstDispatchClosed(true);
    if (row.target_kind === "command") throw claimConsumed(row.id);
  }
  if (replay) {
    const id =
      replay.kind === row.target_kind
        ? row.target_id
        : replay.kind === "command"
          ? row.first_job_id
          : null;
    if (id !== replay.id) throw mismatch(row.id, "acceptedTarget");
  }
  return view(row);
}

/** Check a claimed turn replay before lookup, then against its exact stored target. */
export function matchTurnStartClaim(
  sql: Reader,
  pid: number,
  threadId: string,
  idempotency: NonNullable<ThreadMutation["idempotency"]>,
  targetId?: string,
): void {
  const { startClaim, keyDigest, requestDigest } = idempotency;
  if (startClaim === undefined) return;
  matchStartClaim(
    sql,
    startClaim,
    { operation: "thread.turn.create", pid, threadId, keyDigest, requestDigest },
    targetId ? { kind: "turn", id: targetId } : undefined,
  );
}

/** The only way an existing ordinary command becomes a claim's target on issue: the
 * exact old binding must name this turn, not Retry and not another turn. */
function boundTurnCommand(
  tx: Reader,
  input: Binding & { pid: number; requestDigest: string },
  turnId: string,
): string | null {
  try {
    const binding = lookupIdempotency(
      tx,
      { owner: "command", pid: input.pid, keyDigest: input.keyDigest },
      input.requestDigest,
    );
    return binding?.operation === "thread.turn.create" &&
      tx
        .prepare("SELECT 1 FROM command WHERE id=? AND pid=? AND turn_id=? AND thread_id=?")
        .get(binding.targetId, input.pid, turnId, input.threadId ?? null)
      ? binding.targetId
      : null;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "idempotency_conflict") return null;
    throw error;
  }
}

export function issueStartClaimInTx(
  tx: SqlWriteContext,
  input: Binding & {
    pid: number;
    threadId: string | null;
    requestDigest: string;
    now: string;
  },
): StartClaimRecord {
  requireTransaction(tx);
  const prior = byKey(tx, input.pid, input.keyDigest);
  if (prior) {
    if (
      prior.request_digest !== input.requestDigest ||
      prior.submitted_digest !== (input.submittedDigest ?? null)
    )
      throw idempotencyConflict();
    return view(prior);
  }
  const kind = input.operation === "run.create" ? "command" : "turn";
  const bound = lookupIdempotency(
    tx,
    { owner: kind, pid: input.pid, keyDigest: input.keyDigest },
    input.requestDigest,
  );
  // Observe only an already accepted exact command. A plain turn without one might
  // still be in preflight, or its first command might have been pruned.
  const firstJobId = bound && kind === "turn" ? boundTurnCommand(tx, input, bound.targetId) : null;
  if (bound && kind === "turn" && !firstJobId)
    throw problem(
      "start_claim_first_dispatch_unknown",
      409,
      "This turn predates the claim and its exact original command is not retained. Use the read-only start lookup.",
    );
  const id = `sc-${randomUUID().replaceAll("-", "")}`;
  tx.prepare(
    `INSERT INTO start_claim(id,pid,key_digest,operation,request_digest,submitted_digest,thread_id,
    state,target_kind,target_id,first_job_id,observes_existing,issued_at,decided_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    input.pid,
    input.keyDigest,
    input.operation,
    input.requestDigest,
    input.submittedDigest ?? null,
    input.threadId,
    bound ? "consumed" : "open",
    bound ? kind : null,
    bound?.targetId ?? null,
    firstJobId,
    Number(Boolean(bound)),
    input.now,
    bound?.createdAt ?? null,
    input.now,
  );
  return view(requireClaim(tx, id));
}

function turnDispatch(sql: Reader, pid: number, id: string, threadId: string) {
  return sql
    .prepare("SELECT run_id,dispatched_at FROM turn WHERE id=? AND pid=? AND thread_id=?")
    .get(id, pid, threadId) as { run_id: string | null; dispatched_at: string | null } | undefined;
}

/** Only first creates enter dispatch, never Retry. A closed plain dispatch with
 * no claim returns its refusal so resource admission can report a release first.
 * The caller must throw that refusal in the same transaction if no resource refuses. */
export function admitStartClaimInTx(
  tx: SqlWriteContext,
  input: Binding & {
    pid: number;
    requestDigest: string;
    claimId?: string;
    target: StartClaimTarget;
    now: string;
    firstTurnJob?: { id: string; threadId: string };
  },
): Error | undefined {
  requireTransaction(tx);
  const row =
    input.claimId === undefined
      ? byKey(tx, input.pid, input.keyDigest)
      : requireClaim(tx, input.claimId);
  if (row) {
    if (input.claimId !== undefined) assertBinds(row, input);
    else if (row.request_digest !== input.requestDigest) throw idempotencyConflict();
    assertNotRefused(row);
  }
  const job = input.firstTurnJob;
  if (job) {
    if (
      row &&
      (row.state !== "consumed" ||
        row.target_kind !== "turn" ||
        row.target_id !== input.target.id ||
        row.thread_id !== job.threadId)
    )
      throw mismatch(row.id, "acceptedTarget");
    if (row?.first_job_id || row?.dispatch_sealed_at)
      throw firstDispatchClosed(input.claimId !== undefined);
    // A pruned command (including a cancellation before binding) cannot be revived through
    // the original ordinary create after claim retention. Explicit Retry is a separate intent.
    const turn = turnDispatch(tx, input.pid, input.target.id, job.threadId);
    if (!turn) throw firstDispatchClosed(input.claimId !== undefined);
    if (turn.dispatched_at !== null || turn.run_id !== null) {
      if (row) throw firstDispatchClosed(input.claimId !== undefined);
      return firstDispatchClosed();
    }
    if (row)
      tx.prepare("UPDATE start_claim SET first_job_id=?,updated_at=? WHERE id=?").run(
        job.id,
        input.now,
        row.id,
      );
    return;
  }
  if (!row) return;
  if (row.state !== "open") throw claimConsumed(row.id);
  decide(tx, row.id, input.now, input.target);
}

function decide(tx: SqlWriteContext, id: string, at: string, target?: StartClaimTarget): void {
  tx.prepare(
    "UPDATE start_claim SET state=?,target_kind=?,target_id=?,decided_at=?,updated_at=? WHERE id=? AND state='open'",
  ).run(target ? "consumed" : "settled", target?.kind ?? null, target?.id ?? null, at, at, id);
}

export function admitTurnClaimInTx(
  tx: SqlWriteContext,
  pid: number,
  idempotency: ThreadMutation["idempotency"],
  now: string,
): void {
  if (idempotency)
    admitStartClaimInTx(tx, {
      pid,
      operation: "thread.turn.create",
      keyDigest: idempotency.keyDigest,
      requestDigest: idempotency.requestDigest,
      ...(idempotency.startClaim === undefined ? {} : { claimId: idempotency.startClaim }),
      target: { kind: "turn", id: idempotency.turnId },
      now,
    });
}

/** No command/turn body or history scan. Deciding uses the same writer as admission;
 * observing never enters a write transaction and never infers a decision from a miss. */
export function settleStartClaimInTx(
  tx: SqlWriteContext,
  input: StartClaimSettle & { now: string },
  onSeal?: (pid: number, turnId: string, at: string) => void,
): StartClaimDecision {
  if (!input.observeOnly) requireTransaction(tx);
  let row = requireClaim(tx, input.claimId);
  const pid = Number(row.pid);
  assertBinds(row, {
    operation: input.operation,
    threadId: input.threadId,
    keyDigest: keyDigestOf(ownPartitionName(tx, row), row.operation, input.key),
    requestDigest: input.requestDigest,
  });
  if (row.state === "open") {
    if (input.observeOnly) throw pending();
    decide(tx, row.id, input.now);
    row = requireClaim(tx, row.id);
  }
  let availability: StartClaimDecision["availability"] = "available";
  const commandId = row.target_kind === "turn" ? row.first_job_id : row.target_id;
  if (commandId) {
    if (!tx.prepare("SELECT 1 FROM command WHERE id=? AND pid=?").get(commandId, pid))
      availability = "unretained";
    else if (!isServedPid(tx, pid)) availability = "generation_unavailable";
  } else if (row.target_kind === "turn" && !row.dispatch_sealed_at) {
    const turn = turnDispatch(tx, pid, row.target_id!, row.thread_id!);
    if (!turn) availability = "unretained";
    else if (turn.dispatched_at !== null || turn.run_id !== null)
      availability = "first_dispatch_unknown";
    else {
      if (input.observeOnly) throw pending();
      tx.prepare("UPDATE start_claim SET dispatch_sealed_at=?,updated_at=? WHERE id=?").run(
        input.now,
        input.now,
        row.id,
      );
      row.dispatch_sealed_at = input.now;
      if (isServedPid(tx, pid)) onSeal?.(pid, row.target_id!, input.now);
    }
  }
  return { ...view(row), availability, commandId, sealedAt: row.dispatch_sealed_at };
}

export function startClaimGoverns(sql: Reader, jobId: string): boolean {
  return (
    sql
      .prepare(
        "SELECT 1 FROM start_claim WHERE (first_job_id=? OR (target_kind='command' AND target_id=?)) AND observes_existing=0 LIMIT 1",
      )
      .get(jobId, jobId) !== undefined
  );
}

/** A dead flush worker restarts by itself; retry one failed barrier. */
export async function startClaimBarrier(flushed: () => Promise<void>): Promise<void> {
  try {
    await flushed();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== "store_flush_unavailable") throw error;
    await flushed();
  }
}
