import {
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  closeSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  statfsSync,
  fstatSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileSink, gitObserved, GitOperationError } from "./git-observed.js";
import {
  removeAfterDirectGit,
  scopeMarkerOf,
  throwIfCancelled,
  unconfirmedTerminationOf,
} from "./git-run.js";
import { selfOwner } from "./object-store-leases.js";
import { writeStagingOwner, type StagingOwnerRecord } from "./staging-owner.js";
import { holdPreparationChild, preparationUnderWay } from "./preparation-release.js";

/** One object database end of a transfer: where its objects live and how Git reads them. */
export interface ObjectEndpoint {
  /** Directory Git commands run in (a worktree, a bare store or a scratch repo). */
  cwd: string;
  /** Environment that makes Git see exactly this endpoint's objects. */
  env: Record<string, string>;
  /** The object directory files are linked into or read from. */
  objectsDir: string;
}

/** A `GIT_ALTERNATE_OBJECT_DIRECTORIES` value naming exactly `paths`. Git parses it as a
 * path list; C-style quoting keeps a legal `:` in a macOS path from becoming a
 * separator (and escapes quotes and a Windows path's backslashes). */
export function alternates(paths: readonly string[]): string {
  return paths.map((path) => JSON.stringify(path)).join(delimiter);
}

/** Margin kept free on the destination filesystem beyond what a copy needs. */
export const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

/** Copies of big blobs stream in bounded memory: Git treats every blob above this as "big". */
const STREAMING_THRESHOLD = ["-c", "core.bigFileThreshold=1m"];

export function looseObjectPath(objectsDir: string, oid: string): string {
  return join(objectsDir, oid.slice(0, 2), oid.slice(2));
}

const PACK_INDEX_HEADER = 8 + 256 * 4;

/** The fanout of a version-2 pack index and its total, one fixed read. */
function readPackIndexHeader(fd: number, idxPath: string) {
  const header = Buffer.alloc(PACK_INDEX_HEADER);
  if (readSync(fd, header, 0, header.length, 0) !== header.length)
    throw new Error(`short pack index ${idxPath}`);
  if (header.readUInt32BE(0) !== 0xff744f63 || header.readUInt32BE(4) !== 2)
    throw new Error(`unsupported pack index ${idxPath}`);
  return { header, count: header.readUInt32BE(8 + 255 * 4) };
}

function packIndexObjectCount(idxPath: string): number {
  const fd = openSync(idxPath, "r");
  try {
    return readPackIndexHeader(fd, idxPath).count;
  } finally {
    closeSync(fd);
  }
}

/** Object ids of a version-2 pack index, read in bounded chunks (no whole-file read). */
export function packIndexObjectIds(idxPath: string, hashLength: 20 | 32, verify = false): string[] {
  const fd = openSync(idxPath, "r");
  try {
    const { header, count } = readPackIndexHeader(fd, idxPath);
    // v2 layout: header, fanout, sorted oids, crc32s, offsets, large offsets, checksums.
    const minimum = PACK_INDEX_HEADER + count * (hashLength + 8) + 2 * hashLength;
    const size = fstatSync(fd).size;
    const extra = size - minimum;
    if (extra < 0) throw new Error(`short pack index ${idxPath}`);
    if (verify) {
      // Git can reject the index and still answer "missing" with exit zero. Before
      // trusting an absence, rule out a torn fanout and an impossible offset table.
      for (let at = 12; at < header.length; at += 4)
        if (header.readUInt32BE(at) < header.readUInt32BE(at - 4))
          throw new Error(`non-monotonic pack index ${idxPath}`);
      if (extra % 8 || extra > count * 8) throw new Error(`invalid pack index size ${idxPath}`);
    }
    // A smaller count can make the last entries look like large offsets. Prune
    // must verify the bytes it reads, including the pack checksum at the end.
    const checksum = verify
      ? createHash(hashLength === 20 ? "sha1" : "sha256").update(header)
      : null;
    const chunk = Buffer.alloc(hashLength * 4096);
    const read = (at: number, length: number) => {
      if (readSync(fd, chunk, 0, length, at) !== length)
        throw new Error(`short pack index ${idxPath}`);
      return chunk.subarray(0, length);
    };
    const oids: string[] = [];
    const end = checksum ? size - hashLength : PACK_INDEX_HEADER + count * hashLength;
    for (let at = PACK_INDEX_HEADER; at < end; at += chunk.length) {
      const bytes = read(at, Math.min(chunk.length, end - at));
      checksum?.update(bytes);
      for (let i = 0; i < bytes.length && oids.length < count; i += hashLength)
        oids.push(bytes.toString("hex", i, i + hashLength));
    }
    if (checksum && !checksum.digest().equals(read(end, hashLength)))
      throw new Error(`invalid pack index checksum ${idxPath}`);
    return oids;
  } finally {
    closeSync(fd);
  }
}

/** Whether two paths are on one filesystem; false when that cannot be read. */
export function sameDevice(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

/** Hard-link errors meaning "this filesystem cannot link here": the caller streams instead. */
export const LINK_UNAVAILABLE = new Set([
  "EXDEV",
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EMLINK",
  "ENOSYS",
]);

/** Publish `source` at `target` by hard link, never overwriting; false when the
 * filesystem refuses hard links (FAT/exFAT, some network mounts), so the
 * objects are streamed as a pack instead of failing the capture. */
function tryLink(source: string, target: string): boolean {
  if (existsSync(target)) return true;
  const temp = `${target}.tmp-${randomUUID()}`;
  try {
    linkSync(source, temp);
    renameSync(temp, target);
    return true;
  } catch (error) {
    if (LINK_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Linking loose objects gives the event loop a turn this often: a dirty tree's
 * snapshot can hold as many as the user has files. */
const LINKS_PER_TURN = 256;

/** Bytes free for an unprivileged writer on the filesystem holding `path`;
 * null when the platform or filesystem cannot report it (free space unknown). */
export function availableBytes(path: string): number | null {
  try {
    const stats = statfsSync(path);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(free) ? free : null;
  } catch {
    return null;
  }
}

/** A write that ran out of space is the typed space refusal, wherever it happened. */
function typedSpaceFailure(error: unknown, label: string): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code !== "ENOSPC" && code !== "EDQUOT") return error;
  return new GitOperationError(
    "capture_space_insufficient",
    `${label} ran out of space: ${(error as Error).message}`,
  );
}

/** On-disk sizes of the given objects at an endpoint (missing objects count zero). */
export async function objectDiskSizes(
  endpoint: ObjectEndpoint,
  oids: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  if (oids.length === 0) return sizes;
  const result = await gitObserved(
    endpoint.cwd,
    ["cat-file", "--batch-check=%(objectname) %(objectsize:disk)"],
    { env: endpoint.env, input: `${oids.join("\n")}\n`, label: "cat-file --batch-check", signal },
  );
  for (const line of result.stdout.split("\n")) {
    const [oid, size] = line.split(" ");
    if (oid && size && /^\d+$/.test(size)) sizes.set(oid, Number(size));
  }
  return sizes;
}

/** The subset of `oids` an endpoint lacks (its own objects plus any alternates its env names).
 * A partial clone answers for what it holds, never by asking its remote for each of them. */
export async function missingObjects(
  endpoint: ObjectEndpoint,
  oids: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  if (oids.length === 0) return [];
  const result = await gitObserved(endpoint.cwd, ["cat-file", "--batch-check=%(objectname)"], {
    env: { ...endpoint.env, GIT_NO_LAZY_FETCH: "1" },
    input: `${oids.join("\n")}\n`,
    label: "cat-file --batch-check",
    signal,
  });
  return result.stdout
    .split("\n")
    .filter((line) => line.endsWith(" missing"))
    .map((line) => line.slice(0, -" missing".length));
}

/** Refuse before writing when the destination cannot hold what is about to be
 * copied. Unknown free space refuses nothing: a write that then runs out of
 * space still ends as the same typed refusal (see typedSpaceFailure). */
export function assertSpaceFor(destinationDir: string, requiredBytes: number, label: string): void {
  if (requiredBytes <= 0) return;
  const free = availableBytes(destinationDir);
  if (free !== null && free < requiredBytes + SPACE_MARGIN_BYTES) {
    throw new GitOperationError(
      "capture_space_insufficient",
      `${label} needs ${requiredBytes} bytes plus a ${SPACE_MARGIN_BYTES}-byte margin; ${free} bytes are free`,
      { requiredBytes: requiredBytes + SPACE_MARGIN_BYTES, availableBytes: free },
    );
  }
}

export interface TransferResult {
  linkedPacks: number;
  linkedLoose: number;
  streamedObjects: number;
  copiedBytes: number;
}

/**
 * Make every object of `oids` present in `to`. Whole source packs whose objects
 * are all wanted are adopted by hard link on one filesystem; wanted loose
 * objects are linked; the rest are streamed as one self-contained pack (no
 * deltas, big-blob streaming on both sides), so no child holds a large blob in
 * memory and no JS string ever holds object bytes. A streamed pack is staged
 * inside the destination object directory (`tmp_*`, which Git's own prune
 * reclaims after a crash), so its publication is a same-filesystem rename even
 * when the source lives on another volume.
 */
export async function transferObjects(
  from: ObjectEndpoint,
  to: ObjectEndpoint,
  oids: readonly string[],
  hashLength: 20 | 32,
  signal?: AbortSignal,
): Promise<TransferResult> {
  try {
    return await transferObjectsUnchecked(from, to, oids, hashLength, signal);
  } catch (error) {
    throw typedSpaceFailure(error, "object copy");
  }
}

async function transferObjectsUnchecked(
  from: ObjectEndpoint,
  to: ObjectEndpoint,
  oids: readonly string[],
  hashLength: 20 | 32,
  signal?: AbortSignal,
): Promise<TransferResult> {
  const result: TransferResult = {
    linkedPacks: 0,
    linkedLoose: 0,
    streamedObjects: 0,
    copiedBytes: 0,
  };
  let wanted = new Set(await missingObjects(to, [...new Set(oids)], signal));
  if (wanted.size === 0) return result;
  const sizes = await objectDiskSizes(from, [...wanted], signal);
  let linkable = sameDevice(from.objectsDir, to.objectsDir);
  // Adopt whole packs only on one filesystem: a cross-device copy of a pack
  // with foreign objects would cost more than streaming just the wanted ones.
  const packDir = join(from.objectsDir, "pack");
  if (linkable && existsSync(packDir)) {
    mkdirSync(join(to.objectsDir, "pack"), { recursive: true });
    for (const name of readdirSync(packDir)) {
      if (!name.endsWith(".idx")) continue;
      const idx = join(packDir, name);
      const pack = idx.slice(0, -4) + ".pack";
      if (!existsSync(pack)) continue;
      // A pack holding more objects than are wanted can never be adopted whole.
      const count = packIndexObjectCount(idx);
      if (count === 0 || count > wanted.size) continue;
      const members = packIndexObjectIds(idx, hashLength);
      if (!members.every((oid) => wanted.has(oid))) continue;
      const packTarget = join(to.objectsDir, "pack", name.slice(0, -4) + ".pack");
      if (!tryLink(pack, packTarget)) {
        linkable = false;
        break;
      }
      // The .idx makes a pack visible; without it the linked .pack is inert.
      if (!tryLink(idx, join(to.objectsDir, "pack", name))) {
        rmSync(packTarget, { force: true });
        linkable = false;
        break;
      }
      for (const oid of members) wanted.delete(oid);
      result.linkedPacks += 1;
    }
  }
  if (linkable) {
    for (const oid of [...wanted]) {
      const source = looseObjectPath(from.objectsDir, oid);
      if (!existsSync(source)) continue;
      mkdirSync(join(to.objectsDir, oid.slice(0, 2)), { recursive: true });
      if (!tryLink(source, looseObjectPath(to.objectsDir, oid))) break;
      wanted.delete(oid);
      result.linkedLoose += 1;
      if (result.linkedLoose % LINKS_PER_TURN === 0) {
        await nextTurn();
        throwIfCancelled(signal);
      }
    }
  }
  if (wanted.size > 0) {
    const required = [...wanted].reduce((sum, oid) => sum + (sizes.get(oid) ?? 0), 0);
    assertSpaceFor(to.objectsDir, required, "object copy");
    const staging = join(to.objectsDir, `tmp_claudexor-${randomUUID()}`);
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    // A scoped preparation's staging names its owner before any writer runs: the
    // store's prune keeps it while its writer is alive or unknown, across a
    // restart too (r11). A transfer outside a preparation scope writes no record
    // and keeps the store's age policy, as before.
    const marker = scopeMarkerOf(signal);
    const owner: StagingOwnerRecord | null = marker
      ? { schema: 1, intent: "index-pack", creator: selfOwner(), scope: { marker }, writer: null }
      : null;
    if (owner) writeStagingOwner(staging, owner);
    // Under way until this call returns: an operator's confirmation never takes it.
    const done = preparationUnderWay(staging);
    let failure: unknown;
    let writerRecordFault: unknown;
    try {
      const base = join(staging, "transfer");
      const sink = fileSink(`${base}.pack`);
      try {
        await gitObserved(
          from.cwd,
          [...STREAMING_THRESHOLD, "pack-objects", "--stdout", "-q", "--window=0", "--depth=0"],
          {
            env: from.env,
            input: `${[...wanted].join("\n")}\n`,
            stdout: sink,
            label: "pack-objects",
            signal,
          },
        );
      } finally {
        sink.end();
      }
      result.copiedBytes += sink.bytes();
      const indexed = await gitObserved(
        to.cwd,
        [...STREAMING_THRESHOLD, "index-pack", `${base}.pack`],
        {
          env: to.env,
          label: "index-pack",
          progress: () => statSafe(`${base}.idx`),
          signal,
          // index-pack writes the .idx here (the daemon itself writes the .pack).
          onCaptured: (pid, identity) => {
            if (!owner) return;
            try {
              writeStagingOwner(staging, {
                ...owner,
                writer: { pid, ...(identity ? { identity } : {}) },
              });
            } catch (fault) {
              writerRecordFault = fault;
            }
          },
        },
      );
      // The intent stays (an unlinked writer reads as unknown); the fault is not hidden.
      if (writerRecordFault !== undefined) throw writerRecordFault;
      const name = indexed.stdout.trim().split(/\s+/).pop() ?? "";
      if (!/^[0-9a-f]{40,64}$/.test(name)) {
        throw new GitOperationError("capture_failed", "index-pack returned no pack name");
      }
      mkdirSync(join(to.objectsDir, "pack"), { recursive: true });
      // The .idx makes a pack visible; it moves last.
      renameSync(`${base}.pack`, join(to.objectsDir, "pack", `pack-${name}.pack`));
      renameSync(`${base}.idx`, join(to.objectsDir, "pack", `pack-${name}.idx`));
      result.streamedObjects += wanted.size;
      wanted = new Set();
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // A stopped pack-objects or index-pack still running may still write here.
      const stop = unconfirmedTerminationOf(failure);
      if (stop && !stop.directExited) holdPreparationChild(staging, stop.directExit);
      try {
        removeAfterDirectGit(failure, () => rmSync(staging, { recursive: true, force: true }));
      } finally {
        done();
      }
    }
  }
  return result;
}

/** The watchdog probe of a growing pack index: awaited, never run on the thread (#688). */
async function statSafe(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}
