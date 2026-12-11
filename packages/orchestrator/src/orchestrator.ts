import { modelHandoff } from "./observed-model-telemetry.js";
import { assertCandidatePoolAvailable, resolveCandidateHarnessIds } from "./route-admission.js";
import { effectivePaidBudget, probeCandidateStatuses } from "./readiness-probe.js";
import { projectCandidateBrowserPool } from "./candidate-browser.js";
import { emitPrimaryDivergence } from "./primary-divergence.js";
import { applyWorkEnvelope, ledBy, threadContinuity, turnPrompt } from "./prompt-framing.js";
import {
  lastUnknownMediaDelivery,
  MEDIA_DELIVERY_WARNING,
  requestRefusalFailure,
} from "./runTerminalResults.js";
import {
  openRunScopeCustody,
  prepSignal,
  scopedRouteContext,
  scopedSpecEnv,
  type RunScopeCustodian,
  type RunScopeOpenedHook,
} from "./runScope.js";
import { delegationBeltFor } from "./delegationBelt.js";
import { withReviewerPromptCacheTtl } from "./prompt-cache-routing.js";
import { routeSpecKnobs } from "./route-spec-knobs.js";
import {
  bindProcessingAdmission,
  processingAttemptCostEvidence,
  processingAdmissionForLease,
  updateProcessingStreamHold,
} from "./processing-dispatch.js";
import {
  cancelledCandidatesResult,
  emptyCandidateResult,
  erroredWinnerFailure,
  failedCandidatesResult,
  failAfterCandidates,
  convergenceAuthor,
  convergenceCause,
  convergenceFailureGuidance,
  raceStatement,
} from "./candidateTerminals.js";
import {
  deepScanFailureResult,
  readOnlyChainFailureResult,
  type ReadonlyAttempt,
} from "./readonlyTerminals.js";
import {
  effectiveAuthPreference,
  laneSendAuthPreference,
  observeNativeSessionEvent,
  resumeSessionForProfile,
} from "./credential-profiles.js";
import {
  AdmissionProfileProbes,
  OrchestratorCredentials,
  reviewerProfileResolver,
} from "./orchestrator-credentials.js";
import { AskReadinessRefusal, unknownAskReadiness } from "./account-admission-refusal.js";
import type { InRunContinuity } from "./inrun-continuity.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import {
  continuityWorkspace,
  carryingAttempts,
  finishOrAttemptError,
  resumableOf,
  resumableTerminal,
  type ContinuityTerminalFacts,
} from "./continuity-terminal.js";
import { openContinuity } from "./continue-from.js";
import { accountPoolRows } from "./account-pool.js";
import {
  PoolAttemptEvidence,
  terminalPoolAttempts,
  withPoolAttempts,
} from "./pool-attempt-evidence.js";
import type { PreProgressRefusalMemory } from "./pre-progress-refusal.js";
import {
  pickTelemetry,
  writeRunTelemetryArtifact,
  replacedHarness,
  type TelemetryAttempt,
} from "./runTelemetryWriter.js";
import {
  buildFileBackedSynthesisInput,
  materializeWinnerOutputs,
  stageFileBackedContext,
  writeCandidateAttemptArtifacts,
} from "./candidateOutputs.js";
import { processAttemptUsage } from "./attemptUsage.js";
import {
  captureDirectoryCandidate,
  directoryPreparationNotice,
  directoryHasOutput,
  directoryCandidateStable,
  observeDirectoryPaths,
  publishRunDirectoryCandidate,
  savedDirectoryDelivery,
} from "./directoryCandidate.js";
import {
  appliedAttemptFacts,
  assertDelegatedEvidence,
  isMutatingAccess,
  outerBoundaryNotice,
  scopedHarnessHome,
  selectLaneHome,
  followSpecHome,
  type ScopedHarnessHome,
} from "./delegatedHome.js";
import * as AC from "./attemptUsageCost.js";
import * as custody from "./continuation-custody.js";
import {
  capturedNoGitChangeValue,
  type CandidateRun,
  candidateCaptureRefusals,
  candidateCompletion,
  candidateRoster,
  candidateStatuses,
  convergenceOutcomeFacts,
  declaredFailureSpeaks,
  interruptionOf,
  isWorkingCandidate,
  needsPostTurnFence,
  partitionCandidates,
  toCandidateEvidence,
} from "./candidateEvidence.js";
import { capabilityIntents } from "@claudexor/gateway";
import {
  reviewCandidateRuns,
  unreviewedCandidateEvidence,
  evaluateUnreviewedConvergence,
} from "./candidateReview.js";

import { join } from "node:path";
import type {
  AccessProfile,
  AuthSourceReadiness,
  AuthVerification,
  PaidFallback,
  DeepScanSynthesis,
  RouteRankingRationale,
  RouteDropStage,
  FallbackReason,
  Attachment,
  ControlReviewerPanelEntry,
  EffortHint,
  HarnessCapabilities,
  KnownModelEntry,
  ExternalContextPolicy,
  HarnessEvent,
  Intent,
  InteractionHandlerResult,
  InteractionRequest,
  ModeKind,
  PaidBudget,
  ProcessingPreference,
  ProcessingReceipt,
  PromptCacheTtl,
  WorkspaceKind,
  CredentialUnusableObservation,
  QuotaAbsence,
  QuotaSnapshot,
  RoutingGoal,
  ProtectedPathApproval,
  ProjectConfig,
  RequestRequirementResolution,
  ReviewFinding,
  RunEvent,
  RunLifecycle,
  RunOutcomeFacts,
  ActiveTaskContract,
  TestCommandInvocation,
  ProviderFamily,
  RuntimeConcurrencyCaps,
  AuthPreference,
  CredentialProfile,
  BudgetLease,
  ImplementationTransport,
  WebPolicySupport,
  AccessControlCapabilities,
  WorkspaceEnvelope,
} from "@claudexor/schema";
import {
  type PlanRunDeps,
  finalizePlanRun,
  runCouncilPlan,
  writePlanHarnessFailure,
} from "./planRun.js";
import {
  runPlannerAttempt as executePlannerAttempt,
  plannerAttemptSummary,
  type PlannerAttemptArgs,
  type PlannerAttemptDeps,
  type PlannerAttemptOutcome,
} from "./plannerAttempt.js";
export type { PlannerAttemptArgs, PlannerAttemptOutcome } from "./plannerAttempt.js";
import {
  HarnessRunSpec,
  MAX_COUNCIL_MEMBERS_DEFAULT,
  type ExtraMcpServer,
  FinalVerifyRecord,
  QuotaSnapshot as QuotaSnapshotSchema,
  isBlocking,
  makeOutcomeFacts,
  reviewAllowsApply,
  workStateVetoes,
  strictifyOutputSchema,
  estimateEffectiveAuthRoute,
} from "@claudexor/schema";
import { globalConfigDir } from "@claudexor/config";
import { executionRunConfig } from "./run-defaults.js";
import { preflightOneShot } from "./one-shot-preflight.js";
import type {
  AdapterRegistry,
  CredentialExecutionObserverFactory,
  CredentialEvidenceAuthority,
  HarnessAdapter,
  InteractionChannel,
  PreparedHarnessProcessing,
} from "@claudexor/core";
import {
  assertExplicitFamilyLanesPlaceable,
  prepareRoutedProcessing,
  quotaAdmissionModel,
  processingCostEvidence,
  reviewerSeatAdmission,
  type ReviewerRun,
  type SeatPreparationFailure,
} from "./processing-routing.js";
import {
  acceptedTryOutput,
  AccessProfileIncompatibleError,
  AnswerAssembly,
  appendHarnessEvent,
  AuxiliaryWritableRootsUnsupportedError,
  CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR,
  countsAsAgentProgress,
  HarnessUnavailableError,
  ModelSelectionRequiredError,
  missingRouteModel,
  withInactivityWatchdog,
  withinRunScope,
} from "@claudexor/core";
import {
  assertRouteModelsAllowed,
  isDispatchRefusal,
  runModelGovernedRoute,
  type DispatchRefusal,
} from "./modelGovernance.js";
import * as familyAccount from "./family-account-admission.js";
import {
  authModeForCredentialRoute,
  authModeForPreference,
  authRouteEvidenceFor,
} from "./auth-route-classification.js";
import { admitLaneAccount, type LaneAdmissionContext } from "./lane-admission.js";
import { isFullAccess, RequestRequirementsResolver } from "./requestRequirements.js";
import { DelegationBudgetAuthority } from "./delegationBudgetAuthority.js";
import { activateDelegationParent } from "./delegation-parent-activation.js";
import { writeReviewerPreflightFailure, writeRoutingFailureTerminal } from "./routing-failure.js";
import { familySelectionRefused } from "./routing-failure.js";
export { routingFailureClassification } from "./routing-failure.js";
import { resolveReadOnlyCandidates, runParallelCandidates } from "./strategyConcurrency.js";
import { planPrompt } from "./plan-prompt.js";
import { verifiedPlanBrief, withPlanBrief } from "./planBrief.js";
import { beginAnnouncedRun } from "./runEventLog.js";
import { arbitrationBudgetOptions } from "./decisionBudget.js";
import { buildRevisePrompt } from "./revisePrompt.js";
import {
  type AnnouncedRunContext,
  cancelledResult,
  declaredFailure,
  failTerminally,
  guardAnnouncedRun,
  writeFailure,
  cancelReasonFromSignalToken,
} from "./runTerminals.js";
import { type BudgetDenial, budgetFailureRecord, classifyBudgetFailure } from "./budgetFailure.js";
import { finalizeStructuredOutput } from "./structuredOutput.js";
import { prepareRunAdmission } from "./runAdmission.js";
import {
  dropDeltaPastBudget,
  emitPlanProgress,
  emitTransientExhausted,
  observeUsageSpend,
  recordAdapterThrow,
} from "./laneStreamEvents.js";
import {
  promptWithEngineConstraints,
  sleep,
  harnessEventPayload,
  safeErrorMessage,
  renderSummary,
  observeBudgetSignals,
  rotateOnStall,
  recordCleanAttemptMetrics,
  envInheritance,
  transientRetryPolicy,
  reviewerTimeoutMs,
  harnessInactivityTimeoutMs,
  laneSuspension,
  observeAuthSwitch,
  emitPoolDegraded,
  deliveryRefusalFailure,
  winnerNeedsHuman,
  writeRaceDeliveryDecision,
} from "./runSupport.js";
import {
  candidateStatusInRouteContext,
  resolveReadOnlyRouteContext,
  type ResolvedRouteContext,
} from "./routeContext.js";
import { resolveAutoReviewerPanel, resolveExplicitReviewerPanel } from "./reviewerPanel.js";
import { ensureWriteModeGitBoundary, preTurnSnapshot } from "./git-precondition.js";
import { buildContinuation, type ContinuityDisclosureResult } from "./continuity.js";
import { resolveContinuitySummary, threadContinuityRequest } from "./continuity-facts.js";
import { continuitySummaryModel, summaryRouteFacts } from "./continuity-facts.js";
import { runDiffReview, type DiffReviewInput, type DiffReviewResult } from "./diffReview.js";
import {
  type DeepScanReducerDeps,
  rawScoutBundle,
  resolveDeepScanSynthesis,
} from "./deepScanReducer.js";
import type { ThreadContinuityContext } from "./thread-continuity-context.js";
import {
  createAttemptTelemetry,
  observeAttemptTelemetry,
  setAttemptOutcome,
  telemetrySummary,
  toolWarnings,
  unrecoveredToolErrors,
  webUnsatisfied,
} from "./attemptTelemetry.js";
import { beginNativeRetry } from "./native-retry-telemetry.js";
import * as delegateFailure from "./delegationFailure.js";
import * as secretDiff from "./secretDiff.js";
import {
  attemptInterruption,
  finalizeAttempt,
  markCandidateFinalizationFailure,
  interruptionDetail,
  unrecoveredToolErrorFailure,
  webEvidenceFailure,
} from "./attemptFinalize.js";
import {
  resolveWorkReportEnvelope,
  unwrapAttemptAnswer,
  type ResolvedWorkReportEnvelope,
  type WorkReportEnvelopeMode,
} from "./workReportEnvelope.js";
import {
  buildContinuationPacket,
  decideContinuation,
  synthesizeContinuationRequest,
} from "./continuation.js";
import { interactionChannelFor } from "./interaction.js";
import { liveAttempt, type LiveAttemptContext, type LiveAttemptHook } from "./live-input.js";
import { finalVerifyRun, gateSpecsFromContract, renderTestsEvidence } from "./contract-gates.js";
import { buildTaskContract } from "./task-contract-builder.js";
import { recordProcessingIntent } from "./retry-processing-intent.js";
import { prepareReviewEvidenceDir, recordReviewEvidenceCleanup } from "./reviewEvidence.js";
import { savedForSynthesis } from "./savedCandidate.js";
import { ArtifactStore, type RunPaths } from "@claudexor/artifact-store";
import type { EventLog, TerminalPersistenceHook, TerminalStagingHook } from "@claudexor/event-log";
import { buildContextPack, writeEvidencePacket } from "@claudexor/context";
import { RawAdoption, RawPatchLane, correctableRefusal, endsConvergence } from "./rawPatchLane.js";
import { runRuntimeRoot } from "./run-runtime-root.js";
import {
  WorkspaceManager,
  rawAwareSnapshot,
  throwIfCancelled,
  type EnsureGitRepositoryResult,
} from "@claudexor/workspace";
import { deliveryEffectsStatement } from "@claudexor/schema";
import {
  blockedDecisionOverride,
  finalVerifyBlocks,
  verifyAndDeliverFiles,
  verifyAndDeliver,
} from "@claudexor/delivery";
import { HarnessGateway } from "@claudexor/gateway";
import {
  ReadinessLedger,
  type ReviewerSpec,
  evaluateConvergence,
  failureSignature,
  gatesPassed,
  requireReadingReviewers,
  reviewCandidate,
  runGates,
} from "@claudexor/review";
import { type CandidateEvidence, arbitrate } from "@claudexor/arbitration";
import { type SynthesisMode, buildSynthesisPlan, decideSynthesis } from "@claudexor/synthesis";
import {
  billingKnowledgeForAuthRoute,
  attemptUsageCostSettlement,
  BudgetLedger,
  isBudgetTerminal,
  type RouterCandidate,
  explainRanking,
  loadHarnessMetrics,
  promptFingerprint,
  rankHarnesses,
} from "@claudexor/budget";
import {
  hashJson,
  measureSync,
  newId,
  noProjectRepoRoot,
  pacedByAppends,
  redactSecrets,
  safeInvoke,
  userConfigDir,
} from "@claudexor/util";

export interface OrchestratorDeps {
  executionDefaults?: import("@claudexor/schema").RunDefaultsSnapshot;
  registry: AdapterRegistry;
  /** Daemon-lifetime Delegate family budget authority. */
  delegationBudgetAuthority?: DelegationBudgetAuthority;
  /** Reviewers an embedder constructs itself. They skip panel selection (readiness,
   * accounts, models) but not file reading: one that does not declare it refuses the
   * whole list before a candidate spends. No shipped entry point passes them. */
  reviewers?: ReviewerSpec[];
  paidBudget?: PaidBudget;
  routingGoal?: RoutingGoal;
  /** Durable global quota projection, injected by the daemon boundary. */
  quotaSnapshots?: () => readonly QuotaSnapshot[];
  /** The same projection's typed ABSENCES — the half that carries
   * `auth_revoked`, i.e. the vendor's own rejection of a profile's credential.
   * Without it, admission can only read the local login store. */
  quotaAbsences?: () => readonly QuotaAbsence[];
  /** Persist typed live quota/cooldown events into that same projection. */
  quotaEventSink?: (harnessId: string, event: HarnessEvent) => void;
  /** Live typed `credential_unusable` observations (A7): dead-credential
   * evidence rotation must not rediscover by spending attempts. */
  credentialUnusable?: () => readonly CredentialUnusableObservation[];
  /** Evidence sink for a fresh differential-probe verdict (A7). */
  recordCredentialUnusable?: (obs: CredentialUnusableObservation) => void;
  credentialObserverFactory?: CredentialExecutionObserverFactory;
  credentialEvidence?: CredentialEvidenceAuthority;
  /** #363 cross-run pre-progress refusal memory; it only orders the pool. */
  preProgressRefusals?: PreProgressRefusalMemory;
  /** Run-start login probes through the dated positive owner (INV-135); absent: physical. */
  runStartProbe?: (adapter: HarnessAdapter) => HarnessAdapter["probeCredentialProfile"];
  /** Typed per-harness run refusal while that harness's unified-accounts
   * migration is incomplete (crash between phases; INV-137). Null = not blocked. */
  accountsMigrationGate?: (harnessId: string) => { reason: string } | null;
  /** Ordered explicit reviewer panel. Unlike legacy per-family overrides this
   * preserves duplicate harness entries, so one provider can review through
   * multiple requested models in a single panel pass. */
  reviewerPanel?: ControlReviewerPanelEntry[];
  /**
   * Optional per-provider-family reviewer model override. No hardcoded versions: the caller supplies the
   * model id, default keeps each harness's own default reviewer model.
   */
  reviewerModels?: Partial<Record<ProviderFamily, string>>;
  /** Optional per-provider-family reviewer effort override where the harness supports it. */
  reviewerEfforts?: Partial<Record<ProviderFamily, EffortHint>>;
  /** Startup-frozen regular/strategy concurrency caps from the daemon owner. */
  runtimeConcurrencyCaps?: RuntimeConcurrencyCaps;
  /**
   * Durable per-run process custody (the daemon's scope index). Absent: in-process
   * custody only — minted, carried and reaped at the barrier, nothing survives a
   * daemon crash (`runScope.ts`).
   */
  runScopes?: RunScopeCustodian;
}

export type { ThreadContinuityContext } from "./thread-continuity-context.js";

export interface RunInput extends Pick<AnnouncedRunContext, "stopSender">, RunScopeOpenedHook {
  /** Frozen model-review intent from the accepting surface; optional for embedders. */
  review?: boolean;
  repoRoot: string;
  /**
   * Tree the harness actually executes in, when different from `repoRoot`.
   * `repoRoot` always anchors config/artifacts/contract (the project); for an
   * ISOLATED thread the turn runs in the thread's persistent worktree, so
   * `executionRoot` points there while artifacts still land under the project.
   * Defaults to `repoRoot` (in-place threads and ordinary runs).
   */
  executionRoot?: string;
  /** `scope.ephemeral`: state lives in the one-shot namespace, not a per-root one (#503). */
  ephemeral?: boolean;
  /** Frozen retry provenance: historical replay may omit workspaceRoot; fresh writes may not. */
  retryOf?: string | null;
  /** Project Git initialization that had to happen before an isolated thread
   * worktree could be materialized. Announced immediately after run.created. */
  projectGitInitialization?: EnsureGitRepositoryResult | null;
  prompt: string;
  /** Caller-supplied system-level instructions layered onto every task-producing
   *  lane (primary, candidate, planner, explorer, orchestrate-planner) — never
   *  reviewers, synthesis, or the auth smoke. */
  instructions?: string;
  /** Files/images attached to this turn, resolved to scoped on-disk paths. */
  attachments?: Attachment[];
  /**
   * Request the agent-driven browser. Preflight resolves it per selected lane;
   * a zero-effective pool refuses and a mixed pool carries explicit receipts.
   */
  browser?: boolean;
  mode?: ModeKind;
  contextMode?: "off" | "auto";
  harnesses?: string[];
  primaryHarness?: string;
  /** Internal provenance: only an explicit primary blocks Delegate's Any-capable
   * single-lane preference. */
  primaryHarnessExplicit?: boolean;
  routingGoal?: RoutingGoal;
  n?: number;
  baseRef?: string;
  attempts?: number | null;
  /** agent flag: iterate until the convergence predicate is clean (no fixed cap). */
  untilClean?: boolean;
  /** ask flag: bounded multi-scout research sweep with synthesis. */
  deepScan?: boolean;
  /** Server-owned frozen-plan reference (implement-plan turns): the engine
   * verifies the hash and materializes the plan as a file in the run context —
   * plan text NEVER rides the prompt (D17/D27). */
  planRef?: { runId: string; sha256: string; path: string };
  /** agent flag: create-from-scratch intent (the old `create` mode). */
  create?: boolean;
  /** plan strategy (INV-031): N harnesses draft plans in parallel, the primary
   * merges them into one unified plan + one question set. Plan mode only;
   * `n` sets the member count (at least two, up to the startup cap). */
  council?: boolean;
  /** agent flag (D32): the harness may spawn bounded isolated sub-runs through
   * the injected delegation belt. Requires a lane with
   * `capability_profile.mcp_injection`; known pre-start unavailability degrades
   * to an ordinary Agent run with a durable warning. */
  delegate?: boolean;
  /** Ordinary run lineage; not proof of belt delegation by itself. */
  parentRunId?: string | null;
  /** Belt-only provenance minted by the scoped belt runner. */
  delegatedFromRunId?: string | null;
  /** Daemon job id whose atomic admission authorized this child. */
  delegationAdmissionId?: string | null;
  /** @internal Marks that this invocation, rather than merely this caller-
   * supplied run id, acquired a delegated child ledger. */
  onDelegatedLedgerAttached?: () => void;
  /** Current top-level Delegate run id, bound after strategy allocation. */
  delegationParentRunId?: string | null;
  /** The daemon-built delegation belt MCP server descriptor (carries the
   * delegation env: parent run id, depth, sub-run cap, budget snapshot). Injected
   * into agent lanes when `delegate` is on and the lane supports mcp_injection.
   * Null when the embedder knows it cannot build one; the run then continues as
   * ordinary Agent with a durable typed degradation receipt. */
  delegationBelt?: ExtraMcpServer | null;
  synthesis?: SynthesisMode;
  /** Explicit typed-argv deterministic gates from caller-provided run configuration. */
  tests?: TestCommandInvocation[];
  /** Typed per-run approval for changing auto-protected gate/test paths. */
  protectedPathApprovals?: ProtectedPathApproval[];
  paidBudget?: PaidBudget;
  /** Access profile; e.g. `full` for autonomous terminal tasks (agent and in-place convergence). */
  access?: AccessProfile;
  /** External/web context policy. Separate from shell/network sandboxing. */
  web?: ExternalContextPolicy;
  externalContextPolicy?: ExternalContextPolicy;
  /**
   * Scalar model convenience: expands to the RESOLVED PRIMARY harness only
   * (never the pool). Rejected when no primary is resolvable (INV-103).
   * Cleared during input resolution — routing reads `models`.
   */
  model?: string;
  /** Harness-scoped model map (harness id → model id). Specific beats general:
   * an entry wins over the scalar `model` and the per-harness settings default. */
  models?: Record<string, string>;
  /** Optional reasoning-effort hint forwarded to harnesses that support it. */
  effort?: EffortHint;
  /** The scalar `effort` as given, kept after resolution clears it: a family
   * reviewer outside the pool inherits the run's level from it (never a lane). */
  reviewerEffort?: EffortHint;
  processingPreference?: ProcessingPreference;
  /** Native prompt-cache lifetime for routes that declare it; omitted = Default. */
  promptCacheTtl?: PromptCacheTtl;
  strictModel?: boolean;
  /** Exact Retry only: the source run's frozen routing-time intent per harness
   * (no preference). Routing keeps it instead of adopting a changed or different
   * account's native setting; a preference still wins. */
  processingIntent?: Readonly<Record<string, ProcessingReceipt>>;
  /** Harness-scoped effort map (harness id → effort). Specific beats general: an
   * entry wins over the scalar `effort` and the per-harness settings default,
   * analogous to `models`. Exact Retry replays the frozen per-lane efforts here
   * so a non-primary lane keeps its own effort (QA-035 completeness). */
  efforts?: Record<string, EffortHint>;
  /** Pre-assigned ids so a caller (daemon/control-api) knows them before the run starts. */
  runId?: string;
  taskId?: string;
  /** Thread this run is a turn of (chat/session-first); recorded in events. */
  threadId?: string;
  /** Continuation facts from the daemon: keep stopped work; adopt a predecessor's envelope. */
  continuation?: custody.RunContinuation;
  /** Preferred auth route for harness attempts (subscription/api_key/auto). */
  authPreference?: "subscription" | "api_key" | "auto";
  /** Explicit credential profile for this turn (INV-135): resolved once per
   * routed harness; unknown/disabled/mismatched ids refuse, never default. */
  credentialProfileId?: string | null;
  /** The thread's durable per-harness account bindings (D-U1 order 2),
   * daemon-derived from the thread's own lane evidence; supplied only for
   * unpinned thread turns — an explicit pin always wins. */
  threadAccountBindings?: Record<string, string>;
  /**
   * Native CLI session ids to resume, keyed by harness id (the thread's vendor
   * session cache). A routed harness with an entry continues its own native
   * conversation (`codex exec resume` / `claude --resume`) instead of starting fresh.
   */
  resumeSessions?: Record<string, { sessionId: string; profileId: string | null }>;
  /** Called when a harness emits its native session id (recorded for future resume). */
  /** profileId = the EFFECTIVE profile the session was created under
   * (adapter-stamped; rotation makes it differ from the requested id). */
  onSessionObserved?: (
    harnessId: string,
    nativeSessionId: string,
    observedModel?: string | null,
    profileId?: string | null,
  ) => void;
  /**
   * Continuity facts for this thread turn (INV-137), supplied by the daemon
   * which owns the thread store. The engine computes the per-lane continuation
   * packet at spec-build (checkpoint math + delta/budget), materializes it as a
   * file, and points the prompt at it. Absent for non-thread one-shots.
   */
  threadContinuity?: ThreadContinuityContext;
  /** Records the resolved continuity disclosure onto the current turn (the
   * daemon writes it to the thread store). Called once per resolved lane. */
  onContinuityResolved?: (turnId: string, disclosure: ContinuityDisclosureResult) => void;
  /** Best-effort live sink for every RunEvent, called after durable persistence. */
  onEvent?: (event: RunEvent) => void;
  onEventPersist?: (event: RunEvent) => void;
  onTerminalPersist?: TerminalPersistenceHook;
  /** Writes the terminal's durable bytes off the request thread before its commit. */
  onTerminalStage?: TerminalStagingHook;
  /** In-process sink for the full per-harness event stream (richer than RunEvent). */
  onHarnessEvent?: (event: HarnessEvent) => void;
  /** Called once when the run id/dir are known, before any harness work begins. */
  onRunStart?: (info: { runId: string; taskId: string; runDir: string }) => void;
  /**
   * Interactive answer surface (waiting_on_user). When a harness raises a
   * question, the orchestrator emits `interaction.requested`, calls this
   * handler, and blocks ONLY that attempt's tool until answers arrive, a finite
   * configured timeout elapses (then a benign decline), or run termination.
   * A disabled timeout waits until answer/cancel/terminal/restart. When the
   * handler is absent, runs are non-interactive end to end.
   */
  onInteraction?: (ctx: PendingInteractionContext) => Promise<InteractionHandlerResult>;
  /** Answer timeout: finite milliseconds, or null to wait until external release. */
  interactionTimeoutMs?: number | null;
  onLiveAttempt?: LiveAttemptHook;
  /** Cancellation: aborts the run and cancels in-flight harness work. */
  signal?: AbortSignal;
  /**
   * Run the convergence loop against the live `repoRoot` directly (no git worktree).
   * For external stateful harness environments where runtime state, not a patch,
   * is the deliverable. Only honored by convergence modes.
   */
  inPlace?: boolean;
  workspaceKind?: WorkspaceKind;
  scopePaths?: string[];
  /** Caller-created service directories writable Agent lanes may also write;
   * canonicalized by admission before routing (see `admitRun`). */
  auxiliaryWritableRoots?: string[];
  /** External-orchestrator run: every attempt uses a scoped harness HOME even
   * in-place, keeping profile and writable vendor state explicit. This is not
   * an OS boundary. */
  delegated?: boolean;
  /**
   * Per-run globs no candidate may touch (create/modify/delete/rename). Unlike
   * project protected paths, these produce a deny-path violation; both require
   * a human decision before delivery. The engine's post-diff policy gate is the
   * authoritative enforcement (violation → blocking finding → blocked,
   * patch undelivered). An in-place run with denyPaths is refused at preflight:
   * a live tree offers no pre-delivery containment, and silent non-enforcement
   * is never acceptable. accept_risk MAY still deliver (INV-111).
   */
  denyPaths?: string[];
  /**
   * JSON Schema the run's final ANSWER must conform to (normalized at the
   * engine boundary). MANDATORY when present: every answer-producing lane is
   * constrained natively, an incapable lane is a typed preflight refusal, and
   * ONE engine validator writes final/output.json + a conformance receipt. A
   * non-conformant answer ends success-with-warnings, never a hard fail.
   * Applies to agent race/ask answers; other strategies refuse loudly.
   */
  outputSchema?: Record<string, unknown> | null;
  /**
   * Per-run turn cap. Run-level beats per-harness settings (specific beats
   * general); a lane whose manifest lacks max_turns support discloses the
   * ignored knob instead of silently dropping it.
   */
  maxTurns?: number | null;
  /** Internal provenance: the run's process-scope marker, minted by `run()` before the
   * first launch and carried in every harness `spec.env`. Never set by a caller. */
  runScopeMarker?: string;
  preparationSignal?: AbortSignal; // internal: the run's preparation carrier (prepSignal)
}

/** Context handed to RunInput.onInteraction for one pending question. */
export interface PendingInteractionContext {
  runId: string;
  taskId: string;
  attemptId: string;
  harnessId: string;
  request: InteractionRequest;
  requestedAt: string;
  timeoutAt: string | null;
  /** Runtime-only cancellation of this request; never persisted in interaction state. */
  signal?: AbortSignal;
}

export interface OrchestratorResult {
  runId: string;
  taskId: string;
  mode: ModeKind;
  /** Terminal run LIFECYCLE (D8) — how far the process got. */
  lifecycle: RunLifecycle;
  /** The terminal outcome AXES (checks/review/reason/noChanges). */
  facts: RunOutcomeFacts;
  winner: string | null;
  runDir: string;
  summary: string;
  candidates: { attemptId: string; harnessId: string; status: string }[];
  decisionPath?: string;
  reviewVerified?: boolean;
  /** Settled ledger spend for this run (USD); null when no ledger tracked it.
   * Consumer: the orchestrate executor's aggregate budget across sub-runs. */
  spendUsd?: number | null;
  /** Why a `cancelled` run was cancelled, when it was NOT a plain user cancel:
   * an engine clock (`wall_clock_exceeded` for maxSeconds, `run_deadline_expired`
   * for run-deadline/1). Absent for a user-initiated cancel. */
  cancelReason?: string;
}

/** User-level per-harness defaults (from the global config) applied at route time. */
interface HarnessRouteSettings {
  defaultModel: string | null;
  effort: EffortHint | null;
  web: ExternalContextPolicy | null;
  maxTurns: number | null;
  maxRounds: number | null;
  toolsAllow: string[];
  toolsDeny: string[];
  fallbackModel: string | null;
}

/** A routed candidate adapter plus its manifest capabilities and user settings. */
export interface RoutedAdapter {
  processing?: PreparedHarnessProcessing;
  /** Speed this lane chose without a preference; every spawn, rotation and
   * Exact Retry keeps it (frozen in context/processing_intent.yaml). */
  processingIntent?: ProcessingReceipt;
  processingAllowPaid?: boolean;
  /** The probe mode this lane was admitted under (see ModelGovernedRoute). */
  diagnosticGeneration?: "allowed" | "forbidden";
  adapter: HarnessAdapter;
  adapterAccess: AccessProfile;
  /** Canonical auxiliary writable roots THIS lane applies; [] on read-only lanes. */
  auxiliaryWritableRoots: string[];
  webSupport: WebPolicySupport;
  accessControl: AccessControlCapabilities;
  providerFamily: ProviderFamily;
  supportsMaxTurns: boolean;
  supportsToolLists: boolean;
  browserRequirement: RequestRequirementResolution;
  /** Per-lane deny-path enforcement disclosure (postdiff_only until an adapter
   * supports native pre-write deny). */
  denyRequirement: RequestRequirementResolution;
  /** Per-lane Delegate requested/effective truth. */
  delegationRequirement: RequestRequirementResolution;
  /** Manifest model truth source (used when the adapter has no live models()). */
  knownModels: readonly KnownModelEntry[];
  modelInventory?: Pick<HarnessCapabilities, "model_inventory_routes" | "model_inventory_absence">;
  /** Pre-spawn credential-route estimate (INV-061 projection of preference x
   * doctor source readiness); null = undecidable, model gates stay fail-closed. */
  authRouteEstimate: "local_session" | "api_key" | null;
  authModes?: familyAccount.DeclaredAuthModes;
  /** Quota identity resolved before pool ranking. The model is frozen for the
   * initial route; a fallback/downgrade model forces a fresh profile preflight
   * before spawn instead of reusing this admission. */
  quotaAdmission: {
    model: string | null;
    profile: CredentialProfile | null;
    route: "vendor_native" | "managed_api_key" | null;
    /** Billing verification of THAT profile (#260); null = no profile, so the
     * default doctor's sources classify the route. */
    profileVerification: AuthVerification | null;
    /** Set when a withheld $0 mode admitted this profileless read-only lane on its
     * vendor-verified native session: its spawn is pinned to that same route. */
    pinnedNative?: true;
    /** The first native attempt was chosen on a dated login after a local timeout. */
    recentTimeout?: true;
  };
  /** Exact-account verification for each physical dispatch, including rotation. */
  billingVerificationForProfile?: (profile: CredentialProfile) => Promise<AuthVerification>;
  assertCurrentAskReadiness?: (spec: HarnessRunSpec) => Promise<void>;
  familyMemberBlock?: familyAccount.FamilyMemberBlock; // see ModelGovernedRoute
  paidFallback?: PaidFallback;
  /** Manifest `synthesize` capability (#27 / D-6): only such routes are eligible
   * to run the deep-scan bounded synthesis reducer over the scout reports. */
  supportsSynthesize: boolean;
  /** Manifest `interactive` capability: only such routes are OFFERED an
   * InteractionChannel (gate). */
  supportsInteractive: boolean;
  liveInput: LiveAttemptContext["liveInput"]; // manifest capability_profile.live_input
  /** Manifest `json_schema_output`: only such routes receive
   * HarnessRunSpec.output_schema (gate); others keep fenced-JSON parsing. */
  supportsJsonSchemaOutput: boolean;
  /** Manifest `work_report_transport` (D-16): whether/how this route carries a
   * WorkReport envelope. `unsupported` leaves the attempt's work_state
   * `unverified` (a disclosed absence). */
  workReportTransport: HarnessCapabilities["work_report_transport"];
  /** Manifest `structured_output_channel` (D-16): decides the no-caller-schema
   * envelope shape (side_tool = `{work_report}`; final_message = `{work_report,
   * output:string}`). */
  structuredOutputChannel: HarnessCapabilities["structured_output_channel"];
  /** Manifest `capability_profile.mcp_injection`: only such routes can receive
   * engine-injected MCP servers (browser, delegation belt). Delegate on a lane
   * without it degrades to ordinary Agent with a typed receipt. */
  supportsMcpInjection: boolean;
  /** Manifest `capability_profile.mcp_injection_requires_full_access`: the
   * injected belt can only reach the daemon at full access (codex's sandbox
   * cancels it below full). A delegate lane below full access on such a harness
   * degrades to ordinary Agent with a typed receipt. */
  mcpInjectionRequiresFullAccess: boolean;
  implementationTransport: ImplementationTransport;
  settings: HarnessRouteSettings | null;
}
const LABELS = "ABCDEFGHIJ".split("");
const NO_PROJECT_ROOT = noProjectRepoRoot();

export class Orchestrator {
  private readonly gateway: HarnessGateway;
  private readonly requestRequirements = new RequestRequirementsResolver();
  /** QA-034: the typed routing rationale computed ONCE at pool ordering, keyed
   * by run id so the terminal telemetry writer can record it as run evidence
   * (RunTelemetry.routing_rationale). Cleared when the run's telemetry is
   * written. Absent for runs with an explicit single-harness pool (no ranking). */
  private readonly routingRationaleByRun = new Map<string, RouteRankingRationale>();
  /** Per-attempt cap on forwarded live delta chunks (W-C4 flood guard, sol
   * #10): past this the deltas are dropped and the cutoff is disclosed once;
   * the complete message still lands for every completed block. */
  static readonly MAX_DELTAS_PER_ATTEMPT = 4000;

  constructor(private readonly deps: OrchestratorDeps) {
    this.gateway = new HarnessGateway(deps.registry);
  }

  /** Scoped DIFF review — thin delegate; mechanics live in diffReview.ts. */
  async reviewDiff(input: DiffReviewInput): Promise<DiffReviewResult> {
    return runDiffReview(input, {
      resolveReviewers: (run, warn) => this.resolveReviewers(run, warn, "per_seat"),
      reviewScoped: (i) => this.reviewScoped(i),
      execRootOf: (root) => this.execRootOf({ repoRoot: root } as RunInput),
      envInheritance: (root) => envInheritance(this.config(root)),
    });
  }

  async run(input: RunInput): Promise<OrchestratorResult> {
    let delegatedLedgerAttached = false;
    let { resolved, mode, runId } = prepareRunAdmission(input, this.deps, () => {
      delegatedLedgerAttached = true;
    });
    // Reviewer panels are validated only inside Agent strategies that actually
    // review (race/convergence; Plan Council is the plan critique path) — AFTER run-dir
    // creation, so a doomed explicit panel yields typed failure ARTIFACTS
    // (failure.yaml naming the refusal) instead of a bare pre-run throw.
    // Ask and Plan never spawn code reviewers, so a panel there never spends doctor/
    // model probes and never fails a run that would not use it.
    // Whole-strategy terminal net: once a strategy ANNOUNCES its
    // run, any escaped throw still stamps failure.yaml + summary + run.failed
    // instead of orphaning events.jsonl.
    // Process custody (owner 1A, #449; `runScope.ts`): the marker is minted and
    // recorded BEFORE the first launch, rides every spec env (`scopedSpecEnv`),
    // and every announced run HOLDS its terminal until the barrier has ended
    // what still carries it. The reap never changes the verdict.
    const custody = await openRunScopeCustody(this.deps.runScopes, runId, input.onRunScopeOpened);
    resolved = custody.scope(resolved);
    try {
      // The whole run is inside its launch scope (shared probes: `sharedLaunch`).
      return await withinRunScope(
        custody.marker,
        guardAnnouncedRun,
        resolved.signal,
        (announce) => {
          const announced = custody.announced(announce);
          switch (mode) {
            case "ask":
              // `--deep-scan` widens the answer into the bounded multi-scout
              // research sweep with synthesis (the old `audit --swarm`/`explore`).
              return resolved.deepScan
                ? this.runDeepScan(resolved, announced)
                : this.runAsk(resolved, announced);
            case "agent":
              // Engine strategies are FLAGS on agent (v0.9 collapse): `--until-clean`
              // and `--attempts` select the convergence loop; `--n` selects the race
              // width; `--create` switches the candidate intent to create_from_scratch.
              if (resolved.untilClean) return this.runConvergence(resolved, mode, null, announced);
              if (resolved.attempts !== undefined && resolved.attempts !== null) {
                return this.runConvergence(resolved, mode, resolved.attempts, announced);
              }
              return this.runRace({ ...resolved, n: resolved.n ?? 1 }, mode, announced);
            case "plan":
              return this.runPlan(resolved, announced);
          }
        },
        // The whole-run barrier: drain delegated children, then end the run's
        // process scope and record its outcome before ANY terminal is flushed
        // (a child-drain rejection keeps its error). Bounded by the reap deadline.
        ({ runId }) =>
          custody.barrier(async () => {
            const authority = this.deps.delegationBudgetAuthority;
            if (!authority?.hasParent(runId)) return;
            authority.beginParentClose(runId);
            await authority.waitForChildren(runId);
          }),
        // Single per-run terminalization hook: the custody fallback for a path
        // that never reached the barrier, then release per-run engine state
        // (the delegated-child drain authority is released only AFTER
        // settlement) on EVERY terminal.
        async (settledRunId) => {
          await custody.record();
          this.routingRationaleByRun.delete(settledRunId);
          this.deps.delegationBudgetAuthority?.releaseRun(settledRunId);
        },
        resolved.preparationSignal,
      );
    } catch (error) {
      // A durable startup sink may refuse `run.created` before the strategy can
      // announce its context. Release only a delegated child ledger acquired by
      // THIS invocation; a caller-supplied run-id collision must never release
      // another live parent/child authority or its routing state.
      if (delegatedLedgerAttached) {
        this.deps.delegationBudgetAuthority?.releaseRun(runId);
      }
      throw error;
    } finally {
      await custody.settleUnannounced();
    }
  }

  /** Resolve AND admit a panel: every seat (explicit, automatic or injected)
   * passes the same preparation and family-account admission before any
   * candidate spends; Agent review, standalone and sealed diff review alike. */
  private async resolveReviewers(
    run: ReviewerRun,
    onIgnoredSetting?: (detail: string) => void,
    ordinaryFailure?: SeatPreparationFailure,
  ): Promise<ReviewerSpec[]> {
    const { repoRoot: cwd, authPreference, signal } = run;
    const config = this.config(cwd).global;
    const admitSeat = reviewerSeatAdmission(
      run,
      config,
      effectivePaidBudget(run, this.deps, config),
      familyAccount.reviewerFamilies(this.credentials, this.deps.quotaSnapshots, run),
      ordinaryFailure,
    );
    if (this.deps.reviewers)
      return Promise.all((await requireReadingReviewers(this.deps.reviewers)).map(admitSeat));
    const panelDeps = {
      runEffortFor: (id: string) => run.efforts?.[id] ?? run.reviewerEffort ?? run.effort ?? null,
      admitSeat,
      cwd,
      registry: this.deps.registry,
      harnessSettings: this.config(cwd)?.global.harnesses ?? {},
      authPreferenceFor: (id: string) => this.authPreferenceForHarness(cwd, id, authPreference),
      resolveReviewerProfile: reviewerProfileResolver(this.credentials, cwd, signal),
      onIgnoredSetting,
    };
    if (this.deps.reviewerPanel && this.deps.reviewerPanel.length > 0)
      return resolveExplicitReviewerPanel(panelDeps, this.deps.reviewerPanel);
    return resolveAutoReviewerPanel(panelDeps, {
      reviewerModels: this.deps.reviewerModels,
      reviewerEfforts: this.deps.reviewerEfforts,
    });
  }
  /**
   * Resolve reviewers INSIDE a strategy, after run-dir creation: an explicit
   * panel whose harness/model/effort fails validation ends the run through
   * the routing-failure artifact path (failure.yaml + summary + run.failed
   * naming the refusal) BEFORE any candidate spends money — never a bare
   * pre-announce throw with no artifacts (artifact clause).
   */
  private async resolveReviewersWithArtifacts(
    input: RunInput,
    log: EventLog,
    store: ArtifactStore,
    paths: ReturnType<ArtifactStore["runPaths"]>,
    runId: string,
    taskId: string,
    mode: ModeKind,
  ): Promise<{ reviewers: ReviewerSpec[] } | { failed: OrchestratorResult }> {
    if (input.review === false) return { reviewers: [] };
    try {
      // Reviewer knobs a panel omitted or dropped → ignored-settings channel (QA-070):
      const warn = (d: string) => void log.emit("review.preflight", { ignored_settings: [d] });
      const reviewers = await this.resolveReviewers(input, warn);
      return { reviewers: withReviewerPromptCacheTtl(reviewers, input.promptCacheTtl, warn) };
    } catch (err) {
      const message = safeErrorMessage(err);
      await writeReviewerPreflightFailure(store, paths, log, { runId, mode, message, err });
      return {
        failed: {
          runId,
          taskId,
          mode,
          lifecycle: "failed",
          facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
          winner: null,
          runDir: paths.root,
          summary: message,
          candidates: [],
        },
      };
    }
  }

  private authPreferenceForHarness(
    repoRoot: string,
    harnessId: string,
    runAuthPreference?: AuthPreference,
  ): AuthPreference {
    const cfg = this.config(repoRoot)?.global;
    return effectiveAuthPreference(
      runAuthPreference,
      cfg?.harnesses?.[harnessId]?.auth_preference,
      cfg?.routing?.auth_preference,
    );
  }

  private artifactStore(input: RunInput): ArtifactStore {
    if (input.mode === "ask" && input.contextMode === "off" && input.repoRoot === NO_PROJECT_ROOT) {
      return new ArtifactStore(input.repoRoot, { claudexorDir: userConfigDir() });
    }
    return new ArtifactStore(input.repoRoot, { claudexorDir: runRuntimeRoot(input) });
  }

  /** The producing intent a candidate plays (create flag switches it; not hardcoded to implement). */
  private candidateIntent(input: RunInput): Intent {
    return input.create === true ? "create_from_scratch" : "implement";
  }

  /**
   * Session fields for a route's run spec: auth route preference + native
   * resume id. Preference precedence: explicit per-run > per-harness
   * config > global routing config > auto.
   */
  /** The tree the harness reads/operates in: the thread worktree for an isolated
   * thread, else the project. Config/artifacts/contract stay anchored to repoRoot. */
  /** Per-candidate reservation floor from user config. */
  private estimateUsdFloor(repoRoot: string): number {
    return this.config(repoRoot)?.global.budget.estimate_usd_floor ?? 0.05;
  }

  /** Delegate children overlap their still-running parent, so child-side paid
   * units use the same bounded floor as later slots in a parallel wave. */
  private reservationEstimateUsd(input: RunInput, parallel = false): number | undefined {
    return parallel || Boolean(input.delegatedFromRunId)
      ? this.estimateUsdFloor(input.repoRoot)
      : undefined;
  }

  private execRootOf(input: RunInput): string {
    return input.executionRoot ?? input.repoRoot;
  }

  private async sessionSpecFields(
    input: RunInput,
    harnessId: string,
    model: string | null,
    log?: EventLog,
    defaultRoute: "local_session" | "api_key" | null = null,
    quotaAdmission?: RoutedAdapter["quotaAdmission"] & Pick<RoutedAdapter, "diagnosticGeneration">,
  ): Promise<Pick<HarnessRunSpec, "auth_preference" | "resume_session_id" | "credential_profile">> {
    const cfg = this.config(input.repoRoot)?.global;
    const mode = quotaAdmission?.diagnosticGeneration;
    const profile =
      quotaAdmission?.model === model
        ? quotaAdmission.profile
        : await this.credentials.preflightProfile(input, harnessId, model, log, defaultRoute, mode);
    // Q3=A: the PAID api_key route serves ONLY the EXPLICIT api_key
    // preference (the user's paid election, or the sole permitted service of
    // an empty/exhausted pool) — never silently under auto, which terminalizes
    // typed instead; quotaAdmission.route carries the admission verdict.
    const forcedApiKeyRoute =
      profile === null &&
      (quotaAdmission?.model === model
        ? quotaAdmission.route === "managed_api_key"
        : this.credentials.poolApiKeyRoute(input, harnessId));
    const pinned = profile === null && quotaAdmission?.pinnedNative === true;
    return {
      auth_preference: laneSendAuthPreference(
        { forcedApiKeyRoute, pinnedNative: pinned },
        input.authPreference,
        cfg,
        harnessId,
      ),
      resume_session_id: resumeSessionForProfile(input.resumeSessions?.[harnessId], profile),
      credential_profile: profile,
    };
  }

  /**
   * The DURABLE per-lane read-only HOME env for a THREAD turn (INV-034), or
   * null for a non-thread one-shot (which keeps the disposable route-context
   * home). Anchored to the PROJECT partition (`input.repoRoot`), not the
   * per-turn execution root, so the home is the SAME across turns of the same
   * lane and the lifecycle owners (which key off `thread.repo.root`) reach it.
   * Keyed by the run's REQUESTED credential profile — the same key the daemon's
   * `resumeMap` lookup uses (INV-135), so record and resume land in one home.
   */
  private laneHomeEnvFor(
    input: RunInput,
    harnessId: string,
    // Keyed by the RESOLVED account (INV-135/137): the same key the recorded
    // native session carries, so record and resume share one home.
    resolvedProfileId: string | null,
  ): Record<string, string> | null {
    if (!input.threadId) return null;
    return new WorkspaceManager(input.repoRoot).laneHomeEnv(
      input.threadId,
      harnessId,
      resolvedProfileId,
    ).env;
  }

  /** Credential-resolution cluster (INV-135), split to orchestrator-credentials.ts. */
  private readonly credentials = new OrchestratorCredentials({
    // Accessor functions: the field initializer runs before the constructor
    // assigns this.deps, so every read defers to call time.
    config: (repoRoot) => this.config(repoRoot),
    registry: () => this.deps.registry,
    quotaSnapshots: () => this.deps.quotaSnapshots?.() ?? [],
    quotaAbsences: () => this.deps.quotaAbsences?.() ?? [],
    credentialUnusable: () => this.deps.credentialUnusable?.() ?? [],
    recordCredentialUnusable: (obs) => this.deps.recordCredentialUnusable?.(obs),
    credentialObserverFactory: () => this.deps.credentialObserverFactory,
    credentialEvidence: () => this.deps.credentialEvidence,
    preProgressRefusals: () => this.deps.preProgressRefusals,
    runStartProbe: (adapter) => this.deps.runStartProbe?.(adapter),
    authPreferenceForHarness: (repoRoot, harnessId, runPreference) =>
      this.authPreferenceForHarness(repoRoot, harnessId, runPreference),
  });

  /**
   * Resolve candidate adapters: explicit `--harness`, else available real harnesses, then
   * **capability-gate** to those that can actually produce work for `intent` (e.g. a
   * a planner-only adapter with `implement: false` is dropped from an implement race), and
   * expand to n. Fails loudly if nothing can perform the intent.
   */
  private async resolveCandidateAdapters(
    input: RunInput,
    intent: Intent,
    ledger?: BudgetLedger,
    log?: EventLog,
    routeContext?: ResolvedRouteContext,
    /** QA-034: when provided, the pool-ordering rationale is recorded under this
     * run id so the terminal telemetry writer can persist it. */
    runId?: string,
    /** Deep-scan opts in: multi-scout coverage repeats a surviving harness to
     * reach the requested width (distinct SLICES, not distinct harnesses), so a
     * dropped lane must not clamp the scout count. Best-of leaves this false —
     * its width is distinct-harness diversity, so a dropped lane clamps rather
     * than self-races (QA-043). */
    allowDuplicateFill = false,
  ): Promise<RoutedAdapter[]> {
    let ids = input.harnesses;
    const explicitPool = Boolean(ids && ids.length > 0);
    const harnessSettings = this.config(input.repoRoot)?.global.harnesses ?? {};
    assertExplicitFamilyLanesPlaceable(input, this.deps.registry, harnessSettings);
    const { statuses, diagnosticGeneration } = await probeCandidateStatuses(
      this.gateway,
      this.deps.registry,
      input,
      this.deps,
      this.config(input.repoRoot).global,
      ids,
      ledger,
    );
    const statusById = new Map(statuses.map((s) => [s.id, s]));
    ids = resolveCandidateHarnessIds({
      harnesses: ids,
      credentialProfileId: input.credentialProfileId,
      config: this.config(input.repoRoot).global,
      registry: this.deps.registry,
      statuses,
      intent,
      diagnosticGeneration,
    });
    const attachments = input.attachments ?? [];
    // Resolve the complete attachment pool once from manifest truth. If any
    // lane still lacks usable discovery truth, preserve the existing per-lane
    // discovery/doctor precedence and resolve that lane inside the route loop.
    const canResolveAttachmentPool =
      attachments.length > 0 &&
      ids.every((id) => {
        const status = statusById.get(id);
        return status?.manifest != null && status.status !== "unavailable";
      });
    const attachmentPoolAdmission = canResolveAttachmentPool
      ? this.requestRequirements.resolveAttachmentPool(
          explicitPool ? "explicit" : "auto",
          attachments,
          ids.map((id) => ({
            harnessId: id,
            declarations:
              statusById.get(id)?.manifest?.capability_profile.attachment_inputs ?? null,
            available: true,
          })),
        )
      : null;
    if (attachmentPoolAdmission?.outcome === "refused") {
      throw new HarnessUnavailableError(
        attachmentPoolAdmission.message ??
          "no available harness lane can receive the selected attachments",
      );
    }
    const attachmentRejectionById = new Map(
      attachmentPoolAdmission?.rejected.map(
        (admission) => [admission.harnessId, admission] as const,
      ) ?? [],
    );
    const policy = input.web ?? input.externalContextPolicy ?? "auto";
    let pool: RoutedAdapter[] = [];
    const dropped: string[] = [];
    // Every auto-pool drop is recorded with its typed STAGE so the disclosure preserves the
    // real cause instead of collapsing to one reason.
    const droppedLanes: { harnessId: string; stage: RouteDropStage; detail: string }[] = [];
    // The ONE explicit-lane admission gate shared by every drop site (QA-043 /
    // QA-047 meta-move): an EXPLICITLY selected lane that becomes ineligible is
    // a loud typed refusal naming the lane + reason — never a silent
    // substitution or self-race duplication; an AUTO lane is dropped with a
    // typed omission recorded for the degradation receipt.
    const auxiliaryUnsupported = new Set<string>();
    const dropLane = (harnessId: string, stage: RouteDropStage, detail: string): void => {
      if (explicitPool) {
        if (auxiliaryUnsupported.has(harnessId))
          throw new AuxiliaryWritableRootsUnsupportedError(detail);
        if (stage === "access") throw new AccessProfileIncompatibleError(detail);
        if (stage === "model") throw new ModelSelectionRequiredError(detail);
        throw new HarnessUnavailableError(detail);
      }
      dropped.push(detail);
      droppedLanes.push({ harnessId, stage, detail });
    };
    // Initial lane readiness shares one quota observation. Selection and each
    // physical dispatch still consume the latest exact-profile evidence.
    const vendorQuota = this.credentials.vendorQuotaObservations();
    // Billing later reuses the probe that admitted each row (#260).
    const admissionProbes = new AdmissionProfileProbes();
    const liveUnusable = this.deps.credentialUnusable?.() ?? [];
    for (const id of ids) {
      const adapter = this.deps.registry.get(id);
      if (!adapter) {
        // An EXPLICIT --harness typo (e.g. `fake` instead of `fake-success`)
        // fails loudly and lists the registered ids, instead of being silently
        // dropped into a generic "no harness can perform" message.
        if (explicitPool) {
          const known = [...this.deps.registry.keys()].sort().join(", ");
          throw new HarnessUnavailableError(
            `unknown harness '${id}' (registered: ${known}); run \`claudexor harness list --all\``,
          );
        }
        dropLane(id, "discovery", `${id} (not registered)`);
        continue;
      }
      // Per-harness settings: a user-disabled harness never routes. Explicit
      // selection of a disabled harness fails loudly before any doctor/model
      // probe instead of silently running or spending readiness checks.
      const cfgEntry = harnessSettings[id];
      if (cfgEntry && cfgEntry.enabled === false) {
        const why = `${id} is disabled in settings (harnesses.${id}.enabled=false)`;
        dropLane(id, "settings", why);
        continue;
      }
      // Incomplete unified-accounts migration refuses THIS harness only.
      const migrationBlock = this.deps.accountsMigrationGate?.(id) ?? null;
      if (migrationBlock) {
        dropLane(id, "credential", migrationBlock.reason);
        continue;
      }
      // INV-135: native login excluded + no rows + no pin ⇒ only the
      // EXPLICITLY-requested paid route can serve (Q3=A — `auto` never
      // silently takes the API key); everything else refuses/drops here,
      // never a silent spawn INTO the disabled login.
      if (
        this.credentials.effectiveProfileId(input, id) === null &&
        this.credentials.nativeCredentialsDisabled(input.repoRoot, id) &&
        accountPoolRows(this.config(input.repoRoot)?.global.credential_profiles ?? [], id)
          .length === 0 &&
        this.authPreferenceForHarness(input.repoRoot, id, input.authPreference) !== "api_key"
      ) {
        const why = `${id} has no routable credential: the CLI login is disabled (harnesses.${id}.native_credentials_enabled=false), no account is signed in, and the paid API-key route requires the explicit api_key preference (pin an account with --profile or connect one)`;
        dropLane(id, "credential", why);
        continue;
      }
      // W3.3 (TZ-1 §B): a route is admitted on readiness truth from the SAME
      // resolved env/cwd its run will spawn with (see routeContext.ts).
      let status = await candidateStatusInRouteContext(
        this.gateway,
        routeContext,
        id,
        this.authPreferenceForHarness(input.repoRoot, id, input.authPreference),
        statusById,
        diagnosticGeneration,
      );
      const manifest = status?.manifest ?? null;
      if (!status || !manifest) {
        // QA-047: an explicit member with no manifest names its own doctor refusal.
        const reasons = status?.reasons?.length ? `: ${status.reasons.join("; ")}` : "";
        dropLane(id, "doctor", `${id} is unavailable${reasons || " (no manifest / not ready)"}`);
        continue;
      }
      // INV-135: named stores own readiness; the doctor still owns capability.
      const explicitPin = this.credentials.effectiveProfileId(input, id);
      const rows = this.credentials.recentAskPool(input, id)
        ? // Carry only manifest capability to the actual pool pass below; this
          // isn't profile readiness yet and cannot dispatch anything.
          { admitted: true, pinVerdict: null, unreadyRows: null }
        : await this.credentials.admitRouteRows({
            input,
            harnessId: id,
            defaultReady: status.status === "ok",
            model: input.models?.[id] ?? cfgEntry?.default_model ?? null,
            quota: vendorQuota,
            unusable: liveUnusable,
            probe: this.credentials.admissionProbe(input, adapter, admissionProbes),
          });
      const admitted = rows.admitted;
      if (admitted) {
        // A valid account row restores manifest intent truth when the default store failed.
        if (status.status !== "ok") {
          status = {
            ...status,
            status: "degraded",
            enabledIntents: capabilityIntents(manifest.capabilities),
          };
          statusById.set(id, status);
        }
      } else if (explicitPin) {
        // An explicit pin that is not ready refuses/drops the lane; not-ready
        // UNPINNED rows are named below, and the default doctor verdict speaks
        // only when neither a row nor a default login exists.
        const why = `${id} credential profile is not ready: ${rows.pinVerdict}`;
        dropLane(id, "credential", why);
        continue;
      }
      // #363: registered rows own this lane, so their observed states — not
      // the default login's doctor advice — explain why none was admitted.
      if (!admitted && rows.unreadyRows && (status.status === "unavailable" || !explicitPool)) {
        dropLane(id, "credential", rows.unreadyRows);
        continue;
      }
      if (status.status === "unavailable" && !admitted) {
        const why = `${id} is unavailable${status.reasons.length ? `: ${status.reasons.join("; ")}` : ""}`;
        dropLane(id, "doctor", why);
        continue;
      }
      if (status.status !== "ok" && !explicitPool && !admitted) {
        dropLane(
          id,
          "doctor",
          `${id} is ${status.status}${status.reasons.length ? `: ${status.reasons.join("; ")}` : ""}`,
        );
        continue;
      }
      const readOnlyIntent =
        intent === "plan" || intent === "spec" || intent === "explain" || intent === "audit";
      const requiredAccess = this.requestRequirements.adapterAccess(
        intent,
        manifest.capabilities.implementation_transport,
        readOnlyIntent
          ? "readonly"
          : (input.access ?? this.config(input.repoRoot).trust.access_default),
      );
      const accessSupported =
        !requiredAccess || manifest.access_profiles_supported.includes(requiredAccess);
      const webSupport = manifest.capabilities.web_policy;
      // Match routeSpecKnobs: a per-harness web default upgrades run-level auto,
      // so judge the effective per-route policy.
      const routePolicy =
        policy === "auto" && cfgEntry?.web && cfgEntry.web !== "auto" ? cfgEntry.web : policy;
      // Only explicit off is an enforceable capability requirement. Every
      // non-off policy is an optional web preference: a route may use web, lack
      // it, or have a native approval deny it without becoming ineligible.
      const webIncompatible = routePolicy === "off" && webSupport === "uncontrolled";
      if (webIncompatible) {
        const why = `${id} cannot guarantee web is disabled (manifest web_policy=uncontrolled); rerun with --web auto, --web cached, or --web live, or select a harness that can enforce --web off`;
        dropLane(id, "web", why);
        continue;
      }
      const attachmentAdmission =
        attachmentRejectionById.get(id) ??
        this.requestRequirements.resolveAttachmentLane(
          id,
          attachments,
          manifest.capability_profile.attachment_inputs,
        );
      if (!attachmentAdmission.admitted) {
        dropLane(id, "attachment", attachmentAdmission.message ?? `${id} rejects attachments`);
        continue;
      }
      // Explicit auxiliary roots reach only a workspace_write lane whose adapter
      // applies them natively; read-only lanes (plan, ask, patch producers,
      // reviewers) never receive or require them.
      const auxiliaryWritableRoots = readOnlyIntent ? [] : (input.auxiliaryWritableRoots ?? []);
      const auxiliaryCapable = this.requestRequirements.auxiliaryWritableRootsCapable(
        requiredAccess,
        manifest.capability_profile.access_control.auxiliary_writable_roots,
      );
      if (auxiliaryWritableRoots.length > 0 && !auxiliaryCapable) {
        auxiliaryUnsupported.add(id);
        dropLane(
          id,
          "access",
          `${id} (cannot apply execution.auxiliaryWritableRoots under ${requiredAccess})`,
        );
        continue;
      }
      const readRefusal = this.requestRequirements.projectReadRefusal(intent, input, status);
      if (readRefusal) {
        dropLane(id, "capability", readRefusal);
        continue;
      }
      const modelRefusal = status.enabledIntents.includes(intent)
        ? missingRouteModel(adapter, input.models?.[id] ?? cfgEntry?.default_model)
        : null;
      if (modelRefusal) {
        dropLane(id, "model", modelRefusal);
        continue;
      }
      const reason = status.reasons.length > 0 ? `: ${status.reasons.join("; ")}` : "";
      if (status.enabledIntents.includes(intent) && accessSupported) {
        pool.push({
          adapter,
          adapterAccess: requiredAccess,
          auxiliaryWritableRoots,
          webSupport,
          accessControl: manifest.capability_profile.access_control,
          providerFamily: manifest.provider_family,
          supportsMaxTurns: manifest.capabilities.max_turns,
          supportsToolLists: manifest.capabilities.tool_lists,
          browserRequirement: this.requestRequirements.resolveBrowser({
            harnessId: id,
            requested: input.browser === true,
            manifestCapable: manifest.capabilities.browser_tool,
            requiresFullAccess: manifest.capability_profile.mcp_injection_requires_full_access,
            webPolicy: routePolicy,
            access: requiredAccess,
          }),
          denyRequirement: this.requestRequirements.resolveDenyPaths(
            id,
            (input.denyPaths?.length ?? 0) > 0,
          ),
          delegationRequirement: this.requestRequirements.resolveDelegation({
            harnessId: id,
            requested: input.delegate === true,
            runtimeAvailable: input.delegationBelt != null,
            manifestCapable: manifest.capability_profile.mcp_injection,
            requiresFullAccess: manifest.capability_profile.mcp_injection_requires_full_access,
            fullAccess: isFullAccess(requiredAccess),
          }),
          knownModels: manifest.capabilities.known_models,
          modelInventory: manifest.capabilities,
          // A selected profile's credential_kind IS the route (round-18 #2);
          // the default store's sources apply only to profile-less runs.
          authRouteEstimate:
            this.credentials.profileAuthRoute(input, id) ??
            estimateEffectiveAuthRoute(
              this.authPreferenceForHarness(input.repoRoot, id, input.authPreference),
              status.authSources,
            ),
          authModes: manifest.auth_modes,
          quotaAdmission: { model: null, profile: null, route: null, profileVerification: null },
          diagnosticGeneration,
          supportsSynthesize: manifest.capabilities.synthesize,
          supportsInteractive: manifest.capabilities.interactive,
          liveInput: manifest.capability_profile.live_input,
          supportsJsonSchemaOutput: manifest.capabilities.json_schema_output,
          workReportTransport: manifest.capabilities.work_report_transport,
          structuredOutputChannel: manifest.capabilities.structured_output_channel,
          supportsMcpInjection: manifest.capability_profile.mcp_injection,
          mcpInjectionRequiresFullAccess:
            manifest.capability_profile.mcp_injection_requires_full_access,
          implementationTransport: manifest.capabilities.implementation_transport,
          settings: cfgEntry
            ? {
                defaultModel: cfgEntry.default_model,
                effort: cfgEntry.effort,
                web: cfgEntry.web === "auto" ? null : cfgEntry.web,
                maxTurns: cfgEntry.max_turns,
                maxRounds: cfgEntry.max_rounds,
                toolsAllow: cfgEntry.tools_allow,
                toolsDeny: cfgEntry.tools_deny,
                fallbackModel: cfgEntry.fallback_model,
              }
            : null,
        });
      } else {
        // QA-043: an intent- or access-incompatible lane. For an EXPLICIT pool
        // this is a loud refusal (dropLane throws) naming the lane and the
        // exact capability gap — never a silent omission that a surviving lane
        // then masks by modulo self-duplication. The typed stage distinguishes
        // an access refusal from a capability one so the disclosure is honest.
        dropLane(
          id,
          accessSupported ? "capability" : "access",
          `${id} (${accessSupported ? `cannot ${intent}${reason}` : `cannot enforce ${requiredAccess}`})`,
        );
      }
    }
    assertCandidatePoolAvailable(pool, intent, droppedLanes, auxiliaryUnsupported);
    const browserOmissions: string[] = [];
    pool = projectCandidateBrowserPool(
      input,
      pool,
      this.requestRequirements,
      (id, stage, detail) => {
        browserOmissions.push(id);
        dropLane(id, stage, detail);
      },
    );
    // Quota admission resolves the spawning account before budget routing;
    // the first spec build reuses that exact profile.
    const laneAdmission: LaneAdmissionContext = {
      input,
      credentials: this.credentials,
      probes: admissionProbes,
      diagnosticGeneration,
      authSources: (id) => statusById.get(id)?.authSources ?? [],
      paidFallback: this.config(input.repoRoot).global.routing.paid_fallback,
      migrationGate: this.deps.accountsMigrationGate,
    };
    const admitLane = admitLaneAccount.bind(null, laneAdmission);
    // Only an implicit pool may omit a member that failed before dispatch.
    const omittable = (err: unknown) =>
      !explicitPool && pool.length > 1 && declaredFailure(err).category === "harness_unavailable";
    const quotaPrepared = await Promise.all(
      pool.map(async (routed) => {
        const model = input.models?.[routed.adapter.id] ?? routed.settings?.defaultModel ?? null;
        let profile: CredentialProfile | null;
        try {
          profile = await this.credentials.preflightProfile(
            input,
            routed.adapter.id,
            model,
            log,
            routed.authRouteEstimate,
            diagnosticGeneration,
            admissionProbes,
            ledger,
          );
        } catch (err) {
          if (omittable(err)) return { prepared: null, refused: { routed, error: err } };
          throw err;
        }
        return {
          prepared: { ...routed, ...(await admitLane(routed, model, profile)) },
          refused: null,
        };
      }),
    );
    const admittedPool = quotaPrepared.flatMap((result) =>
      result.prepared ? [result.prepared] : [],
    );
    const processingConfig = this.config(input.repoRoot).global;
    // A family lane no account can serve for quota is refused here exactly
    // like the ordinary preflight above: omitted from an implicit pool, else thrown.
    const familyRefusals = await prepareRoutedProcessing(
      admittedPool,
      input,
      this.execRootOf(input),
      processingConfig,
      effectivePaidBudget(input, this.deps, processingConfig),
      (id) => (routeContext ? (routeContext.envForHarness?.(id) ?? routeContext.env) : undefined),
      diagnosticGeneration,
      {
        ...this.credentials.familyAccounts(
          input,
          log,
          diagnosticGeneration,
          admissionProbes,
          ledger,
        ),
        subject: (routed, profile) => admitLane(routed, routed.quotaAdmission.model, profile),
      },
    );
    for (const { error } of familyRefusals) if (!omittable(error)) throw error;
    const familyRefused = new Set(familyRefusals.map((refusal) => refusal.routed));
    const quotaPreparedPool = admittedPool.filter((routed) => !familyRefused.has(routed));
    const quotaRefusals = [
      ...quotaPrepared.flatMap((result) => (result.refused ? [result.refused] : [])),
      ...familyRefusals,
    ];
    const primaryQuotaRefusal = input.primaryHarness
      ? quotaRefusals.find(({ routed }) => routed.adapter.id === input.primaryHarness)
      : undefined;
    if (quotaPreparedPool.length === 0 && quotaRefusals.length > 0) {
      throw (primaryQuotaRefusal ?? quotaRefusals[0])!.error;
    }
    for (const { routed, error } of quotaRefusals)
      dropLane(routed.adapter.id, "credential", safeErrorMessage(error));
    const ordered = this.orderPool(quotaPreparedPool, input, intent, statusById, ledger, runId);
    if (ordered.length === 0) {
      if (primaryQuotaRefusal) throw primaryQuotaRefusal.error;
      if (quotaRefusals[0]?.error instanceof AskReadinessRefusal) throw quotaRefusals[0].error;
      throw new HarnessUnavailableError(
        `no harness remains eligible for '${intent}' after budget and quota routing`,
      );
    }
    emitPrimaryDivergence(
      log,
      input.primaryHarness,
      ordered,
      pool,
      dropped,
      browserOmissions,
      statusById,
      primaryQuotaRefusal?.error instanceof AskReadinessRefusal
        ? primaryQuotaRefusal.error
        : undefined,
    );
    const n = input.n ?? ordered.length;
    const selectionOrder = ordered;
    const out: RoutedAdapter[] = [];
    if (droppedLanes.length > 0 && !allowDuplicateFill) {
      // QA-043: do not hide an AUTO omission by self-racing a survivor.
      // Deep-scan opts out because its width represents scout coverage.
      for (let i = 0; i < Math.min(n, selectionOrder.length); i++)
        out.push(selectionOrder[i] as RoutedAdapter);
    } else {
      // Without a drop, preserve intentional best-of-N self-races.
      for (let i = 0; i < n; i++)
        out.push(selectionOrder[i % selectionOrder.length] as RoutedAdapter);
    }
    // Disclose the requested-vs-effective AUTO pool once (QA-043).
    emitPoolDegraded(log, {
      requestedHarnesses: ids,
      effectiveHarnesses: [...new Set(out.map((lane) => lane.adapter.id))],
      requestedN: n,
      effectiveN: out.length,
      droppedLanes,
    });
    if (runId) {
      // Freeze each selected lane's inherited speed for Exact Retry (first routing wins).
      const store = this.artifactStore(input);
      recordProcessingIntent(
        store,
        store.runPaths(runId).contextDir,
        Object.fromEntries(
          out.flatMap((lane) =>
            lane.processingIntent ? [[lane.adapter.id, lane.processingIntent]] : [],
          ),
        ),
      );
    }
    this.requestRequirements.requireEffectiveBrowser(
      input.browser === true,
      out.map((lane) => lane.browserRequirement),
    );
    // Owner decision (2026-07-26): known PRE-START belt unavailability does
    // not discard the requested Agent work. Continue without Delegate and emit
    // a durable typed warning. Once a descriptor is injected, typed startup
    // failure stays terminal in attemptTelemetry (no mid-attempt downgrade).
    if (input.delegate === true) {
      const unavailable = out
        .map((lane) => lane.delegationRequirement)
        .filter((resolution) => !resolution.effective);
      if (unavailable.length > 0) {
        log?.emit("delegation.belt.degraded", {
          requested: true,
          effective: out.some((lane) => lane.delegationRequirement.effective),
          reason: unavailable[0]?.reason ?? "runtime_unavailable",
          lanes: unavailable.map((resolution) => ({
            harness_id: resolution.harness_id,
            reason: resolution.reason,
          })),
        });
      }
    }
    // Quiz-6a: outputSchema requires native enforcement; refuse incapable lanes at preflight.
    // DT2.1-16's interactive-transport ban was lifted after Claude 2.1.221 proved
    // `--json-schema` with stream-json (`StructuredOutput`, clean settlement). Schema runs
    // retain the interaction channel that the daemon always arms; only the WorkReport
    // side_tool envelope remains separately gated by workReportEnvelope.
    if (input.outputSchema !== undefined && input.outputSchema !== null) {
      const incapable = out.filter((lane) => !lane.supportsJsonSchemaOutput);
      if (incapable.length > 0) {
        throw new HarnessUnavailableError(
          `outputSchema is mandatory but selected lane(s) cannot constrain output natively: ${[...new Set(incapable.map((lane) => lane.adapter.id))].join(", ")} (manifest capabilities.json_schema_output=false); choose schema-capable harnesses or drop the schema`,
        );
      }
    }
    // Strict pre-run model gate (INV-104) — see modelGovernance.ts.
    const envOf = (id: string) => routeContext?.envForHarness?.(id) ?? routeContext?.env;
    await assertRouteModelsAllowed(out, input.models, this.execRootOf(input), envOf, input.signal);
    return out;
  }

  /**
   * Order the eligible pool by the selected routing goal (budget router): an
   * explicit user pool keeps the user's order; an explicit primary harness is
   * always pinned first. Cross-family diversity is encouraged for later slots.
   */
  private orderPool(
    pool: RoutedAdapter[],
    input: RunInput,
    intent: Intent,
    statusById: Map<
      string,
      { manifest?: { auth_modes?: string[] } | null; authSources?: AuthSourceReadiness[] }
    >,
    ledger?: BudgetLedger,
    runId?: string,
  ): RoutedAdapter[] {
    let ordered = pool;
    let rationale: RouteRankingRationale | null = null;
    let selectionReason: RouteRankingRationale["reason"] | null = null;
    if (pool.length > 0) {
      const routeLedger = ledger ?? new BudgetLedger();
      const config = this.config(input.repoRoot).global;
      const goal = input.routingGoal ?? this.deps.routingGoal ?? config.routing.goal;
      const byId = new Map(pool.map((r) => [r.adapter.id, r]));
      // Settled cost is evidence for economy routing, never a provider quality prior.
      const metrics = loadHarnessMetrics(globalConfigDir());
      const remaining: RouterCandidate[] = pool.map((r) => {
        const status = statusById.get(r.adapter.id);
        const authModes = status?.manifest?.auth_modes ?? [];
        const metric = metrics[r.adapter.id];
        // Prefer the last settled route: manifest auth_modes declare capability, not actual use.
        const guessedAuthMode = authModes.includes("local_session")
          ? ("local_session" as const)
          : authModes.includes("api_key")
            ? ("api_key" as const)
            : ("unknown" as const);
        // The FROZEN quota-admission route decides outright (round-18 #2):
        // the admitted profile's credential_kind when a profile exists, else
        // the config-aware estimate — an api_key lane must never inherit a
        // subscription classification from the default store's metric. With
        // no route fact, the RESOLVED preference (per-run > per-harness
        // config > global config) speaks, never the raw run input (#121);
        // only then the last settled metric / manifest guess.
        const authMode =
          authModeForCredentialRoute(r.quotaAdmission.route) ??
          authModeForPreference(
            this.authPreferenceForHarness(input.repoRoot, r.adapter.id, input.authPreference),
          ) ??
          metric?.last_auth_mode ??
          guessedAuthMode;
        // The exact quota subject selected before ranking: profile id or the
        // engine default. Profile A's cooldown never excludes profile B or the
        // default on the same harness and route.
        const credentialSubjectId = r.quotaAdmission.profile?.profile_id ?? null;
        // QA-034: the typed auth-route evidence (the admitted profile's own
        // verification, else doctor source verification, x the resolved route)
        // is AUTHORITATIVE for billing knowledge in the router — a VERIFIED
        // native route proves subscription_entitlement, so it survives
        // paid_fallback:never and ranks with a real economy tuple instead of
        // reading as unknown/paid. Absent (unknown route) falls back to the
        // metric-derived billingKnowledge below.
        const authRoute = authRouteEvidenceFor(
          authMode,
          status?.authSources ?? [],
          r.quotaAdmission.profileVerification,
        );
        const processingCost = processingCostEvidence(
          r.processing,
          authRoute ? billingKnowledgeForAuthRoute(authRoute) : "unknown",
          [`harness:${r.adapter.id}`, `profile:${credentialSubjectId ?? "default"}`],
        );
        return {
          harnessId: r.adapter.id,
          available: true,
          model: r.quotaAdmission.model,
          quotaModel: quotaAdmissionModel(r),
          effort:
            input.efforts?.[r.adapter.id] ??
            input.effort ??
            config.harnesses[r.adapter.id]?.effort ??
            undefined,
          billingKnowledge: authMode === "api_key" ? "metered" : "unknown",
          costEvidence: processingCost,
          incrementalCostUsd: processingCost
            ? processingCost.estimatedUsd
            : authMode === "api_key"
              ? (metric?.avg_cost_usd ?? null)
              : null,
          credentialRoute:
            r.quotaAdmission.route ??
            (authMode === "api_key"
              ? "managed_api_key"
              : authMode === "local_session"
                ? "vendor_native"
                : undefined),
          ...(authRoute ? { authRoute } : {}),
          credentialSubjectId,
        };
      });
      const routeCtx = {
        goal,
        paidFallback: config.routing.paid_fallback,
        intent,
        qualityTiers: config.routing.quality_tiers,
        ledger: routeLedger,
        now: Date.now(), // ONE instant for the sort AND the rationale below
      };
      const ranked = rankHarnesses(remaining, routeCtx)
        .map((candidate) => byId.get(candidate.harnessId))
        .filter((candidate): candidate is RoutedAdapter => Boolean(candidate));
      rationale = explainRanking(remaining, routeCtx);
      ordered = ranked;
    }
    if (input.delegate === true && input.primaryHarnessExplicit !== true) {
      const delegateFirst = [
        ...ordered.filter((lane) => lane.delegationRequirement.effective),
        ...ordered.filter((lane) => !lane.delegationRequirement.effective),
      ];
      if (delegateFirst.some((lane, index) => lane !== ordered[index])) {
        ordered = delegateFirst;
        selectionReason = "delegate_effective_first";
      }
    }
    if (input.primaryHarness) {
      const primary = ordered.find((r) => r.adapter.id === input.primaryHarness);
      if (primary && primary !== ordered[0]) {
        ordered = [primary, ...ordered.filter((r) => r !== primary)];
        selectionReason = "explicit_primary";
      }
    }
    // QA-034: persist the FINAL selected order, including request constraints
    // that intentionally override the underlying cost/quota ranking. This is
    // what keeps route evidence aligned with the lane actually executed.
    if (runId && rationale) {
      this.routingRationaleByRun.set(runId, {
        ...rationale,
        order: ordered.map((lane) => lane.adapter.id),
        reason: selectionReason ?? rationale.reason,
      });
    }
    return ordered;
  }

  /** Harness-only convergence helpers still need the exact quota identity
   * selected before ranking. This facade keeps their small interface while
   * preventing a scoped limit on one model/account from cooling another. */
  private quotaLedgerView(
    ledger: BudgetLedger,
    routes: readonly RoutedAdapter[],
  ): {
    bindingPaceSlack(id: string): number | null;
    cooldownActive(id: string): boolean;
  } {
    const byId = new Map(routes.map((route) => [route.adapter.id, route]));
    const identity = (id: string) => {
      const route = byId.get(id);
      return route
        ? {
            credentialRoute: route.quotaAdmission.route ?? undefined,
            credentialSubjectId: route.quotaAdmission.profile?.profile_id ?? null,
            model: quotaAdmissionModel(route),
          }
        : null;
    };
    return {
      bindingPaceSlack: (id) => {
        const selected = identity(id);
        return selected
          ? ledger.bindingPaceSlack(
              id,
              selected.credentialRoute,
              selected.credentialSubjectId,
              Date.now(),
              selected.model,
            )
          : ledger.bindingPaceSlack(id);
      },
      cooldownActive: (id) => {
        const selected = identity(id);
        return selected
          ? ledger.cooldownActive(
              id,
              selected.credentialRoute,
              selected.credentialSubjectId,
              Date.now(),
              selected.model,
            )
          : ledger.cooldownActive(id);
      },
    };
  }

  /**
   * Lazy ContextPack: built ONLY for the read-only report modes
   * (explore/plan/readonly_audit) that consume it. Persisted to
   * context/context_pack.yaml, announced via `context.pack.created`, and
   * rendered as a compact scope-atlas prompt section. Agent modes skip it —
   * candidates explore the live tree inside their own envelopes.
   */
  private async lazyContextSection(
    input: RunInput,
    contract: ActiveTaskContract,
    store: ArtifactStore,
    paths: ReturnType<ArtifactStore["runPaths"]>,
    log: EventLog,
  ): Promise<string> {
    if (input.repoRoot === NO_PROJECT_ROOT || input.contextMode === "off") return "";
    // Project identity owns config; the execution tree supplies content.
    // Mandatory files and include/exclude globs still come from project config.
    const projectCtx = this.projectConfig(input.repoRoot).context;
    const pack = await buildContextPack(this.execRootOf(input), contract, {
      mandatory: projectCtx.mandatory_files.length > 0 ? projectCtx.mandatory_files : undefined,
      include: projectCtx.include,
      exclude: projectCtx.exclude,
    });
    await store.writeYamlAsync(join(paths.contextDir, "context_pack.yaml"), pack);
    log.emit("context.pack.created", {
      hash: pack.hash,
      files: pack.atlas.length,
      estimated_tokens: pack.token_budget?.estimated_used ?? null,
    });
    const readable = pack.atlas.filter(
      (e) => e.disposition === "full" || e.disposition === "included",
    );
    const omitted = pack.atlas.length - readable.length;
    const lines = readable
      .slice(0, 200)
      .map((e) => `- ${e.path}${e.bytes !== undefined ? ` (${e.bytes}B)` : ""}`);
    if (readable.length > 200)
      lines.push(
        `- … ${readable.length - 200} more readable paths (see context/context_pack.yaml)`,
      );
    return [
      "",
      "## Repository scope atlas (compact)",
      `Tracked paths: ${pack.atlas.length} (${omitted} omitted/excluded are listed in context/context_pack.yaml). Read files directly for content; this atlas is the navigation map.`,
      ...lines,
      "",
    ].join("\n");
  }

  /**
   * The web mode a routed harness actually executes for a requested policy.
   * Tools-permissioned web (e.g. claude) has no cached index: `cached` upgrades
   * to `live` and MUST be disclosed via a `policy.web.upgraded` event.
   */
  private effectiveWebMode(
    policy: ExternalContextPolicy,
    webSupport: WebPolicySupport,
  ): ExternalContextPolicy {
    if (policy === "cached" && webSupport === "tools") return "live";
    return policy;
  }

  private discloseWebUpgrade(
    log: EventLog,
    routed: RoutedAdapter,
    policy: ExternalContextPolicy,
    attemptId: string,
  ): ExternalContextPolicy {
    const effective = this.effectiveWebMode(policy, routed.webSupport);
    if (effective !== policy) {
      log.emit("policy.web.upgraded", {
        harness_id: routed.adapter.id,
        attempt_id: attemptId,
        from: policy,
        to: effective,
        reason: `web_policy=${routed.webSupport} has no cached web index`,
      });
    }
    return effective;
  }

  /** Honest cross-family route proof: verified only when ≥2 DISTINCT provider families review. */
  private routeVerified(reviewers: ReviewerSpec[]): boolean {
    return new Set(reviewers.map((r) => r.providerFamily)).size >= 2;
  }

  private readonly config = (root: string) => executionRunConfig(root, this.deps.executionDefaults);
  readonly preflightOneShot = (input: RunInput) =>
    preflightOneShot(input, this.deps, this.resolveCandidateAdapters.bind(this));

  private projectConfig(repoRoot: string): ProjectConfig {
    return this.config(repoRoot).project;
  }

  private buildContract(input: RunInput, taskId: string, mode: ModeKind): ActiveTaskContract {
    return buildTaskContract(input, taskId, mode, this.deps);
  }

  /**
   * The HarnessRunSpec fields every TASK-PRODUCING lane shares (primary,
   * candidate, planner, explorer, orchestrate-planner). Extracting the identical
   * block into ONE owner means a new task-producing field lands here once —
   * never forgotten in one of the HarnessRunSpec.parse sites (the multi-path
   * trap). Per-run `instructions` ride every task-producing lane but are withheld
   * from `synthesize` (a merge of existing candidates, not a fresh task
   * execution — owner Quiz-5a); reviewers and the auth smoke build their own
   * specs and never call this.
   */
  private harnessSpecKnobs(
    contract: ActiveTaskContract,
    knobs: {
      webPolicy: ExternalContextPolicy;
      toolsAllow: string[];
      toolsDeny: string[];
      model: string | null;
      effort: EffortHint | null;
      maxTurns: number | null;
      processing?: PreparedHarnessProcessing;
      processingAllowPaid?: boolean;
      promptCacheTtl?: PromptCacheTtl;
    },
    intent: Intent,
  ): Pick<
    HarnessRunSpec,
    | "external_context_policy"
    | "tool_permission_policy"
    | "model_hint"
    | "effort_hint"
    | "processing_preference"
    | "prompt_cache_ttl"
    | "processing"
    | "processing_cost_basis"
    | "processing_allow_paid"
    | "max_turns"
    | "instructions"
    | "output_schema"
  > {
    return {
      external_context_policy: knobs.webPolicy,
      tool_permission_policy: {
        web: knobs.webPolicy,
        allow: [...new Set([...contract.tool_permission_policy.allow, ...knobs.toolsAllow])],
        deny: [...new Set([...contract.tool_permission_policy.deny, ...knobs.toolsDeny])],
      },
      model_hint: knobs.model,
      effort_hint: knobs.effort,
      processing_preference: contract.processing_preference,
      processing: knobs.processing?.receipt,
      processing_cost_basis: knobs.processing?.costBasis,
      processing_allow_paid: knobs.processingAllowPaid,
      prompt_cache_ttl: knobs.promptCacheTtl,
      max_turns: knobs.maxTurns,
      ...(intent === "synthesize" ? {} : { instructions: contract.instructions }),
      // The answer contract rides every answer-producing lane, including synthesis.
      // vendor-STRICT transport form; the engine validator keeps the ORIGINAL
      ...(contract.output_schema
        ? { output_schema: strictifyOutputSchema(contract.output_schema) }
        : {}),
    };
  }

  /**
   * D-16: the WorkReport transport envelope for one route. Called at every
   * task-producing spec-build site AFTER harnessSpecKnobs so it OVERRIDES the
   * plain caller-schema transport with the resolved WorkReport channel on
   * capable routes. The returned `mode` is retained by the caller and handed
   * to `unwrapWorkReportEnvelope` when the answer is finalized.
   */
  private workReportEnvelopeFor(
    routed: RoutedAdapter,
    contract: ActiveTaskContract,
    interactive: boolean,
  ): ResolvedWorkReportEnvelope {
    return resolveWorkReportEnvelope({
      transport: routed.workReportTransport,
      channel: routed.structuredOutputChannel,
      supportsJsonSchemaOutput: routed.supportsJsonSchemaOutput,
      interactive,
      callerSchema: contract.output_schema ?? null,
    });
  }

  /**
   * Build the per-lane continuation packet for a thread turn (INV-137).
   * Resolves the lane (harness + effective profile), computes the delta since
   * the lane's checkpoint, reads prior outputs + the git anchor, and — for a
   * lane switch or gap — materializes `context/THREAD.md` and returns the
   * one-line prompt pointer. Emits `session.continuity` and stamps the turn.
   * Returns null (no packet, no pointer) for native resume, a fresh thread, or
   * a non-thread run. Never throws: continuity failure degrades to no packet.
   */
  private async resolveContinuity(
    runInput: RunInput,
    harnessId: string,
    resolvedProfileId: string | null,
    nativeResumeAvailable: boolean,
    sessionFields: Pick<
      HarnessRunSpec,
      "auth_preference" | "resume_session_id" | "credential_profile"
    >,
    store: ArtifactStore,
    paths: RunPaths,
    repoRoot: string,
    log?: EventLog,
    /** The attempt's processing and its effective model/effort (`model_hint`, `effort_hint`). */
    processing?: Parameters<typeof resolveContinuitySummary>[0]["processing"] &
      Partial<Pick<HarnessRunSpec, "model_hint" | "effort_hint">>,
    processingAdmission?: import("@claudexor/core").ProcessingAdmission,
    physicalDispatchStarted?: () => void,
    /** The lane's route (Agent, Plan, Ask): its withheld-$0 mode, pin, route estimate and
     * declared modes, so the summary send is prepared, judged and priced like the lane's own. */
    route?: Parameters<typeof summaryRouteFacts>[0] &
      Pick<RoutedAdapter, "implementationTransport">,
  ): Promise<{ pointerLine: string | null; lead?: string } | null> {
    const ctx = runInput.threadContinuity;
    if (!runInput.threadId || !ctx) return null;
    try {
      const profileId = resolvedProfileId ?? ctx.profileId ?? null;
      const req = await threadContinuityRequest(
        ctx,
        { harness: harnessId, profileId },
        nativeResumeAvailable,
        store,
        repoRoot,
      );
      // V9c: when the packet would collapse an older prefix, replace the
      // mechanical one-liners with a cached (or freshly summarized) prose
      // summary. Same credential route + scoped lane home a real read-only
      // thread turn uses (INV-034/135). Best-effort in its OWN guard — a summary
      // failure keeps the full mechanical packet, never drops it.
      req.cachedSummary = await resolveContinuitySummary({
        req,
        threadId: runInput.threadId,
        projectRoot: runInput.repoRoot,
        cwd: repoRoot,
        inputFileDir: paths.contextDir,
        // A dated login serves the requested Ask once. Without an adapter the
        // continuity owner still reads its cache, or uses the mechanical collapse.
        adapter: route?.quotaAdmission.recentTimeout
          ? undefined
          : this.deps.registry.get(harnessId),
        ...continuitySummaryModel(
          this.deps.registry.get(harnessId),
          runInput,
          harnessId,
          processing,
        ),
        credentialProfile: sessionFields.credential_profile,
        authPreference: sessionFields.auth_preference ?? "auto",
        laneEnv:
          scopedSpecEnv(
            runInput.runScopeMarker,
            this.laneHomeEnvFor(runInput, harnessId, profileId) ?? {},
          ) ?? {},
        envInheritance: envInheritance(this.config(runInput.repoRoot)),
        signal: runInput.signal,
        processing,
        processingAdmission,
        physicalDispatchStarted,
        credentialObserverFactory: this.deps.credentialObserverFactory,
        billingVerificationForProfile: (profile) =>
          this.credentials.selectedProfileBillingVerification(profile),
        paidFallback: this.config(runInput.repoRoot).global.routing.paid_fallback,
        ...summaryRouteFacts(route, this.deps.quotaSnapshots),
      });
      const result = buildContinuation(
        req,
        route?.implementationTransport === "git_patch_envelope",
      );
      // Disclose on every lane and stamp the turn (INV-137: never silent).
      log?.emit("session.continuity", {
        thread_id: runInput.threadId,
        harness_id: harnessId,
        kind: result.disclosure.kind,
        packet_turns: result.disclosure.packetTurns,
        summarized: result.disclosure.summarized,
        lane_switched_from: result.disclosure.laneSwitchedFrom,
      });
      runInput.onContinuityResolved?.(ctx.turnId, result.disclosure);
      if (!result.packetMarkdown) return { pointerLine: null };
      const briefPath = join(paths.contextDir, "THREAD.md");
      await store.writeTextAsync(briefPath, result.packetMarkdown);
      return threadContinuity(briefPath, result.inlineMarkdown, route);
    } catch (err) {
      // Continuity is best-effort — a packet-build failure must never fail the
      // run — but it is NEVER silent (INV-137). Disclose the degradation: emit
      // the session.continuity event carrying the reason (so the failure is in
      // the run log), and stamp the turn as fresh — it honestly ran WITHOUT the
      // thread packet. Absent this, a summarization/anchor/read failure vanished.
      const reason = err instanceof Error ? err.message : String(err);
      log?.emit("session.continuity", {
        thread_id: runInput.threadId,
        harness_id: harnessId,
        kind: "fresh",
        packet_turns: 0,
        summarized: false,
        lane_switched_from: null,
        degraded: true,
        reason,
      });
      runInput.onContinuityResolved?.(ctx.turnId, {
        kind: "fresh",
        packetTurns: 0,
        summarized: false,
        laneSwitchedFrom: null,
      });
      return { pointerLine: null };
    }
  }

  /**
   * The ONE place an attempt's HOME and OS boundary are decided.
   *
   * Called by every caller of `runCandidateInEnvelope` INSIDE that caller's
   * try, so a delegated refusal is caught by the same catch that writes the
   * attempt record, and so the decided home is in scope there.
   */
  private harnessHomeFor(
    wsm: WorkspaceManager,
    envelope: WorkspaceEnvelope,
    routed: RoutedAdapter,
    runInput: RunInput | undefined,
  ): ScopedHarnessHome {
    // Refuses (never silently degrades) when a delegated run cannot be confined.
    return scopedHarnessHome(
      wsm,
      envelope,
      envelope.worktree_path === envelope.repo_root,
      runInput?.delegated === true,
      routed.adapterAccess,
      runInput?.threadId ? (id) => this.laneHomeEnvFor(runInput, routed.adapter.id, id) : null,
    );
  }

  private async runCandidateInEnvelope(
    routed: RoutedAdapter,
    envelope: WorkspaceEnvelope,
    attemptId: string,
    label: string,
    contract: ActiveTaskContract,
    prompt: string,
    store: ArtifactStore,
    paths: ReturnType<ArtifactStore["runPaths"]>,
    wsm: WorkspaceManager,
    ledger: BudgetLedger,
    processingLease: { lease: BudgetLease; onDenied: (denial: BudgetDenial) => void },
    access: AccessProfile,
    onHarnessEvent: ((event: HarnessEvent) => void) | undefined,
    signal: AbortSignal | undefined,
    modelHint: string | undefined,
    effortHint: EffortHint | undefined,
    intent: Intent,
    log: EventLog | undefined,
    effectiveWebMode: ExternalContextPolicy | undefined,
    interaction: InteractionChannel | undefined,
    budgetGuard: ((streamedUsd: number) => boolean) | undefined,
    runInput: RunInput | undefined,
    streamDeltas: boolean,
    fileBackedContext: string | undefined,
    /** D-16d: when set, the mechanical continuation checkpoint pointer for a
     * one-shot fresh-session continuation — appended to the prompt so the model
     * (and the offline fake) re-grounds in the exhausted attempt's partial work. */
    continuationPointer: string | undefined,
    /** Decided by `harnessHomeFor` in the CALLER, so the per-attempt applied
     * facts exist in the caller's catch too: an attempt that ran and then threw
     * must record what it ran under, not just why it stopped. REQUIRED (no
     * default): a silent fallback here would spawn a delegated attempt on the
     * operator's real home while the record still claimed scoped state. */
    harnessHome: ScopedHarnessHome,
    observedPaths = new Set<string>(),
    /** The caller's, like `harnessHome`: its catch keeps the tries' accounts.
     * REQUIRED, so no caller can drop them by omission again. */
    poolEvidence: PoolAttemptEvidence,
    retained?: { telemetry?: ReturnType<typeof createAttemptTelemetry> },
  ): Promise<CandidateRun> {
    const adapter = routed.adapter;
    const knobs = routeSpecKnobs(routed, contract, modelHint, effortHint);
    // Isolated scoped-home sessions are never retained after disposal.
    const inPlaceEnvelope = envelope.worktree_path === envelope.repo_root;
    const directory = envelope.workspace_kind === "directory";
    const writable = isMutatingAccess(access);
    let directoryCapture: Awaited<ReturnType<typeof captureDirectoryCandidate>> = {};
    const captureDirectory = async (final = false) =>
      (directoryCapture = await captureDirectoryCandidate({
        manager: wsm,
        envelope,
        artifactRoot: join(paths.attemptsDir, attemptId),
        observedPaths: [...observedPaths],
        retainContent: final,
        ...(final ? { holder: { runId: paths.runId, runDir: paths.root } } : {}),
      }));
    const sessionFields = runInput
      ? await this.sessionSpecFields(
          runInput,
          adapter.id,
          knobs.model,
          log,
          routed.authRouteEstimate,
          routed.quotaAdmission,
        )
      : undefined;
    // A delegated thread's in-place lane home is keyed by the RESOLVED account.
    selectLaneHome(
      harnessHome,
      sessionFields?.credential_profile?.profile_id ?? runInput?.credentialProfileId ?? null,
    );
    const processingAdmission = processingAdmissionForLease(
      ledger,
      processingLease.lease,
      adapter.id,
      attemptId,
      processingLease.onDenied,
    );
    const capturedProcessing = {
      model_hint: knobs.model,
      effort_hint: knobs.effort,
      processing_preference: contract.processing_preference,
      processing: knobs.processing?.receipt,
      processing_cost_basis: knobs.processing?.costBasis,
      processing_allow_paid: knobs.processingAllowPaid,
      prompt_cache_ttl: knobs.promptCacheTtl,
    };
    const laneContinuity = runInput
      ? await this.resolveContinuity(
          runInput,
          adapter.id,
          sessionFields?.credential_profile?.profile_id ?? runInput.credentialProfileId ?? null,
          inPlaceEnvelope && !!sessionFields?.resume_session_id,
          sessionFields!,
          store,
          paths,
          envelope.repo_root,
          log,
          capturedProcessing,
          processingAdmission,
          () => ledger.markPhysicalDispatchStarted(processingLease.lease.lease_id),
          routed,
        )
      : null;
    const artifactRelativeDir = routed.browserRequirement.effective
      ? (wsm.ensureArtifactDirectory(envelope), wsm.ownedArtifactRelativeDirectory(envelope))
      : null;
    if (routed.browserRequirement.effective && artifactRelativeDir === null) {
      throw new Error("browser artifact ownership marker was not persisted");
    }
    // The run's scope marker rides every spec env (plus the host facts when the
    // HOME is scoped), added AFTER the lane/profile home so that patch is kept.
    const scopedEnv = scopedSpecEnv(runInput?.runScopeMarker, harnessHome.env);
    let spec = HarnessRunSpec.parse({
      session_id: newId("ses"),
      intent,
      // Engine-derived read-only prompt constraints: protected/auto-protected
      // paths PLUS the exact typed gate argv the run will execute (QA-022 FIX B).
      prompt: promptWithEngineConstraints(
        // The child is told that Claudexor adds no outer OS boundary (disclosure 2 of 3)
        // and which explicit service directories it may write besides its tree.
        [
          ledBy(laneContinuity, prompt),
          outerBoundaryNotice(harnessHome, routed.auxiliaryWritableRoots),
          await directoryPreparationNotice(envelope, attemptId, log),
          laneContinuity?.pointerLine,
          continuationPointer,
        ]
          .filter((s): s is string => typeof s === "string" && s.length > 0)
          .join("\n\n"),
        contract.constraints.protected_paths,
        contract.constraints.auto_protected_paths,
        contract.constraints.protected_path_approvals,
        contract.tests.commands,
      ),
      attachments: runInput?.attachments ?? [],
      browser: this.requestRequirements.browserSpec(
        routed.browserRequirement,
        // Browser-MCP screenshots land in this envelope's marker-bound child
        // below the shared root. Only that child is excluded/collected/cleaned.
        artifactRelativeDir === null
          ? ""
          : join(envelope.worktree_path, artifactRelativeDir, CLAUDEXOR_BROWSER_ARTIFACT_SUBDIR),
      ),
      extra_mcp_servers: delegationBeltFor(runInput, intent, routed, contract.budget.paid_budget),
      cwd: envelope.worktree_path,
      input_file_dir: paths.contextDir,
      access: routed.adapterAccess,
      // Writable lanes only: routing admitted this list for this exact lane.
      auxiliary_writable_roots: routed.auxiliaryWritableRoots,
      ...this.harnessSpecKnobs(contract, knobs, intent),
      env_inheritance: envInheritance(this.config(contract.repo.root)),
      ...(sessionFields
        ? {
            auth_preference: sessionFields.auth_preference,
            credential_profile: sessionFields.credential_profile,
          }
        : {}),
      ...(inPlaceEnvelope && sessionFields?.resume_session_id
        ? { resume_session_id: sessionFields.resume_session_id }
        : {}),
      ...(scopedEnv ? { env: scopedEnv } : {}),
      stream_deltas: streamDeltas,
    });
    if (runInput) this.credentials.stampProfileSelection(spec, runInput, adapter.id);
    // #147: bound to the project's context config; each try's dispatch sizes its own
    // packet for THIS request from the catalog read the gate makes for that try.
    const { context } = this.projectConfig(contract.repo.root);
    const rawLane = new RawPatchLane(routed.implementationTransport, envelope, context);
    const { dispatch } = rawLane;
    bindProcessingAdmission(
      spec,
      ledger,
      processingLease.lease,
      adapter.id,
      attemptId,
      processingLease.onDenied,
      processingAdmission,
    );
    // Profile-less processing keeps its existing route estimate. Named rows
    // receive their own verification at the shared physical-dispatch gate.
    spec.extra["routeBillingKnowledge"] = (actual: HarnessRunSpec) =>
      actual.credential_profile
        ? "unknown"
        : this.routeBillingKnowledge(
            runInput ?? ({ repoRoot: contract.repo.root } as RunInput),
            adapter.id,
          );
    if (interaction) spec.extra["interactionChannel"] = interaction;
    const workEnvelope = this.workReportEnvelopeFor(routed, contract, Boolean(interaction));
    const workReportMode: WorkReportEnvelopeMode = applyWorkEnvelope(spec, workEnvelope);
    const inactivityMs = harnessInactivityTimeoutMs(this.config(contract.repo.root));

    // Named once: the attempt record, the CandidateRun and the terminal gate all
    // read the SAME applied facts rather than three re-derivations. Derived
    // from the LIVE spec, so a W5.4 failover that rotates the credential
    // mid-attempt is re-recorded at the point it becomes true — the receipt
    // must name the profile that ran, never the one the request asked for.
    const appliedNow = () =>
      appliedAttemptFacts(
        followSpecHome(harnessHome, spec, runInput?.credentialProfileId ?? null, adapter),
        spec.access,
        spec.credential_profile?.profile_id ?? runInput?.credentialProfileId ?? null,
      );
    let applied = appliedNow();
    const attemptStartedMs = Date.now();
    const budgetSignalState = { quotaPressureDisclosed: false };
    let cost = 0;
    let costEstimated = false;
    let harnessErrored = false;
    let streamBudgetDenied = false;
    let processingRefusal: DispatchRefusal | null = null;
    let poolExhausted: Error | null = null; // A5: typed pool-exhausted refusal
    const deltaFlood = { count: 0, disclosed: false }; // W-C4 per-attempt delta budget
    // QA-024: emit the belt-failure disclosure event at most once per attempt.
    let beltFailureDisclosed = false;
    const errors: string[] = [];
    let answer = new AnswerAssembly();
    let currentCapture: Awaited<ReturnType<WorkspaceManager["captureDiff"]>> | undefined;
    const retryPolicy = transientRetryPolicy(this.config(contract.repo.root));
    // QA-024: the delegation belt is the ONLY engine-owned extra MCP server
    // injected into an agent lane (the browser MCP rides its own field), so its
    // presence in the spec marks the belt requested-and-injected for THIS
    // attempt. A mixed pool leaves it off lanes that cannot host it, so this is
    // per-attempt truth, not the run-wide --delegate flag.
    const beltServerName = spec.extra_mcp_servers?.[0]?.name ?? null;
    // QA-040: the browser MCP is injected under the fixed `browser` namespace
    // (codex `mcp_servers.browser.*`, claude `mcp__browser__*`). Its presence in
    // the spec marks the browser armed for THIS attempt — the telemetry fold
    // then recognizes browser tool calls as trusted live-web evidence.
    const browserServerName = spec.browser ? "browser" : null;
    const telemetry = createAttemptTelemetry(
      knobs.webPolicy,
      contract.external_context.web_required,
      effectiveWebMode ?? knobs.webPolicy,
      [routed.browserRequirement, routed.denyRequirement, routed.delegationRequirement],
      knobs.model,
      beltServerName,
      browserServerName,
    );
    if (retained) retained.telemetry = telemetry;
    let activeSessionId = spec.session_id;
    const live = liveAttempt(runInput, routed, paths, contract, attemptId, () => activeSessionId);
    const onAbort = () => void adapter.cancel?.(activeSessionId)?.catch(() => {});
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    let continuity: InRunContinuity;
    ({ continuity, spec } = await openContinuity(
      this.continuityDeps(adapter, routed, contract, attemptId, paths, runInput, log, {
        envelope,
        harnessHome,
        workOrder: prompt,
        firstPrompt: spec.prompt,
        poolEvidence,
        later: continuationPointer ? "checkpoint" : undefined, // repair/synthesis never re-plan
        explicitModel: modelHint !== undefined,
      }),
      { spec, continuation: runInput?.continuation, store, telemetry },
    ));
    try {
      for (let nativeTry = 0; !signal?.aborted; nativeTry += 1) {
        currentCapture = undefined;
        // A3 per-try isolation: no output, progress marker or model proof crosses tries.
        if (nativeTry > 0) {
          answer = new AnswerAssembly();
          beginNativeRetry(telemetry);
        }
        const clearFileBackedContext = stageFileBackedContext(
          envelope.worktree_path,
          fileBackedContext,
        );
        const runSpec =
          nativeTry === 0
            ? spec
            : HarnessRunSpec.parse({ ...spec, session_id: newId("ses"), extra: { ...spec.extra } });
        // The watchdog aborts only this try; run cancellation also prevents successors.
        const attemptAbort = new AbortController();
        runSpec.extra["abortSignal"] = signal
          ? AbortSignal.any([signal, attemptAbort.signal])
          : attemptAbort.signal;
        activeSessionId = runSpec.session_id;
        // #363: bound before the spawn — a credential change mid-try voids it.
        const refusal = continuity.beginTry(runSpec, nativeTry, attemptAbort);
        const transientStart = telemetry.transientFailures.length;
        const rateLimitStart = telemetry.rateLimits.length;
        rawLane.beginTry();
        try {
          const pacing = { waiting: false, version: 0 };
          const watched = withInactivityWatchdog(
            runModelGovernedRoute(routed, runSpec, {
              ...dispatch,
              fallbackFrom: knobs.fallbackFrom,
              onHandoff: modelHandoff(telemetry),
            }),
            {
              timeoutMs: inactivityMs,
              countsAsProgress: countsAsAgentProgress,
              onTimeout: () => {
                attemptAbort.abort();
                void adapter.cancel?.(activeSessionId)?.catch(() => {});
              },
              // The user and journal can wait silently until resolution, deadline or shutdown.
              ...laneSuspension(pacing, interaction),
              stopSignal: signal, // after Stop: drained events are recorded, never used
            },
          );
          for await (const ev of pacedByAppends(watched, [paths.eventsPath], pacing)) {
            const stopped = signal?.aborted === true;
            if (!stopped) rawLane.observe(ev);
            if (ev.type === "patch_produced") continue;
            if (directory) observeDirectoryPaths(observedPaths, ev, envelope.worktree_path); // even after Stop
            const capped = dropDeltaPastBudget(
              ev,
              deltaFlood,
              Orchestrator.MAX_DELTAS_PER_ATTEMPT,
              (t, p) => log?.emit(t, p),
              adapter.id,
              attemptId,
            );
            const display = !stopped && !capped && ev.payload?.["buffered"] !== true;
            log?.emit(
              "harness.event",
              harnessEventPayload(adapter.id, attemptId, ev, stopped),
              display,
            );
            if (display && !signal?.aborted) safeInvoke(onHarnessEvent, ev);
            observeAttemptTelemetry(telemetry, ev, signal?.aborted);
            if (signal?.aborted) continue;
            observeAuthSwitch(log, adapter.id, attemptId, ev);
            const mismatch = continuity.observe(ev, runSpec, telemetry.outputMarkers);
            if (mismatch) {
              harnessErrored = true;
              errors.push(mismatch);
              break;
            }
            if (inPlaceEnvelope && continuity.mayPublishSession)
              observeNativeSessionEvent(runInput, adapter.id, ev);
            // QA-024: the injected delegation belt's MCP server reported a
            // terminal startup failure. Disclose it ONCE while live; recoverable
            // exact tool-result failures are evaluated at attempt finalization.
            // The terminal outcome axis (delegationBeltUnavailable) reflects it
            // too; this event makes the failure visible while the run is live.
            if (
              telemetry.delegationBelt.requested &&
              telemetry.delegationBelt.failed &&
              !beltFailureDisclosed
            ) {
              beltFailureDisclosed = true;
              log?.emit("delegation.belt.unavailable", {
                attempt_id: attemptId,
                harness_id: adapter.id,
                server_name: telemetry.delegationBelt.serverName,
                reason: "mcp_server_failed_to_start",
              });
            }
            emitPlanProgress((t, p) => log?.emit(t, p), adapter.id, attemptId, ev);
            if (ev.type === "usage") {
              const usage = processAttemptUsage({
                event: ev,
                telemetry,
                harnessId: adapter.id,
                attemptId,
                cost,
                costEstimated,
                emit: (type, payload) => log?.emit(type, payload),
                budgetGuard,
                cancel: () => void adapter.cancel?.(runSpec.session_id)?.catch(() => {}),
              });
              cost = usage.cost;
              costEstimated = usage.costEstimated;
              if (usage.hardCapReached) {
                harnessErrored = streamBudgetDenied = true;
                errors.push("budget hard cap reached mid-attempt; stream aborted");
                break;
              }
            }
            if (ev.type === "error") {
              harnessErrored = true;
              errors.push(redactSecrets(ev.error ?? ev.text ?? "harness emitted error"));
            }
            // Capture assistant prose so an answer-only turn (no file changes) still
            // has an honest output artifact; a TYPED final message wins verbatim.
            answer.observe(ev);
            // Observe ALL budget/quota signals (one codex usage event carries
            // BOTH spend and quota); pressure disclosed once per attempt.
            observeBudgetSignals(ledger, log, adapter.id, attemptId, ev, budgetSignalState);
            this.deps.quotaEventSink?.(adapter.id, ev);
          }
          await rawLane.settle(harnessErrored);
        } catch (err) {
          // A throwing adapter must not lose the cost already streamed: record the
          // error here and let the caller settle the REAL accumulated spend. #31:
          // classify the throw (watchdog timeout vs process crash) so the retry
          // gate and required-actions read a typed category, not a bare boolean.
          harnessErrored = true;
          errors.push(safeErrorMessage(err));
          if (isDispatchRefusal(err)) {
            processingRefusal = err; // an account-scoped one may still move on below
            if (!familyAccount.recordAccountRefusal(telemetry, err)) break;
          } else if (!rawLane.refused(err) && !recordAdapterThrow(telemetry, err)) break;
        } finally {
          clearFileBackedContext();
        }

        const newTransients = telemetry.transientFailures.slice(transientStart);
        // #31: the centralized retry gate reads the classified `retryable` verdict.
        const sawRetryable = newTransients.some((f) => f.retryable);
        const sawTypedLimit = telemetry.rateLimits.length > rateLimitStart;
        const tryFacts = {
          harnessErrored,
          originalError: errors[0],
          budgetStopped: streamBudgetDenied,
          aborted: signal?.aborted === true,
          requestRefused: Boolean(telemetry.requestRefusal),
          newTransients,
          markers: telemetry.outputMarkers,
        };
        // Its account row first: an infrastructure failure below never erases it.
        continuity.settleTry(tryFacts);
        if (directory) await captureDirectory();
        currentCapture = directory
          ? undefined
          : await secretDiff.captureCandidateDiff(wsm, envelope, paths.root);
        const currentDiff = secretDiff.capturedDiff(currentCapture);
        const workspaceUnchanged = directory
          ? !writable || directoryCapture.files?.noChanges === true
          : secretDiff.captureUnchanged(currentCapture);
        const deliverableEmpty = workspaceUnchanged && answer.text().length === 0;
        const delivered = !harnessErrored && !deliverableEmpty && !signal?.aborted;
        this.credentials.noteTryServed(refusal, telemetry.outputMarkers, delivered);
        const verdict = await continuity.afterTry({
          ...tryFacts,
          // A refused patch is its account row above, but no retry or rotation repairs it.
          requestRefused: tryFacts.requestRefused || rawLane.refusal !== null,
          // A cancel or deadline that landed during capture still stops the
          // attempt; the try's own facts above stay its evidence.
          stopped: signal?.aborted === true,
          runSpec,
          nativeTry,
          sawTypedLimit,
          sawRetryable,
          answer,
          rawDeliverableEmpty: deliverableEmpty,
          workspaceDiffNonEmpty: !workspaceUnchanged,
          ...(currentDiff === undefined ? {} : { currentDiff }),
          ...(writable ? { workspaceIdentity: secretDiff.capturedIdentity(currentCapture) } : {}),
          lastLimit: telemetry.rateLimits.at(-1) ?? null,
          refusal,
          telemetry,
        });
        if (verdict.kind === "terminal") {
          poolExhausted = verdict.error;
          errors.push(safeErrorMessage(poolExhausted));
          break;
        }
        if (verdict.kind === "break") break;
        spec = verdict.spec;
        // The next try is judged by its own dispatch, not this account's refusal.
        processingRefusal = null;
        applied = appliedNow();
        errors.length = 0;
        harnessErrored = false;
        await sleep(verdict.delayMs);
      }
    } finally {
      live.release();
      signal?.removeEventListener("abort", onAbort);
    }
    // A pool-exhausted terminal is rotation's verdict, not the transient
    // machinery's, and a stopped run exhausted no retries: no
    // `route.transient.exhausted` rides along with either.
    if (
      harnessErrored &&
      !poolExhausted &&
      !processingRefusal &&
      !rawLane.refusal &&
      !telemetry.requestRefusal &&
      !signal?.aborted
    ) {
      emitTransientExhausted(
        (t, p) => log?.emit(t, p),
        adapter.id,
        attemptId,
        telemetry,
        retryPolicy.maxRetries,
      );
    }
    const attemptStreamEndedMs = Date.now();
    if (webUnsatisfied(telemetry)) {
      errors.push(webEvidenceFailure(telemetry.web));
    }
    // D-16: answer.md persists only the deliverable. A3: an errored attempt
    // with no typed final contributes no answer material (acceptedTryOutput).
    const unwrapped = unwrapAttemptAnswer(
      acceptedTryOutput(answer, harnessErrored),
      harnessErrored && !answer.hasFinal(),
      workReportMode,
      { sideToolReport: telemetry.sideToolWorkReport ?? undefined },
    );
    const answerText = unwrapped.deliverable.trim().length > 0 ? unwrapped.deliverable : undefined;
    if (directory) await captureDirectory(true);
    const captured: secretDiff.CandidateCapture = directory
      ? { diff: "", captureRefusal: directoryCapture.refusal }
      : await secretDiff.captureCandidateWorkspace({
          ...{ wsm, envelope, inPlace: inPlaceEnvelope, contract },
          holder: { runId: paths.runId, runDir: paths.root },
          incompleteCapture: currentCapture?.captureIncomplete ? currentCapture : undefined,
        });
    const { captureRefusal } = captured;
    const deliverableEvidence =
      secretDiff.hasCandidateChanges(captured) ||
      Boolean(answerText) ||
      directoryHasOutput(directoryCapture.files);
    // Cancelled attempts skip gates: running a 600s-per-gate suite delays the ack
    // and burns compute on a result nobody will adopt. Diff/attempt.yaml
    // still land, so partial work stays inspectable.
    const gateSignalAborted = signal?.aborted === true || captureRefusal !== undefined;
    if (!gateSignalAborted) {
      log?.emit("gate.started", {
        attempt_id: attemptId,
        gates: gateSpecsFromContract(contract).length,
      });
    }
    const gates = gateSignalAborted
      ? []
      : await runGates(gateSpecsFromContract(contract, runInput?.runScopeMarker), {
          cwd: envelope.worktree_path,
          env: wsm.envFor(envelope),
          signal,
        });
    if (!gateSignalAborted) {
      log?.emit("gate.completed", {
        attempt_id: attemptId,
        gates: gates.map((g) => ({
          id: g.id,
          status: g.status,
          exit_code: g.exit_code,
          duration_ms: g.duration_ms,
          stdout_tail: g.stdout_tail,
          stderr_tail: g.stderr_tail,
          output_truncated: g.output_truncated,
        })),
        passed: gatesPassed(gates),
      });
    }
    const webBlocked = webUnsatisfied(telemetry);
    // A descriptor that was injected and then reported failed is past the
    // pre-start degradation boundary. Hard-fail this attempt; never continue as
    // ordinary Agent or let a native vendor subagent masquerade as belt work.
    const delegationError = delegateFailure.delegationFailureError(telemetry);
    if (delegationError) {
      harnessErrored = true;
      errors.push(delegationError);
    }
    // D-16 unified finalizer: fold the WorkReport / context signals into the
    // deliverable + work_state. A broken contract on a constrained route
    // elevates harnessErrored (never a prose success).
    const finalized = finalizeAttempt({
      deliverableEvidence,
      harnessErrored,
      workReport: unwrapped.workReport,
      workReportSource: unwrapped.source,
      workReportViolation: unwrapped.contractViolation,
      workReportUnverified: unwrapped.unverified ?? null,
      interruption: attemptInterruption(telemetry),
    });
    harnessErrored = finalized.harnessErrored;
    if (finalized.outcomeClass === "contract_failure" && unwrapped.contractViolation)
      errors.push(`work_report contract: ${unwrapped.contractViolation}`);
    const deliverablePresent = finalized.deliverablePresent;
    if (captureRefusal) errors.push(captureRefusal.detail);
    const errored = harnessErrored || webBlocked || captureRefusal !== undefined;
    const resumable = await continuity.finish({
      runSpec: spec,
      errored: harnessErrored || webBlocked, // a capture refusal is packaging, not work
      nonSuccess: !gatesPassed(gates),
      aborted: signal?.aborted === true,
      cancelReason: typeof signal?.reason === "string" ? signal.reason : null,
      workState: finalized.workState,
    });
    setAttemptOutcome(telemetry, {
      captureFailed: captureRefusal !== undefined,
      deliverablePresent,
      gatesPassed: gates.length > 0 ? gatesPassed(gates) : null,
      harnessErrored,
      webRequiredUnsatisfied: webBlocked,
      workState: finalized.workState,
    });
    const attemptDir = join(paths.attemptsDir, attemptId);
    recordCleanAttemptMetrics(globalConfigDir(), adapter.id, {
      costUsd: cost,
      usageCost: telemetry.usageCost,
      streamMs: attemptStreamEndedMs - attemptStartedMs,
      errored,
      aborted: signal?.aborted === true,
      authMode: telemetry.authMode,
    });
    const { produced: producedFiles, omitted: producedOmitted } = await AC.withAttemptFailureCost(
      () =>
        writeCandidateAttemptArtifacts({
          store,
          attemptDir,
          worktreePath: envelope.worktree_path,
          artifactRelativeDir,
          ...secretDiff.attemptPatchInput(captured),
          persistPatch: !directory && captureRefusal === undefined && writable,
          persistProducedMedia: !directory,
          answerText,
          record: {
            attempt_id: attemptId,
            harness_id: adapter.id,
            label,
            cost_usd: cost,
            cost_estimated: costEstimated,
            errored,
            errors: errors.slice(0, 5),
            ...telemetrySummary(telemetry),
            outcome: telemetry.outcome,
            ...secretDiff.attemptDisclosure(captured),
            gates: gates.map((g) => ({ id: g.id, status: g.status })),
            branch: envelope.branch_name,
            ...(directoryCapture.files
              ? {
                  files_manifest: directoryCapture.files.manifestPath,
                  manifest_sha256: directoryCapture.files.manifestSha256,
                  source_root: directoryCapture.files.manifest.sourceRoot,
                  execution_root: envelope.worktree_path,
                  no_changes: directoryCapture.files.noChanges,
                }
              : {}),
            // Applied facts, not promises: historical proofs stay readable and
            // current delegated runs state deliberate outer-boundary absence.
            // Built by the SAME shape the failure path writes.
            ...applied,
          },
        }),
      {
        totalUsd: cost,
        estimated: costEstimated,
        settlement: attemptUsageCostSettlement(
          cost,
          costEstimated,
          attemptId,
          adapter.id,
          telemetry.authMode,
          telemetry.usageCost,
        ),
      },
    );
    for (const path of producedFiles)
      log?.emit("output.ready", {
        kind: "artifact",
        path: `attempts/${attemptId}/produced/${path}`,
        state: "diagnostic",
      });
    return {
      attemptId,
      harnessId: adapter.id,
      label,
      ...captured,
      ...(directoryCapture.files ? { files: directoryCapture.files } : {}),
      answerText,
      reviewCwd: envelope.worktree_path,
      baseSha: envelope.base_sha ?? undefined,
      producedFiles,
      ...(producedOmitted.length ? { producedOmitted } : {}),
      gates,
      cost,
      errored,
      costEstimated,
      errors: errors.slice(0, 8),
      telemetry,
      // A5: the typed refusal survives NORMAL attempt finalization (no throw).
      ...(telemetry.requestRefusal
        ? { declaredFailure: requestRefusalFailure(telemetry.requestRefusal) }
        : poolExhausted || processingRefusal || rawLane.refusal
          ? {
              declaredFailure: declaredFailure(
                processingRefusal ?? rawLane.refusal ?? poolExhausted,
              ),
            }
          : {}),
      outcomeClass: finalized.outcomeClass,
      applied,
      ...continuity.terminalFacts(resumable, captureRefusal !== undefined),
    };
  }

  private continuityDeps(
    adapter: HarnessAdapter,
    routed: RoutedAdapter,
    contract: ActiveTaskContract,
    attemptId: string,
    paths: RunPaths,
    runInput: RunInput | undefined,
    log: EventLog | undefined,
    lane: Pick<InRunContinuityDeps, "workOrder" | "firstPrompt" | "later" | "explicitModel"> & {
      envelope: WorkspaceEnvelope | null;
      harnessHome: ScopedHarnessHome | null;
      poolEvidence?: PoolAttemptEvidence;
    },
  ): InRunContinuityDeps {
    const repoRoot = contract.repo.root;
    const cwd = lane.envelope?.worktree_path ?? (runInput ? this.execRootOf(runInput) : repoRoot);
    return {
      adapter,
      runId: paths.runId,
      attemptId,
      runDir: paths.root,
      attemptDir: join(paths.attemptsDir, attemptId),
      cwd,
      workspace: continuityWorkspace(lane.envelope, cwd),
      workOrder: lane.workOrder,
      firstPrompt: lane.firstPrompt,
      later: lane.later,
      explicitModel: contract.strict_model === true || lane.explicitModel,
      registry: this.config(repoRoot)?.global.credential_profiles ?? [],
      policy: this.credentials.profilePolicy(repoRoot, adapter.id),
      quotaSnapshots: () => this.deps.quotaSnapshots?.() ?? [],
      retryPolicy: transientRetryPolicy(this.config(repoRoot)),
      pinned: runInput?.credentialProfileId != null, // D-U6: a pin never rotates
      defaultRouteWasVendorNative: routed.authRouteEstimate === "local_session",
      requestedProfileId: runInput?.credentialProfileId ?? null,
      rotationEnabled: runInput !== undefined,
      laneEnvFor: (id) => (runInput ? this.laneHomeEnvFor(runInput, adapter.id, id) : null),
      probeReadyProfiles: (spec, tried) =>
        runInput
          ? this.credentials.readyProfileIdsForRotation(
              runInput,
              adapter.id,
              spec.credential_profile ?? null,
              tried,
              spec.model_hint ?? null,
            )
          : Promise.resolve(new Set<string>()),
      bindRefusal: (spec, producer) =>
        this.credentials.bindPreProgressRefusal(adapter.id, spec, producer),
      rotationObservations: (spec, transients, refusal) =>
        this.credentials.rotationObservations(adapter, spec, transients, refusal),
      emit: (type, payload) => log?.emit(type, payload),
      route: routed,
      poolEvidence: lane.poolEvidence,
      newSessionId: () => newId("ses"),
      thread: runInput?.threadId
        ? {
            threadId: runInput.threadId,
            turnId: runInput.threadContinuity?.turnId ?? null,
            onSessionObserved: runInput.onSessionObserved,
            onContinuityResolved: runInput.onContinuityResolved,
          }
        : null,
    };
  }

  private async runRace(
    input: RunInput,
    mode: ModeKind,
    announce: (a: AnnouncedRunContext) => void,
  ): Promise<OrchestratorResult> {
    const taskId = input.taskId ?? newId("task");
    const runId = input.runId ?? newId("run");
    // Contract validation (trust gates, secret scans) runs BEFORE the run is
    // announced: a refused run must fail the request loudly, not 200 a runId
    // and leave an orphaned run dir without a terminal event.
    const contract = this.buildContract(input, taskId, mode);
    const mutatingRun = isMutatingAccess(contract.access.effective_profile);
    const planBrief = verifiedPlanBrief(input);
    const quotaSnapshots = this.quotaSnapshotPreflight();
    const { store, paths, log, ledger, runContext } = await beginAnnouncedRun(
      {
        input,
        contract,
        quotaSnapshots,
        store: this.artifactStore(input),
        authority: this.deps.delegationBudgetAuthority,
        runId,
        taskId,
        mode,
        phase: "race",
        prompt: input.prompt,
      },
      announce,
    );
    input = withPlanBrief(input, store, paths, log, planBrief);
    // The execution root is the tree the harness mutates: the project itself
    // for in-place threads/ordinary runs, or the thread's persistent worktree
    // for an isolated thread. Config/artifacts/contract stay anchored to
    // repoRoot. Both the WorkspaceManager and the git boundary resolve against
    // this SINGLE root.
    const execRoot = this.execRootOf(input);
    const projectRoot = input.repoRoot;
    const wsm = new WorkspaceManager(execRoot, { projectRoot, runtimeRoot: runRuntimeRoot(input) });
    const anchors = secretDiff.revertAnchors(execRoot, projectRoot);

    await store.writeYamlAsync(join(paths.contextDir, "task.yaml"), contract);
    log.emit("task.contract.created", { task_contract_hash: hashJson(contract) });

    // Write modes need a git boundary for worktree isolation and honest diffs.
    // A non-git project folder is initialized automatically (baseline commit),
    // announced in the timeline — except an implausible root (the user home
    // directory, a filesystem root, or one that cannot be classified), which
    // gets a typed refusal BEFORE any mutation (INV-075). For an isolated
    // thread the execution root is already a git worktree: a no-op there.
    if (mutatingRun && input.workspaceKind !== "directory") {
      const gitPreconditionError = await ensureWriteModeGitBoundary(
        execRoot,
        log,
        store,
        paths,
        runId,
        mode,
        prepSignal(input),
      );
      if (gitPreconditionError) {
        return {
          runId,
          taskId,
          mode,
          lifecycle: "failed",
          facts: makeOutcomeFacts("failed", { reason: gitPreconditionError.reason }),
          winner: null,
          runDir: paths.root,
          summary: gitPreconditionError.message,
          candidates: [],
        };
      }
    }
    // Pre-turn snapshot of the live tree for in-place runs: the revert restore
    // target (server-owned revertInPlace). A snapshot failure must never fail the
    // run — revert is simply unavailable then.
    let preTurnSha: string | null = null;
    if (mutatingRun && input.inPlace === true && input.workspaceKind !== "directory") {
      preTurnSha = await preTurnSnapshot(execRoot, prepSignal(input));
    }

    // ContextPack is LAZY: agent/race candidates explore the live tree
    // themselves inside their envelopes; only the read-only report modes
    // (explore/plan/readonly_audit) build and attach the compact atlas.

    const reviewDir = join(paths.root, "review-evidence");
    if (contract.review_requested !== false)
      writeEvidencePacket(reviewDir, {
        userIntent: input.prompt,
        diff: "(per-candidate diffs are supplied to reviewers individually)\n",
        tests: renderTestsEvidence(contract),
      });

    let adapters: RoutedAdapter[];
    try {
      // Best-of races the whole pool. The `log` is passed so an AUTO pool that
      // drops a lane / clamps width discloses `route.pool.degraded` (QA-043) —
      // the resolver never refills a dropped slot with a duplicate harness.
      adapters = await this.resolveCandidateAdapters(
        input,
        this.candidateIntent(input),
        ledger,
        log,
        undefined,
        runId,
      );
    } catch (err) {
      const message = safeErrorMessage(err);
      writeRoutingFailureTerminal(store, paths, log, {
        runId,
        modeLabel: mode,
        message,
        err,
      });
      return {
        runId,
        taskId,
        mode,
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        winner: null,
        runDir: paths.root,
        summary: message,
        candidates: [],
      };
    }
    activateDelegationParent(
      this.deps.delegationBudgetAuthority,
      input,
      runId,
      ledger,
      adapters,
      log,
    );
    const reviewersOutcome = await this.resolveReviewersWithArtifacts(
      input,
      log,
      store,
      paths,
      runId,
      taskId,
      mode,
    );
    if ("failed" in reviewersOutcome) return reviewersOutcome.failed;
    const reviewers = reviewersOutcome.reviewers;
    const reviewVerified = this.routeVerified(reviewers);

    const reviewEnvelopes: WorkspaceEnvelope[] = [];
    const disposeReviewEnvelopes = async () => {
      const envelopes = reviewEnvelopes.splice(0);
      for (const env of envelopes) await kept.settle(wsm, env, runsBySlot);
    };
    const rawAdoption = new RawAdoption(execRoot, input);
    const candidateAccess = contract.access.effective_profile;

    interface CandidateSlot {
      routed: RoutedAdapter;
      attemptId: string;
      label: string;
      lease: BudgetLease;
    }
    let budgetStopped = false;
    // QA-050: keep the ledger's typed denial so the zero-candidate terminal
    // emits budget remediation (not an empty/auth action list).
    let budgetDenial: BudgetDenial | null = null;
    let softWarned = false;
    const requestedSingleCandidate = adapters.length === 1;
    const kept = custody.forRun(input, requestedSingleCandidate && mutatingRun, runId, paths, log);
    const slots: CandidateSlot[] = [];
    for (let i = 0; i < adapters.length; i++) {
      const routed = adapters[i] as RoutedAdapter;
      const attemptId = `a${String(i + 1).padStart(2, "0")}`;
      const lease = ledger.reserve({
        taskId,
        attemptId,
        intent: this.candidateIntent(input),
        harnessId: routed.adapter.id,
        cost: processingAttemptCostEvidence(
          routed.adapter.id,
          attemptId,
          this.reservationEstimateUsd(input, i > 0),
          this.routeBillingKnowledge(input, routed.adapter.id, routed),
          routed.processing,
        ),
      });
      log.emit("budget.lease.created", {
        granted: lease.granted,
        reason: lease.reason,
        attempt_id: attemptId,
        harness_id: routed.adapter.id,
      });
      if (!lease.granted) {
        // Wave-guard denial stops ADDING slots but must not cancel the ones
        // already granted; only a tripped hard cap stops everything.
        if (lease.denied !== "estimate_headroom") budgetStopped = true;
        budgetDenial ??= {
          code: lease.denied ?? "hard_cap",
          reason: lease.reason ?? "budget lease denied",
          harnessId: routed.adapter.id,
          attemptId,
        };
        break; // do not spawn more paid work
      }
      slots.push({
        routed,
        attemptId,
        label: `Candidate ${LABELS[i] ?? i + 1}`,
        lease: lease.lease!,
      });
    }

    const runsBySlot = new Array<CandidateRun | undefined>(slots.length);
    runContext.attempts = () => runsBySlot.filter((run): run is CandidateRun => run !== undefined);
    // D-16d: one-shot continuation budget shared across the concurrent candidate
    // slots (parity with the read-only chain's single counter). Claimed
    // synchronously (check-then-increment with no await between), so two slots
    // that both exhaust cannot both consume the single continuation.
    let candidateContinuationCount = 0;
    const runSlot = async (slot: CandidateSlot, slotIdx: number): Promise<void> => {
      if (input.signal?.aborted) {
        ledger.cancel(slot.lease.lease_id);
        return;
      }
      // Leases are granted upfront (before spend exists); a worker still
      // re-checks the circuit breaker so queued slots beyond the parallel wave
      // do not start after earlier candidates already blew the hard cap.
      if (budgetStopped || ledger.tier() === "hard") {
        ledger.cancel(slot.lease.lease_id);
        log.emit("budget.lease.created", {
          granted: false,
          reason: "budget exhausted (hard cap reached)",
          attempt_id: slot.attemptId,
          harness_id: slot.routed.adapter.id,
          cancelled_after_grant: true,
        });
        budgetStopped = true;
        return;
      }
      const adapter = slot.routed.adapter;
      // Soft + downgrade breaker (before the hard cap): soft = a one-time
      // warning; downgrade = run this attempt on the per-harness fallback_model
      // (cheaper) instead of hard-killing — gives fallback_model a real job.
      const breakerTier = ledger.tier();
      if (breakerTier === "soft" && !softWarned) {
        softWarned = true;
        log.emit("budget.observation", {
          harness_id: adapter.id,
          attempt_id: slot.attemptId,
          kind: "manual",
          detail: "budget soft cap reached — approaching the run ceiling",
        });
      }
      const downgradeModel =
        breakerTier === "downgrade" && !contract.strict_model
          ? (slot.routed.settings?.fallbackModel ?? null)
          : null;
      if (downgradeModel) {
        log.emit("budget.observation", {
          harness_id: adapter.id,
          attempt_id: slot.attemptId,
          kind: "manual",
          detail: `budget downgrade — switching to fallback model ${downgradeModel}`,
        });
      }
      const knobs = routeSpecKnobs(
        slot.routed,
        contract,
        downgradeModel ?? undefined,
        input.effort,
      );
      const effectiveWeb = this.discloseWebUpgrade(
        log,
        slot.routed,
        knobs.webPolicy,
        slot.attemptId,
      );
      let envelope: WorkspaceEnvelope | undefined;
      // Declared OUTSIDE the try so the catch below can state what the attempt
      // actually ran under, not merely that it stopped — and on which accounts.
      let harnessHome: ScopedHarnessHome | undefined;
      const tried = new PoolAttemptEvidence(adapter.id, slot.attemptId);
      const retained: { telemetry?: ReturnType<typeof createAttemptTelemetry> } = {};
      try {
        envelope = await kept.envelope(wsm, {
          taskId,
          attemptId: slot.attemptId,
          baseRef: contract.repo.base_ref,
          dirtyPolicy: "snapshot",
          accessProfile: candidateAccess,
          workspaceKind: input.workspaceKind,
          scopePaths: input.scopePaths,
          // Direct-workspace singletons run in place. Races and patch-envelope
          // transports stay isolated and adopt through the delivery service.
          inPlace:
            !mutatingRun ||
            (input.inPlace === true &&
              requestedSingleCandidate &&
              slot.routed.implementationTransport !== "git_patch_envelope"),
          signal: prepSignal(input),
          // A continueFrom envelope already owns its record: never overwrite it.
          seedRawRecords: !input.continuation?.adopt && rawAdoption.seedRawRecords,
        });
        harnessHome = this.harnessHomeFor(wsm, envelope, slot.routed, input);
        throwIfCancelled(input.signal); // entering the execution path (not proof of a spawn)
        AC.emitHarnessStarted(log, adapter.id, slot.attemptId, knobs);
        const run = await this.runCandidateInEnvelope(
          slot.routed,
          envelope,
          slot.attemptId,
          slot.label,
          contract,
          input.prompt,
          store,
          paths,
          wsm,
          ledger,
          {
            lease: slot.lease,
            onDenied: (denial) => {
              budgetStopped = true;
              budgetDenial ??= denial;
            },
          },
          candidateAccess,
          input.onHarnessEvent,
          input.signal,
          downgradeModel ?? undefined,
          input.effort,
          this.candidateIntent(input),
          log,
          effectiveWeb,
          interactionChannelFor(
            input,
            log,
            runId,
            taskId,
            slot.attemptId,
            adapter.id,
            slot.routed.supportsInteractive,
          ),
          (streamedUsd) => {
            ledger.updateHold(slot.lease.lease_id, streamedUsd);
            if (ledger.tier() !== "hard") return false;
            budgetStopped = true;
            return true;
          },
          input,
          requestedSingleCandidate, // W-C4 deltas: single-candidate chat lane only (racing = noise x N)
          undefined,
          undefined,
          harnessHome,
          undefined,
          tried,
          retained,
        );
        ledger.settle(
          slot.lease.lease_id,
          attemptUsageCostSettlement(
            run.cost,
            run.costEstimated,
            run.attemptId,
            run.harnessId,
            run.telemetry.authMode,
            run.telemetry.usageCost,
          ),
        );
        log.emit("harness.completed", candidateCompletion(run, input.signal));
        // D-16d one-shot continuation for an ENVELOPED candidate (parity with the
        // read-only loop, which had the ONLY continuation wiring). An eligible
        // terminal context exhaustion (repeated_refill, no completed report) gets
        // ONE fresh-session re-run in the SAME envelope, re-grounded by a
        // mechanical checkpoint packet; the exhausted candidate is superseded ONLY
        // after the continuation completes. In-place candidates are excluded (a
        // fresh session cannot safely resume mutation of the live tree).
        let effectiveRun = run;
        const envInPlace = envelope.worktree_path === envelope.repo_root;
        if (!run.errored && !input.signal?.aborted && candidateContinuationCount === 0) {
          const contDecision = decideContinuation({
            contextExhausted: run.telemetry.contextExhausted,
            contextExhaustedCause: run.telemetry.contextExhaustedCause,
            workStateCompleted: run.telemetry.outcome?.workState?.state === "completed",
            continuationCount: candidateContinuationCount,
            runKind: envInPlace ? "in_place" : "enveloped",
          });
          if (contDecision.eligible) {
            const contAttemptId = `${slot.attemptId}c`;
            const packet = buildContinuationPacket(
              synthesizeContinuationRequest({
                harness: adapter.id,
                profileId: input.credentialProfileId ?? null,
                priorPrompt: input.prompt,
                priorOutput: run.answerText ?? run.diff ?? "",
              }),
            );
            // Reserve the continuation lease BEFORE any disclosure: a denied lease
            // must never emit run.continuation (which claims a continuation
            // launched) and must not consume the one-shot with no attempt. Grant ->
            // claim + disclose + run; refusal -> typed run.continuation.denied.
            const contLease = ledger.reserve({
              taskId,
              attemptId: contAttemptId,
              intent: this.candidateIntent(input),
              harnessId: adapter.id,
              cost: processingAttemptCostEvidence(
                adapter.id,
                contAttemptId,
                this.estimateUsdFloor(input.repoRoot),
                this.routeBillingKnowledge(input, adapter.id, slot.routed),
                slot.routed.processing,
              ),
            });
            if (contLease.granted) {
              candidateContinuationCount += 1; // claim the one-shot only once it launches
              log.emit("run.continuation", {
                from_attempt: run.attemptId,
                cause: run.telemetry.contextExhaustedCause,
                continuation_count: candidateContinuationCount,
                packet_turns: packet.continuity.disclosure.packetTurns,
              });
              const continuationOf = { continuation_of: run.attemptId };
              AC.emitHarnessStarted(log, adapter.id, contAttemptId, knobs, continuationOf);
              const contLeaseId = contLease.lease?.lease_id ?? "";
              const contTried = new PoolAttemptEvidence(adapter.id, contAttemptId);
              try {
                const contRun = await this.runCandidateInEnvelope(
                  slot.routed,
                  envelope,
                  contAttemptId,
                  slot.label,
                  contract,
                  input.prompt,
                  store,
                  paths,
                  wsm,
                  ledger,
                  {
                    lease: contLease.lease!,
                    onDenied: (denial) => {
                      budgetStopped = true;
                      budgetDenial ??= denial;
                    },
                  },
                  candidateAccess,
                  input.onHarnessEvent,
                  input.signal,
                  downgradeModel ?? undefined,
                  input.effort,
                  this.candidateIntent(input),
                  log,
                  effectiveWeb,
                  interactionChannelFor(
                    input,
                    log,
                    runId,
                    taskId,
                    contAttemptId,
                    adapter.id,
                    slot.routed.supportsInteractive,
                  ),
                  (streamedUsd) => {
                    ledger.updateHold(contLeaseId, streamedUsd);
                    if (ledger.tier() !== "hard") return false;
                    budgetStopped = true;
                    return true;
                  },
                  input,
                  requestedSingleCandidate,
                  undefined,
                  packet.pointerLine ?? undefined,
                  harnessHome,
                  undefined,
                  contTried,
                );
                ledger.settle(
                  contLeaseId,
                  attemptUsageCostSettlement(
                    contRun.cost,
                    contRun.costEstimated,
                    contRun.attemptId,
                    contRun.harnessId,
                    contRun.telemetry.authMode,
                    contRun.telemetry.usageCost,
                  ),
                );
                log.emit("harness.completed", candidateCompletion(contRun, input.signal));
                // Supersede the exhausted candidate ONLY after the continuation
                // actually completes cleanly (never over a torn-off/aborted stream).
                if (!contRun.errored && !input.signal?.aborted) effectiveRun = contRun;
                // A refused capture is errored: the original keeps leading, and
                // the copy they share stays kept under the continuation's receipt.
                if (contRun.captureRefusal)
                  effectiveRun.continuationRefusal = {
                    attemptId: contRun.attemptId,
                    refusal: contRun.captureRefusal,
                  };
              } catch (err) {
                ledger.settle(
                  contLeaseId,
                  AC.attemptFailureCost(err, "continuation-error", 0).settlement,
                );
                log.emit("harness.completed", {
                  harness_id: adapter.id,
                  attempt_id: contAttemptId,
                  status: "failed",
                  error: safeErrorMessage(err),
                });
              }
              // Whichever attempt speaks names both attempts' failed tries, in order.
              effectiveRun.poolAttempts = [...(run.poolAttempts ?? []), ...contTried.snapshot()];
            } else {
              ledger.cancel(contLease.lease?.lease_id ?? "");
              log.emit("run.continuation.denied", {
                from_attempt: run.attemptId,
                cause: run.telemetry.contextExhaustedCause,
                reason: contLease.reason ?? contLease.denied ?? "budget lease denied",
              });
            }
          }
        }
        if (!effectiveRun.errored && secretDiff.hasCandidateChanges(effectiveRun))
          await rawAdoption.keep(effectiveRun.attemptId, envelope.worktree_path);
        runsBySlot[slotIdx] = effectiveRun;
        reviewEnvelopes.push(envelope);
        envelope = undefined;
      } catch (err) {
        const stop = { ledger, leaseId: slot.lease.lease_id, log, harnessId: adapter.id };
        if (AC.releaseStoppedPreparation(err, { ...stop, attemptId: slot.attemptId })) return;
        const failureCost = AC.attemptFailureCost(err, "post-stream-error", 0);
        markCandidateFinalizationFailure(retained.telemetry);
        ledger.settle(slot.lease.lease_id, failureCost.settlement);
        const message = safeErrorMessage(err);
        const declared = declaredFailure(err);
        const infraPhase: "workspace" | "harness" =
          envelope === undefined ? "workspace" : "harness";
        const applied = appliedAttemptFacts(
          harnessHome,
          slot.routed.adapterAccess,
          this.credentials.effectiveProfileId(input, adapter.id),
        );
        log.emit(
          "harness.completed",
          AC.failedCompletion(err, message, slot.attemptId, infraPhase, adapter.id),
        );
        await store.writeYamlAsync(
          join(paths.attemptsDir, slot.attemptId, "attempt.yaml"),
          AC.attemptFailureRecord(
            slot.attemptId,
            adapter.id,
            failureCost,
            infraPhase,
            message,
            applied,
          ),
        );
        runsBySlot[slotIdx] = {
          attemptId: slot.attemptId,
          harnessId: adapter.id,
          label: slot.label,
          diff: "",
          gates: [],
          cost: failureCost.totalUsd,
          errored: true,
          costEstimated: failureCost.estimated,
          errors: [message],
          telemetry:
            retained.telemetry ??
            createAttemptTelemetry(
              knobs.webPolicy,
              contract.external_context.web_required,
              effectiveWeb,
              [
                slot.routed.browserRequirement,
                slot.routed.denyRequirement,
                slot.routed.delegationRequirement,
              ],
              knobs.model,
            ),
          infraPhase,
          ...(envelope === undefined && delegateFailure.unpreparedWorkspaceRefusal(err, message)),
          poolAttempts: tried.snapshot(),
          // Keep a TYPED pre-spawn refusal (spent quota window + its reset)
          // alive past this catch; `message` alone would force the terminal to
          // read prose back out.
          ...(declared.code || declared.quotaRefusal ? { declaredFailure: declared } : {}),
          applied,
          // No HOME was decided, so no child started (#648); never read from a record.
          ...(harnessHome === undefined ? { homeUndecided: true as const } : {}),
        };
      } finally {
        if (envelope) await kept.settle(wsm, envelope, runsBySlot); // no leak on create/run error
      }
    };
    await runParallelCandidates(slots, this.deps.runtimeConcurrencyCaps, runSlot);
    const runs: CandidateRun[] = runsBySlot.filter((r): r is CandidateRun => r !== undefined);
    // From here `runs` is the lane's one attempt collection (a synthesis that
    // returns joins it); a synthesis that threw first leaves only its tries.
    let thrownSynthesis: ContinuityTerminalFacts | null = null;
    const history = (): readonly ContinuityTerminalFacts[] =>
      thrownSynthesis ? [...runs, thrownSynthesis] : runs;
    runContext.attempts = history;
    // Fail-closed terminal: a delegated mutating run whose attempts state
    // neither historical proof nor deliberate absence refuses instead of passing.
    assertDelegatedEvidence(input.delegated === true, candidateAccess, runs);
    // One candidate-terminal context for every race terminal below; its
    // telemetry writer reads the live roster, so a later synth attempt counts.
    const raceTerminal = {
      store,
      paths,
      log,
      runId,
      taskId,
      mode,
      ledger,
      runs,
      writeTelemetry: () =>
        this.writeRunTelemetry(
          store,
          paths,
          contract,
          runId,
          taskId,
          mode,
          candidateRoster(runs, input.n === 1 ? input.primaryHarness : undefined),
          null,
        ),
    };
    const cancelledRaceResult = () =>
      cancelledCandidatesResult({
        ...raceTerminal,
        attempts: history(),
        git:
          input.workspaceKind !== "directory"
            ? {
                live:
                  input.inPlace === true &&
                  requestedSingleCandidate &&
                  runs[0]?.reviewCwd === execRoot,
                execRoot,
                projectRoot: input.repoRoot,
                preTurnSha,
                postTurnSha: earlyPostTurnSha,
              }
            : undefined,
        signal: input.signal,
      });

    // Revert divergence fence for the single-candidate in-place path.
    // The candidate mutated the LIVE tree above. Snapshot NOW, before slow
    // review/synthesis/arbitration, or later user edits enter the revert target
    // and a revert can clobber them. The race-adoption path snapshots later.
    // No change, no fence.
    let earlyPostTurnSha: string | null = null;
    if (
      mutatingRun &&
      input.workspaceKind !== "directory" &&
      input.inPlace &&
      requestedSingleCandidate &&
      needsPostTurnFence(runs)
    ) {
      earlyPostTurnSha = await rawAwareSnapshot(execRoot).catch(() => null);
    }

    if (input.signal?.aborted) {
      await disposeReviewEnvelopes();
      return cancelledRaceResult();
    }

    const failedDelegation = delegateFailure.dominantRaceCandidateFailure(runs, input);
    if (failedDelegation) {
      await disposeReviewEnvelopes();
      const failedOutput: Parameters<typeof delegateFailure.persistFailedCandidateOutput>[0] = {
        ...{ store, log, paths, execRoot, preTurnSha, taskId, mode, run: failedDelegation },
        projectRoot: input.repoRoot,
        live:
          input.inPlace === true &&
          input.workspaceKind !== "directory" &&
          failedDelegation.reviewCwd === execRoot,
        postTurnSha: earlyPostTurnSha,
        kind: input.create === true ? "new_repo" : "patch",
      };
      // A live candidate whose capture failed (no Delegate failure) ends in the
      // shared no-working-candidate terminal, as in the isolated race and
      // convergence: a recorded budget denial, a budget terminal the ledger
      // settled (stream hard cap, exact overshoot, unverifiable cash) or a
      // unanimous typed refusal leads, its live receipt carries the same facts,
      // and the capture facts and inspection actions follow. Any other dominant
      // capture failure joins it only under a settled budget terminal.
      if (
        delegateFailure.candidateFailureKind(failedDelegation) === "capture" &&
        (failedOutput.live || ledger.terminal() !== null)
      )
        return failedCandidatesResult({
          ...raceTerminal,
          budgetDenial,
          ...(mutatingRun ? { liveCapture: failedOutput } : {}),
        });
      if (mutatingRun) await delegateFailure.persistFailedCandidateOutput(failedOutput);
      const failure = delegateFailure.candidateFailureTerminal(failedDelegation, "race", runs);
      raceTerminal.writeTelemetry();
      return failTerminally(
        log,
        store,
        paths,
        runId,
        taskId,
        mode,
        failure.phase,
        failure.error,
        ledger.spend(),
        { ...failure.metadata, attempts: runs },
      );
    }

    if (runs.length === 0)
      return emptyCandidateResult({
        ledger,
        budgetStopped,
        budgetDenial,
        mode,
        store,
        paths,
        log,
        runId,
        taskId,
      });

    // Reviewers, synthesis, and arbitration only ever see candidates WITH
    // work (a real diff or a completed stream). Attempts that died before
    // producing anything are corpses: reviewing "(empty diff)" spends real
    // reviewer money on nothing and buries the root cause behind an
    // arbitration scoring string.
    const workingRuns = partitionCandidates(runs).working;
    if (workingRuns.length === 0) {
      await disposeReviewEnvelopes();
      return failedCandidatesResult({ ...raceTerminal, budgetDenial });
    }

    // QA-025: only announce that review STARTED when the panel will actually
    // run. A candidate that changed no files is skipped inside reviewRuns; a
    // start event before that check falsely claims a paid review began (and its
    // `review_verified` payload was the PRELIMINARY route-family count, not any
    // real verification). Compute the reviewable set first and emit a typed
    // `review.skipped` when nothing is reviewable, so every start has a matching
    // terminal and the no-diff path records `not_run` consistently.
    const reviewableRuns = workingRuns.filter((r) => secretDiff.hasCandidateChanges(r));
    const configuredFamilies = new Set(reviewers.map((r) => r.providerFamily)).size;
    if (reviewableRuns.length === 0 || reviewers.length === 0) {
      log.emit("review.skipped", {
        reason:
          contract.review_requested === false
            ? "not_requested"
            : reviewers.length === 0
              ? "no_reviewers"
              : "no_changes",
        reviewable_candidates: reviewableRuns.length,
        configured_reviewers: reviewers.length,
        configured_provider_families: configuredFamilies,
      });
    } else {
      log.emit("review.started", {
        reviewers: reviewers.length,
        reviewable_candidates: reviewableRuns.length,
        configured_provider_families: configuredFamilies,
        cross_family_route_eligible: reviewVerified,
      });
    }
    let evidences: CandidateEvidence[];
    try {
      // reviewRuns internally SKIPS the paid reviewer call for empty-diff
      // candidates (a trivial greeting in agent mode no longer burns two reviewers on
      // "(empty diff)"). Candidates still flow through arbitration/gates so the
      // no_op/answer outcome and gate failures are unchanged.
      evidences = await this.reviewRuns(
        workingRuns,
        reviewers,
        reviewVerified,
        reviewDir,
        input.repoRoot,
        contract,
        store,
        paths,
        log,
        ledger,
        taskId,
        input.signal,
        this.reservationEstimateUsd(input),
        false,
        input.runScopeMarker,
      );
    } catch (err) {
      // Review failures end TERMINALLY with artifacts and leak no candidate worktree.
      await disposeReviewEnvelopes();
      return failAfterCandidates(raceTerminal, "review", err);
    }
    if (input.signal?.aborted) {
      await disposeReviewEnvelopes();
      return cancelledRaceResult();
    }

    // Synthesis, if worthwhile: a NEW re-checked candidate; workspaces stay until it ends (#535).
    const synth = mutatingRun
      ? decideSynthesis(evidences, input.synthesis ?? "auto")
      : {
          synthesize: false,
          reason: "readonly access has no write-backed synthesis lifecycle",
          sources: evidences.map((evidence) => evidence.attemptId),
        };
    try {
      await store.writeYamlAsync(join(paths.arbitrationDir, "synthesis.yaml"), synth);
      log.emit("synthesis.started", { synthesize: synth.synthesize, reason: synth.reason });
      if (synth.synthesize && !budgetStopped) {
        const synthRouted = adapters[0] as RoutedAdapter;
        const lease = ledger.reserve({
          taskId,
          attemptId: "synth",
          intent: "synthesize",
          harnessId: synthRouted.adapter.id,
          cost: processingAttemptCostEvidence(
            synthRouted.adapter.id,
            "synth",
            this.reservationEstimateUsd(input),
            this.routeBillingKnowledge(input, synthRouted.adapter.id, synthRouted),
            synthRouted.processing,
          ),
        });
        if (lease.granted) {
          let envelope: WorkspaceEnvelope | undefined;
          const synthTried = new PoolAttemptEvidence(synthRouted.adapter.id, "synth");
          let disposeSaved: (() => Promise<void>) | undefined;
          try {
            const plan = buildSynthesisPlan(evidences);
            const saved = await savedForSynthesis(workingRuns, paths.root, contract.repo.root);
            disposeSaved = saved.dispose;
            const synthesisInput = buildFileBackedSynthesisInput({
              instructions: plan.instructions,
              findings: plan.fixFindings,
              candidates: saved.candidates,
            });
            const synthAdapter = synthRouted.adapter;
            // Disclose against the PER-ROUTE policy (per-harness web defaults
            // included), exactly like the candidate slots do.
            const synthKnobs = routeSpecKnobs(synthRouted, contract, undefined, input.effort);
            const effectiveWeb = this.discloseWebUpgrade(
              log,
              synthRouted,
              synthKnobs.webPolicy,
              "synth",
            );
            envelope = await wsm.create({
              taskId,
              attemptId: "synth",
              baseRef: contract.repo.base_ref,
              dirtyPolicy: "snapshot",
              accessProfile: candidateAccess,
              workspaceKind: input.workspaceKind,
              scopePaths: input.scopePaths,
              signal: prepSignal(input),
              seedRawRecords: rawAdoption.seedRawRecords,
            });
            const synthHome = this.harnessHomeFor(wsm, envelope, synthRouted, input);
            throwIfCancelled(input.signal);
            const run = await this.runCandidateInEnvelope(
              synthRouted,
              envelope,
              "synth",
              "Synthesis",
              contract,
              synthesisInput.prompt,
              store,
              paths,
              wsm,
              ledger,
              {
                lease: lease.lease!,
                onDenied: (denial) => {
                  budgetStopped = true;
                  budgetDenial ??= denial;
                },
              },
              candidateAccess,
              input.onHarnessEvent,
              input.signal,
              undefined,
              input.effort,
              "synthesize",
              log,
              effectiveWeb,
              interactionChannelFor(
                input,
                log,
                runId,
                taskId,
                "synth",
                synthAdapter.id,
                synthRouted.supportsInteractive,
              ),
              undefined,
              input,
              false,
              synthesisInput.content,
              undefined,
              synthHome,
              undefined,
              synthTried,
            );
            ledger.settle(
              lease.lease?.lease_id ?? "",
              attemptUsageCostSettlement(
                run.cost,
                run.costEstimated,
                run.attemptId,
                run.harnessId,
                run.telemetry.authMode,
                run.telemetry.usageCost,
              ),
            );
            if (!run.errored && secretDiff.hasCandidateChanges(run))
              await rawAdoption.keep(run.attemptId, envelope.worktree_path);
            reviewEnvelopes.push(envelope);
            envelope = undefined;
            // D-16 r8: only a WORKING synth is reviewed/adopted (same veto owner
            // as the race lane); `runs` still records it for telemetry.
            runs.push(run);
            try {
              if (isWorkingCandidate(run)) {
                const synthEvidence = await this.reviewRuns(
                  [run],
                  reviewers,
                  reviewVerified,
                  reviewDir,
                  input.repoRoot,
                  contract,
                  store,
                  paths,
                  log,
                  ledger,
                  taskId,
                  input.signal,
                  this.reservationEstimateUsd(input),
                  false,
                  input.runScopeMarker,
                );
                evidences.push(...synthEvidence);
                workingRuns.push(run);
              }
              if (input.signal?.aborted) {
                return cancelledResult(
                  log,
                  runId,
                  taskId,
                  mode,
                  paths.root,
                  candidateStatuses(runs),
                  raceTerminal.writeTelemetry,
                  ledger.spend(),
                  input.signal,
                  store,
                  undefined,
                  undefined,
                  history(),
                );
              }
            } finally {
              await disposeReviewEnvelopes();
            }
          } catch (err) {
            const leaseId = lease.lease?.lease_id ?? "";
            const stop = { ledger, leaseId, log, harnessId: synthRouted.adapter.id };
            // A stopped preparation released its lease; the earlier candidates stand.
            if (!AC.releaseStoppedPreparation(err, { ...stop, attemptId: "synth" })) {
              // Not yet in `runs`: the run goes on, so its tries' accounts stay in the history.
              const recorded = runs.some((run) => run.attemptId === "synth");
              if (!recorded) thrownSynthesis = { poolAttempts: synthTried.snapshot() };
              ledger.settle(leaseId, AC.attemptFailureCost(err, "synthesis-error").settlement);
              // Handoff clears the envelope before review; a recorded synthesis still ran.
              const phase = envelope || recorded ? "harness" : "workspace";
              log.emit(
                "harness.completed",
                AC.failedCompletion(err, safeErrorMessage(err), "synth", phase),
              );
            }
          } finally {
            await disposeSaved?.();
            if (envelope) await custody.releaseEnvelope(wsm, envelope, log);
          }
        }
      }
    } finally {
      await disposeReviewEnvelopes();
    }
    if (input.signal?.aborted) {
      return cancelledRaceResult();
    }

    let result: ReturnType<typeof arbitrate>;
    try {
      result = arbitrate(evidences, {
        ...arbitrationBudgetOptions(ledger),
        reviewRequested: contract.review_requested,
      });
    } catch (err) {
      // Arbitration throws end terminally with artifacts, never as an orphan.
      return failAfterCandidates({ ...raceTerminal, attempts: history() }, "arbitration", err);
    }
    log.emit("arbitration.completed", {
      winner: result.decision.winner,
      lifecycle: result.decision.facts.lifecycle,
      // QA-028: surface the axis that actually separated the winner from the
      // runner-up (null on an exact tie) so live surfaces can explain the pick.
      ...(result.decision.decisive_axis
        ? { decisive_axis: result.decision.decisive_axis.key }
        : {}),
    });

    // Winner can only be a candidate that actually produced work; corpses are
    // excluded from arbitration upstream and from the fallback here.
    const winnerRun =
      workingRuns.find((r) => r.attemptId === result.decision.winner) ?? workingRuns[0];
    const winnerEvidence = winnerRun
      ? evidences.find((e) => e.attemptId === winnerRun.attemptId)
      : undefined;
    // D9 winner-only NEEDS_HUMAN gate, fail-closed on a winner with no review
    // evidence record (see winnerNeedsHuman).
    const needsHuman = winnerNeedsHuman(winnerRun?.attemptId ?? null, evidences);
    // Run-level review_verified is the WINNER's verification: an
    // empty-diff loser's unverified route must not drag the shipped result's
    // flag false. No winner -> fall back to the all-candidates view.
    const actualReviewVerified = winnerRun
      ? (evidences.find((e) => e.attemptId === winnerRun.attemptId)?.reviewVerified ?? false)
      : evidences.length > 0 && evidences.every((e) => e.reviewVerified);
    let facts: RunOutcomeFacts = result.decision.facts;
    if (winnerRun?.files)
      facts = {
        ...facts,
        noChanges: winnerRun.files.noChanges,
        reason:
          facts.reason === "no_changes" && winnerRun.files.noChanges !== true ? null : facts.reason,
      };
    // A reviewer NEEDS_HUMAN escalation forces the REVIEW axis to blocked (a
    // needs-decision terminal), unless the decision is already applyable-clean.
    if (needsHuman && facts.lifecycle === "succeeded" && facts.review !== "blocked") {
      facts = { ...facts, review: "blocked", reason: facts.reason ?? "review_blocked" };
    }
    // A budget terminal turns a succeeded lifecycle into a failed one (D8): the
    // budget reason IS a RunReason.
    const budgetTerminal = ledger.terminal();
    if (facts.lifecycle === "succeeded" && budgetTerminal) {
      facts = makeOutcomeFacts("failed", {
        reason: budgetTerminal,
        noChanges: facts.noChanges,
        review_requested: contract.review_requested,
      });
    }
    // FinalVerifier blocks adoption until the patch and gates pass on a fresh base.
    let finalVerify: FinalVerifyRecord | null = null;
    let finalVerifyFailed = false;
    let deliveryFailureReason: string | null = null;
    let raceDeliveryReceipt: Awaited<ReturnType<typeof verifyAndDeliver>> | null = null;
    let directoryDeliveryReceipt = false;
    let deliverySpace: ReturnType<typeof delegateFailure.captureCause>;
    const inPlaceWinner = winnerRun?.reviewCwd === execRoot;
    const deferredRaceVerify = input.inPlace === true && !inPlaceWinner;
    if (
      mutatingRun &&
      winnerRun &&
      !inPlaceWinner &&
      !deferredRaceVerify &&
      secretDiff.hasCandidateChanges(winnerRun) &&
      facts.lifecycle === "succeeded" &&
      facts.review !== "blocked" &&
      !input.signal?.aborted
    ) {
      finalVerify = await finalVerifyRun(execRoot, winnerRun, contract, log, input);
      finalVerifyFailed = finalVerifyBlocks(finalVerify);
      if (finalVerifyFailed) facts = { ...facts, checks: "failed", reason: "checks_failed" };
    }
    const needsDec = facts.review === "blocked" || facts.checks === "failed";
    await store.writeYamlAsync(join(paths.arbitrationDir, "decision.yaml"), {
      ...result.decision,
      ...(needsDec
        ? blockedDecisionOverride(result.decision.evidence_facts, facts, finalVerify)
        : { facts }),
      review_verified: actualReviewVerified,
      final_verify: finalVerify,
    });
    await store.writeYamlAsync(join(paths.arbitrationDir, "pairwise.yaml"), result.pairwise);
    const decisionPath = join(paths.arbitrationDir, "decision.yaml");
    // Every attempt's failed tries by the FINAL outcome (delivery below can
    // still fail the checks); a review or check block is not an account failure.
    const racePool = () => terminalPoolAttempts(facts, history());
    if (winnerRun) {
      for (const path of materializeWinnerOutputs({
        attemptDir: join(paths.attemptsDir, winnerRun.attemptId),
        runRoot: paths.root,
        paths: winnerRun.producedFiles ?? [],
      })) {
        log.emit("output.ready", { kind: "artifact", path });
      }
      const winnerAnswer = winnerRun.answerText ?? "";
      if (winnerAnswer.length > 0) {
        await store.writeTextAsync(join(paths.finalDir, "answer.md"), winnerAnswer + "\n");
      }
      if (contract.output_schema) {
        finalizeStructuredOutput({
          store,
          finalDir: paths.finalDir,
          log,
          schema: contract.output_schema,
          answerText: winnerAnswer,
          transportStrictified: true,
        });
      }
      if (mutatingRun && winnerRun.files) {
        let directoryDelivery:
          { applied: boolean; appliedPaths: string[]; alreadyApplied?: boolean } | undefined;
        const directoryAdoptable =
          facts.lifecycle === "succeeded" &&
          reviewAllowsApply(facts) &&
          facts.checks !== "failed" &&
          !workStateVetoes(facts);
        if (input.inPlace === true && !inPlaceWinner && directoryAdoptable) {
          const delivered = await verifyAndDeliverFiles(
            execRoot,
            winnerRun.files!,
            { signal: input.signal },
            gateSpecsFromContract(contract, input.runScopeMarker),
            (freshVerify) =>
              finalVerifyBlocks(freshVerify)
                ? (freshVerify.reason ?? "final verify failed before directory race adoption")
                : null,
            log,
          );
          await store.writeYamlAsync(
            join(paths.finalDir, "delivery_receipt.yaml"),
            savedDirectoryDelivery(winnerRun.files, delivered),
          );
          directoryDeliveryReceipt = true;
          directoryDelivery = delivered;
          finalVerify = delivered.finalVerify;
          if (finalVerifyBlocks(finalVerify)) finalVerifyFailed = true;
          deliverySpace = delegateFailure.deliveryCause(delivered);
          if (!delivered.applied) {
            // What it did: its refusal, the path it stopped at and the paths it wrote.
            deliveryFailureReason =
              deliveryEffectsStatement(delivered) ?? "directory race adoption was refused";
            facts = { ...facts, checks: "failed", reason: "checks_failed" };
          }
          writeRaceDeliveryDecision(store, decisionPath, {
            decision: result.decision,
            facts,
            reviewVerified: actualReviewVerified,
            finalVerify,
            deliveryFailureReason,
            deliveryReceiptPath: "final/delivery_receipt.yaml",
          });
        }
        const publication = { store, paths, taskId, facts, log, delivery: directoryDelivery };
        facts = await publishRunDirectoryCandidate(winnerRun, publication);
      } else if (mutatingRun) {
        const savedPatch = await secretDiff.persistFinalPatch(store, paths.finalDir, winnerRun);
        const patchSha256 = savedPatch.patchSha256;
        const wstats = secretDiff.resultDiffStats(winnerRun);
        const hasDiff = secretDiff.hasCandidateChanges(winnerRun);
        const blockers = winnerEvidence
          ? winnerEvidence.findings.filter((f) => isBlocking(f)).length
          : 0;
        const resultKind = hasDiff ? "patch" : winnerAnswer.length > 0 ? "answer" : "none";
        // Adoption honors the frozen review policy and all independent checks.
        // Unfinished work or a needs-decision terminal remains inspectable.
        const adoptable =
          facts.lifecycle === "succeeded" &&
          reviewAllowsApply(facts) &&
          facts.checks !== "failed" &&
          !workStateVetoes(facts);
        let adopted: boolean | null = null;
        let applyState: "not_applied" | "applied" | "applied_review_blocked" | "reverted" =
          "not_applied";
        let postTurnSha: string | null = null;
        let revertAnchorId: string | null = null;
        if (input.inPlace === true && hasDiff) {
          if (inPlaceWinner) {
            // Already live: the candidate ran in-place and wrote the tree itself.
            adopted = true;
            applyState = adoptable ? "applied" : "applied_review_blocked";
            // The pre-review fence excludes later user edits from the target.
            postTurnSha = earlyPostTurnSha;
          } else if (adoptable) {
            // Protected apply preserves the live tree or reports tree_mutated.
            const { signal } = input;
            const applied = await verifyAndDeliver(
              execRoot,
              secretDiff.deliverableOf(winnerRun),
              { mode: "apply", protectedApply: true, projectRoot, owner: paths.root, signal },
              gateSpecsFromContract(contract, input.runScopeMarker),
              (freshVerify) => {
                finalVerify = freshVerify;
                return finalVerifyBlocks(freshVerify)
                  ? (freshVerify.reason ?? "final verify failed before race adoption")
                  : null;
              },
              log,
            );
            raceDeliveryReceipt = applied;
            await store.writeYamlAsync(join(paths.finalDir, "delivery_receipt.yaml"), applied);
            finalVerify = applied.finalVerify;
            if (applied.applied) {
              adopted = true;
              applyState = "applied";
              log.emit("work_product.adopted", {
                applied: true,
                patch_sha256: patchSha256,
                winner: winnerRun.attemptId,
                ...(await rawAdoption.publish(winnerRun.attemptId)),
              });
              postTurnSha = await rawAwareSnapshot(execRoot).catch(() => null);
              revertAnchorId = await anchors.after(winnerRun, applied);
            } else {
              // A write that could not be taken back stays live and revertable (INV-114).
              adopted = applied.treeMutated === true;
              applyState = adopted ? "applied_review_blocked" : "not_applied";
              if (adopted) revertAnchorId = await anchors.after(winnerRun, applied);
              deliveryFailureReason = applied.detail ?? "race adoption delivery was refused";
              facts = { ...facts, checks: "failed", reason: "checks_failed" };
              if (finalVerifyBlocks(finalVerify)) finalVerifyFailed = true;
              log.emit("work_product.adopted", {
                applied: false,
                patch_sha256: patchSha256,
                detail: redactSecrets(applied.detail ?? "apply failed"),
                tree_mutated: applied.treeMutated,
                ...(adopted ? await rawAdoption.publish(winnerRun.attemptId) : {}),
              });
            }
          }
        }
        writeRaceDeliveryDecision(store, decisionPath, {
          decision: result.decision,
          facts,
          reviewVerified: actualReviewVerified,
          finalVerify,
          deliveryFailureReason,
          deliveryReceiptPath:
            raceDeliveryReceipt || directoryDeliveryReceipt ? "final/delivery_receipt.yaml" : null,
        });
        if (inPlaceWinner && requestedSingleCandidate && adopted === true) {
          revertAnchorId = await anchors.turn(preTurnSha, postTurnSha);
        }
        const capturedNoGitChange = capturedNoGitChangeValue(winnerRun);
        await store.writeYamlAsync(join(paths.finalDir, "work_product.yaml"), {
          id: newId("wp"),
          kind: input.create === true ? "new_repo" : "patch",
          source_task_id: taskId,
          producer_attempt_id: winnerRun.attemptId,
          ...(raceDeliveryReceipt || directoryDeliveryReceipt
            ? { files: { delivery_receipt: "final/delivery_receipt.yaml" } }
            : {}),
          meta: {
            harness_id: winnerRun.harnessId,
            synthesis: synth,
            mode,
            // Artifact-only apply reads the same terminal axes as the daemon (D8).
            lifecycle: facts.lifecycle,
            outcome_facts: facts,
            review_verified: actualReviewVerified,
            budget_stopped: budgetStopped,
            ...{ patch_sha256: patchSha256, ...savedPatch.meta },
            result_kind: resultKind,
            ...(capturedNoGitChange !== null ? { capturedNoGitChange } : {}),
            diffstat: {
              files: wstats.paths.length,
              additions: wstats.additions,
              deletions: wstats.deletions,
            },
            blockers,
            adopted,
            apply_state: applyState,
            pre_turn_sha: preTurnSha,
            post_turn_sha: postTurnSha,
            revert_anchor_id: revertAnchorId,
            execution_root: adopted === true ? execRoot : null,
          },
        });
      }
      await store.writeTextAsync(
        join(paths.finalDir, "summary.md"),
        withPoolAttempts(
          renderSummary(
            runId,
            mode,
            { ...result.decision, facts },
            evidences,
            synth.reason,
            actualReviewVerified,
            delegateFailure.raceSummaryDisclosure(winnerRun, runs),
          ),
          racePool(),
        ),
      );
      // summary.md is a DIAGNOSTIC artifact only (V8/PLAN addendum 2): it no
      // longer carries primary-output authority. A clean applyable success or a
      // winner answer still marks it ready for legacy INV-116 ordering; any
      // other terminal is diagnostic context.
      log.emit("output.ready", {
        kind: "summary",
        path: "final/summary.md",
        state:
          (facts.lifecycle === "succeeded" &&
            reviewAllowsApply(facts) &&
            facts.checks !== "failed" &&
            !workStateVetoes(facts)) ||
          winnerAnswer.length > 0
            ? "ready"
            : "diagnostic",
      });
    }

    this.writeRunTelemetry(
      store,
      paths,
      contract,
      runId,
      taskId,
      mode,
      candidateRoster(runs, input.n === 1 ? input.primaryHarness : undefined),
      result.decision.facts.lifecycle === "succeeded"
        ? result.decision.winner
        : (winnerRun?.attemptId ?? null),
    );

    // A needs-decision terminal (review blocked or checks failed) OR a
    // non-succeeded lifecycle writes a failure record and fires
    // run.blocked/run.failed; a succeeded, non-needs-decision terminal
    // (applyable, no_changes, or not-verified) is an honest completion.
    const needsDecisionTerminal = facts.review === "blocked" || facts.checks === "failed";
    const veto = delegateFailure.workStatePublicationRefused(facts, winnerRun);
    const isFailureTerminal = facts.lifecycle !== "succeeded" || needsDecisionTerminal || veto;
    const decisionBlock = needsHuman || needsDecisionTerminal;
    const statement =
      delegateFailure.terminalLead(facts, winnerRun, finalVerify, deliveryFailureReason) ??
      raceStatement(winnerRun, decisionBlock, result.decision.why_winner);
    const pool = racePool();
    // Beside whichever failure record leads, a source another attempt kept stays named.
    const keptSources = candidateCaptureRefusals(runs).flatMap(secretDiff.captureInspectionActions);
    const record = delegateFailure.recordFor(store, paths, winnerRun, finalVerify, deliverySpace);
    if (deliveryFailureReason && !finalVerifyFailed) {
      const refused = deliveryRefusalFailure(deliveryFailureReason, paths.root, deliverySpace);
      record({
        ...refused,
        safeMessage: withPoolAttempts(refused.safeMessage, pool),
        poolAttempts: pool,
        nextActions: [...refused.nextActions, ...keptSources],
      });
    } else if (finalVerifyFailed) {
      const files = Boolean(winnerRun?.files);
      record(delegateFailure.verificationFailureRecord(finalVerify, files, pool, keptSources));
    } else if (veto) {
      record(delegateFailure.workStatePublicationRecord(facts, winnerRun!, pool, keptSources));
    } else if (isFailureTerminal) {
      // QA-010c: a reviewer-accepted BLOCK/FIX_FIRST (or a failed deterministic
      // gate) that BLOCKS the run is an operator-decision terminal, not an
      // internal engine error. Only a genuinely unexpected non-decision terminal
      // stays `internal`. A review/checks block is `policy` (the acceptance
      // path), phase `review`, and its remedy names the decision, not "retry
      // with a different harness".
      record({
        phase: decisionBlock ? "review" : "arbitration",
        category: decisionBlock
          ? "policy"
          : winnerRun?.errored
            ? "harness_error"
            : isBudgetTerminal(facts.reason)
              ? "budget"
              : "internal",
        harnessId: winnerRun?.errored ? winnerRun.harnessId : undefined,
        attemptId: winnerRun?.errored ? winnerRun.attemptId : undefined,
        safeMessage: withPoolAttempts(
          needsHuman
            ? `review escalated to a human decision: ${result.decision.why_winner}`
            : needsDecisionTerminal
              ? `review blocked before apply: ${result.decision.why_winner}`
              : statement,
          pool,
        ),
        poolAttempts: pool,
        rawDetailRef: winnerRun?.errored
          ? `attempts/${winnerRun.attemptId}/attempt.yaml`
          : undefined,
        runDir: paths.root,
        nextActions: [
          ...(decisionBlock
            ? [
                "Review the blocking findings on the run's turn",
                "Accept the risk to apply this exact patch, or discard the change",
                ...(facts.checks === "failed"
                  ? ["Configure/approve the deterministic test command, then re-run"]
                  : []),
              ]
            : [
                "Open diagnostics",
                "Inspect candidate artifacts",
                "Retry with a narrower prompt or different harness pool",
              ]),
          ...keptSources,
        ],
        ...(decisionBlock ? {} : erroredWinnerFailure(winnerRun, keptSources, facts)),
      });
      if (!winnerRun) {
        await store.writeTextAsync(
          join(paths.finalDir, "summary.md"),
          `# Run ${runId} (${mode})\n\n- Lifecycle: ${facts.lifecycle}${facts.reason ? ` (${facts.reason})` : ""}\n- Phase: arbitration\n\n${withPoolAttempts(result.decision.why_winner, pool)}\n`,
        );
        log.emit("output.ready", {
          kind: "summary",
          path: "final/summary.md",
          state: "diagnostic",
        });
      }
    }

    if (mutatingRun && winnerRun && !winnerRun.captureRefusal) {
      log.emit("work_product.emitted", { winner: result.decision.winner });
    }
    if (!isFailureTerminal) {
      log.emit("run.completed", {
        lifecycle: facts.lifecycle,
        facts,
        reason: facts.reason,
        // A work-state veto is still a block: it keeps the earlier refusals.
        ...(pool.length > 0 ? { pool_attempts: pool } : {}),
        ...resumableTerminal(store, paths, winnerRun ? [winnerRun] : runs, isFailureTerminal),
      });
    } else if (facts.lifecycle === "succeeded") {
      // needsDecision at terminal — the event's phase must agree with
      // failure.yaml (a verify block is phase "verification", not "review").
      log.emit("run.blocked", {
        lifecycle: facts.lifecycle,
        facts,
        pool_attempts: pool,
        ...resumableTerminal(store, paths, veto ? [winnerRun!] : runs, isFailureTerminal && !veto),
        phase:
          deliveryFailureReason && !finalVerifyFailed
            ? "delivery"
            : finalVerifyFailed
              ? "verification"
              : veto
                ? "workspace"
                : "review",
        failure_ref: "final/failure.yaml",
      });
    } else {
      log.emit("run.failed", {
        lifecycle: facts.lifecycle,
        facts,
        reason: facts.reason,
        phase: facts.reason === "capture_refused" && !decisionBlock ? "workspace" : "arbitration",
        pool_attempts: pool,
        failure_ref: "final/failure.yaml",
        ...resumableTerminal(store, paths, runs, isFailureTerminal),
      });
    }

    return {
      runId,
      taskId,
      mode,
      lifecycle: facts.lifecycle,
      facts,
      winner: result.decision.winner,
      runDir: paths.root,
      summary: record.unpublished ?? withPoolAttempts(statement, pool),
      candidates: candidateStatuses(runs),
      decisionPath,
      reviewVerified: actualReviewVerified,
      spendUsd: ledger.spend(),
    };
  }

  private writeRunTelemetry(
    store: ArtifactStore,
    paths: ReturnType<ArtifactStore["runPaths"]>,
    contract: ActiveTaskContract,
    runId: string,
    taskId: string,
    mode: ModeKind,
    attempts: TelemetryAttempt[],
    finalAttemptId: string | null,
    deepScanSynthesis?: DeepScanSynthesis | null,
  ): void {
    // QA-034: attach the routing rationale recorded at pool ordering (if this
    // run computed one), then clear it — telemetry is written once at terminal.
    // It stays synchronous (several callers are synchronous callbacks), labeled (#688).
    const routingRationale = this.routingRationaleByRun.get(runId) ?? null;
    this.routingRationaleByRun.delete(runId);
    measureSync("run.telemetry_write", () =>
      writeRunTelemetryArtifact({
        store,
        finalDir: paths.finalDir,
        contract,
        runId,
        taskId,
        mode,
        attempts,
        finalAttemptId,
        routingRationale,
        deepScanSynthesis: deepScanSynthesis ?? null,
        resolveAuthPreference: (harnessId) =>
          this.authPreferenceForHarness(contract.repo.root, harnessId, contract.auth_preference),
      }),
    );
  }

  /**
   * SINGLE funnel for every reviewer-panel invocation: run it inside a per-review
   * scoped harness HOME (Bible §6) so reviewer scratch state and injected auth
   * routes do not enter the project or ordinary operator HOME. Native
   * Codex/Claude routes deliberately keep their vendor-owned host-user stores;
   * no credential file is copied into the scoped home. Every call site MUST go
   * through here so the non-native scoping cannot drift. Disposed once the
   * panel settles (resolve OR reject).
   */
  private reviewScoped(
    input: Parameters<typeof reviewCandidate>[0],
  ): ReturnType<typeof reviewCandidate> {
    return reviewCandidate({
      ...familyAccount.withReviewerFamilyGate(input, this.deps.quotaSnapshots),
      credentialObserverFactory: this.deps.credentialObserverFactory,
      reviewerTimeoutMs: input.reviewerTimeoutMs ?? reviewerTimeoutMs(this.config(input.cwd)),
      transientRetryPolicy:
        input.transientRetryPolicy ?? transientRetryPolicy(this.config(input.cwd)),
    });
  }

  private async reviewRuns(
    runs: CandidateRun[],
    reviewers: ReviewerSpec[],
    reviewVerified: boolean,
    reviewDir: string,
    cwd: string,
    contract: ActiveTaskContract,
    store: ArtifactStore,
    paths: ReturnType<ArtifactStore["runPaths"]>,
    log: EventLog,
    ledger?: BudgetLedger,
    taskId?: string,
    signal?: AbortSignal,
    reservationEstimateUsd?: number,
    reviewUnchanged = false,
    runScopeMarker?: string,
  ): Promise<CandidateEvidence[]> {
    return reviewCandidateRuns(
      {
        runs,
        reviewers,
        reviewVerified,
        reviewDir,
        cwd,
        contract,
        store,
        paths,
        log,
        ledger,
        taskId,
        signal,
        reservationEstimateUsd,
        reviewUnchanged,
        runScopeMarker,
      },
      {
        prepareReviewEvidenceDir: this.prepareReviewEvidenceDir.bind(this),
        recordReviewEvidenceCleanup,
        reviewScoped: this.reviewScoped.bind(this),
        config: this.config.bind(this),
      },
    );
  }

  /** The instance method is the seam tests stub to make evidence setup fail. */
  private prepareReviewEvidenceDir(sourceDir: string, candidateCwd: string): string {
    return prepareReviewEvidenceDir(sourceDir, candidateCwd);
  }

  private async runConvergence(
    input: RunInput,
    mode: ModeKind,
    maxAttempts: number | null,
    announce: (a: AnnouncedRunContext) => void,
  ): Promise<OrchestratorResult> {
    const taskId = input.taskId ?? newId("task");
    const runId = input.runId ?? newId("run");
    // Contract validation BEFORE the run is announced (see runRace).
    const contract = this.buildContract(input, taskId, mode);
    const planBrief = verifiedPlanBrief(input);
    const quotaSnapshots = this.quotaSnapshotPreflight();
    const { store, paths, log, ledger, runContext } = await beginAnnouncedRun(
      {
        input,
        contract,
        quotaSnapshots,
        store: this.artifactStore(input),
        authority: this.deps.delegationBudgetAuthority,
        runId,
        taskId,
        mode,
        phase: "convergence",
        prompt: input.prompt,
      },
      announce,
    );
    input = withPlanBrief(input, store, paths, log, planBrief);
    // The execution root is the tree the harness mutates (thread worktree for an
    // isolated thread, else the project). The WorkspaceManager AND the git
    // boundary must resolve against the SAME root — the race path does so via the
    // local `execRoot`; this path previously ensured the boundary on repoRoot,
    // which for an isolated thread is the project, not the mutated worktree.
    const execRoot = this.execRootOf(input);
    const wsm = new WorkspaceManager(execRoot, {
      projectRoot: input.repoRoot,
      runtimeRoot: runRuntimeRoot(input),
    });
    const anchors = secretDiff.revertAnchors(execRoot, input.repoRoot);
    const readiness = new ReadinessLedger();
    await store.writeYamlAsync(join(paths.contextDir, "task.yaml"), contract);

    // Legacy Git envelopes need their boundary; explicit directory execution
    // keeps the requested strategy without initializing the selected folder.
    if (!input.inPlace && input.workspaceKind !== "directory") {
      const gitPreconditionError = await ensureWriteModeGitBoundary(
        execRoot,
        log,
        store,
        paths,
        runId,
        mode,
        prepSignal(input),
      );
      if (gitPreconditionError) {
        return {
          spendUsd: ledger.spend(),
          runId,
          taskId,
          mode,
          lifecycle: "failed",
          facts: makeOutcomeFacts("failed", { reason: gitPreconditionError.reason }),
          winner: null,
          runDir: paths.root,
          summary: gitPreconditionError.message,
          candidates: [],
        };
      }
    }

    const reviewDir = join(paths.root, "review-evidence");
    if (contract.review_requested !== false)
      writeEvidencePacket(reviewDir, {
        userIntent: input.prompt,
        diff: "(per-attempt)\n",
        tests: renderTestsEvidence(contract),
      });
    const reviewersOutcome = await this.resolveReviewersWithArtifacts(
      input,
      log,
      store,
      paths,
      runId,
      taskId,
      mode,
    );
    if ("failed" in reviewersOutcome) return reviewersOutcome.failed;
    const reviewers = reviewersOutcome.reviewers;
    const reviewVerified = this.routeVerified(reviewers);

    // One envelope carried forward across attempts so the harness can repair its own work.
    let adapterPool: RoutedAdapter[];
    try {
      adapterPool = await this.resolveCandidateAdapters(
        { ...input, n: undefined },
        this.candidateIntent(input),
        ledger,
        log,
        undefined,
        runId,
      );
      this.requestRequirements.assertConvergenceWorkspace(input.inPlace === true, adapterPool);
    } catch (err) {
      const message = safeErrorMessage(err);
      writeRoutingFailureTerminal(store, paths, log, {
        runId,
        modeLabel: mode,
        message,
        err,
      });
      return {
        spendUsd: ledger.spend(),
        runId,
        taskId,
        mode,
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        winner: null,
        runDir: paths.root,
        summary: message,
        candidates: [],
      };
    }
    activateDelegationParent(
      this.deps.delegationBudgetAuthority,
      input,
      runId,
      ledger,
      adapterPool,
      log,
    );
    // Fail fast on a provably unwinnable predicate instead of burning paid
    // rounds: the default convergence predicate requires a clean cross-family
    // review, which needs >=2 healthy reviewer provider families.
    if (contract.convergence.require_final_cross_family_clean_review && !reviewVerified) {
      const message =
        `convergence requires a cross-family clean review (>=2 healthy reviewer provider families); found ${new Set(reviewers.map((r) => r.providerFamily)).size}. ` +
        "Configure reviewers from a second provider family and check `claudexor doctor` for reviewer readiness.";
      await store.writeTextAsync(
        join(paths.contextDir, "context_error.md"),
        `# Convergence Preflight Error\n\n${message}\n`,
      );
      writeFailure(store, paths, {
        phase: "review",
        category: "policy",
        safeMessage: message,
        runDir: paths.root,
        nextActions: [
          "Configure a second reviewer family",
          "Check harness doctor for reviewer readiness",
        ],
      });
      await store.writeTextAsync(
        join(paths.finalDir, "summary.md"),
        `# Run ${runId} (${mode})\n\n- Lifecycle: failed\n- Phase: review preflight\n\n${message}\n`,
      );
      log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
      log.emit("run.failed", {
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        reason: "harness_failed",
        phase: "review",
        error: message,
        failure_ref: "final/failure.yaml",
      });
      return {
        spendUsd: ledger.spend(),
        runId,
        taskId,
        mode,
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        winner: null,
        runDir: paths.root,
        summary: message,
        candidates: [],
      };
    }
    let adapterIdx = 0;
    let routed = adapterPool[0] as RoutedAdapter;
    let adapter = routed.adapter;
    let envelope: WorkspaceEnvelope | undefined;

    let attempt = 0;
    let converged = false;
    let exhausted = false;
    let processingBudgetDenial: BudgetDenial | null = null;
    let interrupted: ReturnType<typeof interruptionOf> | null = null; // D-16 r8, #299

    let lastFindings: ReviewFinding[] = [];
    let lastRun: CandidateRun | null = null;
    let replaced = replacedHarness(input.primaryHarness, adapter.id);
    const convergenceRuns: CandidateRun[] = [];
    runContext.attempts = () => convergenceRuns;
    let actualReviewVerified = false;
    let lastFinalReviewClean = false;
    // Honest apply-state for in-place convergence: the attempts mutate the LIVE
    // tree directly, so record the revert fence (pre-turn snapshot) and the
    // post-mutation snapshot of the last attempt (captured before its review, so
    // user edits during review are not folded into the revert target — see runRace).
    let preTurnSha: string | null = null;
    let lastPostTurnSha: string | null = null;
    let triedSinceProgress = new Set<string>();
    let lastSig = "";
    let lastFailingGateDiffHash = "";
    let sameFailingGateDiffs = 0;
    let stuckNoProgress = false;
    let stuckNoProgressReason: string | null = null;
    // until_clean has NO fixed attempt cap; it stops on convergence, budget hard tier,
    // observed quota cooldown across all harnesses, or genuine no-progress (a stall on the same
    // failure signature after every available harness has tried it).
    const stallThreshold = input.untilClean === true ? 4 : 2;
    const convergenceQuotaLedger = this.quotaLedgerView(ledger, adapterPool);
    const allCooledDown = () =>
      adapterPool.every((a) => convergenceQuotaLedger.cooldownActive(a.adapter.id));
    const attemptTelemetries: TelemetryAttempt[] = [];
    let lastDiffStable = true;
    const observedPaths = new Set<string>();

    try {
      // The contract's ENGINE-COMPUTED effective profile drives the envelope and
      // every attempt spec (parity with runRace); telemetry must never claim an
      // access level the envelope did not actually run with.
      const convergenceAccess = contract.access.effective_profile;
      if (input.inPlace === true && input.workspaceKind !== "directory") {
        preTurnSha = await preTurnSnapshot(execRoot, prepSignal(input));
      }
      envelope = await wsm.create({
        taskId,
        attemptId: "converge",
        baseRef: contract.repo.base_ref,
        dirtyPolicy: "snapshot",
        inPlace: input.inPlace ?? false,
        accessProfile: convergenceAccess,
        workspaceKind: input.workspaceKind,
        scopePaths: input.scopePaths,
        signal: prepSignal(input),
      });
      for (;;) {
        if (input.signal?.aborted) break;
        attempt += 1;
        const attemptId = `a${String(attempt).padStart(2, "0")}`;

        // Repair prompts must include the RUNTIME errors that actually failed the
        // previous attempt (harness stream errors / unsatisfied web evidence),
        // not only the review findings — otherwise the harness repairs blind.
        const runtimeErrors = lastRun?.errors?.length
          ? `\n\nRuntime errors from the previous attempt (fix or recover these):\n${lastRun.errors.map((e) => `- ${e}`).join("\n")}`
          : "";
        const prompt =
          attempt === 1
            ? input.prompt
            : buildRevisePrompt(input.prompt, lastFindings, runtimeErrors);

        // Loop detection (budget router): the 3rd identical repair prompt means
        // findings/errors are not changing — stop burning paid attempts.
        const fingerprint = promptFingerprint(prompt);
        ledger.recordPrompt(fingerprint);
        if (ledger.isLoop(fingerprint)) {
          log.emit("budget.observation", {
            harness_id: adapter.id,
            attempt_id: attemptId,
            kind: "loop_detected",
            fingerprint,
          });
          exhausted = true;
          break;
        }

        const lease = ledger.reserve({
          taskId,
          attemptId,
          intent: "repair",
          harnessId: adapter.id,
          cost: processingAttemptCostEvidence(
            adapter.id,
            attemptId,
            this.reservationEstimateUsd(input),
            this.routeBillingKnowledge(input, adapter.id, routed),
            routed.processing,
          ),
        });
        if (!lease.granted) {
          exhausted = true;
          break;
        }

        const knobs = routeSpecKnobs(routed, contract, undefined, input.effort);
        const effectiveWeb = this.discloseWebUpgrade(log, routed, knobs.webPolicy, attemptId);
        let run: CandidateRun;
        let harnessHome: ScopedHarnessHome | undefined;
        const tried = new PoolAttemptEvidence(adapter.id, attemptId);
        const retained: { telemetry?: ReturnType<typeof createAttemptTelemetry> } = {};
        try {
          harnessHome = this.harnessHomeFor(wsm, envelope, routed, input);
          AC.emitHarnessStarted(log, adapter.id, attemptId, knobs);
          run = await this.runCandidateInEnvelope(
            routed,
            envelope,
            attemptId,
            `Attempt ${attempt}`,
            contract,
            prompt,
            store,
            paths,
            wsm,
            ledger,
            {
              lease: lease.lease!,
              onDenied: (denial) => {
                exhausted = true;
                processingBudgetDenial ??= denial;
              },
            },
            convergenceAccess,
            input.onHarnessEvent,
            input.signal,
            undefined,
            input.effort,
            this.requestRequirements.convergenceIntent(routed, this.candidateIntent(input)),
            log,
            effectiveWeb,
            interactionChannelFor(
              input,
              log,
              runId,
              taskId,
              attemptId,
              adapter.id,
              routed.supportsInteractive,
            ),
            (streamedUsd) => {
              ledger.updateHold(lease.lease?.lease_id ?? "", streamedUsd);
              return ledger.tier() === "hard";
            },
            input,
            true, // convergence runs one candidate: live deltas on (W-C4)
            undefined,
            undefined,
            harnessHome,
            observedPaths,
            tried,
            retained,
          );
          ledger.settle(
            lease.lease?.lease_id ?? "",
            attemptUsageCostSettlement(
              run.cost,
              run.costEstimated,
              run.attemptId,
              run.harnessId,
              run.telemetry.authMode,
              run.telemetry.usageCost,
            ),
          );
          log.emit("harness.completed", {
            harness_id: adapter.id,
            attempt_id: attemptId,
            // QA-027: an aborted attempt is `cancelled`, never a clean `success`.
            status: input.signal?.aborted ? "cancelled" : run.errored ? "failed" : "success",
            cost_usd: run.cost,
            ...telemetrySummary(run.telemetry),
          });
        } catch (err) {
          // Setup failures remain unknown; post-stream persistence failures
          // carry their route-specific settlement from runCandidateInEnvelope.
          const failureCost = AC.attemptFailureCost(err, "attempt-error");
          markCandidateFinalizationFailure(retained.telemetry);
          const message = safeErrorMessage(err);
          // A5: keep a TYPED refusal alive past this catch (race-lane parity).
          const declared = declaredFailure(err);
          ledger.settle(lease.lease?.lease_id ?? "", failureCost.settlement);
          const applied = appliedAttemptFacts(
            harnessHome,
            routed.adapterAccess,
            this.credentials.effectiveProfileId(input, adapter.id),
          );
          log.emit("harness.completed", {
            harness_id: adapter.id,
            attempt_id: attemptId,
            status: "failed",
            error: message,
          });
          await store.writeYamlAsync(
            join(paths.attemptsDir, attemptId, "attempt.yaml"),
            AC.attemptFailureRecord(
              attemptId,
              adapter.id,
              failureCost,
              "harness",
              message,
              applied,
            ),
          );
          run = {
            applied,
            attemptId,
            harnessId: adapter.id,
            label: `Attempt ${attempt}`,
            diff: "",
            gates: [],
            cost: failureCost.totalUsd,
            errored: true,
            costEstimated: failureCost.estimated,
            errors: [message],
            poolAttempts: tried.snapshot(),
            ...(declared.code || declared.quotaRefusal ? { declaredFailure: declared } : {}),
            telemetry:
              retained.telemetry ??
              createAttemptTelemetry(
                knobs.webPolicy,
                contract.external_context.web_required,
                effectiveWeb,
                [routed.browserRequirement, routed.denyRequirement, routed.delegationRequirement],
                knobs.model,
              ),
          };
          if (envelope.workspace_kind === "directory") {
            ({ files: run.files, refusal: run.captureRefusal } = await captureDirectoryCandidate({
              manager: wsm,
              envelope,
              artifactRoot: join(paths.attemptsDir, attemptId),
              observedPaths: [...observedPaths],
              holder: { runId: paths.runId, runDir: paths.root },
            }));
          }
          // Refused before its HOME was decided, no child ran: that refusal ends the run (#648).
          if (input.delegated === true && harnessHome === undefined) throw err;
        }
        lastRun = run;
        convergenceRuns.push(run);
        // Fail-closed twin of the candidate lane's gate: this loop terminalizes
        // per attempt, so the proof is spent per attempt.
        assertDelegatedEvidence(input.delegated === true, convergenceAccess, [run]);
        attemptTelemetries.push({
          attemptId,
          harnessId: adapter.id,
          ...pickTelemetry(run),
          harnessFallbackFrom: replaced,
        });
        lastPostTurnSha = null;
        // Post-mutation fence for in-place: snapshot the live tree NOW (after the
        // harness mutated it, before this attempt's review). The last attempt's
        // value is the revert target persisted into work_product.yaml (an unchanged one has none).
        if (input.inPlace && input.workspaceKind !== "directory" && needsPostTurnFence([run])) {
          lastPostTurnSha = await rawAwareSnapshot(execRoot).catch(() => null);
        }

        // Cancellation/deadline keeps priority over a belt failure finalized concurrently.
        if (input.signal?.aborted || processingBudgetDenial) break;
        // An already-settled budget terminal leads over this capture or billing refusal.
        if (
          ledger.terminal() &&
          (delegateFailure.candidateFailureKind(run) === "capture" ||
            (run.errored && run.telemetry.billingRefused))
        ) {
          exhausted = true;
          break;
        }
        // A family selection refusal ends the loop as it ends Ask/SoloPlan: no
        // repair turn or another harness can choose the level it lacks.
        if (
          endsConvergence(run) ||
          familySelectionRefused(run.declaredFailure, contract.routing_models, routed)
        )
          break;
        if (delegateFailure.candidateFailureKind(run)) {
          await delegateFailure.persistFailedCandidateOutput({
            ...{ store, log, paths, execRoot, preTurnSha, taskId, mode, run },
            projectRoot: input.repoRoot,
            live: input.inPlace === true && input.workspaceKind !== "directory",
            kind: input.create === true ? "new_repo" : "patch",
            attempts: attempt,
          });
          const failure = delegateFailure.candidateFailureTerminal(run, "convergence");
          this.writeRunTelemetry(
            store,
            paths,
            contract,
            runId,
            taskId,
            mode,
            attemptTelemetries,
            null,
          );
          return failTerminally(
            log,
            store,
            paths,
            runId,
            taskId,
            mode,
            failure.phase,
            failure.error,
            ledger.spend(),
            { ...failure.metadata, attempts: convergenceRuns },
          );
        }
        if (input.workspaceKind === "directory" && run.captureRefusal) {
          return failedCandidatesResult({
            ledger,
            mode,
            store,
            paths,
            log,
            runId,
            taskId,
            runs: [run],
            attempts: convergenceRuns,
            writeTelemetry: () =>
              this.writeRunTelemetry(
                store,
                paths,
                contract,
                runId,
                taskId,
                mode,
                attemptTelemetries,
                null,
              ),
          });
        }
        // D-16 r8: interrupted (errored===false) would CONVERGE a partial diff
        // as clean — break BEFORE review; a harness error still gate-retries.
        if (run.outcomeClass === "interrupted") {
          interrupted = interruptionOf(run);
          break;
        }

        // The review round is wrapped so a preflight/revalidation throw ends the
        // run TERMINALLY with artifacts instead of orphaning the run dir.
        let conv: ReturnType<typeof evaluateConvergence>;
        try {
          conv = await (async () => {
            if (contract.review_requested === false) {
              const evidence = unreviewedCandidateEvidence(run, contract, store, paths, log);
              lastFindings = evidence.findings;
              lastFinalReviewClean = false;
              actualReviewVerified = false;
              log.emit("review.skipped", { reason: "not_requested", attempt_id: attemptId });
              return evaluateUnreviewedConvergence(evidence, contract);
            }
            const [evidence] = await this.reviewRuns(
              [run],
              reviewers,
              reviewVerified,
              reviewDir,
              input.repoRoot,
              contract,
              store,
              paths,
              log,
              ledger,
              taskId,
              input.signal,
              this.reservationEstimateUsd(input),
              true,
              input.runScopeMarker,
            );
            if (!evidence) throw new Error("Convergence review produced no evidence");
            lastFindings = evidence.findings;
            lastFinalReviewClean = evidence.finalReviewClean;
            actualReviewVerified = evidence.reviewVerified ?? false;
            lastDiffStable = run.files
              ? await directoryCandidateStable(wsm, envelope, run.files)
              : secretDiff.captureIdentity(await wsm.captureDiff(envelope, paths.root)) ===
                secretDiff.captureIdentity(run);
            const evaluated = evaluateConvergence({
              predicate: contract.convergence,
              gates: evidence.gates,
              findings: evidence.findings,
              finalReviewClean: evidence.finalReviewClean,
              diffStableAfterReview: lastDiffStable,
            });
            log.emit("finding.revalidated", {
              attempt_id: attemptId,
              converged: evaluated.converged,
              reasons: evaluated.reasons,
              diff_stable_after_review: lastDiffStable,
            });
            return evaluated;
          })();
        } catch (err) {
          if (run.files)
            await delegateFailure.persistFailedCandidateOutput({
              ...{ store, log, paths, execRoot, preTurnSha, taskId, mode, run },
              ...{ projectRoot: input.repoRoot, live: false, kind: "patch" as const },
            });
          return failAfterCandidates(
            {
              log,
              store,
              paths,
              runId,
              taskId,
              mode,
              ledger,
              runs: [run],
              attempts: convergenceRuns,
            },
            "review",
            err,
          );
        }

        if (conv.converged) {
          converged = true;
          break;
        }

        const refusal = correctableRefusal(run); // INV-047: a refused patch has no result
        const requiredGateFailing = !refusal && run.gates.length > 0 && !gatesPassed(run.gates);
        const diffHash = run.files
          ? run.files.manifestSha256
          : input.workspaceKind === "directory"
            ? null
            : secretDiff.captureIdentity(run);
        if (requiredGateFailing && diffHash !== null && diffHash === lastFailingGateDiffHash) {
          sameFailingGateDiffs += 1;
        } else if (!refusal) {
          sameFailingGateDiffs = requiredGateFailing ? 1 : 0;
          lastFailingGateDiffHash = requiredGateFailing ? (diffHash ?? "") : "";
        }
        if (sameFailingGateDiffs >= 2) {
          stuckNoProgress = true;
          const failedGateIds = run.gates
            .filter((g) => g.required && g.status !== "passed")
            .map((g) => g.id);
          stuckNoProgressReason = `same candidate result (${diffHash}) produced ${sameFailingGateDiffs} consecutive failing required gate round(s): ${failedGateIds.join(", ") || "unknown gate"}`;
          log.emit("finding.revalidated", {
            attempt_id: attemptId,
            stuck_no_progress: true,
            diff_sha256: diffHash,
            failed_gates: failedGateIds,
          });
          break;
        }

        const manifest = run.files ? [`files_manifest:${run.files.manifestSha256}`] : [];
        const sig = refusal ?? failureSignature([...conv.reasons, ...manifest]);
        readiness.recordRound(sig, refusal ?? conv.reasons.join("; "));
        if (sig !== lastSig) {
          triedSinceProgress = new Set();
          lastSig = sig;
        }
        triedSinceProgress.add(adapter.id);

        if (ledger.tier() === "hard") {
          exhausted = true;
          break;
        }
        if (allCooledDown()) {
          exhausted = true; // quota exhausted across all harnesses
          break;
        }
        // until_clean honors a user-configured per-harness round cap; an explicit
        // --attempts cap (max_attempts mode) always wins when set.
        const roundCap = maxAttempts ?? routed.settings?.maxRounds ?? null;
        if (roundCap !== null && attempt >= roundCap) break;
        if (readiness.isStalled(sig, stallThreshold)) {
          if (adapterPool.length > 1 && triedSinceProgress.size < adapterPool.length) {
            // Quota-headroom consumer (mid-run, where quota observations EXIST);
            // pick + honest route event owned by runSupport.rotateOnStall.
            adapterIdx = rotateOnStall(
              adapterPool.map((a) => a.adapter.id),
              adapterIdx,
              convergenceQuotaLedger,
              triedSinceProgress,
              log,
              lastRun?.harnessId ?? null,
            );
            routed = adapterPool[adapterIdx] as RoutedAdapter;
            if (routed.adapter.id !== adapter.id) replaced = adapter.id;
            adapter = routed.adapter;
          } else {
            break; // tried every available harness on this failure and still stuck -> stop
          }
        }
      }
    } catch (error) {
      if (!AC.preparationStopped(error)) throw error; // a stop ends via the cancelled terminal below
    } finally {
      if (envelope) await custody.releaseEnvelope(wsm, envelope, log);
    }

    // Base terminal AXES (D8) from the convergence loop outcome. Attempts-cap
    // exhaustion maps to budget_exhausted (an attempt budget); the give-up
    // states map to their matching RunReason.
    //
    // QA-041 terminal-causality precedence: convergence used to hard-code EVERY
    // aborted signal to `user_cancelled`, which (a) fabricated an operator action
    // that never happened when the maxSeconds wall-clock deadline fired, and
    // (b) discarded an already-proven `stuck_no_progress` terminal. The typed
    // abort reason (`wall_clock_exceeded` from the deadline controller, carried
    // on `input.signal.reason` via AbortSignal.any) is now read at the source,
    // and an established semantic terminal (stuck_no_progress) wins over the
    // abort so the deadline that only ended a redundant post-proof panel does
    // not overwrite the actionable no-progress reason. `user_cancelled` is
    // emitted ONLY for a real control cancel (no typed deadline reason).
    const convAbortReason =
      typeof input.signal?.reason === "string" && input.signal.reason
        ? input.signal.reason
        : undefined;
    const convCancelFacts = () =>
      makeOutcomeFacts("cancelled", {
        reason: cancelReasonFromSignalToken(convAbortReason),
      });
    let facts = convergenceOutcomeFacts(
      {
        converged,
        interrupted,
        stuckNoProgress,
        aborted: Boolean(input.signal?.aborted),
        exhausted,
      },
      convCancelFacts,
    );
    let decision: ReturnType<typeof arbitrate>["decision"] | null = null;
    // D-16 r8: interrupted is never arbitrated; the partial stays diagnostic.
    if (lastRun && !interrupted) {
      const arb = arbitrate(
        [
          toCandidateEvidence(
            lastRun,
            contract,
            lastFindings,
            lastFinalReviewClean,
            actualReviewVerified,
          ),
        ],
        { ...arbitrationBudgetOptions(ledger), reviewRequested: contract.review_requested },
      );
      decision = arb.decision;
      await store.writeYamlAsync(join(paths.arbitrationDir, "decision.yaml"), decision);
      // A converged run adopts the arbitration axes (checks/review); an
      // otherwise not-converged loop that nonetheless produced an applyable
      // decision adopts it too.
      if (converged) {
        facts = decision.facts;
      } else if (facts.reason === "not_converged" && decision.facts.lifecycle === "succeeded") {
        facts = decision.facts;
      }
    }
    // Captured files decide noChanges; an incomplete capture leaves it unknown.
    if (lastRun?.files || lastRun?.captureRefusal)
      facts = {
        ...facts,
        noChanges: lastRun.files?.noChanges ?? null,
        reason:
          facts.reason === "no_changes" && lastRun.files?.noChanges !== true ? null : facts.reason,
      };
    // A budget terminal turns a succeeded lifecycle into a failed one (D8).
    const convBudgetTerminal = ledger.terminal();
    if (facts.lifecycle === "succeeded" && convBudgetTerminal) {
      facts = makeOutcomeFacts("failed", {
        reason: convBudgetTerminal,
        noChanges: facts.noChanges,
        review_requested: contract.review_requested,
      });
    }
    // The shared classifier owns a budget terminal's cause and remedy: a
    // processing re-admission denial, or the ledger's settled terminal once it
    // stopped the loop over an incomplete capture (the capture facts and
    // inspection actions follow it in the failure record).
    const convBudgetMapping =
      processingBudgetDenial ||
      (convBudgetTerminal &&
        (lastRun?.captureRefusal || lastRun?.telemetry.billingRefused) &&
        isBudgetTerminal(facts.reason))
        ? classifyBudgetFailure({ denial: processingBudgetDenial, terminal: convBudgetTerminal })
        : null;
    if (
      convBudgetMapping &&
      facts.lifecycle === "failed" &&
      isBudgetTerminal(facts.reason) &&
      facts.reason !== convBudgetMapping.reason
    )
      facts = { ...facts, reason: convBudgetMapping.reason };
    // A reviewer escalation to a human forces the REVIEW axis to blocked.
    const needsHuman = lastFindings.some((f) => f.severity === "NEEDS_HUMAN" && isBlocking(f));
    if (needsHuman && facts.lifecycle === "succeeded" && facts.review !== "blocked") {
      facts = { ...facts, review: "blocked", reason: facts.reason ?? "review_blocked" };
    }
    // FinalVerifier (INV-115) applies to EVERY applyable envelope-mode patch,
    // not only race winners: a convergence run's delivered patch must also
    // survive a fresh tree at its own base + the deterministic gates there.
    // In-place convergence is exempt for the same reason as in-place turns
    // (the diff was produced against the LIVE tree; a bare snapshot worktree
    // lacks gitignored deps and would false-block green runs).
    let convFinalVerify: FinalVerifyRecord | null = null;
    if (
      input.inPlace !== true &&
      lastRun &&
      secretDiff.hasCandidateChanges(lastRun) &&
      facts.lifecycle === "succeeded" &&
      facts.review !== "blocked" &&
      !input.signal?.aborted
    ) {
      convFinalVerify = await finalVerifyRun(execRoot, lastRun, contract, log, input);
      if (finalVerifyBlocks(convFinalVerify))
        facts = { ...facts, checks: "failed", reason: "checks_failed" };
    }
    // Publication can still fail the run, so it precedes every statement of its lifecycle.
    if (lastRun?.files) {
      const publication = { store, paths, taskId, facts, log };
      facts = await publishRunDirectoryCandidate(lastRun, publication);
    }
    const convNeedsDecision = facts.review === "blocked" || facts.checks === "failed";
    // Every attempt's failed tries by the actual outcome; a block is not an account failure.
    const convPool = terminalPoolAttempts(facts, convergenceRuns);
    const convCause = convergenceCause(lastRun, facts, Boolean(convBudgetMapping));
    if (decision) {
      // Shared honesty owner (same as the race path): a needs-decision terminal
      // overrides the persisted decision; final_verify is recorded either way.
      decision = {
        ...decision,
        ...(convNeedsDecision
          ? blockedDecisionOverride(decision.evidence_facts, facts, convFinalVerify)
          : { facts }),
        ...(lastRun?.files && lastRun.captureRefusal && { apply_recommendation: "inspect" }),
        final_verify: convFinalVerify,
      };
      await store.writeYamlAsync(join(paths.arbitrationDir, "decision.yaml"), decision);
    }
    this.writeRunTelemetry(
      store,
      paths,
      contract,
      runId,
      taskId,
      mode,
      attemptTelemetries,
      lastRun?.attemptId ?? null,
    );

    const cancelledMedia =
      facts.lifecycle === "cancelled" ? lastUnknownMediaDelivery(convergenceRuns) : undefined;
    const mediaWarning = cancelledMedia ? `\n\n${MEDIA_DELIVERY_WARNING}` : "";
    // Deliver the converged/last work to final/ so `apply` and `inspect` can
    // use it. Directory results retain complete partial files with their actual
    // lifecycle; direct effects are already applied and promise no rollback.
    if (lastRun && (lastRun.files || !interrupted || input.inPlace === true)) {
      const convAdoptable =
        facts.lifecycle === "succeeded" &&
        reviewAllowsApply(facts) &&
        facts.checks !== "failed" &&
        !workStateVetoes(facts);
      if (lastRun.files || lastRun.captureRefusal) {
        // An incomplete capture has no exact patch: never publish an empty one.
        if (!lastRun.files)
          await delegateFailure.persistFailedCandidateOutput({
            ...{ store, log, paths, execRoot, preTurnSha, taskId, mode, facts, run: lastRun },
            projectRoot: input.repoRoot,
            live: input.inPlace === true && input.workspaceKind !== "directory",
            kind: input.create === true ? "new_repo" : "patch",
            attempts: attempt,
          });
      } else {
        const savedPatch = await secretDiff.persistFinalPatch(store, paths.finalDir, lastRun);
        const patchSha256 = savedPatch.patchSha256;
        // Honest apply-state (parity with runRace single-candidate in-place): a
        // convergence run with inPlace mutated the live tree directly across its
        // attempts, so it is "applied" even when review blocked (Revert offered).
        const convHasDiff = secretDiff.hasCandidateChanges(lastRun);
        const convAdopted: boolean | null = input.inPlace === true && convHasDiff ? true : null;
        const convApplyState: "not_applied" | "applied" | "applied_review_blocked" | "reverted" =
          convAdopted === true
            ? convAdoptable
              ? "applied"
              : "applied_review_blocked"
            : "not_applied";
        const revertAnchorId =
          convAdopted === true ? await anchors.turn(preTurnSha, lastPostTurnSha) : null;
        const capturedNoGitChange = capturedNoGitChangeValue(lastRun);
        await store.writeYamlAsync(join(paths.finalDir, "work_product.yaml"), {
          id: newId("wp"),
          kind: "patch",
          source_task_id: taskId,
          producer_attempt_id: lastRun.attemptId,
          meta: {
            harness_id: lastRun.harnessId,
            result_kind: "patch",
            ...(capturedNoGitChange !== null ? { capturedNoGitChange } : {}),
            mode,
            attempts: attempt,
            lifecycle: facts.lifecycle,
            outcome_facts: facts,
            review_verified: actualReviewVerified,
            ...{ patch_sha256: patchSha256, ...savedPatch.meta },
            adopted: convAdopted,
            apply_state: convApplyState,
            pre_turn_sha: convAdopted === true ? preTurnSha : null,
            post_turn_sha: convAdopted === true ? lastPostTurnSha : null,
            revert_anchor_id: revertAnchorId,
            execution_root: convAdopted === true ? execRoot : null,
          },
        });
      }
      // The exact answer is kept for every convergence result, patch or files.
      if (lastRun.answerText) {
        await store.writeTextAsync(join(paths.finalDir, "answer.md"), lastRun.answerText);
        log.emit("output.ready", { kind: "answer", path: "final/answer.md" });
      }
      await store.writeTextAsync(
        join(paths.finalDir, "summary.md"),
        `${withPoolAttempts(`# Run ${runId} (${mode})\n\n- Lifecycle: ${facts.lifecycle}${facts.reason ? ` (${facts.reason})` : ""}\n- Attempts: ${attempt}\n- Winner: ${lastRun.attemptId}\n- Review verified (cross-family): ${actualReviewVerified}\n- Apply recommendation: ${decision?.apply_recommendation ?? "inspect"}${stuckNoProgressReason ? `\n- No-progress reason: ${stuckNoProgressReason}` : ""}${convCause ? `\n- Failure: ${convCause}` : ""}${secretDiff.resultSummaryDisclosure(lastRun)}${mediaWarning}`, convPool)}\n`,
      );
      // Lifecycle invariant (all modes): output.ready precedes the terminal
      // event so a client that applied the terminal event has the output.
      log.emit("output.ready", {
        kind: "summary",
        path: "final/summary.md",
        ...(convAdoptable ? {} : { state: "diagnostic" }),
      });
    }

    // A needs-decision terminal (review blocked / checks failed) writes a
    // failure record + fires run.blocked even though the lifecycle succeeded.
    const convVeto = delegateFailure.workStatePublicationRefused(facts, lastRun);
    const convVerifyBlocked = !convVeto && finalVerifyBlocks(convFinalVerify);
    const convIsFailureTerminal = facts.lifecycle !== "succeeded" || convNeedsDecision || convVeto;
    const nonSuccess = convIsFailureTerminal && !convVeto;
    const continuation = resumableTerminal(store, paths, lastRun ? [lastRun] : [], nonSuccess);
    const record = delegateFailure.recordFor(store, paths, lastRun, convFinalVerify);
    if (convVeto) record(delegateFailure.workStatePublicationRecord(facts, lastRun!, convPool));
    else if (convVerifyBlocked) {
      const files = Boolean(lastRun?.files);
      record(delegateFailure.verificationFailureRecord(convFinalVerify, files, convPool));
    } else if (convIsFailureTerminal) {
      // A5 last-result lift: the LAST attempt's typed mid-attempt refusal
      // survives onto the terminal; budget/cancel/needs-decision outrank it.
      const convDeclared =
        !convNeedsDecision && facts.lifecycle === "failed" && !isBudgetTerminal(facts.reason)
          ? lastRun?.declaredFailure
          : undefined;
      const inspect = secretDiff.captureInspectionActions(lastRun?.captureRefusal);
      const guidance = convergenceFailureGuidance(
        lastRun,
        facts,
        convNeedsDecision,
        Boolean(convBudgetMapping),
      );
      record({
        phase: convNeedsDecision ? "review" : "convergence",
        category: isBudgetTerminal(facts.reason)
          ? "budget"
          : facts.lifecycle === "cancelled"
            ? "cancelled"
            : convNeedsDecision
              ? "policy"
              : (convDeclared?.category ?? (guidance.billing ? "harness_error" : "internal")),
        code: convBudgetMapping?.code ?? cancelledMedia?.kind ?? convDeclared?.code ?? null,
        resetsAt: convDeclared?.resetsAt ?? null,
        requestRefusal: cancelledMedia ?? convDeclared?.requestRefusal,
        quotaRefusal: convDeclared?.quotaRefusal,
        rawContextShortfall: convDeclared?.rawContextShortfall,
        ...convergenceAuthor(lastRun, facts, convNeedsDecision, convCause, convDeclared),
        vendorFailure: convCause ? lastRun?.telemetry.vendorFailure : null,
        runDir: paths.root,
        nextActions: [...guidance.nextActions, ...inspect],
        ...(convBudgetMapping
          ? budgetFailureRecord(convBudgetMapping, { runDir: paths.root, followUps: inspect })
          : {}),
        safeMessage: withPoolAttempts(
          convBudgetMapping?.safeMessage ??
            (convNeedsDecision
              ? `review escalated to a human decision after ${attempt} attempt(s)`
              : facts.reason === "stuck_no_progress"
                ? (stuckNoProgressReason ?? `stuck_no_progress after ${attempt} attempt(s)`)
                : `${convCause ? `${convCause}\n` : ""}${facts.lifecycle}${facts.reason ? ` (${facts.reason})` : ""} after ${attempt} attempt(s)${lastDiffStable ? "" : " (diff changed after review; review is stale)"}${mediaWarning}`),
          convPool,
        ),
        poolAttempts: convPool,
        ...delegateFailure.refusedPublicationRecord(facts, lastRun),
      });
      // D-16 r8/r9: an INTERRUPTED envelope run still gets its diagnostic
      // summary + output.ready (only patch/work_product are withheld) — the
      // ARCHITECTURE event contract guarantees output.ready precedes the
      // terminal in every mode.
      if (!lastRun || (interrupted && input.inPlace !== true && !lastRun.files)) {
        await store.writeTextAsync(
          join(paths.finalDir, "summary.md"),
          `${withPoolAttempts(`# Run ${runId} (${mode})\n\n- Lifecycle: ${facts.lifecycle}${facts.reason ? ` (${facts.reason})` : ""}\n- Attempts: ${attempt}${mediaWarning}`, convPool)}\n`,
        );
        log.emit("output.ready", {
          kind: "summary",
          path: "final/summary.md",
          state: "diagnostic",
        });
      }
    }

    // work_product.emitted only when a product was actually written (r9); a
    // capture refusal's live record announces itself.
    if (lastRun && !lastRun.captureRefusal && (lastRun.files || !interrupted || input.inPlace)) {
      log.emit("work_product.emitted", { winner: lastRun.attemptId });
    }
    if (!convIsFailureTerminal) {
      log.emit("run.completed", {
        ...continuation,
        lifecycle: facts.lifecycle,
        facts,
        reason: facts.reason,
        attempts: attempt,
        // A work-state veto is still a block: it keeps the earlier refusals.
        ...(convPool.length > 0 ? { pool_attempts: convPool } : {}),
      });
    } else if (facts.lifecycle === "succeeded") {
      log.emit("run.blocked", {
        ...continuation,
        lifecycle: facts.lifecycle,
        facts,
        attempts: attempt,
        phase: convVeto ? "workspace" : convVerifyBlocked ? "verification" : "review",
        pool_attempts: convPool,
        failure_ref: "final/failure.yaml",
      });
    } else {
      log.emit("run.failed", {
        ...continuation,
        lifecycle: facts.lifecycle,
        facts,
        reason: facts.reason,
        attempts: attempt,
        phase: delegateFailure.refusedPublicationRecord(facts, lastRun).phase ?? "convergence",
        pool_attempts: convPool,
        failure_ref: "final/failure.yaml",
        // QA-041: surface the typed deadline reason on the terminal event so the
        // daemon job result / Control API can distinguish it from a user cancel.
        ...(facts.lifecycle === "cancelled" && convAbortReason
          ? { cancel_reason: convAbortReason }
          : {}),
      });
    }
    return {
      spendUsd: ledger.spend(),
      runId,
      taskId,
      mode,
      lifecycle: facts.lifecycle,
      facts,
      winner: lastRun?.attemptId ?? null,
      runDir: paths.root,
      // QA-041: carry the typed deadline reason on the result so daemon/Control
      // API/CLI never falsely attribute a maxSeconds deadline to the user.
      ...(facts.lifecycle === "cancelled" && convAbortReason
        ? { cancelReason: convAbortReason }
        : {}),
      summary:
        record.unpublished ??
        withPoolAttempts(
          delegateFailure.terminalLead(facts, lastRun, convFinalVerify) ??
            (converged && !(lastRun?.files && lastRun.captureRefusal)
              ? `converged in ${attempt} attempt(s)`
              : `${convCause ? `${convCause}\n` : ""}${facts.lifecycle} after ${attempt} attempt(s)${mediaWarning}`),
          convPool,
        ),
      candidates: lastRun
        ? [
            {
              attemptId: lastRun.attemptId,
              harnessId: lastRun.harnessId,
              status: facts.lifecycle,
            },
          ]
        : [],
      reviewVerified: actualReviewVerified,
    };
  }

  /** Bind private route/session preparation to the planner-attempt owner. */
  private plannerAttemptDeps(): PlannerAttemptDeps {
    return {
      billingKnowledge: (input, harnessId, routed) =>
        this.routeBillingKnowledge(input, harnessId, routed),
      inactivityTimeoutMs: (repoRoot) => harnessInactivityTimeoutMs(this.config(repoRoot)),
      profilePolicy: (repoRoot, harnessId) => this.credentials.profilePolicy(repoRoot, harnessId),
      quotaEventSink: this.deps.quotaEventSink,
      prepare: async (args, processingAdmission, physicalDispatchStarted) => {
        const { input, contract, taskId, runId, log, store, paths, routed, attemptId } = args;
        const adapter = routed.adapter;
        const knobs = routeSpecKnobs(routed, contract, undefined, input.effort);
        const effectiveWeb = this.discloseWebUpgrade(log, routed, knobs.webPolicy, attemptId);
        const sessionFields = await this.sessionSpecFields(
          input,
          adapter.id,
          knobs.model,
          log,
          routed.authRouteEstimate,
          routed.quotaAdmission,
        );
        const laneContinuity = args.laneRun
          ? await this.resolveContinuity(
              input,
              adapter.id,
              sessionFields.credential_profile?.profile_id ?? input.credentialProfileId ?? null,
              sessionFields.resume_session_id !== null,
              sessionFields,
              store,
              paths,
              this.execRootOf(input),
              log,
              this.harnessSpecKnobs(contract, knobs, args.intent),
              processingAdmission,
              physicalDispatchStarted,
              routed,
            )
          : null;
        const spec = HarnessRunSpec.parse({
          session_id: newId("ses"),
          intent: args.intent,
          prompt: turnPrompt(laneContinuity, args.promptBody),
          cwd: this.execRootOf(input),
          input_file_dir: paths.contextDir,
          access: "readonly",
          attachments: input.attachments ?? [],
          ...sessionFields,
          ...this.harnessSpecKnobs(contract, knobs, args.intent),
          env_inheritance: envInheritance(this.config(input.repoRoot)),
          env: scopedSpecEnv(
            input.runScopeMarker,
            (args.laneRun
              ? this.laneHomeEnvFor(
                  input,
                  adapter.id,
                  sessionFields.credential_profile?.profile_id ?? input.credentialProfileId ?? null,
                )
              : null) ?? args.fallbackHome,
          ),
        });
        this.credentials.stampProfileSelection(spec, input, adapter.id);
        const plannerAbort = new AbortController();
        spec.extra["abortSignal"] = input.signal
          ? AbortSignal.any([input.signal, plannerAbort.signal])
          : plannerAbort.signal;
        const planInteraction = interactionChannelFor(
          input,
          log,
          runId,
          taskId,
          attemptId,
          adapter.id,
          routed.supportsInteractive,
        );
        if (planInteraction) spec.extra["interactionChannel"] = planInteraction;
        const planWorkMode = applyWorkEnvelope(
          spec,
          this.workReportEnvelopeFor(routed, contract, Boolean(planInteraction)),
        );
        return {
          knobs,
          effectiveWeb,
          spec,
          plannerAbort,
          planInteraction,
          planWorkMode,
        };
      },
    };
  }

  /** One read-only planner spawn shared by solo fallback, Council drafts, and merge. */
  async runPlannerAttempt(args: PlannerAttemptArgs): Promise<PlannerAttemptOutcome> {
    return executePlannerAttempt(this.plannerAttemptDeps(), args);
  }
  private async runPlan(
    input: RunInput,
    announce: (a: AnnouncedRunContext) => void,
  ): Promise<OrchestratorResult> {
    const taskId = input.taskId ?? newId("task");
    const runId = input.runId ?? newId("run");
    // Plan runs get the same immutable contract truth as every other mode;
    // contract validation runs BEFORE the run is announced (see runRace).
    const contract = this.buildContract(input, taskId, "plan");
    const quotaSnapshots = this.quotaSnapshotPreflight();
    const { store, paths, log, ledger } = await beginAnnouncedRun(
      {
        input,
        contract,
        quotaSnapshots,
        store: this.artifactStore(input),
        authority: this.deps.delegationBudgetAuthority,
        runId,
        taskId,
        mode: "plan",
        phase: "plan",
        prompt: input.prompt,
      },
      announce,
    );
    await store.writeYamlAsync(join(paths.contextDir, "task.yaml"), contract);
    log.emit("task.contract.created", { task_contract_hash: hashJson(contract) });

    // W3.3: ONE resolved read-only context — the routing point-probe and every
    // planner spawn consume the SAME scoped env (see routeContext.ts).
    // A thread PLAN turn is a chat turn (INV-034): plan candidates are distinct
    // harnesses run sequentially. Doctor, model inventory, and spawn share each
    // lane's durable HOME; the disposable context remains the non-thread fallback.
    const laneRun = Boolean(input.threadId);
    const roHome = scopedRouteContext(
      resolveReadOnlyRouteContext(
        this.execRootOf(input),
        laneRun
          ? (id) => this.laneHomeEnvFor(input, id, input.credentialProfileId ?? null)
          : undefined,
      ),
      input.runScopeMarker,
    );
    let adapters: RoutedAdapter[];
    try {
      adapters = await this.resolveCandidateAdapters(
        { ...input, n: undefined },
        "plan",
        ledger,
        log,
        roHome,
        runId,
      );
    } catch (err) {
      await roHome.dispose();
      const message = safeErrorMessage(err);
      writeRoutingFailureTerminal(store, paths, log, {
        runId,
        modeLabel: "plan",
        message,
        err,
      });
      return {
        spendUsd: ledger.spend(),
        runId,
        taskId,
        mode: "plan",
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        winner: null,
        runDir: paths.root,
        summary: message,
        candidates: [],
      };
    }
    // Lazy ContextPack: planners get the compact scope atlas (read-only modes only).
    let contextSection = "";
    try {
      contextSection = await this.lazyContextSection(input, contract, store, paths, log);
    } catch (err) {
      await roHome.dispose();
      const message = safeErrorMessage(err);
      await store.writeTextAsync(
        join(paths.contextDir, "context_error.md"),
        `# Context Error\n\n${message}\n`,
      );
      writeFailure(store, paths, {
        phase: "context",
        category: "project",
        safeMessage: message,
        runDir: paths.root,
      });
      await store.writeTextAsync(
        join(paths.finalDir, "summary.md"),
        `# Run ${runId} (plan)\n\n- Lifecycle: failed\n- Phase: context\n\n${message}\n`,
      );
      log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
      log.emit("run.failed", {
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        reason: "harness_failed",
        phase: "context",
        error: message,
        failure_ref: "final/failure.yaml",
      });
      return {
        spendUsd: ledger.spend(),
        runId,
        taskId,
        mode: "plan",
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        winner: null,
        runDir: paths.root,
        summary: `context failed: ${message}`,
        candidates: [],
      };
    }

    // Council strategy (INV-031): N members draft in parallel, the primary
    // merges them into ONE plan + one question set. It owns roHome disposal.
    if (input.council) {
      return runCouncilPlan(this.planRunDeps(), {
        input,
        contract,
        taskId,
        runId,
        store,
        paths,
        log,
        ledger,
        adapters,
        roHome,
        contextSection,
        laneRun,
        estimateUsdFloor: this.estimateUsdFloor(input.repoRoot),
      });
    }

    const plans: { id: string; text: string }[] = [];
    let fallbackFrom: string | null = null;
    const planAttempts: ReturnType<typeof plannerAttemptSummary>[] = [];
    const attemptTelemetries: TelemetryAttempt[] = [];
    // QA-050: the ledger's typed denial when a planner slot was refused
    // pre-spawn, so the terminal is a budget failure (not "all planners failed").
    let planBudgetDenial: BudgetDenial | null = null;
    try {
      for (const [idx, routed] of adapters.entries()) {
        if (input.signal?.aborted) break;
        const attemptId = `p${String(idx + 1).padStart(2, "0")}`;
        const outcome = await this.runPlannerAttempt({
          input,
          contract,
          taskId,
          runId,
          log,
          store,
          paths,
          ledger,
          routed,
          attemptId,
          laneRun,
          fallbackHome: roHome.env,
          promptBody: planPrompt(input.prompt) + contextSection,
          intent: "plan",
          reservationEstimateUsd: this.reservationEstimateUsd(input),
        });
        if (outcome.budgetDenied) {
          // QA-050: retain the denied planner slot before breaking so the
          // terminal names the refused route and does not read "all planners
          // failed"; capture the typed denial for the budget classifier.
          planBudgetDenial ??= outcome.budgetDenial ?? null;
          planAttempts.push(plannerAttemptSummary(outcome));
          break;
        }
        if (outcome.telemetry)
          attemptTelemetries.push({
            attemptId,
            harnessId: outcome.harnessId,
            telemetry: outcome.telemetry,
            harnessFallbackFrom: replacedHarness(
              fallbackFrom ?? input.primaryHarness,
              outcome.harnessId,
            ),
          });
        planAttempts.push(plannerAttemptSummary(outcome));
        if (outcome.status !== "success") {
          if (outcome.telemetry?.effortResolution?.resolution === "rejected") break;
          if (familySelectionRefused(outcome.declaredFailure, contract.routing_models, routed))
            break;
          if (outcome.telemetry?.turnLimitReached || outcome.telemetry?.billingRefused) break;
          const next = adapters[idx + 1];
          if (next && !input.signal?.aborted) {
            fallbackFrom = outcome.harnessId;
            log.emit("route.fallback.started", {
              from_harness: outcome.harnessId,
              to_harness: next.adapter.id,
              attempt_id: attemptId,
              reason: "planner_failed",
            });
          } else if (!input.signal?.aborted && (fallbackFrom || next === undefined)) {
            log.emit("route.fallback.exhausted", {
              harness_id: outcome.harnessId,
              attempt_id: attemptId,
              reason: "planner_failed",
            });
          }
          continue;
        }
        const text = outcome.text ?? "(no output)";
        plans.push({ id: outcome.harnessId, text });
        // The planner's own saved copy keeps its exact text (INV-146).
        await store.writeTextAsync(
          join(paths.root, "plans", `${outcome.harnessId}.md`),
          text + "\n",
        );
        // Solo planning (D31): the FIRST successful planner is the plan; later
        // pool members are a sequential fallback chain (ask parity), not
        // parallel co-authors. Council re-enables the multi-draft round.
        if (fallbackFrom) {
          log.emit("route.fallback.completed", {
            harness_id: outcome.harnessId,
            attempt_id: attemptId,
            status: "success",
            reason: "planner_failed",
          });
        }
        break;
      }
    } finally {
      // Planners done (or threw) — reclaim scoped scratch/API-route state.
      await roHome.dispose();
    }

    if (input.signal?.aborted) {
      return cancelledResult(
        log,
        runId,
        taskId,
        "plan",
        paths.root,
        planAttempts.map((p) => ({
          attemptId: p.attemptId,
          harnessId: p.harnessId,
          status: p.status,
        })),
        () =>
          this.writeRunTelemetry(
            store,
            paths,
            contract,
            runId,
            taskId,
            "plan",
            attemptTelemetries,
            null,
          ),
        ledger.spend(),
        input.signal,
        store,
      );
    }

    if (plans.length === 0) {
      return writePlanHarnessFailure(
        this.planRunDeps(),
        {
          contract,
          taskId,
          runId,
          store,
          paths,
          log,
          ledger,
          planAttempts,
          attemptTelemetries,
          budgetDenial: planBudgetDenial,
        },
        "all planners failed",
      );
    }

    if (input.signal?.aborted) {
      return cancelledResult(
        log,
        runId,
        taskId,
        "plan",
        paths.root,
        planAttempts.map((p) => ({
          attemptId: p.attemptId,
          harnessId: p.harnessId,
          status: p.status,
        })),
        () =>
          this.writeRunTelemetry(
            store,
            paths,
            contract,
            runId,
            taskId,
            "plan",
            attemptTelemetries,
            null,
          ),
        ledger.spend(),
        input.signal,
        store,
      );
    }

    return finalizePlanRun(this.planRunDeps(), {
      input,
      contract,
      taskId,
      runId,
      store,
      paths,
      log,
      ledger,
      plans,
      planAttempts,
      attemptTelemetries,
      council: null,
    });
  }

  /** Bind the few orchestrator methods planRun.ts needs (the rest of its
   * collaborators are module-level imports). Kept as a factory so each call
   * gets correctly-bound `this` without leaking the whole orchestrator. */
  private planRunDeps(): PlanRunDeps {
    return {
      runPlannerAttempt: (a) => this.runPlannerAttempt(a),
      writeRunTelemetry: (store, paths, contract, runId, taskId, mode, attempts, finalAttemptId) =>
        this.writeRunTelemetry(
          store,
          paths,
          contract,
          runId,
          taskId,
          mode,
          attempts,
          finalAttemptId,
        ),
      execRootOf: (input) => this.execRootOf(input),
      planPrompt,
      maxCouncilMembers:
        this.deps.runtimeConcurrencyCaps?.max_council_members ?? MAX_COUNCIL_MEMBERS_DEFAULT,
    };
  }

  /** ask: one selected harness answers read-only questions; no patch/apply controls. */
  private async runAsk(
    input: RunInput,
    announce: (a: AnnouncedRunContext) => void,
  ): Promise<OrchestratorResult> {
    return this.runReadOnlyReport(
      input,
      {
        mode: "ask",
        deepScan: false,
        intent: "explain",
        title: "Answer",
        artifactName: "answer.md",
        defaultPrompt: "Answer the user's question.",
      },
      announce,
    );
  }

  /** ask --deep-scan: bounded multi-scout research sweep with synthesis
   * (the old `audit --swarm` / `explore`). */
  private async runDeepScan(
    input: RunInput,
    announce: (a: AnnouncedRunContext) => void,
  ): Promise<OrchestratorResult> {
    return this.runReadOnlyReport(
      input,
      {
        mode: "ask",
        deepScan: true,
        intent: "audit",
        title: "Deep scan synthesis",
        artifactName: "report.md",
        defaultPrompt:
          "Explore this repository and synthesize evidence-cited findings, omissions, and follow-up questions.",
      },
      announce,
    );
  }

  private quotaSnapshotPreflight(): QuotaSnapshot[] {
    return [...(this.deps.quotaSnapshots?.() ?? [])].map((snapshot) =>
      QuotaSnapshotSchema.parse(snapshot),
    );
  }

  private routeBillingKnowledge(
    input: RunInput,
    harnessId: string,
    routed?: RoutedAdapter,
  ): "metered" | "subscription_entitlement" | "unknown" {
    if (routed?.quotaAdmission.profile) {
      return billingKnowledgeForAuthRoute({
        route: routed.quotaAdmission.route,
        verification: routed.quotaAdmission.profileVerification ?? "not_run",
      }) as "metered" | "subscription_entitlement" | "unknown";
    }
    // A lane a withheld $0 mode admitted on its vendor-verified native session is spawned
    // pinned to it (see sessionSpecFields): that entitlement is its billing. Any other
    // profileless lane there has no verified route, so never preference or history.
    if (routed?.quotaAdmission.pinnedNative) return "subscription_entitlement";
    if (routed?.diagnosticGeneration === "forbidden") return "unknown";
    // A selected profile's credential_kind decides billing (round-18 #2).
    const profileRoute = this.credentials.profileAuthRoute(input, harnessId);
    if (profileRoute) return profileRoute === "api_key" ? "metered" : "subscription_entitlement";
    // Deps-closure site: no selected route exists yet, so the RESOLVED
    // preference (per-run > per-harness config > global) speaks — never the
    // raw run input (#121).
    const mode = authModeForPreference(
      this.authPreferenceForHarness(input.repoRoot, harnessId, input.authPreference),
    );
    if (mode) return mode === "api_key" ? "metered" : "subscription_entitlement";
    const lastAuth = loadHarnessMetrics(globalConfigDir())[harnessId]?.last_auth_mode;
    return lastAuth === "api_key"
      ? "metered"
      : lastAuth === "local_session"
        ? "subscription_entitlement"
        : "unknown";
  }

  /**
   * #27 / D-6: build the engine-side deps closure for the deep-scan bounded
   * synthesis reducer (packages/orchestrator/src/deepScanReducer.ts owns the
   * spawn/stream/settle machinery). The closure keeps the private
   * route/session/knob machinery HERE and hands the module only finished public
   * types (a `HarnessRunSpec`, cost evidence, a disposable home).
   */
  private deepScanReducerDeps(
    input: RunInput,
    contract: ActiveTaskContract,
    log: EventLog,
    paths: RunPaths,
  ): DeepScanReducerDeps {
    return {
      newReadOnlyHome: () =>
        scopedRouteContext(
          resolveReadOnlyRouteContext(this.execRootOf(input)),
          input.runScopeMarker,
        ),
      costEvidence: (harnessId, attemptId, routed) =>
        // The reducer admits under a finite estimate floor (mirror of the n>1
        // scout reserve) so a subscription route is not refused for lacking a
        // cash quote.
        processingAttemptCostEvidence(
          harnessId,
          attemptId,
          this.estimateUsdFloor(input.repoRoot),
          this.routeBillingKnowledge(input, harnessId, routed),
          routed?.processing,
        ),
      buildSpec: async (routed, homeEnv, prompt, attemptId) => {
        const knobs = routeSpecKnobs(routed, contract, undefined, input.effort);
        const effectiveWeb = this.discloseWebUpgrade(log, routed, knobs.webPolicy, attemptId);
        const sessionFields = await this.sessionSpecFields(
          input,
          routed.adapter.id,
          knobs.model,
          log,
          routed.authRouteEstimate,
          routed.quotaAdmission,
        );
        const spec = HarnessRunSpec.parse({
          session_id: newId("ses"),
          intent: "synthesize",
          prompt,
          cwd: this.execRootOf(input),
          input_file_dir: paths.contextDir,
          access: "readonly",
          attachments: [],
          auth_preference: sessionFields.auth_preference,
          credential_profile: sessionFields.credential_profile,
          // A FRESH session — the reducer never resumes a scout's conversation.
          resume_session_id: null,
          ...this.harnessSpecKnobs(contract, knobs, "synthesize"),
          env_inheritance: envInheritance(this.config(input.repoRoot)),
          env: scopedSpecEnv(input.runScopeMarker, homeEnv),
        });
        this.credentials.stampProfileSelection(spec, input, routed.adapter.id);
        // D-16: compile the WorkReport transport onto the reducer spec (the
        // reducer is non-interactive) so its output is unwrapped + finalized
        // through the shared attempt contract, not a fourth deliverable predicate.
        const workReportMode = applyWorkEnvelope(
          spec,
          this.workReportEnvelopeFor(routed, contract, false),
        );
        return {
          spec,
          webPolicy: knobs.webPolicy,
          effectiveWeb,
          model: knobs.model,
          workReportMode,
          ignored: knobs.ignored,
        };
      },
      hardTimeoutMs: reviewerTimeoutMs(this.config(input.repoRoot)),
      inactivityTimeoutMs: harnessInactivityTimeoutMs(this.config(input.repoRoot)),
      webRequired: contract.external_context.web_required,
      quotaEventSink: this.deps.quotaEventSink,
    };
  }

  private async runReadOnlyReport(
    input: RunInput,
    opts: {
      mode: "ask";
      deepScan: boolean;
      intent: "explain" | "audit";
      title: string;
      artifactName: string;
      defaultPrompt: string;
      contractIntent?: string;
    },
    announce: (a: AnnouncedRunContext) => void,
  ): Promise<OrchestratorResult> {
    const taskId = input.taskId ?? newId("task");
    const runId = input.runId ?? newId("run");
    const prompt = input.prompt || opts.defaultPrompt;
    // Contract validation BEFORE the run is announced (see runRace). The
    // recorded user intent is the CALLER's goal.
    const contract = this.buildContract(
      { ...input, prompt: opts.contractIntent ?? prompt },
      taskId,
      opts.mode,
    );
    const quotaSnapshots = this.quotaSnapshotPreflight();
    const { store, paths, log, ledger, runContext } = await beginAnnouncedRun(
      {
        input,
        contract,
        quotaSnapshots,
        store: this.artifactStore(input),
        authority: this.deps.delegationBudgetAuthority,
        runId,
        taskId,
        mode: opts.mode,
        phase: "report",
        prompt,
      },
      announce,
    );
    await store.writeYamlAsync(join(paths.contextDir, "task.yaml"), contract);
    log.emit("task.contract.created", { task_contract_hash: hashJson(contract) });

    // The ask/deep-scan report stays bare (its scouts read the tree themselves);
    // no lazy ContextPack section is attached here.
    const contextSection = "";

    // W3.3: ONE resolved read-only context — the routing point-probe and every
    // read-only attempt spawn consume the SAME scoped env (see routeContext.ts).
    // A thread ASK turn is a chat turn: its native session is recorded per lane
    // and the next lane turn resumes it (INV-034). Its doctor/model/spawn path
    // shares that lane HOME; deep-scan and one-shot asks keep the disposable one.
    const laneRun = Boolean(input.threadId) && opts.mode === "ask" && !opts.deepScan;
    const roHome = scopedRouteContext(
      resolveReadOnlyRouteContext(
        this.execRootOf(input),
        laneRun
          ? (id) => this.laneHomeEnvFor(input, id, input.credentialProfileId ?? null)
          : undefined,
      ),
      input.runScopeMarker,
    );
    let adapters: RoutedAdapter[], width: number;
    try {
      ({ adapters, width } = await resolveReadOnlyCandidates({
        input,
        prompt,
        deepScan: opts.deepScan,
        log,
        externalContextPolicy: contract.external_context.policy,
        caps: this.deps.runtimeConcurrencyCaps,
        resolve: (request, allowDuplicateFill) =>
          this.resolveCandidateAdapters(
            request,
            opts.intent,
            ledger,
            log,
            roHome,
            runId,
            allowDuplicateFill,
          ),
      }));
    } catch (err) {
      await roHome.dispose();
      const message = safeErrorMessage(err);
      writeRoutingFailureTerminal(store, paths, log, {
        runId,
        modeLabel: opts.mode,
        message,
        err,
      });
      return {
        runId,
        taskId,
        mode: opts.mode,
        lifecycle: "failed",
        facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
        winner: null,
        runDir: paths.root,
        summary: message,
        candidates: [],
      };
    }
    const attempts: ReadonlyAttempt[] = [];
    // A launched attempt's tries' accounts, owned here until its record joins
    // `attempts` (as an Agent slot owns them): a throw after its tries settled
    // still names them on the run's terminal, and never twice.
    const launched = new Set<PoolAttemptEvidence>();
    runContext.attempts = () => [
      ...attempts,
      ...[...launched].map((tried) => ({ poolAttempts: tried.snapshot() })),
    ];
    const attemptTelemetries: TelemetryAttempt[] = [];
    let fallbackReason: FallbackReason | null = null;
    let priorHarness = opts.deepScan ? undefined : input.primaryHarness;
    let budgetStopped = false;
    let finishFailed = false; // a session handoff failed to settle: no further call
    // QA-050: keep the ledger's TYPED denial (not just a boolean) so the
    // terminal names the budget sub-code, the refused route/slot, and budget
    // remediation instead of a harness auth/setup template. First denial wins —
    // it is the decisive pre-spawn refusal.
    let budgetDenial: BudgetDenial | null = null;
    // in a swarm the same harness appears in several slots; resuming the
    // ONE native session id from all of them races the vendor's session store
    // (and is semantically wrong — N explorers continuing one conversation).
    // Grant resume to the first slot of each harness only; the rest run fresh.
    const resumeGranted = new Set<string>();

    // QA-019 disclosure: a scout the budget gate refused before spawn is
    // recorded as a failed attempt with a placeholder telemetry and a
    // budget_denied marker. It enters the denominator (honest 1/2), omissions,
    // and telemetry.yaml, and the marker lets the all-denied terminal still
    // route through the QA-050 budget classifier (never harness_error).
    const recordBudgetDeniedScout = (
      harnessId: string,
      attemptId: string,
      reason: string,
    ): void => {
      const telemetry = createAttemptTelemetry(
        contract.external_context.policy,
        contract.external_context.web_required,
        contract.external_context.effective_mode,
      );
      const error = `budget denied before spawn: ${reason}`;
      setAttemptOutcome(telemetry, {
        deliverablePresent: false,
        gatesPassed: null,
        harnessErrored: false,
        webRequiredUnsatisfied: false,
      });
      attempts.push({
        attemptId,
        harnessId,
        status: "failed",
        report: "",
        error,
        telemetry,
        budgetDenied: true,
      });
      attemptTelemetries.push({ attemptId, harnessId, telemetry });
      if (opts.deepScan) {
        store.writeText(
          join(paths.findingsDir, `${attemptId}-budget-denied.md`),
          `# Explorer ${attemptId} not started\n\n${error}\n`,
        );
      }
    };

    const runReadonlyAttempt = async (
      routed: RoutedAdapter,
      idx: number,
      modelOverride?: string,
      // D-16d: a one-shot continuation re-run injects its checkpoint packet
      // pointer here; the attempt runs a FRESH session (resume is never granted
      // to a same-adapter follow-up slot) and is tagged `-cont`.
      continuationPointer?: string,
      // D-16d: fired exactly once AFTER the budget lease is granted and BEFORE the
      // attempt streams — the continuation caller emits run.continuation here so
      // the disclosure never precedes (or outlives) a denied lease. The result
      // carries the denial reason so a refusal discloses run.continuation.denied.
      onLaunch?: () => void,
    ): Promise<{ status: "launched" } | { status: "budget_denied"; reason: string }> => {
      const adapter = routed.adapter;
      const suffix = continuationPointer ? "-cont" : modelOverride ? "-fb" : "";
      const attemptId = `a${String(idx + 1).padStart(2, "0")}${suffix}`;
      const budgetSignalState = { quotaPressureDisclosed: false };
      const lease = ledger.reserve({
        taskId,
        attemptId,
        intent: opts.intent,
        harnessId: adapter.id,
        // QA-019: an n>1 deep-scan scout admits under a FINITE estimate floor
        // (mirror of the candidate loop): the first top-level scout reserves
        // without a floor; later scouts and every real Delegate child pass the
        // repo floor because they overlap an existing family unit.
        cost: processingAttemptCostEvidence(
          adapter.id,
          attemptId,
          this.reservationEstimateUsd(input, opts.deepScan && idx > 0),
          this.routeBillingKnowledge(input, adapter.id, routed),
          routed.processing,
        ),
      });
      if (!lease.granted) {
        log.emit("budget.lease.created", {
          granted: false,
          reason: lease.reason,
          denied: lease.denied,
          attempt_id: attemptId,
          harness_id: adapter.id,
        });
        budgetStopped = true;
        budgetDenial ??= {
          code: lease.denied ?? "hard_cap",
          reason: lease.reason ?? "budget lease denied",
          harnessId: adapter.id,
          attemptId,
        };
        // QA-019 disclosure: a still-denied deep-scan scout must not vanish from
        // the denominator. Record a placeholder failed attempt with a
        // budget_denied marker so the explore-findings map counts it (1/2, not
        // 1/1), omissions and telemetry record the denial, and the all-denied
        // terminal still routes through the QA-050 budget classifier. The
        // sequential ask/audit path has no denominator — a denial there stays a
        // pure budget stop (no phantom failed attempt), preserving its terminal.
        if (opts.deepScan) {
          recordBudgetDeniedScout(adapter.id, attemptId, lease.reason ?? "budget lease denied");
        }
        return { status: "budget_denied", reason: lease.reason ?? "budget lease denied" };
      }
      const processingAdmission = processingAdmissionForLease(
        ledger,
        lease.lease!,
        adapter.id,
        attemptId,
        (denial) => {
          budgetStopped = true;
          budgetDenial ??= denial;
        },
      );
      // As with planners, the granted lease owns profile/continuity/spec
      // preparation. Contain a pre-stream rejection as this attempt's failure;
      // parallel siblings can then finish before the shared HOME is disposed.
      const preparation = await (async () => {
        // Lease granted: the attempt is now committed to run — disclose the launch.
        onLaunch?.();
        const knobs = routeSpecKnobs(routed, contract, modelOverride, input.effort);
        const effectiveWeb = this.discloseWebUpgrade(log, routed, knobs.webPolicy, attemptId);
        if (routed.quotaAdmission.recentTimeout && knobs.model !== routed.quotaAdmission.model)
          throw unknownAskReadiness(adapter.id);
        const explorerPrompt =
          (opts.deepScan
            ? `${prompt}\n\nExplorer ${idx + 1}/${adapters.length}: focus on a distinct slice. Emit evidence-cited findings, explicit unknowns/omissions, and follow-up questions. Do not edit files.`
            : prompt) + contextSection;
        const sessionFields = await this.sessionSpecFields(
          input,
          adapter.id,
          knobs.model,
          log,
          routed.authRouteEstimate,
          { ...routed.quotaAdmission, diagnosticGeneration: routed.diagnosticGeneration },
        );
        const grantResume =
          sessionFields.resume_session_id !== null && !resumeGranted.has(adapter.id);
        if (grantResume) resumeGranted.add(adapter.id);
        // Continuity (INV-137): a thread ASK turn is a chat turn — hydrate a lane
        // switch/gap with a packet and disclose it. Gated on laneRun (deep-scan
        // scouts are excluded from laneRun); native resume is available only when
        // this slot was granted the lane's recorded session.
        const laneContinuity = laneRun
          ? await this.resolveContinuity(
              input,
              adapter.id,
              sessionFields.credential_profile?.profile_id ?? input.credentialProfileId ?? null,
              grantResume,
              sessionFields,
              store,
              paths,
              this.execRootOf(input),
              log,
              this.harnessSpecKnobs(contract, knobs, opts.intent),
              processingAdmission,
              () => ledger.markPhysicalDispatchStarted(lease.lease!.lease_id),
              routed,
            )
          : null;
        // D-16d: the continuation packet pointer rides after the lane pointer so
        // the fresh session is re-grounded in the exhausted attempt's work.
        const promptWithPointers = turnPrompt(laneContinuity, explorerPrompt, continuationPointer);
        const spec = HarnessRunSpec.parse({
          session_id: newId("ses"),
          intent: opts.intent,
          prompt: promptWithPointers,
          cwd: this.execRootOf(input),
          input_file_dir: paths.contextDir,
          access: "readonly",
          // ASK/EXPLORE/AUDIT read-only runs must forward the user's attachments —
          // a live "describe this image" turn sent an image that was being dropped here, so
          // the model honestly reported it saw nothing (the v0.13 attachment bug).
          attachments: input.attachments ?? [],
          auth_preference: sessionFields.auth_preference,
          credential_profile: sessionFields.credential_profile,
          resume_session_id: grantResume ? sessionFields.resume_session_id : null,
          ...this.harnessSpecKnobs(contract, knobs, opts.intent),
          env_inheritance: envInheritance(this.config(input.repoRoot)),
          // A thread lane turn spawns in its DURABLE per-lane home so the native
          // session it records is reachable for resume next turn; everything else
          // uses the disposable route-context home.
          env: scopedSpecEnv(
            input.runScopeMarker,
            (laneRun
              ? this.laneHomeEnvFor(
                  input,
                  adapter.id,
                  sessionFields.credential_profile?.profile_id ?? input.credentialProfileId ?? null,
                )
              : null) ?? roHome.env,
          ),
        });
        this.credentials.stampProfileSelection(spec, input, adapter.id);
        const reportInteraction = interactionChannelFor(
          input,
          log,
          runId,
          taskId,
          attemptId,
          adapter.id,
          routed.supportsInteractive,
        );
        if (reportInteraction) spec.extra["interactionChannel"] = reportInteraction;
        // D-16: compile the WorkReport envelope for the read-only lane.
        const readonlyWorkEnvelope = this.workReportEnvelopeFor(
          routed,
          contract,
          Boolean(reportInteraction),
        );
        const readonlyWorkMode: WorkReportEnvelopeMode = applyWorkEnvelope(
          spec,
          readonlyWorkEnvelope,
        );
        const attemptEventsPath = join(paths.attemptsDir, attemptId, "events.jsonl");
        const answer = new AnswerAssembly();
        const telemetry = createAttemptTelemetry(
          knobs.webPolicy,
          contract.external_context.web_required,
          effectiveWeb,
          [],
          // Requested-model capture so ask/audit route receipts detect a silent
          // model downgrade (typed model_mismatch), not just agent runs.
          knobs.model,
        );
        return {
          knobs,
          spec,
          reportInteraction,
          readonlyWorkMode,
          attemptEventsPath,
          answer,
          telemetry,
        };
      })().then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (!preparation.ok) {
        const message = `read-only attempt setup failed: ${safeErrorMessage(preparation.error)}`;
        AC.settleGrantedAttemptLease({
          ledger,
          leaseId: lease.lease!.lease_id,
          attemptId,
          harnessId: adapter.id,
          costUsd: 0,
          costEstimated: false,
          preStreamFailureSource: "readonly-pre-stream",
        });
        const telemetry = createAttemptTelemetry(
          contract.external_context.policy,
          contract.external_context.web_required,
          contract.external_context.effective_mode,
        );
        setAttemptOutcome(telemetry, {
          deliverablePresent: false,
          gatesPassed: null,
          harnessErrored: true,
          webRequiredUnsatisfied: false,
        });
        const preDeclared = declaredFailure(preparation.error);
        attempts.push({
          attemptId,
          harnessId: adapter.id,
          status: "failed",
          report: "",
          error: message,
          telemetry,
          ...(preparation.error instanceof AskReadinessRefusal
            ? { askRefusalReason: preparation.error.fallbackReason }
            : {}),
          // A typed pre-spawn refusal, a provider refusal with no code of its own included (#558).
          ...(declaredFailureSpeaks(preDeclared) ? { declaredFailure: preDeclared } : {}),
        });
        attemptTelemetries.push({ attemptId, harnessId: adapter.id, telemetry });
        if (opts.deepScan) {
          await store.writeTextAsync(
            join(paths.findingsDir, `${attemptId}-error.md`),
            `# Explorer ${attemptId} failed\n\n${message}\n`,
          );
        }
        return { status: "launched" };
      }
      const {
        knobs,
        spec: preparedSpec,
        reportInteraction,
        readonlyWorkMode,
        attemptEventsPath,
        telemetry,
      } = preparation.value;
      let { answer } = preparation.value;
      let spec = preparedSpec;
      bindProcessingAdmission(
        spec,
        ledger,
        lease.lease!,
        adapter.id,
        attemptId,
        undefined,
        processingAdmission,
      );
      const retryPolicy = transientRetryPolicy(this.config(input.repoRoot));
      let activeSessionId = spec.session_id;
      const live = liveAttempt(input, routed, paths, contract, attemptId, () => activeSessionId);
      const tried = new PoolAttemptEvidence(adapter.id, attemptId);
      launched.add(tried);
      let continuity: InRunContinuity;
      ({ continuity, spec } = await openContinuity(
        this.continuityDeps(adapter, routed, contract, attemptId, paths, input, log, {
          envelope: null,
          harnessHome: null,
          workOrder: input.prompt,
          firstPrompt: spec.prompt,
          poolEvidence: tried,
          later: continuationPointer ? "checkpoint" : "fallback",
          explicitModel: modelOverride !== undefined,
        }),
        { spec, continuation: input.continuation, store, telemetry },
      ));
      const onAbort = () => void adapter.cancel?.(activeSessionId)?.catch(() => {});
      if (input.signal) {
        if (input.signal.aborted) onAbort();
        else input.signal.addEventListener("abort", onAbort, { once: true });
      }
      let cost = 0;
      let costEstimated = false;
      let harnessError: string | null = null;
      let streamBudgetDenied = false;
      let processingRefusal: DispatchRefusal | null = null;
      let poolExhausted: Error | null = null; // A5: typed pool-exhausted refusal
      try {
        for (let nativeTry = 0; !input.signal?.aborted; nativeTry += 1) {
          // A3 per-try isolation (candidate-lane parity): a failed try's output,
          // progress markers and model proof never carry into the next try.
          if (nativeTry > 0) {
            answer = new AnswerAssembly();
            beginNativeRetry(telemetry);
          }
          const runSpec =
            nativeTry === 0
              ? spec
              : HarnessRunSpec.parse({
                  ...spec,
                  session_id: newId("ses"),
                  extra: { ...spec.extra },
                });
          activeSessionId = runSpec.session_id;
          const tryAbort = new AbortController();
          runSpec.extra["abortSignal"] = input.signal
            ? AbortSignal.any([input.signal, tryAbort.signal])
            : tryAbort.signal;
          // #363: bound before the spawn — a credential change mid-try voids it.
          const refusal = continuity.beginTry(runSpec, nativeTry, tryAbort);
          const transientStart = telemetry.transientFailures.length;
          const rateLimitStart = telemetry.rateLimits.length;
          log.emit("harness.started", {
            harness_id: adapter.id,
            attempt_id: attemptId,
            external_context_policy: knobs.webPolicy,
            ...(modelOverride ? { fallback_model: modelOverride } : {}),
            ...(nativeTry > 0 ? { retry: nativeTry } : {}),
            ...(knobs.ignored.length > 0 ? { ignored_settings: knobs.ignored } : {}),
          });
          try {
            const pacing = { waiting: false, version: 0 };
            const watchedReport = withInactivityWatchdog(
              runModelGovernedRoute(routed, runSpec, {
                fallbackFrom: knobs.fallbackFrom,
                onHandoff: modelHandoff(telemetry),
              }),
              {
                timeoutMs: harnessInactivityTimeoutMs(this.config(input.repoRoot)),
                countsAsProgress: countsAsAgentProgress,
                onTimeout: () => {
                  tryAbort.abort();
                  void adapter.cancel?.(activeSessionId)?.catch(() => {});
                },
                ...laneSuspension(pacing, reportInteraction),
                stopSignal: input.signal, // after Stop: drained events are recorded, never used
              },
            );
            const files = [paths.eventsPath, attemptEventsPath];
            for await (const ev of pacedByAppends(watchedReport, files, pacing)) {
              const stopped = input.signal?.aborted === true;
              const shown = !stopped && ev.payload?.["buffered"] !== true;
              if (shown) safeInvoke(input.onHarnessEvent, ev);
              observeAuthSwitch(log, adapter.id, attemptId, ev);
              log.emit(
                "harness.event",
                harnessEventPayload(adapter.id, attemptId, ev, stopped),
                shown && !input.signal?.aborted,
              );
              appendHarnessEvent(attemptEventsPath, ev);
              observeAttemptTelemetry(telemetry, ev, input.signal?.aborted);
              if (input.signal?.aborted) continue;
              const mismatch = continuity.observe(ev, runSpec, telemetry.outputMarkers);
              if (mismatch) {
                harnessError = mismatch;
                break;
              }
              if (laneRun && continuity.mayPublishSession)
                observeNativeSessionEvent(input, adapter.id, ev);
              emitPlanProgress((t, p) => log.emit(t, p), adapter.id, attemptId, ev);
              // Read-only routes, including the planner, share the agent loop's quota accounting.
              observeBudgetSignals(ledger, log, adapter.id, attemptId, ev, budgetSignalState);
              this.deps.quotaEventSink?.(adapter.id, ev);
              const spend = observeUsageSpend(
                ev,
                (t, p) => log.emit(t, p),
                adapter.id,
                attemptId,
                telemetry.usageCost,
              );
              cost += spend.costUsd;
              costEstimated ||= spend.estimated;
              const streamDenial = updateProcessingStreamHold(
                runSpec,
                telemetry.usageCost,
                ledger,
                lease.lease!.lease_id,
                adapter.id,
                attemptId,
              );
              if (streamDenial) {
                budgetStopped = streamBudgetDenied = true;
                budgetDenial ??= streamDenial;
                harnessError = streamDenial.reason;
                tryAbort.abort();
                void adapter.cancel?.(activeSessionId)?.catch(() => {});
                break;
              }
              // A TYPED final message wins verbatim over joined narration.
              answer.observe(ev);
              if (ev.type === "error")
                harnessError = ev.error ? redactSecrets(ev.error) : "harness emitted an error";
            }
          } catch (err) {
            harnessError = safeErrorMessage(err);
            if (isDispatchRefusal(err)) {
              processingRefusal = err; // an account-scoped one may still move on below
              if (!familyAccount.recordAccountRefusal(telemetry, err)) break;
              // #31: classify any other throw (watchdog timeout vs process crash) as typed.
            } else if (!recordAdapterThrow(telemetry, err)) break;
          }

          const newTransients = telemetry.transientFailures.slice(transientStart);
          const sawRetryable = newTransients.some((f) => f.retryable);
          const sawTypedLimit = telemetry.rateLimits.length > rateLimitStart;
          const reportSoFar = answer.text();
          const delivered = !harnessError && reportSoFar.length > 0 && !input.signal?.aborted;
          this.credentials.noteTryServed(refusal, telemetry.outputMarkers, delivered);
          // A budget stop ends the attempt; typed progress before it still served the account.
          if (streamBudgetDenied) break;
          const verdict = await continuity.afterTry({
            runSpec,
            nativeTry,
            harnessErrored: harnessError !== null,
            originalError: harnessError,
            aborted: input.signal?.aborted === true,
            requestRefused: Boolean(telemetry.requestRefusal),
            newTransients,
            sawTypedLimit,
            sawRetryable,
            answer,
            rawDeliverableEmpty: reportSoFar.length === 0,
            markers: telemetry.outputMarkers,
            lastLimit: telemetry.rateLimits.at(-1) ?? null,
            refusal,
            telemetry,
            singleNativeTry: routed.quotaAdmission.recentTimeout,
          });
          if (verdict.kind === "terminal") {
            poolExhausted = verdict.error;
            harnessError = harnessError
              ? `${harnessError}; ${safeErrorMessage(poolExhausted)}`
              : safeErrorMessage(poolExhausted);
            break;
          }
          if (verdict.kind === "break") break;
          spec = verdict.spec;
          // The next try is judged by its own dispatch, not this account's refusal.
          processingRefusal = null;
          harnessError = null;
          await sleep(verdict.delayMs);
        }
      } finally {
        live.release();
        input.signal?.removeEventListener("abort", onAbort);
        AC.settleGrantedAttemptLease({
          ledger,
          leaseId: lease.lease!.lease_id,
          attemptId,
          harnessId: adapter.id,
          costUsd: cost,
          costEstimated,
          authMode: telemetry.authMode,
          usageCost: telemetry.usageCost,
          preStreamFailureSource: "readonly-pre-stream",
        });
      }
      if (harnessError && !poolExhausted && !processingRefusal && !telemetry.requestRefusal) {
        emitTransientExhausted(
          (t, p) => log.emit(t, p),
          adapter.id,
          attemptId,
          telemetry,
          retryPolicy.maxRetries,
        );
      }
      attemptTelemetries.push({
        attemptId,
        harnessId: adapter.id,
        telemetry,
        harnessFallbackFrom: replacedHarness(priorHarness, adapter.id),
      });
      // D-16: the deliverable is the report. A3: an errored attempt with no
      // typed final contributes no report material (acceptedTryOutput).
      const roUnwrapped = unwrapAttemptAnswer(
        acceptedTryOutput(answer, harnessError !== null),
        harnessError !== null && !answer.hasFinal(),
        readonlyWorkMode,
        { sideToolReport: telemetry.sideToolWorkReport ?? undefined },
      );
      // Trim symmetrically with the plan path: a whitespace-only answer is not
      // a delivered report (the final-artifact wrapper heading would otherwise
      // make it read as present content by construction).
      const report = roUnwrapped.deliverable.trim();
      const unrecovered = unrecoveredToolErrors(telemetry);
      const webBlocked =
        !(processingRefusal instanceof AskReadinessRefusal) && webUnsatisfied(telemetry);
      const reportPresent = report.length > 0;
      if (!harnessError && webBlocked) {
        harnessError = webEvidenceFailure(telemetry.web);
      }
      harnessError ??= unrecoveredToolErrorFailure(unrecovered, reportPresent);
      const roFinalized = finalizeAttempt({
        deliverableEvidence: reportPresent,
        harnessErrored: harnessError !== null && !webBlocked,
        workReport: roUnwrapped.workReport,
        workReportSource: roUnwrapped.source,
        workReportViolation: roUnwrapped.contractViolation,
        workReportUnverified: roUnwrapped.unverified ?? null,
        interruption: attemptInterruption(telemetry),
      });
      // A broken WorkReport contract is a hard failure ONLY when the finalizer
      // ranked it so — a concurrent terminal context exhaustion outranks it
      // (interrupted, not a contract failure). Let the finalizer own precedence.
      if (!harnessError && roFinalized.outcomeClass === "contract_failure") {
        harnessError = `work_report contract: ${roUnwrapped.contractViolation}`;
      }
      const roFinish = await finishOrAttemptError(continuity, {
        runSpec: spec,
        errored: harnessError !== null,
        aborted: input.signal?.aborted === true,
        cancelReason: typeof input.signal?.reason === "string" ? input.signal.reason : null,
        workState: roFinalized.workState,
      });
      if (roFinish.error !== null) {
        finishFailed = true;
        harnessError = redactSecrets(roFinish.error);
      }
      setAttemptOutcome(telemetry, {
        deliverablePresent: roFinalized.deliverablePresent,
        gatesPassed: null,
        harnessErrored: harnessError !== null && !webBlocked,
        webRequiredUnsatisfied: webBlocked,
        workState: roFinalized.workState,
        // A read-only attempt that completed CLEANLY with an honestly empty
        // answer is a success with deliverable_present=false ("(no output)"),
        // never a fake contract failure — the trim above must not convert a
        // phantom deliverable into a phantom harness failure. Only the clean
        // finalizer class qualifies: contract failures, vetoes, and context
        // interruptions keep the strict deliverable requirement.
        emptyDeliverableAllowed: roFinalized.outcomeClass === "clean",
      });
      if (harnessError) {
        const status = webBlocked && roFinish.error === null ? "blocked" : "failed";
        log.emit("harness.completed", {
          harness_id: adapter.id,
          attempt_id: attemptId,
          status,
          error: harnessError,
          ...telemetrySummary(telemetry),
        });
        attempts.push({
          attemptId,
          harnessId: adapter.id,
          status,
          report,
          error: harnessError,
          telemetry,
          ...(processingRefusal instanceof AskReadinessRefusal
            ? { askRefusalReason: processingRefusal.fallbackReason }
            : {}),
          ...(roFinish.error !== null
            ? { finishFailed: true }
            : telemetry.requestRefusal
              ? { declaredFailure: requestRefusalFailure(telemetry.requestRefusal) }
              : poolExhausted || processingRefusal
                ? { declaredFailure: declaredFailure(processingRefusal ?? poolExhausted) }
                : {}),
          ...continuity.terminalFacts(roFinish.resumable),
        });
        launched.delete(tried);
        if (opts.deepScan) {
          await store.writeTextAsync(
            join(paths.findingsDir, `${attemptId}-error.md`),
            `# Explorer ${attemptId} failed\n\n${harnessError}\n`,
          );
        }
        return { status: "launched" };
      }
      // D-16 r8: an interrupted scout is a FAILED omission, never reducer input;
      // the sequential ask/audit winner folds at its own terminal (stays success).
      const scoutInterrupted = opts.deepScan && roFinalized.outcomeClass === "interrupted";
      log.emit("harness.completed", {
        harness_id: adapter.id,
        attempt_id: attemptId,
        status: scoutInterrupted ? "interrupted" : "success",
        ...telemetrySummary(telemetry),
      });
      attempts.push({
        attemptId,
        harnessId: adapter.id,
        status: scoutInterrupted ? "failed" : "success",
        report: report || "(no output)",
        error: scoutInterrupted ? interruptionDetail(roFinalized.reason) : null,
        telemetry,
        ...continuity.terminalFacts(roFinish.resumable),
      });
      launched.delete(tried);
      if (opts.deepScan) {
        const warningNote = toolWarnings(telemetry).length
          ? `\n\n> Tool warnings: ${toolWarnings(telemetry)
              .map((e) => `${e.tool}: ${e.summary}`)
              .join("; ")}\n`
          : "";
        const scoutTag = scoutInterrupted
          ? ` interrupted (${interruptionDetail(roFinalized.reason)})`
          : ` (${adapter.id})`;
        await store.writeTextAsync(
          join(paths.findingsDir, `${attemptId}${scoutInterrupted ? "-interrupted" : ""}.md`),
          `# Explorer ${attemptId}${scoutTag}\n\n${report || "(no output)"}${warningNote}\n`,
        );
      }
      return { status: "launched" };
    };

    try {
      if (opts.deepScan) {
        // Explorer swarm runs in parallel (bounded), mirroring parallel
        // candidates. The swarm has no continuation lane, so the launched/denied
        // return is unused here.
        await runParallelCandidates(
          adapters,
          this.deps.runtimeConcurrencyCaps,
          async (routed, idx) => {
            await runReadonlyAttempt(routed, idx);
          },
        );
      } else {
        // ask/audit: first success wins; a blocked attempt falls back to the next harness.
        let continuationCount = 0; // D-16d: one-shot budget across the chain
        for (const [idx, routed] of adapters.entries()) {
          if (input.signal?.aborted) break;
          const first = await runReadonlyAttempt(routed, idx);
          let last = attempts[attempts.length - 1];
          if (finishFailed) break;
          // D-16d: an eligible terminal context exhaustion gets ONE re-grounded fresh
          // session; on completion it supersedes the exhausted attempt.
          if (
            last?.status === "success" &&
            continuationCount === 0 &&
            !budgetStopped &&
            !routed.quotaAdmission.recentTimeout
          ) {
            const decision = decideContinuation({
              contextExhausted: last.telemetry.contextExhausted,
              contextExhaustedCause: last.telemetry.contextExhaustedCause,
              workStateCompleted: last.telemetry.outcome?.workState?.state === "completed",
              continuationCount,
              runKind: "read_only",
            });
            if (decision.eligible) {
              const exhausted = last;
              const packet = buildContinuationPacket(
                synthesizeContinuationRequest({
                  harness: exhausted.harnessId,
                  profileId: input.credentialProfileId ?? null,
                  priorPrompt: prompt,
                  priorOutput: exhausted.report,
                }),
              );
              // onLaunch fires only after the lease grant, so a denied lease neither
              // discloses a launch nor consumes the one-shot (run.continuation.denied).
              const outcome = await runReadonlyAttempt(
                routed,
                idx,
                undefined,
                packet.pointerLine ?? undefined,
                () => {
                  continuationCount += 1;
                  log.emit("run.continuation", {
                    from_attempt: exhausted.attemptId,
                    cause: last.telemetry.contextExhaustedCause,
                    continuation_count: continuationCount,
                    packet_turns: packet.continuity.disclosure.packetTurns,
                  });
                },
              );
              if (outcome.status === "budget_denied") {
                log.emit("run.continuation.denied", {
                  from_attempt: exhausted.attemptId,
                  cause: last.telemetry.contextExhaustedCause,
                  reason: outcome.reason,
                });
              } else {
                const cont = attempts[attempts.length - 1];
                if (cont && cont !== exhausted && (cont.status === "success" || finishFailed)) {
                  exhausted.status = "failed";
                  exhausted.error =
                    exhausted.error ?? "superseded by one-shot continuation (context exhausted)";
                  last = cont;
                }
              }
              if (finishFailed) break;
            }
          }
          const askRefusalReason = first.status === "launched" ? last?.askRefusalReason : undefined;
          if (askRefusalReason && (input.harnesses?.length || contract.strict_model)) break;
          if (
            last?.telemetry.effortResolution?.resolution === "rejected" ||
            last?.telemetry.billingRefused
          )
            break;
          // fallback_model: one same-harness retry on FAILURE (not blocks or max-turns, #299).
          const fallbackModel =
            contract.strict_model || routed.quotaAdmission.recentTimeout || askRefusalReason
              ? undefined
              : routed.settings?.fallbackModel;
          const firstModel =
            contract.routing_models[routed.adapter.id] ?? routed.settings?.defaultModel ?? null;
          if (familySelectionRefused(last?.declaredFailure, contract.routing_models, routed)) break;
          if (
            last &&
            last.status === "failed" &&
            !last.telemetry.requestRefusal &&
            !last.telemetry.turnLimitReached &&
            fallbackModel &&
            fallbackModel !== firstModel &&
            !budgetStopped &&
            !input.signal?.aborted
          ) {
            log.emit("route.fallback.started", {
              from_harness: last.harnessId,
              to_harness: last.harnessId,
              attempt_id: last.attemptId,
              reason: "fallback_model",
              fallback_model: fallbackModel,
            });
            await runReadonlyAttempt(routed, idx, fallbackModel);
            last = attempts[attempts.length - 1];
            if (last?.status === "success") {
              log.emit("route.fallback.completed", {
                harness_id: last.harnessId,
                attempt_id: last.attemptId,
                status: "success",
                reason: "fallback_model",
              });
            } else {
              log.emit("route.fallback.exhausted", {
                harness_id: last?.harnessId ?? routed.adapter.id,
                attempt_id: last?.attemptId ?? null,
                reason: "fallback_model",
              });
            }
          }
          if (finishFailed) break;
          if (!last) continue; // budget-denied slot
          if (last.telemetry.billingRefused) break; // including a refusal from the fallback model
          if (last.status === "success") {
            if (fallbackReason) {
              log.emit("route.fallback.completed", {
                harness_id: last.harnessId,
                attempt_id: last.attemptId,
                status: "success",
                reason: fallbackReason,
              });
              fallbackReason = null;
            }
            break;
          }
          const hasNext = idx < adapters.length - 1 && !budgetStopped;
          // Before handoff, only an implicit pool may continue on an eligible sibling.
          if (hasNext && (last.status === "blocked" || askRefusalReason)) {
            priorHarness = last.harnessId;
            fallbackReason = askRefusalReason ?? "web_evidence_unsatisfied";
            log.emit("route.fallback.started", {
              from_harness: last.harnessId,
              to_harness: adapters[idx + 1]?.adapter.id ?? null,
              attempt_id: last.attemptId,
              reason: fallbackReason,
              error: last.error,
            });
            continue;
          }
          // Terminal failure (non-web failure, or no remaining fallback).
          break;
        }
      }
    } finally {
      // All read-only attempts done (or threw) — reclaim scoped scratch and
      // injected API-route state. Vendor-owned native credentials were not copied.
      await roHome.dispose();
    }

    const candidateSummaries = attempts.map((a) => ({
      attemptId: a.attemptId,
      harnessId: a.harnessId,
      status: a.status,
    }));
    const carried = () => (opts.deepScan ? attempts : carryingAttempts(attempts, paths.root));
    const cancelledTerminal = () =>
      cancelledResult(
        log,
        runId,
        taskId,
        opts.mode,
        paths.root,
        candidateSummaries,
        () =>
          this.writeRunTelemetry(
            store,
            paths,
            contract,
            runId,
            taskId,
            opts.mode,
            attemptTelemetries,
            null,
          ),
        ledger.spend(),
        input.signal,
        store,
        undefined,
        resumableOf(carried(), "cancelled"),
        attempts,
      );
    if (input.signal?.aborted) return cancelledTerminal();

    const succeededReadonly = attempts.filter((a) => a.status === "success");
    const readonlyTerminal = {
      ...{ store, paths, log, runId, taskId, mode: opts.mode, ledger, attempts },
      ...{ attemptTelemetries, budgetStopped, budgetDenial },
      writeTelemetry: () =>
        this.writeRunTelemetry(
          store,
          paths,
          contract,
          runId,
          taskId,
          opts.mode,
          attemptTelemetries,
          null,
        ),
    };
    if (!opts.deepScan && succeededReadonly.length === 0)
      return readOnlyChainFailureResult({ ...readonlyTerminal, fallbackReason });
    const succeeded = succeededReadonly;
    if (opts.deepScan && succeeded.length === 0) return deepScanFailureResult(readonlyTerminal);
    const unsuccessful = attempts.filter((a) => a.status !== "success");
    // #27 / D-6: a multi-scout deep scan runs ONE bounded synthesis reducer over
    // the raw scout reports so the final artifact is a real merge, not a
    // concatenation. A single report (width-1) needs no merge; a failed/denied
    // reducer degrades to an HONEST raw scout bundle, never a fake synthesis. The
    // whole decision + reducer spawn lives in deepScanReducer.ts (its owner).
    let deepScanSynthesis: DeepScanSynthesis | null = null;
    let reducedReport: string | null = null;
    if (opts.deepScan) {
      ({ deepScanSynthesis, reducedReport } = await resolveDeepScanSynthesis(
        this.deepScanReducerDeps(input, contract, log, paths),
        {
          succeeded,
          adapters,
          budgetStopped,
          aborted: Boolean(input.signal?.aborted),
          taskId,
          goal: prompt,
          findingsDir: paths.findingsDir,
          ledger,
          log,
          paths,
          signal: input.signal,
          onHarnessEvent: input.onHarnessEvent,
          attemptTelemetries,
        },
      ));
    }
    // INV-116: a cancel that landed WHILE the bounded reducer ran (scouts done,
    // synthesis in flight) is a cancelled terminal — never a laundered success.
    if (input.signal?.aborted) return cancelledTerminal();
    const report = !opts.deepScan
      ? (succeeded[0]?.report ?? "(no output)")
      : reducedReport !== null
        ? reducedReport
        : rawScoutBundle({ succeeded, unsuccessful, status: deepScanSynthesis });
    await store.writeTextAsync(
      join(paths.finalDir, opts.artifactName),
      `# ${opts.title}\n\n${report}\n`,
    );
    // ask is the only read-only strategy that can carry a structured-output
    // contract (the boundary refuses the rest); validate the FINAL aggregate
    // (the reduced synthesis, or the honest bundle for a degraded scan) — never
    // the first scout's raw report — and never the titled artifact wrapper.
    if (opts.mode === "ask" && contract.output_schema) {
      finalizeStructuredOutput({
        store,
        finalDir: paths.finalDir,
        log,
        schema: contract.output_schema,
        answerText: opts.deepScan ? report : (succeeded[0]?.report ?? ""),
        transportStrictified: true,
      });
    }
    this.writeRunTelemetry(
      store,
      paths,
      contract,
      runId,
      taskId,
      opts.mode,
      attemptTelemetries,
      opts.deepScan ? null : (succeeded[0]?.attemptId ?? null),
      deepScanSynthesis,
    );
    log.emit("output.ready", {
      kind: opts.deepScan ? "report" : "answer",
      path: `final/${opts.artifactName}`,
    });
    if (opts.deepScan) {
      await store.writeYamlAsync(join(paths.finalDir, "explore-findings.yaml"), {
        mode: "explore",
        width,
        attempts: attempts.map((a) => ({
          attempt_id: a.attemptId,
          harness_id: a.harnessId,
          status: a.status,
          error: a.error,
          telemetry: telemetrySummary(a.telemetry),
        })),
        // Omissions account for EVERY unsuccessful explorer, including blocked ones.
        omissions: unsuccessful.map((a) => ({
          attempt_id: a.attemptId,
          harness_id: a.harnessId,
          status: a.status,
          error: a.error,
        })),
        read_only: true,
      });
      await store.writeTextAsync(
        join(paths.finalDir, "omissions.md"),
        `# Omissions\n\n${unsuccessful.map((a) => `- ${a.attemptId} / ${a.harnessId} (${a.status}): ${a.error}`).join("\n") || "- None recorded by the runner. Synthesis claims still require evidence checks."}\n`,
      );
    }
    let terminalFacts: RunOutcomeFacts = makeOutcomeFacts("succeeded");
    const reportBudgetTerminal = ledger.terminal();
    if (reportBudgetTerminal) {
      terminalFacts = makeOutcomeFacts("failed", { reason: reportBudgetTerminal });
    } else if (!opts.deepScan) {
      const winnerTelemetry = succeeded[0]?.telemetry;
      const winnerWorkState = winnerTelemetry?.outcome?.workState;
      if (winnerTelemetry?.contextExhausted && winnerWorkState?.state !== "completed") {
        terminalFacts = makeOutcomeFacts("interrupted", { reason: "context_capacity_exhausted" });
      } else if (
        winnerWorkState?.state === "needs_input" ||
        winnerWorkState?.state === "incomplete"
      ) {
        terminalFacts = makeOutcomeFacts("succeeded", {
          reason: winnerWorkState.state === "needs_input" ? "input_required" : "work_incomplete",
          work_state: winnerWorkState,
        });
      } else if (winnerWorkState) {
        terminalFacts = makeOutcomeFacts("succeeded", { work_state: winnerWorkState });
      }
    }
    const harnessLabel = attempts
      .map((a) => `${a.attemptId}:${a.harnessId}:${a.status}`)
      .join(", ");
    // A delivered report that still ends unsuccessfully or blocked keeps it and names every failed try.
    const reportPool = terminalPoolAttempts(terminalFacts, attempts);
    await store.writeTextAsync(
      join(paths.finalDir, "summary.md"),
      `# Run ${runId} (${opts.mode})\n\n- Harnesses: ${harnessLabel}\n- Lifecycle: ${terminalFacts.lifecycle}${terminalFacts.reason ? ` (${terminalFacts.reason})` : ""}\n\n${withPoolAttempts(report, reportPool)}\n`,
    );
    const reportProducerAttemptId =
      deepScanSynthesis?.status === "succeeded"
        ? deepScanSynthesis.reducer_attempt_id
        : !opts.deepScan || succeeded.length === 1
          ? succeeded[0]?.attemptId
          : null;
    await store.writeYamlAsync(join(paths.finalDir, "work_product.yaml"), {
      id: newId("wp"),
      kind: "report",
      source_task_id: taskId,
      ...(reportProducerAttemptId ? { producer_attempt_id: reportProducerAttemptId } : {}),
      files: Object.fromEntries([[opts.artifactName, join(paths.finalDir, opts.artifactName)]]),
      meta: {
        ...(!reportProducerAttemptId && succeeded.length > 1
          ? { scout_attempt_ids: succeeded.map((a) => a.attemptId) }
          : {}),
        harnesses: attempts.map((a) => a.harnessId),
        mode: opts.mode,
        intent: opts.intent,
        read_only: true,
      },
    });
    log.emit("work_product.emitted", { kind: "report", winner: reportProducerAttemptId ?? null });
    const workVetoed =
      terminalFacts.work_state?.state === "needs_input" ||
      terminalFacts.work_state?.state === "incomplete";
    if (terminalFacts.lifecycle !== "succeeded") {
      writeFailure(store, paths, {
        phase: "executor",
        category:
          terminalFacts.reason === "context_capacity_exhausted" ? "harness_error" : "budget",
        safeMessage: withPoolAttempts(
          `read-only report ended ${terminalFacts.lifecycle}${terminalFacts.reason ? ` (${terminalFacts.reason.replaceAll("_", " ")})` : ""}`,
          reportPool,
        ),
        poolAttempts: reportPool,
        runDir: paths.root,
        nextActions:
          terminalFacts.reason === "context_capacity_exhausted"
            ? ["Inspect the partial report", "Re-run with a narrower scope"]
            : ["Inspect the report artifacts", "Adjust the budget and retry"],
      });
      log.emit("run.failed", {
        lifecycle: terminalFacts.lifecycle,
        facts: terminalFacts,
        reason: terminalFacts.reason,
        phase: "executor",
        pool_attempts: reportPool,
        failure_ref: "final/failure.yaml",
        ...resumableTerminal(store, paths, carried(), true),
      });
    } else if (workVetoed) {
      log.emit("run.blocked", {
        lifecycle: terminalFacts.lifecycle,
        facts: terminalFacts,
        reason: terminalFacts.reason,
        pool_attempts: reportPool,
        ...resumableTerminal(store, paths, carried(), true),
      });
    } else {
      log.emit("run.completed", {
        lifecycle: terminalFacts.lifecycle,
        facts: terminalFacts,
        reason: terminalFacts.reason,
        ...resumableTerminal(store, paths, carried()),
      });
    }

    return {
      spendUsd: ledger.spend(),
      runId,
      taskId,
      mode: opts.mode,
      lifecycle: terminalFacts.lifecycle,
      facts: terminalFacts,
      winner: null,
      runDir: paths.root,
      summary: withPoolAttempts(report.slice(0, 400), reportPool),
      candidates: candidateSummaries,
    };
  }
}
