import { lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, resolve } from "node:path";
import type { RootAuthorityFloor } from "@claudexor/schema";
import { errorCode, userConfigDir } from "@claudexor/util";
import { ROOT_AUTHORITY_EPOCH, readRootAuthority } from "./root-authority.js";
import { canonicalDefaultSocketPath, daemonDir } from "./token.js";
import { writerLeaseAnchorPath } from "./writer-lease.js";

const UNSAFE: RootAuthorityFloor = { status: "unreadable", reason: "unsafe_path" };

/**
 * The data root's recorded serving floor as the barrier record states it,
 * read without a daemon (`claudexor daemon floor`), in the schema's answer
 * shape. Read the barrier record at the canonical default writer address of the
 * configured data root (`CLAUDEXOR_CONFIG_DIR`, else the default root), the
 * address the daemon itself uses whatever `CLAUDEXOR_DAEMON_SOCK` says. Every
 * filesystem call is a stat, a realpath or the marker read: nothing is created,
 * no lease is claimed or inspected, and no record is migrated or advanced. The
 * root, the daemon directory and the barrier directory must each be a real
 * directory owned by this user (POSIX), the root also canonical, as the daemon
 * requires; anything else is `unsafe_path`. A missing root is `data_root_absent`
 * only when its nearest existing ancestor resolves to a directory: a dangling
 * link or an unreadable ancestor proves nothing about the root.
 */
export function inspectRootAuthorityFloor(
  platform: NodeJS.Platform = process.platform,
): RootAuthorityFloor {
  const root = resolve(userConfigDir());
  const daemon = resolve(daemonDir());
  const anchor = writerLeaseAnchorPath(canonicalDefaultSocketPath(platform));
  if (dirname(daemon) !== root || resolve(dirname(anchor)) !== daemon) return UNSAFE;
  const rootFact = directoryAt(root, true);
  if (rootFact === "absent") {
    return absenceProven(root) ? { status: "none_recorded", reason: "data_root_absent" } : UNSAFE;
  }
  if (rootFact === "unsafe") return UNSAFE;
  for (const directory of [daemon, anchor]) {
    const fact = directoryAt(directory, false);
    if (fact === "absent") return { status: "none_recorded", reason: "marker_absent" };
    if (fact === "unsafe") return UNSAFE;
  }
  const barrier = readRootAuthority(anchor);
  if (barrier.status === "absent") return { status: "none_recorded", reason: "marker_absent" };
  if (barrier.status === "invalid") {
    return { status: "unreadable", reason: "invalid_marker", detail: barrier.reason };
  }
  const { epoch, state, floor } = barrier.record;
  if (epoch !== ROOT_AUTHORITY_EPOCH) {
    return { status: "unreadable", reason: "unsupported_epoch", recordedEpoch: epoch };
  }
  if (state === "served") {
    return floor === undefined
      ? { status: "unreadable", reason: "served_without_floor" }
      : { status: "recorded", floor, epoch };
  }
  return floor === undefined
    ? { status: "none_recorded", reason: "vacant" }
    : { status: "unreadable", reason: "vacant_with_floor" };
}

/** One component of the chain, by lstat: its parent is already a proven real
 * directory, so ENOENT here is affirmative absence. */
function directoryAt(path: string, canonical: boolean): "directory" | "absent" | "unsafe" {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    return errorCode(error) === "ENOENT" ? "absent" : "unsafe";
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return "unsafe";
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return "unsafe";
  if (!canonical) return "directory";
  try {
    return realpathSync.native(path) === path ? "directory" : "unsafe";
  } catch {
    return "unsafe";
  }
}

function absenceProven(path: string): boolean {
  let parent = dirname(path);
  for (let child = path; parent !== child; child = parent, parent = dirname(parent)) {
    try {
      lstatSync(parent);
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      return false;
    }
    try {
      return statSync(parent).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}
