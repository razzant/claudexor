import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import {
  CONTINUITY_IDENTITY_MISMATCH_CODE,
  abortSignalFromSpec,
  admitPreparedProcessing,
} from "@claudexor/core";
import { nowIso, redactSecrets } from "@claudexor/util";
import {
  runAgyTurn,
  type AgyProcessLaunch,
  type AgyTurnOutcome,
  type AgyUsage,
} from "./permission-continuation-turn.js";

export type { AgyProcessLaunch, AgyUsage } from "./permission-continuation-turn.js";

/**
 * Bounded continuation of a turn headless agy ended on a refused approval (#818).
 * One `adapter.run` / `adapter.review` call may continue the SAME confirmed
 * vendor conversation (`--conversation <id>`) with an engine note, at most
 * {@link AGY_MAX_PERMISSION_CONTINUATIONS} times, under an unchanged approved
 * policy (fresh session settings materialized from the parent snapshot, never
 * reusing the prior child's temp file; the refused action is never retried).
 * At the continuation notice the consumer can still cancel or update admission.
 * The launch checks therefore follow it; the notice alone is not a second send.
 * Externally the call stays one try: one `started`, one `completed`, no
 * `permission_denial` and no typed final from a cut turn. Only when
 * continuation cannot or may not go on does one typed `permission_denial` error
 * leave so the orchestrator ends the attempt without retrying.
 */
export const AGY_MAX_PERMISSION_CONTINUATIONS = 2;

/** `spec.extra` key a dispatch owner sets when exactly one native process may run. */
export const AGY_SINGLE_NATIVE_DISPATCH = "singleNativeDispatch";

/** Outcome of verifying policy immutability and materializing fresh settings before a continuation. */
export type AgyPolicyConfirmation =
  | { ok: true; settingsArgs?: readonly string[]; dispose?: () => void }
  | { ok: false; reason: "policy_changed" | "policy_unverifiable"; detail: string };

export type AgyContinuationOptions = {
  spec: HarnessRunSpec;
  args: string[];
  input: string;
  launch: (process: AgyProcessLaunch) => AsyncIterable<HarnessEvent>;
  confirmProgram?: (signal?: AbortSignal) => AsyncGenerator<HarnessEvent, boolean>;
  confirmPolicy?: (
    continuation: number,
    signal?: AbortSignal,
  ) => Promise<AgyPolicyConfirmation> | AgyPolicyConfirmation;
  /** Confirmed cumulative usage baseline for `spec.resume_session_id` from an earlier call. */
  initialUsageBaseline?: AgyUsage | null;
  /** Called whenever a turn confirms a conversation id and cumulative `result.usage`. */
  onConfirmedUsage?: (conversationId: string, cumulativeUsage: AgyUsage) => void;
  cancelled?: AbortSignal;
  speechKeys?: boolean;
  singleNativeDispatch?: () => boolean;
};

type PendingCut = { cut: HarnessEvent; completed: HarnessEvent | null; continuations: number };

type GuardOutcome = {
  reason: string | null;
  extra?: Record<string, unknown>;
  settingsArgs?: readonly string[];
  dispose?: () => void;
};

export function agyPermissionContinuationNote(n: number, denied: readonly string[]): string {
  return `ENGINE NOTE (Claudexor continuation ${n} of ${AGY_MAX_PERMISSION_CONTINUATIONS}): your previous turn was ended by Antigravity because a tool call needed a permission that this headless run cannot grant (refused: ${denied.join(", ")}). That call was not executed, and the refusal is final for this session: do not repeat it, and do not work around it with another command, tool, script or sandbox setting. Continue the original task and finish everything that does not need the refused action. Your next final message is the only one the caller receives, so make it complete and self-contained under the original task's output requirements (including any required work_report block), and name in it what was not done and why.`;
}

function continuedArgs(
  args: readonly string[],
  conversation: string,
  settingsArgs?: readonly string[],
): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--conversation" || (settingsArgs !== undefined && args[i] === "--settings")) {
      i += 1;
      continue;
    }
    out.push(args[i]!);
  }
  return [...(settingsArgs ?? []), ...out, "--conversation", conversation];
}

function conversationFromArgs(args: readonly string[]): string | null {
  let id: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--conversation") {
      const value = args[i + 1]?.trim();
      id = value || null;
      i += 1;
    }
  }
  return id;
}

function deniedOf(cut: HarnessEvent): string[] {
  const listed = cut.payload?.["denied_actions"];
  if (Array.isArray(listed) && listed.every((item) => typeof item === "string"))
    return listed as string[];
  return (cut.permission_denial?.permission ?? "unknown").split(",");
}

const sameActions = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item) => b.includes(item));

function annotateCut(
  cut: HarnessEvent,
  continuations: number,
  reason: string,
  extraPayload?: Record<string, unknown>,
): HarnessEvent {
  return {
    ...cut,
    ...(continuations > 0
      ? {
          error: `${cut.error ?? "agy headless tool permission refused"} (after ${continuations} continuation(s) of the same conversation)`,
        }
      : {}),
    payload: { ...cut.payload, ...extraPayload, continuations, continuation_stopped: reason },
  };
}

function abortedCompleted(base: HarnessEvent | null, sessionId: string): HarnessEvent {
  return {
    ...(base ?? { type: "completed" as const, session_id: sessionId, ts: nowIso() }),
    aborted: true,
    payload: { ...(base?.payload ?? {}), aborted: true },
  };
}

/** An internal mismatch/unconfirmed abort must never look like an operator Stop. */
function sanitizeInternalAbort(
  completed: HarnessEvent | null,
  ownAborted: boolean,
  externallyAborted: boolean,
): HarnessEvent | null {
  if (!completed || !ownAborted || externallyAborted) return completed;
  const payload = completed.payload ? { ...completed.payload } : undefined;
  if (payload) delete payload["aborted"];
  const { aborted: _aborted, ...rest } = completed;
  return {
    ...rest,
    ...(payload && Object.keys(payload).length > 0 ? { payload } : {}),
  };
}

function mergeFailedContinuationCompleted(
  base: HarnessEvent | null,
  failed: HarnessEvent | null,
  sessionId: string,
  externallyAborted: boolean,
): HarnessEvent | null {
  if (!base && !failed) return null;
  const basePayload: Record<string, unknown> = { ...(base?.payload ?? {}) };
  const failedPayload = failed?.payload ?? {};
  for (const field of [
    "termination_unconfirmed",
    "spawn_failed",
    "output_drain",
    "exit_signal",
  ] as const) {
    if (failedPayload[field] !== undefined) basePayload[field] = failedPayload[field];
  }
  if (typeof failedPayload["exit_code"] === "number" && failedPayload["exit_code"] !== 0) {
    basePayload["exit_code"] = failedPayload["exit_code"];
  }
  const baseTail = typeof basePayload["stderr_tail"] === "string" ? basePayload["stderr_tail"] : "";
  const failedTail =
    typeof failedPayload["stderr_tail"] === "string" ? failedPayload["stderr_tail"] : "";
  const mergedTail = [baseTail, failedTail].filter(Boolean).join("\n").slice(-2000).trim();
  if (mergedTail) basePayload["stderr_tail"] = mergedTail;
  if (externallyAborted) basePayload["aborted"] = true;
  else delete basePayload["aborted"];
  const out: HarnessEvent = {
    ...(base ?? failed!),
    type: "completed",
    session_id: sessionId,
    ts: failed?.ts ?? base?.ts ?? nowIso(),
    ...(Object.keys(basePayload).length > 0 ? { payload: basePayload } : {}),
  };
  if (externallyAborted) out.aborted = true;
  else delete out.aborted;
  return out;
}

function initialIdentityError(
  turn: AgyTurnOutcome,
  requestedConversation: string | null,
  sessionId: string,
): HarnessEvent {
  if (requestedConversation !== null && turn.mismatch !== null) {
    return {
      type: "error",
      session_id: sessionId,
      ts: nowIso(),
      error: `agy reported conversation ${turn.mismatch}, not requested conversation ${requestedConversation}; response rejected`,
      payload: {
        code: CONTINUITY_IDENTITY_MISMATCH_CODE,
        requested_session_id: requestedConversation,
        native_session_id: turn.mismatch,
      },
    };
  }
  if (requestedConversation !== null) {
    return {
      type: "error",
      session_id: sessionId,
      ts: nowIso(),
      error: `agy did not confirm requested conversation ${requestedConversation}; response rejected`,
      payload: {
        code: "agy_resume_conversation_unconfirmed",
        requested_session_id: requestedConversation,
      },
    };
  }
  const earlier = turn.reportedConversation ?? turn.seenFrameConversation;
  return {
    type: "error",
    session_id: sessionId,
    ts: nowIso(),
    error: `agy reported conflicting conversation ids (${earlier ?? "earlier"} vs ${turn.mismatch ?? "unknown"}) in one turn; response rejected`,
    payload: {
      code: "agy_conversation_id_conflict",
      ...(earlier ? { earlier_session_id: earlier } : {}),
      ...(turn.mismatch ? { native_session_id: turn.mismatch } : {}),
    },
  };
}

function* finishUnconfirmedInitialTurn(
  turn: AgyTurnOutcome,
  requestedConversation: string | null,
  externallyStopped: boolean,
  sessionId: string,
): Generator<HarnessEvent> {
  yield* turn.abandonSpeech(
    "streamed text of the turn whose conversation identity agy could not confirm",
  );
  if (turn.mismatch === null && !turn.sawUnconfirmedOutput && externallyStopped) {
    yield turn.completed ?? abortedCompleted(null, sessionId);
    return;
  }
  if (
    turn.mismatch === null &&
    !turn.sawUnconfirmedOutput &&
    (turn.rateLimited ||
      turn.independentTerminal ||
      turn.completed?.payload?.["spawn_failed"] === true)
  ) {
    const completed = sanitizeInternalAbort(turn.completed, turn.ownAborted, externallyStopped);
    if (completed) yield completed;
    return;
  }
  yield initialIdentityError(turn, requestedConversation, sessionId);
  yield (
    sanitizeInternalAbort(turn.completed, turn.ownAborted, externallyStopped) ?? {
      type: "completed",
      session_id: sessionId,
      ts: nowIso(),
    }
  );
}

function* finishUnconfirmedContinuation(
  turn: AgyTurnOutcome,
  pending: PendingCut,
  externallyStopped: boolean,
  sessionId: string,
): Generator<HarnessEvent> {
  yield* turn.abandonSpeech(
    "streamed text of the continuation agy could not confirm in the same conversation",
  );
  // Externally aborted before `init` (Stop / inactivity timeout): never hijack into saved permission_denial.
  if (turn.mismatch === null && externallyStopped) {
    if (turn.completed) yield turn.completed;
    return;
  }
  // A quota error, independent request-refusal or vendor failure before `init`
  // terminates this call on its own cause instead of falling back to the earlier
  // denial. A quota error also keeps the saved permission_denial beside the
  // genuine rate_limit (for account quota accounting), so the orchestrator stops
  // instead of rotating to a new account/conversation.
  if (
    (turn.rateLimited || turn.independentTerminal) &&
    turn.mismatch === null &&
    turn.completed?.payload?.["spawn_failed"] !== true
  ) {
    if (turn.rateLimited) yield annotateCut(pending.cut, pending.continuations, "rate_limited");
    const completed =
      sanitizeInternalAbort(turn.completed, turn.ownAborted, externallyStopped) ??
      pending.completed;
    if (completed) yield completed;
    return;
  }
  const failReason =
    turn.mismatch !== null
      ? "conversation_mismatch"
      : turn.completed?.payload?.["spawn_failed"] === true
        ? "spawn_failed"
        : "unconfirmed_conversation";
  yield annotateCut(pending.cut, pending.continuations, failReason);
  const merged = mergeFailedContinuationCompleted(
    pending.completed,
    turn.completed,
    sessionId,
    externallyStopped,
  );
  if (merged) yield merged;
}

function admissionRefused(
  sessionId: string,
  continuation: number,
  error: unknown,
): { status: HarnessEvent; detail: string } {
  const detail = redactSecrets(error instanceof Error ? error.message : String(error)).slice(
    0,
    300,
  );
  return {
    detail,
    status: {
      type: "status",
      session_id: sessionId,
      ts: nowIso(),
      text: `agy continuation ${continuation} refused by caller admission: ${detail}`,
      payload: {
        code: "agy_permission_continuation_admission_refused",
        continuation,
        reason: detail,
      },
    },
  };
}

/** Check the cut, announce a proposed continuation, then admit the actual send. */
async function* prepareContinuation(args: {
  options: AgyContinuationOptions;
  turnIndex: number;
  turn: AgyTurnOutcome;
  denied: readonly string[];
  previousDenied: readonly string[] | null;
  forbidden: boolean;
  conversation: string | null;
  confirmedModel: string | null;
  stopped: () => boolean;
  externalStopSignal: () => AbortSignal | undefined;
}): AsyncGenerator<HarnessEvent, GuardOutcome> {
  const { options, turnIndex, turn, denied, previousDenied, stopped } = args;
  const repeated =
    previousDenied !== null &&
    sameActions(denied, previousDenied) &&
    turn.toolCalls <= 1 &&
    !turn.wrote;
  const reason = args.forbidden
    ? "single_native_dispatch"
    : turnIndex >= AGY_MAX_PERMISSION_CONTINUATIONS
      ? "exhausted"
      : args.conversation === null
        ? "no_conversation"
        : turn.notRetryable
          ? "vendor_not_retryable"
          : turn.rateLimited
            ? "rate_limited"
            : stopped() || turn.completed?.aborted === true
              ? "stopped"
              : repeated
                ? "repeated_without_progress"
                : null;
  if (reason !== null) return { reason };
  const tail = turn.completed?.payload?.["stderr_tail"];
  yield {
    type: "status",
    session_id: options.spec.session_id,
    ts: nowIso(),
    text: `agy ended the turn on a refused ${denied.join(", ")} call (not executed); preparing to continue the same conversation without it (${turnIndex + 1} of ${AGY_MAX_PERMISSION_CONTINUATIONS})`,
    payload: {
      code: "agy_permission_denial_continued",
      denied_actions: denied,
      continuation: turnIndex + 1,
      ...(typeof tail === "string" ? { stderr_tail: tail } : {}),
    },
  };
  if (stopped()) return { reason: "stopped" };

  if (options.confirmProgram) {
    const confirm = options.confirmProgram(args.externalStopSignal());
    let step = await confirm.next();
    while (!step.done) {
      if (step.value.type !== "completed") yield step.value;
      step = await confirm.next();
    }
    if (!step.value)
      return {
        reason: stopped() || turn.completed?.aborted === true ? "stopped" : "program_changed",
      };
    if (stopped()) return { reason: "stopped" };
  }

  let settingsArgs: readonly string[] | undefined;
  let dispose: (() => void) | undefined;
  if (options.confirmPolicy) {
    const policy = await options.confirmPolicy(turnIndex + 1, args.externalStopSignal());
    if (stopped()) {
      if (policy.ok) policy.dispose?.();
      return { reason: "stopped" };
    }
    if (!policy.ok) {
      yield {
        type: "status",
        session_id: options.spec.session_id,
        ts: nowIso(),
        text: `agy continuation ${turnIndex + 1} stopped because approved policy could not be confirmed: ${policy.detail}`,
        payload: {
          code:
            policy.reason === "policy_changed"
              ? "agy_permission_continuation_policy_changed"
              : "agy_permission_continuation_policy_unverifiable",
          continuation: turnIndex + 1,
          reason: policy.detail,
        },
      };
      return { reason: policy.reason };
    }
    settingsArgs = policy.settingsArgs;
    dispose = policy.dispose;
  }

  if (stopped()) {
    dispose?.();
    return { reason: "stopped" };
  }
  const stopSig = args.externalStopSignal();
  try {
    await admitPreparedProcessing(
      {
        ...options.spec,
        extra: { ...options.spec.extra, ...(stopSig ? { abortSignal: stopSig } : {}) },
      },
      { confirmedModel: args.confirmedModel },
    );
  } catch (error) {
    dispose?.();
    if (stopped()) return { reason: "stopped" };
    const refusal = admissionRefused(options.spec.session_id, turnIndex + 1, error);
    yield refusal.status;
    return { reason: "admission_refused", extra: { admission_refusal: refusal.detail } };
  }
  if (stopped()) {
    dispose?.();
    return { reason: "stopped" };
  }
  return { reason: null, settingsArgs, dispose };
}

export async function* runAgyWithPermissionContinuation(
  options: AgyContinuationOptions,
): AsyncGenerator<HarnessEvent> {
  const { spec } = options;
  const runSignal = abortSignalFromSpec(spec);
  const stopped = (): boolean => runSignal?.aborted === true || options.cancelled?.aborted === true;
  const stopSignals = [runSignal, options.cancelled].filter(
    (s): s is AbortSignal => s !== undefined,
  );
  const externalStopSignal = (): AbortSignal | undefined =>
    stopSignals.length <= 1 ? stopSignals[0] : AbortSignal.any(stopSignals);
  const forbidden = spec.extra?.[AGY_SINGLE_NATIVE_DISPATCH] === true;
  const requestedConversation =
    spec.resume_session_id?.trim() || conversationFromArgs(options.args);

  let conversation: string | null = null;
  let previousUsage: AgyUsage | null =
    requestedConversation !== null ? (options.initialUsageBaseline ?? null) : null;
  let previousDenied: string[] | null = null;
  let confirmedModel: string | null = null;
  const refused: string[] = [];
  let pending: PendingCut | null = null;
  let nextSettingsArgs: readonly string[] | undefined;
  let nextDispose: (() => void) | undefined;

  try {
    for (let n = 0; ; n += 1) {
      if (n === 0 && stopped()) {
        yield abortedCompleted(null, spec.session_id);
        return;
      }
      const turnDispose = nextDispose;
      nextDispose = undefined;
      const turnArgs =
        n === 0 ? options.args : continuedArgs(options.args, conversation!, nextSettingsArgs);
      nextSettingsArgs = undefined;
      let turn: AgyTurnOutcome;
      try {
        turn = yield* runAgyTurn({
          turnIndex: n,
          spec,
          args: turnArgs,
          input: n === 0 ? options.input : agyPermissionContinuationNote(n, previousDenied ?? []),
          stopSignals,
          launch: options.launch,
          expectedConversation: conversation,
          requestedConversation,
          previousUsage,
          priorRefused: refused,
          speechKey: options.speechKeys ? `agy-turn-${spec.session_id}-${n}` : null,
        });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (!pending || code !== "credential_binding_changed") throw error;
        // A continuation's pre-spawn check refused: nothing ran, the saved denial stands.
        const refusal = admissionRefused(spec.session_id, n, error);
        yield refusal.status;
        yield annotateCut(pending.cut, pending.continuations, "admission_refused", {
          admission_refusal: refusal.detail,
        });
        if (pending.completed) yield pending.completed;
        return;
      } finally {
        turnDispose?.();
      }
      if (n === 0 && turn.confirmed && turn.mismatch === null) {
        conversation = turn.reportedConversation;
      }
      // The admissible model fact: what the init confirming this conversation reported.
      if (turn.confirmed && turn.mismatch === null && turn.observedModel !== null) {
        confirmedModel = turn.observedModel;
      }
      if (turn.confirmed && turn.mismatch === null && turn.confirmedUsage) {
        previousUsage = turn.confirmedUsage;
        if (conversation !== null) options.onConfirmedUsage?.(conversation, turn.confirmedUsage);
      }

      if (!turn.confirmed || turn.mismatch !== null) {
        if (n === 0) {
          yield* finishUnconfirmedInitialTurn(
            turn,
            requestedConversation,
            stopped(),
            spec.session_id,
          );
        } else {
          yield* finishUnconfirmedContinuation(turn, pending!, stopped(), spec.session_id);
        }
        return;
      }
      if (!turn.cut) {
        if (n > 0 && turn.rateLimited && !stopped() && turn.completed?.aborted !== true) {
          yield* turn.abandonSpeech("streamed text of the turn agy ended on a rate limit");
          yield annotateCut(pending!.cut, n, "rate_limited");
          if (turn.completed) yield turn.completed;
          return;
        }
        yield* turn.flushEvidence();
        if (turn.completed) yield turn.completed;
        return;
      }

      // Cut turn: retain exact evidence in transcripts, and abandon review speech
      // immediately so unfinished output never reaches the decision parser.
      yield* turn.abandonSpeech("streamed text of the turn agy ended on a refused call");
      const denied = deniedOf(turn.cut);
      const guard = yield* prepareContinuation({
        options,
        turnIndex: n,
        turn,
        denied,
        previousDenied,
        forbidden: forbidden || options.singleNativeDispatch?.() === true,
        conversation,
        confirmedModel,
        stopped,
        externalStopSignal,
      });
      if (guard.reason !== null) {
        guard.dispose?.();
        yield annotateCut(turn.cut, n, guard.reason, guard.extra);
        if (guard.reason === "stopped" && stopped()) {
          yield abortedCompleted(turn.completed, spec.session_id);
        } else if (turn.completed) {
          yield turn.completed;
        }
        return;
      }

      nextSettingsArgs = guard.settingsArgs;
      nextDispose = guard.dispose;
      for (const action of denied) if (!refused.includes(action)) refused.push(action);
      pending = { cut: turn.cut, completed: turn.completed, continuations: n };
      previousDenied = denied;
    }
  } finally {
    nextDispose?.();
  }
}
