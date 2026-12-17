/** Claude's transcript is the resumable name; sidecars are never a second holder. */
import { linkSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isRunScopeMarkerName,
  SCOPE_MARKER_VALUE,
  type ContinuityMoveResult,
  type EnvMap,
  type MovedThreadHandover,
  type SettledSessionMove,
} from "@claudexor/core";
import { SessionCapsule } from "@claudexor/schema";
import {
  openMove,
  readMove,
  settleMoveRecord,
  updateMove,
  parkMove,
  recoverMove,
  moveWriterGone,
  recordReversalIntent,
  verifyMoveStores,
  type MoveRecord,
  type FileProof,
} from "./session-move-record.js";
import { claudexorOwnedRoot } from "@claudexor/util";
import {
  sameStore,
  sessionEntry as entry,
  sessionPathInStore,
  storeIdentity,
} from "./session-store-path.js";
import {
  sameFile,
  fingerprint,
  copyVerified,
  sidecarProof,
  retireSidecars,
  detail,
  proof,
  identical,
  verifiedOwnedFile,
  ownsPath,
  type Fingerprint,
} from "./session-move-file.js";

const SHARED_RETURN = "Shared store: holder returned; bytes not independently verified.";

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
    verifyMoveStores(record);
    const current = fingerprint(record.target, record.staged.size);
    return current.file.size > record.staged.size && current.hash === record.staged.hash;
  } catch {
    return false;
  }
}

/** Bind the full accepted bytes, not just the staged prefix. Both reads must
 * describe the same file version even if Claude is still writing. */
function verifiedTarget(record: MoveRecord): FileProof {
  const staged = record.staged;
  if (!staged?.size) throw new Error(`Missing staged prefix for ${record.target}`);
  verifyMoveStores(record);
  const prefix = record.acceptedPrefix ?? staged;
  const head = fingerprint(record.target, prefix.size);
  const full = fingerprint(record.target);
  if (
    head.hash !== prefix.hash ||
    full.file.size <= staged.size ||
    !sameFile(head.file, full.file) ||
    head.file.size !== full.file.size ||
    head.file.ctimeMs !== full.file.ctimeMs ||
    head.file.mtimeMs !== full.file.mtimeMs
  )
    throw new Error(`Cannot re-verify accepted history at ${record.target}`);
  return proof(full);
}

function moveAside(from: string, to: string): void {
  if (entry(to)) throw new Error(`Move destination is occupied: ${to}`);
  renameSync(from, to);
}

/** Restoration is restartable: A's own inode at the original name proves it
 * was restored. B's changed bytes and all unexpected sidecars are quarantined. */
function reverse(record: MoveRecord): string | null {
  verifyMoveStores(record);
  recordReversalIntent(record);
  if (record.kind === "same_store") {
    const detail = identical(record.original, fingerprint(record.source))
      ? SHARED_RETURN
      : `${SHARED_RETURN} Transcript changed without accepted progress; kept ${record.source}`;
    settleMoveRecord(record, "reversed", detail);
    return detail;
  }
  const p = paths(record);
  const notes: string[] = [];
  const source = entry(record.source);
  const backed = ownsPath(p.backup, record.original);
  const ownsSource = ownsPath(record.source, record.original, source);
  if (source && !ownsSource) throw new Error(`Source name is occupied: ${record.source}`);
  if (!backed && !ownsSource) throw new Error(`Source backup cannot be verified: ${p.backup}`);
  const originalPath = backed ? p.backup : record.source;
  if (!identical(record.original, fingerprint(originalPath)))
    throw new Error(`Source transcript bytes changed; retained all copies: ${originalPath}`);
  const target = entry(record.target);
  const ourTarget = ownsPath(record.target, record.staged, target);
  if (target && !ourTarget) notes.push(`Kept foreign target at ${record.target}`);
  const ourSidecars = () => {
    try {
      return record.stagedSidecars && sidecarProof(p.targetSidecar) === record.stagedSidecars;
    } catch {
      return false;
    }
  };
  // Park the sidecars before unlinking the owned transcript: on restart its
  // presence can still prove who opened that B name, even when A had no sidecars.
  if (entry(p.targetSidecar) && (ourTarget || ourSidecars())) {
    moveAside(p.targetSidecar, p.quarantineSidecar);
  }
  if (ourTarget) {
    const alreadyParked = entry(p.quarantine);
    if (!alreadyParked) linkSync(record.target, p.quarantine);
    else if (!ownsPath(p.quarantine, record.staged, alreadyParked))
      throw new Error(`Occupied quarantine: ${p.quarantine}`);
    unlinkSync(record.target);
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
    if (!ownsPath(record.source, record.original))
      throw new Error(`Could not verify restored ${record.source}`);
    unlinkSync(p.backup);
  }
  for (const file of [p.quarantine, p.stage]) {
    if (!entry(file)) continue;
    let checked: Fingerprint;
    try {
      checked = fingerprint(file);
    } catch (error) {
      notes.push(`Retained target evidence at ${file}: ${detail(error)}`);
      continue;
    }
    const expected = record.staged;
    const discardable = expected
      ? verifiedOwnedFile(checked, expected)
      : record.state === "prepared" &&
        file === p.stage &&
        !target &&
        identical(record.original, checked);
    if (!discardable) {
      notes.push(`Retained target evidence at ${file}`);
      continue;
    }
    // A can change during sidecar cleanup or while re-publishing its name.
    const restored = fingerprint(record.source);
    if (!verifiedOwnedFile(restored, record.original))
      throw new Error(`Restored source bytes changed; retained ${file}`);
    try {
      const now = entry(file);
      if (
        now &&
        sameFile(checked.file, now) &&
        now.ctimeMs === checked.file.ctimeMs &&
        now.size === checked.file.size
      )
        unlinkSync(file);
      else notes.push(`Retained target evidence at ${file}: file changed`);
    } catch (error) {
      notes.push(`Retained target evidence at ${file}: ${detail(error)}`);
    }
  }
  if (entry(p.stageSidecar)?.isDirectory() && record.state === "prepared" && !target)
    retireSidecars(p.stageSidecar, p.sourceSidecar, notes);
  if (entry(p.stageSidecar)) notes.push(`Private sidecar stage retained at ${p.stageSidecar}`);
  const note = notes.join("; ") || null;
  settleMoveRecord(record, "reversed", note);
  return note;
}

function retire(record: MoveRecord): string | null {
  const p = paths(record);
  updateMove(record, { acceptedPrefix: verifiedTarget(record) });
  if (record.kind === "same_store") {
    settleMoveRecord(record, "accepted", null);
    return null;
  }
  const kept: string[] = [];
  if (entry(p.backup)) {
    try {
      const current = fingerprint(p.backup);
      if (
        record.staged &&
        verifiedOwnedFile(current, record.original) &&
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
  const note = kept.join("; ") || null;
  settleMoveRecord(record, "accepted", note);
  return note;
}

export const reconcileClaudeMove = (
  sid: string,
  census?: import("@claudexor/core").ScopeCensusReader | null,
  publish?: (handover: MovedThreadHandover) => boolean,
) =>
  recoverMove(
    sid,
    (record) => {
      if (
        record.state === "launched" &&
        record.outcome !== "reversed" &&
        record.progressed &&
        targetContinued(record)
      )
        updateMove(record, { state: "accepted", acceptedPrefix: verifiedTarget(record) });
      if (record.state === "accepted") {
        verifiedTarget(record);
        const p = paths(record);
        if (record.thread) {
          const source = SessionCapsule.parse(record.binding?.source);
          const target = SessionCapsule.parse(record.binding?.target);
          const original =
            record.kind === "same_store" || identical(record.original, fingerprint(p.backup));
          if (
            !original ||
            source.nativeSessionId !== sid ||
            target.nativeSessionId !== sid ||
            !record.runId ||
            !publish?.({ ...record.thread, runId: record.runId, source, target })
          )
            return `Accepted Claude move awaiting matching thread publication; kept ${p.backup} and ${record.target}`;
        }
        updateMove(record, { state: "published" });
      }
      if (record.state === "published") retire(record);
      else reverse(record);
      return null;
    },
    census,
  );

export function acceptedClaudeSubscription(sid: string, effectiveStore?: string) {
  const record = readMove(sid);
  const grant = record?.state === "settled" ? record.grant : undefined;
  if (
    !grant?.verified ||
    (effectiveStore && !sameStore(grant.store, storeIdentity(effectiveStore)))
  )
    return null;
  if (
    sessionPathInStore(grant.store.path, grant.file) !== grant.file ||
    !sameStore(grant.store, storeIdentity(grant.store.path))
  )
    return null;
  return fingerprint(grant.file, grant.prefix.size).hash === grant.prefix.hash
    ? grant.subscription
    : null;
}

export async function settledClaudeMove(ref: {
  nativeSessionId: string;
  runId: string;
  attemptId: string;
}): Promise<SettledSessionMove | null> {
  try {
    const initial = readMove(ref.nativeSessionId);
    if (initial?.runId !== ref.runId || initial.binding?.attemptId !== ref.attemptId) return null;
    await reconcileClaudeMove(ref.nativeSessionId);
    const record = readMove(ref.nativeSessionId);
    if (!record || record.nonce !== initial.nonce || !record.binding) return null;
    if (
      record.state !== "settled" &&
      (record.state !== "accepted" || !targetContinued(record) || !(await moveWriterGone(record)))
    )
      return null;
    const outcome = record.state === "accepted" ? "accepted" : record.outcome;
    if (!outcome) return null;
    const capsule = SessionCapsule.parse(
      record.binding[outcome === "accepted" ? "target" : "source"],
    );
    if (
      capsule.harness !== "claude" ||
      capsule.nativeSessionId !== record.sid ||
      capsule.file !== record[outcome === "accepted" ? "target" : "source"]
    )
      return null;
    return {
      outcome,
      capsule,
      limit: (outcome === "accepted" ? record.targetLimit : record.binding.sourceLimit) ?? null,
      note: record.note ?? null,
    };
  } catch {
    return null;
  }
}

/** Copy privately, set A aside, then install B exclusively. A shared store changes only the holder. */
export function moveClaudeSession(
  sourcePath: string,
  sid: string,
  targetDir: string,
  runId?: string,
  stores?: MoveRecord["stores"],
): ContinuityMoveResult {
  let target = join(targetDir, `${sid}.jsonl`);
  let record: MoveRecord | undefined;
  try {
    const owned = () => storeIdentity(claudexorOwnedRoot());
    const scope = stores ?? { source: owned(), target: owned() };
    const source = sessionPathInStore(scope.source.path, sourcePath);
    target = sessionPathInStore(scope.target.path, target);
    const sourceSidecar = sessionPathInStore(scope.source.path, join(dirname(source), sid));
    const targetSidecar = sessionPathInStore(scope.target.path, join(dirname(target), sid));
    const sharedName = source === target;
    if (!sharedName && (entry(target) || entry(targetSidecar)))
      return {
        ok: false,
        reason: `Destination already contains ${target} or ${targetSidecar}; left unchanged`,
      };
    const original = proof(fingerprint(source));
    if (!original.size) return { ok: false, reason: `Empty Claude session transcript: ${source}` };
    record = openMove({
      sid,
      runId: runId ?? null,
      marker: null,
      source,
      target,
      original,
      stores: scope,
      kind: sharedName ? "same_store" : "transfer",
    });
    const p = paths(record);
    const sidecar = entry(sourceSidecar);
    if (sidecar && !sidecar.isDirectory())
      throw new Error(`Not a real sidecar directory: ${sourceSidecar}`);
    const staged = sharedName ? fingerprint(source) : installMove(record, sidecar !== null);
    if (sharedName) {
      if (!identical(original, staged)) throw new Error(`Source changed before move: ${source}`);
      updateMove(record, { staged: original });
    }
    const held = record;
    return {
      ok: true,
      resumeRef: { nativeSessionId: sid },
      custody: {
        kind: held.kind,
        target: {
          found: true,
          file: target,
          mtimeMs: staged.file.mtimeMs,
          sidecars: sidecar ? [targetSidecar] : [],
        },
        recoveryPaths: { sourceBackup: sharedName ? source : p.backup, target },
        bind(binding) {
          if (binding.source.nativeSessionId !== sid || binding.target.nativeSessionId !== sid)
            throw new Error("Claude move binding names another session");
          updateMove(held, {
            binding: {
              ...binding,
              source: { ...binding.source, file: held.source },
              target: { ...binding.target, file: held.target },
            },
          });
        },
        beforeLaunch(env: EnvMap, effectiveStore?: string, trySessionId?: string) {
          verifyMoveStores(held);
          if (effectiveStore && !sameStore(held.stores.target, storeIdentity(effectiveStore)))
            throw new Error("Claude moved resume resolved to a different store");
          const file = fingerprint(held.target);
          if (!held.staged || !verifiedOwnedFile(file, held.staged))
            throw new Error("Claude moved resume target changed before launch");
          const marker =
            Object.keys(env).find(
              (k) => isRunScopeMarkerName(k) && env[k] === SCOPE_MARKER_VALUE,
            ) ?? null;
          updateMove(held, { marker, trySessionId, state: "launched" });
        },
        observeExit: () => updateMove(held, { drainedExit: true }),
        observeProgress: (thread) => {
          if (!held.progressed) updateMove(held, { progressed: true, thread });
        },
        writerGone: () => moveWriterGone(held),
        targetContinued: () => targetContinued(held),
        accepted: (limit, thread) =>
          updateMove(held, {
            state: "accepted",
            acceptedPrefix: verifiedTarget(held),
            targetLimit: limit,
            thread,
          }),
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
              cleanTarget: note === null || note === SHARED_RETURN,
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

function installMove(record: MoveRecord, sidecar: boolean): Fingerprint {
  const { source, target, original } = record;
  const p = paths(record);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const staged = copyVerified(source, p.stage);
  if (!identical(original, staged)) throw new Error(`Source changed before move: ${source}`);
  updateMove(record, { staged: proof(staged) });
  if (sidecar)
    updateMove(record, { stagedSidecars: sidecarProof(p.stageSidecar, p.sourceSidecar) });
  verifyMoveStores(record);
  const current = fingerprint(source);
  if (!verifiedOwnedFile(current, original))
    throw new Error(`Source changed before move: ${source}`);
  if (entry(target) || entry(p.targetSidecar))
    throw new Error(`Claude destination became occupied: ${target}`);
  moveAside(source, p.backup);
  const aside = fingerprint(p.backup);
  if (!verifiedOwnedFile(aside, original) || !identical(proof(staged), aside)) {
    // Re-publish only at a free name; unlike POSIX rename, link cannot clobber
    // a concurrent replacement. The intact staged preimage stays in custody.
    if (!entry(source)) {
      linkSync(p.backup, source);
      if (sameFile(aside.file, entry(source))) unlinkSync(p.backup);
    }
    throw new Error(`Source changed during set-aside; kept staged transcript ${p.stage}`);
  }
  if (sidecar) {
    moveAside(p.sourceSidecar, p.backupSidecar);
    moveAside(p.stageSidecar, p.targetSidecar);
  }
  linkSync(p.stage, target); // never overwrite last-moment destination writes
  unlinkSync(p.stage);
  return staged;
}
