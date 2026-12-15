import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import type { RootAuthorityFloor } from "@claudexor/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectRootAuthorityFloor } from "./root-authority-floor.js";
import { canonicalDefaultSocketPath, daemonDir } from "./token.js";
import { ROOT_AUTHORITY_MARKER_FILE, writerLeaseAnchorPath } from "./writer-lease.js";

// `claudexor daemon floor`: the barrier record of a synthetic data root, read
// without a daemon. Every root here is this test's own temporary directory.

const temps: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const SERVED = { schemaVersion: 2, epoch: 2, state: "served", floor: "7.4.1" };
const RECORDED: RootAuthorityFloor = { status: "recorded", floor: "7.4.1", epoch: 2 };
const UNSAFE: RootAuthorityFloor = { status: "unreadable", reason: "unsafe_path" };
const NO_MARKER: RootAuthorityFloor = { status: "none_recorded", reason: "marker_absent" };

/** A fresh canonical area whose `root` (not created) is the data root. A
 * socket override points elsewhere: it must never move the barrier address. */
function area(): { base: string; root: string } {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-floor-")));
  temps.push(base);
  const root = join(base, "root");
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
  vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", join(base, "elsewhere.sock"));
  return { base, root };
}

function barrier(platform: NodeJS.Platform = process.platform): string {
  const anchor = writerLeaseAnchorPath(canonicalDefaultSocketPath(platform));
  mkdirSync(anchor, { recursive: true, mode: 0o700 });
  return anchor;
}

function marker(anchor: string, record: unknown): void {
  const text = typeof record === "string" ? record : `${JSON.stringify(record)}\n`;
  writeFileSync(join(anchor, ROOT_AUTHORITY_MARKER_FILE), text, { mode: 0o600 });
}

/** Every entry with its type, mode, size, content digest, mtime and ctime. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string): void => {
    const stat = lstatSync(path);
    const facts = `${stat.mode.toString(8)} ${stat.size} ${stat.mtimeMs} ${stat.ctimeMs}`;
    const key = relative(dir, path) || ".";
    if (stat.isDirectory()) {
      out[key] = `dir ${facts}`;
      for (const name of readdirSync(path).sort()) walk(join(path, name));
    } else if (stat.isFile()) {
      const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
      out[key] = `file ${facts} ${digest}`;
    } else {
      out[key] = `other ${facts}`;
    }
  };
  walk(dir);
  return out;
}

describe("claudexor daemon floor: the recorded barrier, read without a daemon", () => {
  it("answers each record the barrier can hold, and refuses inconsistent ones", () => {
    area();
    const anchor = barrier();
    const cases: Array<[unknown, RootAuthorityFloor]> = [
      [SERVED, RECORDED],
      [
        { schemaVersion: 2, epoch: 2, state: "vacant" },
        { status: "none_recorded", reason: "vacant" },
      ],
      [
        { schemaVersion: 2, epoch: 2, state: "served" },
        { status: "unreadable", reason: "served_without_floor" },
      ],
      [
        { schemaVersion: 2, epoch: 2, state: "vacant", floor: "7.4.1" },
        { status: "unreadable", reason: "vacant_with_floor" },
      ],
      [
        { schemaVersion: 2, epoch: 3, state: "served", floor: "9.0.0" },
        { status: "unreadable", reason: "unsupported_epoch", recordedEpoch: 3 },
      ],
      [
        { schemaVersion: 2, epoch: 1, state: "vacant" },
        { status: "unreadable", reason: "unsupported_epoch", recordedEpoch: 1 },
      ],
      [
        "{not json",
        { status: "unreadable", reason: "invalid_marker", detail: "marker is not valid JSON" },
      ],
      [
        { ...SERVED, floor: "7.4" },
        {
          status: "unreadable",
          reason: "invalid_marker",
          detail: "marker floor is not an x.y.z semver",
        },
      ],
    ];
    for (const [record, answer] of cases) {
      marker(anchor, record);
      expect(inspectRootAuthorityFloor(), JSON.stringify(record)).toEqual(answer);
    }
  });

  it("records nothing until each directory of the address and the marker exist", () => {
    const { root } = area();
    expect(inspectRootAuthorityFloor()).toEqual({
      status: "none_recorded",
      reason: "data_root_absent",
    });
    mkdirSync(root, { mode: 0o700 });
    expect(inspectRootAuthorityFloor()).toEqual(NO_MARKER);
    mkdirSync(daemonDir(), { mode: 0o700 });
    expect(inspectRootAuthorityFloor()).toEqual(NO_MARKER);
    // A pre-barrier flat owner record names no floor.
    writeFileSync(join(barrier(), "owner.json"), JSON.stringify({ pid: 1 }), { mode: 0o600 });
    expect(inspectRootAuthorityFloor()).toEqual(NO_MARKER);
  });

  it("reads only the canonical address, never the socket override's", () => {
    const { base, root } = area();
    mkdirSync(join(root, "daemon"), { recursive: true, mode: 0o700 });
    const decoy = `${join(base, "elsewhere.sock")}.writer`;
    mkdirSync(decoy, { mode: 0o700 });
    marker(decoy, SERVED);
    expect(inspectRootAuthorityFloor()).toEqual(NO_MARKER);
  });

  it("derives the Windows named-pipe address from the data root alone", () => {
    area();
    const anchor = barrier("win32");
    expect(basename(anchor)).toMatch(/^claudexord-[0-9a-f]{16}\.writer$/);
    marker(anchor, SERVED);
    expect(inspectRootAuthorityFloor("win32")).toEqual(RECORDED);
    expect(inspectRootAuthorityFloor("linux")).toEqual(NO_MARKER);
  });

  // Junctions need no privilege on Windows and are directory symlinks elsewhere,
  // so these address checks run natively on every platform.
  it("refuses junctions and non-directories anywhere on the address, as the daemon does", () => {
    const { base, root } = area();
    const anchor = barrier();
    marker(anchor, SERVED);
    const alias = join(base, "alias");
    symlinkSync(root, alias, "junction");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", alias);
    expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    expect(inspectRootAuthorityFloor()).toEqual(RECORDED);
    // The barrier directory replaced by a junction to a real barrier, then a file.
    const moved = join(base, "moved-barrier");
    mkdirSync(moved, { mode: 0o700 });
    marker(moved, SERVED);
    rmSync(anchor, { recursive: true });
    symlinkSync(moved, anchor, "junction");
    expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
    rmSync(anchor);
    writeFileSync(anchor, "", { mode: 0o600 });
    expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
    rmSync(anchor);
    mkdirSync(anchor, { mode: 0o700 });
    marker(anchor, SERVED);
    expect(inspectRootAuthorityFloor()).toEqual(RECORDED);
    // A daemon directory that is a junction is unsafe even when it leads to a barrier.
    const daemon = join(root, "daemon");
    const movedDaemon = join(base, "moved-daemon");
    mkdirSync(movedDaemon, { mode: 0o700 });
    rmSync(daemon, { recursive: true });
    symlinkSync(movedDaemon, daemon, "junction");
    expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
  });

  it("tells a dangling junction or a file above a missing root from real absence", () => {
    const { base } = area();
    const volume = join(base, "volume");
    symlinkSync(volume, join(base, "mount"), "junction");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(base, "mount", "cx"));
    expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
    // Once the junction resolves to a directory, the root's absence is proven.
    mkdirSync(volume, { mode: 0o700 });
    expect(inspectRootAuthorityFloor()).toEqual({
      status: "none_recorded",
      reason: "data_root_absent",
    });
    // A file where a directory must be is a fault, never absence.
    writeFileSync(join(base, "plain"), "x");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(base, "plain", "cx"));
    expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
  });

  // POSIX-only fixtures: a file symlink (a Windows privilege) and permission bits.
  it.skipIf(process.platform === "win32")(
    "refuses a marker that is a link, through the barrier reader",
    () => {
      const { base } = area();
      const anchor = barrier();
      const moved = join(base, "moved-barrier");
      mkdirSync(moved, { mode: 0o700 });
      marker(moved, SERVED);
      symlinkSync(
        join(moved, ROOT_AUTHORITY_MARKER_FILE),
        join(anchor, ROOT_AUTHORITY_MARKER_FILE),
      );
      expect(inspectRootAuthorityFloor()).toEqual({
        status: "unreadable",
        reason: "invalid_marker",
        detail: "marker is not a regular file",
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "tells an unreadable parent of a missing root from real absence",
    () => {
      const { base } = area();
      const locked = join(base, "locked");
      mkdirSync(locked, { mode: 0o700 });
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(locked, "cx"));
      chmodSync(locked, 0o000);
      try {
        expect(inspectRootAuthorityFloor()).toEqual(UNSAFE);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes the barrier reader's permission refusal through without a path",
    () => {
      area();
      const anchor = barrier();
      marker(anchor, SERVED);
      chmodSync(join(anchor, ROOT_AUTHORITY_MARKER_FILE), 0o644); // whatever the umask
      expect(inspectRootAuthorityFloor()).toEqual({
        status: "unreadable",
        reason: "invalid_marker",
        detail: "marker permissions are not private",
      });
    },
  );

  it("changes no entry, byte, mode or timestamp of a missing, corrupt or valid root", () => {
    const setups: Array<() => void> = [
      () => {},
      () => marker(barrier(), "{corrupt"),
      () => marker(barrier(), SERVED),
      () => marker(barrier("win32"), SERVED),
    ];
    for (const setup of setups) {
      const { base } = area();
      setup();
      const before = snapshot(base);
      inspectRootAuthorityFloor();
      inspectRootAuthorityFloor("win32");
      expect(snapshot(base)).toEqual(before);
    }
  });
});
