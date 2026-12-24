#!/usr/bin/env node
/** Disposable-runner proof of every adapter-declared vendor route on this platform:
 * installation, vendor update, and replacement of a product-made npm
 * copy. Cursor's Windows installer edits the user's PATH, so its routes there
 * run last, with one more for the launch of what it installed (#667).
 * Real vendor installers and updaters run. No login or model call. Versions
 * come from the installed program's own answer. Every route is attempted, so one
 * run reports all of them.
 */
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { harnessPrograms } from "../packages/cli/dist/harness-programs.js";
import {
  normalizedHarnessPath,
  prepareHarnessCommand,
  programUpdateAvailable,
} from "../packages/core/dist/index.js";
import { HarnessMaintenanceEvidence } from "../packages/schema/dist/index.js";
import {
  runProofNpm,
  inspectProgramSelection,
  assertNativeRunSelection,
  verifyVendorUpdateRefusal,
  gitBashTarControl,
  withValues,
  cursorInstallerRefusal,
} from "./lib/vendor-program-smoke.mjs";

const platform = process.platform;
const win = platform === "win32";
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
// #672 TEST-ONLY: when the Windows capture prep ran (C672_CAPTURE_DIR is set),
// attach the rename-failure capture to the CLI child through an explicit Node
// --require. Never NODE_OPTIONS: vendor child processes inherit that, and must
// stay untouched. The preload is passive and observes only the Copilot npm hide
// rename, only after it fails (scripts/c672/c672-rename-capture.cjs).
const capturePreload =
  win && process.env.C672_CAPTURE_DIR ? join(repo, "scripts/c672/c672-rename-capture.cjs") : null;
const root = mkdtempSync(
  join(realpathSync.native(process.env.RUNNER_TEMP ?? tmpdir()), "vendor-program-smoke-"),
);
const failed = [];
const verified = [],
  refused = [],
  preserved = [];
// Windows installers (notably winget/MSI) operate on the actual Windows user.
// A throwaway HOME is not isolation. This destructive qualification belongs on
// an ephemeral CI machine; all Windows phases deliberately share its real user.
if (process.env.GITHUB_ACTIONS !== "true")
  throw new Error("Real vendor proof requires an ephemeral GitHub Actions runner.");
const machineHome = win ? process.env.USERPROFILE : null;
if (win && !machineHome) throw new Error("Windows runner has no USERPROFILE");
if (win && !process.env.LOCALAPPDATA) throw new Error("Windows runner has no LOCALAPPDATA");
const installed = new Set();

/** POSIX uses a disposable HOME; Windows keeps the real runner's OS folders. */
function environment(home) {
  const env = {
    ...process.env,
    HOME: home,
    CLAUDEXOR_CONFIG_DIR: join(root, "config"),
    CI: "true",
  };
  for (const program of harnessPrograms()) delete env[program.overrideEnv];
  for (const key of Object.keys(env))
    if (
      /API_KEY|TOKEN|SECRET|PASSWORD/.test(key) ||
      /^(CODEX_HOME|CODEX_INSTALL_DIR|CLAUDE_CONFIG_DIR|CURSOR_CONFIG_DIR|COPILOT_HOME|COPILOT_CACHE_HOME|XDG_.*_HOME)$/.test(
        key,
      )
    )
      delete env[key];
  if (!win)
    Object.assign(env, {
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_STATE_HOME: join(home, ".local/state"),
    });
  for (const path of [home, env.CLAUDEXOR_CONFIG_DIR]) mkdirSync(path, { recursive: true });
  return env;
}
const present = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
};
const isPosixOpenCode = (program) => !win && program.id === "opencode";
const openCodeVendorPath = (env) => join(env.HOME, ".opencode/bin/opencode");

// OpenCode 2's installer also writes an opencode2 launcher. Check the script
// actually run, not just the selected program's version after the operation.
function assertV1Installer(env, receipt) {
  const digest = "a2dd59522b9a091b6cdb2e4870c0f2135f7da09807cd5a7e04222d4316925b72";
  if (
    receipt.commands.length !== 1 ||
    receipt.commands[0].script?.sha256 !== digest ||
    present(`${openCodeVendorPath(env)}2`)
  )
    throw new Error(
      `Unexpected OpenCode installer or V2 launcher: ${JSON.stringify(receipt.commands)}`,
    );
}

function cli(env, args, { refusal = false } = {}) {
  const result = spawnSync(
    process.execPath,
    [
      ...(capturePreload ? ["--require", capturePreload] : []),
      join(repo, "packages/cli/dist/cli.js"),
      ...args,
      "--json",
    ],
    {
      env,
      cwd: root,
      encoding: "utf8",
      timeout: 15 * 60_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  // A refused operation still prints its receipt; the caller may read it.
  if (refusal && result.status !== 0) {
    try {
      return JSON.parse(result.stdout);
    } catch {
      /* fall through to the full report */
    }
  }
  // The receipt on stdout carries the vendor's own lines; print it with stderr.
  if (result.status !== 0)
    throw new Error(
      `${args.join(" ")} failed (exit ${result.status}${result.error ? `, ${result.error}` : ""})\n--- stdout\n${result.stdout}\n--- stderr\n${result.stderr}`,
    );
  return JSON.parse(result.stdout);
}

function npm(env, args) {
  return runProofNpm(env, args, { cwd: root });
}

async function attempt(route, harness, run) {
  try {
    const evidence = await run();
    const records = evidence.vendorRefused
      ? refused
      : evidence.preservedOlderVendor
        ? preserved
        : verified;
    records.push({ route, harness, ...evidence });
    console.log(JSON.stringify(records.at(-1)));
  } catch (error) {
    failed.push(`${route}:${harness}`);
    console.log(
      `FAILED ${route} ${harness}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** How a receipt says an installer ended, with the vendor's own lines. */
const ended = ({ exitCode, outcome, problem, progress, limitations }) => ({
  exitCode,
  outcome,
  problem,
  progress,
  limitations,
});

/** Puts a receipt in the log as it arrives, before the checks that may fail its route. */
function logged(stage, receipt) {
  const { harness, after } = receipt;
  console.log(JSON.stringify({ receipt: stage, harness, after, ...ended(receipt) }));
  return receipt;
}

/** Install with the vendor's installer, read it back, install again as a no-op. */
async function installRoute(program, env, consent = ["--yes"]) {
  const initial = cli(env, ["harness", "inspect", program.id]).harnesses[0];
  if (initial.selection.path)
    throw new Error(
      `Runner already selects ${initial.selection.path}; this would not prove installation.`,
    );
  const { ok, harness, dryRun, ...body } = cli(env, ["harness", "install", program.id, ...consent]);
  const receipt = HarnessMaintenanceEvidence.parse(body);
  logged("install", { harness, ...receipt });
  if (isPosixOpenCode(program)) assertV1Installer(env, receipt);
  if (
    !ok ||
    dryRun ||
    harness !== program.id ||
    !receipt.after?.path ||
    !receipt.after.version ||
    receipt.commands.length === 0
  )
    throw new Error(`installation did not prove a runnable program: ${JSON.stringify(body)}`);
  const row = inspectProgramSelection(
    () => cli(env, ["harness", "inspect", program.id]).harnesses[0],
  );
  if (row.selection.path !== receipt.after.path || row.selection.version !== receipt.after.version)
    throw new Error(`receipt and next selection disagree: ${JSON.stringify(row.selection)}`);
  const runPath = await assertNativeRunSelection(program, receipt.after, env, root);
  const again = cli(env, ["harness", "install", program.id, "--yes"]);
  if (!again.ok || again.outcome !== "not_changed" || again.commands.length !== 0)
    throw new Error(`install of an existing program was not a no-op: ${JSON.stringify(again)}`);
  installed.add(program.id);
  return {
    path: receipt.after.path,
    runPath,
    version: receipt.after.version,
    commands: receipt.commands,
  };
}

/** #680: Codex's Windows installer runs a bare tar. Install it from a Git Bash
 * PATH, after the control shows that this PATH gives that tar Git's GNU copy. */
async function gitBashInstallRoute(program, env) {
  const exec = spawnSync("git", ["--exec-path"], { env, encoding: "utf8", windowsHide: true });
  if (exec.error || exec.status !== 0 || !exec.stdout.trim())
    throw new Error(`git --exec-path failed: ${exec.error ?? exec.stderr}`);
  // <Git>\mingw64\libexec\git-core
  const gitRoot = resolve(exec.stdout.trim(), "..", "..", "..");
  const gitBash = gitBashTarControl(env, {
    gitRoot,
    systemRoot: process.env.SystemRoot,
    cwd: root,
  });
  return { ...(await installRoute(program, gitBash.env)), gitBash: gitBash.control };
}

/** Prove a real old-to-current transition without assuming npm's newest
 * pointer already has a published asset for this platform. */
async function openCodeUpdateRoute(program, env, initial) {
  const path = openCodeVendorPath(env);
  const seed = "1.19.5";
  const update = (before, exact) => {
    const receipt = cli(env, [
      "harness",
      "update",
      program.id,
      ...(exact ? ["--vendor-version", exact] : []),
      "--yes",
    ]);
    const after = inspectProgramSelection(
      () => cli(env, ["harness", "inspect", program.id]).harnesses[0],
    ).selection;
    const versionProved = exact
      ? after.version === exact
      : after.version?.startsWith("1.") &&
        programUpdateAvailable(program.versionScheme, before.version, after.version) === "yes";
    if (
      !receipt.ok ||
      receipt.outcome !== "changed" ||
      receipt.before?.path !== path ||
      receipt.before.version !== before.version ||
      receipt.after?.path !== path ||
      after.path !== path ||
      after.version !== receipt.after.version ||
      !versionProved
    )
      throw new Error(
        `OpenCode Update did not prove a version change: ${JSON.stringify({ receipt, after })}`,
      );
    assertV1Installer(env, receipt);
    return { receipt, after };
  };

  if (initial.path !== path || !initial.version?.startsWith("1."))
    throw new Error(`OpenCode did not select the vendor-installed 1.x: ${JSON.stringify(initial)}`);
  const seeded = update(initial, seed);
  const { receipt, after } = update(seeded.after);
  return {
    path,
    outcome: receipt.outcome,
    runPath: await assertNativeRunSelection(program, after, env, root),
    before: seeded.after.version,
    after: after.version,
    seedCommands: seeded.receipt.commands,
    commands: receipt.commands,
  };
}

/** The installed program's vendor update, under the engine's environment. */
async function updateRoute(program, env) {
  if (!installed.has(program.id))
    throw new Error("Installation phase did not establish this program on the runner");
  const inspect = () => cli(env, ["harness", "inspect", program.id]).harnesses[0];
  const row = isPosixOpenCode(program) ? inspectProgramSelection(inspect) : inspect();
  if (!row.selection.path) throw new Error("no program is selected to update");
  if (!row.actions.update.available)
    throw new Error(`Installed route has no update action: ${row.actions.update.reason}`);
  if (isPosixOpenCode(program)) return openCodeUpdateRoute(program, env, row.selection);
  const receipt = cli(env, ["harness", "update", program.id, "--yes"], { refusal: true });
  // Compare with the same command outside the engine before blaming the vendor.
  if (!receipt.ok && receipt.problem?.code === "vendor_command_failed" && receipt.after?.version) {
    const direct = verifyVendorUpdateRefusal(receipt, env, { cwd: root });
    return {
      vendorRefused: receipt.progress,
      exitCode: receipt.exitCode,
      direct,
      runPath: await assertNativeRunSelection(program, receipt.after, env, root),
    };
  }
  if (
    !receipt.ok ||
    !["changed", "not_changed"].includes(receipt.outcome) ||
    !receipt.after?.path ||
    !receipt.after.version
  )
    throw new Error(`update did not end in a verified program: ${JSON.stringify(receipt)}`);
  return {
    outcome: receipt.outcome,
    runPath: await assertNativeRunSelection(program, receipt.after, env, root),
    before: receipt.before?.version ?? null,
    after: receipt.after.version,
    commands: receipt.commands,
  };
}

/** A copy made by real npm in the product's prefix is replaced by the vendor's
 * copy at Update, and the old package and launcher are gone afterwards. */
async function conversionRoute(program) {
  const home = machineHome ?? join(root, `npm-${program.id}`);
  const env = environment(home);
  const prefix = join(home, ".claudexor", "node");
  if (win && !installed.has(program.id))
    throw new Error("Windows installation phase did not establish the existing vendor copy");
  if (win) {
    const vendor = cli(env, ["harness", "inspect", program.id]).harnesses[0].selection;
    if (!vendor.path || !vendor.version || vendor.path.startsWith(prefix + sep))
      throw new Error(
        "Windows conversion requires the healthy vendor copy established by the earlier phases",
      );
  }
  const versions = JSON.parse(npm(env, ["view", program.legacyNpmPackage, "versions", "--json"]));
  const released = [versions].flat().filter((version) => /^\d+\.\d+\.\d+$/.test(version));
  const old = released.at(-2) ?? released.at(-1);
  if (!old) throw new Error(`no released npm version of ${program.legacyNpmPackage}`);
  npm(env, [
    "install",
    "--global",
    "--prefix",
    prefix,
    "--no-audit",
    "--no-fund",
    `${program.legacyNpmPackage}@${old}`,
  ]);
  const packageRoot = realpathSync(
    join(prefix, win ? "node_modules" : join("lib", "node_modules"), program.legacyNpmPackage),
  );
  const pkg = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const names =
    typeof pkg.bin === "string" ? [pkg.name.split("/").at(-1)] : Object.keys(pkg.bin ?? {});
  const launchers = names.map((name) =>
    win ? join(prefix, `${name}.cmd`) : join(prefix, "bin", name),
  );
  if (!launchers.length || launchers.some((path) => !present(path)))
    throw new Error("Real npm did not create its declared launchers");
  const before = cli(env, ["harness", "inspect", program.id]).harnesses[0];
  if (!before.selection.realPath?.startsWith(packageRoot + sep))
    throw new Error(
      `the npm copy is not the selected program: ${JSON.stringify(before.selection)}`,
    );
  if (!before.actions.update.available)
    throw new Error(`Conversion unavailable: ${before.actions.update.reason}`);
  const receipt = cli(env, ["harness", "update", program.id, "--yes"], { refusal: true });
  const after = inspectProgramSelection(
    () => cli(env, ["harness", "inspect", program.id]).harnesses[0],
  );
  if (
    isPosixOpenCode(program) &&
    (!receipt.ok ||
      receipt.outcome !== "changed" ||
      after.selection.path !== openCodeVendorPath(env) ||
      !after.selection.version?.startsWith("1."))
  )
    throw new Error(
      `OpenCode npm conversion did not select the vendor-installed 1.x: ${JSON.stringify({ receipt, after: after.selection })}`,
    );
  if (isPosixOpenCode(program)) assertV1Installer(env, receipt);
  if (
    after.selection.path !== receipt.after?.path ||
    after.selection.version !== receipt.after?.version
  )
    throw new Error(
      `conversion receipt and final selection disagree: ${JSON.stringify({ receipt, after })}`,
    );
  const runPath = await assertNativeRunSelection(program, after.selection, env, root);
  // A published installer may lag npm. A proved downgrade refusal is a guarded
  // route, not a claimed conversion; the old program and launchers must survive.
  // The old program answers for itself: after the Update it may report another
  // version than before, so its verified final answer, at the same path and real
  // path, must be proved newer than the replacement the vendor offered.
  if (!receipt.ok && receipt.problem?.code === "conversion_older_program") {
    const replacement = receipt.elsewhere?.after;
    if (
      receipt.exitCode !== 0 ||
      !replacement?.version ||
      !after.selection.version ||
      programUpdateAvailable(
        program.versionScheme,
        replacement.version,
        after.selection.version,
      ) !== "yes" ||
      after.selection.path !== before.selection.path ||
      after.selection.realPath !== before.selection.realPath ||
      !present(packageRoot) ||
      launchers.some((path) => !present(path))
    )
      throw new Error(`Unsafe downgrade refusal: ${JSON.stringify({ receipt, after })}`);
    return {
      preservedOlderVendor: true,
      runPath,
      before: before.selection.version,
      after: after.selection.version,
      vendor: replacement.version,
      progress: receipt.progress,
    };
  }
  if (
    !receipt.ok ||
    !after.selection.path ||
    !after.selection.version ||
    after.selection.realPath?.startsWith(packageRoot + sep) ||
    existsSync(packageRoot) ||
    launchers.some(present)
  )
    throw new Error(
      `the npm copy was not replaced by a verified vendor copy: ${JSON.stringify({ receipt, after: after.selection, oldPackageExists: existsSync(packageRoot), oldLaunchersPresent: launchers.filter(present) })}`,
    );
  return {
    npm: `${program.legacyNpmPackage}@${old}`,
    runPath,
    before: { path: before.selection.path, version: before.selection.version },
    after: { path: after.selection.path, version: after.selection.version },
    outcome: receipt.outcome,
    limitations: receipt.limitations,
    exitCode: receipt.exitCode,
    progress: receipt.progress,
  };
}

/** #667: Cursor's Windows installer, through the product's own Install and
 * Update, as three routes over one private LOCALAPPDATA. Install: --yes alone
 * starts nothing, an installer that stopped is not taken for a finished one,
 * and the next one starts without the folder. Launch: the engine starts the
 * installed build's own node.exe with its index.js, chooses between no two
 * builds of one date and leaves a staged build staged. Update: it moves on from
 * an older build, leaves a running agent its commands, then replaces that same
 * build and keeps other files. */
async function cursorWindowsRoutes(program) {
  const own = join(process.env.LOCALAPPDATA, "cursor-agent");
  const ownBefore = present(own);
  const local = mkdtempSync(join(root, "cursor-local-"));
  const env = withValues(user, { LOCALAPPDATA: local });
  const folder = join(local, "cursor-agent");
  const versions = join(folder, "versions");
  const entry = (build) => join(versions, build, "index.js");
  const accepted = ["--yes", "--accept-installer-effects"];
  const run = (verb, consent) =>
    cli(env, ["harness", verb, program.id, ...consent], { refusal: true });
  const inspect = (...flags) => cli(env, ["harness", "inspect", program.id, ...flags]).harnesses[0];
  const userPath = () =>
    spawnSync(
      join(process.env.SystemRoot, "System32", "reg.exe"),
      ["query", "HKCU\\Environment", "/v", "Path"],
      { encoding: "utf8", windowsHide: true },
    ).stdout;
  const same = (one, other) => one?.toUpperCase() === other.toUpperCase();
  const prove = (claim, holds, seen) => {
    if (!holds) throw new Error(`${claim}: ${JSON.stringify(seen)}`);
  };
  const untouched = () =>
    prove("The runner's own folder must stay as it was", present(own) === ownBefore, own);

  let first;
  await attempt("install", program.id, async () => {
    const refusal = cursorInstallerRefusal(process.env);
    if (refusal) throw new Error(refusal);
    const pathBefore = userPath();
    const unasked = run("install", ["--yes"]);
    prove(
      "--yes alone must start nothing",
      unasked.problem?.code === "installer_effects_not_accepted" &&
        !present(folder) &&
        userPath() === pathBefore,
      unasked,
    );
    // A file where the builds belong stops the installer after its PATH change.
    mkdirSync(folder);
    writeFileSync(versions, "");
    const stopped = logged("stopped", run("install", accepted));
    const [, firstOnPath] = /\sREG_\w+\s+([^;\r\n]*)/.exec(userPath()) ?? [];
    prove(
      "A stopped installer must be a failure whose effects stay open",
      !stopped.ok &&
        stopped.mutation === "unknown" &&
        !stopped.after?.path &&
        same(firstOnPath, folder),
      { stopped, firstOnPath },
    );
    rmSync(folder, { recursive: true });
    first = await installRoute(program, env, accepted);
    untouched();
    return {
      ...first,
      stopped: ended(stopped),
      limitations: ["Cursor's installer put the private folder first on this runner user's PATH."],
    };
  });

  const installedBuild = () => {
    if (!first) throw new Error("Installation phase did not establish this program on the runner");
    return basename(dirname(first.path));
  };
  await attempt("launch", program.id, async () => {
    const build = installedBuild();
    // The launcher scripts' hook would rename this build; nothing here may run it.
    const staged = join(versions, "2099.12.31-0.new");
    const twin = join(versions, `${build.split("-")[0]}-0`);
    try {
      mkdirSync(staged);
      const latest = inspectProgramSelection(() => inspect("--latest"));
      const { selection, newest, updateAvailable } = latest;
      prove(
        "The installed build must be selected and compared with what its installer names",
        same(selection.path, entry(build)) &&
          selection.version === first.version &&
          newest.status === "available" &&
          newest.source === first.commands[0].script.url &&
          (newest.version !== build || updateAvailable !== "yes"),
        latest,
      );
      const runPath = await assertNativeRunSelection(program, selection, env, root);
      const started = prepareHarnessCommand(runPath, [], {
        ...env,
        PATH: normalizedHarnessPath(env),
      });
      prove(
        "A run must start the build's own node.exe with index.js",
        same(started.binary, join(versions, build, "node.exe")) &&
          same(started.args[0], entry(build)),
        { binary: started.binary, args: started.args },
      );
      mkdirSync(twin);
      const tied = inspect();
      const denied = run("update", accepted);
      prove(
        "Two builds of one date must leave nothing selected and nothing to run",
        !tied.selection.path &&
          !tied.actions.install.available &&
          !tied.actions.update.available &&
          denied.problem?.code === "program_action_unavailable" &&
          denied.commands.length === 0,
        { tied, denied },
      );
      prove(
        "Every build must keep its name",
        [staged, twin, join(versions, build)].every(present) &&
          !present(join(versions, "2099.12.31-0")),
        readdirSync(versions),
      );
      return {
        path: selection.path,
        runPath,
        interpreter: started.binary,
        version: selection.version,
        newest: newest.version,
        updateAvailable,
      };
    } finally {
      for (const path of [staged, twin]) rmSync(path, { recursive: true, force: true });
    }
  });

  await attempt("update", program.id, async () => {
    const build = join(versions, installedBuild());
    // This installed build under an older name, held by a process as a running agent holds it.
    const older = join(versions, "2000.01.01-0");
    cpSync(build, older, { recursive: true });
    rmSync(build, { recursive: true, maxRetries: 10, retryDelay: 500 });
    const running = join(older, ".running");
    mkdirSync(running, { recursive: true });
    writeFileSync(join(running, String(process.pid)), "");
    const kept = join(folder, "kept.txt");
    writeFileSync(kept, "kept");
    const agent = join(folder, "agent.cmd");
    appendFileSync(agent, "\r\nrem the previous command\r\n");
    const command = readFileSync(agent, "utf8");
    const busy = logged("busy", run("update", accepted));
    prove(
      "An update beside a running agent must add its build and keep the agent command",
      busy.ok &&
        same(busy.before?.path, join(older, "index.js")) &&
        !same(busy.after?.path, busy.before.path) &&
        readFileSync(agent, "utf8") === command,
      busy,
    );
    rmSync(running, { recursive: true, force: true });
    const earlier = join(dirname(busy.after.path), "earlier.txt");
    writeFileSync(earlier, "");
    const idle = logged("idle", run("update", accepted));
    prove(
      "An update with no agent running must replace the build and the agent command and keep other files",
      idle.ok &&
        idle.outcome === "not_changed" &&
        !present(earlier) &&
        readFileSync(agent, "utf8") !== command &&
        readFileSync(kept, "utf8") === "kept",
      idle,
    );
    const runPath = await assertNativeRunSelection(program, idle.after, env, root);
    untouched();
    return {
      runPath,
      before: busy.before,
      after: idle.after,
      commands: idle.commands,
      busy: ended(busy),
      idle: ended(idle),
      builds: readdirSync(versions),
    };
  });
}

const programs = harnessPrograms().filter((program) => program.platforms[platform]?.install);
// Acceptance expectation, not a runtime capability list: adding or losing a route needs review.
const expected = win
  ? ["agy", "claude", "codex", "copilot", "cursor", "grok"]
  : ["agy", "claude", "codex", "copilot", "cursor", "grok", "opencode"];
const declared = programs.map((program) => program.id).sort();
if (JSON.stringify(declared) !== JSON.stringify(expected)) {
  failed.push("acceptance-set");
  console.log(`FAILED acceptance set on ${platform}: declared ${declared.join(", ")}`);
}

// Log the chosen local folder, not a value read back from the child environment.
const installationHome = machineHome ?? join(root, "home");
const user = environment(installationHome);
console.log(
  JSON.stringify({
    platform,
    installationHome,
    windowsFolders: win ? "actual ephemeral runner profile; all phases share it" : null,
  }),
);
const cursor = win ? programs.find((program) => program.id === "cursor") : undefined;
for (const program of programs) {
  if (program === cursor) continue;
  await attempt("install", program.id, () =>
    win && program.id === "codex"
      ? gitBashInstallRoute(program, user)
      : installRoute(program, user),
  );
  await attempt("update", program.id, () => updateRoute(program, user));
}
for (const program of programs)
  if (program.legacyNpmPackage)
    await attempt("conversion", program.id, () => conversionRoute(program));
// Last: Cursor's Windows installer edits this runner user's PATH.
if (cursor) await cursorWindowsRoutes(cursor);

console.log(
  JSON.stringify({
    platform,
    passed: verified.length,
    vendorRefused: refused,
    guardedRefusals: preserved,
    failed,
    root,
    limitations: ["No vendor login, model execution, or app-server compatibility claim."],
  }),
);
if (failed.length) throw new Error(`Vendor program routes failed: ${failed.join(", ")}`);
