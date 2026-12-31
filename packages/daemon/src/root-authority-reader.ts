import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRuntimeSemver } from "@claudexor/util";

/** Permanent root-authority barrier marker (issue #165 D1); the barrier
 * directory carries no top-level owner.json, so pre-fix claimants fail closed. */
export const ROOT_AUTHORITY_MARKER_FILE = "root-authority-v2.json";

export const ROOT_AUTHORITY_SCHEMA_VERSION = 2;
/** First fixed writer-protocol epoch. Pre-fix runtimes have no epoch at all;
 * a record with a lower OR higher epoch than this build supports is refused. */
export const ROOT_AUTHORITY_EPOCH = 2;

export interface RootAuthorityRecord {
  schemaVersion: typeof ROOT_AUTHORITY_SCHEMA_VERSION;
  epoch: number;
  /** `vacant` until some fixed runtime proved it could serve this root;
   * `served` afterwards (with `floor` recording that runtime's version). */
  state: "vacant" | "served";
  /** Semantic version of the last fixed runtime that proved it could serve. */
  floor?: string;
}

export type RootAuthorityStatus =
  | { status: "absent"; markerPath: string }
  | { status: "valid"; markerPath: string; record: RootAuthorityRecord }
  | { status: "invalid"; markerPath: string; reason: string };

function parseRootAuthorityRecord(raw: string): RootAuthorityRecord | string {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "marker is not valid JSON";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "marker is not a JSON object";
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== ROOT_AUTHORITY_SCHEMA_VERSION) {
    return `marker schemaVersion is not ${ROOT_AUTHORITY_SCHEMA_VERSION}`;
  }
  if (!Number.isSafeInteger(record.epoch) || (record.epoch as number) <= 0) {
    return "marker epoch is not a positive integer";
  }
  if (record.state !== "vacant" && record.state !== "served") {
    return "marker state is not vacant/served";
  }
  if (record.floor !== undefined && !isRuntimeSemver(record.floor)) {
    return "marker floor is not an x.y.z semver";
  }
  return {
    schemaVersion: ROOT_AUTHORITY_SCHEMA_VERSION,
    epoch: record.epoch as number,
    state: record.state,
    ...(record.floor !== undefined ? { floor: record.floor as string } : {}),
  };
}

/** Fail-closed barrier read: only a physically missing marker is `absent`.
 * C9c: the marker is validated like the startup-diagnostics target — a
 * symlink, a multi-linked file, a foreign uid, or group/other-accessible
 * permissions cannot carry root authority. */
export function readRootAuthority(anchorPath: string): RootAuthorityStatus {
  const markerPath = join(anchorPath, ROOT_AUTHORITY_MARKER_FILE);
  try {
    const anchor = lstatSync(anchorPath);
    if (anchor.isSymbolicLink() || !anchor.isDirectory()) {
      return { status: "invalid", markerPath, reason: "barrier path is not a directory" };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { status: "absent", markerPath };
    }
    return { status: "invalid", markerPath, reason: "barrier directory is unreadable" };
  }
  let raw: string;
  try {
    const stat = lstatSync(markerPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: "invalid", markerPath, reason: "marker is not a regular file" };
    }
    if (stat.nlink !== 1) {
      return { status: "invalid", markerPath, reason: "marker is not singly linked" };
    }
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) {
        return { status: "invalid", markerPath, reason: "marker has a foreign uid" };
      }
      if ((stat.mode & 0o077) !== 0) {
        return { status: "invalid", markerPath, reason: "marker permissions are not private" };
      }
    }
    raw = readFileSync(markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { status: "absent", markerPath };
    }
    return { status: "invalid", markerPath, reason: "marker is unreadable" };
  }
  const record = parseRootAuthorityRecord(raw);
  if (typeof record === "string") return { status: "invalid", markerPath, reason: record };
  return { status: "valid", markerPath, record };
}

export function isUsableRootAuthorityRecord(record: RootAuthorityRecord): boolean {
  return (
    record.epoch === ROOT_AUTHORITY_EPOCH &&
    (record.state === "served" ? record.floor !== undefined : record.floor === undefined)
  );
}

export function hasUsableRootAuthorityBarrier(anchorPath: string): boolean {
  const status = readRootAuthority(anchorPath);
  return status.status === "valid" && isUsableRootAuthorityRecord(status.record);
}
