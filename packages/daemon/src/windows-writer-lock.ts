import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  DaemonLeaseOwner,
  DaemonWriterLease,
  DaemonWriterLeaseFilesystem,
} from "./writer-lease.js";

// Keep the handle even if a failed shutdown drops its grant while workers drain.
const held = new Set<DatabaseSync>();
const filename = "root-writer-lock.sqlite";

function checkFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) {
    throw new Error(`unsafe daemon lock file: ${path}`);
  }
  return true;
}

// A read-only probe never creates a root or a lock file. An exclusive owner
// prevents even the schema read. Neither a busy nor a broken lock is proof of exit.
export function windowsWriterMayBeActive(anchor: string): boolean {
  if (process.platform !== "win32") return false;
  const path = join(dirname(anchor), filename);
  try {
    if (!checkFile(path)) return false;
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const probe = new DatabaseSync(path, { readOnly: true });
    try {
      probe.exec("PRAGMA schema_version");
      return false;
    } finally {
      probe.close();
    }
  } catch {
    return true;
  }
}

/** A stable file in the daemon directory, outside every movable generation.
 * SQLite supplies the Windows byte-range locks. No pages, journal or WAL are
 * ever written. Closing the connection rolls back; a crash closes its handles. */
export class WindowsWriterLock {
  private readonly published = new Set<string>();
  private constructor(
    private readonly rootAnchor: string,
    private readonly db: DatabaseSync,
  ) {}

  static take(anchor: string, busy: () => Error): WindowsWriterLock | undefined {
    if (process.platform !== "win32") return undefined;
    const directory = dirname(anchor);
    const path = join(directory, filename);
    checkFile(path);
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const db = new DatabaseSync(path);
    try {
      // Even an empty exclusive transaction can otherwise create a disk journal.
      db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
      if (!checkFile(path)) throw new Error(`daemon lock disappeared: ${path}`);
      held.add(db);
      return new WindowsWriterLock(anchor, db);
    } catch (error) {
      db.close();
      if (((error as { errcode?: number }).errcode ?? 0) % 256 === 5) throw busy();
      throw error;
    }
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

  // Windows directory rename never replaces a directory. Publish a complete
  // generation in one step even to versions that know only mkdir + owner.json.
  publish(path: string, owner: DaemonLeaseOwner, fs: DaemonWriterLeaseFilesystem): void {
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

  // Only a generation published under this protocol may be recovered on the
  // strength of the OS lock alone. The name preserves the legacy tombstone key
  // even when the owner bytes are lost. It is NEVER used as a signal target.
  previous(path: string): DaemonLeaseOwner | undefined {
    const tag = windowsWriterTag(path);
    if (tag && this.published.has(tag.token)) throw new Error("duplicate daemon lease address");
    return tag ?? undefined;
  }
}

// undefined: no tag (legacy); null: ambiguous, never trust an owner for Stop.
export function windowsWriterTag(path: string): DaemonLeaseOwner | null | undefined {
  if (process.platform !== "win32") return;
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) return;
    const tags = readdirSync(path).filter((name) => name.startsWith("win32-lock-v1."));
    if (!tags.length) return;
    if (tags.length !== 1) return null;
    const name = tags[0]!;
    const match =
      /^win32-lock-v1\.([1-9]\d{0,9})\.([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(name);
    if (!match || !checkFile(join(path, name))) return null;
    return { pid: Number(match[1]), token: match[2]! };
  } catch {
    return null;
  }
}
