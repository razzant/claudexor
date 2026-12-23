/**
 * What automatic retention reads of the runs it keeps: facts of the files of one
 * run, never a verdict and never a write, with every handle closed before the row
 * returns. The daemon reads them in pages on its maintenance worker, so a pass over
 * all kept runs holds no request; a caller without that worker reads the same rows
 * inline. Whether a run goes is decided by the caller from its live records, and
 * again from a fresh row in the turn of the deletion.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse as yamlParse } from "yaml";
import { RunResumable, SessionCapsule } from "@claudexor/schema";
import { readContinuationSources } from "./continuation-sources.js";
import { holdsRetainedSources } from "./retained-envelopes.js";
import { runFilesExpired } from "./run-expiry.js";

export interface RunFilesTarget {
  dir: string;
  /** `keep` only: read the run's evidence too. Its records already keep the other runs. */
  evidence?: boolean;
}

export interface RunKeepFacts {
  dev: number;
  ino: number;
  mtimeMs: number;
  evidence?: {
    /** A typed terminal artifact exists. */
    terminal: boolean;
    /** The tree is still the operator's to act on, or its evidence is unreadable. */
    actionable: boolean;
    unreadable: string[];
  };
}

export interface RunNativeSessions {
  sessions: Array<[harness: string, nativeSessionId: string]>;
  /** The runs this one continued from: each names sessions of its own. */
  sources: string[];
}

/** One row per run. Null: no such directory, or its files already expired. */
export interface RunFileRows {
  keep: RunKeepFacts | null;
  /** The ids of the anchor objects the run names. Unreadable evidence throws. */
  anchors: string[];
  /** The vendor sessions the run can continue. Unreadable evidence throws. */
  native: RunNativeSessions | null;
}
export type RunFilesRead = keyof RunFileRows;

/** Rows of the first runs of `runs`, at least one: the caller sends the rest again. */
export type RunFilesReader = <K extends RunFilesRead>(
  read: K,
  runs: readonly RunFilesTarget[],
  signal?: AbortSignal,
) => Promise<Array<RunFileRows[K]>>;

const READERS: { [K in RunFilesRead]: (run: RunFilesTarget) => RunFileRows[K] } = {
  keep: keepFacts,
  anchors: ({ dir }) => anchorIds(dir),
  native: ({ dir }) => nativeSessions(dir),
};

export function readRunFiles<K extends RunFilesRead>(read: K, run: RunFilesTarget): RunFileRows[K] {
  return READERS[read](run);
}

export function readRunFilesPage<K extends RunFilesRead>(
  read: K,
  runs: readonly RunFilesTarget[],
  budgetMs: number,
): Array<RunFileRows[K]> {
  const deadline = performance.now() + budgetMs;
  const rows: Array<RunFileRows[K]> = [];
  for (const run of runs) {
    rows.push(readRunFiles(read, run));
    if (performance.now() >= deadline) break;
  }
  return rows;
}

function keepFacts({ dir, evidence }: RunFilesTarget): RunKeepFacts | null {
  // Already reclaimed: most entries of an old namespace.
  if (existsSync(join(dir, "tombstone.yaml"))) return null;
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return null;
  const facts = { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs };
  if (!evidence) return facts;
  const unreadable: string[] = [];
  const report = (error: unknown) => void unreadable.push(String(error));
  let actionable = true;
  try {
    actionable = hasActionableWorkProduct(dir) || holdsRetainedSources(dir, basename(dir), report);
  } catch (error) {
    report(error);
  }
  return { ...facts, evidence: { terminal: hasTerminalEvidence(dir), actionable, unreadable } };
}

function hasTerminalEvidence(runRoot: string): boolean {
  // Terminality is proven by TYPED terminal artifacts (D8/V8): the arbitration
  // decision (carries facts), the typed failure record, or the work product —
  // never the diagnostic summary.md (its authority role was retired).
  return (
    existsSync(join(runRoot, "arbitration", "decision.yaml")) ||
    existsSync(join(runRoot, "final", "failure.yaml")) ||
    existsSync(join(runRoot, "final", "work_product.yaml"))
  );
}

function evidenceDocument(path: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`retention evidence ${path}: ${String(error)}`, { cause: error });
  }
  try {
    return (yamlParse(text) ?? {}) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`retention evidence ${path}: ${String(error)}`, { cause: error });
  }
}

/** True when the run's tree is still the operator's to act on (D8): an
 * undelivered/applyable patch, OR a needs-decision terminal (decision.facts
 * review blocked / checks failed) with a work product present. */
function hasActionableWorkProduct(runRoot: string): boolean {
  const delivery = evidenceDocument(join(runRoot, "final", "delivery_state.yaml"));
  if (delivery?.applyState === "discarded") return false;
  const decision = evidenceDocument(join(runRoot, "arbitration", "decision.yaml"));
  const facts = decision?.facts as Record<string, unknown> | undefined;
  if (facts?.lifecycle === "succeeded" && (facts.review === "blocked" || facts.checks === "failed"))
    return true;
  const doc = evidenceDocument(join(runRoot, "final", "work_product.yaml"));
  if (doc === null) return false;
  const meta = (doc.meta ?? {}) as Record<string, unknown>;
  if (
    doc.kind !== "patch" &&
    doc.kind !== "files" &&
    doc.kind !== "new_repo" &&
    meta.result_kind !== "patch"
  )
    return false;
  // Non-success Git drafts cannot be applied; ordinary age/reference guards remain.
  if (
    doc.kind !== "files" &&
    ["cancelled", "failed", "interrupted"].includes(String(meta.lifecycle))
  )
    return false;
  // A caller that has captured a terminal patch result has taken ownership of
  // the actionable copy; failed-check and blocked-review holds above still win.
  if (doc.kind === "patch" && typeof delivery?.takenAt === "string") return false;
  // A producer-declared complete Git capture whose trees agree has no
  // actionable result. The fact is deliberately exact: legacy rows without
  // it, refused/missing captures, and directory results remain held.
  if (doc.kind === "patch" && meta.capturedNoGitChange === true) return false;
  const applyState = delivery?.applyState ?? meta.apply_state;
  return applyState !== "applied" && applyState !== "reverted" && applyState !== "discarded";
}

function kindOf(path: string): "missing" | "directory" | "file" | "other" {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  return stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
}
/** Absent is ordinary; anything but a plain directory at the name is not. */
function plainDirectory(path: string): boolean {
  const kind = kindOf(path);
  if (kind !== "missing" && kind !== "directory")
    throw new Error(`${path} is not a plain directory`);
  return kind === "directory";
}
function plainFileText(path: string): string | null {
  const kind = kindOf(path);
  if (kind === "missing") return null;
  if (kind !== "file") throw new Error(`${path} is not a plain file`);
  return readFileSync(path, "utf8");
}

const ANCHOR_ID = /^sha256:[0-9a-f]{64}$/;

/** Absence is ordinary for answer-only/unfinished runs; unreadable evidence is not. */
function anchorIds(root: string): string[] {
  const mapping = (path: string): Record<string, unknown> | null => {
    const text = plainFileText(path);
    if (text === null) return null;
    const doc: unknown = yamlParse(text);
    if (!doc || typeof doc !== "object" || Array.isArray(doc))
      throw new Error(`${path} is not a mapping`);
    return doc as Record<string, unknown>;
  };
  if (!plainDirectory(root) || mapping(join(root, "tombstone.yaml"))) return [];
  const final = join(root, "final");
  if (!plainDirectory(final)) return [];
  const meta = mapping(join(final, "work_product.yaml"))?.meta;
  if (meta !== undefined && (meta === null || typeof meta !== "object" || Array.isArray(meta)))
    throw new Error(`unreadable work-product meta in ${root}`);
  const fields = meta as Record<string, unknown> | undefined;
  const named = [
    fields?.revert_anchor_id,
    fields?.exact_patch_object,
    mapping(join(final, "delivery_state.yaml"))?.revertAnchorId,
  ].filter((id) => id !== undefined && id !== null);
  for (const id of named)
    if (typeof id !== "string" || !ANCHOR_ID.test(id))
      throw new Error(`invalid anchor id in ${root}`);
  return named as string[];
}

function nativeSessions(run: string): RunNativeSessions | null {
  if (!plainDirectory(run) || runFilesExpired(run)) return null;
  const typedFile = <T>(path: string, parse: (text: string) => T): T | null => {
    try {
      const text = plainFileText(path);
      return text === null ? null : parse(text);
    } catch (error) {
      throw new Error(`native references ${path}: ${String(error)}`, { cause: error });
    }
  };
  const sessions: RunNativeSessions["sessions"] = [];
  const final = join(run, "final");
  if (plainDirectory(final)) {
    const resumable = typedFile(join(final, "resumable.yaml"), (text) =>
      RunResumable.parse(yamlParse(text)),
    );
    if (resumable?.session)
      sessions.push([resumable.session.harness, resumable.session.nativeSessionId]);
  }
  const attempts = join(run, "attempts");
  if (plainDirectory(attempts))
    for (const entry of readdirSync(attempts, { withFileTypes: true })) {
      const attempt = join(attempts, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`native references cannot follow ${attempt}`);
      if (!entry.isDirectory()) continue;
      const capsule = typedFile(join(attempt, "session-capsule.json"), (text) =>
        SessionCapsule.parse(JSON.parse(text)),
      );
      if (capsule) sessions.push([capsule.harness, capsule.nativeSessionId]);
    }
  let sources: string[] = [];
  if (plainDirectory(join(run, "context"))) {
    // Validate the path kind before the canonical strict continuation read.
    const sourceFile = join(run, "context", "continuation.json");
    if (kindOf(sourceFile) === "other" || kindOf(sourceFile) === "directory")
      throw new Error(`native reference is not a plain file: ${sourceFile}`);
    sources = readContinuationSources(run, { strict: true }).map((source) => source.runDir);
  }
  return { sessions, sources };
}
