/** A profile root can be aliased; entries below that root must stay in it. */
import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { canonicalIsolationLocator, normalizeThroughExistingAncestor } from "@claudexor/core";
import { claudexorOwnedRoot } from "@claudexor/util";

export function sessionEntry(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Resolve the store alias once, refuse links inside the session layout, and
 * allow a missing suffix so a destination can be checked before it exists. */
export function sessionPathInStore(store: string, path: string): string {
  const root = canonicalIsolationLocator(store, "Claude session store");
  const outside = (rel: string) => rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  const relativeToStore = relative(store, path);
  const configured = claudexorOwnedRoot();
  const fromConfigured = relative(configured, path);
  const canonicalParent = outside(fromConfigured)
    ? path
    : join(normalizeThroughExistingAncestor(configured), fromConfigured);
  const rel = outside(relativeToStore) ? relative(root, canonicalParent) : relativeToStore;
  if (!isAbsolute(path) || outside(rel))
    throw new Error(`Path outside Claude session store: ${path}`);
  let next = root;
  for (const name of rel ? rel.split(sep) : []) {
    next = join(next, name);
    if (sessionEntry(next)?.isSymbolicLink())
      throw new Error(`Linked entry inside Claude session store: ${next}`);
  }
  return next;
}

export interface StoreIdentity {
  path: string;
  dev: number;
  ino: number;
}

export function storeIdentity(store: string): StoreIdentity {
  const path = canonicalIsolationLocator(store, "Claude session store");
  const info = sessionEntry(path);
  if (!info?.isDirectory()) throw new Error(`No verified Claude session directory: ${path}`);
  return { path, dev: info.dev, ino: info.ino };
}

export function sameStore(a: StoreIdentity, b: StoreIdentity): boolean {
  // On remount st_dev can change under a canonical store path. The move
  // still separately checks transcript identity and hashes before effects.
  return a.ino === b.ino && (a.dev === b.dev || a.path === b.path);
}
