import type { EventLedger } from "./store-contracts.js";
import {
  CLAUDE_ORGANIZATION_DENIALS,
  ClaudeOrganizationDenials,
} from "./claude-credit-bindings.js";
import {
  CODEX_INCLUDED_USAGE,
  parseCodexIncludedUsage,
  type CodexIncludedUsage,
} from "./codex-included-usage.js";
import {
  CLAUDE_CREDIT_RETIREMENT,
  CODEX_CREDIT_RETIREMENT,
  parseCreditRetirement,
} from "./credit-retirement.js";
import { UNDATED_POLL, parseUndatedPoll, type UndatedPoll } from "./undated-polls.js";
import { POLICY_POLL, PolicyPoll, type AccountPolicyPolls } from "./account-policy-polls.js";
import { hashJson } from "@claudexor/util";
import {
  AccountResourcesInvalidated,
  AccountResourcesObserved,
  QUOTA_GAP_ABSENCE_REASONS,
  QuotaAbsenceReason,
  QuotaSnapshot as QuotaSnapshotSchema,
  QuotaWindowObservation,
  QuotaWindowSupersession,
  withCurrentQuotaScopes,
  type QuotaSnapshot,
  type AccountResourceObservation,
  type AccountResourceSnapshot,
  type AccountTarget,
  type ControlSetupJob,
} from "@claudexor/schema";
import { legacyV320Snapshot } from "./quota-registry-support.js";
export const RESOURCES_INVALIDATED = "quota.resources.invalidated";
export const RESOURCES_OBSERVED = "quota.resources.observed";
const UPSERTED = "quota.snapshot.upserted";
const WINDOW_OBSERVED = "quota.window.observed";
export const WINDOW_SUPERSEDED = "quota.window.superseded";
const SCOPED_PREPARED = "quota.snapshot.scoped_prepared";
export const REMOVED = "quota.subject.removed";
export const PROJECTION_UPDATED = "quota.projection.updated";
const REPLAY_TYPES = [
  RESOURCES_OBSERVED,
  RESOURCES_INVALIDATED,
  SCOPED_PREPARED,
  UPSERTED,
  WINDOW_OBSERVED,
  WINDOW_SUPERSEDED,
  CODEX_INCLUDED_USAGE,
  CLAUDE_CREDIT_RETIREMENT,
  CLAUDE_ORGANIZATION_DENIALS,
  CODEX_CREDIT_RETIREMENT,
  UNDATED_POLL,
  POLICY_POLL,
  REMOVED,
  PROJECTION_UPDATED,
];

// The marker only acknowledges publication. Credit retirements and funding
// denials affect only grants, which standalone review never uses. Track only types the replay needed,
// including setup saves when an older Claude spending switch survives.
export function affectsAdmission(type: string): boolean {
  return (
    type !== PROJECTION_UPDATED &&
    type !== CODEX_CREDIT_RETIREMENT &&
    type !== CLAUDE_CREDIT_RETIREMENT &&
    type !== CLAUDE_ORGANIZATION_DENIALS
  );
}

/** Before policy records existed, the ordinary Claude usage read already
 * stored its switch. Recover that one fact from the final resource projection.
 * A policy record (including an empty login marker) always takes precedence. */
export function restoreLegacySpending(
  journal: EventLedger,
  polls: AccountPolicyPolls,
  resources: Iterable<AccountResourceSnapshot>,
  now: () => Date,
): void {
  const legacy = new Map<string, PolicyPoll>();
  for (const { target, spending, credential_fingerprint } of resources) {
    const { harness, profile_id } = target;
    if (harness !== "claude" || !profile_id || credential_fingerprint) continue;
    const row = { harness, profile_id };
    if (polls.has(row) || spending.source !== "claude_oauth_usage") continue;
    const { observed_at, value, last_error, last_attempt_at, freshness } = spending;
    const extra = value?.length === 1 && value[0]?.id === "extra_usage" ? value[0].enabled : null;
    // The spending switch survives a failed refresh under its original
    // observation time. A failed sign-in or an unknown facet is no such gap.
    const gap = QuotaAbsenceReason.safeParse(last_error);
    const retained =
      freshness === "stale" &&
      (last_error === "not_reported" || (gap.success && QUOTA_GAP_ABSENCE_REASONS.has(gap.data)));
    if (
      typeof extra === "boolean" &&
      observed_at &&
      last_attempt_at &&
      Date.parse(last_attempt_at) <= now().getTime() &&
      (retained
        ? Date.parse(observed_at) <= Date.parse(last_attempt_at)
        : freshness === "fresh" && last_error === null && last_attempt_at === observed_at)
    )
      legacy.set(profile_id, { version: 1, target: row, observed_at, extra });
  }
  if (!legacy.size) return;
  // Resources can outlive a revoked login. Older engines also kept every
  // permitted setup job, even before they marked weeks undated on login.
  const retire = (id: string, at: string) => {
    const poll = legacy.get(id);
    if (poll && !(Date.parse(poll.observed_at) > Date.parse(at))) legacy.delete(id);
  };
  for (const { type, time, payload } of journal.records(0, [REMOVED, UNDATED_POLL])) {
    if (type === REMOVED) {
      const removed = payload as { harness?: unknown; subject_id?: unknown };
      if (removed.harness === "claude" && typeof removed.subject_id === "string")
        retire(removed.subject_id, time);
    } else {
      const mark = parseUndatedPoll(payload);
      if (mark?.scope === "any_request" && mark.target.harness === "claude")
        retire(mark.target.profile_id, time ?? mark.observed_at);
    }
  }
  if (legacy.size > 0) {
    for (const { time, payload } of journal.records(0, ["setup.job.saved"])) {
      const job = (payload as { job?: ControlSetupJob } | null)?.job;
      if (job?.harness !== "claude" || !job.execution?.permitIssuedAt) continue;
      for (const id of job.profileId ? [job.profileId] : [...legacy.keys()])
        retire(id, time ?? job.execution.permitIssuedAt);
      if (!legacy.size) break;
    }
  }
  for (const poll of legacy.values()) polls.set(poll, true);
}

/** Current producers already write the current scope representation; only a
 * restored record can carry a retired one. History keeps its original bytes. */
function restore(owner: { apply: (snapshot: QuotaSnapshot) => void }, snapshot: QuotaSnapshot) {
  const current = withCurrentQuotaScopes(snapshot);
  if (current) owner.apply(current);
}

/** Replay is part of QuotaRegistry's existing journal projection, not another store. */
export function replayQuotaJournal(
  journal: EventLedger,
  owner: {
    apply: (snapshot: QuotaSnapshot) => void;
    applyWindowSupersession: (value: QuotaWindowSupersession) => void;
    applyResources: (value: AccountResourceObservation) => void;
    invalidateResources: (target: AccountTarget, at: string) => void;
    remove: (harness: string, id: string | null, resources: boolean) => void;
    restoreIncludedUsage: (value: CodexIncludedUsage) => void;
    restoreClaudeDenials: (value: ClaudeOrganizationDenials) => void;
    restoreCreditRetirement: (
      value: NonNullable<ReturnType<typeof parseCreditRetirement>>,
      claude: boolean,
    ) => void;
    restoreUndatedPoll: (value: UndatedPoll) => void;
    restorePolicyPoll: (value: PolicyPoll) => void;
  },
) {
  let projectionSignature: string | null = null;
  let rawMutationAfterMarker = false;
  let pendingScoped: { seq: number; baseHash: string; snapshot: QuotaSnapshot } | null = null;
  for (const record of journal.records(0, REPLAY_TYPES)) {
    // Filtering must not make a formerly interrupted pair adjacent.
    if (pendingScoped && record.seq !== pendingScoped.seq + 1) pendingScoped = null;
    if (record.type === SCOPED_PREPARED) {
      const payload =
        typeof record.payload === "object" &&
        record.payload !== null &&
        !Array.isArray(record.payload)
          ? (record.payload as {
              version?: unknown;
              base_hash?: unknown;
              snapshot?: unknown;
            })
          : {};
      const snapshot = QuotaSnapshotSchema.safeParse(payload.snapshot);
      pendingScoped =
        payload.version === 1 && typeof payload.base_hash === "string" && snapshot.success
          ? {
              seq: record.seq,
              baseHash: payload.base_hash,
              snapshot: snapshot.data,
            }
          : null;
      continue;
    }
    if (record.type === UPSERTED) {
      const base = QuotaSnapshotSchema.parse(record.payload);
      const baseHash = hashJson(base);
      const committedScoped =
        pendingScoped !== null &&
        pendingScoped.baseHash === baseHash &&
        hashJson(legacyV320Snapshot(pendingScoped.snapshot)) === baseHash
          ? pendingScoped.snapshot
          : null;
      restore(owner, committedScoped ?? base);
      pendingScoped = null;
      rawMutationAfterMarker = true;
      continue;
    }
    // A scoped prepare commits only through the immediately following
    // matching legacy upsert. If the writer stopped or another record
    // intervened, ignore the incomplete prepare on replay.
    pendingScoped = null;
    if (record.type === CODEX_INCLUDED_USAGE) {
      const evidence = parseCodexIncludedUsage(record.payload);
      if (evidence) owner.restoreIncludedUsage(evidence);
      rawMutationAfterMarker = true;
      continue;
    }
    if (record.type === CLAUDE_ORGANIZATION_DENIALS) {
      owner.restoreClaudeDenials(ClaudeOrganizationDenials.parse(record.payload));
      continue;
    }
    if (record.type === CODEX_CREDIT_RETIREMENT || record.type === CLAUDE_CREDIT_RETIREMENT) {
      const retirement = parseCreditRetirement(record.payload);
      if (retirement)
        owner.restoreCreditRetirement(retirement, record.type === CLAUDE_CREDIT_RETIREMENT);
      continue;
    }
    if (record.type === UNDATED_POLL) {
      // Read by the weekly order alone (INV-135): no published projection waits for it.
      const mark = parseUndatedPoll(record.payload);
      if (mark) owner.restoreUndatedPoll(mark);
      continue;
    }
    if (record.type === POLICY_POLL) {
      owner.restorePolicyPoll(PolicyPoll.parse(record.payload));
      rawMutationAfterMarker = true;
      continue;
    }
    if (record.type === RESOURCES_INVALIDATED) {
      const value = AccountResourcesInvalidated.parse(record.payload);
      owner.invalidateResources(value.target, value.observed_at);
      rawMutationAfterMarker = true;
      continue;
    }
    if (record.type === RESOURCES_OBSERVED) {
      const { observation } = AccountResourcesObserved.parse(record.payload);
      owner.applyResources(observation);
      rawMutationAfterMarker = true;
      continue;
    }
    if (record.type === WINDOW_OBSERVED) {
      restore(owner, QuotaWindowObservation.parse(record.payload).snapshot);
      rawMutationAfterMarker = true;
      continue;
    }
    if (record.type === WINDOW_SUPERSEDED) {
      owner.applyWindowSupersession(QuotaWindowSupersession.parse(record.payload));
      rawMutationAfterMarker = true;
      continue;
    }
    if (record.type === REMOVED) {
      const payload = record.payload as {
        harness?: unknown;
        subject_id?: unknown;
        preserve_resources?: boolean;
      };
      // subject_id is null for a harness's default/native subject, which is
      // exactly the one a revocation retirement can name.
      if (
        typeof payload.harness === "string" &&
        (typeof payload.subject_id === "string" || payload.subject_id === null)
      ) {
        owner.remove(payload.harness, payload.subject_id, payload.preserve_resources !== true);
      }
      rawMutationAfterMarker = true;
    }
    if (record.type === PROJECTION_UPDATED) {
      const payload = record.payload as { projection_signature?: unknown };
      projectionSignature =
        typeof payload.projection_signature === "string" ? payload.projection_signature : null;
      rawMutationAfterMarker = false;
    }
  }
  return { rawMutationAfterMarker, projectionSignature };
}
