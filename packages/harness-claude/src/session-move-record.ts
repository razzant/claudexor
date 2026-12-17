/** Private, exclusive custody journal. Reconciliation only observes processes. */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  compareProcessBirth,
  createScopeCensusReader,
  defaultProcessIdentityService,
  isRunScopeMarkerName,
  type ProcessIdentity,
  type ScopeCensusReader,
} from "@claudexor/core";
import { claudexorOwnedRoot } from "@claudexor/util";

export interface FileProof {
  dev: number;
  ino: number;
  size: number;
  hash: string;
}

export interface MoveRecord {
  version: 1;
  sid: string;
  nonce: string;
  owner: ProcessIdentity;
  runId: string | null;
  marker: string | null;
  state: "prepared" | "launched" | "accepted" | "published" | "reverted";
  source: string;
  target: string;
  original: FileProof;
  staged?: FileProof;
  stagedSidecars?: string;
}
const held = new Set<string>();
const pathFor = (sid: string) => join(claudexorOwnedRoot(), "claude-session-moves", `${sid}.json`);

export function readMove(sid: string): MoveRecord | null {
  if (!/^[A-Za-z0-9_-]+$/.test(sid)) throw new Error("Invalid Claude session id");
  let record: MoveRecord;
  try {
    record = JSON.parse(readFileSync(pathFor(sid), "utf8")) as MoveRecord;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const owned = (file: string) => {
    const rel = relative(claudexorOwnedRoot(), file);
    return (
      isAbsolute(file) &&
      !isAbsolute(rel) &&
      !rel.startsWith("..") &&
      file.endsWith(`/${sid}.jsonl`.replaceAll("/", process.platform === "win32" ? "\\" : "/"))
    );
  };
  if (
    record.version !== 1 ||
    record.sid !== sid ||
    !["prepared", "launched", "accepted", "published", "reverted"].includes(record.state) ||
    !/^[\da-f-]{36}$/.test(record.nonce) ||
    !owned(record.source) ||
    !owned(record.target) ||
    !Number.isSafeInteger(record.owner?.pid) ||
    record.owner.pid <= 0
  )
    throw new Error(`Unreadable Claude move custody record: ${pathFor(sid)}`);
  return record;
}

function write(record: MoveRecord, exclusive: boolean): void {
  const path = pathFor(record.sid);
  const temp = `${path}.write-${randomUUID()}`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temp, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  try {
    if (exclusive) linkSync(temp, path);
    else {
      if (readMove(record.sid)?.nonce !== record.nonce) throw new Error("Claude move lost custody");
      renameSync(temp, path);
      return;
    }
  } finally {
    try {
      unlinkSync(temp);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
}

export function openMove(
  input: Omit<MoveRecord, "version" | "nonce" | "owner" | "state">,
): MoveRecord {
  const record: MoveRecord = {
    ...input,
    version: 1,
    nonce: randomUUID(),
    owner: defaultProcessIdentityService.self(),
    state: "prepared",
  };
  write(record, true);
  held.add(record.sid);
  return record;
}

export function updateMove(
  record: MoveRecord,
  next: Partial<Pick<MoveRecord, "state" | "staged" | "stagedSidecars" | "marker">>,
): void {
  write({ ...record, ...next }, false);
  Object.assign(record, next);
}

export function parkMove(record: MoveRecord): void {
  held.delete(record.sid);
}

export function closeMove(record: MoveRecord): void {
  if (readMove(record.sid)?.nonce === record.nonce) unlinkSync(pathFor(record.sid));
  parkMove(record);
}

/** The daemon's writer lease serializes daemon generations; this set excludes
 * concurrent moves/reconciles on the current writer. Never infer vendor death
 * from the daemon's death: launched records need a complete scoped census. */
export async function recoverMove(
  sid: string,
  settle: (record: MoveRecord) => string | null,
  census: ScopeCensusReader | null = createScopeCensusReader(process.platform),
): Promise<string | null> {
  const record = readMove(sid);
  if (!record) return null;
  const heldReason = `Claude native move is unresolved for ${sid}; kept ${record.source}.claudexor-moved-${record.nonce} and ${record.target}`;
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
    if (record.state === "launched" || record.state === "accepted") {
      if (!census || !record.marker || !isRunScopeMarkerName(record.marker)) return heldReason;
      const result = await census.census([record.marker]);
      if (
        result.status !== "ok" ||
        result.unreadable ||
        result.members.get(record.marker)?.length !== 0
      )
        return heldReason;
    }
    if (readMove(sid)?.nonce !== record.nonce) return heldReason;
    return settle(record);
  } catch (e) {
    return `${heldReason}: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    held.delete(sid);
  }
}
