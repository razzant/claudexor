import { setTimeout as rest } from "node:timers/promises";
import type { JobRecord } from "../job-record.js";
import {
  deleteUnownedFileRowInTx,
  readBody,
  sha256Hex,
  type BlobFiles,
  type BodyRef,
} from "./blob-files.js";
import { sqlitePrimaryCode } from "./errors.js";
import { runMutation } from "./mutation.js";
import type { EngineStore } from "./store.js";

/**
 * The stream copy of an acceptance names the request by digest and size, as the copy of
 * `run.created` names its prompt. The command row accepted in the same transaction owns
 * the exact bytes, answers every addressed read of them, and leaves together with this
 * copy; a second whole request here only doubled what each run keeps on disk.
 */
export function acceptedCopy(
  { params: _params, ...record }: JobRecord,
  binding: object,
  params: Pick<BodyRef, "sha256" | "size">,
) {
  return { record, ...binding, paramsSha256: params.sha256, paramsBytes: params.size };
}

/** Place in the walk over events whose body is stored outside their row. */
export type StoredEventCursor = readonly [sha256: string, pid: number, seq: number];
const FIRST_STORED_EVENT: StoredEventCursor = ["", 0, 0];

/** One acceptance written whole by an earlier engine or a legacy import, proven to repeat
 * a request its command still owns, and the copy that replaces it. */
export interface RepeatedRequest {
  pid: number;
  seq: number;
  sha256: string;
  bytes: number;
  payload: string;
}

export interface RepeatedRequestPage {
  repeated: RepeatedRequest[];
  /** Whole acceptances left as they are: unreadable, or not what their command owns. */
  kept: number;
  /** Null once the walk has passed the last stored event. */
  next: StoredEventCursor | null;
}

/** Bounds what a page reads before its first look at the clock, and one write transaction. */
const REPEATED_REQUEST_ROWS = 25;
/** A page costs the request thread one write and an unlink per file, and on a busy disk each of them
 * waits. The rest between pages leaves that thread to its requests, however long the walk is. */
const PAGE_REST_MS = 2_000;
export const STORED_EVENTS_SQL = `SELECT payload_sha, pid, seq, type FROM event INDEXED BY event_payload
  WHERE payload_sha IS NOT NULL AND (payload_sha, pid, seq) > (?, ?, ?)
  ORDER BY payload_sha, pid, seq LIMIT ${REPEATED_REQUEST_ROWS}`;

/** One page on the maintenance worker: it proves, the main thread rewrites. The page's
 * rows are read before any file, so no statement holds the WAL across a file read. */
export function readRepeatedRequests(
  sql: Pick<EngineStore, "prepare">,
  blobsDir: string,
  after: StoredEventCursor,
  budgetMs: number,
): RepeatedRequestPage {
  const deadline = performance.now() + budgetMs;
  const rows = sql.prepare(STORED_EVENTS_SQL).all(...after) as Array<{
    payload_sha: string;
    pid: number;
    seq: number;
    type: string;
  }>;
  const page: RepeatedRequestPage = { repeated: [], kept: 0, next: null };
  for (const [index, { payload_sha: sha256, pid, seq, type }] of rows.entries()) {
    if (type === "command.accepted") {
      const copy = repeatedRequest(sql, blobsDir, sha256, pid);
      if (copy) page.repeated.push({ pid, seq, sha256, ...copy });
      else page.kept += 1;
    }
    const last = index === rows.length - 1;
    if ((last && rows.length === REPEATED_REQUEST_ROWS) || (!last && performance.now() >= deadline))
      return { ...page, next: [sha256, pid, seq] };
  }
  return page;
}

function repeatedRequest(
  sql: Pick<EngineStore, "prepare">,
  blobsDir: string,
  sha256: string,
  pid: number,
): Pick<RepeatedRequest, "bytes" | "payload"> | null {
  try {
    const body = readBody(sql, blobsDir, sha256);
    const { record, ...binding } = JSON.parse(body.toString("utf8")) as { record: JobRecord };
    const params = Buffer.from(JSON.stringify(record.params ?? null));
    const owner = sql
      .prepare("SELECT params_sha FROM command WHERE id = ? AND pid = ?")
      .get(record.id, pid) as { params_sha: string } | undefined;
    if (owner?.params_sha !== sha256Hex(params)) return null;
    // The bytes that stay are read back whole before the ones that go are let go.
    readBody(sql, blobsDir, owner.params_sha);
    const copy = acceptedCopy(record, binding, {
      sha256: owner.params_sha,
      size: params.byteLength,
    });
    return { bytes: body.byteLength, payload: JSON.stringify(copy) };
  } catch (error) {
    if (sqlitePrimaryCode(error) !== null) throw error;
    return null;
  }
}

/**
 * Replace every stored whole acceptance that repeats its command's request. A copy keeps
 * its place in the stream; the released files go by the shared owner rule, one at a time.
 * Nothing marks progress: a replaced copy leaves the walked index, so an interrupted walk
 * resumes at the next start, and after a finished one a start reads only what is left there.
 */
export async function dropRepeatedRequests(
  store: EngineStore,
  blobs: BlobFiles,
  read: (after: StoredEventCursor) => Promise<RepeatedRequestPage>,
  signal: AbortSignal,
  restMs = PAGE_REST_MS,
): Promise<{ dropped: number; freedBytes: number; kept: number }> {
  const total = { dropped: 0, freedBytes: 0, kept: 0 };
  let after: StoredEventCursor | null = FIRST_STORED_EVENT;
  while (after && !signal.aborted) {
    const page: RepeatedRequestPage = await read(after);
    if (signal.aborted) break; // the daemon is stopping: the next start proves this page again
    after = page.next;
    total.kept += page.kept;
    if (page.repeated.length === 0) continue;
    // By digest: an old journal may hold one acceptance twice, over one file.
    const released = new Map<string, number>();
    runMutation(store, (tx) => {
      for (const { pid, seq, sha256, bytes, payload } of page.repeated) {
        const row = tx
          .prepare(
            "UPDATE event SET payload = ?, payload_sha = NULL WHERE pid = ? AND seq = ? AND payload_sha = ?",
          )
          .run(Buffer.from(payload), pid, seq, sha256);
        // Pruned with its command since the page was read.
        if (Number(row.changes) !== 1) continue;
        tx.changes.blobChanged(sha256);
        released.set(sha256, bytes);
        total.dropped += 1;
      }
      for (const sha256 of released.keys()) deleteUnownedFileRowInTx(tx, sha256);
    });
    for (const [sha256, bytes] of released) {
      if (signal.aborted) return total; // the orphan sweep of the next start takes the rest
      if ((await blobs.gc(sha256)) === "removed") total.freedBytes += bytes;
    }
    if (!after || released.size === 0) continue;
    try {
      await rest(restMs, undefined, { signal, ref: false });
    } catch {
      break; // stopped while resting
    }
  }
  return total;
}
