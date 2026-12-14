import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as daemonApi from "@claudexor/daemon";
import { DaemonFloorResponse } from "@claudexor/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "./args.js";
import { commandPositionalError } from "./command-scope.js";
import * as daemonLaunch from "./daemon-launch.js";
import { daemonCommand } from "./ops-commands.js";

// `claudexor daemon floor` over synthetic data roots in this test's own
// temporary directory: no daemon, token, lease or network is involved.

const temps: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function floor(json: boolean): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((value: string | Uint8Array) => {
    out.push(String(value));
    return true;
  }) as typeof process.stdout.write);
  try {
    const code = await daemonCommand(
      parseArgs(["daemon", "floor", ...(json ? ["--json"] : [])]),
      json,
    );
    return { code, out: out.join("") };
  } finally {
    vi.mocked(process.stdout.write).mockRestore();
  }
}

describe("claudexor daemon floor", () => {
  it("answers an externally owned missing root without a token, lease, launch or request", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-floor-cli-")));
    temps.push(base);
    const root = join(base, "root");
    vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "external");
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    const token = vi.spyOn(daemonApi, "readToken");
    const ensure = vi.spyOn(daemonApi, "ensureToken");
    const lease = vi.spyOn(daemonApi, "inspectDaemonWriterLease");
    const launch = vi.spyOn(daemonLaunch, "launchDetachedDaemon");
    const fetch = vi.spyOn(globalThis, "fetch");
    const json = await floor(true);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({
      ok: true,
      status: "none_recorded",
      reason: "data_root_absent",
    });
    expect(await floor(false)).toEqual({
      code: 0,
      out: "no floor recorded: the data root does not exist\n",
    });
    for (const spy of [token, ensure, lease, launch, fetch]) expect(spy).not.toHaveBeenCalled();
    expect(existsSync(root)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
  });

  it("prints the recorded floor, and an unreadable record, without naming a path", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-floor-cli-")));
    temps.push(base);
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(base, "root"));
    vi.stubEnv("CLAUDEXOR_DAEMON_SOCK", join(base, "other.sock"));
    const anchor = daemonApi.writerLeaseAnchorPath(daemonApi.canonicalDefaultSocketPath());
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    const marker = join(anchor, daemonApi.ROOT_AUTHORITY_MARKER_FILE);
    writeFileSync(
      marker,
      `${JSON.stringify({ schemaVersion: 2, epoch: 2, state: "served", floor: "7.4.1" })}\n`,
      { mode: 0o600 },
    );
    const json = await floor(true);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual({
      ok: true,
      status: "recorded",
      floor: "7.4.1",
      epoch: 2,
    });
    expect(await floor(false)).toEqual({
      code: 0,
      out: "floor recorded: 7.4.1 (writer epoch 2)\n",
    });
    writeFileSync(marker, "{corrupt");
    const unreadable = await floor(true);
    expect(JSON.parse(unreadable.out)).toEqual({
      ok: true,
      status: "unreadable",
      reason: "invalid_marker",
      detail: "marker is not valid JSON",
    });
    expect(await floor(false)).toEqual({
      code: 0,
      out: "floor unreadable: marker is not valid JSON\n",
    });
    expect(json.out + unreadable.out).not.toContain(base);
  });

  it("prints each answer in the schema's shape and key order, and refuses one outside it", async () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-floor-cli-")));
    temps.push(base);
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", join(base, "root"));
    const anchor = daemonApi.writerLeaseAnchorPath(daemonApi.canonicalDefaultSocketPath());
    mkdirSync(anchor, { recursive: true, mode: 0o700 });
    const marker = join(anchor, daemonApi.ROOT_AUTHORITY_MARKER_FILE);
    const record = (value: object) => `${JSON.stringify({ schemaVersion: 2, ...value })}\n`;
    const cases: Array<[string, object]> = [
      [
        record({ epoch: 2, state: "served", floor: "7.4.1" }),
        { ok: true, status: "recorded", floor: "7.4.1", epoch: 2 },
      ],
      [
        record({ epoch: 2, state: "vacant" }),
        { ok: true, status: "none_recorded", reason: "vacant" },
      ],
      [
        "{not json",
        {
          ok: true,
          status: "unreadable",
          reason: "invalid_marker",
          detail: "marker is not valid JSON",
        },
      ],
      [
        record({ epoch: 3, state: "served", floor: "9.0.0" }),
        { ok: true, status: "unreadable", reason: "unsupported_epoch", recordedEpoch: 3 },
      ],
      [
        record({ epoch: 2, state: "served" }),
        { ok: true, status: "unreadable", reason: "served_without_floor" },
      ],
    ];
    for (const [text, expected] of cases) {
      writeFileSync(marker, text, { mode: 0o600 });
      const printed = await floor(true);
      expect(printed, text).toEqual({ code: 0, out: `${JSON.stringify(expected, null, 2)}\n` });
      expect(DaemonFloorResponse.parse(JSON.parse(printed.out))).toEqual(expected);
    }
    // An answer the contract does not admit fails before anything is printed.
    vi.spyOn(daemonApi, "inspectRootAuthorityFloor").mockReturnValue({
      status: "recorded",
      floor: "7.4.1",
      epoch: 2,
      path: base,
    } as never);
    const writes = vi.spyOn(process.stdout, "write");
    for (const json of [true, false]) {
      await expect(
        daemonCommand(parseArgs(["daemon", "floor", ...(json ? ["--json"] : [])]), json),
      ).rejects.toThrow();
    }
    expect(writes).not.toHaveBeenCalled();
  });

  it("is a daemon subcommand of its own, taking no operand", () => {
    expect(commandPositionalError("daemon", ["floor"])).toBeNull();
    expect(commandPositionalError("daemon", ["floor", "extra"])).toContain(
      "invalid positional arguments",
    );
  });
});
