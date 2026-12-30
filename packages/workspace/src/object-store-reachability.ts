import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { gitObserved } from "./git-observed.js";
import { missingObjects, packIndexObjectIds, type ObjectEndpoint } from "./object-transfer.js";

/**
 * What `roots` reach within the project object store, for its prune; null when that cannot be
 * told now, and then nothing may be taken for garbage (#916).
 *
 * Git reports as missing both what only the user's repository holds (a capture stores just what
 * it changed) and what it failed to read, and it lists nothing below either. So each object it
 * missed is looked for in the store's own files: one found there means the walk fell short.
 */
export async function liveObjects(
  store: ObjectEndpoint,
  roots: readonly string[],
  hashLength: 20 | 32,
): Promise<Set<string> | null> {
  const live = new Set<string>();
  // The roots come first: rev-list cannot start from a missing object.
  const missed = new Set(await missingObjects(store, roots));
  const starts = roots.filter((oid) => !missed.has(oid));
  let failedRead = false;
  if (starts.length > 0) {
    // On stdin: a busy project's roots outgrow a command line (32K characters on Windows).
    const walk = await gitObserved(
      store.cwd,
      ["rev-list", "--objects", "--no-walk", "--missing=print", "--stdin"],
      { env: store.env, input: `${starts.join("\n")}\n`, label: "rev-list reachable" },
    );
    for (const line of walk.stdout.split("\n"))
      if (line.startsWith("?")) missed.add(line.slice(1).trim());
      else if (line) live.add(line.split(" ")[0]!);
    // A tree that is there but does not open is listed like any other, without what is below
    // it, and Git still exits 0: only its error tells.
    failedRead = /^error: /m.test(walk.stderr);
  }
  if (missed.size === 0 && !failedRead) return live;
  // After a failed read too: a malformed index must fail the pass, not make every pass yield.
  const held = await mayHoldAny(store.objectsDir, missed, hashLength);
  return held || failedRead ? null : live;
}

/**
 * Whether the store holds one of `oids`, or may: a directory or an index that cannot be read
 * rules nothing out. Each is read once however many ids there are, with a turn of the event
 * loop after it. A malformed index is thrown, since no later pass could read it either.
 */
async function mayHoldAny(
  objectsDir: string,
  oids: ReadonlySet<string>,
  hashLength: 20 | 32,
): Promise<boolean> {
  const fans = new Set([...oids].map((oid) => oid.slice(0, 2)));
  try {
    const names = readdirSync(objectsDir);
    for (const fan of names.filter((name) => fans.has(name))) {
      if (readdirSync(join(objectsDir, fan)).some((rest) => oids.has(fan + rest))) return true;
      await nextTurn();
    }
    const packDir = join(objectsDir, "pack");
    const packed = new Set(names.includes("pack") ? readdirSync(packDir) : []);
    for (const name of packed) {
      // An index without its pack, as an interrupted removePack leaves it, holds nothing.
      if (!name.endsWith(".idx") || !packed.has(`${name.slice(0, -4)}.pack`)) continue;
      if (packIndexObjectIds(join(packDir, name), hashLength).some((oid) => oids.has(oid)))
        return true;
      await nextTurn();
    }
    return false;
  } catch (error) {
    // Only a failed system call carries an errno.
    if ((error as NodeJS.ErrnoException).errno === undefined) throw error;
    return true;
  }
}
