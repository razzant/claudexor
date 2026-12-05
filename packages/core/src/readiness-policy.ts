import type { PaidBudget } from "@claudexor/schema";
import type { DiagnosticGeneration } from "./adapter.js";

/** Maximum age of a positive physical doctor/login probe. Reuse never renews it. */
export const DOCTOR_TTL_MS = Number(process.env.CLAUDEXOR_DOCTOR_TTL_MS ?? 90_000);

type Positive<T> = { key: string; at: number; value: T };

/** Dated admission facts under an exact identity (INV-135). Only physical
 * observations publish. Their start order is independent of the clock used for expiry. */
type Observation<T, R> = {
  latest: number;
  fact?: Positive<T>;
  retirement?: { of: Positive<T>; at: number; reason: R };
};

export class DatedPositives<T, R = never> {
  private readonly scopes = new Map<string, Observation<T, R>>();
  private sequence = 0;

  get(scope: string, key: string | null, reuse = true): T | undefined {
    const entry = this.scopes.get(scope);
    const fact = entry?.fact;
    if (fact && fact.key === key) {
      const age = Date.now() - fact.at;
      if (age >= 0 && age < DOCTOR_TTL_MS) return reuse ? structuredClone(fact.value) : undefined;
    }
    if (entry) delete entry.fact;
    return undefined;
  }

  /** Capture the exact fact before an inconclusive check can take time. A
   * later result can replace or retire it, but never refresh this witness. */
  witness(scope: string, key: string | null, maxAgeMs: number) {
    const fact = this.scopes.get(scope)?.fact;
    if (!fact || fact.key !== key) return undefined;
    const isCurrent = () => {
      const age = Date.now() - fact.at;
      return this.scopes.get(scope)?.fact === fact && age >= 0 && age < maxAgeMs;
    };
    const retirementReason = (): R | undefined => {
      const retirement = this.scopes.get(scope)?.retirement;
      if (retirement?.of !== fact) return undefined;
      const age = Date.now() - retirement.at;
      return age >= 0 && age < maxAgeMs ? structuredClone(retirement.reason) : undefined;
    };
    return isCurrent()
      ? { value: structuredClone(fact.value), isCurrent, retirementReason }
      : undefined;
  }

  /** Start a physical observation. Finish with its dated fact, or empty on refusal. */
  observe(scope: string): (fact?: Positive<T> | "preserve", reason?: R, at?: number) => void {
    const entry: Observation<T, R> = this.scopes.get(scope) ?? { latest: 0 };
    this.scopes.set(scope, entry);
    const order = ++this.sequence;
    return (fact, reason, at = Date.now()) => {
      if (order < entry.latest) return;
      entry.latest = order;
      const of = entry.fact ?? entry.retirement?.of;
      entry.retirement =
        of && reason !== undefined ? { of, at, reason: structuredClone(reason) } : undefined;
      // A successful display observation clears a prior refusal without granting
      // admission or refreshing the time or identity of a positive observation.
      if (fact !== "preserve") entry.fact = fact && structuredClone(fact);
    };
  }

  /** Detaching the entry also fences observations still holding it. */
  drop(matches: (scope: string) => boolean = () => true, keep?: (value: T) => boolean): void {
    for (const [scope, entry] of this.scopes) {
      if (!matches(scope)) continue;
      if (entry.fact && keep?.(entry.fact.value)) entry.latest = ++this.sequence;
      else this.scopes.delete(scope);
    }
  }
}

/** The ONE rule for diagnostic generation: only a finite $0 effective paid
 * budget forbids it. Every other budget (unlimited, finite > 0, unresolved)
 * keeps today's probes; spend itself stays with the budget ledger. */
export function diagnosticGenerationFor(budget: PaidBudget | undefined): DiagnosticGeneration {
  return budget?.kind === "finite" && budget.maxUsd === 0 ? "forbidden" : "allowed";
}

/** The ONE Ask-only gate of that mode: only an ordinary read-only Ask (the run's own mode,
 * not its Deep Scan strategy) ever withholds paid diagnostics; static admission and the
 * orchestrator's readiness probe both ask here. */
export function isOrdinaryAsk(request: { mode?: string; deepScan?: boolean }): boolean {
  return request.mode === "ask" && request.deepScan !== true;
}

/** Shared not-run detail for a proof withheld by `diagnosticGeneration: "forbidden"`. */
export const DIAGNOSTIC_GENERATION_WITHHELD =
  "verification not run: paid diagnostic generation is disabled because no paid budget remains for this Ask";
