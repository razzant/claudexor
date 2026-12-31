import { lstatSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isUsableRootAuthorityRecord, readRootAuthority } from "./root-authority-reader.js";
import { canonicalDefaultSocketPath } from "./token.js";
import { windowsWriterLockFree, windowsWriterTag } from "./windows-writer-lock.js";
import {
  inspectRawDaemonWriterLease,
  writerLeaseAnchorPath,
  writerLeasePath,
} from "./writer-lease.js";

/** Read-only proof that a damaged Windows writer slot can be re-evaluated under
 * `acquireRootAuthority` (or confirmed stopped after an accepted shutdown RPC):
 * the existing SQLite root lock is free, the barrier is intact, and the slot
 * carries one unambiguous tag with no conflicting readable owner key. Uses raw
 * filesystem inspection so an owner-change race never invokes PowerShell. */
export function recoverableWindowsWriterLease(
  socketPath: string,
  canonicalSocketPath = canonicalDefaultSocketPath(),
): boolean {
  if (process.platform !== "win32") return false;
  const canonicalAnchor = writerLeaseAnchorPath(canonicalSocketPath);
  const anchor = writerLeaseAnchorPath(socketPath);
  if (relative(dirname(canonicalAnchor), dirname(anchor)) !== "") return false;
  if (!windowsWriterLockFree(canonicalAnchor)) return false;
  const barrier = readRootAuthority(canonicalAnchor);
  if (barrier.status === "invalid") return false;
  if (barrier.status === "valid") {
    if (!isUsableRootAuthorityRecord(barrier.record)) return false;
  } else if (lstatSync(join(canonicalAnchor, "active.writer"), { throwIfNoEntry: false })) {
    return false;
  }
  const slotPath = writerLeasePath(socketPath);
  if (relative(canonicalAnchor, slotPath) === "") return false;
  if (relative(canonicalAnchor, anchor) === "" && barrier.status !== "valid") return false;
  if (!windowsWriterTag(slotPath)) return false;
  const lease = inspectRawDaemonWriterLease(socketPath);
  return (
    lease.status === "unknown" &&
    (lease.reason === "owner_missing" || lease.reason === "owner_malformed")
  );
}
