/** Claude's transcript is the resumable name; sidecars are never a second holder. */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  isRunScopeMarkerName,
  NATIVE_SESSION_SOURCE_CHANGED,
  SCOPE_MARKER_VALUE,
  type ContinuityMoveResult,
  type EnvMap,
  type MovedThreadHandover,
  type SessionMoveReversal,
  type SessionMoveSourceProof,
  type SettledSessionMove,
} from "@claudexor/core";
import { SessionCapsule } from "@claudexor/schema";
import {
  movePaths as paths,
  openMove,
  readMove,
  settleMoveRecord,
  settledMoveHandover,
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
  acceptedTargetProof,
  verifiedTarget,
  moveSourceVersion,
  type Fingerprint,
} from "./session-move-file.js";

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

function moveAside(from: string, to: string): void {
  if (entry(to)) throw new Error(`Move destination is occupied: ${to}`);
  renameSync(from, to);
}

function unlinkUnchanged(path: string, checked: Fingerprint): boolean {
  const now = entry(path);
  if (
    !now ||
    !sameFile(checked.file, now) ||
    now.ctimeMs !== checked.file.ctimeMs ||
    now.mtimeMs !== checked.file.mtimeMs ||
    now.size !== checked.file.size
  )
    return false;
  unlinkSync(path);
  return true;
}

/** Publish an independent A inode: a truncate through its public name must not
 * truncate the original backup. Journal the staged identity before publishing. */
function restoreSource(record: MoveRecord, p: ReturnType<typeof paths>): string {
  if (entry(record.source)) return p.restoration;
  let restoration = p.restoration;
  let restored = record.restored;
  if (!restored) {
    // An interrupted exclusive copy may have left bytes here without an inode
    // proof. Never reuse or remove that file, even if its bytes match A's.
    const restorationNonce = entry(restoration) ? randomUUID() : undefined;
    if (restorationNonce) restoration = `${p.restorationBase}-${restorationNonce}`;
    const copy = copyVerified(p.backup, restoration);
    if (!identical(record.original, copy)) throw new Error(`Source backup changed: ${p.backup}`);
    restored = proof(copy);
    updateMove(record, { restored, restorationNonce });
  }
  if (!verifiedOwnedFile(fingerprint(restoration), restored))
    throw new Error(`Staged A restoration changed: ${restoration}`);
  linkSync(restoration, record.source);
  return restoration;
}

function reversalFailure(record: MoveRecord, error: unknown): SessionMoveReversal {
  parkMove(record);
  const p = paths(record);
  const remaining = [
    record.source,
    p.backup,
    ...(p.restorationBase === p.restoration ? [] : [p.restorationBase]),
    p.restoration,
    record.target,
    p.quarantine,
    p.stage,
  ].flatMap((path) => {
    try {
      return entry(path) ? [path] : [];
    } catch {
      return [`${path} (presence unverified)`];
    }
  });
  return {
    restored: false,
    targetUsable: false,
    sourceVerified: false,
    note: `A's restoration is unverified: ${detail(error)}; remaining paths: ${remaining.join(", ") || "none observed"}`,
  };
}

function sharedSourcePrefix(record: MoveRecord): Fingerprint {
  const current = fingerprint(record.source, record.original.size);
  if (current.file.ino !== record.original.ino || current.hash !== record.original.hash)
    throw new Error(`Shared transcript replaced or rewritten at ${record.source}`);
  return current;
}

/** Reversal preserves B's changed bytes, and measures A again at every discard boundary. */
function reverse(record: MoveRecord): SessionMoveReversal {
  verifyMoveStores(record);
  recordReversalIntent(record);
  if (record.kind === "same_store") {
    const current = sharedSourcePrefix(record);
    const exact = current.file.size === record.original.size;
    const note = exact
      ? null
      : `Shared transcript grew without accepted progress; kept ${record.source}`;
    settleMoveRecord(record, "reversed", note);
    return {
      restored: true,
      targetUsable: false,
      sourceVerified: exact,
      note: note ?? "",
      ...(exact ? { sourceProof: { file: record.source, ...proof(current) } } : {}),
    };
  }
  const p = paths(record);
  const notes: string[] = [];
  const source = entry(record.source);
  const backed = ownsPath(p.backup, record.original);
  const ownsSource = ownsPath(record.source, record.restored ?? record.original, source);
  if (source && !ownsSource) throw new Error(`Source name is occupied: ${record.source}`);
  if (!backed && !ownsSource) throw new Error(`Source backup cannot be verified: ${p.backup}`);
  const originalPath = backed ? p.backup : record.source;
  if (!identical(record.original, fingerprint(originalPath)))
    throw new Error(`Source transcript bytes changed; retained all copies: ${originalPath}`);
  // A predecessor could have already linked A to its backup. In that case
  // preserve B rather than treating the two A names as independent recovery.
  const legacyLinked = backed && ownsSource && !record.restored;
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
  // Capture whichever inode is actually at B's name in one rename. Only the
  // staged bytes and inode can be discarded below; a racing replacement stays.
  if (ourTarget) moveAside(record.target, p.quarantine);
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
  const restoration = restoreSource(record, p);
  if (restoration !== p.restorationBase && entry(p.restorationBase))
    notes.push(`Retained source evidence at ${p.restorationBase}`);
  const verifyRestored = () => {
    const current = fingerprint(record.source);
    if (!verifiedOwnedFile(current, record.restored ?? record.original))
      throw new Error(
        `Restored source bytes changed at ${record.source}; retained available copies`,
      );
    return current;
  };
  // Prove A independently of the discardability of any B transcript or sidecar.
  verifyRestored();
  for (const file of [p.quarantine, p.stage]) {
    if (!entry(file)) continue;
    let checked: Fingerprint;
    try {
      checked = fingerprint(file);
    } catch (error) {
      notes.push(`Retained target evidence at ${file}: ${detail(error)}`);
      continue;
    }
    const discardable = record.staged && verifiedOwnedFile(checked, record.staged);
    if (legacyLinked || !discardable) {
      notes.push(`Retained target evidence at ${file}`);
      continue;
    }
    verifyRestored();
    try {
      if (!unlinkUnchanged(file, checked))
        notes.push(`Retained target evidence at ${file}: file changed`);
    } catch (error) {
      notes.push(`Retained target evidence at ${file}: ${detail(error)}`);
    }
  }
  if (entry(p.stageSidecar)?.isDirectory() && record.state === "prepared" && !target) {
    try {
      if (record.stagedSidecars && sidecarProof(p.stageSidecar) === record.stagedSidecars)
        retireSidecars(p.stageSidecar, p.sourceSidecar, notes);
    } catch (error) {
      notes.push(`Could not verify or retire ${p.stageSidecar}: ${detail(error)}`);
    }
  }
  if (entry(p.stageSidecar)) notes.push(`Private sidecar stage retained at ${p.stageSidecar}`);
  for (const [path, expected] of [
    [restoration, record.restored],
    [p.backup, !legacyLinked ? record.original : undefined],
  ] as const) {
    if (!entry(path)) continue;
    if (!expected) {
      notes.push(`Retained source evidence at ${path}`);
      continue;
    }
    const checked = fingerprint(path);
    verifyRestored();
    if (!verifiedOwnedFile(checked, expected) || !unlinkUnchanged(path, checked))
      notes.push(`Retained source evidence at ${path}`);
  }
  const sourceProof = { file: record.source, ...proof(verifyRestored()) };
  const note = notes.join("; ") || null;
  settleMoveRecord(record, "reversed", note);
  return {
    restored: true,
    targetUsable: false,
    sourceVerified: true,
    sourceProof,
    note: note ?? "",
  };
}

function retire(record: MoveRecord): string | null {
  const p = paths(record);
  const verified = verifiedTarget(record);
  if (!record.acceptedPrefix) updateMove(record, { acceptedPrefix: verified });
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
  publish?: (handover: MovedThreadHandover & { matchesStore(dir: string): boolean }) => boolean,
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
          const matchesStore = (dir: string) => sameStore(record.stores.target, storeIdentity(dir));
          const original =
            record.kind === "same_store" || identical(record.original, fingerprint(p.backup));
          if (
            !original ||
            source.nativeSessionId !== sid ||
            target.nativeSessionId !== sid ||
            !record.runId ||
            !publish?.({ ...record.thread, runId: record.runId, source, target, matchesStore })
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

export function acceptedClaudeSubscription(
  sid: string,
  effectiveStore?: string,
  selectedFile?: string,
) {
  const record = readMove(sid);
  const grant = record?.state === "settled" ? record.grant : undefined;
  if (
    !grant?.verified ||
    (selectedFile !== undefined && selectedFile !== grant.file) ||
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
}): Promise<SettledSessionMove> {
  const unverified = (note: string): SettledSessionMove => ({ kind: "unverified", note });
  try {
    const initial = readMove(ref.nativeSessionId);
    if (initial?.runId !== ref.runId || initial.binding?.attemptId !== ref.attemptId)
      return { kind: "absent" };
    await reconcileClaudeMove(ref.nativeSessionId);
    const record = readMove(ref.nativeSessionId);
    if (!record || record.nonce !== initial.nonce || !record.binding)
      return unverified("Claude move custody changed during reconciliation.");
    if (
      record.state !== "settled" &&
      (record.state !== "accepted" || !targetContinued(record) || !(await moveWriterGone(record)))
    )
      return unverified("Claude move custody is unresolved.");
    const outcome = record.state === "accepted" ? "accepted" : record.outcome;
    if (!outcome) return unverified("The Claude move has no verified outcome.");
    let sourceProof: SessionMoveSourceProof | undefined;
    if (outcome === "accepted") {
      try {
        sourceProof = acceptedTargetProof(record);
      } catch (error) {
        return {
          kind: "unverified",
          code: NATIVE_SESSION_SOURCE_CHANGED,
          note: `Could not verify the accepted Claude history: ${detail(error)}`,
        };
      }
    } else {
      verifyMoveStores(record);
      const restored = record.restored ?? record.original;
      const current =
        record.kind === "same_store" ? sharedSourcePrefix(record) : fingerprint(record.source);
      if (!verifiedOwnedFile(current, restored))
        return unverified("Restored Claude transcript no longer matches its recorded version.");
      sourceProof = { file: record.source, ...proof(current) };
    }
    return settledMoveHandover(record, outcome, sourceProof);
  } catch (error) {
    return unverified(`Could not verify the Claude move: ${detail(error)}`);
  }
}

/** Copy privately, set A aside, then install B exclusively. A shared store changes only the holder. */
export function moveClaudeSession(
  sourcePath: string,
  sid: string,
  targetDir: string,
  runId?: string,
  stores?: MoveRecord["stores"],
  expectedSource?: SessionMoveSourceProof,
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
    let acceptedPrefix: FileProof | undefined;
    let original: FileProof;
    try {
      ({ acceptedPrefix, original } = moveSourceVersion(readMove(sid), source));
    } catch (error) {
      return { ok: false, code: NATIVE_SESSION_SOURCE_CHANGED, reason: detail(error) };
    }
    if (!sharedName && (entry(target) || entry(targetSidecar)))
      return {
        ok: false,
        reason: `Destination already contains ${target} or ${targetSidecar}; left unchanged`,
      };
    if (
      expectedSource &&
      (source !== expectedSource.file ||
        original.dev !== expectedSource.dev ||
        original.ino !== expectedSource.ino ||
        original.size !== expectedSource.size ||
        original.hash !== expectedSource.hash)
    )
      return {
        ok: false,
        ...(acceptedPrefix ? { code: NATIVE_SESSION_SOURCE_CHANGED } : {}),
        reason: `Restored source version changed before acquiring the next transfer: ${source}`,
      };
    if (!original.size) return { ok: false, reason: `Empty Claude session transcript: ${source}` };
    record = openMove({
      sid,
      runId: runId ?? null,
      marker: null,
      source,
      target,
      original,
      ...(acceptedPrefix ? { sourceAcceptedPrefix: acceptedPrefix } : {}),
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
            return reverse(held);
          } catch (e) {
            return reversalFailure(held, e);
          }
        },
      },
    };
  } catch (error) {
    if (!record) return { ok: false, reason: detail(error) };
    try {
      return {
        ok: false,
        reason: [detail(error), reverse(record).note].filter(Boolean).join("; "),
      };
    } catch (reversal) {
      return {
        ok: false,
        reason: `${detail(error)}; ${reversalFailure(record, reversal).note}`,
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
