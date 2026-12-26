import type { AttemptExecutionEvidence, UsageCostSummary } from "@claudexor/schema";
import { eventPayload } from "./run-timeline.js";

type Knowledge = "exact" | "estimated" | "unknown";

const knowledgeOf = (value: unknown): Knowledge | undefined =>
  value === "exact" || value === "estimated" || value === "unknown" ? value : undefined;

/** What a reported amount is, by its origin's own word; `untyped` amounts come
 * from engines that recorded no origin at all. */
type AmountMeaning = "cash" | "valuation" | "unknown" | "untyped";
/** Summed amounts by meaning; a present key, zero included, was reported. */
type Amounts = Partial<Record<AmountMeaning, number>>;

const add = (amounts: Amounts, meaning: AmountMeaning, usd: number): void => {
  amounts[meaning] = (amounts[meaning] ?? 0) + usd;
};
const amountKind = (value: unknown): AmountMeaning | undefined =>
  value === "cash" || value === "valuation" || value === "unknown" ? value : undefined;
/** The settlement's own rule for a reported price: finite and never negative. */
const reported = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
/** Some amount's meaning is not known, so no component beside it is a total. */
const unclear = (amounts: Amounts): boolean =>
  amounts.unknown !== undefined || amounts.untyped !== undefined;

type Route = "managed_api_key" | "vendor_native";
const routeOf = (value: unknown): Route | undefined =>
  value === "managed_api_key" || value === "vendor_native" ? value : undefined;

/** A harness event's amount. `stated` is false when neither a basis nor an API-key
 * route says what it is, so its row may still name the meaning. */
interface ReportedUsage {
  usd: number;
  meaning: AmountMeaning;
  stated: boolean;
}
/** An attempt the run started, with its amounts except its latest usage's. */
interface EventAttempt {
  attemptId: string;
  harnessId: string;
  amounts: Amounts;
}
const usageSource = (payload: Record<string, unknown>): string =>
  JSON.stringify([payload["harness_id"], payload["attempt_id"]]);

/**
 * Every budget fact a run's events contribute, folded one event at a time in
 * file order, so a complete read and an appended-suffix read agree exactly.
 * decision.yaml, the contract and settings combine with it per projection.
 */
export interface BudgetEventFold {
  /** The last finite `budget.cash` spend and its ledger estimate flag. */
  lastCash: number | null;
  lastCashEstimated: boolean;
  /** The last finite `budget.cash` valuation, with its knowledge. */
  ledgerValuation: { usd: number | null; knowledge: Knowledge } | null;
  /** Some `budget.cash` named a component-aware valuation knowledge. */
  componentAware: boolean;
  cashKnowledge?: Knowledge;
  controllableCashKnowledge?: Knowledge;
  /** Amounts of the `budget.observation` spend rows. */
  rows: Amounts;
  /** Each source's latest usage amount while it has no row: a Stop or crash can
   * end the log between the two, and each amount counts once either way. */
  latestUsage: Map<string, ReportedUsage>;
  /** Amounts no row will mirror: their source reported again first, or reported
   * them outside a usage event. */
  rowless: Amounts;
  /** Each source's credential route, for the amounts that do not name one. */
  routes: Map<string, Route>;
  /** Started attempts by their usage source, in start order. A review panel's
   * aggregate belongs to none of them and counts in `rows` alone. */
  attempts: Map<string, EventAttempt>;
  /** An estimated observation or harness usage report. */
  observationEstimated: boolean;
  usageCostUsd: number;
  sawCost: boolean;
  sawUsage: boolean;
}

export function emptyBudgetFold(): BudgetEventFold {
  return {
    lastCash: null,
    lastCashEstimated: false,
    ledgerValuation: null,
    componentAware: false,
    rows: {},
    latestUsage: new Map(),
    rowless: {},
    routes: new Map(),
    attempts: new Map(),
    observationEstimated: false,
    usageCostUsd: 0,
    sawCost: false,
    sawUsage: false,
  };
}

/** A retained fold is never mutated; a later read continues this copy. */
export function copyBudgetFold(fold: BudgetEventFold): BudgetEventFold {
  const attempts = new Map<string, EventAttempt>();
  for (const [source, attempt] of fold.attempts)
    attempts.set(source, { ...attempt, amounts: { ...attempt.amounts } });
  return {
    ...fold,
    rows: { ...fold.rows },
    latestUsage: new Map(fold.latestUsage),
    rowless: { ...fold.rowless },
    routes: new Map(fold.routes),
    attempts,
  };
}

export function addBudgetEvent(fold: BudgetEventFold, ev: Record<string, unknown>): void {
  const payload = eventPayload(ev);
  if (ev["type"] === "budget.cash") {
    const cash = payload["cash_spend_usd"];
    if (typeof cash === "number" && Number.isFinite(cash)) {
      fold.lastCash = cash;
      fold.lastCashEstimated = cashEstimatedFromLedgerEvent(payload);
    }
    const knowledge = knowledgeOf(payload["valuation_knowledge"]);
    if (knowledge) fold.componentAware = true;
    const val = payload["valuation_usd"];
    if (typeof val === "number" && Number.isFinite(val)) {
      // Legacy budget.cash had no valuation-specific knowledge. A positive
      // token valuation is safely estimated; zero alone cannot prove that
      // valuation evidence existed.
      fold.ledgerValuation = knowledge
        ? { usd: knowledge === "unknown" ? null : val, knowledge }
        : { usd: val > 0 ? val : null, knowledge: val > 0 ? "estimated" : "unknown" };
    }
    fold.cashKnowledge = knowledgeOf(payload["cash_knowledge"]) ?? fold.cashKnowledge;
    fold.controllableCashKnowledge =
      knowledgeOf(payload["controllable_cash_knowledge"]) ?? fold.controllableCashKnowledge;
    return;
  }
  if (ev["type"] === "budget.observation" && payload["kind"] === "spend") {
    if (payload["estimated"] === true) fold.observationEstimated = true;
    addSpendRow(fold, payload);
    return;
  }
  if (ev["type"] === "harness.started") addAttempt(fold, payload);
  if (ev["type"] !== "harness.event") return;
  carryRoute(fold, payload);
  const usage = payload["usage"];
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return;
  fold.sawUsage = true;
  addAttempt(fold, payload);
  const { cost_usd: usd, cost_basis: basis, estimated } = usage as Record<string, unknown>;
  if (estimated === true) fold.observationEstimated = true;
  if (!reported(usd)) return;
  fold.usageCostUsd += usd;
  fold.sawCost = true;
  // Without a stated basis an API key's amount is billed, and what a vendor
  // login's amount is stays unknown until its row says so.
  const source = usageSource(payload);
  const route = routeOf(payload["credential_route"]) ?? fold.routes.get(source);
  const stated =
    amountKind((basis as Record<string, unknown> | null | undefined)?.["kind"]) ??
    (route === "managed_api_key" ? "cash" : undefined);
  const amount: ReportedUsage = {
    usd,
    meaning: stated ?? (route === "vendor_native" ? "unknown" : "untyped"),
    stated: stated !== undefined,
  };
  // The settlement counts a price on any event; only a usage event gets a row.
  if (payload["type"] === "usage") addUsage(fold, source, amount);
  else addRowless(fold, source, amount);
}

/** The route an attempt's try declared stays with its later events, as in the
 * settlement (`observeAttemptUsageEvent`): a new try starts without one, and an
 * adapter's auth switch replaces it. */
function carryRoute(fold: BudgetEventFold, payload: Record<string, unknown>): void {
  const own = routeOf(payload["credential_route"]);
  const detail = payload["payload"] as Record<string, unknown> | null | undefined;
  const mode =
    payload["type"] === "message" && detail?.["auth_switched"] === true
      ? detail["to_auth_mode"]
      : undefined;
  const route =
    mode === "api_key" ? "managed_api_key" : mode === "subscription" ? "vendor_native" : own;
  if (route) fold.routes.set(usageSource(payload), route);
  else if (payload["type"] === "started") fold.routes.delete(usageSource(payload));
}

function addRowless(fold: BudgetEventFold, source: string, amount: ReportedUsage): void {
  add(fold.rowless, amount.meaning, amount.usd);
  const attempt = fold.attempts.get(source);
  if (attempt) add(attempt.amounts, amount.meaning, amount.usd);
}

/** A lane writes an amount's row before it reads its next event, so an amount its
 * source has moved past without one stays without one. */
function addUsage(fold: BudgetEventFold, source: string, usage: ReportedUsage): void {
  const passed = fold.latestUsage.get(source);
  if (passed) addRowless(fold, source, passed);
  fold.latestUsage.set(source, usage);
}

function addAttempt(fold: BudgetEventFold, payload: Record<string, unknown>): void {
  const { attempt_id: attemptId, harness_id: harnessId } = payload;
  if (typeof attemptId !== "string" || typeof harnessId !== "string") return;
  const source = usageSource(payload);
  if (attemptId && harnessId && !fold.attempts.has(source))
    fold.attempts.set(source, { attemptId, harnessId, amounts: {} });
}

function addSpendRow(fold: BudgetEventFold, payload: Record<string, unknown>): void {
  const usd = payload["usd"];
  if (!reported(usd)) return;
  // A review panel's aggregate names its components and mirrors no usage event.
  const parts = (["cash", "valuation", "unknown"] as const).filter((kind) =>
    reported(payload[`${kind}_usd`]),
  );
  if (parts.length > 0) {
    const nonzero = parts.filter((kind) => payload[`${kind}_usd`] !== 0);
    for (const kind of nonzero) add(fold.rows, kind, payload[`${kind}_usd`] as number);
    if (nonzero.length === 0) add(fold.rows, "unknown", 0);
    return;
  }
  // A row mirrors its source's latest usage; one that names another amount or
  // contradicts the meaning that usage stated is an amount of its own.
  const source = usageSource(payload);
  const kind = amountKind(payload["amount_kind"]);
  const latest = fold.latestUsage.get(source);
  const mirrored =
    latest?.usd === usd && (!kind || !latest.stated || latest.meaning === kind)
      ? latest
      : undefined;
  if (mirrored) fold.latestUsage.delete(source);
  const meaning = kind ?? mirrored?.meaning ?? "untyped";
  add(fold.rows, meaning, usd);
  const attempt = fold.attempts.get(source);
  if (attempt) add(attempt.amounts, meaning, usd);
}

/** Every amount once: the rows', and the usage events' without a row. */
function allAmounts(fold: BudgetEventFold): Amounts {
  const amounts = { ...fold.rows };
  for (const meaning of Object.keys(fold.rowless) as AmountMeaning[])
    add(amounts, meaning, fold.rowless[meaning]!);
  for (const use of fold.latestUsage.values()) add(amounts, use.meaning, use.usd);
  return amounts;
}
const someMeaningRecorded = (amounts: Amounts): boolean =>
  Object.keys(amounts).some((meaning) => meaning !== "untyped");

export function foldBudgetEvents(events: readonly Record<string, unknown>[]): BudgetEventFold {
  const fold = emptyBudgetFold();
  for (const ev of events) addBudgetEvent(fold, ev);
  return fold;
}

/**
 * Pure subscription-VALUATION view (QA-023c/QA-017b), independent of the cash
 * truth. The owner-locked ledger settles native-subscription work to cash $0
 * while accumulating its token valuation on `budget.cash.valuation_usd`
 * (last-wins, cumulative). An UNKNOWN valuation (no usage ever reported — e.g.
 * a Cursor draft) stays NULL and is never coerced to a fake $0. Before the first
 * settlement, and for runs predating budget.cash, the fallback sums the reported
 * valuations, or every row when none states a meaning; zero alone proves no valuation.
 * As in a settlement, an amount of unknown meaning leaves the total unknown.
 */
export function budgetValuation(fold: BudgetEventFold): {
  valuationUsd: number | null;
  valuationKnowledge: Knowledge;
} {
  if (fold.ledgerValuation)
    return {
      valuationUsd: fold.ledgerValuation.usd,
      valuationKnowledge: fold.ledgerValuation.knowledge,
    };
  const amounts = allAmounts(fold);
  const usd = !someMeaningRecorded(amounts)
    ? fold.rows.untyped
    : unclear(amounts)
      ? undefined
      : amounts.valuation;
  return !usd
    ? { valuationUsd: null, valuationKnowledge: "unknown" }
    : { valuationUsd: usd, valuationKnowledge: "estimated" };
}

/**
 * Cash as the run's reported amounts state it, for a run no settlement or decision
 * has priced; null when nothing named an amount. Only amounts that are all cash make
 * a total, and an estimated one: a try may still be unpriced. Any other origin
 * leaves the total unknown, whatever cash was reported beside it. Amounts without
 * a recorded origin keep their legacy estimate, with no stated knowledge.
 */
export function reportedCash(
  fold: BudgetEventFold,
): { usd: number | null; knowledge?: "estimated" | "unknown" } | null {
  const amounts = allAmounts(fold);
  if (someMeaningRecorded(amounts))
    return amounts.cash !== undefined && Object.keys(amounts).length === 1
      ? { usd: amounts.cash, knowledge: "estimated" }
      : { usd: null, knowledge: "unknown" };
  if (fold.rows.untyped) return { usd: fold.rows.untyped };
  return fold.sawCost ? { usd: fold.usageCostUsd } : null;
}

/** Nothing has settled, and the events name at least one amount's meaning. A
 * settlement names neither its attempt nor a Delegate child's share, so after one
 * the events cannot tell which of their amounts it left out. */
export function statesUnsettledAmounts(fold: BudgetEventFold): boolean {
  return fold.lastCash === null && someMeaningRecorded(allAmounts(fold));
}

/** Each started attempt with the amounts its events report; one that reported none
 * has no `usageCost`, never a zero. */
export function eventAttemptExecution(fold: BudgetEventFold): AttemptExecutionEvidence[] {
  return [...fold.attempts].map(([source, { attemptId, harnessId, amounts: known }]) => {
    const amounts = { ...known };
    const latest = fold.latestUsage.get(source);
    if (latest) add(amounts, latest.meaning, latest.usd);
    const usageCost = eventUsageCost(amounts);
    return { attemptId, harnessId, ...(usageCost ? { usageCost } : {}) };
  });
}

/** An attempt's components in `UsageCostTracker`'s shape, with one difference: cash
 * named beside an unclear amount stays `estimated`, where the tracker says unknown.
 * Its reader sums known attempt cash, and `unknownUsd` already marks the attempt
 * incomplete. Never exact: the attempt may have worked past its last report. */
function eventUsageCost(amounts: Amounts): UsageCostSummary | undefined {
  if (Object.keys(amounts).length === 0) return undefined;
  const { cash, valuation, unknown, untyped } = amounts;
  return {
    cashUsd: Math.max(0, cash ?? 0),
    valuationUsd: Math.max(0, valuation ?? 0),
    unknownUsd: Math.max(0, (unknown ?? 0) + (untyped ?? 0)),
    cashKnowledge: cash === undefined ? "unknown" : "estimated",
    valuationKnowledge: valuation === undefined || unclear(amounts) ? "unknown" : "estimated",
  };
}

export function normalizeLegacyBudgetComponents(
  budget: {
    estimated?: boolean;
    spend_usd?: number | null;
    valuation_usd?: number | null;
    valuation_knowledge?: Knowledge;
  } | null,
  fold: BudgetEventFold,
): ReturnType<typeof budgetValuation> & { cashEstimated: boolean } {
  let cashEstimated = budget?.estimated ?? false;
  let { valuationUsd, valuationKnowledge } = budgetValuation(fold);
  const knowledge = budget?.valuation_knowledge;
  const valuation = budget?.valuation_usd;
  if (knowledge && typeof valuation === "number" && Number.isFinite(valuation)) {
    valuationKnowledge = knowledge;
    valuationUsd = knowledge === "unknown" ? null : valuation;
  } else if (valuationUsd === null && typeof valuation === "number" && valuation > 0) {
    valuationUsd = valuation;
    valuationKnowledge = "estimated";
  }
  if (
    knowledge === undefined &&
    !fold.componentAware &&
    cashEstimated &&
    budget?.spend_usd === 0 &&
    typeof valuation === "number" &&
    valuation > 0
  ) {
    cashEstimated = false;
  }
  return { valuationUsd, valuationKnowledge, cashEstimated };
}

export function cashEstimatedFromLedgerEvent(payload: Record<string, unknown>): boolean {
  const estimated = payload["estimated"] === true;
  const legacyExactZero =
    payload["valuation_knowledge"] === undefined &&
    estimated &&
    payload["cash_spend_usd"] === 0 &&
    typeof payload["valuation_usd"] === "number" &&
    payload["valuation_usd"] > 0;
  return estimated && !legacyExactZero;
}

/** Cash the finite cap governs. A new component-aware ledger receipt
 * distinguishes unknown from estimated zero; absence preserves historical
 * projection behavior. The controllable key is the cap-governed part; older
 * receipts carry only the reported total. An included route without a debit
 * receipt leaves the reported total unknown while this part stays known. */
export function controllableSpend(fold: BudgetEventFold, spendUsd: number | null): number | null {
  return (fold.controllableCashKnowledge ?? fold.cashKnowledge) === "unknown" ? null : spendUsd;
}

/** A current decision keeps an unknown total null beside its known cap-governed
 * part; that part still anchors the run budget projection. It names that part even
 * when both are unknown; a decision without the key predates the split, and its
 * null total states nothing. */
export function decisionCashAnchor(
  budget: { spend_usd?: number | null; controllable_cash_usd?: number | null } | undefined,
): { spendUsd: number | null; totalUnknown: boolean } {
  return {
    spendUsd: budget?.spend_usd ?? budget?.controllable_cash_usd ?? null,
    totalUnknown: budget?.spend_usd === null && budget.controllable_cash_usd !== undefined,
  };
}
