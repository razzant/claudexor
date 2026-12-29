import { join } from "node:path";
import type { GitObjectFormat } from "@claudexor/schema";
import { preflightCaptureSpace } from "./capture-objects.js";
import { repositoryObjectFormat } from "./git-result.js";
import { PreparationStopped, unconfirmedTerminationOf } from "./git-run.js";
import { stashCreate } from "./git-snapshot.js";
import {
  endPendingRoots,
  leaseObjectStore,
  repositoryEndpoint,
  retainInLeasedStore,
  writeRootRecord,
  type PendingRoots,
} from "./object-store.js";
import { alternates, sameDevice, type ObjectEndpoint } from "./object-transfer.js";

/*
 * Snapshots no ref of the user names (a live turn's before and after, an envelope's
 * dirty base): Git would keep their objects in the user's repository for good, since
 * nothing there ever removes them. They are written into the project object store
 * instead, content-addressed across runs and pruned with their owners.
 */

/** Who keeps such a snapshot: the project whose store takes it, and the paths of which
 * any one, while it exists, keeps it there (a run directory, an envelope's base). */
export interface SnapshotCustody {
  projectRoot: string;
  owners: readonly [string, ...string[]];
}

/** Git in a repository over its project store ({@link openOver}). */
export interface StoreOver {
  /** `env` writes into the store, `objectsDir` is the repository's own. */
  source: ObjectEndpoint;
  objectFormat: GitObjectFormat;
  /** The hold on `lease.store`. */
  lease: PendingRoots;
}

/**
 * Git's own maintenance never runs on the store. The store's configuration says so
 * (`gc.auto 0`), but a Git in the user's repository reads the user's: a partial clone
 * fetches a missing object on demand, and a fetch ends in `maintenance run --auto`, which
 * would drop from the store whatever no ref of the user reaches. The environment carries
 * it to the children Git starts, after the entries it already has.
 */
function noMaintenance(): Record<string, string> {
  const given = Number(process.env["GIT_CONFIG_COUNT"]) || 0;
  return {
    GIT_CONFIG_COUNT: String(given + 2),
    [`GIT_CONFIG_KEY_${given}`]: "gc.auto",
    [`GIT_CONFIG_VALUE_${given}`]: "0",
    [`GIT_CONFIG_KEY_${given + 1}`]: "maintenance.auto",
    [`GIT_CONFIG_VALUE_${given + 1}`]: "false",
  };
}

/**
 * Git in `repo` over the project store: whatever it writes enters the store, and the
 * repository's own database is a read-only alternate. Never the other way round: Git
 * writes no object it finds in an alternate, so a repository written over the store
 * would depend on it and break at the store's next prune. The store is leased, as for
 * everything that mounts it. `takesState`: the tree's dirty state will be written there.
 */
async function openOver(
  repo: string,
  projectRoot: string,
  takesState: boolean,
  signal?: AbortSignal,
): Promise<StoreOver> {
  const objectFormat = await repositoryObjectFormat(repo, undefined, signal);
  const own = await repositoryEndpoint(repo, signal);
  const lease = await leaseObjectStore(projectRoot, [], objectFormat, signal);
  const env = {
    ...own.env,
    ...noMaintenance(),
    GIT_OBJECT_DIRECTORY: join(lease.store, "objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates([own.objectsDir]),
  };
  try {
    // On a volume of its own the store may lack the room the repository's has: refused
    // before a write that would fill the disk the engine itself lives on.
    if (takesState && !sameDevice(own.objectsDir, lease.store))
      await preflightCaptureSpace(repo, lease.store, own.env, signal);
    return { source: { ...own, env }, objectFormat, lease };
  } catch (error) {
    endPendingRoots(lease);
    throw error;
  }
}

/**
 * Run `body` over the project store, for what reads a snapshot: it is in the store, or in
 * the repository itself (one an earlier release wrote, or one made while the store could not
 * be opened). A `body` that also writes the tree's state on the way (a revert) brings
 * `otherwise`: what runs instead, once, when the store cannot be opened or lacks the room.
 */
export async function overProjectStore<T>(
  repo: string,
  projectRoot: string,
  body: (over: StoreOver) => Promise<T>,
  otherwise?: () => Promise<T>,
): Promise<T> {
  let over: StoreOver;
  try {
    over = await openOver(repo, projectRoot, otherwise !== undefined);
  } catch (error) {
    if (!otherwise || unconfirmedTerminationOf(error)) throw error;
    return otherwise();
  }
  try {
    return await body(over);
  } finally {
    endPendingRoots(over.lease);
  }
}

/** Such a snapshot. `stored`: in the project store; else that could not be opened for it and
 * the repository itself holds it. */
export interface StoredSnapshot {
  commit: string;
  stored: boolean;
}

/**
 * The dirty state of `repo` as a commit in the project store, null when it is clean (the
 * store is then not even opened). `keep` and `without`: as for {@link stashCreate}.
 * Everything the snapshot needs beyond its parent, the user's own commit, is in the store
 * when this returns, so it outlives a `git gc --prune=now` in the repository and is read
 * for as long as an owner exists.
 *
 * The place is chosen once, when the store is opened. One that cannot be (an unusable
 * store, no room, a prune that does not end) fails the snapshot with nothing written, or,
 * with `orRepository`, leaves it in the repository itself, a dangling commit as before: a
 * live turn does not fail for the store's sake. What fails from then on fails the snapshot,
 * wherever it is written. A second reading of the tree elsewhere would put the whole state
 * into the repository after all because one Git was slow, and could take in what the user
 * changed since the first.
 */
export async function storeSnapshot(
  repo: string,
  custody: SnapshotCustody,
  options: {
    keep?: readonly string[];
    without?: readonly string[];
    signal?: AbortSignal;
    orRepository?: boolean;
  } = {},
): Promise<StoredSnapshot | null> {
  const { keep = [], without = [], signal, orRepository } = options;
  const held: { over?: StoreOver } = {};
  const place = async (): Promise<Record<string, string>> => {
    try {
      held.over = await openOver(repo, custody.projectRoot, true, signal);
    } catch (error) {
      const ended = !(error instanceof PreparationStopped || unconfirmedTerminationOf(error));
      if (orRepository && ended) return {};
      throw error;
    }
    return held.over.source.env;
  };
  try {
    const commit = await stashCreate(repo, place, [], keep, signal, without);
    if (commit === null || !held.over) return commit === null ? null : { commit, stored: false };
    const { source, objectFormat, lease } = held.over;
    const [owner, ...others] = custody.owners;
    await retainInLeasedStore(lease.store, {
      source,
      roots: [commit],
      boundary: { commit: `${commit}^`, tree: `${commit}^^{tree}` },
      objectFormat,
      owner,
      signal,
    });
    for (const other of others) writeRootRecord(lease.store, other, [commit]);
    return { commit, stored: true };
  } finally {
    endPendingRoots(held.over?.lease);
  }
}
