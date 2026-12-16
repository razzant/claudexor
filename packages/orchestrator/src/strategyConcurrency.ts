import {
  MAX_DEEP_SCAN_WIDTH_DEFAULT,
  MAX_PARALLEL_CANDIDATES_DEFAULT,
  type BudgetLease,
  type CostEvidence,
  type ExternalContextPolicy,
  type Intent,
  type RuntimeConcurrencyCaps,
} from "@claudexor/schema";
import type { BudgetLedger } from "@claudexor/budget";
import type { EventLog } from "@claudexor/event-log";
import type { BudgetDenial } from "./budgetFailure.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import { emitPoolDegraded } from "./runSupport.js";
import { runBounded } from "./run-bounded.js";

/** Select the strategy's slots from the ranked pool and disclose AUTO omissions. */
export function selectCandidateSlots(
  ordered: RoutedAdapter[],
  requestedN: number,
  allowDuplicateFill: boolean,
  log: EventLog | undefined,
  pool: Pick<Parameters<typeof emitPoolDegraded>[1], "requestedHarnesses" | "droppedLanes">,
): RoutedAdapter[] {
  // Do not hide an AUTO omission by duplicating a survivor, except when
  // Deep Scan needs scout coverage rather than distinct harnesses.
  const width =
    pool.droppedLanes.length > 0 && !allowDuplicateFill
      ? Math.min(requestedN, ordered.length)
      : requestedN;
  const out: RoutedAdapter[] = [];
  for (let i = 0; i < width; i++) out.push(ordered[i % ordered.length]!);
  emitPoolDegraded(log, {
    ...pool,
    requestedN,
    effectiveN: out.length,
    effectiveHarnesses: [...new Set(out.map((lane) => lane.adapter.id))],
  });
  return out;
}

/** Width and lane selection for Ask/deep-scan share one requested/effective receipt. */
export async function resolveReadOnlyCandidates(args: {
  input: RunInput;
  prompt: string;
  deepScan: boolean;
  externalContextPolicy: ExternalContextPolicy;
  caps?: RuntimeConcurrencyCaps;
  log: EventLog;
  resolve(input: RunInput, allowDuplicateFill: boolean): Promise<RoutedAdapter[]>;
}): Promise<{ adapters: RoutedAdapter[]; width: number }> {
  const { input, deepScan, externalContextPolicy, caps, log } = args;
  const requested = deepScan
    ? Math.max(input.n ?? 4, 1)
    : externalContextPolicy === "off"
      ? 1
      : Math.min(Math.max(input.n ?? 2, 1), 3);
  const width = deepScan
    ? Math.min(requested, caps?.max_deep_scan_width ?? MAX_DEEP_SCAN_WIDTH_DEFAULT)
    : requested;
  // Deep-scan repeats a surviving harness to reach scout coverage; ordinary
  // Ask is a distinct-harness fallback chain and must never repeat a lane.
  const adapters = await args.resolve({ ...input, prompt: args.prompt, n: width }, deepScan);
  if (!deepScan) {
    const seen = new Set<string>();
    return {
      width,
      adapters: adapters.filter(({ adapter }) => {
        if (seen.has(adapter.id)) return false;
        seen.add(adapter.id);
        return true;
      }),
    };
  }
  if (width < requested) {
    const effectiveHarnesses = [...new Set(adapters.map(({ adapter }) => adapter.id))];
    emitPoolDegraded(log, {
      requestedHarnesses: input.harnesses ?? effectiveHarnesses,
      effectiveHarnesses,
      requestedN: requested,
      effectiveN: width,
      droppedLanes: [],
    });
  }
  return { adapters, width };
}

/** The same configured worker limit governs best-of candidates and deep-scan scouts. */
export function parallelCandidateLimit(caps: RuntimeConcurrencyCaps | undefined): number {
  return caps?.max_parallel_candidates ?? MAX_PARALLEL_CANDIDATES_DEFAULT;
}

export function runParallelCandidates<T>(
  items: T[],
  caps: RuntimeConcurrencyCaps | undefined,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  return runBounded(items, parallelCandidateLimit(caps), work);
}

/** Same reservation and denial evidence for first-wave and queued candidates. */
export function reserveCandidateSlot(
  ledger: BudgetLedger,
  log: EventLog,
  input: {
    taskId: string;
    attemptId: string;
    harnessId: string;
    intent: Intent;
    cost: CostEvidence | undefined;
  },
): { lease: BudgetLease; denial?: never } | { lease?: never; denial: BudgetDenial } {
  const result = ledger.reserve(input);
  const { attemptId, harnessId } = input;
  log.emit("budget.lease.created", {
    granted: result.granted,
    reason: result.reason,
    attempt_id: attemptId,
    harness_id: harnessId,
  });
  return result.granted
    ? { lease: result.lease! }
    : {
        denial: {
          code: result.denied ?? "hard_cap",
          reason: result.reason ?? "budget lease denied",
          harnessId,
          attemptId,
        },
      };
}
