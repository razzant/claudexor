import childProcess, { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defineHarnessProgram,
  programPath,
  programPlatform,
  normalizedHarnessPath,
  selectProgramEntry,
  selectProgramLauncher,
  prepareNativeProgram,
  observeHarnessProgram,
  invalidateProgramObservations,
} from "@claudexor/core";
import { HarnessRunSpec, type HarnessProgram } from "@claudexor/schema";
import { harnessPrograms } from "./harness-programs.js";
import { inspectHarness, runHarnessUpdate } from "./harness-maintenance.js";
import { newestSource, observeNewest } from "./harness-newest.js";
import {
  SCRIPT,
  executable,
  result,
  vendorFixture,
} from "./test-support/vendor-program-fixture.js";

const programs = harnessPrograms();
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);
/** Exactly the version question's argv: declared child-update arguments, then --version. */
const asksVersion = (program: HarnessProgram, args: readonly string[]) =>
  JSON.stringify(args) === JSON.stringify([...(program.childUpdateArgs ?? []), "--version"]);
function image(path: string) {
  const bytes = Buffer.alloc(512);
  bytes.write("MZ");
  bytes.writeUInt32LE(128, 60);
  bytes.write("PE\0\0", 128);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

describe("adapter vendor declarations", () => {
  it("derives all seven local programs, with no fixture stamps in install commands", () => {
    expect(programs.map((program) => program.id)).toEqual([
      "agy",
      "claude",
      "codex",
      "copilot",
      "cursor",
      "grok",
      "opencode",
    ]);
    expect(
      programs.filter((program) => program.legacyNpmPackage).map((program) => program.id),
    ).toEqual(["claude", "codex", "copilot", "opencode"]);
    for (const program of programs)
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const data = programPlatform(program, platform)!;
        expect(data.newest?.url).toMatch(/^https:\/\//);
        // OpenCode's V1 installer reads this published 1.x pointer first; it is one
        // HTTPS metadata read, never an npm install or process (see install below).
        if (program.id === "opencode")
          expect(data.newest?.url).toBe("https://registry.npmjs.org/opencode-ai/latest");
        else expect(data.newest?.url).not.toContain("npmjs");
        expect(data.update || data.reasons?.update).toBeTruthy();
        expect(data.install || data.reasons?.install).toBeTruthy();
        expect(
          data.exactVersion || data.reasons?.exactVersion || program.id === "opencode",
        ).toBeTruthy();
        expect(JSON.stringify(data.install ?? null)).not.toMatch(
          /npm|release-tested|vendor-cli-version/,
        );
      }
  });
  it("passes verified release-notes addresses through without inventing missing ones", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    const linked = programs
      .filter((program) => program.releaseNotesUrl)
      .map((program) => program.id);
    expect(linked).toEqual(["agy", "claude", "codex", "copilot", "opencode"]);
    for (const declared of programs) {
      if (declared.releaseNotesUrl)
        expect(new URL(declared.releaseNotesUrl).hostname).not.toBe("api.github.com");
      const program = {
        ...declared,
        overrideEnv: "ABSENT_FIXTURE_BIN",
        launchers: [{ name: "absent-fixture" }],
      };
      const row = await inspectHarness(program.id, { ...w.options, program });
      expect(row.releaseNotesUrl).toBe(program.releaseNotesUrl ?? null);
    }
  });
  it("previews available commands without fetching installers and compares the declared version scheme", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    const fetcher = vi.fn(async () => new Response("1.0.0"));
    const program = { ...w.program, versionScheme: "semver" as const };
    const options = { ...w.options, program, fetch: fetcher };
    const absent = await inspectHarness(program.id, options);
    expect(absent.actions.install.commands).toEqual([program.platforms.darwin!.install]);
    expect(absent.actions.update.commands).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    const path = join(w.home, ".vendor/bin/fixture-harness");
    executable(path, "2.0.0");
    const installed = await inspectHarness(program.id, {
      ...options,
      sourceEnv: { ...options.sourceEnv, FIXTURE_BIN: path },
      latest: true,
    });
    expect(installed.updateAvailable).toBe("no");
    expect(installed.actions.update.commands).toEqual([
      { kind: "exec", command: path, args: ["update"] },
    ]);
    expect(installed.actions.exactVersion.commands).toEqual([
      { kind: "exec", command: path, args: ["update", "--version", "{version}"] },
    ]);
  });
  it.each(["claude", "codex", "agy", "grok", "copilot"])(
    "executes the Windows %s vendor route and finds its installed launcher without restart",
    async (id) => {
      const w = vendorFixture();
      roots.push(w.home);
      const declared = programs.find((program) => program.id === id)!;
      const program = defineHarnessProgram({
        ...declared,
        launchers: [{ name: `fixture-${id}` }],
        overrideEnv: `FIXTURE_${id.toUpperCase()}_BIN`,
      });
      const sourceEnv = {
        HOME: w.home,
        LOCALAPPDATA: join(w.home, "Local"),
        PATH: join(w.home, "tools"),
        SystemRoot: join(w.home, "Windows"),
        OS: "Windows_NT",
        PROCESSOR_ARCHITECTURE: "AMD64",
        PROCESSOR_ARCHITEW6432: "AMD64",
        ProgramFiles: join(w.home, "Program Files"),
        ProgramData: join(w.home, "ProgramData"),
        PSModulePath: join(w.home, "Modules"),
        OPENAI_API_KEY: "synthetic-secret",
        CLAUDE_CONFIG_DIR: "unrelated-vendor-home",
        DYLD_LIBRARY_PATH: "bundle-libraries",
      };
      image(join(w.home, "tools/powershell.exe"));
      image(join(w.home, "tools/winget.exe"));
      const data = programPlatform(program, "win32")!;
      // Use the distinct vendor directory, including Codex and Antigravity's new Windows homes.
      const folder =
        id === "codex"
          ? "{localAppData}/Programs/OpenAI/Codex/bin"
          : id === "agy"
            ? "{localAppData}/agy/bin"
            : id === "copilot"
              ? "{localAppData}/GitHubCopilotCLI"
              : data.launcherDirs[0]!;
      const installed = join(programPath(folder, sourceEnv), `fixture-${id}.exe`);
      const invocations: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
      const fetcher = vi.fn(async () => new Response(SCRIPT));
      const options = {
        ...w.options,
        program,
        platform: "win32" as const,
        sourceEnv,
        fetch: fetcher,
        spawn: ((bin: string, args: readonly string[] = [], opts: SpawnSyncOptions = {}) => {
          if (asksVersion(program, args)) return result("fixture 1.2.3\n");
          invocations.push({ bin, args: [...args], env: opts.env! });
          if (id !== "copilot")
            expect(readFileSync(args[args.indexOf("-File") + 1]!, "utf8")).toBe(SCRIPT);
          image(installed);
          return result("Installed vendor copy");
        }) as typeof spawnSync,
      };
      expect((await inspectHarness(id, options)).selection.path).toBeNull();
      const receipt = await runHarnessUpdate(id, undefined, options);
      expect(receipt).toMatchObject({
        ok: true,
        outcome: "changed",
        after: { path: installed, version: "1.2.3" },
      });
      expect(invocations).toHaveLength(1);
      expect(invocations[0]!.bin).toMatch(id === "copilot" ? /^winget$/ : /powershell\.exe$/);
      expect(invocations[0]!.env).toMatchObject({
        HOME: w.home,
        USERPROFILE: w.home,
        LOCALAPPDATA: sourceEnv.LOCALAPPDATA,
        OS: "Windows_NT",
        PROCESSOR_ARCHITECTURE: "AMD64",
        PROCESSOR_ARCHITEW6432: "AMD64",
        PROGRAMFILES: sourceEnv.ProgramFiles,
        PROGRAMDATA: sourceEnv.ProgramData,
      });
      expect(invocations[0]!.env.PSMODULEPATH).toBeUndefined();
      expect(invocations[0]!.env.PSModulePath).toBeUndefined();
      expect(invocations[0]!.env.OPENAI_API_KEY).toBeUndefined();
      expect(invocations[0]!.env.CLAUDE_CONFIG_DIR).toBe(
        id === "claude" ? sourceEnv.CLAUDE_CONFIG_DIR : undefined,
      );
      expect(invocations[0]!.env.DYLD_LIBRARY_PATH).toBeUndefined();
      if (id === "copilot") {
        expect(invocations[0]!.args).toContain("GitHub.Copilot");
        expect(fetcher).not.toHaveBeenCalled();
      } else
        expect(receipt.commands[0]!.script?.url).toBe(
          data.install!.kind === "script" ? data.install!.url : null,
        );
    },
  );
  it("selects the Copilot MSI folder for inventory and native runs without discovery children", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    const program = programs.find((p) => p.id === "copilot")!;
    const installed = join(w.home, "Local/GitHubCopilotCLI/copilot.exe");
    const source = { HOME: w.home, LOCALAPPDATA: join(w.home, "Local"), PATH: "" };
    const environment = { ...source, PATH: normalizedHarnessPath(source, "/absent/node", "win32") };
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const sync = vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
      throw new Error("Discovery must not start a child");
    });
    const asyncSpawn = vi.spyOn(childProcess, "spawn").mockImplementation(() => {
      throw new Error("Discovery must not start a child");
    });
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      const spec = HarnessRunSpec.parse({
        session_id: "s",
        intent: "explain",
        prompt: "fixture",
        cwd: w.home,
      });
      const readRun = () =>
        prepareNativeProgram(
          program,
          selectProgramLauncher(program, source),
          spec,
          environment,
          true,
        );
      expect(selectProgramEntry(program, { sourceEnv: source }).observed.path).toBeNull();
      expect((await readRun()).evidence().path).toBeNull();
      image(installed);
      const row = selectProgramEntry(program, { sourceEnv: source }).observed;
      const run = await readRun();
      expect(row.path).toBe(installed);
      expect(run.bin).toBe(row.path);
      expect(run.evidence().path).toBe(row.path);
      run.observeVersion("1.0.109");
      for (let i = 0; i < 18; i++)
        expect(
          (await observeHarnessProgram(program, undefined, undefined, { environment })).program
            ?.path,
        ).toBe(installed);
      expect(sync).not.toHaveBeenCalled();
      expect(asyncSpawn).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      sync.mockRestore();
      asyncSpawn.mockRestore();
      invalidateProgramObservations(program.id);
    }
  });
  it.each([null, "ENOENT", "EACCES"])(
    "lets Windows launch an unclassified installer and reports its actual result (%s)",
    async (errorCode) => {
      const w = vendorFixture();
      roots.push(w.home);
      const program = {
        ...programs.find((p) => p.id === "copilot")!,
        overrideEnv: "ABSENT_COPILOT",
        launchers: [{ name: "missing-copilot-fixture" }],
      };
      const launches: string[] = [];
      const installed = `${w.installed}.exe`;
      const spawn = vi.fn((bin: string, args: readonly string[] = []) => {
        if (args[0] === "query") return result("", 1);
        if (asksVersion(program, args)) return result("copilot 1.0.109.");
        launches.push(bin);
        if (errorCode)
          return {
            ...result("", 1),
            status: null,
            error: Object.assign(new Error(`spawn ${bin} ${errorCode}`), { code: errorCode }),
          };
        image(installed);
        return result("Successfully installed");
      });
      const fetcher = vi.fn();
      const options = {
        ...w.options,
        program,
        platform: "win32" as const,
        sourceEnv: { ...w.options.sourceEnv, ABSENT_COPILOT: installed },
        spawn: spawn as unknown as typeof spawnSync,
        fetch: fetcher,
      };
      const row = await inspectHarness("copilot", options);
      expect(row.actions.install).toMatchObject({
        available: true,
        reason: null,
      });
      const receipt = await runHarnessUpdate("copilot", undefined, options);
      expect(receipt.commands).toHaveLength(1);
      expect(receipt.commands[0]!.binary).toBe("winget");
      if (errorCode === "ENOENT")
        expect(receipt).toMatchObject({
          ok: false,
          exitCode: null,
          mutation: "none",
          problem: {
            code: "program_action_unavailable",
            message:
              "winget is not available on this machine; install it before running this vendor command.",
          },
        });
      else if (errorCode)
        expect(receipt).toMatchObject({
          ok: false,
          problem: { code: "vendor_command_failed", message: "spawn winget EACCES" },
        });
      else
        expect(receipt).toMatchObject({ ok: true, after: { version: "1.0.109" }, problem: null });
      expect(fetcher).not.toHaveBeenCalled();
      expect(launches).toEqual(["winget"]);
    },
  );
  it("honors the vendor's custom Codex installation directory in execution and subsequent resolution", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    const declared = programs.find((program) => program.id === "codex")!;
    const program = defineHarnessProgram({
      ...declared,
      launchers: [{ name: "fixture-codex-custom" }],
      overrideEnv: "FIXTURE_CODEX_CUSTOM_BIN",
    });
    const folder = join(w.home, "custom/vendor/bin"),
      installed = join(folder, "fixture-codex-custom");
    const sourceEnv = {
      HOME: w.home,
      PATH: "",
      CODEX_HOME: join(w.home, "codex-state"),
      CODEX_INSTALL_DIR: folder,
    };
    const receipt = await runHarnessUpdate("codex", undefined, {
      ...w.options,
      program,
      sourceEnv,
      spawn: ((bin: string, args: readonly string[] = [], options: SpawnSyncOptions = {}) => {
        if (args[0] === "--version") return spawnSync(bin, args, options);
        expect(options.env).toMatchObject({
          HOME: w.home,
          CODEX_HOME: sourceEnv.CODEX_HOME,
          CODEX_INSTALL_DIR: folder,
          CODEX_NON_INTERACTIVE: "1",
        });
        executable(installed, "1.2.3");
        return result();
      }) as typeof spawnSync,
    });
    expect(receipt).toMatchObject({
      ok: true,
      outcome: "changed",
      after: { path: installed, version: "1.2.3" },
    });
  });
  it.each(programs.map((program) => program.id))(
    "asks %s for its version under its declared update controls and keeps its explicit Update without them",
    async (id) => {
      const w = vendorFixture();
      roots.push(w.home);
      const declared = programs.find((program) => program.id === id)!;
      // The real declarations, pinned: Copilot and Cursor take a switch, Agy and Grok a value.
      const controls: Record<string, { args: string[]; env: Record<string, string> }> = {
        copilot: { args: ["--no-auto-update"], env: {} },
        cursor: { args: ["--disable-auto-update"], env: {} },
        agy: { args: [], env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } },
        grok: { args: [], env: { GROK_DISABLE_AUTOUPDATER: "1" } },
      };
      const expected = controls[id] ?? { args: [], env: {} };
      expect(declared.childUpdateArgs ?? []).toEqual(expected.args);
      expect(declared.childUpdateEnv ?? {}).toEqual(expected.env);
      const overrideEnv = `CONTROLS_${id.toUpperCase()}_BIN`;
      const program = { ...declared, overrideEnv, launchers: [{ name: `controls-${id}` }] };
      const path = join(w.home, "custom", `controls-${id}`);
      const log = join(w.home, "asked.log");
      const keys = Object.keys(expected.env);
      const argv = [...expected.args, "--version"].join(" ");
      // Answers only the exact declared question under the declared values.
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(
        path,
        `#!/bin/sh
printf '%s|%s\\n' "$*" "${keys.map((key) => `${key}=\${${key}-unset}`).join(" ")}" >> '${log}'
[ "$*" = "${argv}" ] || exit 9
${keys.map((key) => `[ "\${${key}-}" = "${expected.env[key]}" ] || exit 8`).join("\n")}
echo "${id} 1.2.3"
`,
        { mode: 0o755 },
      );
      const selected = {
        ...w.options,
        program,
        sourceEnv: { ...w.options.sourceEnv, [overrideEnv]: path },
      };
      expect((await inspectHarness(id, selected)).selection).toMatchObject({
        path,
        version: "1.2.3",
      });
      const observed = await observeHarnessProgram(program, undefined, path, {
        environment: { HOME: w.home, PATH: "" },
        fresh: true,
      });
      expect(observed.program).toEqual({ path, version: "1.2.3" });
      const question = `${argv}|${keys.map((key) => `${key}=${expected.env[key]}`).join(" ")}`;
      const asked = () => readFileSync(log, "utf8").trim().split("\n");
      expect(asked()).toEqual([question, question]);
      if (!expected.args.length && !keys.length) return;
      // Explicit Update keeps its declared verb and the installation environment.
      const updates: Array<{ args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
      const receipt = await runHarnessUpdate(id, undefined, {
        ...selected,
        spawn: ((bin: string, args: readonly string[] = [], options: SpawnSyncOptions = {}) => {
          if (asksVersion(program, args)) return spawnSync(bin, args, options);
          updates.push({ args: [...args], env: options.env });
          return result("Updated");
        }) as typeof spawnSync,
      });
      expect(receipt).toMatchObject({
        ok: true,
        outcome: "not_changed",
        before: { version: "1.2.3" },
        after: { version: "1.2.3" },
      });
      expect(updates.map((update) => update.args)).toEqual([["update"]]);
      for (const key of keys) expect(updates[0]!.env?.[key]).toBeUndefined();
      expect(asked()).toEqual(Array(4).fill(question));
    },
  );
  it("states Windows limits and holds OpenCode to its V1 command", async () => {
    const w = vendorFixture();
    roots.push(w.home);
    for (const [id, issue] of [
      ["cursor", "#667"],
      ["opencode", "#668"],
    ]) {
      const declared = programs.find((p) => p.id === id)!;
      const program = {
        ...declared,
        launchers: [{ name: `absent-${id}-fixture` }],
        overrideEnv: "ABSENT_FIXTURE_BIN",
      };
      const row = await inspectHarness(id!, { ...w.options, program, platform: "win32" });
      expect(row.actions.install).toMatchObject({
        available: false,
        reason: expect.stringContaining(issue!),
      });
    }
    const opencode = programs.find((p) => p.id === "opencode")!;
    expect(opencode.platforms.darwin!.install).toMatchObject({
      url: "https://opencode.ai/install",
    });
    expect(opencode.platforms.darwin!.update).toMatchObject({ args: ["upgrade"] });
    executable(w.installed, "1.19.5");
    const selected = {
      ...w.options,
      program: { ...opencode, overrideEnv: "FIXTURE_BIN" },
      sourceEnv: { ...w.options.sourceEnv, FIXTURE_BIN: w.installed },
    };
    expect((await inspectHarness("opencode", selected)).actions.exactVersion.available).toBe(true);
    expect((await runHarnessUpdate("opencode", "1.19.5", selected)).ok).toBe(true);
    expect((await runHarnessUpdate("opencode", "2.0.0", selected)).problem?.message).toContain(
      "1.x",
    );
    const answer = (body: string) =>
      observeNewest(opencode, "darwin", "arm64", async () => new Response(body));
    expect(await answer('{"name":"opencode-ai","version":"1.19.6"}')).toMatchObject({
      status: "available",
      source: "https://registry.npmjs.org/opencode-ai/latest",
      version: "1.19.6",
    });
    // A well-formed 2.x answer is refused for its major, not for a missing field.
    expect(await answer('{"version":"2.0.0"}')).toMatchObject({
      status: "unavailable",
      problem: { message: "Vendor source no longer describes the supported 1.x line" },
    });
  });
  it("picks newest values with one HTTPS read per declaration, including architecture and script extraction", async () => {
    for (const program of programs) {
      const source = newestSource(program, "darwin", "arm64")!;
      const version = program.id === "cursor" ? "2026.11.10-abc123" : "1.2.3";
      const body =
        source.pick.kind === "text"
          ? version
          : source.pick.kind === "json"
            ? JSON.stringify({ [source.pick.field]: `${source.pick.stripPrefix ?? ""}${version}` })
            : `DOWNLOAD=versions/${version}/linux`;
      const fetcher = vi.fn(async () => new Response(body));
      expect(await observeNewest(program, "darwin", "arm64", fetcher)).toMatchObject({
        status: "available",
        version,
      });
      expect(fetcher).toHaveBeenCalledOnce();
      if (program.id === "agy") expect(source.url).toContain("darwin_arm64.json");
    }
  });
});
