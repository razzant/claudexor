/** Claude's transcript is the resumable name; sidecars are never a second holder. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  isRunScopeMarkerName,
  SCOPE_MARKER_VALUE,
  type ContinuityMoveResult,
  type EnvMap,
} from "@claudexor/core";
import {
  openMove,
  closeMove,
  updateMove,
  parkMove,
  recoverMove,
  type MoveRecord,
  type FileProof,
} from "./session-move-record.js";

function entry(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

function sameFile(a: Stats, b: Stats | null): boolean {
  return b?.isFile() === true && a.dev === b.dev && a.ino === b.ino;
}

/** Bounded memory even when a conversation has a large transcript or result file. */
function fingerprint(path: string, length?: number) {
  const file = entry(path);
  if (!file?.isFile() || (length !== undefined && file.size < length)) {
    throw new Error(`No readable file of the expected size at ${path}`);
  }
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, length ?? file.size));
    let remaining = length ?? file.size;
    while (remaining > 0) {
      const count = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (!count) throw new Error(`File changed while reading ${path}`);
      hash.update(buffer.subarray(0, count));
      remaining -= count;
    }
    const after = fstatSync(fd);
    if (
      !sameFile(file, after) ||
      !sameFile(file, entry(path)) ||
      after.size !== file.size ||
      after.ctimeMs !== file.ctimeMs ||
      after.mtimeMs !== file.mtimeMs
    )
      throw new Error(`File changed while reading ${path}`);
    return { file, hash: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

type Fingerprint = ReturnType<typeof fingerprint>;
function sameBytes(a: Fingerprint, b: Fingerprint): boolean {
  return a.file.size === b.file.size && a.hash === b.hash;
}

function copyVerified(source: string, target: string): Fingerprint {
  const original = fingerprint(source);
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  const staged = fingerprint(target);
  if (!sameBytes(original, staged)) throw new Error(`Copy verification failed for ${target}`);
  return staged;
}

/** Relative names, physical identities and bytes of only the files we staged.
 * Identical content alone cannot distinguish a new B file from our original. */
function sidecarProof(target: string, source?: string): string {
  const hash = createHash("sha256");
  const visit = (rel: string) => {
    const to = join(target, rel);
    const from = source ? join(source, rel) : to;
    if (source) mkdirSync(to, { mode: 0o700 });
    const dir = entry(to);
    if (!dir?.isDirectory()) throw new Error(`Not a real sidecar directory: ${to}`);
    hash.update(JSON.stringify(["dir", rel, dir.dev, dir.ino, dir.birthtimeMs]));
    const entries = readdirSync(from, { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const child = join(rel, e.name);
      if (e.isDirectory()) visit(child);
      else if (e.isFile()) {
        const file = source
          ? copyVerified(join(source, child), join(target, child))
          : fingerprint(join(target, child));
        hash.update(JSON.stringify(["file", child, proof(file), file.file.birthtimeMs]));
      } else throw new Error(`Unsupported session sidecar entry: ${join(from, e.name)}`);
    }
  };
  visit("");
  return hash.digest("hex");
}

function retireSidecars(backup: string, target: string, kept: string[]): void {
  for (const e of readdirSync(backup, { withFileTypes: true })) {
    const from = join(backup, e.name);
    const to = join(target, e.name);
    try {
      if (e.isDirectory() && entry(to)?.isDirectory()) retireSidecars(from, to, kept);
      else if (e.isFile() && sameBytes(fingerprint(from), fingerprint(to))) unlinkSync(from);
      else kept.push(`kept source sidecar ${from}`);
    } catch (e) {
      kept.push(`kept source sidecar ${from}: ${detail(e)}`);
    }
  }
  if (readdirSync(backup).length === 0) rmdirSync(backup);
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const proof = (f: Fingerprint): FileProof => ({
  dev: f.file.dev,
  ino: f.file.ino,
  size: f.file.size,
  hash: f.hash,
});
const isOurFile = (file: Stats | null, expected?: FileProof): boolean =>
  !!expected && file?.isFile() === true && file.dev === expected.dev && file.ino === expected.ino;
const identical = (expected: FileProof, f: Fingerprint) =>
  expected.size === f.file.size && expected.hash === f.hash;

function paths(record: MoveRecord) {
  const suffix = `.claudexor-moved-${record.nonce}`;
  const sourceSidecar = join(dirname(record.source), record.sid);
  const targetSidecar = join(dirname(record.target), record.sid);
  return {
    backup: record.source + suffix,
    stage: record.target + suffix + ".stage",
    quarantine: record.target + suffix + ".unaccepted",
    sourceSidecar,
    targetSidecar,
    backupSidecar: sourceSidecar + suffix,
    stageSidecar: targetSidecar + suffix + ".stage",
    quarantineSidecar: targetSidecar + suffix + ".unaccepted",
  };
}

function targetContinued(record: MoveRecord): boolean {
  try {
    if (!record.staged) return false;
    const current = fingerprint(record.target, record.staged.size);
    return (
      isOurFile(current.file, record.staged) &&
      current.file.size > record.staged.size &&
      current.hash === record.staged.hash
    );
  } catch {
    return false;
  }
}

function moveAside(from: string, to: string): void {
  if (entry(to)) throw new Error(`Move destination is occupied: ${to}`);
  renameSync(from, to);
}

/** Restoration is restartable: A's own inode at the original name proves it
 * was restored. B's changed bytes and all unexpected sidecars are quarantined. */
function reverse(record: MoveRecord): string | null {
  const p = paths(record);
  const notes: string[] = [];
  const source = entry(record.source);
  const sharedName = record.source === record.target;
  const backed = isOurFile(entry(p.backup), record.original);
  if (
    source &&
    !isOurFile(source, record.original) &&
    !(sharedName && backed && isOurFile(source, record.staged))
  )
    throw new Error(`Source name is occupied: ${record.source}`);
  if (!backed && !isOurFile(source, record.original))
    throw new Error(`Source backup cannot be verified: ${p.backup}`);
  const target = entry(record.target);
  if (
    target &&
    !(sharedName && isOurFile(target, record.original)) &&
    !isOurFile(target, record.staged)
  )
    throw new Error(`Target is occupied by another file: ${record.target}`);
  // Park the sidecars before unlinking the owned transcript: on restart its
  // presence can still prove who opened that B name, even when A had no sidecars.
  if (
    (isOurFile(target, record.staged) || entry(p.backupSidecar)) &&
    entry(p.targetSidecar) &&
    !(sharedName && isOurFile(source, record.original))
  ) {
    moveAside(p.targetSidecar, p.quarantineSidecar);
  }
  if (target && isOurFile(target, record.staged)) {
    let unchanged = false;
    try {
      unchanged = !!record.staged && identical(record.staged, fingerprint(record.target));
    } catch {
      /* unreadable B is kept, not discarded */
    }
    const alreadyParked = entry(p.quarantine);
    if (!alreadyParked) linkSync(record.target, p.quarantine);
    else if (!isOurFile(alreadyParked, record.staged))
      throw new Error(`Occupied quarantine: ${p.quarantine}`);
    unlinkSync(record.target);
    if (unchanged) unlinkSync(p.quarantine);
    else notes.push(`Quarantined target transcript ${p.quarantine}`);
  }
  if (entry(p.backupSidecar)) moveAside(p.backupSidecar, p.sourceSidecar);
  if (entry(p.quarantineSidecar)) {
    const retained: string[] = [];
    try {
      if (record.stagedSidecars && sidecarProof(p.quarantineSidecar) === record.stagedSidecars)
        retireSidecars(p.quarantineSidecar, p.sourceSidecar, retained);
      else retained.push("B sidecar identity or content changed");
    } catch (e) {
      retained.push(detail(e));
    }
    if (retained.length)
      notes.push(`Quarantined target sidecars ${p.quarantineSidecar}: ${retained.join("; ")}`);
  }
  if (backed) {
    if (!entry(record.source)) linkSync(p.backup, record.source);
    if (!isOurFile(entry(record.source), record.original))
      throw new Error(`Could not verify restored ${record.source}`);
    unlinkSync(p.backup);
  }
  if (!sharedName && entry(record.target))
    throw new Error(`Target is still resumable: ${record.target}`);
  if (isOurFile(entry(p.stage), record.staged)) unlinkSync(p.stage);
  else if (entry(p.stage)) notes.push(`Unverified stage retained at ${p.stage}`);
  if (entry(p.stageSidecar)) notes.push(`Private sidecar stage retained at ${p.stageSidecar}`);
  updateMove(record, { state: "reverted" });
  closeMove(record);
  return notes.join("; ") || null;
}

function retire(record: MoveRecord): string | null {
  const p = paths(record);
  if (!targetContinued(record)) throw new Error(`Cannot re-verify target prefix: ${record.target}`);
  const kept: string[] = [];
  if (entry(p.backup)) {
    try {
      const current = fingerprint(p.backup);
      if (
        record.staged &&
        isOurFile(current.file, record.original) &&
        identical(record.staged, current)
      )
        unlinkSync(p.backup);
      else kept.push(`Source transcript changed; kept ${p.backup}`);
    } catch (e) {
      kept.push(`Could not retire ${p.backup}: ${detail(e)}`);
    }
  }
  if (entry(p.backupSidecar)) {
    try {
      retireSidecars(p.backupSidecar, p.targetSidecar, kept);
    } catch (e) {
      kept.push(`Could not retire ${p.backupSidecar}: ${detail(e)}`);
    }
  }
  closeMove(record);
  return kept.join("; ") || null;
}

export const reconcileClaudeMove = (
  sid: string,
  census?: import("@claudexor/core").ScopeCensusReader | null,
) =>
  recoverMove(
    sid,
    (record) => {
      // An accepted turn whose thread transaction is not known remains retained:
      // the next packet can continue, but cannot impersonate that publication.
      if (record.state === "accepted")
        return `Accepted Claude move awaiting thread publication; kept ${paths(record).backup} and ${record.target}`;
      return record.state === "published" ? retire(record) : reverse(record);
    },
    census,
  );

/** Copy privately, set A aside, then install B exclusively. Same-store
 * subscription slots use the same sequence: only one resumable path exists. */
export function moveClaudeSession(
  source: string,
  sid: string,
  targetDir: string,
  runId?: string,
): ContinuityMoveResult {
  const target = join(targetDir, `${sid}.jsonl`);
  const sharedName = source === target;
  const sourceSidecar = join(dirname(source), sid);
  const targetSidecar = join(targetDir, sid);
  let record: MoveRecord | undefined;
  try {
    if (!sharedName && (entry(target) || entry(targetSidecar)))
      return {
        ok: false,
        reason: `Destination already contains ${target} or ${targetSidecar}; left unchanged`,
      };
    const original = proof(fingerprint(source));
    record = openMove({ sid, runId: runId ?? null, marker: null, source, target, original });
    const p = paths(record);
    const sidecar = entry(sourceSidecar);
    if (sidecar && !sidecar.isDirectory())
      throw new Error(`Not a real sidecar directory: ${sourceSidecar}`);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const staged = copyVerified(source, p.stage);
    if (!identical(original, staged)) throw new Error(`Source changed before move: ${source}`);
    updateMove(record, { staged: proof(staged) });
    if (sidecar)
      updateMove(record, { stagedSidecars: sidecarProof(p.stageSidecar, sourceSidecar) });
    const current = fingerprint(source);
    if (!isOurFile(current.file, original) || !identical(original, current))
      throw new Error(`Source changed before move: ${source}`);
    moveAside(source, p.backup);
    if (sidecar) {
      moveAside(sourceSidecar, p.backupSidecar);
      moveAside(p.stageSidecar, targetSidecar);
    }
    linkSync(p.stage, target); // never overwrite last-moment destination writes
    unlinkSync(p.stage);
    const held = record;
    return {
      ok: true,
      resumeRef: { nativeSessionId: sid },
      custody: {
        target: {
          found: true,
          file: target,
          mtimeMs: staged.file.mtimeMs,
          sidecars: sidecar ? [targetSidecar] : [],
        },
        recoveryPaths: { sourceBackup: p.backup, target },
        beforeLaunch(env: EnvMap) {
          const marker =
            Object.keys(env).find(
              (k) => isRunScopeMarkerName(k) && env[k] === SCOPE_MARKER_VALUE,
            ) ?? null;
          updateMove(held, { marker, state: "launched" });
        },
        targetContinued: () => targetContinued(held),
        accepted: () => updateMove(held, { state: "accepted" }),
        retain: () => parkMove(held),
        retire() {
          updateMove(held, { state: "published" });
          return retire(held);
        },
        reverse() {
          try {
            const note = reverse(held);
            return {
              restored: true,
              targetUsable: false,
              cleanTarget: note === null,
              note: note ?? "",
            };
          } catch (e) {
            parkMove(held);
            return {
              restored: false,
              targetUsable: false,
              note: `Reversal I/O failed; kept ${p.backup} and ${target}: ${detail(e)}`,
            };
          }
        },
      },
    };
  } catch (error) {
    if (!record) return { ok: false, reason: detail(error) };
    try {
      return { ok: false, reason: [detail(error), reverse(record)].filter(Boolean).join("; ") };
    } catch (reversal) {
      parkMove(record);
      return {
        ok: false,
        reason: `${detail(error)}; kept ${paths(record).backup} and ${target}: ${detail(reversal)}`,
      };
    }
  }
}
