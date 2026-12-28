import { prepareNativeProgram, RESUME_SESSION_MISSING, type ChildStdin } from "@claudexor/core";
import { CODEX_PROGRAM } from "./program.js";
import { CodexAudioRefusal, hasCodexAudio, verifyCodexAttachments } from "./attachments.js";
import type { HarnessEvent } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import {
  asObject,
  codexAppServerEvents,
  codexAppServerQuota,
  codexAppServerReply,
  createCodexSteer,
  readCodexLifecycle,
  rpcProvenance,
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
  codexAudioDeliveryUnknown,
  codexCompletedEvent,
  codexFailedTerminal,
  codexHasCompletedAnswer,
  codexLaunchAdvisory,
  codexSettledTerminal,
  codexSystemError,
  ownsNotification,
} from "./app-server-threads.js";
import { CodexRpcRequests } from "./app-server-rpc.js";
import { streamCodexAppServer } from "./app-server-process.js";
import { CodexAudioDelivery } from "./app-server-audio.js";
import { CodexCompactionObserver } from "./app-server-compaction.js";
import { CodexReasoningModeRefusal, codexReasoningModeRefusalEvent } from "./reasoning-mode.js";
import { codexResumeIdentityMismatch } from "./resume-identity.js";
export { CodexAppServerController, codexAppServerEvents } from "./app-server-protocol.js";
export { codexAppServerThreadParams, type CodexAppServerRunInput } from "./app-server-protocol.js";
export async function* runCodexAppServer(
  input: CodexAppServerRunInput,
): AsyncGenerator<HarnessEvent> {
  const program = await prepareNativeProgram(CODEX_PROGRAM, input.bin, input.spec, input.env, true);
  input = { ...input, bin: program.bin };
  const audio = hasCodexAudio(input.spec.attachments);
  if (!audio) verifyCodexAttachments(input.spec.attachments);
  const abort = new AbortController();
  const exact = !!input.spec.reasoning_mode;
  const sessionId = input.spec.session_id;
  const rpc = new CodexRpcRequests((frame, method, taint) =>
    codexAppServerReply(frame, method, program, exact && taint),
  );
  const quota = codexAppServerQuota(input);
  const notifications: JsonObject[] = [];
  const media = new CodexAudioDelivery(audio);
  const notificationWaiter: { wake?: () => void } = {};
  let io: ChildStdin | null = null;
  let resolveSpawn!: () => void;
  const spawned = new Promise<void>((resolve) => {
    resolveSpawn = resolve;
  });
  let processFailure: Error | null = null;
  let processStopped = false;
  let completedAnswer = false;
  let firstTurnRefused = false;
  let nativeThreadId: string | null = input.spec.resume_session_id ?? null;
  let threadModel: string | null = null;
  let threadConfirmed = false;
  let threadDispatched = false;
  let turnStartBoundary: number | undefined;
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
  let unmappedCount = 0;
  let harnessReportedError = false;
  let requiredMcpFailed = false;
  const cleanup = new CodexRunCleanup();
  const audioUncertain = () =>
    media.uncertain(turnStartBoundary, notifications, nativeThreadId, cleanup.truncated);
  let nativeSystemError = false;
  const requiredMcpStatuses = codexRequiredMcpStatuses(input.spec);
  const browserStartup = new CodexBrowserStartup(input.spec);
  const contextWindow = new CodexContextWindow(input);
  const enqueue = (notification: JsonObject): void => {
    notifications.push(notification);
    notificationWaiter.wake?.();
    notificationWaiter.wake = undefined;
  };
  const root = { spec: input.spec, threadId: () => nativeThreadId, turnId: activeTurnId };
  const owned = {
    ...root,
    io: () => io!,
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
    ...root,
    live: () => !cancellation.requested && !processStopped && !abort.signal.aborted,
  });
  const closeOwners = (): void => {
    approvals.close();
    autoReview.close();
    asyncQuestions.close();
  };
  const observeOwnFrame = (notification: JsonObject): void => {
    const method = notification["method"];
    const params = asObject(notification["params"]);
    if (exact || compaction.handedBack) autoReview.observe(notification);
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
      if (
        item?.["type"] === "commandExecution" &&
        typeof item["id"] === "string" &&
        (!compaction.handedBack || compaction.acceptsAnswer(notification))
      )
        ownedCommandItemIds.add(item["id"]);
    } else if (codexSystemError(notification)) {
      nativeSystemError = true;
      approvals.close();
      autoReview.close(new Error("Codex root thread failed during native authorization"));
    } else if (method === "mcpServer/startupStatus/updated") {
      if (observeCodexMcpStartup(params, requiredMcpStatuses, browserStartup))
        requiredMcpFailed = harnessReportedError = true;
    }
  };
  const observeOwnNotification = (frame: JsonObject): void =>
    compaction.observeArrival(frame, nativeThreadId, observeOwnFrame);
  const onMessage = (message: unknown): void => {
    const object = asObject(message);
    if (!object) throw new Error("Codex app-server sent a non-object JSON-RPC frame");
    if (!exact && !compaction.handedBack) autoReview.observe(object);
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
      await streamCodexAppServer(input, abort.signal, onMessage, {
        onSpawn(childIo) {
          io = childIo;
          void childIo.closed.then(closeOwners);
          resolveSpawn();
        },
        onTerminationUnconfirmed: cleanup.recordServerAfterReadFailure,
        launchAdvisory: (detail) => void (launchAdvisory = detail),
        stderr: stderrRing,
        termination: (event) =>
          cleanup.checkServer(event, completedAnswer || firstTurnRefused, cancellation.requested),
        drainTruncated: cleanup.drainTruncated,
      });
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
    const handback = method === "turn/start" && turnStartBoundary !== undefined;
    if (method === "turn/start") {
      admitCodexPhysicalSend(input, threadModel);
      if (handback) compaction.admitHandback(() => contextWindow.turnStarted({}, null));
      else if (!input.spec.resume_session_id) compaction.admitFreshApproval();
      const observe = input.spec.extra["observeRecoverySend"];
      if (!handback && typeof observe === "function") observe();
      turnStartBoundary ??= notifications.length;
    }
    const sent = threadRequest ? contextWindow.requestSentHandler(params) : undefined;
    if (threadRequest) threadDispatched = true;
    const onRefusal = method === "turn/start" && !handback ? media.observeStartRefusal : undefined;
    const reply = rpc.request(io!, method, params, taint, sent, onRefusal);
    return handback ? reply.then(observeHandbackReply) : reply;
  };
  const observeHandbackReply = (result: JsonObject) =>
    compaction.confirmHandback(
      result,
      (id) => contextWindow.turnStarted({}, id),
      observeOwnFrame,
      (frame) => approvals.observe(frame),
    );
  const notify = async (method: string, params: JsonObject | null): Promise<void> => {
    await spawned;
    io!.write(`${JSON.stringify({ method, params })}\n`);
  };
  const steer = createCodexSteer({
    sessionId,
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
  const terminalPayload = (extra: JsonObject, failure?: typeof parseState.rootFailure) => {
    const requests = autoReview.authorizationSubmissions;
    const stderrTail = redactSecrets(stderrRing.join("\n")).slice(-1_000).trim();
    return {
      ...extra,
      ...(requests.length ? { native_authorization_requests: requests } : {}),
      ...(launchAdvisory && !launchAdvisoryShown
        ? { launch_advisory: redactSecrets(launchAdvisory) }
        : {}),
      ...(harnessReportedError ? { harness_reported_error: true } : {}),
      ...(failure?.vendor ? { vendor_failure: failure.vendor } : {}),
      ...(stderrTail ? { stderr_tail: stderrTail } : {}),
      ...(unmappedCount ? { dropped_unrecognized_events: unmappedCount } : {}),
      ...cleanup.payload(),
      ...(cleanup.truncated ? { output_drain: "truncated" } : {}),
    };
  };
  const withWindow = (event: HarnessEvent) => ({ ...event, ...contextWindow.receipt() });
  const completed = (payload: JsonObject, interrupted = false) =>
    program.event(withWindow(codexCompletedEvent(sessionId, payload, interrupted)));
  const readLifecycle = () => readCodexLifecycle(request, nativeThreadId, ownedCommandItemIds);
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
    const { threadResult, threadId, originalImageDetail } = await startCodexThread(
      input,
      request,
      notify,
      program.observeVersion,
      abort.signal,
      owned.live,
      cleanup.recordCatalog,
      contextWindow,
    );
    const identityMismatch = codexResumeIdentityMismatch(input.spec, threadId);
    if (identityMismatch) {
      await stopProcess();
      yield* subagents.takeWarnings(notifications, nativeThreadId, sessionId);
      for (const event of identityMismatch)
        yield withWindow({ ...event, payload: { ...event.payload, ...cleanup.payload() } });
      return;
    }
    nativeThreadId = threadId;
    threadConfirmed = true;
    threadModel = typeof threadResult["model"] === "string" ? threadResult["model"] : null;
    if (input.spec.resume_session_id == null) notifications.forEach(observeOwnNotification);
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
      firstSendBoundary: () => turnStartBoundary ?? 0,
      admittedStart: (frame) => compaction.acceptsBoundary(frame),
      originalImageDetail,
      nextNotification,
      preTurnReadError: rpc.optionalThreadReadError,
    });
    const anchored = compaction.anchor(started, proven, (frame) => autoReview.observe(frame));
    yield program.event(contextWindow.start(anchored, proven));
    yield* browserStartup.takeEvents(sessionId);
    if (launchAdvisory) {
      yield codexLaunchAdvisory(sessionId, launchAdvisory);
      launchAdvisoryShown = true;
    }
    let pendingTerminal: JsonObject | null | undefined;
    for (;;) {
      const notification = await takeNotification(
        pendingTerminal === undefined ? undefined : (input.pollIntervalMs ?? 250),
      );
      if (notification) {
        const method = notification["method"];
        const params = asObject(notification["params"]);
        if (exact) yield* compaction.drained(notification, nativeThreadId);
        const windowEvent = contextWindow.status(notification, sessionId);
        if (windowEvent) yield windowEvent;
        if (!ownsNotification(params, nativeThreadId)) {
          const mapped = subagents.events(notification, sessionId);
          if (mapped) for (const event of mapped) yield event;
          else unmappedCount += 1;
          if (pendingTerminal === undefined) continue;
        } else if (!compaction.acceptsBoundary(notification)) {
          if (!compaction.handedBack || method !== "turn/completed") continue;
          pendingTerminal ??= null;
        } else if (method === "turn/started") {
          pendingTerminal = undefined;
          parseState.lastAgentMessage = undefined;
          continue;
        } else {
          const acceptsAnswer = compaction.acceptsAnswer(notification);
          const mapped =
            approvals.events(notification) ??
            asyncQuestions.events(notification) ??
            autoReview.events(notification) ??
            steer.deliveredEvents(notification) ??
            compaction.events(notification) ??
            quota.events(notification) ??
            codexAppServerEvents(notification, sessionId, parseState, acceptsAnswer);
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
            unmappedCount += 1;
          }
          if (method === "turn/completed") pendingTerminal = asObject(params?.["turn"]);
          else if (compaction.probesSettlement(notification, threadId)) pendingTerminal ??= null;
          else if (pendingTerminal === undefined) continue;
        }
      }
      for (;;) {
        const observedTurn = compaction.failureTurn(false);
        const current = cancellation.stoppedLifecycle ?? (await readLifecycle());
        const defer = compaction.deferSettlement(notifications, threadId, !!pendingTerminal);
        if (!nativeSystemError && defer) break;
        const systemError = nativeSystemError || current.threadStatus === "systemError";
        if (!current.threadSettled || current.goalActive || current.ownedBackground.length) {
          if (current.ownedBackground.length && (systemError || !current.goalActive)) {
            await new Promise<void>((resolve) => setTimeout(resolve, input.pollIntervalMs ?? 250));
            continue;
          }
          if (!systemError) break;
        }
        if (!nativeSystemError && systemError) compaction.observeLifecycleFailure(observedTurn);
        pendingTerminal = compaction.failure() ?? pendingTerminal ?? null;
        const status = pendingTerminal?.["status"];
        const finalAnswer = parseState.lastAgentMessage ?? ""; // terminal parsing consumes it
        const pushedAtSelection = nativeSystemError;
        const terminal = compaction.terminalEvents(pendingTerminal, systemError, pushedAtSelection);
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
        if (handback) {
          media.settled ||= codexHasCompletedAnswer(status, current, terminal.events);
          if (yield* autoReview.handback(handbackInput)) {
            pendingTerminal = undefined;
            break;
          }
        }
        harnessReportedError = terminal.reportedError ?? harnessReportedError;
        completedAnswer =
          !systemError &&
          !harnessReportedError &&
          !cancellation.requested &&
          codexHasCompletedAnswer(status, current, terminal.events);
        await stopProcess();
        const fatal = nativeSystemError || systemError;
        const late = compaction.failure(fatal);
        const invalidated =
          (completedAnswer && (harnessReportedError || cancellation.requested)) ||
          (requiredMcpFailed && terminal.events.some((event) => event.final)) ||
          compaction.invalidated(notifications, threadId, completedAnswer && !late);
        if (
          processFailure ||
          (cleanup.controlLost && (fatal || late || invalidated)) ||
          (cancellation.requested && (exact || cleanup.unconfirmed))
        )
          throw processFailure ?? new Error("Codex process termination could not be confirmed");
        if (!fatal && invalidated)
          throw new Error("Codex completion was invalidated during process teardown");
        const settledTurn = late ?? pendingTerminal;
        const settled =
          (late && late !== pendingTerminal) || nativeSystemError !== pushedAtSelection
            ? compaction.terminalEvents(settledTurn, fatal, nativeSystemError)
            : terminal;
        harnessReportedError = settled.reportedError ?? harnessReportedError;
        const aborted =
          cancellation.requested || (!exact && settledTurn?.["status"] === "interrupted");
        const failedTurn = compaction.attributeFailure(settledTurn, aborted, fatal);
        const failure = harnessReportedError && failedTurn ? parseState.rootFailure : undefined;
        yield* drainLate();
        const drained = cleanup.drained && !cancellation.requested;
        const owns = settledTurn?.["status"] === "failed" && settledTurn["id"] === failedTurn;
        const same = failedTurn === observedTurn && current.threadSettled;
        const blocked = requiredMcpFailed || input.spec.extra["beforeAccountCreditSend"];
        const retry =
          !audio && !exact && !compaction.handedBack && drained && owns && same && !blocked;
        media.settled ||= codexHasCompletedAnswer(settledTurn?.["status"], current, settled.events);
        // Handback already emitted the original answer. Audio delivery still needs settlement.
        yield* codexSettledTerminal(
          handback && settled === terminal ? [] : settled.events,
          failure,
          retry,
          audioUncertain() ? { sessionId, aborted } : undefined,
        );
        const ids = compaction.identity(settledTurn, harnessReportedError, failedTurn, legacyTurn);
        const payload: JsonObject = { native_session_id: threadId, ...ids };
        if (subagents.count) payload["subagent_threads"] = subagents.count;
        yield completed(terminalPayload(payload, failure), aborted);
        return;
      }
    }
  } catch (error) {
    const modeRefusal = error instanceof CodexReasoningModeRefusal ? error : null;
    firstTurnRefused =
      turnStartBoundary === undefined &&
      ((input.managedSubscription && rpc.resumeRefused) ||
        !!modeRefusal ||
        error instanceof CodexDispatchRefusal ||
        error instanceof CodexAudioRefusal);
    const stopping = cancellation.requested ? cancel() : stopProcess();
    if (modeRefusal)
      yield program.event(
        codexReasoningModeRefusalEvent(sessionId, modeRefusal.receipt, modeRefusal.code),
      );
    await stopping;
    const uncertain = audioUncertain();
    const missing =
      turnStartBoundary === undefined &&
      !processFailure &&
      cleanup.canCheckAbsence &&
      !nativeSystemError &&
      !requiredMcpFailed &&
      (await rpc.missingResume(input, notifications, () => cancellation.requested));
    yield* drainLate();
    const proofLimited = firstTurnRefused && !processFailure && cleanup.proofLimited;
    if (proofLimited && !cancellation.requested)
      yield program.event(cleanup.unsentDisclosure(sessionId));
    if (cancellation.requested) await cancel();
    if (processFailure && cancellation.requested) cancellation.failure ??= processFailure;
    if (
      cancellation.requested &&
      cancellation.quiescent &&
      !cancellation.failure &&
      !processFailure &&
      !cleanup.unconfirmed
    ) {
      if (uncertain) yield program.event(codexAudioDeliveryUnknown(sessionId, "aborted"));
      yield completed(
        terminalPayload({ code: "user_cancelled", native_session_id: nativeThreadId }),
        true,
      );
      return;
    }
    const aborted = cancellation.requested;
    if (!aborted && (!cleanup.unconfirmed || proofLimited) && error instanceof CodexDispatchRefusal)
      throw error.cause;
    const refusal = aborted ? null : modeRefusal;
    const failure = refusal ?? processFailure ?? cancellation.failure ?? error;
    const failedTurn = compaction.failureTurn(nativeSystemError);
    const { event, code, reportedError, ownsFailure } = codexFailedTerminal({
      failure,
      sessionId,
      parseState,
      controlLost:
        !!cancellation.failure || (aborted ? cleanup.unconfirmed : !missing && cleanup.controlLost),
      mayReadNativeError: failure !== processFailure && !cancellation.failure,
      cleanup: cleanup.payload(),
      effort: refusal?.receipt,
      exact: (exact || compaction.handedBack) && !aborted && !!failedTurn,
      audio: uncertain ? (aborted ? "stopped" : "unconfirmed") : undefined,
    });
    harnessReportedError ||= reportedError;
    yield program.event(event);
    const turn = ownsFailure ? failedTurn : null;
    const failed = { code, native_session_id: nativeThreadId, native_turn_id: turn };
    const refused = event.request_refusal || event.payload?.["mcp_servers"];
    if (missing && !cancellation.requested && !refused) failed.code = RESUME_SESSION_MISSING;
    yield completed(terminalPayload(failed, turn ? parseState.rootFailure : undefined), aborted);
  } finally {
    if (externalAbort instanceof AbortSignal) externalAbort.removeEventListener("abort", onAbort);
    input.controller?.clear(cancel);
    input.controller?.clearSteer(steer.send);
    await stopProcess();
  }
}
