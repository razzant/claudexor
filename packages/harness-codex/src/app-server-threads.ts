import type { EffortResolution, HarnessEvent, HarnessRequestRefusal } from "@claudexor/schema";
import { WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE, type ProcEvent } from "@claudexor/core";
import { nowIso, redactSecrets } from "@claudexor/util";
import {
  asObject,
  CodexRpcError,
  CodexServerRequestRefusal,
  codexRequestRefusal,
  errorText,
  type JsonObject,
} from "./app-server-protocol.js";
import { mapQueuedCodexEvents } from "./app-server-frame.js";
import { codexNativeWarningEvents, isCodexNativeWarningMethod } from "./app-server-warnings.js";
import { CODEX_INVALID_REQUEST } from "./missing-capability.js";
import { parseCodexEvent, parseCodexStderrFailure, type CodexParseState } from "./parse.js";
import { classifyCodexTransient, codexErrorCode, codexUsageRefusal } from "./retry-signals.js";
import { CodexAudioRefusal } from "./attachments.js";

/** The shared completed-event shape for normal, cancelled and failed teardown. */
export function codexCompletedEvent(
  sessionId: string,
  payload: JsonObject,
  aborted: boolean,
): HarnessEvent {
  return {
    type: "completed",
    session_id: sessionId,
    ts: nowIso(),
    ...(aborted ? { aborted: true } : {}),
    payload,
  };
}

/** Report the platform launch advisory without assigning turn or outcome facts. */
export function codexLaunchAdvisory(sessionId: string, text: string): HarnessEvent {
  return {
    type: "status",
    session_id: sessionId,
    ts: nowIso(),
    text: redactSecrets(text),
    payload: { launch_advisory: true },
  };
}

export type CodexCleanupEvidence = Omit<
  Extract<ProcEvent, { type: "termination_unconfirmed" }>,
  "type"
>;

/** This producer reason limits observation; it never proves whole-tree death. */
function codexCleanupIsProofLimitation(event: CodexCleanupEvidence): boolean {
  return (
    event.survivors.length === 0 &&
    event.unresolved.length > 0 &&
    event.unresolved.every(({ reason }) => reason === WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE)
  );
}

/** The optional catalog and the app-server each own one child and its reap result. */
export class CodexRunCleanup {
  private catalog?: CodexCleanupEvidence;
  private server?: { evidence: CodexCleanupEvidence; yielded: boolean };
  truncated = false;
  private serverExited = false;

  readonly drainTruncated = (truncated: boolean): void => {
    this.serverExited = true;
    this.truncated = truncated;
  };

  get drained(): boolean {
    return !this.unconfirmed && !this.truncated;
  }

  /** A closed server with complete output can establish that it refused
   * resume. Limited tree proof still forbids a same-turn replacement. */
  get canCheckAbsence(): boolean {
    return this.serverExited && !this.truncated && (!this.unconfirmed || this.proofLimited);
  }

  readonly recordCatalog = (evidence: CodexCleanupEvidence): void => {
    this.catalog = evidence;
  };
  recordServer(evidence: CodexCleanupEvidence): void {
    this.server = { evidence, yielded: true };
  }
  /** An independent termination failure is fatal except for the Windows proof
   * limitation after a clean answer or an explicitly unsent first turn. */
  checkServer(evidence: CodexCleanupEvidence, settled: boolean, cancelled: boolean): void {
    this.recordServer(evidence);
    if (!settled || cancelled || !this.proofLimited)
      throw new Error("Codex app-server process termination could not be confirmed");
  }
  readonly recordServerAfterReadFailure = (evidence: CodexCleanupEvidence): void => {
    this.server = { evidence, yielded: false };
  };

  get blocksStart(): boolean {
    return !!this.server || (!!this.catalog && !codexCleanupIsProofLimitation(this.catalog));
  }

  get controlLost(): boolean {
    // A proof limitation reported while unwinding a failed read describes the
    // cleanup only; an independent termination event can itself fail the run.
    const server = this.server;
    if (server && (server.yielded || !codexCleanupIsProofLimitation(server.evidence))) return true;
    return !!this.catalog && !codexCleanupIsProofLimitation(this.catalog);
  }

  get unconfirmed(): boolean {
    return !!(this.server || this.catalog);
  }

  /** Only the Windows limitation, not an independent failure unwinding the reader. */
  get proofLimited(): boolean {
    const server = this.server;
    if (server && (!server.yielded || !codexCleanupIsProofLimitation(server.evidence)))
      return false;
    return this.catalog ? codexCleanupIsProofLimitation(this.catalog) : !!server;
  }

  /** The refusal is thrown to the caller, so no completion can carry this evidence. */
  unsentDisclosure(sessionId: string): HarnessEvent {
    return {
      type: "status",
      session_id: sessionId,
      ts: nowIso(),
      text: "No turn was sent. Windows could not confirm termination of the whole process tree.",
      payload: this.payload(),
    };
  }

  payload(): JsonObject {
    if (!this.unconfirmed) return {};
    const server = this.server?.evidence;
    const catalog = this.catalog;
    const survivors = new Set([...(server?.survivors ?? []), ...(catalog?.survivors ?? [])]);
    const unresolved = new Map(
      [...(server?.unresolved ?? []), ...(catalog?.unresolved ?? [])].map((group) => [
        `${group.pgid}:${group.reason}`,
        group,
      ]),
    );
    return {
      termination_unconfirmed: { survivors: [...survivors], unresolved: [...unresolved.values()] },
    };
  }
}

/** Positive finality for normal teardown, not catch/cancel or an unknown turn. */
export function codexHasCompletedAnswer(
  status: unknown,
  lifecycle: { threadSettled: boolean; goalActive: boolean; ownedBackground: unknown[] },
  events: HarnessEvent[],
): boolean {
  return (
    status === "completed" &&
    lifecycle.threadSettled &&
    !lifecycle.goalActive &&
    lifecycle.ownedBackground.length === 0 &&
    events.some(
      (event) => event.final && typeof event.text === "string" && event.text.trim() !== "",
    )
  );
}

/** Drained root lifecycle frames can invalidate the pre-stop terminal snapshot. */
export function codexTeardownFailed(
  notifications: JsonObject[],
  rootThreadId: string | null,
  acceptsBoundary: (notification: JsonObject) => boolean,
): boolean {
  return notifications.some((notification) => {
    const params = asObject(notification["params"]);
    if (!ownsNotification(params, rootThreadId) || !acceptsBoundary(notification)) return false;
    return (
      notification["method"] === "turn/started" ||
      (notification["method"] === "turn/completed" &&
        asObject(params?.["turn"])?.["status"] !== "completed")
    );
  });
}

/**
 * Root-thread ownership of Codex app-server notifications.
 *
 * Codex (0.156.x, proactive multi-agent mode) may spawn sub-agents whose
 * threads carry their own `threadId`, and every frame of those threads arrives
 * on the SAME stdio stream as the root thread's. Only the root thread — the one
 * `thread/start`/`thread/resume` returned — owns finality: its `turn/started`
 * resets the pending final, its `turn/completed` is the terminal candidate, its
 * last agent message is the answer, and its `thread/status/changed systemError`
 * fails the run. Ownership is per THREAD, never per turn: a goal continuation
 * legitimately runs several root turns in one run. A frame without a
 * `threadId` (older shapes, `thread/started`) is the root's once the root is
 * known. Before binding, notifications must wait for classification.
 */
export function notificationThreadId(params: JsonObject | null): string | null {
  const threadId = params?.["threadId"];
  return typeof threadId === "string" ? threadId : null;
}

export function ownsNotification(params: JsonObject | null, rootThreadId: string | null): boolean {
  const threadId = notificationThreadId(params);
  return rootThreadId !== null && (threadId === null || threadId === rootThreadId);
}

/** Sub-agent lifecycle frames: recognized (never "dropped"), never finality. */
const SUBAGENT_LIFECYCLE_METHODS = new Set([
  "turn/started",
  "turn/completed",
  "thread/started",
  "thread/status/changed",
  "mcpServer/startupStatus/updated",
]);

/**
 * Sub-agent thread traffic projected for the timeline. Tool calls/results,
 * thinking, file changes and token usage stay (so the run's cost counts every
 * thread) tagged with the originating thread; agent TEXT is re-emitted as a
 * `status` event (`code: subagent_message`) and never as a `message`, so the
 * answer assembly can never take a sub-agent as the author of the final — the
 * same rule the claude adapter applies to `parent_tool_use_id` frames. Plan
 * progress of a sub-agent never overwrites the root's plan.
 */
export class CodexSubagentThreads {
  private readonly states = new Map<string, CodexParseState>();

  /** Distinct sub-agent threads observed so far (disclosed on the terminal). */
  get count(): number {
    return this.states.size;
  }

  /** `null` = unrecognized frame (counted as dropped by the run loop). */
  events(notification: JsonObject, sessionId: string): HarnessEvent[] | null {
    const method = notification["method"];
    const params = asObject(notification["params"]);
    const threadId = notificationThreadId(params) ?? "";
    let state = this.states.get(threadId);
    if (!state) {
      state = { envelopeActive: false, startedEmitted: true };
      this.states.set(threadId, state);
    }
    if (typeof method === "string" && SUBAGENT_LIFECYCLE_METHODS.has(method)) return [];
    const mapped = mapQueuedCodexEvents(notification, sessionId, state);
    if (!mapped) return null;
    const turnId = params?.["turnId"];
    const tag: JsonObject = {
      native_thread_id: threadId,
      ...(typeof turnId === "string" ? { native_turn_id: turnId } : {}),
      subagent: true,
    };
    return mapped.map((event) => {
      const { final: _final, plan_progress: _plan, ...rest } = event;
      const payload = { ...(event.payload ?? {}), ...tag };
      if (event.type !== "message") return { ...rest, payload };
      return { ...rest, type: "status", payload: { ...payload, code: "subagent_message" } };
    });
  }

  /**
   * The native warnings the run loop never read, taken out of `queue` in
   * arrival order: queued behind a start that failed, or arrived while the
   * settled run was read or its process stopped. They are evidence only, so the
   * terminal events follow them; every other frame stays queued, where
   * `codexTeardownFailed` still reads it, and taking is once-only. Attribution
   * is the loop's: once the root is bound another thread's frame carries the
   * sub-agent tags, and before that a frame belongs to the run. A frame without
   * its required text stays queued, unread.
   */
  takeWarnings(
    queue: JsonObject[],
    rootThreadId: string | null,
    sessionId: string,
  ): HarnessEvent[] {
    const events: HarnessEvent[] = [];
    for (let index = 0; index < queue.length;) {
      const notification = queue[index]!;
      const method = notification["method"];
      const params = asObject(notification["params"]);
      const mapped =
        params && isCodexNativeWarningMethod(method)
          ? rootThreadId !== null && !ownsNotification(params, rootThreadId)
            ? this.events(notification, sessionId)
            : codexNativeWarningEvents(method, params, sessionId)
          : null;
      if (mapped) {
        queue.splice(index, 1);
        events.push(...mapped);
      } else index += 1;
    }
    return events;
  }
}

export function codexSystemError(frame: JsonObject): boolean {
  return (
    frame["method"] === "thread/status/changed" &&
    asObject(asObject(frame["params"])?.["status"])?.["type"] === "systemError"
  );
}

/**
 * The terminal events for the root thread once it settled: a failed turn, a
 * durable systemError, or the completed turn whose last agent message is the
 * typed final. `reportedError` is the harness-reported-error verdict the
 * terminal implies (null = leave the run's flag untouched).
 */
export function codexTerminalEvents(input: {
  pendingTerminal: JsonObject | null;
  systemError: boolean;
  pushedSystemError?: boolean;
  sessionId: string;
  parseState: CodexParseState;
  exact?: boolean;
  requireAnswer?: boolean;
}): { events: HarnessEvent[]; reportedError: boolean | null } {
  const status = input.pendingTerminal?.["status"];
  const message = asObject(input.pendingTerminal?.["error"])?.["message"];
  // A poll alone shouldn't hide the only available failure detail on ordinary
  // runs. Keep the generic diagnostic for a pushed fatal status or when the
  // run can report the attributable failure separately as vendor evidence.
  const pollConfirmedFailure =
    input.pushedSystemError === false &&
    !input.requireAnswer &&
    !input.parseState.rootFailure?.vendor?.message &&
    typeof message === "string" &&
    message.trim().length > 0;
  if (status === "failed" && (!input.systemError || input.exact || pollConfirmedFailure)) {
    const failed = parseCodexEvent(
      { type: "turn.failed", error: { message: message ?? "turn failed" } },
      input.sessionId,
      input.parseState,
      input.exact === true,
    );
    if (!failed) return { events: [], reportedError: null };
    return { events: failed, reportedError: failed.some((event) => event.type === "error") };
  }
  // Do not let the consumer's narration fallback supply a prior turn's answer.
  const noAnswer =
    (input.exact || input.requireAnswer) &&
    status === "completed" &&
    !input.parseState.lastAgentMessage;
  const noCompletion = input.requireAnswer && !input.pendingTerminal;
  if (input.systemError || (input.exact && status === "interrupted") || noAnswer || noCompletion) {
    return {
      events: [
        {
          type: "error",
          session_id: input.sessionId,
          ts: nowIso(),
          error: input.systemError
            ? "Codex app-server thread settled in systemError"
            : noAnswer
              ? "Codex app-server completed without an attributable answer"
              : noCompletion
                ? "Codex app-server settled without an attributable retry completion"
                : "Codex app-server interrupted the root turn",
          payload: { code: "codex_app_server_failure" },
        },
      ],
      reportedError: true,
    };
  }
  if (status === "completed") {
    const final = parseCodexEvent(
      { type: "turn.completed", usage: {} },
      input.sessionId,
      input.parseState,
    );
    return {
      events: final ? final.filter((event) => event.type !== "usage") : [],
      reportedError: null,
    };
  }
  return { events: [], reportedError: null };
}

/**
 * Keeps a failure the arrival-order tracker attributed to its latest root turn.
 * `systemError` can appear before the matching error frame, including during
 * shutdown. A typed record outranks words alone. Between incompatible quota
 * and non-quota records, keep the non-quota record: the refusal is unproven.
 * There is no separate quota latch to outlive a superseding typed record.
 */
export function observeCodexRootError(
  state: CodexParseState,
  method: unknown,
  params: JsonObject | null,
): void {
  const turn = asObject(params?.["turn"]);
  const error =
    method === "error" && params?.["willRetry"] === false
      ? asObject(params?.["error"])
      : method === "turn/completed" && turn?.["status"] === "failed"
        ? asObject(turn["error"])
        : null;
  if (!error) return;
  const info = error["codexErrorInfo"];
  const code = codexErrorCode(info)?.slice(0, 128) ?? null;
  const words = error["message"];
  // A vendor diagnostic, masked where it is created (INV-146).
  const message =
    typeof words === "string" && words.trim() ? redactSecrets(words).slice(0, 4000) : null;
  const previous = state.rootFailure?.vendor;
  const noHttpReply =
    (code === "httpConnectionFailed" || code === "responseStreamDisconnected") &&
    asObject(asObject(info)?.[code])?.["httpStatusCode"] === null;
  // Missing info on a companion frame is neutral. Typed denial or disagreement
  // stays disqualifying for this turn, even if a later diagnostic replaces it.
  const retryBlocked =
    state.rootFailure?.retryBlocked === true ||
    (info != null && (!noHttpReply || (!!previous?.code && code !== previous.code)));
  const keep =
    previous?.code && (!code || (codexUsageRefusal(code) && !codexUsageRefusal(previous.code)));
  const vendor =
    !keep && (code || message) ? { code, message, source: "codex_app_server" } : previous;
  // A compatible companion frame may carry the only transport detail. Keep
  // that evidence independently of which diagnostic is shown to the reader.
  const transient = retryBlocked
    ? undefined
    : ((message ? classifyCodexTransient(message) : undefined) ?? state.rootFailure?.transient);
  if (vendor || retryBlocked) state.rootFailure = { vendor, retryBlocked, transient };
}

/** Projects actionable evidence only after the turn and process have settled. */
export function codexSettledTerminal(
  events: HarnessEvent[],
  failure: CodexParseState["rootFailure"],
  retry: boolean,
  possibleAudioDelivery?: { sessionId: string; aborted: boolean },
): HarnessEvent[] {
  if (possibleAudioDelivery) {
    const { sessionId, aborted } = possibleAudioDelivery;
    const unknown = codexAudioDeliveryUnknown(sessionId, aborted ? "aborted" : "provider_error");
    const error = events.find((event) => event.type === "error");
    if (error) error.request_refusal = unknown.request_refusal;
    else events = [...events, unknown];
  }
  if (retry && failure?.transient) {
    const error = events.find(
      (ev) => ev.type === "error" && ev.payload?.["code"] !== "required_mcp_startup_failed",
    );
    if (error) error.transient = failure.transient;
  }
  const refusal = codexUsageRefusal(failure?.vendor?.code);
  if (!refusal) return events;
  return events.map((event) =>
    event.type === "error" && event.payload?.["code"] !== "required_mcp_startup_failed"
      ? { ...event, rate_limit: { ...refusal } }
      : event,
  );
}

export function codexAudioDeliveryUnknown(
  sessionId: string,
  reason: Extract<HarnessRequestRefusal, { kind: "delivery_unknown" }>["reason"],
): HarnessEvent & { request_refusal: HarnessRequestRefusal } {
  return {
    type: "error",
    session_id: sessionId,
    ts: nowIso(),
    error:
      "The Codex audio turn was attempted without a usable answer; Claudexor will not resend it automatically",
    request_refusal: { kind: "delivery_unknown", source: "codex_app_server", reason },
  };
}

/** A proved pre-turn mode refusal stays on the error; completion reports lost process custody. */
export function codexFailedTerminal(input: {
  failure: unknown;
  sessionId: string;
  parseState: CodexParseState;
  controlLost: boolean;
  mayReadNativeError: boolean;
  cleanup: JsonObject;
  effort?: EffortResolution;
  exact?: boolean;
  audio?: "stopped" | "unconfirmed";
}): { event: HarnessEvent; code: string; reportedError: boolean; ownsFailure: boolean } {
  const { failure, sessionId } = input;
  const serverRefusal = failure instanceof CodexServerRequestRefusal ? failure : null;
  const unsentRefusal =
    codexRequestRefusal(failure) ?? (failure instanceof CodexAudioRefusal ? failure.refusal : null);
  const unknown =
    input.audio &&
    codexAudioDeliveryUnknown(sessionId, input.audio === "stopped" ? "aborted" : "network");
  const code = input.controlLost
    ? "codex_control_loss"
    : (serverRefusal?.code ?? "codex_app_server_failure");
  // A protocol error can list method names (including account/rateLimits/read), not quotas.
  const invalidRequest = failure instanceof CodexRpcError && failure.code === CODEX_INVALID_REQUEST;
  const nativeError =
    input.mayReadNativeError && !invalidRequest && !serverRefusal && !unsentRefusal
      ? parseCodexStderrFailure(errorText(failure), sessionId, input.parseState)
      : null;
  // A native quota observation still belongs to the failed turn. Uncertain
  // media delivery stops replay independently of that observation.
  const owned =
    input.exact && !input.controlLost && !invalidRequest && !serverRefusal && !unsentRefusal;
  const vendor = input.parseState.rootFailure?.vendor;
  const ownsFailure = !!(owned && !nativeError && vendor);
  const refusal = ownsFailure ? codexUsageRefusal(vendor?.code) : null;
  const event: HarnessEvent = nativeError ?? {
    type: "error",
    session_id: sessionId,
    ts: nowIso(),
    error: redactSecrets(errorText(failure)),
    ...(unsentRefusal ? { request_refusal: unsentRefusal } : {}),
    ...(input.effort ? { effort_resolution: input.effort } : {}),
    payload: {
      code: unsentRefusal?.kind ?? (input.effort ? serverRefusal?.code : undefined) ?? code,
      ...input.cleanup,
    },
  };
  return {
    code,
    reportedError: !!(serverRefusal || nativeError || ownsFailure || unsentRefusal || unknown),
    ownsFailure,
    event: {
      ...event,
      ...(unknown ? { request_refusal: unknown.request_refusal } : {}),
      ...(refusal ? { rate_limit: refusal } : {}),
    },
  };
}
