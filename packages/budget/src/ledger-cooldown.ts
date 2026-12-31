import type {
  BudgetObservation,
  CredentialRoute,
  QuotaSnapshot,
  CreditAdmission,
} from "@claudexor/schema";
import {
  includedClaudeFableWindow,
  ordinaryClaudeWindow,
  quotaConstraintAppliesToRequestKind,
} from "@claudexor/schema";
import { quotaConstraintAppliesToModel } from "./quota-model-scope.js";

/** Live rate-limit refusals stay independent of the snapshot window they may accompany. */
export function liveCooldownActive(
  observations: readonly BudgetObservation[],
  credentialRoute: CredentialRoute | undefined,
  credentialSubjectId: string | null | undefined,
  model: string | null | undefined,
  now: number,
): boolean {
  return observations.some((observation) => {
    if (
      credentialSubjectId !== undefined &&
      (observation.subject_id ?? null) !== credentialSubjectId
    )
      return false;
    if (
      credentialRoute !== undefined &&
      observation.credential_route !== undefined &&
      observation.credential_route !== credentialRoute
    )
      return false;
    if (
      !quotaConstraintAppliesToRequestKind(observation) ||
      !quotaConstraintAppliesToModel(observation, model)
    )
      return false;

    if (!observation.cooldown_until) return false;
    const time = Date.parse(observation.cooldown_until);
    return Number.isFinite(time) && time > now;
  });
}

/** A validated credit decision can replace only ordinary included text windows. */
export function quotaCooldownActive(
  snapshots: readonly QuotaSnapshot[],
  harnessId: string,
  credentialRoute: CredentialRoute,
  credentialSubjectId: string | null | undefined,
  now: number,
  model: string | null | undefined,
  credit: CreditAdmission | undefined,
): boolean {
  const creditWindowCovered = (
    snapshot: QuotaSnapshot,
    constraint: QuotaSnapshot["constraints"][number],
  ) =>
    credentialRoute === "vendor_native" &&
    credit?.harnessId === harnessId &&
    credit.profileId === credentialSubjectId &&
    (harnessId === "claude"
      ? (snapshot.source === "claude_oauth_usage" ||
          snapshot.source === "claude_rate_limit_event") &&
        (ordinaryClaudeWindow(constraint) ||
          includedClaudeFableWindow(constraint, snapshot.subject.plan_label, model))
      : ["codex_app_server", "codex_app_server_event", "codex_rollout"].includes(snapshot.source) &&
        [
          "codex:primary",
          "codex:secondary",
          "default:primary",
          "default:secondary",
          "primary",
          "secondary",
        ].includes(constraint.id) &&
        !constraint.applies_to_models?.length &&
        !constraint.applies_to_model_prefixes?.length &&
        constraint.applies_to_request_kinds?.length === 1 &&
        constraint.applies_to_request_kinds[0] === "text");
  return snapshots.some((snapshot) =>
    snapshot.constraints.some((constraint) => {
      if (
        !quotaConstraintAppliesToRequestKind(constraint) ||
        !quotaConstraintAppliesToModel(constraint, model)
      )
        return false;
      const cooldown = constraint.cooldown_until
        ? Date.parse(constraint.cooldown_until)
        : Number.NaN;
      const reset = constraint.resets_at ? Date.parse(constraint.resets_at) : Number.NaN;
      return (
        (Number.isFinite(cooldown) && cooldown > now) ||
        (constraint.used_ratio !== null &&
          !creditWindowCovered(snapshot, constraint) &&
          constraint.used_ratio >= 1 &&
          Number.isFinite(reset) &&
          reset > now)
      );
    }),
  );
}
