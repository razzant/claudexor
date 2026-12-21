import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnProcess, type ChildStdin } from "@claudexor/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "./args.js";
import { harnessCommand } from "./harness-command.js";
import * as installer from "./harness-installer.js";
import {
  MAINTENANCE_EVIDENCE_PREFIX,
  harnessInstallCommand,
  harnessMutationCommand,
} from "./harness-installer.js";
import { executable, result, vendorFixture } from "./test-support/vendor-program-fixture.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);
function capture() {
  let output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += chunk;
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return () => output;
}
describe("harness install/update CLI", () => {
  it.each(["--release-tested", "--target=local", "--target=remote"])(
    "dispatch refuses the retired installer flag %s before starting the installer",
    (flag) => {
      const install = vi.spyOn(installer, "harnessInstallCommand").mockResolvedValue(0);
      const output = capture();
      for (const mode of [["--dry-run"], ["--json", "--yes"]]) {
        const before = output().length;
        const args = parseArgs(["harness", "install", "codex", flag, ...mode]);
        expect(harnessCommand(args, true)).toBe(2);
        const error = JSON.parse(output().slice(before));
        expect(error).toMatchObject({
          ok: false,
          exitCode: 2,
          code: "invalid_argument",
          message: expect.stringContaining("retired"),
        });
        expect(error.message).toContain("harness install <id> --yes");
      }
      expect(install).not.toHaveBeenCalled();
    },
  );
  it.each(["previous", "baseline", "latest", "^1.0.0"])(
    "rejects a non-exact vendor-version value %s with the current spelling",
    async (version) => {
      const output = capture();
      expect(
        await harnessMutationCommand(
          parseArgs(["harness", "update", "codex", "--vendor-version", version, "--yes"]),
          true,
        ),
      ).toBe(2);
      expect(output()).toContain("--vendor-version <exact>");
    },
  );
  it("requires explicit authorization from a nonterminal caller", async () => {
    const output = capture();
    expect(
      await harnessMutationCommand(parseArgs(["harness", "update", "codex", "--json"]), true),
    ).toBe(2);
    expect(output()).toContain("--yes");
    const child = spawnSync(
      process.execPath,
      [resolve("packages/cli/dist/cli.js"), "harness", "update", "missing-fixture"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(child.status, child.stderr).toBe(2);
    expect(child.stdout).toBe("");
    expect(child.stderr).toContain("--yes");
  });
  it("installs missing through the vendor command and prints one full receipt", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    const output = capture();
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      executable(w.installed, "2.0.0");
      return result("Done");
    }) as typeof spawnSync;
    expect(
      await harnessInstallCommand(
        parseArgs(["harness", "install", "fixture", "--yes", "--json"]),
        true,
        w.options,
      ),
    ).toBe(0);
    expect(JSON.parse(output())).toMatchObject({
      ok: true,
      outcome: "changed",
      installationHome: w.home,
      before: { path: null },
      after: { path: w.installed, version: "2.0.0" },
      commands: [{ script: { sha256: expect.any(String) } }],
    });
  });
  it("install is idempotent when selected; Update still runs the selected verb", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    capture();
    executable(w.installed);
    const mutations: string[][] = [];
    w.options.spawn = ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
      if (args[0] === "--version") return spawnSync(bin, args, opts);
      mutations.push([bin, ...args]);
      return result("Already current");
    }) as typeof spawnSync;
    expect(
      await harnessInstallCommand(
        parseArgs(["harness", "install", "fixture", "--yes"]),
        true,
        w.options,
      ),
    ).toBe(0);
    expect(mutations).toEqual([]);
    expect(
      await harnessMutationCommand(
        parseArgs(["harness", "update", "fixture", "--yes"]),
        true,
        w.options,
      ),
    ).toBe(0);
    expect(mutations).toEqual([[w.installed, "update"]]);
  });
  it.each([false, true])(
    "shows why npm conversion failed beside a failed installer (json: %s)",
    async (json) => {
      const w = vendorFixture();
      roots.push(w.home);
      const prefix = join(w.home, ".claudexor/node");
      const pkg = join(prefix, "lib/node_modules/@fixture/harness");
      executable(join(pkg, "bin/fixture-harness"));
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({
          name: "@fixture/harness",
          bin: { "fixture-harness": "bin/fixture-harness" },
        }),
      );
      mkdirSync(join(prefix, "bin"), { recursive: true });
      symlinkSync(join(pkg, "bin/fixture-harness"), join(prefix, "bin/fixture-harness"));
      let errors = "";
      const output = capture();
      vi.mocked(process.stderr.write).mockImplementation((chunk) => {
        errors += chunk;
        return true;
      });
      w.options.spawn = ((
        bin: string,
        args: readonly string[] = [],
        opts: SpawnSyncOptions = {},
      ) =>
        args[0] === "--version"
          ? spawnSync(bin, args, opts)
          : result("No available upgrade found", 7)) as typeof spawnSync;
      const args = ["harness", "update", "fixture", "--yes", ...(json ? ["--json"] : [])];
      expect(await harnessMutationCommand(parseArgs(args), json, w.options)).toBe(7);
      const reason =
        "After the installer exited 7, npm copy conversion failed (conversion_verification_failed): Vendor installation did not produce a selected program with a version while the old npm launcher was masked; conversion removed nothing";
      if (json) {
        expect(JSON.parse(output())).toMatchObject({
          ok: false,
          exitCode: 7,
          problem: { code: "vendor_command_failed", message: "No available upgrade found" },
          limitations: expect.arrayContaining([reason]),
        });
        expect(errors).toBe("No available upgrade found\n");
      } else {
        const lines = output().trimEnd().split("\n");
        expect(lines.slice(-3)).toEqual([
          "No available upgrade found",
          reason,
          "No available upgrade found",
        ]);
      }
    },
  );
});

it.each(["ack", "refuse"])(
  "the CLI child waits for the second conversion acknowledgement (%s) and closes stdin",
  async (reply) => {
    const w = vendorFixture();
    roots.push(w.home);
    const entry = join(
      w.home,
      ".claudexor/node/lib/node_modules/@fixture/harness/bin/fixture-harness",
    );
    executable(entry);
    writeFileSync(
      join(dirname(dirname(entry)), "package.json"),
      JSON.stringify({
        name: "@fixture/harness",
        bin: { "fixture-harness": "bin/fixture-harness" },
      }),
    );
    const launcher = join(w.home, ".claudexor/node/bin/fixture-harness");
    mkdirSync(dirname(launcher), { recursive: true });
    symlinkSync(entry, launcher);
    const script = join(w.home, "cli-fixture.mjs");
    const module = new URL("../dist/harness-installer.js", import.meta.url).href;
    const core = new URL("../../core/dist/index.js", import.meta.url).href;
    writeFileSync(
      script,
      String.raw`
import { harnessMutationCommand } from ${JSON.stringify(module)};
import { defineHarnessProgram } from ${JSON.stringify(core)};
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const options = ${JSON.stringify(w.options)};
defineHarnessProgram(options.program);
options.fetch = async () => new Response("#!/bin/sh\n# fixture installer\n");
options.spawn = (bin, args, opts) => {
  if (args[0] === "--version") return spawnSync(bin, args, opts);
  const version = bin === "/bin/sh" ? "2.0.0" : "3.4.5";
  const path = ${JSON.stringify(w.installed)};
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\necho " + version + "\n", { mode: 0o755 });
  return { status: 0, stdout: "Done", stderr: "" };
};
process.exitCode = await harnessMutationCommand({ _: ["harness", "update", "fixture"], flags: { yes: true, "vendor-version": "3.4.5" } }, true, options);
`,
    );
    const frames: Array<{ commands: unknown[] }> = [];
    let stdout = "";
    let input: ChildStdin | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    for await (const event of spawnProcess(process.execPath, [script], {
      env: { CLAUDEXOR_MAINTENANCE_PROTOCOL: "1" },
      keepStdinOpen: true,
      onSpawn: (io) => {
        input = io;
      },
      timeoutMs: 10_000,
      cancelKillDelayMs: 0,
    })) {
      if (event.type === "stderr" && event.line.startsWith(MAINTENANCE_EVIDENCE_PREFIX)) {
        frames.push(JSON.parse(event.line.slice(MAINTENANCE_EVIDENCE_PREFIX.length)));
        input!.write(frames.length === 1 ? "ack\n" : reply + "\n");
      } else if (event.type === "stdout") stdout += event.line;
      else if (event.type === "exit") exit = event;
    }
    expect(frames.map((frame) => frame.commands.length)).toEqual([1, 2]);
    expect(exit).toMatchObject({ code: reply === "ack" ? 0 : 1, signal: null });
    const receipt = JSON.parse(stdout);
    expect(receipt.commands).toMatchObject([{ binary: "/bin/sh" }, { binary: w.installed }]);
    if (reply === "ack") {
      expect(receipt).toMatchObject({ ok: true, after: { path: w.installed, version: "3.4.5" } });
    } else {
      expect(receipt).toMatchObject({
        ok: false,
        problem: { message: expect.stringContaining("did not acknowledge") },
      });
      const version = spawnSync(w.installed, ["--version"], { encoding: "utf8", timeout: 10_000 });
      expect(version.status, version.stderr).toBe(0);
      expect(version.stdout.trim()).toBe("2.0.0");
      expect(existsSync(launcher)).toBe(true);
    }
  },
);
