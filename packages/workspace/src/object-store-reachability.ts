import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { gitObserved } from "./git-observed.js";
import { packIndexObjectIds, type ObjectEndpoint } from "./object-transfer.js";

export interface ObjectStorePrune {
  freedBytes: number;
  /** The pass deleted nothing, or stopped early. */
  yielded: boolean;
  /** It yielded because it could not tell what is still in use. Another import is not that;
   * a damaged object is, and then every later pass yields as well. */
  unread?: true;
}

/** Only roots and objects Git says it visited. Never probe the (often far more numerous)
 * missing blobs. A failed lookup can still exit zero, even at the roots. */
async function inspect(store: ObjectEndpoint, ids: readonly string[]) {
  const missing = new Set<string>();
  const trees: string[] = [];
  if (ids.length === 0) return { missing, trees };
  const checked = await gitObserved(
    store.cwd,
    ["cat-file", "--buffer", "--batch-check=%(objectname) %(objecttype)"],
    { env: store.env, input: `${ids.join("\n")}\n`, label: "cat-file --batch-check" },
  );
  const lines = checked.stdout.trimEnd().split("\n");
  if (checked.stderr || lines.length !== ids.length) return null;
  for (const [i, line] of lines.entries()) {
    const [oid, type] = line.split(" ");
    if (!oid || oid !== ids[i]) return null;
    if (type === "missing") missing.add(oid);
    else if (type === "tree") trees.push(oid);
    else if (type !== "commit" && type !== "blob" && type !== "tag") return null;
  }
  return { missing, trees };
}

/**
 * What `roots` reach within the project object store, for its prune; null when that cannot be
 * told now, and then nothing may be taken for garbage (#916).
 *
 * An explicit gap may be in the store. Git can also list a tree as present while
 * silently skipping its children, with no gap or diagnostic at all.
 */
export async function liveObjects(
  store: ObjectEndpoint,
  roots: readonly string[],
  hashLength: 20 | 32,
): Promise<Set<string> | null> {
  const local = { ...store, env: { ...store.env, GIT_NO_LAZY_FETCH: "1" } };
  const checked = await inspect(local, roots);
  const missed = checked?.missing ?? new Set<string>();
  const starts = checked ? roots.filter((oid) => !missed.has(oid)) : [];
  // On stdin: a busy project's roots outgrow a command line (32K characters on Windows).
  const walk = starts.length
    ? await gitObserved(
        store.cwd,
        ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", "--stdin"],
        { env: local.env, input: `${starts.join("\n")}\n`, label: "rev-list reachable" },
      )
    : null;
  const live = new Set<string>();
  for (const line of walk?.stdout.split("\n") ?? [])
    if (line.startsWith("?")) missed.add(line.slice(1));
    else if (line) live.add(line);
  // Surface malformed indexes before the sweep, even without a gap or after a failed read.
  if ((await mayHoldAny(store.objectsDir, missed, hashLength)) || !checked || walk?.stderr)
    return null;
  if (!starts.every((oid) => live.has(oid))) return null;
  const tips = new Set(starts);
  const interior = await inspect(
    local,
    [...live].filter((oid) => !tips.has(oid)),
  );
  if (!interior || interior.missing.size) return null;
  const trees = checked.trees.concat(interior.trees);
  const covered = (oid: string) => live.has(oid) || missed.has(oid);
  return (await treesCovered(local, trees, hashLength, covered)) ? live : null;
}

/** Diff each tree against the empty tree, non-recursively. This reads each directory once,
 * never opens a blob and needs no parser for binary trees or path names. Git prints a pair
 * header even for an empty diff. A skipped pair or an unaccounted child voids the walk. */
async function treesCovered(
  store: ObjectEndpoint,
  trees: string[],
  hashLength: 20 | 32,
  covered: (oid: string) => boolean,
): Promise<boolean> {
  if (!trees.length) return true;
  const empty = createHash(hashLength === 20 ? "sha1" : "sha256")
    .update("tree 0\0")
    .digest("hex");
  const pairs = trees.map((oid) => `${empty} ${oid}`);
  let index = 0;
  let complete = true;
  let carry = "";
  const diff = await gitObserved(
    store.cwd,
    ["diff-tree", "--stdin", "--raw", "--no-renames", "--no-abbrev", "--no-color"],
    {
      env: store.env,
      input: `${pairs.join("\n")}\n`,
      label: "diff-tree reachable",
      stdout: {
        write(chunk) {
          const lines = (carry + chunk.toString("latin1")).split("\n");
          carry = lines.pop()!;
          for (const line of lines) {
            if (line === pairs[index]) index++;
            else {
              // --raw quotes newlines in names. A gitlink belongs to the submodule.
              const entry = /^:000000 ([0-7]{6}) 0+ ([0-9a-f]+) A\t/.exec(line);
              if (!entry || (entry[1] !== "160000" && !covered(entry[2]!))) complete = false;
            }
          }
        },
        end: () => "",
      },
    },
  );
  return !diff.stderr && complete && !carry && index === pairs.length;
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
  try {
    const names = readdirSync(objectsDir);
    const packDir = join(objectsDir, "pack");
    const packed = new Set(names.includes("pack") ? readdirSync(packDir) : []);
    let held = false;
    for (const name of packed) {
      // An index without its pack, as an interrupted removePack leaves it, holds nothing.
      if (!name.endsWith(".idx") || !packed.has(`${name.slice(0, -4)}.pack`)) continue;
      const members = packIndexObjectIds(join(packDir, name), hashLength, true);
      if (members.some((oid) => oids.has(oid))) held = true;
      await nextTurn();
    }
    if (held || !oids.size) return held;
    const fans = new Set<string>();
    for (const oid of oids) fans.add(oid.slice(0, 2));
    for (const fan of names.filter((name) => fans.has(name))) {
      if (readdirSync(join(objectsDir, fan)).some((rest) => oids.has(fan + rest))) return true;
      await nextTurn();
    }
    return false;
  } catch (error) {
    // Only a failed system call carries an errno.
    if ((error as NodeJS.ErrnoException).errno === undefined) throw error;
    return true;
  }
}
