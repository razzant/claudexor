import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SetupLoginDisclosureFlow,
  SetupLoginRunnerState,
  SetupNativeCommandErrorCode,
} from "@claudexor/schema";
import { describe, expect, it, vi } from "vitest";
import {
  FIXTURE_SIGN_IN_URL,
  loginSidecarFacts,
  loginSidecarPaths,
  openResultFile,
  preferCapturedSidecars,
  readLoginSidecars,
  settleInAppOutcome,
  type LoginSidecarFacts,
  type LoginSidecarPaths,
} from "../../../scripts/lib/win32-agy-acceptance-diagnostics.mjs";
import {
  describeProcesses,
  expectProcessesAlive,
  expectProcessesGone,
  observeProcesses,
  parseProcessBirths,
  processBirthReader,
  remainingProcesses,
  unrecordedProcesses,
  type BirthReader,
  type ObservedProcess,
} from "../../../scripts/lib/win32-observed-processes.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "..", "..");
const fixture = resolve(
  repoRoot,
  "packages",
  "core",
  "dist",
  "native-test",
  "claudexor-conpty-test-child.exe",
);
const worker = resolve(repoRoot, "scripts", "win32-agy-print-acceptance-worker.mjs");
const sidecarVocabulary = {
  errorCodes: SetupNativeCommandErrorCode.options,
  flows: SetupLoginDisclosureFlow.options,
  stages: SetupLoginRunnerState.shape.stage.options,
};

interface FakeEvidence {
  mode: "print" | "hang" | "interactive";
  command: "model" | "quota";
  pid: number;
  consoleCodePage: number;
  windowPresent: boolean;
  coninAvailable: boolean;
  stdinEof: boolean;
  homeMatchesUserProfile: boolean;
  autoUpdateDisabled: boolean;
  providerKeysAbsent: boolean;
  birth: string;
}

interface LoginDiagnostics {
  job: string;
  runnerPid: number;
  workerPid?: number;
  helperPid?: number;
  vendorPid?: number;
  runnerExit?: { code: number | null; signal: NodeJS.Signals | null };
  runnerClosed?: boolean;
  stdoutBytes?: number;
  stderrBytes?: number;
  codeEchoObserved?: boolean;
  urlEndingObserved?: boolean;
  stdoutUrl?: LoginSidecarFacts["disclosure"]["url"];
  sidecars?: LoginSidecarFacts;
}

interface AcceptanceSummary {
  ok: boolean;
  stage?: string;
  workerPid: number;
  observedProcesses: ObservedProcess[];
  survivorControl?: ObservedProcess;
  error?: string;
  loginDiagnostics?: LoginDiagnostics;
  paths: {
    config: string;
    evidenceB: string;
    browserSentinel: string;
  };
  control: { status: number; evidence: FakeEvidence[] };
  model: { kind: string; modelId: string | null };
  quota: {
    snapshots: Array<{
      subject: { subject_id: string };
      constraints: Array<{
        id: string;
        used_ratio: number | null;
        window_seconds: number | null;
        applies_to_unspecified_model?: boolean;
      }>;
    }>;
    absences: unknown[];
  };
  timeout: {
    result: { kind: string; reason?: string };
    pids: { vendor: number; descendant: number };
  };
  browserSentinelBeforeClientPty: boolean;
  browserSentinelAfterClientPty: boolean;
  login: {
    exit: number;
    signal: NodeJS.Signals | null;
    runnerPid: number;
    receipt: {
      commandStarted: boolean;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      errorCode?: string;
    } | null;
  };
  inAppLogin: {
    exit: number;
    signal: NodeJS.Signals | null;
    runnerPid: number;
    workerPid: number;
    helperPid: number;
    vendorPid: number;
    helperPath: string;
    receipt: {
      commandStarted: boolean;
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      errorCode?: string;
      outputTail?: string;
    } | null;
    disclosureFlow: string;
  };
  evidence: FakeEvidence[];
}

describe.skipIf(process.platform !== "win32")("Win32 agy acceptance", () => {
  it("covers console-free print, client_pty, and daemon-hosted ConPTY", async () => {
    // Vitest ends this test after 90 s and would report only that, and every look at processes
    // blocks. So all waiting shares one monotonic clock: the run ends by 75 s, the looks before
    // the cleanup by 82 s and the cleanup by 87 s.
    const started = performance.now();
    expect(existsSync(fixture), `missing native fixture: ${fixture}`).toBe(true);
    expect(existsSync(worker), `missing acceptance worker: ${worker}`).toBe(true);
    const root = mkdtempSync(join(tmpdir(), "claudexor-win32-agy-"));
    const resultPath = join(root, "acceptance-result.json");
    const child = spawn(
      fixture,
      ["--console-host", process.execPath, ...workerCommand(root, resultPath)],
      {
        cwd: repoRoot,
        windowsHide: true,
        shell: false,
        detached: false,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (!child.pid) throw new Error("console host PID was not assigned");
    const readBirths = processBirthReader(fixture, started + 82_000);
    const consoleHost = observeProcesses([{ pid: child.pid, role: "console host" }], readBirths);
    const run: CollectedChild = { code: null, signal: null, stdout: "", stderr: "" };
    let summary: AcceptanceSummary | null = null;
    // What the host's Job still held and the worker had not recorded.
    let unrecorded: ObservedProcess[] = [];
    let runFailure: { error: unknown } | undefined;
    try {
      try {
        const runLimit = started + 75_000 - performance.now();
        await withTimeout(collect(child, run), runLimit, "agy acceptance console host");
      } catch (error) {
        const record = readRecord(resultPath);
        summary = record.summary;
        // Capture typed facts before finally ends the tree and deletes its
        // sidecars. Never include the pasted input, OAuth URL, or raw output.
        const end = errorMessage(error);
        throw new Error(describeFailure(root, record, run, readBirths, [], end));
      }
      const record = readRecord(resultPath);
      summary = record.summary;
      // The host's Job names what is left even if there is no usable record.
      unrecorded = unrecordedProcesses(run.stdout, recordedProcesses(summary));
      // A worker that failed on its own carries the same typed facts.
      const failure =
        run.report?.workerExit === 0 && run.report.job === "listed" && summary?.ok === true
          ? undefined
          : describeFailure(root, record, run, readBirths, unrecorded);
      expect(run.report, failure).toEqual({ workerExit: 0, job: "listed" });
      expect(run.signal, failure).toBeNull();
      expect(summary?.ok, failure).toBe(true);
      if (!summary?.ok) throw new Error(summary?.error ?? "acceptance worker failed");

      expect(parseConsoleState(run.stdout, "HOST_BEFORE")).toEqual({
        consoleCodePage: 0,
        windowPresent: false,
        windowVisible: false,
        coninAvailable: false,
      });
      const hostAfter = parseConsoleState(run.stdout, "HOST_AFTER");
      expect(hostAfter.consoleCodePage).toBeGreaterThan(0);
      expect(hostAfter.coninAvailable).toBe(true);

      expect(summary.paths.config).toBe(join(root, "config.yaml"));
      expect(existsSync(summary.paths.config)).toBe(true);
      expect(summary.model).toEqual({
        kind: "authenticated",
        modelId: "gemini-3.7-flash-high",
      });
      expect(summary.quota.absences).toEqual([]);
      expect(summary.quota.snapshots).toHaveLength(1);
      expect(summary.quota.snapshots[0]?.subject.subject_id).toBe("agy-win-a");
      expect(summary.quota.snapshots[0]?.constraints).toEqual([
        expect.objectContaining({
          id: "gemini-weekly",
          used_ratio: 0.75,
          window_seconds: 7 * 24 * 60 * 60,
          applies_to_unspecified_model: true,
        }),
      ]);

      const printEvidence = summary.evidence.filter(
        (row) => row.mode === "print" || row.mode === "hang",
      );
      expect(printEvidence.filter((row) => row.mode === "print")).toHaveLength(3);
      expect(printEvidence.filter((row) => row.mode === "hang")).toHaveLength(1);
      expect(printEvidence.filter((row) => row.command === "quota")).toHaveLength(1);
      for (const row of printEvidence) {
        expect(row).toMatchObject({
          consoleCodePage: 0,
          windowPresent: false,
          coninAvailable: false,
          stdinEof: true,
          homeMatchesUserProfile: true,
          autoUpdateDisabled: true,
          providerKeysAbsent: true,
        });
      }
      const clientPty = summary.evidence.filter((row) => row.mode === "interactive");
      expect(clientPty).toHaveLength(1);
      expect(clientPty[0]).toMatchObject({
        command: "model",
        coninAvailable: true,
        homeMatchesUserProfile: true,
        autoUpdateDisabled: true,
        providerKeysAbsent: true,
      });
      expect(clientPty[0]!.consoleCodePage).toBeGreaterThan(0);

      expect(summary.control.status).toBe(0);
      expect(summary.control.evidence).toHaveLength(1);
      expect(summary.control.evidence[0]).toMatchObject({
        mode: "interactive",
        coninAvailable: true,
        homeMatchesUserProfile: true,
        autoUpdateDisabled: true,
        providerKeysAbsent: true,
      });
      expect(summary.control.evidence[0]!.consoleCodePage).toBeGreaterThan(0);
      expect(existsSync(summary.paths.evidenceB)).toBe(false);
      expect(summary.browserSentinelBeforeClientPty).toBe(false);
      expect(summary.browserSentinelAfterClientPty).toBe(true);
      expect(existsSync(summary.paths.browserSentinel)).toBe(true);

      expect(summary.timeout.result).toMatchObject({
        kind: "failed",
        reason: "termination_unconfirmed",
      });
      expect(summary.login.exit).toBe(0);
      expect(summary.login.signal).toBeNull();
      expect(summary.login.runnerPid).toBeGreaterThan(0);
      expect(summary.login.receipt).toMatchObject({
        commandStarted: true,
        exitCode: 0,
        signal: null,
      });
      expect(summary.login.receipt).not.toHaveProperty("errorCode");
      expect(summary.inAppLogin.helperPath).toBe(
        resolve(repoRoot, "packages", "core", "dist", "native", "claudexor-conpty-helper.exe"),
      );
      expect(summary.inAppLogin).toMatchObject({
        exit: 0,
        signal: null,
        disclosureFlow: "oauth_url_input",
      });
      expect(summary.inAppLogin.receipt).toMatchObject({
        commandStarted: true,
        exitCode: 0,
        signal: null,
      });
      expect(summary.inAppLogin.receipt).not.toHaveProperty("errorCode");
      expect(summary.inAppLogin.receipt).not.toHaveProperty("outputTail");
      const inAppPids = [
        summary.inAppLogin.runnerPid,
        summary.inAppLogin.workerPid,
        summary.inAppLogin.helperPid,
        summary.inAppLogin.vendorPid,
      ];
      expect(inAppPids.every((pid) => pid > 0)).toBe(true);
      expect(new Set(inAppPids).size).toBe(inAppPids.length);
      const evidence = [...summary.evidence, ...summary.control.evidence];
      for (const row of evidence) {
        expect(row.pid).toBeGreaterThan(0);
      }

      // Every process the run names is one the survivor check looks for.
      expect(summary.observedProcesses.map(({ pid }) => pid)).toEqual(
        expect.arrayContaining([
          summary.workerPid,
          summary.timeout.pids.vendor,
          summary.timeout.pids.descendant,
          summary.login.runnerPid,
          ...inAppPids,
          ...evidence.map(({ pid }) => pid),
        ]),
      );
      await expectProcessesGone(
        [...summary.observedProcesses, ...unrecorded],
        readBirths,
        5_000,
        "processes survived cleanup:",
      );
      // The worker left one process running on purpose. The host's Job named it,
      // and it is still alive: a real survivor would have been seen as well.
      const control = summary.survivorControl!;
      expect(parseProcessBirths(run.stdout).get(control.pid)).toBe(control.birth);
      expectProcessesAlive([control], readBirths, "the survivor control did not read as alive:");
    } catch (error) {
      runFailure = { error };
      throw error;
    } finally {
      // The run's own failure carries its stage, exit and receipt facts; a
      // cleanup failure is appended to it, never put in its place.
      await cleanUpAfter(runFailure, async () => {
        // The host is the only process this test stops, through its own handle.
        // Its Job then ends everything the run started and nothing else.
        child.kill();
        const processes = [...consoleHost, ...recordedProcesses(summary), ...unrecorded];
        const readFinalBirths = processBirthReader(fixture, started + 87_000);
        await confirmCleanup(processes, readFinalBirths, root, 5_000);
      });
    }
  }, 90_000);

  it("reports a worker's crash code and its Job while the console host still runs", async () => {
    expect(existsSync(fixture), `missing native fixture: ${fixture}`).toBe(true);
    // The exit status of a Windows process that aborts, 0xC0000409, as Node takes it.
    const crash = ["-e", "process.exit(-1073740791)"];
    const host = spawn(fixture, ["--console-host", process.execPath, ...crash], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!host.pid) throw new Error("console host PID was not assigned");
    try {
      const readBirths = processBirthReader(fixture);
      const running = observeProcesses([{ pid: host.pid, role: "console host" }], readBirths);
      expect(await withTimeout(collect(host), 15_000, "console host")).toMatchObject({
        code: null,
        signal: null,
        report: { workerExit: 0xc0000409, job: "listed" },
      });
      expectProcessesAlive(running, readBirths, "the console host did not read as alive:");
    } finally {
      host.kill();
    }
  });
});

// Portable controls of the failure path above: a real child exits, the worker's
// own outcome check reads real sidecars through the real receipt decoder, and
// the summary goes through the same reader and message as the acceptance.
describe("Win32 agy acceptance failure facts", () => {
  const privateOutput =
    "CODE: one-shot-win32-code-77 https://accounts.google.com/o/oauth2/auth?state=claudexor-conpty-fixture";

  it("pass a clean in-app outcome through the worker's check", async () => {
    await withInAppJob(async (_root, paths, protocol) => {
      protocol.atomicPrivateJson(paths.receipt, runnerReceipt({}));
      const runner = exitingChild(0);
      const diagnostics: LoginDiagnostics = { job: "in-app-job", runnerPid: runner.pid };
      let persisted = 0;
      const outcome = await settleInAppOutcome({
        finished: runner.finished,
        diagnostics,
        paths,
        decodeReceipt: protocol.readRunnerResult,
        vocabulary: sidecarVocabulary,
        persist: () => (persisted += 1),
      });
      expect(outcome.exit).toMatchObject({ code: 0, signal: null });
      expect(outcome.receipt).toMatchObject({ commandStarted: true, exitCode: 0, signal: null });
      expect(persisted).toBe(1);
    });
  });

  it("keep the captured exit-1 facts after input and receipt cleanup", async () => {
    await withInAppJob(async (root, paths, protocol) => {
      protocol.atomicPrivateJson(
        paths.receipt,
        runnerReceipt({
          exitCode: 1,
          errorCode: "terminal_transport_failed",
          outputTail: privateOutput,
        }),
      );
      protocol.atomicPrivateJson(paths.disclosure, {
        ...loginJob,
        flow: "oauth_url_input",
        verificationUrl: FIXTURE_SIGN_IN_URL,
        userCode: "",
        disclosedAt: submittedAt,
      });
      protocol.atomicPrivateJson(paths.input, { ...loginJob, consumed: true, submittedAt });
      writeFileSync(paths.state, JSON.stringify({ ...loginJob, stage: "running" }));
      const runner = exitingChild(1);
      const diagnostics: LoginDiagnostics = { job: "in-app-job", runnerPid: runner.pid };
      const persisted: string[] = [];
      await expect(
        settleInAppOutcome({
          finished: runner.finished,
          diagnostics,
          paths,
          decodeReceipt: protocol.readRunnerResult,
          vocabulary: sidecarVocabulary,
          persist: () => persisted.push(JSON.stringify(diagnostics)),
        }),
      ).rejects.toThrow("in-app runner exited 1");
      // The facts were kept and persisted before the exit check failed.
      expect(persisted.map((text) => JSON.parse(text))).toEqual([diagnostics]);
      rmSync(paths.disclosure);
      rmSync(paths.input);
      rmSync(paths.receipt);

      const message = failureMessage(root, diagnostics);
      expect(message).not.toContain("one-shot-win32-code-77");
      expect(message).not.toContain("accounts.google.com");
      expect(message.slice(0, message.indexOf("; login="))).toBe(
        `in-app runner exited 1; worker exited 1; job=listed; stage=in_app_runner_exited; remaining=${runner.pid} alive (in-app runner)`,
      );
      const inApp = loginFacts(message);
      expect(inApp.runnerExit).toEqual({ code: 1, signal: null });
      expect(inApp.sidecars).toEqual({
        disclosure: {
          source: "worker",
          exists: true,
          readable: true,
          flow: "oauth_url_input",
          url: "complete",
          userCodeEmpty: true,
        },
        input: {
          source: "worker",
          exists: true,
          readable: true,
          consumed: true,
          valueRetained: false,
        },
        state: { source: "worker", exists: true, readable: true, stage: "running" },
        receipt: {
          source: "worker",
          exists: true,
          readable: true,
          commandStarted: true,
          exitCode: 1,
          signal: null,
          errorCode: "terminal_transport_failed",
          decoded: true,
        },
      });
    });
  });

  it("keep the exit facts when the receipt is malformed", async () => {
    await withInAppJob(async (root, paths, protocol) => {
      writeFileSync(paths.receipt, '{"commandStarted":true,"exitCode":');
      const runner = exitingChild(1);
      const diagnostics: LoginDiagnostics = { job: "in-app-job", runnerPid: runner.pid };
      await expect(
        settleInAppOutcome({
          finished: runner.finished,
          diagnostics,
          paths,
          decodeReceipt: protocol.readRunnerResult,
          vocabulary: sidecarVocabulary,
          persist: () => undefined,
        }),
      ).rejects.toThrow("in-app runner exited 1");

      // A file that appears after the worker's snapshot cannot fill in missing state.
      writeFileSync(paths.state, JSON.stringify({ ...loginJob, stage: "running" }));
      const inApp = loginFacts(failureMessage(root, diagnostics));
      expect(inApp.sidecars.state).toEqual({
        source: "worker",
        exists: false,
        readable: false,
        stage: null,
      });
      expect(inApp.runnerExit).toEqual({ code: 1, signal: null });
      expect(inApp.sidecars.receipt).toEqual({
        source: "worker",
        exists: true,
        readable: false,
        commandStarted: null,
        exitCode: null,
        signal: null,
        errorCode: null,
        decoded: false,
      });
    });
  });

  it("keep the exit facts when the receipt decoder throws", async () => {
    await withInAppJob(async (root, paths, protocol) => {
      protocol.atomicPrivateJson(paths.receipt, runnerReceipt({ exitCode: 1 }));
      const runner = exitingChild(1);
      const diagnostics: LoginDiagnostics = { job: "in-app-job", runnerPid: runner.pid };
      await expect(
        settleInAppOutcome({
          finished: runner.finished,
          diagnostics,
          paths,
          decodeReceipt: () => {
            throw new Error("receipt decoder failed");
          },
          vocabulary: sidecarVocabulary,
          persist: () => undefined,
        }),
      ).rejects.toThrow("receipt decoder failed");

      const inApp = loginFacts(failureMessage(root, diagnostics));
      expect(inApp.runnerExit).toEqual({ code: 1, signal: null });
      expect(inApp.sidecars.receipt).toMatchObject({ source: "worker", exitCode: 1 });
      expect(inApp.sidecars.receipt).not.toHaveProperty("decoded");
    });
  });

  it.each(["awaiting_permit", "running"])(
    "read a late %s state only when the worker captured none",
    async (stage) => {
      await withInAppJob(async (root, paths) => {
        writeFileSync(paths.state, JSON.stringify({ ...loginJob, stage }));
        // The host timed out while the worker still waited: progress, no failure.
        const resultPath = join(root, "acceptance-result.json");
        openResultFile(resultPath).update({
          ok: false,
          stage: "in_app_runner_started",
          observedProcesses: [],
          loginDiagnostics: { job: "in-app-job", runnerPid: 0 },
        });
        const run: CollectedChild = { code: null, signal: null, stdout: "", stderr: "" };
        const message = describeFailure(
          root,
          readRecord(resultPath),
          run,
          sameBirths,
          [],
          "host timed out",
        );
        expect(message.slice(0, message.indexOf("; login="))).toBe(
          "the worker stored no failure; host timed out; worker printed no failure; stderr=0 bytes so far; stage=in_app_runner_started; remaining=none",
        );
        expect(loginFacts(message).sidecars).toEqual({
          disclosure: {
            source: "test",
            exists: false,
            readable: false,
            flow: null,
            url: null,
            userCodeEmpty: null,
          },
          input: {
            source: "test",
            exists: false,
            readable: false,
            consumed: false,
            valueRetained: false,
          },
          state: { source: "test", exists: true, readable: true, stage },
          receipt: {
            source: "test",
            exists: false,
            readable: false,
            commandStarted: null,
            exitCode: null,
            signal: null,
            errorCode: null,
          },
        });
      });
    },
  );

  it("keep a crashed worker, an unlisted Job and the running host apart, without raw output", async () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-win32-agy-host-"));
    // Stands in for the console host, which only Windows has. A login wrote to both pipes, and the
    // host stays after its report. It ends by itself, so a missed report cannot leave it behind.
    const stdout = [
      "WORKER_STAGE|in_app_input_submitted|END",
      privateOutput,
      "WORKER_STAGE|in_app_runner_exited|END",
      'WORKER_FAILURE|"in-app runner exited 1"|END',
      "HOST_REPORT|3221226505|error-5|END\n",
    ].join("\n");
    const host = spawn(
      process.execPath,
      [
        "-e",
        "const [stdout, stderr] = process.argv.slice(1); process.stderr.write(stderr); process.stdout.write(stdout); setTimeout(() => {}, 10_000);",
        stdout,
        privateOutput,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      const completed = await collect(host);
      expect(completed).toMatchObject({
        code: null,
        signal: null,
        report: { workerExit: 3221226505, job: "error-5" },
      });
      // The file refused the last stage and the failure, so the record is one stage behind.
      const resultPath = join(root, "acceptance-result.json");
      openResultFile(resultPath).update({
        ok: false,
        stage: "in_app_input_submitted",
        observedProcesses: [],
      });
      const message = describeFailure(root, readRecord(resultPath), completed, sameBirths);
      expect(message).toBe(
        `the worker stored no failure; worker exited 3221226505; job=error-5; worker printed "in-app runner exited 1"; stderr=${Buffer.byteLength(completed.stderr)} bytes so far; stage=in_app_runner_exited; remaining=none; login=null`,
      );
    } finally {
      host.kill();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["missing", "ENOENT", (_path: string) => undefined],
    // JSON.parse quotes the text it rejects, so its own message must not be used.
    ["cut short", "malformed", (path: string) => writeFileSync(path, `{"error":"${privateOutput}`)],
    ["unreadable", "E[A-Z]+", (path: string) => mkdirSync(path)],
  ])("name what is still known when the worker's record is %s", (_case, problem, spoil) => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-win32-agy-record-"));
    try {
      const resultPath = join(root, "acceptance-result.json");
      spoil(resultPath);
      const record = readRecord(resultPath);
      const run: CollectedChild = {
        code: null,
        signal: null,
        report: { workerExit: 1, job: "listed" },
        stdout: [
          "WORKER_STAGE|starting|END",
          "WORKER_STAGE|in_app_input_submitted|END",
          privateOutput,
          "BIRTH|4242|1|END",
          "HOST_REPORT|1|listed|END",
        ].join("\r\n"),
        stderr: `${privateOutput}\nTypeError [ERR_INVALID_ARG_TYPE]: ${privateOutput}\n`,
      };
      const lost = `^the worker's record is unusable: ${problem}; `;
      const unrecorded = unrecordedProcesses(run.stdout, recordedProcesses(record.summary));
      const message = describeFailure(root, record, run, sameBirths, unrecorded);
      expect(message).toMatch(new RegExp(lost));
      expect(message.replace(new RegExp(lost), "")).toBe(
        `worker exited 1; job=listed; worker printed no failure; stderr=${run.stderr.length} bytes so far (TypeError [ERR_INVALID_ARG_TYPE]); stage=in_app_input_submitted; remaining=4242 alive (unrecorded); login=null`,
      );

      // This host has ended, so its stderr is complete. It gave no Job list, and no stage line
      // means that its worker never began.
      const ended: CollectedChild = { code: 80, signal: null, stdout: "", stderr: "" };
      expect(describeFailure(root, record, ended, sameBirths).replace(new RegExp(lost), "")).toBe(
        "console host exited 80 without a report; worker printed no failure; stderr=0 bytes; stage=not_started; remaining=unknown; login=null",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("append a cleanup failure to the run's failure instead of replacing it", async () => {
    const runFailure = new Error(
      'in-app runner exited 1; stage=in_app_runner_exited; login={"runnerExit":{"code":1,"signal":null}}',
    );
    const survivors = [{ pid: 4242, role: "console host", birth: "1" }];
    const survived = "processes survived cleanup: 4242 unknown error-5 (console host)";
    // A refused read leaves the process undecided, so it is not proven gone.
    const refused: BirthReader = (pids) => new Map(pids.map((pid) => [pid, "error-5"]));
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const roots = [0, 1].map(() => mkdtempSync(join(tmpdir(), "claudexor-win32-agy-cleanup-")));
    try {
      const combined = await cleanUpAfter({ error: runFailure }, () =>
        confirmCleanup(survivors, refused, roots[0]!, 50),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(combined).toBeInstanceOf(AggregateError);
      expect((combined as AggregateError).message).toBe(
        `${runFailure.message}; cleanup also failed: ${survived}`,
      );
      expect((combined as AggregateError).errors[0]).toBe(runFailure);
      expect((combined as AggregateError).cause).toBe(runFailure);
      expect(existsSync(roots[0]!)).toBe(false);

      // Without a run failure the cleanup failure is reported on its own.
      await expect(
        cleanUpAfter(undefined, () => confirmCleanup(survivors, refused, roots[1]!, 50)),
      ).rejects.toThrow(survived);
      expect(existsSync(roots[1]!)).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      for (const root of roots) rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "come from the real worker, which stores its first failure and ends by itself",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "claudexor-win32-agy-worker-"));
      try {
        const resultPath = join(root, "acceptance-result.json");
        const child = spawn(process.execPath, workerCommand(root, resultPath), {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const error = "Windows acceptance worker requires win32";
        expect(await collect(child)).toMatchObject({
          code: 1,
          signal: null,
          stdout: `WORKER_STAGE|starting|END\nWORKER_FAILURE|"${error}"|END\n`,
        });
        expect(readRecord(resultPath).summary).toEqual({
          ok: false,
          stage: "starting",
          workerPid: child.pid,
          observedProcesses: [],
          error,
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

function workerCommand(root: string, resultPath: string): string[] {
  const options = { "repo-root": repoRoot, fixture, root, result: resultPath };
  return [worker, ...Object.entries(options).flatMap(([name, value]) => [`--${name}`, value])];
}

interface ProtocolModule {
  atomicPrivateJson(path: string, value: unknown): void;
  readRunnerResult(path: string): unknown;
}

const loginJob = { version: 2, jobId: "setup-win32-agy-in-app", executionId: "win32-agy-in-app-1" };
const submittedAt = "2026-10-28T02:09:20.000Z";

function runnerReceipt(outcome: Record<string, unknown>): Record<string, unknown> {
  return {
    ...loginJob,
    commandDigest: "a".repeat(64),
    manifestDigest: "b".repeat(64),
    permitIssuedAt: submittedAt,
    commandStarted: true,
    exitCode: 0,
    signal: null,
    finishedAt: submittedAt,
    ...outcome,
  };
}

async function withInAppJob(
  run: (root: string, paths: LoginSidecarPaths, protocol: ProtocolModule) => Promise<void>,
): Promise<void> {
  const protocol = (await import(
    pathToFileURL(join(repoRoot, "packages", "cli", "dist", "setup-login-protocol.js")).href
  )) as ProtocolModule;
  const root = mkdtempSync(join(tmpdir(), "claudexor-win32-agy-facts-"));
  try {
    const jobDir = join(root, "in-app-job");
    mkdirSync(jobDir);
    await run(root, loginSidecarPaths(jobDir), protocol);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function exitingChild(code: number): { pid: number; finished: Promise<CollectedChild> } {
  const child = spawn(process.execPath, ["-e", `process.exit(${code})`], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (!child.pid) throw new Error("control child PID was not assigned");
  return { pid: child.pid, finished: collect(child) };
}

/** Run a cleanup after work that may have failed. Its failure is thrown alone
 * only when the work passed; otherwise it is appended to the work's failure,
 * which stays first and stays the cause. */
async function cleanUpAfter(
  workFailure: { error: unknown } | undefined,
  cleanUp: () => Promise<void>,
): Promise<void> {
  try {
    await cleanUp();
  } catch (cleanupError) {
    if (workFailure === undefined) throw cleanupError;
    throw new AggregateError(
      [workFailure.error, cleanupError],
      `${errorMessage(workFailure.error)}; cleanup also failed: ${errorMessage(cleanupError)}`,
      { cause: workFailure.error },
    );
  }
}

/** Wait for the recorded processes to go, then remove the run's root; a failed
 * removal is appended to a survivor failure the same way. */
async function confirmCleanup(
  processes: readonly ObservedProcess[],
  readBirths: BirthReader,
  root: string,
  timeoutMs: number,
): Promise<void> {
  let survivors: { error: unknown } | undefined;
  try {
    await expectProcessesGone(processes, readBirths, timeoutMs, "processes survived cleanup:");
  } catch (error) {
    survivors = { error };
    throw error;
  } finally {
    await cleanUpAfter(survivors, async () => rmSync(root, { recursive: true, force: true }));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The message the acceptance reports for a worker that failed with these
 * diagnostics, after its summary round-trips through the result file. */
function failureMessage(root: string, loginDiagnostics: LoginDiagnostics): string {
  const resultPath = join(root, "acceptance-result.json");
  openResultFile(resultPath).close({
    ok: false,
    stage: "in_app_runner_exited",
    workerPid: process.pid,
    observedProcesses: [{ pid: loginDiagnostics.runnerPid, role: "in-app runner", birth: "1" }],
    error: "in-app runner exited 1",
    loginDiagnostics,
  });
  const run: CollectedChild = {
    code: null,
    signal: null,
    report: { workerExit: 1, job: "listed" },
    stdout: "",
    stderr: "",
  };
  return describeFailure(root, readRecord(resultPath), run, sameBirths);
}

/** Answers for the native fixture, which only Windows has: nothing has ended. */
const sameBirths: BirthReader = (pids) => new Map(pids.map((pid) => [pid, "1"]));

function loginFacts(message: string) {
  return JSON.parse(message.slice(message.indexOf("login=") + "login=".length)) as {
    runnerExit?: { code: number | null; signal: string | null };
    sidecars: Record<keyof LoginSidecarFacts, Record<string, unknown>>;
  };
}

/** What a child has printed so far. Its `code` or `signal` comes once both pipes have closed. */
interface CollectedChild {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** What a console host that still runs says of its worker's exit and of its Job: `listed`, or the
   * error that hid it. */
  report?: { workerExit: number; job: string };
  stdout: string;
  stderr: string;
}

/** The worker's record, or why it cannot be used: the error code of the read, or `malformed`. */
interface WorkerRecord {
  summary: AcceptanceSummary | null;
  problem?: string;
}

/** A record can be lost at any stage, so this never throws: the host's facts must still be told. */
function readRecord(resultPath: string): WorkerRecord {
  try {
    return { summary: JSON.parse(readFileSync(resultPath, "utf8")) as AcceptanceSummary };
  } catch (error) {
    return { summary: null, problem: (error as NodeJS.ErrnoException).code ?? "malformed" };
  }
}

/** Every process the run recorded, with the one it left running on purpose. */
function recordedProcesses(summary: AcceptanceSummary | null): ObservedProcess[] {
  const { observedProcesses = [], survivorControl } = summary ?? {};
  return survivorControl ? [...observedProcesses, survivorControl] : observedProcesses;
}

/** What a failed or timed-out run reports: the worker's first failure, how the
 * run ended, and typed facts. The facts never hold the pasted input, the OAuth
 * URL or raw output, with or without a usable record. What the record lacks
 * comes from the marked lines that the worker prints on stdout. */
function describeFailure(
  root: string,
  { summary, problem }: WorkerRecord,
  run: CollectedChild,
  readBirths: BirthReader,
  unrecorded: readonly ObservedProcess[] = [],
  end = describeEnd(run),
): string {
  const observed = [...(summary?.observedProcesses ?? []), ...unrecorded];
  const remaining = remainingProcesses(observed, readBirths);
  // Without a record or a Job list nobody knows what the run started.
  const none = summary || run.report?.job === "listed" ? "none" : "unknown";
  const unstored = problem
    ? `the worker's record is unusable: ${problem}`
    : "the worker stored no failure";
  const printed = /WORKER_FAILURE\|(.*?)\|END/.exec(run.stdout)?.[1] ?? "no failure";
  // Record and lines can each lag behind: a file may refuse an update, a line may still be on its
  // way. A recorded stage that was printed as well keeps its place here, so the last one is latest.
  const lines = run.stdout.matchAll(/WORKER_STAGE\|([a-z_]+)\|END/g);
  const stages = new Set(Array.from(lines, ([, stage]) => stage));
  if (summary?.stage) stages.add(summary.stage);
  return [
    ...(summary?.error
      ? [summary.error, end]
      : [unstored, end, `worker printed ${printed}`, describeStderr(run)]),
    `stage=${[...stages].at(-1) ?? "not_started"}`,
    `remaining=${describeProcesses(remaining) || none}`,
    `login=${JSON.stringify(loginFailureDiagnostics(root, summary?.loginDiagnostics))}`,
  ].join("; ");
}

/** The worker's exit and the Job list are two facts of a host that still runs. */
function describeEnd({ code, signal, report }: CollectedChild): string {
  return report
    ? `worker exited ${report.workerExit}; job=${report.job}`
    : `console host exited ${String(code ?? signal)} without a report`;
}

/** Only the size of stderr and the kind of error that Node names there: a login may have written
 * the rest. `so far` says that more may follow, since the host reports on another pipe. */
function describeStderr({ code, signal, stderr }: CollectedChild): string {
  const open = code === null && signal === null;
  const kind = /^(?:Range|Reference|Syntax|Type)?Error(?: \[ERR_[A-Z0-9_]+\])?(?=:)/m.exec(stderr);
  const size = `stderr=${Buffer.byteLength(stderr)} bytes${open ? " so far" : ""}`;
  return kind ? `${size} (${kind[0]})` : size;
}

function loginFailureDiagnostics(root: string, diagnostics: LoginDiagnostics | undefined) {
  if (!diagnostics) return null;
  const paths = loginSidecarPaths(join(root, diagnostics.job));
  const late = loginSidecarFacts(readLoginSidecars(paths), sidecarVocabulary);
  return { ...diagnostics, sidecars: preferCapturedSidecars(diagnostics.sidecars, late) };
}

/** Collects a child into `run` until it ends; a run that times out keeps what came
 * before. The console host first reports its worker's exit and its Job list and
 * then stays, so that the test can look for survivors while that Job is still
 * open. The report ends the collection too: the host has no exit yet, and its
 * stderr may be incomplete. */
async function collect(
  child: ChildProcess,
  run: CollectedChild = { code: null, signal: null, stdout: "", stderr: "" },
): Promise<CollectedChild> {
  if (!child.stdout || !child.stderr) throw new Error("console host pipes were not created");
  child.stdout.on("data", (chunk: Buffer) => {
    run.stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    run.stderr += chunk.toString("utf8");
  });
  return await new Promise<CollectedChild>((resolveChild, rejectChild) => {
    child.stdout!.on("data", () => {
      const report = /HOST_REPORT\|([0-9]+)\|([^|\r\n]+)\|END/.exec(run.stdout);
      if (!report) return;
      run.report = { workerExit: Number(report[1]), job: report[2]! };
      resolveChild(run);
    });
    child.once("error", rejectChild);
    child.once("close", (code, signal) => resolveChild(Object.assign(run, { code, signal })));
  });
}

function parseConsoleState(
  output: string,
  label: string,
): {
  consoleCodePage: number;
  windowPresent: boolean;
  windowVisible: boolean;
  coninAvailable: boolean;
} {
  const match = new RegExp(`${label}\\|([0-9]+)\\|([01])\\|([01])\\|([01])\\|END`).exec(output);
  if (!match) throw new Error(`invalid ${label} console state`);
  return {
    consoleCodePage: Number(match[1]),
    windowPresent: match[2] === "1",
    windowVisible: match[3] === "1",
    coninAvailable: match[4] === "1",
  };
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
