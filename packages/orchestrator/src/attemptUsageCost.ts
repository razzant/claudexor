import type {
  CostKnowledge,
  HarnessEvent,
  ProcessingCostBasis,
  UsageCostBasis,
  UsageCostSummary,
} from "@claudexor/schema";
import {
  attemptUsageCostSettlement,
  reportedCashKnowledge,
  reportedUsageCostUsd,
  unknownCostSettlement,
  UsageCostTracker,
  type BudgetLedger,
  type BudgetSettlement,
  type ObservedUsageAmounts,
} from "@claudexor/budget";
import type { EventLog } from "@claudexor/event-log";
import {
  preparationStopsOf,
  PreparationCancelled,
  PreparationStopped,
  terminationDisclosure,
  unconfirmedTerminationOf,
} from "@claudexor/workspace";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import type { AppliedAttemptFacts } from "./delegatedHome.js";
import { producedRecord, type CollectedOutputs } from "./producedOmissions.js";

export interface AttemptUsageCost {
  cashUsd: number;
  valuationUsd: number;
  unknownUsd: number;
  cashEstimated: boolean;
  valuationEstimated: boolean;
  readonly cashKnowledge?: CostKnowledge;
  readonly valuationKnowledge?: CostKnowledge;
  readonly unknownPaidUsd?: number;
  /** Included work whose route reported no actual debit (reported cash unknown). */
  readonly allowanceDebitUnobserved?: boolean;
  /** Meanings a usage event reported an amount for, zero included. */
  readonly observedAmounts?: ObservedUsageAmounts;
  /** Meaning of the latest reported amount. */
  readonly lastAmountKind?: UsageCostBasis["kind"] | null;
}

const usageTrackers = new WeakMap<AttemptUsageCost, UsageCostTracker>();
const dispatchedCredits = new WeakMap<
  AttemptUsageCost,
  { sessionId: string; basis: ProcessingCostBasis }
>();

/** The final engine admission is evidence even if the vendor never emits a
 * start or usage frame. It contributes no fabricated amount. */
export function noteCreditUsageInterval(
  cost: AttemptUsageCost,
  sessionId: string,
  basis: ProcessingCostBasis,
): void {
  const tracker = trackerFor(cost);
  const evidence = { processing_cost_basis: basis };
  tracker.startAttempt(evidence);
  tracker.observeEvent("local_session", evidence);
  dispatchedCredits.set(cost, { sessionId, basis });
}

export interface AttemptFailureCost {
  totalUsd: number;
  estimated: boolean;
  settlement: BudgetSettlement;
}

/**
 * Settle a granted attempt lease exactly where its owning outer finally runs.
 * Before telemetry exists, the honest settlement is unknown (no fabricated
 * zero); after preparation, the normal route-aware usage settlement applies.
 */
export function settleGrantedAttemptLease(args: {
  ledger: Pick<BudgetLedger, "settle">;
  leaseId: string;
  attemptId: string;
  harnessId: string;
  costUsd: number;
  costEstimated: boolean;
  authMode?: "local_session" | "api_key" | null;
  usageCost?: AttemptUsageCost;
  preStreamFailureSource: string;
}): void {
  args.ledger.settle(
    args.leaseId,
    args.usageCost
      ? attemptUsageCostSettlement(
          args.costUsd,
          args.costEstimated,
          args.attemptId,
          args.harnessId,
          args.authMode ?? null,
          args.usageCost,
        )
      : unknownCostSettlement(args.preStreamFailureSource),
  );
}

/** `harness.started`: the attempt enters its execution path once its preparation is
 * done (not proof of a native spawn); `extra` adds that site's own facts. */
export function emitHarnessStarted(
  log: Pick<EventLog, "emit">,
  harnessId: string,
  attemptId: string,
  knobs: { webPolicy: string; ignored: readonly string[] },
  extra: Record<string, unknown> = {},
): void {
  log.emit("harness.started", {
    harness_id: harnessId,
    attempt_id: attemptId,
    external_context_policy: knobs.webPolicy,
    ...(knobs.ignored.length > 0 ? { ignored_settings: knobs.ignored } : {}),
    ...extra,
  });
}

/** True for a preparation step's stop: a strategy that owns its cancelled
 * terminal (with its own remedies) ends through it instead of rethrowing. */
export function preparationStopped(error: unknown): error is PreparationStopped {
  return error instanceof PreparationStopped;
}

/** Release an undispatched lease on Stop. Only a pure stop completes here.
 * A concurrent copy failure takes the same attempt path as any other error. */
export function attemptErrorAfterStop(
  err: unknown,
  args: {
    ledger: Pick<BudgetLedger, "cancel">;
    leaseId: string;
    log: Pick<EventLog, "emit">;
    harnessId: string;
    attemptId: string;
  },
): { error: unknown } | null {
  if (!preparationStopped(err)) return { error: err };
  args.ledger.cancel(args.leaseId);
  if (err instanceof PreparationCancelled && err.cause !== undefined) return { error: err.cause };
  // Cancelled either way (the user's stop); an end that was not proven is a
  // separate disclosure with what stays held until a read proves it.
  args.log.emit("harness.completed", {
    harness_id: args.harnessId,
    attempt_id: args.attemptId,
    status: "cancelled",
    phase: "workspace",
    ...preparationTerminationFacts(err),
  });
  return null;
}

type PreparationFacts = ReturnType<typeof preparationStopsOf>;

/** The failed step's observation, kept unchanged in its attempt event. */
function preparationTerminationFacts(error: unknown): PreparationFacts {
  const unconfirmed = unconfirmedTerminationOf(error);
  if (!unconfirmed) return {};
  const heldBase = (error as { heldBase?: unknown }).heldBase;
  return {
    termination_unconfirmed: terminationDisclosure(unconfirmed),
    held: typeof heldBase === "string" ? [heldBase] : [],
  };
}

/** Candidate and synthesis failures share the same event producer. The caller
 * keeps its error, status and settlement; only preparation carries these facts. */
export function failedCompletion(
  error: unknown,
  message: string,
  attemptId: string,
  phase: "workspace" | "harness",
  harnessId?: string,
): Record<string, unknown> {
  return {
    ...(harnessId ? { harness_id: harnessId } : {}),
    attempt_id: attemptId,
    status: "failed",
    error: message,
    phase,
    ...(phase === "workspace" ? preparationTerminationFacts(error) : {}),
  };
}

export class AttemptPostStreamError extends Error {
  constructor(
    cause: unknown,
    readonly attemptCost: AttemptFailureCost,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "AttemptPostStreamError";
  }
}

/** Preserve already-observed route-specific spend across fallible (awaited) persistence. */
export async function withAttemptFailureCost<T>(
  work: () => Promise<T>,
  attemptCost: AttemptFailureCost,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw new AttemptPostStreamError(error, attemptCost);
  }
}

/** Settle every lease owner from the same post-stream error truth. */
export function attemptFailureCost(
  error: unknown,
  fallbackSource: string,
  fallbackCashUsd?: number,
): AttemptFailureCost {
  if (error instanceof AttemptPostStreamError) return error.attemptCost;
  const carriedCashUsd =
    typeof (error as { costUsd?: unknown })?.costUsd === "number" &&
    Number.isFinite((error as { costUsd: number }).costUsd) &&
    (error as { costUsd: number }).costUsd >= 0
      ? (error as { costUsd: number }).costUsd
      : fallbackCashUsd;
  return {
    totalUsd: carriedCashUsd ?? 0,
    // An ordinary zero-cost setup failure keeps the legacy exact-zero card.
    // A positive scalar with UNKNOWN settlement knowledge must never look exact.
    estimated: (carriedCashUsd ?? 0) > 0,
    settlement: unknownCostSettlement(fallbackSource, carriedCashUsd),
  };
}

/** What an attempt has already made when it throws, for its caller's record of it. */
export interface RetainedAttempt {
  telemetry?: AttemptTelemetry;
  outputs?: CollectedOutputs;
}

/** One durable failure shape for race and convergence artifact fallbacks. */
export function attemptFailureRecord(
  attemptId: string,
  harnessId: string,
  cost: AttemptFailureCost,
  phase: "workspace" | "harness",
  message: string,
  /** What the attempt ACTUALLY ran under. REQUIRED (no default): the success
   * record carries these, and a failure record that quietly omitted them would
   * leave a delegated caller unable to tell a confined attempt that crashed
   * from an unconfined one that did. */
  applied: AppliedAttemptFacts,
  outputs?: CollectedOutputs,
): Record<string, unknown> {
  return {
    attempt_id: attemptId,
    harness_id: harnessId,
    cost_usd: cost.totalUsd,
    cost_estimated: cost.estimated,
    errored: true,
    phase,
    errors: [message],
    ...(outputs && producedRecord(outputs)),
    ...applied,
  };
}

export function newAttemptUsageCost(): AttemptUsageCost {
  const cost: AttemptUsageCost = {
    cashUsd: 0,
    valuationUsd: 0,
    unknownUsd: 0,
    cashEstimated: false,
    valuationEstimated: false,
  };
  const tracker = new UsageCostTracker(cost);
  usageTrackers.set(cost, tracker);
  Object.defineProperties(cost, {
    cashKnowledge: { enumerable: false, get: () => tracker.snapshot().cashKnowledge },
    valuationKnowledge: { enumerable: false, get: () => tracker.snapshot().valuationKnowledge },
    unknownPaidUsd: { enumerable: false, get: () => tracker.unknownPaidUsd },
    allowanceDebitUnobserved: {
      enumerable: false,
      get: () => tracker.snapshot().allowanceDebitUnobserved,
    },
    observedAmounts: { enumerable: false, get: () => tracker.snapshot().observedAmounts },
    lastAmountKind: { enumerable: false, get: () => tracker.lastAmountKind },
  });
  return cost;
}

/** Attempt-record projection. Reported cash stays unknown when an included
 * route reported no actual debit, while settlement keeps the controllable fact. */
export function attemptUsageCostSummary(cost: AttemptUsageCost): UsageCostSummary {
  return {
    cashUsd: cost.cashUsd,
    valuationUsd: cost.valuationUsd,
    unknownUsd: cost.unknownUsd,
    cashKnowledge: reportedCashKnowledge(
      cost.cashKnowledge ?? "unknown",
      cost.allowanceDebitUnobserved,
    ),
    valuationKnowledge: cost.valuationKnowledge ?? "unknown",
  };
}

/** One clean attempt's routing cost sample. Null means unpriced and clears the
 * average. The only zero sample is a reported cash receipt with a known total:
 * included work without a receipt, a zero valuation and an earlier unpriced
 * interval are not evidence that the route is free. */
export function attemptRoutingCostSample(costUsd: number, usage: AttemptUsageCost): number | null {
  if (costUsd > 0) return costUsd;
  const receipt = usage.observedAmounts?.cash === true && usage.cashUsd === 0;
  const total = reportedCashKnowledge(
    usage.cashKnowledge ?? "unknown",
    usage.allowanceDebitUnobserved,
  );
  return receipt && total !== "unknown" ? 0 : null;
}

/** Observe one event and return the route to carry into the next event. */
export function observeAttemptUsageEvent(
  cost: AttemptUsageCost,
  event: HarnessEvent,
  previousMode: "local_session" | "api_key" | null,
): "local_session" | "api_key" | null {
  const tracker = trackerFor(cost);
  const credit = dispatchedCredits.get(cost);
  const currentCredit = credit?.sessionId === event.session_id ? credit : undefined;
  if (currentCredit) event = { ...event, processing_cost_basis: currentCredit.basis };
  let mode = event.type === "started" ? null : previousMode;
  if (event.type === "started" && !currentCredit) tracker.startAttempt();
  if (event.credential_route === "vendor_native") mode = "local_session";
  else if (event.credential_route === "managed_api_key") mode = "api_key";
  else if (currentCredit) mode = "local_session";
  if (event.type === "message" && event.payload?.["auth_switched"] === true) {
    if (event.payload["to_auth_mode"] === "subscription") mode = "local_session";
    else if (event.payload["to_auth_mode"] === "api_key") mode = "api_key";
  }
  tracker.observeEvent(mode, event);
  const usd = reportedUsageCostUsd(event);
  if (usd !== undefined) {
    const receiptMode =
      event.credential_route === "vendor_native"
        ? "local_session"
        : event.credential_route === "managed_api_key"
          ? "api_key"
          : mode;
    tracker.observeUsage(receiptMode, usd, event.usage?.estimated === true, event);
  }
  if (event.type === "completed") tracker.finishAttempt();
  return mode;
}

function trackerFor(cost: AttemptUsageCost): UsageCostTracker {
  let tracker = usageTrackers.get(cost);
  if (!tracker) {
    tracker = new UsageCostTracker(cost);
    usageTrackers.set(cost, tracker);
  }
  return tracker;
}
