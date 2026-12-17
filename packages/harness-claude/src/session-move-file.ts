/** File and byte proofs for Claude transcript custody. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import type { FileProof } from "./session-move-record.js";
import { sessionEntry as entry } from "./session-store-path.js";

export function sameFile(a: Stats, b: Stats | null): boolean {
  return b?.isFile() === true && a.dev === b.dev && a.ino === b.ino;
}

/** Bounded memory even when a conversation has a large transcript or result file. */
export function fingerprint(path: string, length?: number) {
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

export type Fingerprint = ReturnType<typeof fingerprint>;
function sameBytes(a: Fingerprint, b: Fingerprint): boolean {
  return a.file.size === b.file.size && a.hash === b.hash;
}

export function copyVerified(source: string, target: string): Fingerprint {
  const original = fingerprint(source);
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  const staged = fingerprint(target);
  if (!sameBytes(original, staged)) throw new Error(`Copy verification failed for ${target}`);
  return staged;
}

/** Relative names, physical identities and bytes of only the files we staged.
 * Identical content alone cannot distinguish a new B file from our original. */
export function sidecarProof(target: string, source?: string): string {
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

export function retireSidecars(backup: string, target: string, kept: string[]): void {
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

export function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const proof = (f: Fingerprint): FileProof => ({
  dev: f.file.dev,
  ino: f.file.ino,
  size: f.file.size,
  hash: f.hash,
});
export const identical = (expected: FileProof, f: Fingerprint) =>
  expected.size === f.file.size && expected.hash === f.hash;
export const verifiedOwnedFile = (file: Fingerprint, expected: FileProof) =>
  file.file.ino === expected.ino && identical(expected, file);

/** Calls follow store/path verification. On a device renumbering only the
 * same inode with the recorded bytes is a recognized copy at this name. */
export function ownsPath(path: string, expected?: FileProof, file = entry(path)): boolean {
  return (
    !!expected &&
    !!file?.isFile() &&
    file.ino === expected.ino &&
    (file.dev === expected.dev || verifiedOwnedFile(fingerprint(path), expected))
  );
}
