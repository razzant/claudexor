import { lstatSync, readdirSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  hasUsableRootAuthorityBarrier,
  isUsableRootAuthorityRecord,
  readRootAuthority,
} from "./root-authority-reader.js";
import { isWindowsPipePath } from "./token.js";
import type {
  DaemonLeaseOwner,
  DaemonWriterLease,
  DaemonWriterLeaseFilesystem,
} from "./writer-lease.js";

// Keep the handle even if a failed shutdown drops its grant while workers drain.
const held = new Set<DatabaseSync>();
const filename = "root-writer-lock.sqlite";
const ACQUIRE_BUSY_TIMEOUT_MS = 200;

function isSqliteBusyError(error: unknown): boolean {
  return ((error as { errcode?: number })?.errcode ?? 0) % 256 === 5;
}

function validPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function statLockFile(path: string): BigIntStats | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1n || stat.size !== 0n) {
    throw new Error(`unsafe daemon lock file: ${path}`);
  }
  return stat;
}

function checkLockDirectory(directory: string): boolean {
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`unsafe daemon lock directory: ${directory}`);
  }
  return true;
}

function checkTagFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return !!stat && !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1 && stat.size === 0;
}

function probeWindowsWriterLock(anchor: string): "inactive" | "free" | "held" | "uncertain" {
  if (process.platform !== "win32") return "inactive";
  const directory = dirname(anchor);
  const path = join(directory, filename);
  try {
    if (!checkLockDirectory(directory) || !statLockFile(path)) return "inactive";
  } catch {
    return "uncertain";
  }
  let probe: DatabaseSync | undefined;
  try {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    probe = new DatabaseSync(path, { readOnly: true });
    probe.exec("PRAGMA schema_version");
    return "free";
  } catch (error) {
    return isSqliteBusyError(error) ? "held" : "uncertain";
  } finally {
    try {
      probe?.close();
    } catch {
      /* read-only lock probe */
    }
  }
}

// A read-only probe never creates a root or a lock file. An exclusive owner
// prevents even the schema read. Neither a busy nor a broken lock is proof of exit.
export function windowsWriterMayBeActive(anchor: string): boolean {
  const state = probeWindowsWriterLock(anchor);
  return state === "held" || state === "uncertain";
}

/** Affirmative proof that a valid Windows root writer lock is currently held exclusively. */
export function windowsWriterLockHeld(anchor: string): boolean {
  return probeWindowsWriterLock(anchor) === "held";
}

/** Run `fn` only while holding an EXCLUSIVE lock on an ALREADY EXISTING, safe
 * 0-byte `root-writer-lock.sqlite`, rolling back and closing immediately after. */
export function withFreeExistingWindowsWriterLock<T>(anchor: string, fn: () => T): T | undefined {
  if (process.platform !== "win32") return undefined;
  const directory = dirname(anchor);
  const path = join(directory, filename);
  let probe: DatabaseSync | undefined;
  try {
    if (!checkLockDirectory(directory)) return undefined;
    const before = statLockFile(path);
    if (!before) return undefined;
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    probe = new DatabaseSync(path);
    probe.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    const after = statLockFile(path);
    if (!after || after.dev !== before.dev || after.ino !== before.ino) return undefined;
    return fn();
  } catch {
    return undefined;
  } finally {
    try {
      probe?.close();
    } catch {
      /* read-only exclusive probe rollback */
    }
  }
}

// When the lock file is missing, never create one over an existing tagged slot
// (canonical, custom, or direct): leaving a fresh lock behind would let a retry
// treat it as pre-existing. Untagged 6.x layouts have no tags and upgrade normally.
function hasTaggedSlot(directory: string): boolean {
  for (const name of readdirSync(directory)) {
    if (!name.toLowerCase().endsWith(".writer")) continue;
    const entry = join(directory, name);
    const entryStat = lstatSync(entry, { throwIfNoEntry: false });
    if (!entryStat || entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
    if (windowsWriterTag(entry) !== undefined) return true;
    if (windowsWriterTag(join(entry, "active.writer")) !== undefined) return true;
  }
  return false;
}

/** A stable file in the daemon directory, outside every movable generation.
 * SQLite supplies the Windows byte-range locks. No pages, journal or WAL are
 * ever written. Closing the connection rolls back; a crash closes its handles. */
export class WindowsWriterLock {
  private readonly published = new Set<string>();
  private constructor(
    private readonly rootAnchor: string,
    private readonly db: DatabaseSync,
    private readonly preexisting: boolean,
  ) {}

  static take(anchor: string, busy: () => Error): WindowsWriterLock | undefined {
    if (process.platform !== "win32") return undefined;
    const directory = dirname(anchor);
    const exists = checkLockDirectory(directory);
    const path = join(directory, filename);
    const before = exists ? statLockFile(path) : undefined;
    if (exists && !before && hasTaggedSlot(directory)) throw busy();
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path);
      // Even an empty exclusive transaction can otherwise create a disk journal.
      // A short busy_timeout rides out brief passive probes without retrying OS errors.
      db.exec(
        `PRAGMA busy_timeout=${ACQUIRE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE`,
      );
      const after = statLockFile(path);
      if (!after) throw new Error(`daemon lock disappeared: ${path}`);
      if (before && (after.dev !== before.dev || after.ino !== before.ino)) {
        throw new Error(`daemon lock replaced during acquisition: ${path}`);
      }
      held.add(db);
      return new WindowsWriterLock(anchor, db, before !== undefined);
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* preserve the original lock failure */
      }
      if (isSqliteBusyError(error)) throw busy();
      throw error;
    }
  }

  static acquireDirect(
    socketPath: string,
    anchor: string,
    canonicalAnchor: string,
    resolvePath: (socketPath: string) => string,
    busy: (path: string) => Error,
    claim: (
      path: string,
      guard: WindowsWriterLock | undefined,
      allowTagRecovery: boolean,
    ) => DaemonWriterLease,
  ): DaemonWriterLease {
    const initialPath = resolvePath(socketPath);
    const pipe = isWindowsPipePath(socketPath);
    if (!pipe && initialPath === anchor) {
      if (
        process.platform === "win32" &&
        lstatSync(join(anchor, "active.writer"), { throwIfNoEntry: false }) &&
        !hasUsableRootAuthorityBarrier(anchor)
      ) {
        throw busy(initialPath);
      }
      if (windowsWriterMayBeActive(anchor)) throw busy(initialPath);
      return claim(initialPath, undefined, false);
    }
    const own = WindowsWriterLock.take(canonicalAnchor, () => busy(initialPath));
    if (!own) return claim(initialPath, undefined, false);
    return own.bind(() => {
      const path = resolvePath(socketPath);
      if (path !== anchor && !hasUsableRootAuthorityBarrier(anchor)) throw busy(path);
      const barrier = readRootAuthority(canonicalAnchor);
      if (
        barrier.status === "invalid" ||
        (barrier.status === "valid" && !isUsableRootAuthorityRecord(barrier.record)) ||
        (barrier.status === "absent" &&
          Boolean(lstatSync(join(canonicalAnchor, "active.writer"), { throwIfNoEntry: false })))
      ) {
        throw busy(path);
      }
      return claim(path, own, barrier.status === "valid");
    });
  }

  release(): void {
    if (!held.has(this.db)) return;
    this.db.close();
    held.delete(this.db);
  }

  // Only for standalone callers. A RootAuthorityGrant owns the lock itself
  // across all of its claims, including migration and secondary endpoints.
  bind(claim: () => DaemonWriterLease): DaemonWriterLease {
    try {
      const lease = claim();
      return {
        ...lease,
        release: () => {
          try {
            lease.release();
          } finally {
            this.release();
          }
        },
      };
    } catch (error) {
      this.release();
      throw error;
    }
  }

  covers(anchor: string): boolean {
    return held.has(this.db) && relative(dirname(this.rootAnchor), dirname(anchor)) === "";
  }

  // The permanent barrier itself is not a disposable generation. Never
  // tag or quarantine it, including during a flat-to-nested migration.
  coversSlot(anchor: string, path: string): boolean {
    return this.covers(anchor) && relative(this.rootAnchor, path) !== "";
  }

  // Windows directory rename never replaces a directory. Refuse any occupied
  // path (including a junction or file) up front, then publish a complete
  // generation in one step even to versions that know only mkdir + owner.json.
  publish(path: string, owner: DaemonLeaseOwner, fs: DaemonWriterLeaseFilesystem): void {
    try {
      fs.lstat(path);
      throw Object.assign(new Error("occupied lease"), { code: "EEXIST" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    const temp = join(dirname(path), `.publishing-${owner.token}`);
    fs.createLeaseDirectory(temp);
    try {
      fs.writeOwner(join(temp, "owner.json"), `${JSON.stringify(owner)}\n`);
      writeFileSync(join(temp, `win32-lock-v1.${owner.pid}.${owner.token}`), "", { flag: "wx" });
      try {
        fs.rename(temp, path);
        this.published.add(owner.token);
      } catch (error) {
        if (lstatSync(path, { throwIfNoEntry: false })) {
          throw Object.assign(new Error("occupied lease", { cause: error }), { code: "EEXIST" });
        }
        throw error;
      }
    } catch (error) {
      fs.remove(temp);
      throw error;
    }
  }

  // Only a generation published under an ALREADY EXISTING lock file may be
  // recovered on the strength of the OS lock alone. The tag preserves the
  // legacy tombstone key when owner bytes are lost and is NEVER a signal target.
  previous(path: string): DaemonLeaseOwner | undefined {
    const tag = windowsWriterTag(path);
    if (tag && this.published.has(tag.token)) throw new Error("duplicate daemon lease address");
    if (!this.preexisting) return undefined;
    return tag ?? undefined;
  }

  // Never strand a partially deleted claim at the live address.
  retire(path: string, token: string, fs: DaemonWriterLeaseFilesystem): void {
    const retired = join(dirname(path), `.released-${token}`);
    fs.rename(path, retired);
    fs.remove(retired);
  }
}

// undefined: missing path or no tag (legacy); null: invalid path or ambiguous tag.
export function windowsWriterTag(path: string): DaemonLeaseOwner | null | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    const tags = readdirSync(path).filter((name) => /^win32-lock-/i.test(name));
    if (!tags.length) return undefined;
    if (tags.length !== 1) return null;
    const name = tags[0]!;
    const match =
      /^win32-lock-v1\.([1-9]\d{0,9})\.([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(name);
    if (!match || !checkTagFile(join(path, name))) return null;
    return { pid: Number(match[1]), token: match[2]! };
  } catch {
    return null;
  }
}

/** Disagreement of even one surviving readable key vetoes lock-only recovery
 * and disproves the record as a Stop target. */
export function hasConflictingWindowsTagKey(
  record: Record<string, unknown>,
  tag: DaemonLeaseOwner,
): boolean {
  if (Object.hasOwn(record, "rootAuthority")) return true;
  if (validPositiveInteger(record.pid) && record.pid !== tag.pid) return true;
  if (typeof record.token === "string" && record.token.length > 0 && record.token !== tag.token) {
    return true;
  }
  const identity = record.identity;
  if (identity && typeof identity === "object" && !Array.isArray(identity)) {
    const identityPid = (identity as Record<string, unknown>).pid;
    if (validPositiveInteger(identityPid) && identityPid !== tag.pid) return true;
  }
  return false;
}

export function isMatchingDamagedWindowsTombstone(
  tombstonePath: string,
  owner: DaemonLeaseOwner,
  reason: string,
): boolean {
  if (reason !== "owner_missing" && reason !== "owner_malformed") return false;
  const tag = windowsWriterTag(tombstonePath);
  return !!tag && tag.pid === owner.pid && tag.token === owner.token;
}
