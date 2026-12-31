import { dirname, relative } from "node:path";
import { hasUsableRootAuthorityBarrier } from "./root-authority-reader.js";
import { canonicalDefaultSocketPath } from "./token.js";
import { withFreeExistingWindowsWriterLock, windowsWriterTag } from "./windows-writer-lock.js";
export { windowsWriterLockHeld, windowsWriterTag } from "./windows-writer-lock.js";
import {
  inspectRawDaemonWriterLease,
  sameDaemonLeaseOwnerRecord,
  writerLeaseAnchorPath,
  writerLeasePath,
  type DaemonLeaseOwner,
  type DaemonWriterLeaseStatus,
} from "./writer-lease.js";

/** Read-only proof under an EXCLUSIVE free existing SQLite root lock that a
 * Windows writer slot can be re-evaluated under `acquireRootAuthority` (or
 * confirmed stopped after an accepted shutdown RPC): the existing SQLite root
 * lock is exclusively free, the canonical barrier is intact, and the slot
 * carries one unambiguous canonical tag matching the observed generation with
 * either damaged non-conflicting regular owner bytes or an already-classified
 * matching owner whose birth is unavailable (never a live `identity_match`).
 * Never invokes PowerShell. */
export function recoverableWindowsWriterLease(
  socketPath: string,
  canonicalSocketPath = canonicalDefaultSocketPath(),
  observedLease?: DaemonWriterLeaseStatus,
  expectedOwner?: DaemonLeaseOwner,
): boolean {
  if (process.platform !== "win32") return false;
  if (observedLease) {
    if (observedLease.status === "absent") return false;
    if (observedLease.status === "unknown") {
      if (observedLease.reason !== "owner_missing" && observedLease.reason !== "owner_malformed") {
        return false;
      }
    } else {
      if (
        observedLease.capability.status === "proven_stale" ||
        (observedLease.capability.status === "capable" &&
          observedLease.capability.reason === "identity_match")
      ) {
        return false;
      }
      if (
        expectedOwner &&
        (observedLease.owner.pid !== expectedOwner.pid ||
          observedLease.owner.token !== expectedOwner.token)
      ) {
        return false;
      }
    }
  }
  const canonicalAnchor = writerLeaseAnchorPath(canonicalSocketPath);
  const anchor = writerLeaseAnchorPath(socketPath);
  if (relative(dirname(canonicalAnchor), dirname(anchor)) !== "") return false;
  const initialTag = windowsWriterTag(writerLeasePath(socketPath));
  if (!initialTag) return false;
  const pinned =
    expectedOwner ?? (observedLease?.status === "owned" ? observedLease.owner : initialTag);
  if (initialTag.pid !== pinned.pid || initialTag.token !== pinned.token) return false;
  return (
    withFreeExistingWindowsWriterLock(canonicalAnchor, () => {
      if (!hasUsableRootAuthorityBarrier(canonicalAnchor)) return false;
      const slotPath = writerLeasePath(socketPath);
      if (relative(canonicalAnchor, slotPath) === "") return false;
      if (observedLease && observedLease.path !== slotPath) return false;
      const tag = windowsWriterTag(slotPath);
      if (!tag || tag.pid !== pinned.pid || tag.token !== pinned.token) return false;
      const raw = inspectRawDaemonWriterLease(socketPath);
      if (raw.path !== slotPath) return false;
      if (!observedLease || observedLease.status === "unknown") {
        return (
          raw.status === "unknown" &&
          (raw.reason === "owner_missing" || raw.reason === "owner_malformed")
        );
      }
      return (
        raw.status === "owned" &&
        raw.owner.pid === tag.pid &&
        raw.owner.token === tag.token &&
        sameDaemonLeaseOwnerRecord(raw.owner, observedLease.owner)
      );
    }) === true
  );
}
