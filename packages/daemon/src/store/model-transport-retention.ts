import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BlobFiles, deleteUnownedInlineInTx, sha256Hex } from "./blob-files.js";
import { collectReleasedBodies } from "./event-store.js";
import { deleteTargetIdempotencyInTx } from "./idempotency.js";
import { runMutation, type SqlWriteContext } from "./mutation.js";
import type { EngineStore } from "./store.js";

/** Settled model receipt and transport retention (`1A`, `INV-064`): 24 hours after
 * termination AND post-ACK/post-expiry settlement. Unacknowledged `ready` results
 * keep their full 30-day custody window before settling. */
export const MODEL_SETTLED_RECEIPT_RETENTION_MS = 24 * 60 * 60 * 1000;
const MODEL_RETENTION_BATCH = 100;
const MODEL_UPLOAD_PRUNE_BATCH = 200;
const RETIRED_LEGACY_UPLOADS_META_KEY = "retired_legacy_uploads";
const MAX_SYNTHETIC_RETIRED_LEGACY_UPLOADS = 512;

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

const RESPONSE_RESOURCE_CLOCK_SQL = `(SELECT coalesce(r.released_at, CASE WHEN r.state = 'expired' THEN r.expires_at END)
  FROM resource r WHERE r.id = command.response_resource_id)`;

/** Bounded page over one `(response_state, NULL)` prefix of `command_expiry`. */
export const MODEL_RECEIPT_PAGE_SQL = `SELECT rowid AS retention_rowid,
  CASE WHEN ${SETTLED_ELIGIBILITY_SQL} THEN id END AS eligible_id,
  result_sha,
  ${RESPONSE_RESOURCE_CLOCK_SQL} AS response_resource_clock
  FROM command INDEXED BY command_expiry
  WHERE kind = 'model' AND response_state IS ?1 AND response_expires_at IS NULL
    AND rowid > ?2 AND rowid <= ?3
  ORDER BY rowid LIMIT ?4`;

/** Covers any `response_state = 'expired'` row carrying a non-null `response_expires_at`. */
export const MODEL_RECEIPT_EXPIRED_EXPIRY_PAGE_SQL = `SELECT rowid AS retention_rowid,
  response_expires_at,
  CASE WHEN rowid <= ?3 AND ${SETTLED_ELIGIBILITY_SQL} THEN id END AS eligible_id,
  result_sha,
  ${RESPONSE_RESOURCE_CLOCK_SQL} AS response_resource_clock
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
  examined: number;
  /** Disposable scan progress across `command_expiry` prefixes; wraps after high-water. */
  next: ModelReceiptCursor;
}

export function isInitialModelReceiptCursor(cursor: ModelReceiptCursor): boolean {
  return cursor.prefixIndex === 0 && cursor.afterRowid === 0 && !cursor.afterExpiresAt;
}

export function isInitialModelUploadCursor(cursor: ModelUploadCursor): boolean {
  return cursor.afterRowid === 0;
}

function maxTableRowid(store: EngineStore, table: "command" | "upload"): number | null {
  const row = store.prepare(`SELECT max(rowid) AS n FROM ${table}`).get() as {
    n: number | bigint | null;
  };
  return row.n === null ? null : Number(row.n);
}

/** Pre-SQL imported model receipts may have no `resource` row left on disk while
 * `import-records.ts` preserved `response.releasedAt` in the command's `result_sha` blob. */
function persistedResponseSettledByCutoff(
  store: EngineStore,
  resultSha: string | null,
  cutoffMs: number,
): boolean {
  if (resultSha === null) return true;
  const blob = store.prepare("SELECT size, inline FROM blob WHERE sha256 = ?").get(resultSha) as
    { size: number | bigint; inline: Uint8Array | null } | undefined;
  if (!blob) return false;
  let bytes: Buffer;
  try {
    bytes = blob.inline
      ? Buffer.from(blob.inline)
      : /^[0-9a-f]{64}$/.test(resultSha)
        ? readFileSync(join(store.paths.blobs, resultSha))
        : Buffer.alloc(0);
    if (bytes.byteLength !== Number(blob.size) || sha256Hex(bytes) !== resultSha) return false;
    const parsed = JSON.parse(bytes.toString("utf8")) as {
      response?: { releasedAt?: unknown; expiresAt?: unknown };
    } | null;
    const raw = parsed?.response?.releasedAt ?? parsed?.response?.expiresAt;
    const stamp = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    return Number.isFinite(stamp) && stamp <= cutoffMs;
  } catch {
    return false;
  }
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
  const initialWindow = input.window ?? batch;
  let remaining = initialWindow;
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
  if (highWater === undefined) return { ids: [], examined: 0, next: INITIAL_MODEL_RECEIPT_CURSOR };

  const cutoffMs = input.now.getTime() - MODEL_SETTLED_RECEIPT_RETENTION_MS;
  const cutoff = new Date(cutoffMs).toISOString();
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
    const needsBodyClockFallback =
      prefix.kind === "non_null_expired" ||
      prefix.state === "acknowledged" ||
      prefix.state === "expired";

    if (prefix.kind === "null_expiry") {
      const rows = nullExpiryStmt.all(prefix.state, afterRowid, highWater, ask, cutoff) as Array<{
        retention_rowid: number | bigint;
        eligible_id: string | null;
        result_sha: string | null;
        response_resource_clock: string | null;
      }>;
      let consumed = 0;
      let stoppedEarly = false;
      for (const row of rows) {
        consumed += 1;
        afterRowid = Number(row.retention_rowid);
        if (row.eligible_id !== null) {
          const settled =
            !needsBodyClockFallback ||
            row.response_resource_clock !== null ||
            persistedResponseSettledByCutoff(store, row.result_sha, cutoffMs);
          if (settled) {
            ids.push(row.eligible_id);
            if (ids.length >= batch) {
              stoppedEarly = consumed < rows.length || rows.length === ask;
              break;
            }
          }
        }
      }
      remaining -= consumed;
      if (!stoppedEarly && rows.length < ask) {
        prefixIndex = (prefixIndex + 1) % MODEL_SETTLED_PREFIXES.length;
        afterRowid = 0;
        afterExpiresAt = "";
        if (prefixIndex === 0)
          return {
            ids,
            examined: initialWindow - remaining,
            next: INITIAL_MODEL_RECEIPT_CURSOR,
          };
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
        result_sha: string | null;
        response_resource_clock: string | null;
      }>;
      let consumed = 0;
      let stoppedEarly = false;
      for (const row of rows) {
        consumed += 1;
        afterExpiresAt = row.response_expires_at;
        afterRowid = Number(row.retention_rowid);
        if (row.eligible_id !== null) {
          const settled =
            row.response_resource_clock !== null ||
            persistedResponseSettledByCutoff(store, row.result_sha, cutoffMs);
          if (settled) {
            ids.push(row.eligible_id);
            if (ids.length >= batch) {
              stoppedEarly = consumed < rows.length || rows.length === ask;
              break;
            }
          }
        }
      }
      remaining -= consumed;
      if (!stoppedEarly && rows.length < ask) {
        prefixIndex = (prefixIndex + 1) % MODEL_SETTLED_PREFIXES.length;
        afterRowid = 0;
        afterExpiresAt = "";
        if (prefixIndex === 0)
          return {
            ids,
            examined: initialWindow - remaining,
            next: INITIAL_MODEL_RECEIPT_CURSOR,
          };
      } else {
        break;
      }
    }
  }

  return {
    ids,
    examined: initialWindow - remaining,
    next: {
      prefixIndex,
      afterRowid,
      ...(afterExpiresAt ? { afterExpiresAt } : {}),
      highWater,
    },
  };
}

/** Bounded creation-ordered `upload` + `resource` sweep for settled model payloads,
 * including synthetic descriptor-free published model uploads adopted by v6.6.0 or later. */
export const MODEL_UPLOAD_PAGE_SQL = `SELECT u.retention_rowid,
  CASE WHEN (
      r.id IS NOT NULL
      AND u.is_legacy = 0
      AND (u.has_finalization = 1 OR u.is_synthetic_model = 1)
      AND r.purpose = 'model'
      AND r.state IN ('released','expired')
      AND coalesce(r.released_at, CASE WHEN r.state = 'expired' THEN r.expires_at END) <= ?4
      AND NOT EXISTS(SELECT 1 FROM effect_obligation eo WHERE eo.kind = 'publish_blob' AND eo.key = u.id)
      AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_request_resource
        WHERE c.request_resource_id = r.id AND c.request_resource_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_response_resource
        WHERE c.response_resource_id = r.id AND c.response_resource_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM resource_use ru WHERE ru.resource_id = r.id)
    ) OR (
      r.id IS NULL
      AND u.is_synthetic_model = 1
      AND u.target_resource_id IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM effect_obligation eo WHERE eo.kind = 'publish_blob' AND eo.key = u.id)
      AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_request_resource
        WHERE c.request_resource_id = u.target_resource_id AND c.request_resource_id IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_response_resource
        WHERE c.response_resource_id = u.target_resource_id AND c.response_resource_id IS NOT NULL)
      AND coalesce(
        u.legacy_created_at,
        (SELECT min(coalesce(json_extract(CAST(i.result AS TEXT), '$.createdAt'), i.created_at))
          FROM idempotency i
          WHERE i.target_id = u.id AND i.owner = 'upload' AND i.pid = 0 AND i.operation = 'finalize'),
        ''
      ) <= ?4
    )
  THEN u.id END AS eligible_upload_id,
  r.id AS resource_id,
  CASE WHEN r.id IS NULL AND u.is_synthetic_model = 1 THEN u.target_resource_id END AS synthetic_resource_id
FROM (
  SELECT rowid AS retention_rowid, id,
    CASE WHEN state IN ('published','discarded') AND json_valid(CAST(body AS TEXT))
      THEN json_extract(CAST(body AS TEXT), '$.resourceId') END AS target_resource_id,
    CASE WHEN json_valid(CAST(body AS TEXT)) AND coalesce(json_extract(CAST(body AS TEXT), '$.legacy'), 0) = 1
      THEN 1 ELSE 0 END AS is_legacy,
    CASE WHEN json_valid(CAST(body AS TEXT)) AND json_type(CAST(body AS TEXT), '$.finalization') = 'object'
      THEN 1 ELSE 0 END AS has_finalization,
    CASE WHEN state = 'published' AND json_valid(CAST(body AS TEXT))
      AND json_type(CAST(body AS TEXT), '$.finalization') IS NULL
      AND json_extract(CAST(body AS TEXT), '$.request.purpose') = 'model'
      THEN 1 ELSE 0 END AS is_synthetic_model,
    CASE WHEN json_valid(CAST(body AS TEXT))
      THEN json_extract(CAST(body AS TEXT), '$.legacyResourceCreatedAt') END AS legacy_created_at
  FROM upload
  WHERE rowid > ?1 AND rowid <= ?2
  ORDER BY rowid LIMIT ?3
) u
LEFT JOIN resource r ON r.id = u.target_resource_id`;

const CONFIRM_MODEL_UPLOAD_SQL = `SELECT u.finalize_sha,
  coalesce(json_extract(CAST(u.body AS TEXT), '$.sql'), 0) AS is_sql_native,
  CASE WHEN json_type(CAST(u.body AS TEXT), '$.finalization') IS NULL THEN 1 ELSE 0 END AS is_synthetic,
  r.sha256 AS resource_sha
  FROM upload u
  JOIN resource r ON r.id = ?2
  WHERE u.id = ?1
    AND u.state IN ('published','discarded')
    AND json_valid(CAST(u.body AS TEXT))
    AND coalesce(json_extract(CAST(u.body AS TEXT), '$.legacy'), 0) != 1
    AND (json_type(CAST(u.body AS TEXT), '$.finalization') = 'object'
      OR (u.state = 'published' AND json_type(CAST(u.body AS TEXT), '$.finalization') IS NULL
        AND json_extract(CAST(u.body AS TEXT), '$.request.purpose') = 'model'))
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

const CONFIRM_SYNTHETIC_MODEL_UPLOAD_SQL = `SELECT u.finalize_sha
  FROM upload u
  WHERE u.id = ?1
    AND u.state = 'published'
    AND json_valid(CAST(u.body AS TEXT))
    AND json_type(CAST(u.body AS TEXT), '$.finalization') IS NULL
    AND json_extract(CAST(u.body AS TEXT), '$.request.purpose') = 'model'
    AND json_extract(CAST(u.body AS TEXT), '$.resourceId') = ?2
    AND NOT EXISTS(SELECT 1 FROM resource r WHERE r.id = ?2)
    AND NOT EXISTS(SELECT 1 FROM effect_obligation eo WHERE eo.kind = 'publish_blob' AND eo.key = u.id)
    AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_request_resource
      WHERE c.request_resource_id = ?2 AND c.request_resource_id IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM command c INDEXED BY command_response_resource
      WHERE c.response_resource_id = ?2 AND c.response_resource_id IS NOT NULL)
    AND coalesce(
      json_extract(CAST(u.body AS TEXT), '$.legacyResourceCreatedAt'),
      (SELECT min(coalesce(json_extract(CAST(i.result AS TEXT), '$.createdAt'), i.created_at))
        FROM idempotency i
        WHERE i.target_id = u.id AND i.owner = 'upload' AND i.pid = 0 AND i.operation = 'finalize'),
      ''
    ) <= ?3`;

interface RetiredLegacyUploadsRecord {
  pinned: string[];
  recent: string[];
}

function readRetiredLegacyUploads(
  sql: Pick<SqlWriteContext, "prepare">,
): RetiredLegacyUploadsRecord {
  const row = sql
    .prepare("SELECT value FROM meta WHERE key = ?")
    .get(RETIRED_LEGACY_UPLOADS_META_KEY) as { value: string } | undefined;
  if (!row) return { pinned: [], recent: [] };
  try {
    const parsed = JSON.parse(row.value) as Partial<RetiredLegacyUploadsRecord>;
    return {
      pinned: Array.isArray(parsed.pinned)
        ? parsed.pinned.filter((x): x is string => typeof x === "string")
        : [],
      recent: Array.isArray(parsed.recent)
        ? parsed.recent.filter((x): x is string => typeof x === "string")
        : [],
    };
  } catch {
    return { pinned: [], recent: [] };
  }
}

export function isRetiredLegacyUpload(
  sql: Pick<SqlWriteContext, "prepare">,
  uploadId: string,
): boolean {
  const record = readRetiredLegacyUploads(sql);
  return record.pinned.includes(uploadId) || record.recent.includes(uploadId);
}

export function recordRetiredLegacyUploadsInTx(
  sql: SqlWriteContext,
  entries: { pinned?: readonly string[]; recent?: readonly string[] },
): void {
  const addPinned = entries.pinned ?? [];
  const addRecent = entries.recent ?? [];
  if (addPinned.length === 0 && addRecent.length === 0) return;
  const current = readRetiredLegacyUploads(sql);
  const pinned = [...new Set([...current.pinned, ...addPinned])];
  const recent = [...new Set([...current.recent, ...addRecent])].slice(
    -MAX_SYNTHETIC_RETIRED_LEGACY_UPLOADS,
  );
  sql
    .prepare(
      "INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(RETIRED_LEGACY_UPLOADS_META_KEY, JSON.stringify({ pinned, recent }));
}

export function pruneModelUploads(
  store: EngineStore,
  blobs: BlobFiles,
  input: {
    now: number;
    cursor: ModelUploadCursor;
    batch?: number;
    log?: (message: string) => void;
  },
): { removed: number; examined: number; next: ModelUploadCursor } {
  const batch = input.batch ?? MODEL_UPLOAD_PRUNE_BATCH;
  let afterRowid = input.cursor.afterRowid;
  let highWater = afterRowid === 0 ? undefined : input.cursor.highWater;
  highWater ??= maxTableRowid(store, "upload") ?? undefined;
  if (highWater === undefined)
    return { removed: 0, examined: 0, next: INITIAL_MODEL_UPLOAD_CURSOR };

  const cutoff = new Date(input.now - MODEL_SETTLED_RECEIPT_RETENTION_MS).toISOString();
  const rows = store
    .prepare(MODEL_UPLOAD_PAGE_SQL)
    .all(afterRowid, highWater, batch, cutoff) as Array<{
    retention_rowid: number | bigint;
    eligible_upload_id: string | null;
    resource_id: string | null;
    synthetic_resource_id: string | null;
  }>;
  if (rows.length === 0) return { removed: 0, examined: 0, next: INITIAL_MODEL_UPLOAD_CURSOR };

  const candidates: Array<{
    kind: "resource" | "synthetic";
    uploadId: string;
    resourceId: string;
  }> = [];
  for (const row of rows) {
    if (row.eligible_upload_id !== null && row.resource_id !== null) {
      candidates.push({
        kind: "resource",
        uploadId: row.eligible_upload_id,
        resourceId: row.resource_id,
      });
    } else if (row.eligible_upload_id !== null && row.synthetic_resource_id !== null) {
      candidates.push({
        kind: "synthetic",
        uploadId: row.eligible_upload_id,
        resourceId: row.synthetic_resource_id,
      });
    }
  }
  const next: ModelUploadCursor =
    rows.length < batch
      ? INITIAL_MODEL_UPLOAD_CURSOR
      : { afterRowid: Number(rows[rows.length - 1]!.retention_rowid), highWater };

  if (candidates.length === 0) return { removed: 0, examined: rows.length, next };

  const legacyDirPresent =
    (
      store.prepare("SELECT value FROM meta WHERE key='legacy_idempotency_dir'").get() as
        { value: string } | undefined
    )?.value === "present";

  let removed = 0;
  const released = runMutation(store, (tx) => {
    const confirm = tx.prepare(CONFIRM_MODEL_UPLOAD_SQL);
    const confirmSynthetic = tx.prepare(CONFIRM_SYNTHETIC_MODEL_UPLOAD_SQL);
    const deleteUpload = tx.prepare("DELETE FROM upload WHERE id = ?");
    const deleteResource = tx.prepare("DELETE FROM resource WHERE id = ?");
    const digests: string[] = [];
    const retiredPinned: string[] = [];
    const retiredRecent: string[] = [];

    for (const candidate of candidates) {
      const { uploadId, resourceId } = candidate;
      if (candidate.kind === "synthetic") {
        const confirmed = confirmSynthetic.get(uploadId, resourceId, cutoff) as
          { finalize_sha: string | null } | undefined;
        if (!confirmed) continue;
        if (existsSync(join(store.paths.resourceStore, "uploads", `${uploadId}.json`))) {
          retiredPinned.push(uploadId);
        } else {
          retiredRecent.push(uploadId);
        }
        deleteTargetIdempotencyInTx(tx, "upload", 0, uploadId);
        deleteUpload.run(uploadId);
        if (confirmed.finalize_sha !== null) {
          deleteUnownedInlineInTx(tx, confirmed.finalize_sha);
          digests.push(confirmed.finalize_sha);
        }
        tx.changes.uploadChanged(uploadId);
        removed += 1;
        continue;
      }

      const confirmed = confirm.get(uploadId, resourceId, cutoff) as
        | {
            finalize_sha: string | null;
            is_sql_native: number | bigint;
            is_synthetic: number | bigint;
            resource_sha: string;
          }
        | undefined;
      if (!confirmed) continue;
      // Only pre-SQL imported uploads have a descriptor in resource-store/uploads/<id>.json,
      // and synthetic v6.6.0-adopted published uploads lack `finalization`. Ordinary v4.0-v6.6.0
      // SQL uploads have `finalization` and no descriptor and must never flood `retiredRecent`.
      if (legacyDirPresent && Number(confirmed.is_sql_native) !== 1) {
        if (existsSync(join(store.paths.resourceStore, "uploads", `${uploadId}.json`))) {
          retiredPinned.push(uploadId);
        } else if (Number(confirmed.is_synthetic) === 1) {
          retiredRecent.push(uploadId);
        }
      }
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

    recordRetiredLegacyUploadsInTx(tx, { pinned: retiredPinned, recent: retiredRecent });
    tx.changes.blobChanged(...digests);
    return digests;
  });
  collectReleasedBodies(store, blobs, released, input.log);
  return { removed, examined: rows.length, next };
}
