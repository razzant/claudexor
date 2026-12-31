import {
  AccountResourceObservation,
  ClaudeCreditPoll,
  AccountResetGrant,
  ContentHash,
  QuotaSnapshot as QuotaSnapshotSchema,
  QuotaAbsence as QuotaAbsenceSchema,
  accountResourceSourceHarnesses,
  type AccountResourceTarget,
} from "@claudexor/schema";
import type { QuotaRefreshResult } from "./quota-poll-lanes.js";
import { resourceKey } from "./quota-resources.js";

const resourcePoll = AccountResourceObservation.extend({
  claude_credit: ClaudeCreditPoll.optional(),
  claude_active_grants: AccountResetGrant.shape.usable_now.unwrap().array().optional(),
  codex_precheck_digest: ContentHash.regex(/^sha256:[a-f0-9]{64}$/).nullish(),
});

export function validatedRefreshBatches(
  settled: PromiseSettledResult<QuotaRefreshResult>[],
  target?: AccountResourceTarget,
) {
  const batches: Array<Required<QuotaRefreshResult> | null> = [];
  const failures: string[] = [];
  // Validate EVERY fulfilled source batch before the first durable write.
  // Declaration order below, not completion order, remains the deterministic
  // authority for both snapshot writes and first-claim absence precedence.
  for (const result of settled) {
    if (result.status === "rejected") {
      failures.push(result.reason instanceof Error ? result.reason.message : String(result.reason));
      batches.push(null);
      continue;
    }
    try {
      batches.push({
        codexCreditPayers: (result.value.codexCreditPayers ?? []).filter(
          (row) => !target || (target.harness === "codex" && row.profileId === target.profile_id),
        ),
        resources: (result.value.resources ?? [])
          .map((value) => resourcePoll.parse(value))
          .filter((value) => !target || resourceKey(value.target) === resourceKey(target)),
        snapshots: result.value.snapshots
          .filter(
            (value) =>
              !target ||
              (value.subject.harness === target.harness &&
                value.subject.subject_id === target.profile_id),
          )
          .map((snapshot) => QuotaSnapshotSchema.parse(snapshot)),
        absences: (result.value.absences ?? [])
          .filter(
            (value) =>
              !target ||
              (value.subject.harness === target.harness &&
                value.subject.subject_id === target.profile_id),
          )
          .map((absence) => QuotaAbsenceSchema.parse(absence)),
      });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      batches.push(null);
    }
  }
  // An all-cooled full cycle (running empty, skips disclosed) is a served
  // last-known response, not a failure; only attempted-and-failed sources
  // make the cycle unavailable.
  if (settled.length > 0 && batches.every((batch) => batch === null)) {
    throw Object.assign(new Error(`quota refresh failed: ${failures.join("; ")}`), {
      code: "quota_refresh_unavailable",
      status: 503,
    });
  }
  return batches;
}

export function refreshCoverage(
  batches: ReturnType<typeof validatedRefreshBatches>,
  skipped: ReadonlyArray<{ subject?: import("@claudexor/schema").QuotaSubject }>,
) {
  const subjects = [
    ...batches.flatMap((batch) => [
      ...(batch?.snapshots ?? []).map((value) => value.subject),
      ...(batch?.absences ?? []).map((value) => value.subject),
    ]),
    ...skipped.flatMap((row) => (row.subject ? [row.subject] : [])),
  ].flatMap((subject) =>
    subject.subject_id === null
      ? []
      : [resourceKey({ harness: subject.harness, profile_id: subject.subject_id })],
  );
  return [
    ...subjects,
    ...batches.flatMap((batch) =>
      (batch?.resources ?? []).map((value) => resourceKey(value.target)),
    ),
  ];
}

/** Exact management targets may be disabled and therefore absent from the
 * routing universe. Include them once without widening the source sweep. An
 * API-key target keeps the managed-key route its source paces it under. */
export function refreshSubjects(
  subjects: readonly import("@claudexor/schema").QuotaSubject[] = [],
  target?: AccountResourceTarget,
) {
  if (!target) return subjects;
  return [
    ...subjects.filter((s) => s.harness !== target.harness || s.subject_id !== target.profile_id),
    {
      harness: target.harness,
      subject_id: target.profile_id,
      credential_route: accountResourceSourceHarnesses("api_key").has(target.harness)
        ? ("managed_api_key" as const)
        : ("vendor_native" as const),
      plan_label: null,
    },
  ];
}

export function refreshCycleCovers(
  cycle: {
    target?: AccountResourceTarget;
    scopeVendor: string | null;
    coveredTargets: readonly string[];
  },
  target?: AccountResourceTarget,
  scope?: { vendor: string | null },
): boolean {
  return target
    ? cycle.target
      ? resourceKey(cycle.target) === resourceKey(target)
      : cycle.scopeVendor === null && cycle.coveredTargets.includes(resourceKey(target))
    : scope
      ? !cycle.target && (cycle.scopeVendor === null || cycle.scopeVendor === scope.vendor)
      : cycle.scopeVendor === null && !cycle.target;
}
