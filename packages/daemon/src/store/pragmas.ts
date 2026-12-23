import type { DatabaseSync } from "node:sqlite";

/**
 * Connection pragmas of the engine store (SYNTHESIS_R5 §2, topology A2).
 *
 * The log is emptied by the flusher, off the request thread, once it holds
 * `FLUSHER_CHECKPOINT_FRAMES` (about 16 MiB). The writer's own automatic
 * checkpoint is the backstop above it, for a flusher that is late or down:
 * 16000 pages, the 64 MiB `journal_size_limit` keeps. Both are thresholds, not
 * WAL size bounds: a pinned reader or a large transaction grows the WAL beyond
 * them until the reader releases (R5_AMENDMENTS A6).
 *
 * Main connection: WAL + NORMAL with `checkpoint_fullfsync=1`; plain
 * `fullfsync` stays off.
 * NORMAL skips the per-commit WAL sync, yet COMMIT on this thread is not
 * sync-free: a commit that restarts the WAL syncs its new header, and a commit
 * that reaches the threshold runs that checkpoint inside the same call, which
 * may complete a backfill and sync WAL -> DB -> reuse. Both use the checkpoint
 * sync class (F_FULLFSYNC on macOS); `EngineStore.facts().commit` times these
 * calls. The busy timeout is a fuse, not a design: hitting it is the
 * `busy_waits` fact.
 *
 * Flusher connection: never writes rows, never waits for a lock (PASSIVE
 * checkpoints are lock-free by contract), same checkpoint sync class.
 */
export interface PragmaSpec {
  readonly [name: string]: number | string;
}

export const MAIN_CONNECTION_PRAGMAS: PragmaSpec = Object.freeze({
  journal_mode: "wal",
  synchronous: 1,
  wal_autocheckpoint: 16_000,
  checkpoint_fullfsync: 1,
  fullfsync: 0,
  journal_size_limit: 67108864,
  busy_timeout: 5000,
  temp_store: 2,
  cache_size: -65536,
  page_size: 4096,
  auto_vacuum: 0,
});

/** Frames in the log at which the flusher checkpoints; below the writer's own trigger. */
export const FLUSHER_CHECKPOINT_FRAMES = 4_000;

export const FLUSHER_CONNECTION_PRAGMAS: PragmaSpec = Object.freeze({
  checkpoint_fullfsync: 1,
  fullfsync: 0,
  busy_timeout: 0,
});

/** Human spellings SQLite accepts on assignment for the symbolic pragmas. */
const ASSIGNMENT_VALUE: Record<string, Record<string, string>> = {
  journal_mode: { wal: "WAL" },
  synchronous: { "1": "NORMAL" },
  temp_store: { "2": "MEMORY" },
  auto_vacuum: { "0": "NONE" },
};

/** `PRAGMA busy_timeout` reads back under the column name `timeout`. */
const READBACK_COLUMN: Record<string, string> = { busy_timeout: "timeout" };

export class PragmaReadbackError extends Error {
  constructor(
    readonly pragma: string,
    readonly expected: number | string,
    readonly actual: unknown,
  ) {
    super(`PRAGMA ${pragma} read back ${JSON.stringify(actual)}, expected ${expected}`);
    this.name = "PragmaReadbackError";
  }
}

/** Apply every pragma, then prove each one by reading it back. */
export function applyPragmas(db: DatabaseSync, spec: PragmaSpec): Record<string, number | string> {
  for (const [name, value] of Object.entries(spec)) {
    const spelled = ASSIGNMENT_VALUE[name]?.[String(value)] ?? String(value);
    db.exec(`PRAGMA ${name}=${spelled}`);
  }
  return readPragmas(db, spec);
}

/** Read the named pragmas back and compare against the spec. */
export function readPragmas(db: DatabaseSync, spec: PragmaSpec): Record<string, number | string> {
  const observed: Record<string, number | string> = {};
  for (const [name, expected] of Object.entries(spec)) {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    const column = READBACK_COLUMN[name] ?? name;
    const actual = row?.[column];
    const normalized =
      typeof actual === "string"
        ? actual.toLowerCase()
        : typeof actual === "bigint"
          ? Number(actual)
          : actual;
    if (normalized !== expected) throw new PragmaReadbackError(name, expected, actual);
    observed[name] = normalized as number | string;
  }
  return observed;
}
