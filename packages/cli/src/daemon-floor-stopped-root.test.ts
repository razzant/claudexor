/**
 * `claudexor daemon floor` from the BUILT CLI (`dist/cli.js`, so build first)
 * against a data root a runtime served and then left stopped: the product's own
 * barrier writer acquires the root, records its floor and releases its claim,
 * as a clean stop leaves it (#820). The query must launch nothing and change no
 * entry of that root. Every path is this test's own temporary directory, and no
 * link, process identity helper or permission setting is involved.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  acquireRootAuthority,
  canonicalDefaultSocketPath,
  readRootAuthority,
  writerLeaseAnchorPath,
} from "@claudexor/daemon";
import { afterEach, expect, it, vi } from "vitest";

const CLI = resolve(import.meta.dirname, "../dist/cli.js");
const temps: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

type IdentityReader = NonNullable<Parameters<typeof acquireRootAuthority>[0]["identity"]>;

/** This process as the writer, answered without the platform's identity helper. */
function selfIdentity(): IdentityReader {
  const platform =
    process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin";
  const source =
    platform === "win32"
      ? "win32_process_times"
      : platform === "linux"
        ? "procfs_stat"
        : "proc_pidinfo";
  const self = {
    status: "known",
    pid: process.pid,
    platform,
    source,
    startToken: { win32: "win32:1", linux: "linux:1", darwin: "darwin:1:000001" }[platform],
    processGroupId: process.pid,
  } as const;
  return {
    self: () => self,
    read: (pid: number) =>
      pid === process.pid ? self : { status: "missing", pid, platform: process.platform },
  };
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
    } else {
      const digest = stat.isFile()
        ? createHash("sha256").update(readFileSync(path)).digest("hex")
        : "";
      out[key] = `${stat.isFile() ? "file" : "other"} ${facts} ${digest}`;
    }
  };
  walk(dir);
  return out;
}

it("reads a served and stopped root's floor from the built CLI and changes nothing", () => {
  expect(existsSync(CLI), `build the CLI before this test: ${CLI}`).toBe(true);
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-floor-stopped-")));
  temps.push(base);
  const root = join(base, "root");
  const home = join(base, "home");
  const temp = join(base, "tmp");
  // The daemon directory exists before a daemon claims its root, private as the daemon makes it.
  for (const dir of [join(root, "daemon"), home, temp])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The writer addresses the root as the CLI will: by CLAUDEXOR_CONFIG_DIR alone.
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
  vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", undefined);
  const socketPath = canonicalDefaultSocketPath();
  const grant = acquireRootAuthority({ socketPath, version: "7.4.1", identity: selfIdentity() });
  grant.advanceFloor();
  grant.release();
  const anchor = writerLeaseAnchorPath(socketPath);
  expect(readRootAuthority(anchor)).toMatchObject({
    status: "valid",
    record: { state: "served", floor: "7.4.1" },
  });
  expect(existsSync(join(anchor, "active.writer"))).toBe(false);
  const before = snapshot(base);

  // Only this test's folders and the OS facts Windows needs to start Node.
  const os = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT"].includes(key.toUpperCase()),
    ),
  );
  const env: NodeJS.ProcessEnv = {
    ...os,
    PATH: process.platform === "win32" ? join(os.SystemRoot ?? "C:\\Windows", "System32") : "",
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    CLAUDEXOR_CONFIG_DIR: root,
  };
  const floor = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "daemon", "floor", ...args], {
      cwd: base,
      env,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
  const json = floor("--json");
  expect([json.status, json.stderr]).toEqual([0, ""]);
  expect(json.stdout).toBe(
    `${JSON.stringify({ ok: true, status: "recorded", floor: "7.4.1", epoch: 2 }, null, 2)}\n`,
  );
  const text = floor();
  expect([text.status, text.stderr, text.stdout]).toEqual([
    0,
    "",
    "floor recorded: 7.4.1 (writer epoch 2)\n",
  ]);
  // No daemon, lease, token, log or other entry appeared, and no byte or time changed.
  expect(snapshot(base)).toEqual(before);
});
