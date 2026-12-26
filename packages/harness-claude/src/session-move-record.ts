/** Private, exclusive custody journal. Reconciliation only observes processes. */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  compareProcessBirth,
  createScopeCensusReader,
  defaultProcessIdentityService,
  isRunScopeMarkerName,
  moveReversalEvidencePath,
  normalizeThroughExistingAncestor,
  type ProcessIdentity,
  type ScopeCensusReader,
  type MoveLimit,
  type MovedSubscription,
  type SessionMoveBinding,
  type SessionMoveSourceProof,
  type SettledSessionMove,
} from "@claudexor/core";
import { SessionCapsule } from "@claudexor/schema";
import { claudexorOwnedRoot } from "@claudexor/util";
import {
  sameStore,
  sessionPathInStore,
  storeIdentity,
  type StoreIdentity,
} from "./session-store-path.js";

export interface FileProof {
  dev: number;
  ino: number;
  size: number;
  hash: string;
}

export interface HolderGrant {
  subscription: MovedSubscription;
  file: string;
  store: StoreIdentity;
  prefix: FileProof;
  verified?: true;
}

export interface MoveRecord {
  version: 1;
  sid: string;
  nonce: string;
  owner: ProcessIdentity;
  runId: string | null;
  marker: string | null;
  state: "prepared" | "launched" | "accepted" | "published" | "settled";
  kind: "same_store" | "transfer";
  stores: { source: StoreIdentity; target: StoreIdentity };
  /** Old `terminated` receipts only proved direct exit; never use them. */
  drainedExit?: true;
  progressed?: true;
  source: string;
  target: string;
  original: FileProof;
  /** The independently copied A inode to publish on reversal. */
  restored?: FileProof;
  /** Collision-free restoration name suffix; absent in fixed-name records. */
  restorationNonce?: string;
  /** A was itself an accepted destination; its prefix survives a reversal. */
  sourceAcceptedPrefix?: FileProof;
  staged?: FileProof;
  acceptedPrefix?: FileProof;
  trySessionId?: string;
  stagedSidecars?: string;
  binding?: SessionMoveBinding;
  targetLimit?: MoveLimit | null;
  thread?: { threadId: string; turnId: string };
  outcome?: "accepted" | "reversed";
  note?: string | null;
  grant?: HolderGrant;
}

/** Derive all private names from the durable record, including legacy restores. */
export function movePaths(record: MoveRecord) {
  const suffix = `.claudexor-moved-${record.nonce}`;
  const sourceSidecar = join(dirname(record.source), record.sid);
  const targetSidecar = join(dirname(record.target), record.sid);
  const restorationBase = record.source + suffix + ".restore";
  return {
    backup: record.source + suffix,
    restorationBase,
    restoration: record.restorationNonce
      ? `${restorationBase}-${record.restorationNonce}`
      : restorationBase,
    stage: record.target + suffix + ".stage",
    quarantine: record.target + suffix + ".unaccepted",
    sourceSidecar,
    targetSidecar,
    backupSidecar: sourceSidecar + suffix,
    stageSidecar: targetSidecar + suffix + ".stage",
    quarantineSidecar: targetSidecar + suffix + ".unaccepted",
  };
}

/** Project a reconciled record only when its binding still names the held file. */
export function settledMoveHandover(
  record: MoveRecord,
  outcome: NonNullable<MoveRecord["outcome"]>,
  sourceProof: SessionMoveSourceProof | undefined,
): SettledSessionMove {
  const side = outcome === "accepted" ? "target" : "source";
  const capsule = SessionCapsule.parse(record.binding?.[side]);
  if (
    capsule.harness !== "claude" ||
    capsule.nativeSessionId !== record.sid ||
    capsule.file !== record[side]
  )
    return {
      kind: "unverified",
      note: "The Claude move is no longer bound to the recorded transcript.",
    };
  return {
    kind: "verified",
    outcome,
    capsule,
    limit: (side === "target" ? record.targetLimit : record.binding?.sourceLimit) ?? null,
    note: record.note ?? null,
    ...(side === "target" && record.trySessionId ? { writerLaunchId: record.trySessionId } : {}),
    ...(sourceProof ? { sourceProof } : {}),
  };
}

const held = new Set<string>();
const ownedRoot = () => normalizeThroughExistingAncestor(claudexorOwnedRoot());
const pathFor = (sid: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(sid)) throw new Error("Invalid Claude session id");
  const root = ownedRoot();
  return sessionPathInStore(root, join(root, "claude-session-moves", `${sid}.json`));
};

export function verifyMoveStores(record: MoveRecord): void {
  for (const side of ["source", "target"] as const) {
    const expected = record.stores[side];
    if (!sameStore(expected, storeIdentity(expected.path)))
      throw new Error(`Claude session store identity changed: ${expected.path}`);
    const parent = dirname(record[side]);
    if (sessionPathInStore(expected.path, parent) !== parent)
      throw new Error(`Claude move contains a noncanonical path: ${record[side]}`);
  }
}

export function readMove(sid: string): MoveRecord | null {
  const path = pathFor(sid);
  let record: MoveRecord;
  try {
    record = JSON.parse(readFileSync(path, "utf8")) as MoveRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (
    record.version !== 1 ||
    record.sid !== sid ||
    !["prepared", "launched", "accepted", "published", "settled"].includes(record.state) ||
    !/^[\da-f-]{36}$/.test(record.nonce) ||
    (record.restorationNonce !== undefined &&
      (typeof record.restorationNonce !== "string" ||
        !/^[\da-f-]{36}$/.test(record.restorationNonce))) ||
    !record.stores ||
    !["same_store", "transfer"].includes(record.kind) ||
    basename(record.source) !== `${sid}.jsonl` ||
    basename(record.target) !== `${sid}.jsonl` ||
    !Number.isSafeInteger(record.owner?.pid) ||
    record.owner.pid <= 0
  )
    throw new Error(`Unreadable Claude move custody record: ${path}`);
  if (record.state !== "settled") verifyMoveStores(record);
  return record;
}

function write(record: MoveRecord, previousNonce?: string): void {
  const path = pathFor(record.sid);
  const temp = `${path}.write-${randomUUID()}`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  try {
    if (previousNonce === undefined) linkSync(temp, path);
    else {
      if (readMove(record.sid)?.nonce !== previousNonce)
        throw new Error("Claude move lost custody");
      renameSync(temp, path);
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function openMove(
  input: Omit<MoveRecord, "version" | "nonce" | "owner" | "state">,
): MoveRecord {
  const previous = readMove(input.sid);
  if (held.has(input.sid) || (previous && previous.state !== "settled"))
    throw new Error(`Claude move is already in custody: ${input.sid}`);
  const record: MoveRecord = {
    ...input,
    ...(previous?.grant?.file === input.source ? { grant: previous.grant } : {}),
    version: 1,
    nonce: randomUUID(),
    owner: defaultProcessIdentityService.self(),
    state: "prepared",
  };
  verifyMoveStores(record);
  write(record, previous?.nonce);
  held.add(record.sid);
  return record;
}

export function updateMove(
  record: MoveRecord,
  next: Partial<Omit<MoveRecord, "owner" | "sid" | "nonce" | "version">>,
): void {
  write({ ...record, ...next }, record.nonce);
  Object.assign(record, next);
}

export function parkMove(record: MoveRecord): void {
  held.delete(record.sid);
}

/** Commit the disposition before restoring A. Keep its exact try identity with
 * the run so later moves of this ID cannot erase what its old input receipts mean. */
export function recordReversalIntent(record: MoveRecord): void {
  if (record.outcome !== "reversed") updateMove(record, { outcome: "reversed" });
  const { binding, trySessionId } = record;
  if (!binding?.runDir || !trySessionId) return;
  const path = moveReversalEvidencePath(binding.runDir, binding.attemptId, trySessionId);
  // Do not recreate a retired run, even if it went away during reconciliation.
  for (const dir of [dirname(dirname(path)), dirname(path)]) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "EEXIST") throw error;
    }
  }
  try {
    writeFileSync(path, "", { flag: "wx", flush: true, mode: 0o600 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOENT") throw error;
  }
}

export function closeMove(record: MoveRecord): void {
  if (readMove(record.sid)?.nonce === record.nonce) unlinkSync(pathFor(record.sid));
  parkMove(record);
}

export function settleMoveRecord(
  record: MoveRecord,
  outcome: "accepted" | "reversed",
  note: string | null,
): void {
  const subscription = record.binding?.subscriptions?.[1];
  const grant =
    outcome === "reversed"
      ? record.grant
      : subscription && record.acceptedPrefix
        ? {
            subscription,
            file: record.target,
            store: record.stores.target,
            prefix: record.acceptedPrefix,
            verified: true as const,
          }
        : undefined;
  if (record.binding || grant) {
    updateMove(record, { state: "settled", outcome, note, grant });
    parkMove(record);
  } else closeMove(record);
}

export async function moveWriterGone(
  record: MoveRecord,
  census: ScopeCensusReader | null = createScopeCensusReader(process.platform),
): Promise<boolean> {
  if (record.state === "prepared" || record.drainedExit) return true;
  // Only Linux's census can see every same-uid process carrying the marker.
  // An empty Darwin list misses SIP-hidden descendants; Windows is tree-only.
  if (
    process.platform !== "linux" ||
    !census ||
    !record.marker ||
    !isRunScopeMarkerName(record.marker)
  )
    return false;
  const result = await census.census([record.marker]);
  return (
    result.status === "ok" && !result.unreadable && result.members.get(record.marker)?.length === 0
  );
}

/** The daemon's writer lease serializes daemon generations; this set excludes
 * concurrent moves/reconciles on the current writer. Never infer vendor death
 * from the daemon's death: launched records need positive scoped evidence. */
export async function recoverMove(
  sid: string,
  settle: (record: MoveRecord) => string | null,
  census?: ScopeCensusReader | null,
): Promise<string | null> {
  let record: MoveRecord | null;
  try {
    record = readMove(sid);
  } catch (error) {
    return `Claude native move is unresolved for ${sid}: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!record || record.state === "settled") return null;
  const heldReason = `Claude native move is unresolved for ${sid}; retained custody at ${record.source} and ${record.target}`;
  if (held.has(sid)) return heldReason;
  if (record.owner.pid !== process.pid) {
    const current = defaultProcessIdentityService.read(record.owner.pid);
    if (
      current.status !== "missing" &&
      (record.owner.status !== "known" ||
        compareProcessBirth(record.owner, current) !== "different")
    )
      return heldReason;
  }
  held.add(sid);
  try {
    if (!(await moveWriterGone(record, census))) return heldReason;
    if (readMove(sid)?.nonce !== record.nonce) return heldReason;
    return settle(record);
  } catch (error) {
    return `${heldReason}: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    held.delete(sid);
  }
}
