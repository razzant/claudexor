#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  FIXTURE_SIGN_IN_URL,
  loginSidecarFacts,
  loginSidecarPaths,
  openResultFile,
  readLoginSidecars,
  settleInAppOutcome,
  signInUrlFacts,
} from "./lib/win32-agy-acceptance-diagnostics.mjs";
import {
  descendantsOf,
  expectProcessesAlive,
  expectProcessesGone,
  observeProcesses,
  parseProcessBirths,
  processBirthReader,
} from "./lib/win32-observed-processes.mjs";

const EVIDENCE_FILE = ".claudexor-agy-fake-evidence.tsv";
const BROWSER_SENTINEL = ".claudexor-agy-fake-browser-sentinel";
const HANG_MARKER = ".claudexor-agy-fake-hang";
// A login worker starts a PowerShell to read its own birth before it publishes
// its first state. No permit runs out meanwhile: the client_pty window begins
// with that state, and the in-app deadline is a minute away.
const FIRST_STATE_WAIT_MS = 10_000;
const PROVIDER_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "CLAUDE_API_KEY",
];

const input = parseArgs(process.argv.slice(2));
const repoRoot = resolve(required(input, "repo-root"));
const fixture = resolve(required(input, "fixture"));
const root = resolve(required(input, "root"));
const resultPath = resolve(required(input, "result"));

mkdirSync(root, { recursive: true });
process.env.CLAUDEXOR_CONFIG_DIR = root;
process.env.CLAUDEXOR_AGY_BIN = fixture;
for (const key of PROVIDER_KEYS) process.env[key] = "must-be-scrubbed";

const resultFile = openResultFile(resultPath);
const readBirths = processBirthReader(fixture);
// Every process the acceptance saw, with its role and birth, so a failure can
// name what remained.
const observedProcesses = [];
const recordLive = (pid, role) => {
  const [observed] = observeProcesses([{ pid, role }], readBirths);
  observedProcesses.push(observed);
  return observed;
};
let stage;
let survivorControl;
// Facts of the login in progress. `job` is its directory under the root.
let loginDiagnostics;
let sidecarVocabulary;
const progress = () => ({
  ok: false,
  stage,
  workerPid: process.pid,
  observedProcesses,
  survivorControl,
  loginDiagnostics,
});
const checkpoint = (next) => {
  // The line still tells how far this got if the result file is lost.
  if (next !== stage) console.log(`WORKER_STAGE|${next}|END`);
  stage = next;
  resultFile.update(progress());
};
// Stores the first failure with the facts of the login it interrupted. What it
// causes later finds the result file closed. The line on stdout keeps a failure
// that the file could not take: it is written before this worker's exit, so it
// precedes the console host's report on the same pipe. The test never quotes
// stderr, because a login may have written to it.
const fail = (error) => {
  process.exitCode = 1;
  const message = error instanceof Error ? error.message : String(error);
  console.log(`WORKER_FAILURE|${JSON.stringify(message)}|END`);
  if (loginDiagnostics) {
    const paths = loginSidecarPaths(join(root, loginDiagnostics.job));
    loginDiagnostics.sidecars ??= loginSidecarFacts(readLoginSidecars(paths), sidecarVocabulary);
  }
  resultFile.close({ ...progress(), error: message });
};
try {
  checkpoint("starting");
  if (process.platform !== "win32") throw new Error("Windows acceptance worker requires win32");
  recordLive(process.pid, "acceptance worker");
  // Left running on purpose. The test must still find it when it looks for
  // survivors, and the console host's Job must end it.
  const leftBehind = spawn(fixture, ["--wait"], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  if (!leftBehind.pid) throw new Error("survivor control PID was not assigned");
  leftBehind.unref();
  [survivorControl] = observeProcesses(
    [{ pid: leftBehind.pid, role: "survivor control" }],
    readBirths,
  );
  const importFromRepo = (relative) => import(pathToFileURL(join(repoRoot, relative)).href);
  const [
    { updateGlobalConfig },
    profile,
    printCommand,
    quota,
    protocol,
    loginUrl,
    { projectSetupDeviceCode },
    setupAttachCommand,
    setupJobSupport,
    schema,
  ] = await Promise.all([
    importFromRepo("packages/config/dist/index.js"),
    importFromRepo("packages/harness-agy/dist/profile.js"),
    importFromRepo("packages/harness-agy/dist/print-command.js"),
    importFromRepo("packages/cli/dist/agy-quota-source.js"),
    importFromRepo("packages/cli/dist/setup-login-protocol.js"),
    importFromRepo("packages/cli/dist/setup-login-url.js"),
    importFromRepo("packages/cli/dist/setup-client-pty.js"),
    importFromRepo("packages/cli/dist/setup-attach-command.js"),
    importFromRepo("packages/cli/dist/setup-job-support.js"),
    importFromRepo("packages/schema/dist/index.js"),
  ]);
  sidecarVocabulary = {
    errorCodes: schema.SetupNativeCommandErrorCode.options,
    flows: schema.SetupLoginDisclosureFlow.options,
    stages: schema.SetupLoginRunnerState.shape.stage.options,
  };
  checkpoint("imports_loaded");

  const homeA = join(root, "profiles", "agy-win-a");
  const homeB = join(root, "profiles", "agy-win-b");
  const controlHome = join(root, "control-home");
  for (const dir of [homeA, homeB, controlHome]) mkdirSync(dir, { recursive: true });

  const profileA = credentialProfile("agy-win-a", "Windows A", homeA, true);
  const profileB = credentialProfile("agy-win-b", "Windows B", homeB, false);
  const configured = updateGlobalConfig((current) => ({
    ...current,
    credential_profiles: [profileA, profileB],
  }));
  assert(configured.path === join(root, "config.yaml"), "config root did not own config.yaml");

  const controlEnv = { ...process.env };
  for (const key of PROVIDER_KEYS) delete controlEnv[key];
  Object.assign(controlEnv, {
    HOME: controlHome,
    USERPROFILE: controlHome,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  });
  const control = spawnSync(fixture, ["-p", "/model", "--output-format", "json"], {
    cwd: root,
    env: controlEnv,
    shell: false,
    detached: false,
    windowsHide: false,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 64 * 1024,
  });
  assert(control.error === undefined, "console control fake failed to spawn");
  assert(control.status === 0, `console control fake exited ${String(control.status)}`);
  assert(control.signal === null, "console control fake exited by signal");
  assert(
    existsSync(join(controlHome, BROWSER_SENTINEL)),
    "console control did not enter the interactive/browser branch",
  );
  checkpoint("console_control_complete");

  const route = profile.resolveAgyProfileRoute(profileA);
  assert(!("refusal" in route), "enabled profile route was refused");
  assert(route.home === realpathSync(homeA), "enabled profile route selected the wrong HOME");
  const model = await profile.defaultAgyModelProbe(route.env);
  assert(model.kind === "authenticated", `model probe returned ${model.kind}`);
  assert(model.modelId === "gemini-3.7-flash-high", "model probe parsed the wrong model");
  checkpoint("model_probe_complete");

  const quotaResult = await quota.refreshAgyQuota({ bin: fixture, platform: "win32" });
  assert(quotaResult.snapshots.length === 1, "quota did not select exactly one enabled profile");
  assert(quotaResult.absences.length === 0, "quota returned an unexpected absence");
  checkpoint("quota_probe_complete");

  const hangMarker = join(homeA, HANG_MARKER);
  writeFileSync(hangMarker, "hang\n", "utf8");
  let timeoutResult;
  try {
    timeoutResult = await printCommand.runAgyPrintCommand(fixture, "/model", route.env, {
      timeoutMs: 250,
      cancelDeadlineMs: 3_000,
      drainMs: 100,
    });
  } finally {
    if (existsSync(hangMarker)) unlinkSync(hangMarker);
  }
  assert(timeoutResult.kind === "failed", "hanging print probe unexpectedly completed");
  assert(
    timeoutResult.reason === "termination_unconfirmed",
    `hanging print probe returned ${timeoutResult.reason}`,
  );
  const timeoutPids = parsePidLine(timeoutResult.stdout);
  // The fake printed both births while it held both processes.
  const timeoutTree = observeProcesses(
    [
      { pid: timeoutPids.vendor, role: "timeout vendor" },
      { pid: timeoutPids.descendant, role: "timeout descendant" },
    ],
    () => parseProcessBirths(timeoutResult.stdout),
  );
  observedProcesses.push(...timeoutTree);
  await expectProcessesGone(
    timeoutTree,
    readBirths,
    5_000,
    "fake agy timeout tree cleanup timed out; remaining",
  );
  checkpoint("timeout_cleanup_complete");

  const browserSentinel = join(homeA, BROWSER_SENTINEL);
  const browserSentinelBeforeClientPty = existsSync(browserSentinel);
  assert(!browserSentinelBeforeClientPty, "print probes entered the browser branch");

  const jobDir = join(root, "client-pty-job");
  mkdirSync(jobDir, { recursive: true });
  const args = ["-p", "/model", "--output-format", "json"];
  const executable = protocol.captureExecutableEvidence(fixture);
  const manifestPath = join(jobDir, "runner-manifest.json");
  const manifest = protocol.sealLoginManifest({
    version: protocol.SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: "setup-win32-agy-client-pty",
    executionId: "win32-agy-client-pty-execution-1",
    harness: "agy",
    jobDir,
    binary: fixture,
    args,
    cwd: jobDir,
    profileConfigDir: homeA,
    statePath: join(jobDir, "runner-state.json"),
    resultPath: join(jobDir, "runner-result.json"),
    permitPath: join(jobDir, "runner-permit.json"),
    permitDeadlineAt: new Date(Date.now() + 10_000).toISOString(),
    permitWaitMs: 5_000,
    executable,
    commandDigest: protocol.commandDigest(executable, args),
  });
  protocol.atomicPrivateJson(manifestPath, manifest);
  const runnerPath = setupJobSupport.resolveSetupLoginRunnerPath();
  const invocation = setupAttachCommand.setupAttachRunnerInvocation({
    platform: process.platform,
    nodePath: process.execPath,
    runnerPath,
    manifestPath,
    cwd: jobDir,
    env: process.env,
  });
  const loginRunner = spawn(invocation.command, invocation.args, invocation.options);
  if (!loginRunner.pid) throw new Error("client_pty runner PID was not assigned");
  const loginRunnerPid = loginRunner.pid;
  loginDiagnostics = { job: "client-pty-job", runnerPid: loginRunnerPid };
  recordLive(loginRunnerPid, "client_pty runner");
  checkpoint("client_pty_runner_started");
  const loginFinished = waitForChild(loginRunner, loginDiagnostics);
  await Promise.race([
    waitFor(
      () => readJsonIfPresent(manifest.statePath)?.stage === "awaiting_permit",
      FIRST_STATE_WAIT_MS,
      "client_pty runner permit state",
    ),
    loginFinished.then(({ code, signal }) => {
      throw new Error(
        `client_pty runner exited before permit (code ${String(code)}; signal ${String(signal)})`,
      );
    }),
  ]);
  protocol.atomicPrivateJson(manifest.permitPath, {
    version: protocol.SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: manifest.jobId,
    executionId: manifest.executionId,
    issuedAt: new Date().toISOString(),
    commandDigest: manifest.commandDigest,
    manifestDigest: manifest.manifestDigest,
  });
  checkpoint("client_pty_permit_issued");
  const loginProcess = await loginFinished;
  const loginReceipt = protocol.readRunnerResult(manifest.resultPath);
  assert(loginProcess.code === 0, `client_pty worker exited ${String(loginProcess.code)}`);
  assert(loginProcess.signal === null, "client_pty worker exited by signal");
  assert(loginReceipt?.commandStarted === true, "client_pty receipt did not start the command");
  assert(loginReceipt?.exitCode === 0, "client_pty receipt did not record exit 0");
  assert(loginReceipt?.signal === null, "client_pty receipt recorded a signal");
  assert(loginReceipt?.errorCode === undefined, "client_pty receipt recorded a transport error");
  const browserSentinelAfterClientPty = existsSync(browserSentinel);
  assert(browserSentinelAfterClientPty, "direct client_pty path did not expose CONIN$");
  // This login is over. A failure before the next one starts is not about it.
  loginDiagnostics = undefined;
  checkpoint("client_pty_complete");

  const interactiveArgs = ["--interactive"];
  const expectedHelper = realpathSync(
    join(repoRoot, "packages", "core", "dist", "native", "claudexor-conpty-helper.exe"),
  );

  const inAppJobDir = join(root, "in-app-job");
  mkdirSync(inAppJobDir, { recursive: true });
  const inAppExecutable = protocol.captureExecutableEvidence(fixture);
  const inAppManifestPath = join(inAppJobDir, "runner-manifest.json");
  const inAppManifest = protocol.sealLoginManifest({
    version: protocol.SETUP_LOGIN_PROTOCOL_VERSION,
    jobId: "setup-win32-agy-in-app",
    executionId: "win32-agy-in-app-execution-1",
    harness: "agy",
    jobDir: inAppJobDir,
    binary: fixture,
    args: interactiveArgs,
    cwd: inAppJobDir,
    profileConfigDir: homeA,
    loginMode: "url_disclosure_with_input",
    ptyStdin: true,
    deviceCodePath: join(inAppJobDir, "runner-devicecode.json"),
    inputPath: join(inAppJobDir, "runner-input.json"),
    statePath: join(inAppJobDir, "runner-state.json"),
    resultPath: join(inAppJobDir, "runner-result.json"),
    permitPath: join(inAppJobDir, "runner-permit.json"),
    permitDeadlineAt: new Date(Date.now() + 60_000).toISOString(),
    executable: inAppExecutable,
    commandDigest: protocol.commandDigest(inAppExecutable, interactiveArgs),
  });
  protocol.atomicPrivateJson(inAppManifestPath, inAppManifest);

  let inAppLogin;
  try {
    const inAppRunner = spawn(process.execPath, [runnerPath, inAppManifestPath], {
      cwd: inAppJobDir,
      env: process.env,
      shell: false,
      // Production also launches this outer runner detached. Pipes are the one
      // acceptance-only override: they let the test observe vendor output that
      // the daemon intentionally ignores without replacing the production
      // runner, worker, resolver, or helper; the observable sink differs.
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!inAppRunner.pid) throw new Error("in-app runner PID was not assigned");
    const inAppRunnerPid = inAppRunner.pid;
    loginDiagnostics = {
      job: "in-app-job",
      runnerPid: inAppRunnerPid,
      runnerClosed: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      codeEchoObserved: false,
      urlEndingObserved: false,
      stdoutUrl: null,
    };
    const runnerProcess = recordLive(inAppRunnerPid, "in-app runner");
    checkpoint("in_app_runner_started");
    const inAppFinished = collectChild(inAppRunner, loginUrl, (observation) => {
      Object.assign(loginDiagnostics, observation);
      try {
        checkpoint(stage);
      } catch {
        // Diagnostic I/O must not interrupt child output or lifecycle events.
      }
    });
    let awaitingPermit;
    await Promise.race([
      waitFor(
        () => {
          const state = protocol.readRunnerState(inAppManifest.statePath);
          if (state?.stage !== "awaiting_permit") return false;
          awaitingPermit = state;
          return true;
        },
        FIRST_STATE_WAIT_MS,
        "in-app worker permit state",
      ),
      inAppFinished.then(({ code, signal }) => {
        throw new Error(
          `in-app runner exited before permit (code ${String(code)}; signal ${String(signal)})`,
        );
      }),
    ]);
    const inAppWorkerPid = awaitingPermit?.processGroup?.pgid ?? 0;
    loginDiagnostics.workerPid = inAppWorkerPid;
    assert(inAppWorkerPid > 0, "in-app worker state omitted its exact PID");
    assert(
      awaitingPermit?.processGroup?.leader?.pid === inAppWorkerPid,
      "in-app worker state contradicted its custody leader",
    );
    const workerProcess = recordLive(inAppWorkerPid, "in-app worker");
    checkpoint("in_app_awaiting_permit");

    protocol.atomicPrivateJson(inAppManifest.permitPath, {
      version: protocol.SETUP_LOGIN_PROTOCOL_VERSION,
      jobId: inAppManifest.jobId,
      executionId: inAppManifest.executionId,
      issuedAt: new Date().toISOString(),
      commandDigest: inAppManifest.commandDigest,
      manifestDigest: inAppManifest.manifestDigest,
    });
    checkpoint("in_app_permit_issued");

    // Exercise the same job/execution binding as an awaiting-user client read.
    const job = {
      jobId: inAppManifest.jobId,
      authorization: { executionId: inAppManifest.executionId },
      state: "waiting_for_input",
      phase: "awaiting_user",
    };
    let disclosure;
    await Promise.race([
      waitFor(
        () => {
          disclosure = projectSetupDeviceCode(job, inAppManifest.deviceCodePath);
          return (
            disclosure?.flow === "oauth_url_input" &&
            disclosure.verificationUrl === FIXTURE_SIGN_IN_URL &&
            disclosure.userCode === ""
          );
        },
        15_000,
        "in-app OAuth URL disclosure",
      ),
      inAppFinished.then(({ code, signal }) => {
        throw new Error(
          `in-app runner exited before URL disclosure (code ${String(code)}; signal ${String(signal)})`,
        );
      }),
    ]);
    checkpoint("in_app_url_disclosed");

    const descendants = descendantsOf(
      observeProcesses(readWindowsProcessSnapshot(inAppWorkerPid), readBirths),
      workerProcess,
    );
    const helperProcess = exactChildProcess(
      descendants,
      inAppWorkerPid,
      expectedHelper,
      "ConPTY helper",
    );
    const vendorProcess = exactChildProcess(
      descendants,
      helperProcess.pid,
      fixture,
      "native vendor",
    );
    const inAppHelperPid = helperProcess.pid;
    const inAppVendorPid = vendorProcess.pid;
    Object.assign(loginDiagnostics, { helperPid: inAppHelperPid, vendorPid: inAppVendorPid });
    const inAppDescendants = descendants.map(({ pid, executablePath, birth }) => ({
      pid,
      role:
        pid === inAppHelperPid
          ? "ConPTY helper"
          : pid === inAppVendorPid
            ? "in-app vendor"
            : `in-app descendant ${basename(executablePath) || "(path unreadable)"}`,
      birth,
    }));
    observedProcesses.push(...inAppDescendants);
    const inAppTree = [runnerProcess, workerProcess, ...inAppDescendants];
    // The vendor waits for the input and the other three wait for the vendor.
    const waitingPids = [inAppRunnerPid, inAppWorkerPid, inAppHelperPid, inAppVendorPid];
    expectProcessesAlive(
      inAppTree.filter(({ pid }) => waitingPids.includes(pid)),
      readBirths,
      "in-app processes that wait for the input did not read as alive:",
    );

    const oneShotInput = "one-shot-win32-code-77";
    protocol.atomicPrivateJson(inAppManifest.inputPath, {
      version: protocol.SETUP_LOGIN_PROTOCOL_VERSION,
      jobId: inAppManifest.jobId,
      executionId: inAppManifest.executionId,
      value: oneShotInput,
      submittedAt: new Date().toISOString(),
    });
    checkpoint("in_app_input_submitted");
    const { exit: inAppProcess, receipt: inAppReceipt } = await settleInAppOutcome({
      finished: inAppFinished,
      diagnostics: loginDiagnostics,
      paths: loginSidecarPaths(inAppJobDir),
      decodeReceipt: protocol.readRunnerResult,
      vocabulary: sidecarVocabulary,
      persist: () => checkpoint("in_app_runner_exited"),
    });

    // The client read above verifies disclosure. Only the acceptance test
    // pipes stdout, whose last inherited write can arrive late.
    assert(
      inAppProcess.stderr === "",
      "helper control frames or diagnostics escaped the production parser",
    );
    const durableReceipt = readFileSync(inAppManifest.resultPath, "utf8");
    assert(!durableReceipt.includes(oneShotInput), "in-app receipt persisted one-shot input");
    assert(!durableReceipt.includes("accounts.google.com"), "in-app receipt persisted OAuth URL");
    const consumedInput = readJsonIfPresent(inAppManifest.inputPath);
    assert(consumedInput?.consumed === true, "in-app input sidecar was not consumed");
    assert(
      !Object.hasOwn(consumedInput ?? {}, "value"),
      "consumed input sidecar retained the secret",
    );

    await expectProcessesGone(
      inAppTree,
      readBirths,
      5_000,
      "in-app ConPTY tree cleanup timed out; remaining",
    );

    inAppLogin = {
      exit: inAppProcess.code,
      signal: inAppProcess.signal,
      runnerPid: inAppRunnerPid,
      workerPid: inAppWorkerPid,
      helperPid: inAppHelperPid,
      vendorPid: inAppVendorPid,
      helperPath: expectedHelper,
      receipt: inAppReceipt,
      disclosureFlow: disclosure.flow,
    };
  } catch (error) {
    // Before the link and input that the facts describe are removed.
    fail(error);
    throw error;
  } finally {
    unlinkIfPresent(inAppManifest.deviceCodePath);
    unlinkIfPresent(inAppManifest.inputPath);
  }
  checkpoint("in_app_cleanup_complete");

  const controlEvidence = readEvidence(controlHome);
  const profileEvidence = readEvidence(homeA);
  for (const { pid, mode, command, birth } of controlEvidence) {
    observedProcesses.push({ pid, role: `console control ${mode} ${command}`, birth });
  }
  for (const { pid, mode, command, birth } of profileEvidence) {
    observedProcesses.push({ pid, role: `fake agy ${mode} ${command}`, birth });
  }
  assert(
    controlEvidence.some((row) => row.mode === "interactive"),
    "control evidence is absent",
  );
  assert(
    profileEvidence.some((row) => row.mode === "interactive"),
    "client_pty evidence is absent",
  );
  assert(!existsSync(join(homeB, EVIDENCE_FILE)), "disabled profile B was probed");

  checkpoint("complete");
  resultFile.close({
    ok: true,
    stage,
    workerPid: process.pid,
    observedProcesses,
    survivorControl,
    paths: {
      config: configured.path,
      homeA,
      homeB,
      controlHome,
      evidenceA: join(homeA, EVIDENCE_FILE),
      evidenceB: join(homeB, EVIDENCE_FILE),
      controlEvidence: join(controlHome, EVIDENCE_FILE),
      browserSentinel,
    },
    control: {
      status: control.status,
      stdout: control.stdout,
      evidence: controlEvidence,
    },
    model,
    quota: quotaResult,
    timeout: { result: timeoutResult, pids: timeoutPids },
    browserSentinelBeforeClientPty,
    browserSentinelAfterClientPty,
    login: {
      exit: loginProcess.code,
      signal: loginProcess.signal,
      runnerPid: loginRunnerPid,
      receipt: loginReceipt,
    },
    inAppLogin,
    evidence: profileEvidence,
  });
} catch (error) {
  fail(error);
}

// A login that is still running would hold this process open, so a timer ends it
// after a second, as in `exitAfterOutputFlush`: calling exit() at once can hang
// (nodejs/node#64274). The login itself is left to the console host's Job.
if (process.exitCode === 1) setTimeout(() => process.exit(), 1_000).unref();

function credentialProfile(profileId, displayName, isolationLocator, enabled) {
  return {
    profile_id: profileId,
    harness_id: "agy",
    display_name: displayName,
    credential_kind: "config_dir_login",
    isolation_locator: isolationLocator,
    secret_ref: null,
    enabled,
    created_at: null,
  };
}

function parseArgs(args) {
  const parsed = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!name?.startsWith("--") || value === undefined) {
      throw new Error(
        "usage: win32-agy-print-acceptance-worker --repo-root DIR --fixture EXE --root DIR --result FILE",
      );
    }
    parsed.set(name.slice(2), value);
  }
  return parsed;
}

function required(values, name) {
  const value = values.get(name);
  if (!value) throw new Error(`missing --${name}`);
  return value;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function readJsonIfPresent(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function unlinkIfPresent(path) {
  if (existsSync(path)) unlinkSync(path);
}

function readEvidence(home) {
  const path = join(home, EVIDENCE_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const fields = line.split("\t");
      if (fields.length !== 12 || fields[0] !== "FAKE") {
        throw new Error("fake agy wrote malformed evidence");
      }
      return {
        mode: fields[1],
        command: fields[2],
        pid: Number(fields[3]),
        consoleCodePage: Number(fields[4]),
        windowPresent: fields[5] === "1",
        coninAvailable: fields[6] === "1",
        stdinEof: fields[7] === "1",
        homeMatchesUserProfile: fields[8] === "1",
        autoUpdateDisabled: fields[9] === "1",
        providerKeysAbsent: fields[10] === "1",
        birth: fields[11],
      };
    });
}

function parsePidLine(output) {
  const match = /PIDS\|([1-9][0-9]*)\|([1-9][0-9]*)\|END/.exec(output);
  if (!match) throw new Error("hanging fake agy did not disclose exact PIDs");
  return { vendor: Number(match[1]), descendant: Number(match[2]) };
}

function readWindowsProcessSnapshot(rootPid) {
  assert(Number.isSafeInteger(rootPid) && rootPid > 0, "process snapshot root PID was invalid");
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
  const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$parents = @(${rootPid})`,
    "$rows = @()",
    "for ($depth = 0; $depth -lt 2; $depth += 1) {",
    "  $next = @()",
    "  foreach ($parent in $parents) {",
    '    $children = @(Get-CimInstance Win32_Process -Filter ("ParentProcessId = {0}" -f $parent))',
    "    $rows += @($children | ForEach-Object {",
    "  [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; executablePath = [string]$_.ExecutablePath }",
    "    })",
    "    $next += @($children | ForEach-Object { [int]$_.ProcessId })",
    "  }",
    "  $parents = $next",
    "}",
    "[Console]::Out.Write((ConvertTo-Json -InputObject $rows -Compress))",
  ].join("; ");
  const result = spawnSync(
    powershell,
    ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", script],
    {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  assert(result.error === undefined, "Win32 process snapshot failed to spawn");
  assert(result.status === 0, "Win32 process snapshot failed");
  assert(result.signal === null, "Win32 process snapshot exited by signal");
  const parsed = JSON.parse(result.stdout);
  const rows = (Array.isArray(parsed) ? parsed : [parsed])
    .map((row) => ({
      pid: Number(row.pid),
      ppid: Number(row.ppid),
      executablePath: typeof row.executablePath === "string" ? row.executablePath : "",
    }))
    .filter((row) => row.pid > 0); // Win32_Process includes the idle pseudo-process at PID 0.
  assert(
    rows.every(
      (row) =>
        Number.isSafeInteger(row.pid) &&
        row.pid > 0 &&
        Number.isSafeInteger(row.ppid) &&
        row.ppid >= 0,
    ),
    "Win32 process snapshot was malformed",
  );
  return rows;
}

function exactChildProcess(rows, parentPid, expectedPath, label) {
  const matches = rows.filter(
    (row) => row.ppid === parentPid && sameWindowsPath(row.executablePath, expectedPath),
  );
  assert(matches.length === 1, `${label} process chain was not exact`);
  return matches[0];
}

function sameWindowsPath(actual, expected) {
  return resolve(actual).toLowerCase() === resolve(expected).toLowerCase();
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`${label} timed out`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
}

function waitForChild(child, diagnostics) {
  return new Promise((resolveChild, rejectChild) => {
    child.once("error", rejectChild);
    child.once("close", (code, signal) => {
      diagnostics.runnerExit = { code, signal };
      resolveChild({ code, signal });
    });
  });
}

function collectChild(child, loginUrl, observe) {
  if (!child.stdout || !child.stderr) throw new Error("child output pipes were not created");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
    observe({
      stdoutBytes: Buffer.byteLength(stdout),
      codeEchoObserved: stdout.includes("CODE:"),
      ...signInUrlFacts(stdout, loginUrl),
    });
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
    observe({ stderrBytes: Buffer.byteLength(stderr) });
  });
  return new Promise((resolveChild, rejectChild) => {
    child.once("error", rejectChild);
    child.once("exit", (code, signal) => observe({ runnerExit: { code, signal } }));
    child.once("close", (code, signal) => {
      observe({ runnerClosed: true });
      resolveChild({ code, signal, stdout, stderr });
    });
  });
}
