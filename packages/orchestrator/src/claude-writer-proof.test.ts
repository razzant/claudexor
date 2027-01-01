import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runCliHarness } from "@claudexor/core";
import { HarnessRunSpec, type RunEvent } from "@claudexor/schema";
import { orderedAppender } from "@claudexor/util";
import { prepareMovedInvocation } from "../../harness-claude/src/account-switch.js";
import { formatRunEventLine } from "../../cli/src/live.js";
import { claudeWriterHooks, recordedClaudeWritersGone } from "./claude-writer-proof.js";
import { run } from "./inrun-continuity.test-support.js";
import { createRunEventLog } from "./runEventLog.js";
import { failedScopeOutcome, inProcessRunScopeCustodian } from "./runScope.js";

const rows = (path: string) =>
  readFileSync(path, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as RunEvent);

it("fix8 opening is on disk at spawn even if the engine stops before init or a terminal", async () => {
  const runDir = join(process.env.CLAUDEXOR_CONFIG_DIR!, "interrupted-run");
  mkdirSync(runDir);
  const eventsPath = join(runDir, "events.jsonl");
  const log = createRunEventLog(eventsPath, "interrupted-run", "fixture-task", {});
  try {
    await log.emitLanded("run.created", { mode: "ask" });
    const checks = { runDirs: [runDir], nativeSessionId: "previous-sid", holderProfileId: "a" };
    const priorExit = async (type: "started" | "completed", payload: Record<string, unknown>) => {
      await log.emitLanded("harness.event", {
        harness_id: "claude",
        credential_profile_id: "a",
        attempt_id: "a01",
        session_id: "a1",
        type,
        payload,
      });
    };
    await priorExit("started", { native_session_id: "previous-sid" });
    await priorExit("completed", { exit_code: 0 });
    expect(recordedClaudeWritersGone(checks)).toBe(true);
    const spec = HarnessRunSpec.parse({
      cwd: runDir,
      session_id: "a2",
      resume_session_id: "previous-sid",
      intent: "explain",
      prompt: "fixture",
    });
    const invocation = await prepareMovedInvocation(
      spec,
      claudeWriterHooks(
        (_type, payload) => log.emit("harness.event", payload),
        "a01",
        "a2",
        "previous-sid",
        "a",
        (_type, payload) => log.emitLanded("harness.event", payload, false),
      ),
      false,
      async () => "omitted",
      "fixture-prompt",
    );
    let atSpawn: RunEvent[] = [];
    let proofAtSpawn: boolean | undefined;
    for await (const _event of runCliHarness({
      ...invocation.launch(["--resume", "previous-sid"]),
      spec,
      bin: "fake-claude",
      parseEvent: () => null,
      spawn: async function* (_bin, _args, opts) {
        opts?.onLaunched?.();
        // Snapshot exactly here, before any stdout/exit/terminal can land.
        atSpawn = rows(eventsPath);
        proofAtSpawn = recordedClaudeWritersGone(checks);
        throw new Error("fixture: engine lost the process after dispatch");
      },
    })) {
      /* no run terminal in the crash snapshot */
    }
    expect(atSpawn.at(-1)).toMatchObject({
      type: "harness.event",
      payload: {
        session_id: "a2",
        payload: { code: "claude_native_resume_open", native_session_id: "previous-sid" },
      },
    });
    expect(proofAtSpawn).toBe(false);
  } finally {
    await orderedAppender.settledUnder(runDir);
    log.dispose();
  }
});

it("fix8 custody statuses are journal evidence and do not create live or CLI lines", async () => {
  const eventsPath = join(process.env.CLAUDEXOR_CONFIG_DIR!, "proof-events.jsonl");
  const published: RunEvent[] = [];
  const log = createRunEventLog(eventsPath, "proof-run", "fixture-task", {
    onEvent: (ev) => published.push(ev),
  });
  try {
    const hooks = claudeWriterHooks(
      (type, payload, publish) => log.emit(type, payload, publish),
      "a01",
      "a2",
      "previous-sid",
      "a",
      (type, payload, publish) => log.emitLanded(type, payload, publish),
    );
    await hooks.beforeClaudeResume();
    hooks.movedResumeWriterGone();
    await orderedAppender.settledUnder(process.env.CLAUDEXOR_CONFIG_DIR!);
    const recorded = rows(eventsPath);
    expect(recorded.map((ev) => ev.payload["payload"])).toEqual([
      { code: "claude_native_resume_open", native_session_id: "previous-sid" },
      { code: "claude_native_writer_reaped", native_session_id: "previous-sid" },
    ]);
    expect(recorded.map(formatRunEventLine)).toEqual([null, null]);
    expect(published).toEqual([]);
  } finally {
    log.dispose();
  }
});

it("fix8 a refused writer-journal landing prevents native spawn", async () => {
  const runDir = process.env.CLAUDEXOR_CONFIG_DIR!;
  const log = createRunEventLog(join(runDir, "declined.jsonl"), "declined-run", "fixture-task", {
    onEventPersist: () => {
      throw new Error("fixture journal sink refused the opening");
    },
  });
  const hooks = claudeWriterHooks(
    (type, payload) => log.emit(type, payload),
    "a01",
    "a2",
    "previous-sid",
    "a",
    (type, payload, publish) => log.emitLanded(type, payload, publish),
  );
  const spec = HarnessRunSpec.parse({
    cwd: runDir,
    session_id: "a2",
    resume_session_id: "previous-sid",
    intent: "explain",
    prompt: "fixture",
  });
  let launches = 0;
  try {
    const invocation = await prepareMovedInvocation(
      spec,
      hooks,
      false,
      async () => "omitted",
      "fixture-prompt",
    );
    const consume = async () => {
      for await (const _event of runCliHarness({
        ...invocation.launch(["--resume", "previous-sid"]),
        spec,
        bin: "fake-claude",
        parseEvent: () => null,
        spawn: async function* () {
          launches += 1;
        },
      })) {
        /* The fake subprocess should not be called. */
      }
    };
    const outcome = await consume().then(
      () => null,
      (error: Error) => error.message,
    );
    expect(launches).toBe(0);
    expect(outcome).toContain("fixture journal sink refused the opening");
  } finally {
    await orderedAppender.settledUnder(runDir).catch(() => {});
    log.dispose();
  }
});

it("fix8 explicit legacy resume dispatch before init has its own exit obligation", async () => {
  const runDir = process.env.CLAUDEXOR_CONFIG_DIR!;
  const log = createRunEventLog(
    join(runDir, "events.jsonl"),
    "legacy-dispatch-run",
    "fixture-task",
    {},
  );
  const check = { runDirs: [runDir], nativeSessionId: "sid", holderProfileId: "a" };
  const base = { harness_id: "claude", attempt_id: "a01", credential_profile_id: "a" };
  try {
    await log.emitLanded("harness.event", {
      ...base,
      session_id: "a1",
      type: "started",
      payload: { native_session_id: "sid" },
    });
    await log.emitLanded("harness.event", {
      ...base,
      session_id: "a1",
      type: "completed",
      payload: { exit_code: 0 },
    });
    await log.emitLanded("harness.started", {
      ...base,
      session_id: "a2",
      resume_session_id: "sid",
    });
    expect(recordedClaudeWritersGone(check)).toBe(false);
    await log.emitLanded("harness.event", {
      ...base,
      session_id: "a2",
      type: "completed",
      payload: { exit_code: 0 },
    });
    expect(recordedClaudeWritersGone(check)).toBe(true);
    await log.emitLanded("harness.event", {
      ...base,
      session_id: "a3",
      type: "started",
      payload: { native_session_id: "sid" },
    });
    await log.emitLanded("harness.event", {
      ...base,
      session_id: "a3",
      type: "completed",
      payload: { exit_code: 0, process_exit_observed: true, windows_job_pending: true },
    });
    expect(recordedClaudeWritersGone(check)).toBe(false);
  } finally {
    log.dispose();
  }
});

it("fix9 Stop ends a resume while the opening sink is pending, without a spawn", async () => {
  const controller = new AbortController();
  const spec = HarnessRunSpec.parse({
    cwd: process.env.CLAUDEXOR_CONFIG_DIR!,
    session_id: "stopped",
    resume_session_id: "previous-sid",
    intent: "explain",
    prompt: "fixture",
  });
  spec.extra["abortSignal"] = controller.signal;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => (entered = resolve));
  const invocation = await prepareMovedInvocation(
    spec,
    claudeWriterHooks(
      () => {},
      "a01",
      spec.session_id,
      "previous-sid",
      "a",
      () => {
        entered();
        return pending;
      },
    ),
    false,
    async () => "omitted",
    "fixture-prompt",
  );
  let launches = 0;
  const stream = runCliHarness({
    ...invocation.launch(["--resume", "previous-sid"]),
    spec,
    bin: "fake-claude",
    parseEvent: () => null,
    spawn: async function* () {
      launches++;
    },
  });
  const next = stream.next();
  await waiting;
  controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const observed = await Promise.race([
      next,
      new Promise<"still waiting">(
        (resolve) => (timer = setTimeout(resolve, 400, "still waiting")),
      ),
    ]);
    expect(observed).toMatchObject({ done: false, value: { type: "completed", aborted: true } });
    expect(launches).toBe(0);
  } finally {
    clearTimeout(timer);
    release();
    await next;
    await stream.return(undefined);
  }
  expect(launches).toBe(0);
});

it.each([true, false])(
  "a fresh Plan stopped by signal proves its writer gone only by its own reap (reaped=%s)",
  async (reaped) => {
    const stop = new AbortController();
    const survivor = { survivors: [1], unresolved: [] };
    const { result } = await run({
      mode: "plan",
      harnessId: "claude",
      profiles: ["a"],
      capabilities: { plan: true },
      input: { signal: stop.signal },
      // As on macOS and Windows, no census can settle this run's scope.
      deps: {
        runScopes: {
          ...inProcessRunScopeCustodian,
          settle: async () => failedScopeOutcome("fixture without a census"),
        },
      },
      scriptedLaunch: true,
      script: async function* ({ spec, emit, hooks }) {
        const invocation = await prepareMovedInvocation(
          spec,
          hooks,
          false,
          async () => "omitted",
          "fixture-prompt",
        );
        yield* runCliHarness({
          ...invocation.launch([]),
          spec,
          bin: "fake-claude",
          parseEvent: () => [emit({ type: "started", payload: { native_session_id: "sid" } })],
          spawn: async function* (_bin, _args, opts) {
            opts?.onLaunched?.();
            yield { type: "stdout", line: "{}" };
            stop.abort();
            if (reaped) opts?.onTerminationConfirmed?.();
            else yield { type: "termination_unconfirmed", rootPid: 1, ...survivor };
            yield { type: "exit", code: null, signal: "SIGKILL" };
          },
        });
      },
    });
    // Writer rows carry a code. The effort receipt, a status row too, does not.
    const evidence = rows(join(result.runDir, "events.jsonl"))
      .map(({ payload }) => payload["payload"] as Record<string, unknown> | undefined)
      .filter((frame) => frame?.["code"] || frame?.["aborted"]);
    const exit = { aborted: true, process_exit_observed: true };
    expect(evidence).toEqual(
      reaped
        ? [{ code: "claude_native_writer_reaped", native_session_id: null }, exit]
        : [{ ...exit, termination_unconfirmed: survivor }],
    );
    const check = { runDirs: [result.runDir], nativeSessionId: "sid", holderProfileId: "a" };
    expect(recordedClaudeWritersGone(check)).toBe(reaped);
  },
);
