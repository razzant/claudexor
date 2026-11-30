import { type BlobFiles, deleteUnownedInlineInTx } from "./blob-files.js";
import { collectReleasedBodies } from "./event-store.js";
import { deleteTargetIdempotencyInTx } from "./idempotency.js";
import { runMutation } from "./mutation.js";
import type { EngineStore } from "./store.js";

/** Settled model receipt and transport retention (`1A`, `INV-064`): 24 hours after
 * termination AND post-ACK/post-expiry settlement. Unacknowledged `ready` results
 * keep their full 30-day custody window before settling. */
export const MODEL_SETTLED_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MODEL_RETENTION_BATCH = 100;
const MODEL_UPLOAD_PRUNE_BATCH = 200;

export interface ModelReceiptCursor {
  readonly prefixIndex: number;
  readonly afterRowid: number;
  readonly afterExpiresAt?: string;
  readonly highWater?: number;
}

export const INITIAL_MODEL_RECEIPT_CURSOR: ModelReceiptCursor = Object.freeze({
  prefixIndex: 0,
  afterRowid: 0,
});

export interface ModelUploadCursor {
  readonly afterRowid: number;
  readonly highWater?: number;
}

export const INITIAL_MODEL_UPLOAD_CURSOR: ModelUploadCursor = Object.freeze({
  afterRowid: 0,
});

const SETTLED_ELIGIBILITY_SQL = `live = 1
  AND state IN ('succeeded','failed','cancelled','interrupted')
  AND finished_at <= ?5
  AND NOT EXISTS(SELECT 1 FROM resource r
    WHERE r.id = command.request_resource_id
      AND (r.state NOT IN ('released','expired')
        OR coalesce(r.released_at, CASE WHEN r.state = 'expired' THEN r.expires_at END) > ?5))
  AND NOT EXISTS(SELECT 1 FROM resource r
    WHERE r.id = command.response_resource_id
      AND (r.state NOT IN ('released','expired')
        OR coalesce(r.released_at, CASE WHEN r.state = 'expired' THEN r.expires_at END) > ?5))`;

/** Bounded page over one `(response_state, NULL)` prefix of `command_expiry`. */
export const MODEL_RECEIPT_PAGE_SQL = `SELECT rowid AS retention_rowid,
  CASE WHEN ${SETTLED_ELIGIBILITY_SQL} THEN id END AS eligible_id
  FROM command INDEXED BY command_expiry
  WHERE kind = 'model' AND response_state IS ?1 AND response_expires_at IS NULL
    AND rowid > ?2 AND rowid <= ?3
  ORDER BY rowid LIMIT ?4`;

/** Covers any `response_state = 'expired'` row carrying a non-null `response_expires_at`. */
export const MODEL_RECEIPT_EXPIRED_EXPIRY_PAGE_SQL = `SELECT rowid AS retention_rowid,
  response_expires_at,
  CASE WHEN rowid <= ?3 AND ${SETTLED_ELIGIBILITY_SQL} THEN id END AS eligible_id
  FROM command INDEXED BY command_expiry
  WHERE kind = 'model' AND response_state = 'expired'
    AND response_expires_at IS NOT NULL AND response_expires_at <= ?5
    AND (response_expires_at, rowid) > (?1, ?2)
  ORDER BY response_expires_at, rowid LIMIT ?4`;

type SettledPrefix = { kind: "null_expiry"; state: string | null } | { kind: "non_null_expired" };

const MODEL_SETTLED_PREFIXES: readonly SettledPrefix[] = Object.freeze([
  { kind: "null_expiry", state: "acknowledged" },
  { kind: "null_expiry", state: "expired" },
  { kind: "non_null_expired" },
  { kind: "null_expiry", state: "absent" },
  { kind: "null_expiry", state: null },
]);

export interface ModelReceiptSelection {
  ids: string[];
  /** Disposable scan progress across `command_expiry` prefixes; wraps after high-water. */
  next: ModelReceiptCursor;
}

function maxTableRowid(store: EngineStore, table: "command" | "upload"): number | null {
  const row = store.prepare(`SELECT max(rowid) AS n FROM ${table}`).get() as {
    n: number | bigint | null;
  };
  return row.n === null ? null : Number(row.n);
}

/** Examine at most `window` (default `batch`) index entries in `command_expiry`
 * across the settled non-`ready` prefixes, advancing `(prefixIndex, afterRowid)`
 * and wrapping at `highWater` so late-ACKed older rowids are always revisited. */
export function modelReceiptCandidates(
  store: EngineStore,
  input: {
    now: Date;
    cursor?: ModelReceiptCursor;
    batch?: number;
    window?: number;
  },
): ModelReceiptSelection {
  const batch = input.batch ?? MODEL_RETENTION_BATCH;
  let remaining = input.window ?? batch;
  const current = input.cursor ?? INITIAL_MODEL_RECEIPT_CURSOR;
  let prefixIndex =
    current.prefixIndex >= 0 && current.prefixIndex < MODEL_SETTLED_PREFIXES.length
      ? current.prefixIndex
      : 0;
  let afterRowid = current.afterRowid;
  let afterExpiresAt = current.afterExpiresAt ?? "";
  let highWater =
    prefixIndex === 0 && afterRowid === 0 && !afterExpiresAt ? undefined : current.highWater;
  highWater ??= maxTableRowid(store, "command") ?? undefined;
  if (highWater === undefined) return { ids: [], next: INITIAL_MODEL_RECEIPT_CURSOR };

  const cutoff = new Date(input.now.getTime() - MODEL_SETTLED_RECEIPT_RETENTION_MS).toISOString();
  const nullExpiryStmt = store.prepare(MODEL_RECEIPT_PAGE_SQL);
  const nonNullExpiredStmt = store.prepare(MODEL_RECEIPT_EXPIRED_EXPIRY_PAGE_SQL);
  const ids: string[] = [];

  for (
    let steps = 0;
    steps < MODEL_SETTLED_PREFIXES.length && remaining > 0 && ids.length < batch;
    steps++
  ) {
    const prefix = MODEL_SETTLED_PREFIXES[prefixIndex]!;
    const ask = Math.min(remaining, batch - ids.length > 0 ? remaining : 1);
    if (prefix.kind === "null_expiry") {
      const rows = nullExpiryStmt.all(prefix.state, afterRowid, highWater, ask, cutoff) as Array<{
        retention_rowid: number | bigint;
        eligible_id: string | null;
      }>;
      let consumed = 0;
      let stoppedEarly = false;
      for (const row of rows) {
        consumed += 1;
        afterRowid = Number(row.retention_rowid);
        if (row.eligible_id !== null) {
          ids.push(row.eligible_id);
          if (ids.length >= batch) {
            stoppedEarly = consumed < rows.length || rows.length === ask;
            break;
          }
        }
      }
      remaining -= consumed;
      if (!stoppedEarly && rows.length < ask) {
        prefixIndex = (prefixIndex + 1) % MODEL_SETTLED_PREFIXES.length;
        afterRowid = 0;
        afterExpiresAt = "";
        if (prefixIndex === 0) return { ids, next: INITIAL_MODEL_RECEIPT_CURSOR };
      } else {
        break;
      }
    } else {
      const rows = nonNullExpiredStmt.all(
        afterExpiresAt,
        afterRowid,
        highWater,
        ask,
        cutoff,
      ) as Array<{
        retention_rowid: number | bigint;
        response_expires_at: string;
        eligible_id: string | null;
      }>;
      let consumed = 0;
      let stoppedEarly = false;
      for (const row of rows) {
        consumed += 1;
        afterExpiresAt = row.response_expires_at;
        afterRowid = Number(row.retention_rowid);
        if (row.eligible_id !== null) {
          ids.push(row.eligible_id);
          if (ids.length >= batch) {
            stoppedEarly = consumed < rows.length || rows.length === ask;
            break;
          }
        }
      }
      remaining -= consumed;
      if (!stoppedEarly && rows.length < ask) {
        prefixIndex = (prefixIndex + 1) % MODEL_SETTLED_PREFIXES.length;
        afterRowid = 0;
        afterExpiresAt = "";
        if (prefixIndex === 0) return { ids, next: INITIAL_MODEL_RECEIPT_CURSOR };
      } else {
        break;
      }
    }
  }

  return {
    ids,
    next: {
      prefixIndex,
      afterRowid,
      ...(afterExpiresAt ? { afterExpiresAt } : {}),
      highWater,
    },
  };
}

/** Bounded creation-ordered `upload` + `resource` sweep for settled model payloads. */
export const MODEL_UPLOAD_PAGE_SQL = `SELECT u.retention_rowid,
  CASE WHEN r.id IS NOT NULL
    AND r.purpose = 'model'
    AND r.state IN ('released','expired')
    AND coalesce(r.released_at, CASE WHEN r.state = 'expired' THEN r.expires_at END) <= ?4
    AND NOT EXISTS(SELECT 1 FROM effect_obligation eo WHERE eo.kind = 'publish_blob' AND eo.key = u.id)
    AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_request_resource
      WHERE c.request_resource_id = r.id AND c.request_resource_id IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_response_resource
      WHERE c.response_resource_id = r.id AND c.response_resource_id IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM resource_use ru WHERE ru.resource_id = r.id)
  THEN u.id END AS eligible_upload_id,
  r.id AS resource_id
FROM (
  SELECT rowid AS retention_rowid, id,
    CASE WHEN state IN ('published','discarded') AND json_valid(CAST(body AS TEXT))
      AND coalesce(json_extract(CAST(body AS TEXT), '$.legacy'), 0) != 1
      AND json_type(CAST(body AS TEXT), '$.finalization') = 'object'
    THEN json_extract(CAST(body AS TEXT), '$.resourceId') END AS target_resource_id
  FROM upload
  WHERE rowid > ?1 AND rowid <= ?2
  ORDER BY rowid LIMIT ?3
) u
LEFT JOIN resource r ON r.id = u.target_resource_id`;

const CONFIRM_MODEL_UPLOAD_SQL = `SELECT u.finalize_sha, r.sha256 AS resource_sha
  FROM upload u
  JOIN resource r ON r.id = ?2
  WHERE u.id = ?1
    AND u.state IN ('published','discarded')
    AND json_valid(CAST(u.body AS TEXT))
    AND coalesce(json_extract(CAST(u.body AS TEXT), '$.legacy'), 0) != 1
    AND json_type(CAST(u.body AS TEXT), '$.finalization') = 'object'
    AND json_extract(CAST(u.body AS TEXT), '$.resourceId') = r.id
    AND r.purpose = 'model'
    AND r.state IN ('released','expired')
    AND coalesce(r.released_at, CASE WHEN r.state = 'expired' THEN r.expires_at END) <= ?3
    AND NOT EXISTS(SELECT 1 FROM effect_obligation eo WHERE eo.kind = 'publish_blob' AND eo.key = u.id)
    AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_request_resource
      WHERE c.request_resource_id = r.id AND c.request_resource_id IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_response_resource
      WHERE c.response_resource_id = r.id AND c.response_resource_id IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM resource_use ru WHERE ru.resource_id = r.id)`;

export function pruneModelUploads(
  store: EngineStore,
  blobs: BlobFiles,
  input: {
    now: number;
    cursor: ModelUploadCursor;
    batch?: number;
    log?: (message: string) => void;
  },
): { removed: number; next: ModelUploadCursor } {
  const batch = input.batch ?? MODEL_UPLOAD_PRUNE_BATCH;
  let afterRowid = input.cursor.afterRowid;
  let highWater = afterRowid === 0 ? undefined : input.cursor.highWater;
  highWater ??= maxTableRowid(store, "upload") ?? undefined;
  if (highWater === undefined) return { removed: 0, next: INITIAL_MODEL_UPLOAD_CURSOR };

  const cutoff = new Date(input.now - MODEL_SETTLED_RECEIPT_RETENTION_MS).toISOString();
  const rows = store
    .prepare(MODEL_UPLOAD_PAGE_SQL)
    .all(afterRowid, highWater, batch, cutoff) as Array<{
    retention_rowid: number | bigint;
    eligible_upload_id: string | null;
    resource_id: string | null;
  }>;
  if (rows.length === 0) return { removed: 0, next: INITIAL_MODEL_UPLOAD_CURSOR };

  const candidates = rows.flatMap((row) =>
    row.eligible_upload_id !== null && row.resource_id !== null
      ? [{ uploadId: row.eligible_upload_id, resourceId: row.resource_id }]
      : [],
  );
  const next: ModelUploadCursor =
    rows.length < batch
      ? INITIAL_MODEL_UPLOAD_CURSOR
      : { afterRowid: Number(rows[rows.length - 1]!.retention_rowid), highWater };

  if (candidates.length === 0) return { removed: 0, next };

  let removed = 0;
  const released = runMutation(store, (tx) => {
    const confirm = tx.prepare(CONFIRM_MODEL_UPLOAD_SQL);
    const deleteUpload = tx.prepare("DELETE FROM upload WHERE id = ?");
    const deleteResource = tx.prepare("DELETE FROM resource WHERE id = ?");
    const digests: string[] = [];
    for (const { uploadId, resourceId } of candidates) {
      const confirmed = confirm.get(uploadId, resourceId, cutoff) as
        { finalize_sha: string | null; resource_sha: string } | undefined;
      if (!confirmed) continue;
      deleteTargetIdempotencyInTx(tx, "upload", 0, uploadId);
      deleteUpload.run(uploadId);
      deleteResource.run(resourceId);
      if (confirmed.finalize_sha !== null) {
        deleteUnownedInlineInTx(tx, confirmed.finalize_sha);
        digests.push(confirmed.finalize_sha);
      }
      deleteUnownedInlineInTx(tx, confirmed.resource_sha);
      digests.push(confirmed.resource_sha);
      tx.changes.uploadChanged(uploadId);
      removed += 1;
    }
    tx.changes.blobChanged(...digests);
    return digests;
  });
  collectReleasedBodies(store, blobs, released, input.log);
  return { removed, next };
}
