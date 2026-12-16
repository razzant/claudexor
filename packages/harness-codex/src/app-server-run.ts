import {
  prepareNativeProgram,
  spawnProcess,
  type ChildStdin,
  type SpawnOptions,
} from "@claudexor/core";
import { CODEX_PROGRAM } from "./program.js";
import { verifyCodexAttachments } from "./attachments.js";
import type { HarnessEvent } from "@claudexor/schema";
import { measureWork, redactSecrets } from "@claudexor/util";
import {
  asObject,
  CodexServerRequestRefusal,
  codexAppServerEvents,
  codexAppServerQuota,
  codexAppServerReply,
  createCodexSteer,
  errorText,
  readCodexLifecycle,
  rpcProvenance,
  type CodexThreadLifecycle,
  type CodexAppServerRunInput,
  type JsonObject,
} from "./app-server-protocol.js";
import {
  CodexBrowserStartup,
  codexRequiredMcpStatuses,
  notificationArrival,
  observeCodexMcpStartup,
  waitForCodexBrowser,
  waitForCodexMcp,
} from "./app-server-mcp-startup.js";
import { CodexCancellation } from "./app-server-cancel.js";
import { CodexApprovals } from "./app-server-approvals.js";
import { CodexAsyncQuestions } from "./app-server-async-questions.js";
import { CodexAutoReview } from "./app-server-auto-review.js";
import { codexNotificationReaders, startCodexThread, startCodexTurn } from "./app-server-start.js";
import { admitCodexPhysicalSend, CodexDispatchRefusal } from "./processing-session.js";
import { CodexContextWindow } from "./app-server-context-window.js";
import { codexRootParseState, codexTurnSandboxPolicy } from "./app-server-session.js";
import {
  CodexRunCleanup,
  CodexSubagentThreads,
  codexCompletedEvent,
  codexCleanupIsProofLimitation,
  codexFailedTerminal,
  codexHasCompletedAnswer,
  codexLaunchAdvisory,
  codexSettledTerminal,
  codexTeardownFailed,
  codexTerminalEvents,
  ownsNotification,
} from "./app-server-threads.js";
import { CodexRpcRequests } from "./app-server-rpc.js";
import { CodexCompactionObserver } from "./app-server-compaction.js";
import { CodexReasoningModeRefusal, codexReasoningModeRefusalEvent } from "./reasoning-mode.js";
import { codexResumeIdentityMismatch } from "./resume-identity.js";
export { CodexAppServerController } from "./app-server-protocol.js";
export { codexAppServerEvents, codexAppServerThreadParams } from "./app-server-protocol.js";
export type { CodexAppServerRunInput } from "./app-server-protocol.js";
export async function* runCodexAppServer(
  input: CodexAppServerRunInput,
): AsyncGenerator<HarnessEvent> {
  const program = await prepareNativeProgram(CODEX_PROGRAM, input.bin, input.spec, input.env, true);
  input = { ...input, bin: program.bin };
  verifyCodexAttachments(input.spec.attachments);
  const run = input.spawn ?? spawnProcess;
  const abort = new AbortController();
  const exact = !!input.spec.reasoning_mode;
  const sessionId = input.spec.session_id;
  const rpc = new CodexRpcRequests((frame, method, taint) =>
    codexAppServerReply(frame, method, program, exact && taint),
  );
  const quota = codexAppServerQuota(input);
  const notifications: JsonObject[] = [];
  const notificationWaiter: { wake?: () => void } = {};
  let io: ChildStdin | null = null;
  let resolveSpawn!: () => void;
  const spawned = new Promise<void>((resolve) => {
    resolveSpawn = resolve;
  });
  let processFailure: Error | null = null;
  let processStopped = false;
  let completedAnswer = false;
  let nativeThreadId: string | null = input.spec.resume_session_id ?? null;
  let threadModel: string | null = null;
  // Ownership binds a resumed root up front; cancellation RPCs wait for the reply.
  let threadConfirmed = false;
  let threadDispatched = false;
  let legacyTurn: string | null = null;
  const parseState = codexRootParseState(input.spec);
  const compaction = new CodexCompactionObserver(input.spec, input.ownTurn, parseState);
  const activeTurnId = compaction.controlTurn(() => legacyTurn);
  const ownedCommandItemIds = new Set<string>();
  const subagents = new CodexSubagentThreads();
  const cancellation = new CodexCancellation({
    spawned,
    threadMayHaveStarted: () => threadDispatched,
    threadId: () => (threadConfirmed ? nativeThreadId : null),
    activeTurnId,
    request: (method, params) => request(method, params),
    readLifecycle: () => readLifecycle(),
    stopProcess: () => stopProcess(),
    processFailure: () => processFailure,
    pollIntervalMs: input.pollIntervalMs ?? 250,
    cancelDeadlineMs: input.cancelDeadlineMs ?? 5_000,
  });
  const stderrRing: string[] = [];
  let launchAdvisory: string | null = null;
  let launchAdvisoryShown = false;
  let droppedUnrecognizedEvents = 0;
  let harnessReportedError = false;
  const cleanup = new CodexRunCleanup();
  let outputDrainTruncated = false;
  let nativeSystemError = false;
  const requiredMcpStatuses = codexRequiredMcpStatuses(input.spec);
  const browserStartup = new CodexBrowserStartup(input.spec);
  const contextWindow = new CodexContextWindow();
  const enqueue = (notification: JsonObject): void => {
    notifications.push(notification);
    notificationWaiter.wake?.();
    notificationWaiter.wake = undefined;
  };
  const owned = {
    spec: input.spec,
    io: () => io!,
    threadId: () => nativeThreadId,
    turnId: activeTurnId,
    live: () =>
      !cancellation.requested && !processStopped && !abort.signal.aborted && !cleanup.blocksStart,
    enqueue,
    failed: (error: Error) => {
      processFailure = error;
      rpc.rejectAll(error);
      notificationWaiter.wake?.();
    },
  };
  const approvals = new CodexApprovals({
    ...owned,
    turnId: () => compaction.approvalTurn(activeTurnId),
  });
  const asyncQuestions = new CodexAsyncQuestions(owned, (message) => steer.send(message));
  const autoReview = new CodexAutoReview({
    spec: input.spec,
    threadId: () => nativeThreadId,
    turnId: activeTurnId,
    live: () => !cancellation.requested && !processStopped && !abort.signal.aborted,
  });
  const closeOwners = (): void => {
    approvals.close();
    autoReview.close();
    asyncQuestions.close();
  };
  // Only root frames advance or settle the run; subagent frames add timeline and usage.
  const observeOwnNotification = (notification: JsonObject): void => {
    const method = notification["method"];
    const params = asObject(notification["params"]);
    if (!compaction.arrived(notification, nativeThreadId)) return;
    if (!compaction.acceptsBoundary(notification)) return;
    asyncQuestions.observe(method, params);
    if (method === "turn/started") {
      const id = asObject(params?.["turn"])?.["id"];
      if (typeof id === "string" && id) {
        contextWindow.turnStarted(notification, id);
        legacyTurn = id;
      } else if (exact) contextWindow.turnStarted(notification, null);
    } else if (method === "turn/completed" && legacyTurn) {
      const turn = asObject(params?.["turn"]);
      if (!turn || turn["id"] === legacyTurn) legacyTurn = null;
    } else if (method === "thread/tokenUsage/updated") {
      contextWindow.recordUsage(notification, params, nativeThreadId);
    } else if (method === "item/started") {
      const item = asObject(params?.["item"]);
      if (item?.["type"] === "commandExecution" && typeof item["id"] === "string")
        ownedCommandItemIds.add(item["id"]);
    } else if (method === "thread/status/changed") {
      if (asObject(params?.["status"])?.["type"] === "systemError") {
        nativeSystemError = true;
        approvals.close();
        autoReview.close(new Error("Codex root thread failed during native authorization"));
      }
    } else if (method === "mcpServer/startupStatus/updated") {
      if (observeCodexMcpStartup(params, requiredMcpStatuses, browserStartup))
        harnessReportedError = true;
    }
  };
  const onMessage = (message: unknown): void => {
    const object = asObject(message);
    if (!object) throw new Error("Codex app-server sent a non-object JSON-RPC frame");
    autoReview.observe(object);
    if (approvals.observe(object)) return;
    if (typeof object["id"] === "number") {
      if (rpc.receive(object["id"], object)) harnessReportedError = true;
      return;
    }
    if (typeof object["method"] === "string") {
      quota.observe(object);
      observeOwnNotification(object);
      steer.observeEcho(object);
      enqueue(object);
    }
  };
  const process = (async (): Promise<void> => {
    try {
      const options: SpawnOptions = {
        stdoutFraming: "lf",
        cwd: input.spec.cwd,
        env: input.env,
        inheritEnv: input.spec.env_inheritance,
        keepStdinOpen: true,
        abortSignal: abort.signal,
        onTerminationUnconfirmed: cleanup.recordServerAfterReadFailure,
        onSpawn(childIo) {
          io = childIo;
          void childIo.closed.then(() => closeOwners());
          resolveSpawn();
        },
      };
      for await (const event of run(input.bin, [...input.args, "app-server", "--stdio"], options)) {
        if (event.type === "stdout") {
          try {
            measureWork("run.stream", () => onMessage(JSON.parse(event.line)), "codex");
          } catch (error) {
            if (error instanceof CodexServerRequestRefusal) throw error;
            throw new Error(`Invalid Codex app-server frame: ${errorText(error)}`);
          }
        } else if (event.type === "launch_advisory") {
          launchAdvisory = event.detail;
        } else if (event.type === "stderr") {
          stderrRing.push(event.line);
          if (stderrRing.length > 40) stderrRing.shift();
        } else if (event.type === "termination_unconfirmed") {
          cleanup.recordServer(event);
          if (!completedAnswer || cancellation.requested || !codexCleanupIsProofLimitation(event))
            throw new Error("Codex app-server process termination could not be confirmed");
        } else if (event.type === "exit") {
          outputDrainTruncated = event.drain === "truncated";
          if (!abort.signal.aborted)
            throw new Error(
              `Codex app-server exited before the run completed (code ${event.code ?? "null"})`,
            );
        }
      }
    } catch (error) {
      processFailure = error instanceof Error ? error : new Error(String(error));
      rpc.rejectAll(processFailure);
      throw processFailure;
    } finally {
      closeOwners();
      processStopped = true;
      if (abort.signal.aborted)
        rpc.rejectAll(cancellation.failure ?? new Error("Codex app-server stopped"));
      notificationWaiter.wake?.();
      notificationWaiter.wake = undefined;
    }
  })();
  void process.catch(() => {});
  const request = async (method: string, params: JsonObject, taint = true): Promise<JsonObject> => {
    if (!io)
      await Promise.race([
        spawned,
        process.then(() => {
          throw processFailure ?? new Error("Codex app-server exited before accepting requests");
        }),
      ]);
    const threadRequest = method === "thread/start" || method === "thread/resume";
    const needsLive = threadRequest || ["config/read", "model/list", "turn/start"].includes(method);
    if (needsLive && !owned.live()) throw new Error("Codex app-server stopped before dispatch");
    if (method === "turn/start") {
      admitCodexPhysicalSend(input, threadModel);
      if (!input.spec.resume_session_id) compaction.admitFreshApproval();
    }
    const sent = threadRequest ? contextWindow.requestSentHandler(params) : undefined;
    if (threadRequest) threadDispatched = true;
    return rpc.request(io!, method, params, taint, sent);
  };
  const notify = async (method: string, params: JsonObject | null): Promise<void> => {
    await spawned;
    io!.write(`${JSON.stringify({ method, params })}\n`);
  };
  const steer = createCodexSteer({
    sessionId: input.spec.session_id,
    threadId: () => nativeThreadId,
    activeTurnId,
    live: () => !cancellation.requested && !processStopped,
    send: (method, params) => rpcProvenance(request(method, params, false)),
    responseDeadlineMs: input.steerDeadlineMs ?? 30_000,
  });
  const assertProcessLive = (): void => {
    if (processFailure) throw processFailure;
    if (processStopped) throw cancellation.failure ?? new Error("Codex app-server disconnected");
  };
  const { nextNotification, takeNotification } = codexNotificationReaders(
    notifications,
    notificationWaiter,
    assertProcessLive,
  );
  let stopPromise: Promise<void> | null = null;
  const stopProcess = (): Promise<void> =>
    (stopPromise ??= (async () => {
      closeOwners();
      if (!abort.signal.aborted) abort.abort();
      io?.end();
      await process.catch(() => {});
    })());
  function* drainLate() {
    yield* compaction.finish();
    yield* subagents.takeWarnings(notifications, nativeThreadId, sessionId);
    yield* asyncQuestions.takeEvents(notifications);
    yield* compaction.takeQueued(notifications, nativeThreadId);
  }
  const terminalPayload = (extra: JsonObject = {}): JsonObject => {
    const stderrTail = redactSecrets(stderrRing.join("\n")).slice(-1_000).trim();
    return {
      ...extra,
      ...(autoReview.authorizationSubmissions.length
        ? { native_authorization_requests: autoReview.authorizationSubmissions }
        : {}),
      ...(launchAdvisory && !launchAdvisoryShown
        ? { launch_advisory: redactSecrets(launchAdvisory) }
        : {}),
      ...(harnessReportedError ? { harness_reported_error: true } : {}),
      // The root turn's own wire record; a readable rollout record replaces it.
      ...(harnessReportedError && parseState.rootFailure && !(exact && cancellation.requested)
        ? { vendor_failure: parseState.rootFailure }
        : {}),
      ...(stderrTail ? { stderr_tail: stderrTail } : {}),
      ...(droppedUnrecognizedEvents
        ? { dropped_unrecognized_events: droppedUnrecognizedEvents }
        : {}),
      ...cleanup.payload(),
      ...(outputDrainTruncated ? { output_drain: "truncated" } : {}),
    };
  };
  const withWindow = (event: HarnessEvent) => ({
    ...event,
    native_context_window: contextWindow.receipt(),
  });
  const completed = (payload: JsonObject, interrupted = false) =>
    program.event(withWindow(codexCompletedEvent(sessionId, payload, interrupted)));
  const exactTurn = () => (exact ? { native_turn_id: compaction.terminalTurn(activeTurnId) } : {});
  const terminalFor = (pendingTerminal: JsonObject | null, systemError: boolean) =>
    codexTerminalEvents({ pendingTerminal, systemError, sessionId, parseState, exact });
  const readLifecycle = (): Promise<CodexThreadLifecycle> =>
    readCodexLifecycle(request, nativeThreadId, ownedCommandItemIds);
  const cancel = () => {
    closeOwners();
    return cancellation.cancel();
  };
  input.controller?.bind(cancel);
  input.controller?.bindSteer(steer.send);
  const onAbort = (): void => void cancel();
  const externalAbort = input.spec.extra["abortSignal"];
  if (externalAbort instanceof AbortSignal) {
    if (externalAbort.aborted) onAbort();
    else externalAbort.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const { threadResult, threadId } = await startCodexThread(
      input,
      request,
      notify,
      program.observeVersion,
      abort.signal,
      owned.live,
      cleanup.recordCatalog,
    );
    const identityMismatch = codexResumeIdentityMismatch(input.spec, threadId);
    if (identityMismatch) {
      await stopProcess();
      yield* subagents.takeWarnings(notifications, nativeThreadId, input.spec.session_id);
      for (const event of identityMismatch)
        yield withWindow({ ...event, payload: { ...event.payload, ...cleanup.payload() } });
      return;
    }
    const rootWasUnknown = nativeThreadId === null;
    nativeThreadId = threadId;
    threadConfirmed = true;
    threadModel = typeof threadResult["model"] === "string" ? threadResult["model"] : null;
    if (rootWasUnknown) notifications.forEach(observeOwnNotification);
    await waitForCodexMcp(requiredMcpStatuses, nextNotification);
    await waitForCodexBrowser({
      startup: browserStartup,
      deadlineMs: input.browserStartupDeadlineMs,
      assertProcessLive,
      stopRequested: () => cancellation.requested,
      abandoned: () => nativeSystemError,
      nextArrival: (timeoutMs) => notificationArrival(notificationWaiter, timeoutMs),
    });
    const sandboxPolicy = codexTurnSandboxPolicy(input.spec, threadResult["sandbox"]);
    const { event: started, proven } = await startCodexTurn({
      spec: input.spec,
      threadId,
      sandboxPolicy,
      requiredMcpServers: parseState.requiredMcpServers ?? [],
      request,
      nextNotification,
      preTurnReadError: rpc.optionalThreadReadError,
    });
    yield program.event(contextWindow.start(compaction.anchor(started, proven), proven));
    yield* browserStartup.takeEvents(input.spec.session_id);
    if (launchAdvisory) {
      yield codexLaunchAdvisory(sessionId, launchAdvisory);
      launchAdvisoryShown = true;
    }
    let pendingTerminal: JsonObject | null = null;
    for (;;) {
      const notification = pendingTerminal
        ? await takeNotification(input.pollIntervalMs ?? 250)
        : await takeNotification();
      if (notification) {
        const method = notification["method"];
        const params = asObject(notification["params"]);
        if (exact) yield* compaction.drained(notification, nativeThreadId);
        const windowEvent = contextWindow.status(notification, input.spec.session_id);
        if (windowEvent) yield windowEvent;
        if (!ownsNotification(params, nativeThreadId)) {
          const mapped = subagents.events(notification, input.spec.session_id);
          if (mapped) for (const event of mapped) yield event;
          else droppedUnrecognizedEvents += 1;
          if (!pendingTerminal) continue;
        } else if (!compaction.acceptsBoundary(notification)) {
          continue;
        } else if (method === "turn/started") {
          pendingTerminal = null;
          parseState.lastAgentMessage = undefined;
          continue;
        } else {
          const mapped =
            approvals.events(notification) ??
            asyncQuestions.events(notification) ??
            autoReview.events(notification) ??
            steer.deliveredEvents(notification) ??
            compaction.events(notification) ??
            quota.events(notification) ??
            codexAppServerEvents(notification, input.spec.session_id, parseState);
          if (mapped) {
            for (const event of mapped) {
              if (event.type === "error") harnessReportedError = true;
              yield event;
            }
          } else if (
            method !== "turn/completed" &&
            method !== "thread/status/changed" &&
            method !== "mcpServer/startupStatus/updated"
          ) {
            droppedUnrecognizedEvents += 1;
          }
          if (method === "turn/completed") {
            pendingTerminal = asObject(params?.["turn"]);
          } else if (method === "thread/status/changed" && nativeSystemError && !pendingTerminal) {
            pendingTerminal = {
              id: compaction.terminalTurn(activeTurnId),
              status: "failed",
              error: { message: "Codex app-server thread settled in systemError" },
            };
          } else if (!pendingTerminal) {
            continue;
          }
        }
      }

      for (;;) {
        const current =
          cancellation.requested && cancellation.quiescent
            ? {
                threadStatus: "idle",
                threadSettled: true,
                goalActive: false,
                ownedBackground: [],
              }
            : await readLifecycle();
        if (!nativeSystemError && compaction.queuedStart(notifications, nativeThreadId)) break;
        const systemError = nativeSystemError || current.threadStatus === "systemError";
        if (!current.threadSettled || current.goalActive || current.ownedBackground.length) {
          if (current.ownedBackground.length && (systemError || !current.goalActive)) {
            await new Promise<void>((resolve) => setTimeout(resolve, input.pollIntervalMs ?? 250));
            continue;
          }
          if (!systemError) break;
        }
        pendingTerminal = compaction.failure() ?? pendingTerminal;
        const status = pendingTerminal?.["status"];
        const finalAnswer = parseState.lastAgentMessage ?? "";
        const terminal = terminalFor(pendingTerminal, systemError);
        // Hand denials back only after this turn's answer, never from a failed thread.
        const handback =
          status === "completed" &&
          !(systemError || harnessReportedError || terminal.reportedError === true) &&
          !cancellation.requested &&
          autoReview.pending;
        const handbackInput = {
          turnId: String(pendingTerminal?.["id"]),
          sandboxPolicy,
          finalAnswer,
          completed: terminal.events,
          request,
          readLifecycle,
          failure: () => processFailure,
          cancelled: () => cancellation.requested,
          cancel,
        };
        if (handback && (yield* autoReview.handback(handbackInput))) {
          pendingTerminal = null;
          break;
        }
        harnessReportedError = terminal.reportedError ?? harnessReportedError;
        completedAnswer =
          !systemError &&
          !harnessReportedError &&
          !cancellation.requested &&
          codexHasCompletedAnswer(status, current, terminal.events);
        await stopProcess();
        if (processFailure || (cancellation.requested && (exact || cleanup.unconfirmed)))
          throw processFailure ?? new Error("Codex process termination could not be confirmed");
        const late = compaction.failure();
        const invalidated = harnessReportedError || cancellation.requested || nativeSystemError;
        // A known exact-mode terminal replaces the candidate below; a new turn invalidates it.
        if (
          (exact && compaction.queuedStart(notifications, nativeThreadId)) ||
          (completedAnswer &&
            !late &&
            !(exact && nativeSystemError) &&
            codexTeardownFailed(notifications, nativeThreadId, invalidated, (frame) =>
              compaction.acceptsBoundary(frame),
            ))
        )
          throw new Error("Codex completion was invalidated during process teardown");
        const settled =
          (late && late !== pendingTerminal) || (exact && nativeSystemError && !systemError)
            ? terminalFor(late ?? pendingTerminal, nativeSystemError || systemError)
            : terminal;
        harnessReportedError = settled.reportedError ?? harnessReportedError;
        yield* drainLate();
        if (!handback || settled !== terminal)
          yield* codexSettledTerminal(settled.events, parseState);
        yield completed(
          terminalPayload({
            native_session_id: threadId,
            native_turn_id: pendingTerminal?.["id"] ?? activeTurnId(),
            ...exactTurn(),
            ...(subagents.count ? { subagent_threads: subagents.count } : {}),
          }),
          !exact && status === "interrupted",
        );
        return;
      }
    }
  } catch (error) {
    const modeRefusal = error instanceof CodexReasoningModeRefusal ? error : null;
    const stopping = cancellation.requested ? cancel() : stopProcess();
    // The mode was refused before dispatch, regardless of how cleanup settles.
    if (modeRefusal)
      yield program.event(
        codexReasoningModeRefusalEvent(sessionId, modeRefusal.receipt, modeRefusal.code),
      );
    await stopping;
    if (cancellation.requested) await cancel();
    yield* drainLate();
    if (processFailure && cancellation.requested) cancellation.failure ??= processFailure;
    if (
      cancellation.requested &&
      cancellation.quiescent &&
      !cancellation.failure &&
      !processFailure &&
      !cleanup.unconfirmed
    ) {
      yield completed(
        terminalPayload({ code: "user_cancelled", native_session_id: nativeThreadId }),
        true,
      );
      return;
    }
    const aborted = cancellation.requested;
    if (!aborted && !cleanup.unconfirmed && error instanceof CodexDispatchRefusal)
      throw error.cause;
    const refusal = aborted ? null : modeRefusal;
    const failure = refusal ?? processFailure ?? cancellation.failure ?? error;
    const { event, code, reportedError } = codexFailedTerminal({
      failure,
      sessionId,
      parseState,
      controlLost: !!cancellation.failure || (aborted ? cleanup.unconfirmed : cleanup.controlLost),
      mayReadNativeError: failure !== processFailure && !cancellation.failure,
      cleanup: cleanup.payload(),
      effort: refusal?.receipt,
      exact: exact && !aborted,
    });
    harnessReportedError ||= reportedError;
    yield program.event(event);
    const failed = { code, native_session_id: nativeThreadId, ...exactTurn() };
    yield completed(terminalPayload(failed), aborted);
  } finally {
    if (externalAbort instanceof AbortSignal) externalAbort.removeEventListener("abort", onAbort);
    input.controller?.clear(cancel);
    input.controller?.clearSteer(steer.send);
    await stopProcess();
  }
}
