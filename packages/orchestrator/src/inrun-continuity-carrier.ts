/** Compose a continued try, its receipt and the terminal resumable block.
 * The per-attempt controller in `inrun-continuity.ts` owns the mutable state. */
import { join } from "node:path";
import { NATIVE_SESSION_SOURCE_CHANGED, type SessionMoveSourceProof } from "@claudexor/core";
import {
  HarnessRunSpec as HarnessRunSpecSchema,
  type AuthSourceKind,
  type HarnessEvent,
  type HarnessRunSpec,
  type ResumableCause,
  type RunContinuityReceipt,
  type RunResumable,
  type SessionCapsule,
} from "@claudexor/schema";
import { readRunEvents } from "@claudexor/event-log";
import { wholeCharPrefix } from "@claudexor/util";
import { carryingAttempt, runExecutionFacts, type RecordedCredential } from "@claudexor/workspace";
import { laneStorePreference, type LaneStorePreference } from "./auth-route-classification.js";
import {
  decideCarrier,
  prepareCarrier,
  type CarrierFacts,
  type MoveDisposition,
} from "./carrier-planner.js";
import {
  claudeMovePreference,
  PendingMove,
  prepareMovedSpec,
  unprovedWriterError,
} from "./moved-session.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import { admissionLabel, readlessWorkOrder } from "./continuation-evidence.js";
import {
  diffStatFromPatch,
  recordedFolderNote,
  workOrderFile,
} from "./continuation-evidence-io.js";
import { completeInputPath, uncertainSteering, type UncertainInput } from "./continuation-input.js";
import { continuationNotice } from "./continuity-notice.js";
import { outsideCarrier, replayed } from "./inrun-continuity-answers.js";
import { rebriefedPrompt, type ToldThread } from "./inrun-continuity-thread.js";
import type { AfterTryVerdict, InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { routeListsModel } from "./modelGovernance.js";
import { rotateSpecOnTypedLimit, type EmitFn } from "./credential-profile-rotation.js";
import type { LimitedAccount } from "./account-policy.js";
import {
  inRunRotationArgs,
  reactiveRotationEvidence,
  rotationRetryEligible,
} from "./rotation-predicate.js";
import { withRotationAttempts, type PoolAttemptEvidence } from "./pool-attempt-evidence.js";
import {
  registryProfile,
  relocateSessionCapsule,
  storeEnvFor,
  writeSessionCapsule,
} from "./session-capsule.js";

/** What the controller remembers about the try it prepared as a continuation. */
export interface ContinuedTry {
  carrier: RunContinuityReceipt["carrier"];
  cause: ResumableCause;
  fromProfileId: string | null;
  toProfileId: string | null;
  memory: RunContinuityReceipt["memory"];
  inputDelivery: RunContinuityReceipt["inputDelivery"];
  /** The first try of a `continueFrom` successor: the predecessor's run and
   * attempt, and whether this run executes in its root. In-run tries leave
   * both unset (this run, same root). */
  from?: { runId: string; attemptId: string };
  workspace?: RunContinuityReceipt["workspace"];
  summarized: boolean;
  /** What a try that starts a new session is told of its thread's earlier turns. */
  told?: ToldThread | null;
  /** Set only when a native_moved carrier invoked the source's retirement. */
  sourceRetirement?: RunContinuityReceipt["sourceRetirement"];
  /** A native_moved try whose target has not accepted the session yet. */
  pendingMove?: PendingMove;
  /** A move outcome, a folder-bound session or one its store no longer holds left a fresh
   * Continue carrying only its evidence index. */
  freshAfterMove?: true;
  /** Why the native carrier was abandoned (the ladder went on to its next rung). */
  moveNote?: string;
  moveCode?: MoveDisposition["moveCode"];
}

/** Retire a moved session's source only after the target accepted the session
 * and its new holder was published: removal that fails, possibly part-way, is
 * not a confirmed retirement. */
export async function retireMovedSource(
  retire: (() => void | Promise<void>) | undefined,
): Promise<Pick<ContinuedTry, "sourceRetirement">> {
  if (!retire) return {};
  try {
    await retire();
    return { sourceRetirement: "retired" };
  } catch {
    return { sourceRetirement: "not_confirmed" };
  }
}

/** Attempts of this run whose work this attempt carries: itself and the earlier
 * serial attempts its seed re-briefs (a fallback or checkpoint continuation). */
function carriedRunAttempts(deps: InRunContinuityDeps): ReadonlySet<string> {
  const earlier = (deps.seed?.evidenceSources ?? [])
    .filter((source) => source.runDir === deps.runDir)
    .flatMap((source) => source.attemptIds ?? [source.attemptId]);
  return new Set([...earlier, deps.attemptId]);
}

/** The typed limit that ended a try (A11 evidence quality). */
export interface LimitEvidenceState {
  resetsAt: string | null;
  retryDelayMs: number | null;
  constraintId: string | null;
  /** `unknown`: a usage refusal that names no reopening time (#558); never a same-account retry. */
  reopening?: "unknown" | null;
}

export interface ContinuedTryContext {
  deps: InRunContinuityDeps;
  capsule: SessionCapsule | null;
  acted: boolean;
  nativeRejected: boolean;
  /** Index of the try that just settled; the successor is `tryIndex + 1`. */
  tryIndex: number;
  /** Null once a process accepted the first notice. */
  unstartedInputs: UncertainInput[] | null;
  /** The attempt's retained assistant output, read only when a packet needs it. */
  retainedOutput: () => string;
  /** History quality of the capsule's session (a packet-born session stays partial). */
  sessionMemory: RunContinuityReceipt["memory"];
  /** The source profile's own limit when the hop was planned; restored if the
   * target does not accept the session. */
  sourceLimit?: LimitEvidenceState | null;
  sourceWritersGone: (capsule: SessionCapsule) => boolean;
  expectedMoveSource?: SessionMoveSourceProof;
}

export interface ComposedContinuedTry {
  verdict: AfterTryVerdict;
  /** Null for a fresh replay (today's rule). */
  continued: ContinuedTry | null;
  /** The capsule after a native location/move (the new holder), or null when unchanged. */
  capsule: SessionCapsule | null;
  stopBeforeMove?: "writer_unconfirmed" | "source_unverified";
}

/** An account as the adapter looks up its store. One without a row takes its
 * route from `spec` and its admission, but only where that spec runs on it too (a
 * predecessor's holder has to prove it, `predecessorHolder`), and never for a
 * predecessor's session with no recorded file (`heldFile: null`): a native login,
 * an env OAuth token and an API key all leave the same null holder. */
export function profileRef(
  deps: InRunContinuityDeps,
  spec: HarnessRunSpec,
  profileId: string | null,
  heldFile?: string | null,
  ownCredential = true,
) {
  const row = registryProfile(deps.registry, profileId, deps.adapter.id);
  const ownRoute =
    ownCredential && profileId === null && !spec.credential_profile && heldFile !== null;
  const route = ownRoute ? laneStorePreference(deps.route?.quotaAdmission, spec) : undefined;
  return {
    profileId,
    env: storeEnvFor(spec.env, row, heldFile, route),
    storeLocator: row?.isolation_locator ?? null,
  };
}

/** The credential behind each store preference of a run without a row. */
const STORE_SOURCE: Record<LaneStorePreference, AuthSourceKind> = {
  auto: "native_session",
  subscription: "native_session",
  oauth_token: "oauth_token_env",
  api_key: "api_key_env",
};

/** A predecessor's holder, as this run may use it. Two null profiles are not one account:
 * Claude's login, setup token and API key all run without a row, and a kept envelope gives the
 * last two one store. The credential the session's own start recorded decides: any other one
 * refuses the native resume. That start is the selected predecessor's or the one its exact
 * native links lead back to, never a run found by session id. A legacy file can still prove the
 * default login's store: the adapter checks the recorded path before looking up the id there. */
export function predecessorHolder(
  deps: InRunContinuityDeps,
  spec: HarnessRunSpec,
  capsule: SessionCapsule | null,
  recorded: RecordedCredential | null,
) {
  const targetId = spec.credential_profile?.profile_id ?? null;
  const holderId = capsule ? capsule.holderProfileId : targetId;
  // An older start's paid route names its key; its `vendor_native` alone proves neither kind.
  const source =
    recorded?.source ?? (recorded?.route === "managed_api_key" ? "api_key_env" : undefined);
  // Auto is on the login only where admission found it usable; without a route it is unknown.
  const admission = deps.route?.quotaAdmission;
  const store = laneStorePreference(admission, spec);
  const own =
    store === "auto" && admission?.route !== "vendor_native" ? undefined : STORE_SOURCE[store];
  const unnamed = deps.adapter.id === "claude" && capsule !== null && holderId === null;
  const proven = targetId === null && source !== undefined && source === own;
  const checkLogin =
    (source === "native_session" || (source === undefined && !!capsule?.file)) &&
    (targetId !== null || own === "native_session");
  const scoped = proven && !!capsule?.file;
  return {
    profile: profileRef(deps, spec, holderId, capsule?.file, !unnamed || scoped),
    route: recorded?.route,
    refused:
      unnamed && !scoped && !checkLogin
        ? `Could not verify the same Claude credential and store for the saved session (${source ?? "unknown source"}); continuing from saved evidence`
        : undefined,
  };
}

/** Whether a vendor process of this run was accepted (`openLaterAttempt` reads the same). */
function startedHere(runDir: string): boolean {
  const { events } = readRunEvents(join(runDir, "events.jsonl"));
  return carryingAttempt(runExecutionFacts(events)) !== null;
}

/** Plan and prepare the carrier for the next try, then compose its spec. */
export async function composeContinuedTry(
  ctx: ContinuedTryContext,
  facts: TryFacts,
  base: HarnessRunSpec,
  cause: ResumableCause,
  delayMs: number,
): Promise<ComposedContinuedTry> {
  const { deps } = ctx;
  const completed = deps.seed?.completed;
  const from = facts.runSpec.credential_profile?.profile_id ?? null;
  const to = base.credential_profile?.profile_id ?? null;
  const effectiveModel = facts.telemetry.observedModel ?? base.model_hint ?? null;
  const carrierFacts: CarrierFacts = {
    capsule: ctx.capsule,
    acted: ctx.acted,
    cause,
    sourceProfile: profileRef(
      deps,
      facts.runSpec,
      ctx.capsule ? ctx.capsule.holderProfileId : from,
      ctx.capsule?.file,
    ),
    targetProfile: profileRef(deps, base, to),
    effectiveModel,
    preference: claudeMovePreference(deps, ctx.capsule, to, "auto"),
    adapter: deps.adapter,
    nativeRejected: ctx.nativeRejected,
  };
  const wholeWorkOrder = readlessWorkOrder(deps.route, deps.workOrder, deps.firstPrompt);
  const decision = decideCarrier(carrierFacts);
  if (
    deps.adapter.id === "claude" &&
    decision.ladder[0] === "native_moved" &&
    ctx.capsule &&
    !ctx.sourceWritersGone(ctx.capsule)
  )
    return {
      verdict: { kind: "terminal", error: unprovedWriterError(deps) },
      continued: null,
      capsule: null,
      stopBeforeMove: "writer_unconfirmed",
    };
  const prepared = await prepareCarrier(decision, {
    facts: carrierFacts,
    evidence: {
      runDir: deps.runDir,
      attemptId: deps.attemptId,
      workOrder: deps.workOrder,
      workOrderPath: wholeWorkOrder ? null : workOrderFile(deps.runDir),
      workOrderInPrompt: wholeWorkOrder !== null,
      steering: [],
      predecessors: deps.seed?.evidenceSources,
    },
    targetCwd: base.cwd,
    disposableRoot: deps.disposableRoot,
    runId: deps.runId,
    expectedMoveSource: ctx.expectedMoveSource,
    retainedOutput: ctx.retainedOutput,
    // The whole projection the packet's bounded section cuts, beside its index.
    retainedOutputFile: join(
      deps.attemptDir,
      "continuation",
      `retained-output-try${ctx.tryIndex + 1}.md`,
    ),
    diffStat: facts.currentDiff ? diffStatFromPatch(facts.currentDiff) : null,
    completed,
  });
  const move =
    "move" in prepared && prepared.move
      ? new PendingMove(
          prepared.move.source,
          prepared.capsule,
          prepared.move.custody,
          ctx.sourceLimit ?? null,
        )
      : undefined;
  if (
    !move &&
    (ctx.expectedMoveSource ||
      ("moveCode" in prepared && prepared.moveCode === NATIVE_SESSION_SOURCE_CHANGED))
  ) {
    const reason = "moveNote" in prepared ? prepared.moveNote : undefined;
    const code =
      "moveCode" in prepared && prepared.moveCode === NATIVE_SESSION_SOURCE_CHANGED
        ? prepared.moveCode
        : "native_session_move_source_unverified";
    const error = Object.assign(
      new Error(
        `Could not transfer the Claude session from its current holder${reason ? `: ${reason}` : ""}`,
      ),
      { code },
    );
    emitMoveCustodyStatus(
      deps.emit,
      deps.adapter.id,
      error.message,
      { code: error.code },
      deps.attemptId,
    );
    return {
      verdict: { kind: "terminal", error },
      continued: null,
      capsule: null,
      stopBeforeMove: "source_unverified",
    };
  }
  return prepareMovedSpec(deps, move, async () => {
    if (prepared.carrier === "fresh") {
      if (prepared.moveNote)
        emitMoveCustodyStatus(
          deps.emit,
          deps.adapter.id,
          prepared.moveNote,
          {
            native_session_move: "refused",
            ...(prepared.moveCode ? { code: prepared.moveCode } : {}),
          },
          deps.attemptId,
        );
      return {
        verdict: { kind: "continue", spec: await replayed(deps, base), delayMs },
        continued: null,
        capsule: null,
      };
    }
    // Until a process of this run has started here, the one continued is still the seeded
    // predecessor, wherever that one worked and whatever its session does not hold.
    const { previousFolder, outside, ownInputUnread } = deps.seed ?? {};
    const seeded = (previousFolder || outside) && !startedHere(deps.runDir);
    const resumed = prepared.carrier === "packet" ? null : prepared.resumeRef.nativeSessionId;
    const folderNote = recordedFolderNote(
      deps.cwd,
      deps.seed?.evidenceSources,
      seeded ? previousFolder : undefined,
      resumed !== null,
    );
    const { runDir } = deps;
    const carried = carriedRunAttempts(deps);
    const pending = ctx.unstartedInputs;
    const order = resumed && pending && ownInputUnread ? deps.workOrder : undefined;
    const uncertainInput = uncertainInputFor(runDir, pending ?? [], carried, runDir, order);
    const unheld = await outsideCarrier(deps, carried, resumed, uncertainInput !== null);
    const notice = continuationNotice({
      cause,
      completed,
      otherFolder: folderNote !== "",
      uncertainInput,
      callerText: [folderNote, seeded && resumed && outside, unheld].filter(Boolean).join("\n\n"),
    });
    // A null hint must not re-resolve to another default on any continued try:
    // native and packet carriers pin the attested model, but only an id the route itself
    // lists — an observed display label is never sent as a model id.
    const attested = facts.telemetry.observedModel;
    const pinned =
      base.model_hint == null && attested
        ? !!deps.route && (await routeListsModel(deps.route, base, attested))
        : false;
    const modelHint = base.model_hint ?? (pinned ? attested : null);
    const continued: ContinuedTry = {
      carrier: prepared.carrier,
      summarized: prepared.carrier === "packet" && prepared.packet.summarized,
      cause,
      fromProfileId: move ? move.source.holderProfileId : from,
      toProfileId: to,
      memory: prepared.carrier === "packet" ? "partial" : ctx.sessionMemory,
      inputDelivery: uncertainInput === null ? "confirmed" : "uncertain",
      ...(move ? { pendingMove: move } : {}),
      ...("moveNote" in prepared
        ? { moveNote: prepared.moveNote, moveCode: prepared.moveCode }
        : {}),
    };
    if (prepared.carrier === "packet") {
      const { prompt, told } = await rebriefedPrompt(deps, ctx.tryIndex + 1, to, {
        originalPrompt: deps.firstPrompt,
        notice,
        evidenceMarkdown: prepared.packet.markdown,
        completed,
        workOrder: wholeWorkOrder,
      });
      const spec = HarnessRunSpecSchema.parse({
        ...base,
        model_hint: modelHint,
        resume_session_id: null,
        prompt,
      });
      const verdict = { kind: "continue" as const, spec, delayMs };
      return { verdict, continued: { ...continued, told }, capsule: null };
    }
    const spec = HarnessRunSpecSchema.parse({
      ...base,
      model_hint: modelHint,
      resume_session_id: prepared.resumeRef.nativeSessionId,
      prompt: notice,
    });
    if (!move) {
      writeSessionCapsule(deps.attemptDir, prepared.capsule);
      Object.assign(continued, await retireMovedSource(prepared.retire));
    }
    return {
      verdict: { kind: "continue", spec, delayMs },
      continued,
      capsule: prepared.capsule,
    };
  });
}

/** Unconfirmed caller text and steering, including the chain until a newer run starts. */
export function uncertainInputFor(
  runDir: string,
  previousInputs: readonly UncertainInput[],
  attempts: ReadonlySet<string> | undefined,
  currentRunDir = runDir,
  unreadWorkOrder?: string,
): string | null {
  // The complete order already holds every caller's text. Only steering still needs quotes.
  const inputs = unreadWorkOrder ? previousInputs.filter((i) => i.steering) : [...previousInputs];
  const sameRun = inputs.findIndex((input) => input.runDir === runDir);
  // The chain already includes each stopped run's admission facts, newest first.
  const extra = uncertainSteering(runDir, attempts).filter(
    (m) => !inputs.some((i) => i.runDir === runDir && i.text === m.text),
  );
  inputs.splice(sameRun < 0 ? inputs.length : sameRun, 0, ...extra);
  let remaining = 2048;
  const parts = inputs.map((input) => {
    const quote = wholeCharPrefix(input.text, remaining);
    remaining -= quote.length;
    const body =
      quote.length === input.text.length
        ? quote
        : `${quote}\n[cut: ${quote.length} of ${input.text.length} characters; the complete text is in ${completeInputPath(input, currentRunDir)}]`;
    return input.admission ? `${admissionLabel(input.admission)}\n${body}` : body;
  });
  if (unreadWorkOrder) parts.unshift(unreadWorkOrder);
  return parts.length ? parts.join("\n\n") : null;
}

/** The terminal `resumable` block of an attempt whose work is unfinished. */
export function resumableBlock(input: {
  deps: InRunContinuityDeps;
  cause: ResumableCause;
  capsule: SessionCapsule | null;
  /** The route the capsule's holder ran on, when this attempt or its predecessors saw it start. */
  holderRoute?: HarnessEvent["credential_route"];
  nativeRejected: boolean;
  holderOnly?: boolean;
  acted: boolean;
  limit: LimitEvidenceState | null;
  holderLimit?: LimitEvidenceState | null;
  terminalCode: string | null;
  workspace: RunResumable["workspace"];
}): RunResumable {
  const { deps } = input;
  const limitCause = ["vendor_limit", "pinned_limit", "pool_exhausted"].includes(input.cause);
  const limit = input.holderLimit ?? (limitCause ? input.limit : null);
  const session = input.capsule && !input.nativeRejected ? input.capsule : null;
  // A known Claude API-key holder offers no `native_moved`. A row names its kind; an
  // account without a row (explicit key, or auto's paid fallback) shows it only in
  // the route its session started on.
  const row = registryProfile(deps.registry, session?.holderProfileId ?? null, "claude");
  const claudeApiKeyHolder =
    deps.adapter.id === "claude" &&
    (row ? row.credential_kind === "api_key" : input.holderRoute === "managed_api_key");
  const carriers: RunResumable["carriers"] = [];
  // Without a recorded file a `resumeStore` session is never resumed, only named.
  if (session && (session.file !== null || !deps.adapter.resumeStore)) {
    carriers.push("native");
    if (deps.adapter.continuity && !input.holderOnly && !claudeApiKeyHolder)
      carriers.push("native_moved");
  }
  if (input.acted) carriers.push("packet");
  return {
    cause: input.cause,
    resetsAt: limit?.resetsAt ?? null,
    limitWindow: limit?.constraintId ?? null,
    limitEvidence: limit ? (limit.resetsAt || limit.constraintId ? "window" : "unspecified") : null,
    carriers,
    limitCode: limitCause ? (input.terminalCode ?? (limit ? "vendor_limit_rejected" : null)) : null,
    session: session
      ? {
          harness: session.harness,
          nativeSessionId: session.nativeSessionId,
          holderProfileId: session.holderProfileId,
        }
      : null,
    workspace: input.workspace,
  };
}

/** Re-locate the capsule's holder through the adapter after a try settles; a hit is persisted. */
export async function relocateCapsule(
  deps: InRunContinuityDeps,
  capsule: SessionCapsule,
  runSpec: HarnessRunSpec,
): Promise<SessionCapsule> {
  const located = await relocateSessionCapsule(
    capsule,
    deps.adapter.continuity ?? deps.adapter.resumeStore,
    // `runSpec` names the route even before a file is recorded: the session is this attempt's
    // own, or one inherited only after `predecessorHolder` found no other credential behind it.
    profileRef(deps, runSpec, capsule.holderProfileId, capsule.file ?? undefined).env,
  );
  if (located.located !== true) return capsule;
  writeSessionCapsule(deps.attemptDir, located.capsule);
  return located.capsule;
}

/** True when a strict pin hit a rotation-eligible typed vendor limit before
 * progress, so `legacy()` resolves it via `nonRotatingTerminal` (`pinned_limit`
 * + scoped error) instead of routing through `poolTerminal` (`pool_exhausted`). */
export function pinnedPreProgressLimitApplies(
  deps: Pick<InRunContinuityDeps, "rotationEnabled" | "pinned">,
  facts: TryFacts,
): boolean {
  return Boolean(
    deps.rotationEnabled &&
    deps.pinned &&
    facts.runSpec.credential_profile &&
    facts.sawTypedLimit &&
    rotationRetryEligible(reactiveRotationEvidence(inRunRotationArgs(facts, false))),
  );
}

/** The next ready profile when rotation is on; an exhausted pool names each account's own tries. */
export async function rotateAttemptProfile(input: {
  deps: InRunContinuityDeps;
  facts: TryFacts;
  accounts: { triedProfiles: Set<string>; limitedProfiles: Set<LimitedAccount> };
  limit: LimitEvidenceState | null;
  poolEvidence: PoolAttemptEvidence;
  forceEligible: boolean;
  onClaudeRotation?: (payload: Record<string, unknown>) => void;
}): Promise<Awaited<ReturnType<typeof rotateSpecOnTypedLimit>>> {
  const { deps, facts, accounts, limit, poolEvidence, forceEligible } = input;
  if (!deps.rotationEnabled) return null;
  const { runSpec } = facts;
  const observed = deps.rotationObservations(runSpec, facts.newTransients, facts.refusal);
  // INV-135: a continued try goes on with the model this one attested (composeContinuedTry).
  const continuesOn =
    (forceEligible && runSpec.model_hint == null && facts.telemetry.observedModel) || undefined;
  return rotateSpecOnTypedLimit({
    spec: runSpec,
    harnessId: deps.adapter.id,
    attemptId: deps.attemptId,
    policy: deps.policy,
    registry: deps.registry,
    quotaSnapshots: deps.quotaSnapshots,
    accountRules: deps.accountRules,
    probeReadyProfiles: (statuses) =>
      deps.probeReadyProfiles(runSpec, accounts.triedProfiles, statuses),
    ...observed,
    softEvidence: () => ({ ...observed.softEvidence?.(), continuesOn }),
    creditAdmission:
      (runSpec.model_hint ?? null) === deps.route?.quotaAdmission.model
        ? deps.route?.readAccountCredits
        : undefined,
    allowsCreditRotation: (credit) => deps.route?.checkCreditPolicy?.(credit) === undefined,
    ...accounts,
    ...inRunRotationArgs(facts, forceEligible),
    // This try's own limit (with the window it named) when it saw one.
    lastLimit: limit ?? (facts.sawTypedLimit ? facts.lastLimit : null),
    // An in-run exhaustion names each account's own failed tries (settled first).
    emit: ((type, payload) =>
      type === "route.profile.rotated" && deps.adapter.id === "claude" && input.onClaudeRotation
        ? input.onClaudeRotation(payload)
        : deps.emit(
            type,
            type === "route.profile.rotation_exhausted"
              ? withRotationAttempts(payload, poolEvidence.snapshot())
              : payload,
          )) as EmitFn,
    newSessionId: deps.newSessionId,
    defaultRouteWasVendorNative: deps.defaultRouteWasVendorNative,
    pinned: deps.pinned,
  });
}
