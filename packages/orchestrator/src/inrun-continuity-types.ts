/** Inputs shared by the in-run controller and its I/O helpers. */
import type { AnswerAssembly, HarnessAdapter } from "@claudexor/core";
import type {
  CredentialProfile,
  CredentialProfileStatus,
  HarnessEvent,
  HarnessRunSpec,
  QuotaSnapshot,
  RunEventType,
  RunResumable,
} from "@claudexor/schema";
import type { AttemptOutputMarkers } from "./attemptOutputMarkers.js";
import type { AttemptTelemetry, TransientFailureObservation } from "./attemptTelemetry.js";
import type { ContinuityDisclosureResult } from "./continuity.js";
import type { AccountRules } from "./account-policy.js";
import type { ModelGovernedRoute } from "./modelGovernance.js";
import type { RoutedAdapter } from "./orchestrator.js";
import type { ProfilePolicy, rotateSpecOnTypedLimit } from "./credential-profile-rotation.js";
import type { PreProgressRefusalSubject, ServiceProducer } from "./pre-progress-refusal.js";
import type { ThreadFraming, TurnContinuity } from "./prompt-framing.js";
import type { TransientRetryPolicy } from "./runSupport.js";

import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { PoolAttemptEvidence } from "./pool-attempt-evidence.js";
import type { PredecessorEvidenceSource } from "./continuation-evidence.js";
import type { LaterAttempt } from "./continuation-later.js";
import type { PreviousFolder } from "./continuity-notice.js";

type ContinuityEmit = (
  type: RunEventType,
  payload: Record<string, unknown>,
  publish?: boolean,
) => void;

/** What the thread is told of a session beside its `started` event. */
export interface StartedSession {
  /** The only folder it can resume in (`ResumableSession`). */
  originCwd?: string | undefined;
  /** It has gone on with the work on another account. */
  moved?: boolean;
}

export interface InRunContinuityDeps {
  adapter: HarnessAdapter;
  runId: string;
  attemptId: string;
  /** The run dir (`paths.root`) — the evidence index reads `events.jsonl` there. */
  runDir: string;
  attemptDir: string;
  /** Execution root the child runs in. */
  cwd: string;
  disposableRoot?: string;
  /** Resolve only the current thread's addressed prior run journals, at transfer time. */
  priorClaudeWriterRuns?: () => string[];
  workspace: RunResumable["workspace"];
  /** The caller's original prompt (the work order), for the evidence index. */
  workOrder: string;
  /** The first try's full prompt (engine constraints included). The packet carrier resends the
   * active prompt: this one, in a thread around the record that `framing` holds by then. */
  firstPrompt: string;
  /** That prompt with its thread record kept apart (INV-137). */
  framing?: ThreadFraming;
  /** Attempts of this run that ended before this one starts, or "all" so far: it is told what they
   * asked the user (INV-137). Unset for one that works beside others. */
  earlier?: "all" | readonly string[];
  /** A fallback or D-16d checkpoint attempt continues the plan an earlier attempt of
   * the same continued run made; any other attempt never re-plans the predecessor. */
  later?: LaterAttempt;
  /** This attempt chose its own model (fallback_model, budget downgrade): an
   * inherited predecessor model never replaces it. */
  explicitModel?: boolean;
  registry: readonly CredentialProfile[];
  policy: ProfilePolicy;
  /** The quota authority's current projection (#457). Each rotation decision
   * samples it once, after its readiness probes, so a reset or replacement
   * observed after this attempt began still reaches the decision. */
  quotaSnapshots: () => readonly QuotaSnapshot[];
  /** The owner's rules for this harness's accounts at that same moment; absent = none. */
  accountRules?: () => AccountRules;
  retryPolicy: TransientRetryPolicy;
  pinned: boolean;
  defaultRouteWasVendorNative: boolean;
  requestedProfileId: string | null;
  /** False when the lane has no RunInput: rotation never fired there, and still does not. */
  rotationEnabled: boolean;
  laneEnvFor: (profileId: string | null) => Record<string, string> | null;
  probeReadyProfiles: (
    spec: HarnessRunSpec,
    tried: Set<string>,
    observed: Map<string, CredentialProfileStatus>,
  ) => Promise<ReadonlySet<string>>;
  /** Bind one try's #363 refusal/service subject before it spawns (null = nothing to record). */
  bindRefusal: (
    spec: HarnessRunSpec,
    producer: ServiceProducer,
  ) => PreProgressRefusalSubject | null;
  rotationObservations: (
    spec: HarnessRunSpec,
    transients: readonly TransientFailureObservation[],
    refusal: PreProgressRefusalSubject | null,
  ) => Pick<
    Parameters<typeof rotateSpecOnTypedLimit>[0],
    "probeCurrentSubject" | "liveUnusable" | "notePreProgressRefusal" | "softEvidence"
  >;
  emit: ContinuityEmit;
  /** The writer may launch only after the opening entry and its close settle. */
  landWriterOpening: (
    type: "harness.event",
    payload: Record<string, unknown>,
    publish: boolean,
  ) => Promise<unknown>;
  /** Reads current consent and profile bindings at the vendor spawn boundary. */
  claudeMovePolicy?: () => {
    allowed: boolean;
    registry: readonly CredentialProfile[];
    eligible?: readonly string[];
  };
  /** The same native-thread publication path as the lane's ordinary started event. */
  publishThreadSession?: (event: HarnessEvent, session: StartedSession) => boolean;
  /** The same for a session that has started without this turn's record: the thread does not go
   * on from it as if it had been told (INV-137); see `observeUntoldSession`. */
  publishUntoldSession?: InRunContinuityDeps["publishThreadSession"];
  /** Tell a new session on this account the whole thread in place of what `said` told (INV-137).
   * Its record for the prompt; null outside a thread. It is disclosed at once, as the first lane's
   * was, unless it has a file of its own (`path`): the try over recorded work that carries such a
   * record discloses it when it starts. */
  tellThread?: (
    profileId: string | null,
    said: TurnContinuity,
    path?: string,
  ) => Promise<TurnContinuity | null>;
  /** Do not reuse a failed move recovery's exact native binding in this run. */
  withholdNativeSession?: (nativeSessionId: string) => void;
  /** The model-governed route: an attested model is pinned only if it lists the id;
   * its manifest transport tells whether its process can read a file path. */
  route?: ModelGovernedRoute &
    Partial<Pick<RoutedAdapter, "implementationTransport" | "refusedLogins">>;
  /** The attempt's per-try account rows, owned by a caller whose catch must keep
   * them when finishing the attempt throws; absent = the controller's own. */
  poolEvidence?: PoolAttemptEvidence;
  newSessionId: () => string;
  /** First try of a continueFrom successor: predecessor progress and receipt. */
  seed?: {
    acted: boolean;
    completed?: boolean;
    /** Native AGY Continue must carry the work order until a try accepts it. */
    ownInputUnread?: boolean;
    continued: ContinuedTry;
    /** The route the inherited session started on; this attempt's own start replaces it. */
    holderRoute?: HarnessEvent["credential_route"];
    evidenceSources?: readonly PredecessorEvidenceSource[];
    /** How the seeded predecessor's folder differs; it holds until a process starts here. */
    previousFolder?: PreviousFolder;
    /** What the predecessor's session does not hold (`outsideSession`); told again until then. */
    outside?: string;
  } | null;
  /** Thread facts for the moved-session disclosure (INV-137); null outside a thread. */
  thread: {
    threadId: string;
    turnId: string | null;
    rejectResume?: (spec: HarnessRunSpec) => void;
    canRecoverMove?: (sid: string, full: boolean) => boolean;
    onContinuityResolved?: (turnId: string, disclosure: ContinuityDisclosureResult) => void;
  } | null;
}

/** What the loop knows when a try has settled. */
export interface TryFacts {
  runSpec: HarnessRunSpec;
  nativeTry: number;
  harnessErrored: boolean;
  /** The lane's own error text for the try (a thrown error has no error event). */
  originalError?: string | null;
  /** The try's own stream was aborted (a cancelled try is no account evidence). */
  aborted: boolean;
  /** The run was cancelled or hit its deadline only after the try settled
   * (during capture): no successor runs, but the try's own facts stand. */
  stopped?: boolean;
  budgetStopped?: boolean;
  requestRefused: boolean;
  newTransients: readonly TransientFailureObservation[];
  sawTypedLimit: boolean;
  sawRetryable: boolean;
  answer: AnswerAssembly;
  /** Today's transient-gate fact (raw: workspace unchanged and no answer text). */
  rawDeliverableEmpty: boolean;
  /** Candidate lane: the workspace diff is non-empty (the read-only lane omits it). */
  workspaceDiffNonEmpty?: boolean;
  /** The current workspace diff when the lane has one (evidence index file list). */
  currentDiff?: string;
  /** A writable lane: the exact Git-result digest, or null for an incomplete,
   * directory or legacy preview capture. Read-only access (Ask, Agent) omits it. */
  workspaceIdentity?: string | null;
  markers: AttemptOutputMarkers;
  lastLimit: { retryDelayMs: number | null; resetsAt: string | null } | null;
  refusal: PreProgressRefusalSubject | null;
  telemetry: AttemptTelemetry;
}

export type AfterTryVerdict =
  | { kind: "continue"; spec: HarnessRunSpec; delayMs: number }
  /** A typed terminal (pinned limit, pool spent): the loop records the error and stops. */
  | { kind: "terminal"; error: Error }
  | { kind: "break" };
