import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import {
  ControlResource,
  ControlUploadStatus,
  type ControlUploadCreateRequest,
} from "@claudexor/schema";
import { measureSync, measureWork } from "@claudexor/util";
import { StoreError } from "./errors.js";
import {
  bindIdempotencyInTx,
  deleteTargetIdempotencyInTx,
  lookupIdempotency,
  type IdempotencyBinding,
} from "./idempotency.js";
import { runMutation } from "./mutation.js";
import {
  putUploadInTx,
  readResourceRow,
  readUploadRow,
  type ResourceRow,
} from "./resource-rows.js";
import {
  isRetiredLegacyUpload,
  MODEL_SETTLED_RECEIPT_RETENTION_MS,
  recordAdoptedDescriptorFreeInTx,
} from "./model-transport-retention.js";
import { RETENTION_AGE_REVISIT_MS, RETENTION_ROW_WINDOW } from "./retention-pages.js";
import type { EngineStore } from "./store.js";

/** Ordinary accepted upload-binding lifetime starts at release/expiry, never at upload creation. */
export const UPLOAD_BINDING_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
/** Settled model-purpose upload bindings share the 24-hour post-settlement model window (`1A`, `INV-064`). */
export const MODEL_UPLOAD_BINDING_RETENTION_MS = MODEL_SETTLED_RECEIPT_RETENTION_MS;
/** The most expired targets one prune transaction confirms and deletes. */
export const UPLOAD_BINDING_PRUNE_BATCH = 100;
/** Key of the last of the next `?2` upload bindings after `?1`; null when none follow. */
export const UPLOAD_BINDING_WINDOW_END_SQL = `SELECT max(k) AS k FROM (SELECT key_digest AS k FROM idempotency
  WHERE owner='upload' AND pid=0 AND key_digest>?1 ORDER BY key_digest LIMIT ?2)`;
/** Targets of one window (`?1`, `?2`] whose binding and resource are both past
 * the 30-day sweep cutoff `?3`. The binding's own age is tested first (`#683`),
 * so a binding inside the 30-day window costs no `upload` or `resource` read
 * (native `model` bindings are already deleted at 24 hours by
 * `pruneModelUploads`, and `lookup()` enforces exact 24-hour/30-day expiry on
 * every point read). Both tests only narrow: `targetExpired()` decides. */
export const UPLOAD_BINDING_WINDOW_SQL = `SELECT DISTINCT i.target_id FROM idempotency i
  JOIN upload u ON u.id=i.target_id
  JOIN resource r ON r.id=json_extract(CAST(u.body AS TEXT), '$.resourceId')
  WHERE i.owner='upload' AND i.pid=0 AND i.key_digest>?1 AND i.key_digest<=?2
    AND i.created_at<=?3
    AND r.state IN ('released','expired')
    AND coalesce(r.released_at, CASE WHEN r.state='expired' THEN r.expires_at END)<=?3`;
export interface UploadBindingPrune {
  /** Stop, restart and storage recovery: the scan ends after its current step. */
  signal?: AbortSignal;
  /** Binding rows one synchronous read examines. */
  window?: number;
  /** The most targets one transaction confirms and deletes. */
  batch?: number;
}
export interface UploadBindingScan {
  /** Bindings this call deleted. */
  removed: number;
  /** The signal ended the scan before the last key: expired bindings may remain. */
  interrupted: boolean;
}
export type UploadOperation = "create" | "finalize" | "import";
export interface LegacyUploadBinding {
  operation: Exclude<UploadOperation, "import">;
  key: string;
  requestDigest: string;
  result: ControlUploadStatus | ControlResource;
}
export function uploadKeyDigest(operation: UploadOperation, key: string): string {
  return createHash("sha256").update(`${operation}\0${key}`).digest("hex");
}

/** Pure parser for the importer; serving lookup refuses a present invalid record. */
export function parseLegacyUploadBinding(
  raw: unknown,
  operation: LegacyUploadBinding["operation"],
  key: string,
): LegacyUploadBinding | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (value.operation !== operation || value.key !== key || typeof value.requestDigest !== "string")
    return undefined;
  const result =
    operation === "create"
      ? ControlUploadStatus.safeParse(value.result)
      : ControlResource.safeParse(value.result);
  if (!result.success) return undefined;
  return { operation, key, requestDigest: value.requestDigest, result: result.data };
}

/**
 * A present addressed record that cannot prove absence. Its message and problem
 * context carry the operation, key digest and root-relative file (CLI clients
 * keep only the message), never the raw key, record bytes, absolute path or
 * native error text. Retrying means resubmitting the same key after repair.
 */
function legacyBindingUnavailable(
  operation: UploadOperation,
  keyDigest: string,
  reason: "read_failed" | "invalid",
  cause?: unknown,
): StoreError {
  const file = `resource-store/idempotency/${keyDigest}.json`;
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  const errno =
    reason === "read_failed" && typeof code === "string" && /^E[A-Z0-9]+$/.test(code)
      ? code
      : undefined;
  const state =
    reason === "invalid" ? "is invalid" : `could not be read${errno ? ` (${errno})` : ""}`;
  return Object.assign(
    new StoreError(
      "legacy_upload_binding_unavailable",
      503,
      true,
      `historical upload ${operation} binding ${keyDigest} ${state}; restore ${file} under the daemon data root, then retry the same request with the same Idempotency-Key`,
      cause === undefined ? undefined : { cause },
    ),
    {
      requiredActions: [
        `Restore ${file} under the daemon data root (its original record and read access); deleting it does not repair the binding.`,
        "Retry the same request with the same Idempotency-Key.",
      ],
      context: { operation, keyDigest, reason, ...(errno ? { errno } : {}) },
    },
  );
}

const COMMAND_REFERENCES_RESOURCE_SQL = `SELECT (
  EXISTS(SELECT 1 FROM command INDEXED BY command_request_resource
    WHERE request_resource_id = ?1 AND request_resource_id IS NOT NULL)
  OR EXISTS(SELECT 1 FROM command INDEXED BY command_response_resource
    WHERE response_resource_id = ?1 AND response_resource_id IS NOT NULL)
) AS referenced`;

function uploadBindingRetentionMs(purpose: string | undefined | null): number {
  return purpose === "model" ? MODEL_UPLOAD_BINDING_RETENTION_MS : UPLOAD_BINDING_RETENTION_MS;
}

function expired(
  row: ResourceRow | undefined,
  now: number,
  legacyResource?: Pick<ControlResource, "purpose" | "createdAt">,
): boolean {
  if (!row) {
    if (legacyResource?.purpose !== "model") return false;
    const created = Date.parse(legacyResource.createdAt);
    return Number.isFinite(created) && now - created >= MODEL_UPLOAD_BINDING_RETENTION_MS;
  }
  if (row.state !== "released" && row.state !== "expired") return false;
  const releasedAt = row.releasedAt ?? (row.state === "expired" ? row.expiresAt : null);
  if (releasedAt === null) return false;
  const stamp = Date.parse(releasedAt);
  return Number.isFinite(stamp) && now - stamp >= uploadBindingRetentionMs(row.resource.purpose);
}

/** SQL is authoritative once adopted. Historical files are point-read only on an enabled miss. */
export class UploadBindings {
  /** Store time at which the last scan reached the end of the keys. */
  private scannedAt: number | null = null;

  constructor(private readonly store: EngineStore) {}

  lookup(
    operation: UploadOperation,
    key: string,
    requestDigest: string,
    uploadId?: string,
    createRequest?: ControlUploadCreateRequest,
  ): IdempotencyBinding | undefined {
    const address = {
      owner: "upload" as const,
      pid: 0,
      keyDigest: uploadKeyDigest(operation, key),
    };
    // Expired bindings are free even for a different request. Check their target before conflict.
    const target = this.store
      .prepare("SELECT target_id FROM idempotency WHERE owner='upload' AND pid=0 AND key_digest=?")
      .get(address.keyDigest) as { target_id: string } | undefined;
    if (target && this.targetExpired(target.target_id)) {
      runMutation(this.store, (tx) =>
        deleteTargetIdempotencyInTx(tx, "upload", 0, target.target_id),
      );
    }
    const saved = lookupIdempotency(this.store, address, requestDigest);
    // Keyed imports postdate the legacy file store; SQL is their only authority.
    if (saved || operation === "import") return saved;
    const enabled = this.store
      .prepare("SELECT value FROM meta WHERE key='legacy_idempotency_dir'")
      .get() as { value: string } | undefined;
    if (enabled?.value !== "present") return undefined;
    const legacy = this.readLegacy(operation, key, address.keyDigest);
    if (!legacy) return undefined;
    const targetId =
      operation === "create" ? (legacy.result as ControlUploadStatus).uploadId : uploadId!;
    const resource = operation === "finalize" ? (legacy.result as ControlResource) : undefined;
    const now = this.store.now().getTime();
    const existingUpload = readUploadRow(this.store, targetId);
    if (!existingUpload && isRetiredLegacyUpload(this.store, targetId)) return undefined;
    // An unflagged imported pre-SQL upload whose SQL row was pruned, or a descriptor-free
    // historical upload with no surviving resource/command owner, must never resurrect as open.
    if (
      operation === "create" &&
      !existingUpload &&
      !this.hasSurvivingUnlinkedLegacyOwner(
        now,
        legacy.requestDigest === requestDigest ? createRequest : undefined,
        (legacy.result as ControlUploadStatus).expectedBytes,
      )
    )
      return undefined;
    // Metadata or model age guards SQL cleanup, so a legacy JSON file cannot resurrect a retired binding.
    if (
      (existingUpload !== undefined && this.targetExpired(targetId)) ||
      (resource &&
        !(resource.purpose === "model" && this.commandReferencesResource(resource.resourceId)) &&
        expired(
          readResourceRow(this.store, resource.resourceId),
          now,
          existingUpload ? undefined : resource,
        ))
    )
      return undefined;
    const binding: IdempotencyBinding = {
      ...address,
      operation,
      requestDigest: legacy.requestDigest,
      targetId,
      result: legacy.result,
      createdAt: this.store.now().toISOString(),
    };
    if (binding.requestDigest !== requestDigest)
      throw Object.assign(new Error("idempotency key was already used with a different request"), {
        code: "idempotency_conflict",
        status: 409,
      });
    runMutation(this.store, (tx) => {
      // Legacy finalize files have no upload id, but this exact request supplies it.
      // Keep a published target for lifetime accounting; never recreate resource bytes/metadata.
      const currentUpload = readUploadRow(tx, targetId);
      if (resource && !currentUpload) {
        putUploadInTx(tx, {
          request: {
            kind: resource.kind,
            mime: resource.mime,
            name: resource.name,
            sizeBytes: resource.sizeBytes,
            ...(resource.purpose ? { purpose: resource.purpose } : {}),
          },
          status: {
            uploadId: targetId,
            state: "uploaded",
            receivedBytes: resource.sizeBytes,
            expectedBytes: resource.sizeBytes,
          },
          state: "published",
          finalizeSha: null,
          resourceId: resource.resourceId,
          legacy: true,
          legacyResourceCreatedAt: resource.createdAt,
        });
        if (!readResourceRow(tx, resource.resourceId)) {
          recordAdoptedDescriptorFreeInTx(tx, {
            uploadId: targetId,
            resourceId: resource.resourceId,
          });
        }
        tx.changes.uploadChanged(targetId);
      } else if (currentUpload && !currentUpload.legacy) {
        putUploadInTx(tx, { ...currentUpload, legacy: true });
        tx.changes.uploadChanged(targetId);
      } else if (!currentUpload && operation === "create") {
        recordAdoptedDescriptorFreeInTx(tx, { uploadId: targetId });
      }
      bindIdempotencyInTx(tx, binding);
    });
    return binding;
  }

  /**
   * Sweep upload bindings past the 30-day window. Native SQL `purpose='model'`
   * upload, resource and binding rows are already reclaimed at 24 hours by
   * `pruneModelUploads`, and `lookup()` enforces the exact 24-hour (`model`) or
   * 30-day (ordinary) post-settlement lifetime on every point read; this scan
   * reclaims ordinary bindings and any adopted historical bindings past 30 days
   * without touching `upload` or `resource` for younger bindings (`#683`).
   *
   * One scan walks every upload binding in key order. Each synchronous step
   * (measured under `prune.terminal`) reads one window of rows or settles one
   * batch of targets, then yields to admission, so the scan's longest hold of
   * the event loop is one such step whatever the store holds. A scan that
   * reached the last key is not repeated before `RETENTION_AGE_REVISIT_MS`.
   */
  async prune(input: UploadBindingPrune = {}): Promise<UploadBindingScan> {
    const interrupted = () => input.signal?.aborted === true;
    const now = this.store.now().getTime();
    const sinceScan = this.scannedAt === null ? null : now - this.scannedAt;
    // A clock that moved back proves nothing about elapsed time: scan.
    if (sinceScan !== null && sinceScan >= 0 && sinceScan < RETENTION_AGE_REVISIT_MS)
      return { removed: 0, interrupted: false };
    // Only a scan that was due can be cut short.
    if (interrupted()) return { removed: 0, interrupted: true };
    const window = input.window ?? RETENTION_ROW_WINDOW;
    const batch = input.batch ?? UPLOAD_BINDING_PRUNE_BATCH;
    const cutoff = new Date(now - UPLOAD_BINDING_RETENTION_MS).toISOString();
    const windowEnd = this.store.prepare(UPLOAD_BINDING_WINDOW_END_SQL);
    const candidates = this.store.prepare(UPLOAD_BINDING_WINDOW_SQL);
    // Targets SQL selected that no transaction has settled yet.
    const pending = new Set<string>();
    let removed = 0;
    const measureStep = <T>(body: () => T): T =>
      measureWork("prune.terminal", () => measureSync("prune.terminal", body));
    const settle = () =>
      measureStep(() => {
        const targets = [...pending].slice(0, batch);
        const confirmed = targets.filter((id) => this.targetExpired(id));
        if (confirmed.length)
          removed += runMutation(this.store, (tx) =>
            confirmed.reduce((n, id) => n + deleteTargetIdempotencyInTx(tx, "upload", 0, id), 0),
          );
        for (const id of targets) pending.delete(id);
      });
    let cursor = "";
    while (!interrupted()) {
      const end = measureStep(() => {
        const nextEnd = (windowEnd.get(cursor, window) as { k: string | null }).k;
        if (nextEnd !== null) {
          for (const row of candidates.all(cursor, nextEnd, cutoff) as Array<{
            target_id: string;
          }>)
            pending.add(row.target_id);
          cursor = nextEnd;
        }
        return nextEnd;
      });
      // A full batch settles before the next read; the rest settles after the last key.
      while (pending.size >= batch || (end === null && pending.size > 0)) {
        await yieldToAdmission();
        if (interrupted()) return { removed, interrupted: true };
        settle();
      }
      if (end === null) {
        this.scannedAt = this.store.now().getTime();
        return { removed, interrupted: false };
      }
      await yieldToAdmission();
    }
    return { removed, interrupted: true };
  }

  private commandReferencesResource(resourceId: string): boolean {
    const row = this.store.prepare(COMMAND_REFERENCES_RESOURCE_SQL).get(resourceId) as {
      referenced: number | bigint;
    };
    return Number(row.referenced) === 1;
  }

  private hasSurvivingUnlinkedLegacyOwner(
    now: number,
    createRequest?: ControlUploadCreateRequest,
    expectedBytes?: number,
  ): boolean {
    if (!createRequest || createRequest.purpose === "model") {
      const maxCmdRow = this.store.prepare("SELECT max(rowid) AS n FROM command").get() as {
        n: number | bigint | null;
      };
      const maxCmdRowid = maxCmdRow.n === null ? 0 : Number(maxCmdRow.n);
      if (maxCmdRowid > 0) {
        const cmdPage = this.store.prepare(
          `SELECT rowid AS r, operation, live, kind, request_resource_id, response_resource_id
             FROM command WHERE rowid > ? ORDER BY rowid LIMIT 200`,
        );
        let after = 0;
        let stopAtNonLegacy = maxCmdRowid > 1_000;
        outerCmd: while (true) {
          const rows = cmdPage.all(after) as Array<{
            r: number | bigint;
            operation: string;
            live: number | bigint;
            kind: string;
            request_resource_id: string | null;
            response_resource_id: string | null;
          }>;
          if (rows.length === 0) break;
          for (const row of rows) {
            after = Number(row.r);
            if (row.operation !== "legacy") {
              if (stopAtNonLegacy) break outerCmd;
              continue;
            }
            if (Number(row.live) !== 1 || row.kind !== "model") continue;
            if (
              (row.request_resource_id !== null &&
                readResourceRow(this.store, row.request_resource_id) === undefined) ||
              (row.response_resource_id !== null &&
                readResourceRow(this.store, row.response_resource_id) === undefined)
            ) {
              return true;
            }
          }
          if (rows.length < 200) break;
        }
      }
    }

    const maxResRow = this.store.prepare("SELECT max(rowid) AS n FROM resource").get() as {
      n: number | bigint | null;
    };
    const maxResRowid = maxResRow.n === null ? 0 : Number(maxResRow.n);
    if (maxResRowid === 0) return false;
    let upperRowid = maxResRowid;
    if (maxResRowid > 1_000) {
      const firstSqlRes = this.store
        .prepare(
          `SELECT r.rowid AS n FROM upload u
             JOIN resource r ON r.id = CASE WHEN json_valid(CAST(u.body AS TEXT))
               THEN json_extract(CAST(u.body AS TEXT), '$.resourceId') END
             WHERE json_valid(CAST(u.body AS TEXT))
               AND json_extract(CAST(u.body AS TEXT), '$.sql') = 1
             ORDER BY u.rowid LIMIT 1`,
        )
        .get() as { n: number | bigint } | undefined;
      if (firstSqlRes) upperRowid = Number(firstSqlRes.n) - 1;
    }
    if (upperRowid <= 0) return false;
    const resPage = this.store.prepare(
      "SELECT rowid AS r, id, purpose, kind, size_bytes FROM resource WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT 200",
    );
    let afterRes = 0;
    while (afterRes < upperRowid) {
      const rows = resPage.all(afterRes, upperRowid) as Array<{
        r: number | bigint;
        id: string;
        purpose: string | null;
        kind: string;
        size_bytes: number | bigint;
      }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        afterRes = Number(row.r);
        if (expectedBytes !== undefined && Number(row.size_bytes) !== expectedBytes) continue;
        if (
          createRequest &&
          ((row.purpose ?? undefined) !== createRequest.purpose || row.kind !== createRequest.kind)
        )
          continue;
        if (row.purpose === "model" && this.commandReferencesResource(row.id)) return true;
        const full = readResourceRow(this.store, row.id);
        if (full && !expired(full, now)) return true;
      }
      if (rows.length < 200) break;
    }
    return false;
  }

  private targetExpired(id: string): boolean {
    const upload = readUploadRow(this.store, id);
    if (!upload) return !this.hasSurvivingUnlinkedLegacyOwner(this.store.now().getTime());
    if (!upload.resourceId) return false;
    const resourceRow = readResourceRow(this.store, upload.resourceId);
    const isModel = upload.request.purpose === "model" || resourceRow?.resource.purpose === "model";
    if (isModel && this.commandReferencesResource(upload.resourceId)) return false;
    const legacyResource =
      !resourceRow && upload.legacy && upload.legacyResourceCreatedAt
        ? { purpose: upload.request.purpose, createdAt: upload.legacyResourceCreatedAt }
        : undefined;
    return expired(resourceRow, this.store.now().getTime(), legacyResource);
  }
  private readLegacy(
    operation: LegacyUploadBinding["operation"],
    key: string,
    digest: string,
  ): LegacyUploadBinding | undefined {
    let text: string;
    try {
      text = readFileSync(
        join(this.store.paths.resourceStore, "idempotency", `${digest}.json`),
        "utf8",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw legacyBindingUnavailable(operation, digest, "read_failed", error);
    }
    let legacy: LegacyUploadBinding | undefined;
    try {
      legacy = parseLegacyUploadBinding(JSON.parse(text), operation, key);
    } catch (error) {
      throw legacyBindingUnavailable(operation, digest, "invalid", error);
    }
    if (!legacy) throw legacyBindingUnavailable(operation, digest, "invalid");
    return legacy;
  }
}
