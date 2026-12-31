import { runCredentialProfileId } from "./run-credential-profile.js";
import { mkdirSync } from "node:fs";
import { captureSessionBindings } from "@claudexor/daemon";
import type {
  AccountEvidence,
  InteractionRegistry,
  LiveInputRegistry,
  ProjectThreadPort,
  CommandQueries,
  QuotaRegistry,
  ResourceStorePort,
  RunEventBus,
  RunnerFn,
} from "@claudexor/daemon";
import {
  assertCouncilWidth,
  type DelegationBudgetAuthority,
  type RunInput,
} from "@claudexor/orchestrator";
import { normalizeRunStartRequest } from "@claudexor/control-api";
import { loadConfig } from "@claudexor/config";
import { noProjectRepoRoot } from "@claudexor/util";
import {
  restoreRecordedRunReviewRequest,
  type ResourceAttachmentRef,
  RuntimeConcurrencyCaps,
  CapturedRunStart,
} from "@claudexor/schema";
import { assertPlanImplementReady } from "./plan-implement-readiness.js";
import { buildRunOrchestrator } from "./run-orchestrator.js";
import { delegationBeltForRun } from "./delegation-belt-descriptor.js";
import { accountsMigrationGate } from "./accounts-unified-migration.js";
import { preflightRunGitRequirement } from "./request-preflight.js";
import {
  assertThreadExecutionBinding,
  resolveThreadExecutionWorkspace,
  threadRunStartRequiresGit,
} from "./thread-execution-workspace.js";
import { reusedFolder } from "./reused-folder.js";
import {
  reconcileClaudeThread,
  threadRunResumeInputs,
  threadContinuityContext,
  turnContinuityRecord,
} from "./thread-continuity-context.js";
import { continuationForRun } from "./continue-from-run.js";
import { holdUnrecoveredRun } from "./orphan-sweeper.js";
import { createRunTimeLimit } from "./run-time-limit.js";
import { daemonRunScopeIndex } from "./run-scope-index.js";
import {
  preparationGitCapability,
  threadPreparationScope,
  withinPreparationScope,
} from "./thread-preparation-scope.js";
import { exactRetryProcessingIntent } from "./retry-processing.js";
import { oneShotRunInput } from "./one-shot-run-input.js";
import type { ModelLoginReadiness } from "./model-login-readiness.js";

/** Check the effective holder at the few session writes, never on streamed events. */
export function threadSessionHooks(
  threads: Pick<ProjectThreadPort, "recordSession" | "rejectSession">,
  threadId: string,
  turn: { turnId: string | null },
  current: ReturnType<typeof captureSessionBindings>,
): Required<Pick<RunInput, "onSessionObserved" | "onSessionAnswered" | "onSessionRejected">> {
  const record =
    (answered: boolean): NonNullable<RunInput["onSessionObserved"]> =>
    (harness, session, model, profile = null, cwd): boolean => {
      // A skipped holder write must leave the move's source backup in custody.
      if (!current(harness, profile)) return false;
      threads.recordSession(
        threadId,
        harness,
        session,
        model,
        profile,
        answered ? turn.turnId : null,
        cwd,
      );
      return true;
    };
  return {
    onSessionObserved: record(false),
    onSessionAnswered: record(true),
    onSessionRejected(harnessId: string, profileId: string | null, sessionId: string) {
      if (current(harnessId, profileId))
        threads.rejectSession(threadId, harnessId, profileId, sessionId);
    },
  };
}

/** Agent commands alone own projects, tool execution, and conversation continuity.
 * Model commands are dispatched before entering this run-normalization boundary. */
export function createDaemonAgentRunner(deps: {
  delegationBudgetAuthority: DelegationBudgetAuthority;
  quotaStore: () => QuotaRegistry;
  /** The store's account evidence graph: every run binds and reads the same one. */
  accounts: AccountEvidence;
  threads: ProjectThreadPort;
  commands: Pick<CommandQueries, "getByRunId" | "select">;
  interactions: InteractionRegistry;
  liveInputs: LiveInputRegistry;
  resources: () => ResourceStorePort;
  bus: RunEventBus;
  runtimeConcurrencyCaps?: RuntimeConcurrencyCaps;
  loginReadiness?: ModelLoginReadiness;
  /** `onCommitted`: told at the SQL terminal commit itself (the run's deadline closes then). */
  terminalPersistence?: (
    jobId: string,
    onCommitted?: () => void,
  ) => NonNullable<
    Parameters<ReturnType<typeof buildRunOrchestrator>["run"]>[0]["onTerminalPersist"]
  >;
  terminalStaging?: (
    jobId: string,
  ) => NonNullable<
    Parameters<ReturnType<typeof buildRunOrchestrator>["run"]>[0]["onTerminalStage"]
  >;
}): RunnerFn {
  const {
    delegationBudgetAuthority,
    quotaStore,
    threads,
    interactions,
    liveInputs,
    resources,
    bus,
    runtimeConcurrencyCaps = RuntimeConcurrencyCaps.parse({}),
  } = deps;
  const NO_PROJECT_ROOT = noProjectRepoRoot();
  return async (params, ctx) => {
    // A thread-bound run's caller-owned root is revalidated by the thread
    // resolver below as a durable, retryable refusal on the exact turn.
    const threadBound = typeof (params as { threadId?: unknown } | null)?.threadId === "string";
    const { deferredDefaults, ...request } = CapturedRunStart.parse(params);
    const p = {
      ...restoreRecordedRunReviewRequest(
        normalizeRunStartRequest(request, { deferExecutionWorkspaceAvailability: threadBound }),
      ),
      deferredDefaults,
    };
    const continuation = continuationForRun(p, deps.commands);
    const mode = p.mode;
    const noProjectAsk = mode === "ask" && p.scope.kind === "none";
    const repoRoot = p.scope.kind === "project" ? p.scope.root : NO_PROJECT_ROOT;
    const runConfig = loadConfig(repoRoot);
    if (p.council) assertCouncilWidth(p.n, runtimeConcurrencyCaps.max_council_members);
    if (noProjectAsk) mkdirSync(NO_PROJECT_ROOT, { recursive: true, mode: 0o700 });
    const { threadId, turnId } = threads.assertKnownIds(p.threadId, p.turnId);
    const sessionCurrent = threadId
      ? captureSessionBindings(
          deps.accounts.credentials,
          runConfig.global.credential_profiles,
          () => loadConfig(NO_PROJECT_ROOT).global.credential_profiles,
        )
      : undefined;
    assertThreadExecutionBinding(threadId ? threads.getThread(threadId) : undefined, p);
    // Plan readiness gate (QA-045 / D17): refuse an Implement whose frozen
    // plan still has open questions before workspace preparation or spending.
    // The daemon records plan_not_ready. Only an explicit readiness override
    // recorded at turn creation bypasses this run-start check.
    if (p.planRef && typeof p.planRef === "object") {
      const overridden =
        turnId != null && threads.getTurn(turnId)?.plan_readiness_overridden === true;
      if (!overridden) {
        const planRef = p.planRef as { runId: string; path: string };
        assertPlanImplementReady(planRef.runId, planRef.path);
      }
    }
    const deadlineHeld = ctx.deadlineScope?.holds() === true;
    // What a crashed daemon left running in the folder this start gets ends before
    // anything is prepared there, or the start is refused with the process named (#888).
    // On Windows a native launch can leave a pending ticket without a surviving root PID.
    const workFolder = reusedFolder({
      request: p,
      continuation,
      accessDefault: runConfig.trust.access_default,
      protectedPaths: runConfig.project.constraints.protected_paths,
      threads,
      commands: deps.commands,
      index: daemonRunScopeIndex(),
      signal: ctx.signal,
      deadlineHeld,
    });
    await workFolder?.recheck();
    // The preparation's own short process scope. A job with a run-deadline/1
    // record opens it first (its warden takes the marker over before any Git
    // child) and runs its whole preparation inside it; any other job opens it
    // only when a tree is really made, as before. Success settles it.
    const preparation = threadPreparationScope(
      daemonRunScopeIndex(),
      ctx.jobId,
      deadlineHeld ? (marker) => ctx.deadlineScope!.attach(marker) : undefined,
      p.scope.kind === "project" ? [repoRoot] : [],
    );
    const {
      executionRoot: threadExecutionRoot,
      inPlace,
      projectGitInitialization,
    } = await withinPreparationScope(preparation, deadlineHeld, async () => {
      // Thread turns own a durable job before this fresh Git check. A
      // missing/stub installation therefore records a replayable refusal on
      // the exact turn, and Retry re-runs this boundary without changing any
      // request fields. No worktree or provider exists yet. Its Git child
      // stops with the job (and joins the preparation scope of a deadline job).
      if (turnId)
        await preflightRunGitRequirement(p, {
          requiresGit: (request) =>
            threadRunStartRequiresGit(
              request,
              threadId ? threads.getThread(threadId) : undefined,
              runConfig.project.constraints.protected_paths,
              runConfig.trust.access_default,
            ),
          ...(deadlineHeld
            ? { gitCapability: preparationGitCapability(preparation, ctx.signal) }
            : {}),
        });
      return resolveThreadExecutionWorkspace({
        threadId,
        repoRoot,
        mode,
        access: p.access,
        accessDefault: runConfig.trust.access_default,
        requestedInPlace: p.execution.isolation === "live",
        workspaceKind: p.execution.workspaceKind,
        protectedPaths: runConfig.project.constraints.protected_paths,
        threads,
        // This job is already running: Stop reaches its thread worktree preparation.
        signal: ctx.signal,
        preparation: {
          ...preparation,
          beforeUse: async (tree) => {
            await workFolder?.beforeUse?.(tree);
            await preparation.noteFolder?.(tree);
          },
          beforeProjectMutation: workFolder?.beforeProjectMutation,
        },
      });
    });
    const executionRoot = p.execution.workspaceRoot ?? threadExecutionRoot;
    const threadTurnBinding = {
      turnId: turnId ?? null,
      bind(runId: string) {
        if (!threadId) return;
        const id =
          turnId ??
          threads.createTurn(threadId, p.prompt, {
            parentRunId: typeof p.parentRunId === "string" ? p.parentRunId : null,
          }).id;
        try {
          threads.bindTurnRun(id, runId);
          this.turnId = id;
        } catch (error) {
          // The job already has a run id, so pre-run refusal handling won't reach this turn.
          // Only a reserved turn has an accepted request that Turn Retry can replay.
          threads.setTurnEnqueueError(id, {
            code: "thread_binding_failed",
            message: "The run could not be linked to this turn. No assistant started.",
            retryable: !!turnId,
            required_actions: [turnId ? "Retry this turn." : "Send the message again."],
            context: {},
          });
          throw error;
        }
      },
    };
    // INV-135 precedence: explicit per-turn profile > thread sticky >
    // unpinned; an explicit NULL forces unpinned (release wave round-11).
    if (!p.harnesses?.length || p.harnesses.includes("claude"))
      await reconcileClaudeThread(threads, threadId, sessionCurrent, {
        profiles: runConfig.global.credential_profiles,
        repoRoot,
      });
    const requestedProfileId = runCredentialProfileId(
      p,
      (id) => threads.getThread(id)?.credential_profile_id,
    );
    // Credit checks and ordinary admission must see the same explicit pin.
    // A thread's automatic lane binding is never a pin.
    const orchestrator = buildRunOrchestrator({
      accounts: deps.accounts,
      p: { ...p, credentialProfileId: requestedProfileId },
      delegationBudgetAuthority,
      quotaStore,
      accountsMigrationGate,
      runtimeConcurrencyCaps,
      loginReadiness: deps.loginReadiness,
    });
    const continuityContext = threadContinuityContext({
      threads,
      threadId,
      turnId,
      profileId: requestedProfileId,
      // Asked again for every lane and earlier turn: the compact row, never the full record.
      recordedRunDir: (runId) => deps.commands.select({ ids: [runId] })[0]?.runDir,
    });
    const delegationBelt = delegationBeltForRun(p.delegate === true, p.paidBudget);
    const timeLimit = createRunTimeLimit(p, ctx);
    return orchestrator
      .run({
        ...oneShotRunInput(p),
        onTerminalPersist: deps.terminalPersistence?.(ctx.jobId, () =>
          ctx.deadlineScope?.terminalCommitted(),
        ),
        onTerminalStage: deps.terminalStaging?.(ctx.jobId),
        onEventPersist: (event) => {
          // The owning journal partition is the durable terminal
          // authority. EventLog runs this before committing RunFacts.
          threads.recordRunEvent(p, event);
        },
        onEvent: (event) => {
          // Native quota intake belongs to the dispatch-bound observer. A
          // presentation event is not a second, profile-less observation.
          // Live listeners observe only after journal + RunFacts commit;
          // durable replay stays authoritative if publish throws.
          try {
            bus.publish(event);
          } catch {}
        },
        onInteraction: (ctx2) => interactions.register(ctx2, p),
        interactionTimeoutMs: runConfig.global.interaction_timeout_ms,
        // Live messages (POST /v2/runs/:id/messages): each agent attempt is a
        // steering target for its own lifetime; the registry answers typed.
        onLiveAttempt: (attempt) => liveInputs.register(attempt),
        threadId,
        executionRoot,
        continuation:
          continuation.retain && daemonRunScopeIndex().windowsJobsDir?.()
            ? { ...continuation, onRetentionUnconfirmed: holdUnrecoveredRun }
            : continuation,
        retryOf: p.retryOf ?? null,
        projectGitInitialization,
        ...(preparation.prunedDescendants() ? { preparationPrunedDescendants: true } : {}),
        unconfirmedPreviousRuns: workFolder?.unconfirmed,
        onAccessResolved: workFolder?.assertAccess,
        ...threadRunResumeInputs(threads, threadId, requestedProfileId),
        ...(threadId && sessionCurrent
          ? threadSessionHooks(threads, threadId, threadTurnBinding, sessionCurrent)
          : {}),
        // Continuity facts (INV-137): cheap thread-store data; the engine
        // reads prior outputs + git anchor itself and does the packet math.
        threadContinuity: continuityContext,
        threadTurnBinding,
        onContinuityResolved: threadId
          ? (tid, disclosure) => threads.setTurnContinuity(tid, turnContinuityRecord(disclosure))
          : undefined,
        credentialProfileId: requestedProfileId,
        parentRunId: p.parentRunId ?? null,
        delegatedFromRunId: p.delegatedFromRunId ?? null,
        delegationAdmissionId: ctx.jobId,
        attachments: turnId
          ? (threads.getTurn(turnId)?.attachments ?? [])
          : resources().resolve((p as { attachments?: ResourceAttachmentRef[] }).attachments, {
              owner: "command",
              id: ctx.jobId,
            }),
        // Belt descriptor (D32): built once per delegate run with the parent
        // budget snapshot; injected into agent lanes whose adapter can host
        // MCP servers. Null when delegate is off (no belt).
        delegationBelt,
        processingIntent: exactRetryProcessingIntent(p, deps.commands, repoRoot),
        inPlace,
        signal: timeLimit.signal,
        stopSender: ctx.stopSender,
        onRunStart: (info) => {
          ctx.onRunStart?.(info);
          timeLimit.started(info);
        },
        onRunScopeOpened: async ({ marker }) => {
          await ctx.deadlineScope?.attach(marker);
          await workFolder?.record(marker, executionRoot);
        },
      })
      .finally(() => {
        timeLimit.dispose();
      });
  };
}
