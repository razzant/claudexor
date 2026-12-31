/**
 * Quota and catalog fit of an account's prepared selector: a listed `family/`
 * member or an exact Cursor `context/` expansion. Reuse ordinary account choice
 * and typed dispatch refusal; reselection keeps the requested family and level or exact pair.
 */
import {
  ModelFamilyUnresolvedError,
  abortSignalFromSpec,
  supportsModelContextSelectors,
  supportsModelFamilySelectors,
  type PreparedHarnessProcessing,
} from "@claudexor/core";
import {
  REOPENING_UNKNOWN_REFUSAL_CODE,
  isModelFamilySelector,
  parseModelContextSelector,
  type AuthPreference,
  type CredentialProfile,
  type HarnessManifest,
  type HarnessRunSpec,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import type { ReviewCandidateInput, ReviewerSpec } from "@claudexor/review";
import { quotaConstraintAppliesToModel } from "@claudexor/budget";
import {
  credentialPoolExhausted,
  poolCauseRow,
  poolRefusalRows,
  profileQuotaBlock,
  type PoolExhaustionCandidate,
} from "./credential-cooldown.js";
import { limitSubjectRoute } from "./credential-profile-rotation.js";
import { authModeForPreference } from "./auth-route-classification.js";
import { AskReadinessRefusal } from "./account-admission-refusal.js";
import {
  quotaRefusalBasis,
  quotaRefusalResetsAt,
  quotaRefusalWithScope,
} from "./quota-refusal-scope.js";
import { AccountRules, carrySelectedLogin, heldByRule } from "./account-policy.js";
import type { LimitedAccount } from "./account-policy.js";
import {
  armNativeQuotaAssertion,
  assertPendingAssignment,
  implicitModelFact,
} from "./native-quota-assertion.js";
export {
  admitFamilyMember,
  assertPendingAssignment,
  armNativeQuotaAssertion,
} from "./native-quota-assertion.js";
import { selectorSentModel } from "./selector-sent-model.js";
import { classifyAdapterThrow } from "./transientClassify.js";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import type { LaneAccountSubject } from "./lane-admission.js";
import type { RoutedAdapter } from "./orchestrator.js";
import type {
  OrchestratorCredentials,
  ReviewerProfileResolutionInput,
} from "./orchestrator-credentials.js";

/** A refusal before any send that only the RUNNING account caused. */
export type AccountScopedRefusal = Error & { accountScoped: true; code?: string };

export function isAccountScopedRefusal(err: unknown): err is AccountScopedRefusal {
  return err instanceof Error && (err as { accountScoped?: unknown }).accountScoped === true;
}

export type FamilyMemberBlockOptions = {
  fromFamilySelector?: boolean;
  /** The send's resolved auth preference: an explicit one whose mode the lane's
   * manifest declares names the default subject's route when the readiness
   * estimate could not (#121). */
  authPreference?: AuthPreference | null;
  /** The writer knows it is sending on the native route, not a preflight guess. */
  nativeSend?: true;
  /** The same invocation already sent its first turn on this account. */
  continuing?: boolean;
  /** Final handoff check after asynchronous preparation, limited to the new rules. */
  accountPolicyOnly?: boolean;
  limitedProfiles?: ReadonlySet<LimitedAccount>;
  /** The native credit gate owns coverage of the provider window. */
  credit?: boolean;
};

/** The auth modes the lane's manifest declares it can accept (`auth_modes`:
 * capability, not readiness); absent = unknown, so no preference names a route. */
export type DeclaredAuthModes = HarnessManifest["auth_modes"] | null | undefined;

export interface FamilyMemberBlock {
  (
    profile: CredentialProfile | null,
    member: string | null,
    options?: FamilyMemberBlockOptions,
  ): AccountScopedRefusal | null;
  loginGeneration?: () => AccountRules["bindingGeneration"];
}

export function familyMemberBlock(
  /** Read for the account being judged, so a shared allowance can speak for each of its rows. */
  snapshots: (profileId: string | null) => readonly QuotaAdmissionSnapshot[],
  harnessId: string,
  defaultRoute: "local_session" | "api_key" | null,
  declared?: DeclaredAuthModes,
  readHeadroomThreshold?: () => number,
  policy?: { rules: () => AccountRules; pinned: boolean; bound?: string | null },
): FamilyMemberBlock {
  const check: FamilyMemberBlock = (profile, member, options) => {
    const subject = profile?.profile_id ?? null;
    // A named row decides by its own credential kind. The default subject is
    // keyed by the route the send rides: an unknown estimate must not widen to
    // every route, or a vendor_native cooldown refuses an explicit api_key send.
    const route = limitSubjectRoute(
      profile,
      options?.nativeSend
        ? "local_session"
        : (defaultRoute ?? preferenceRoute(options?.authPreference, declared)),
    );
    const rules = profile && route === "local_session" ? policy?.rules() : undefined;
    const rule = profile && rules?.of(profile.profile_id);
    const who = subject ? `credential profile "${subject}"` : "the default credentials";
    const held = (why: string) =>
      Object.assign(new Error(`${who} (${harnessId}): ${why}; the task was not sent`), {
        accountScoped: true as const,
        category: "harness_unavailable",
        code: "credential_pool_exhausted",
      });
    let sharedLimit = false;
    if (profile && rules && policy && !options?.continuing) {
      const hold = rules.assignmentHold(profile, policy);
      if (hold) return held(hold);
      sharedLimit = rules.sharersOf(options?.limitedProfiles ?? []).includes(profile.profile_id);
    }
    const shared = sharedLimit ? held("shares an allowance already refused in this attempt") : null;
    if (options?.credit) {
      const read = () => snapshots(subject);
      const reserve = profile && rules?.creditHold(profile, read, member, undefined, policy?.bound);
      return reserve ? held(reserve) : shared;
    }
    // On handback only the native writer's collective checks remain.
    const protectedRow = rule && (rule.weeklyKeepPercent > 0 || rule.sharedWith.length > 0);
    if (options?.accountPolicyOnly && !protectedRow) return shared;
    // Use the router's exact model scope, never consumer-alias containment.
    const exact = snapshots(subject).map((snapshot) => ({
      ...snapshot,
      constraints: snapshot.constraints.filter((c) => quotaConstraintAppliesToModel(c, member)),
    }));
    const { breach, block } =
      profile &&
      route === "local_session" &&
      (options?.nativeSend || (protectedRow && !options?.continuing))
        ? (rules ?? new AccountRules({ registry: [], harnessId })).limits({
            snapshots: exact.filter((s) => s.subject.credential_route === "vendor_native"),
            profile: { ...profile, harness_id: harnessId },
            headroomThreshold: readHeadroomThreshold?.() ?? 1,
            model: member,
            continuing: options?.continuing,
          })
        : {
            breach: null,
            block: profileQuotaBlock(
              rules?.readings(exact, subject) ?? exact,
              harnessId,
              subject,
              route,
              member,
            ),
          };
    const quotaRefusal = quotaRefusalBasis(breach, block);
    if (!quotaRefusal) return shared;
    const resetsAt = quotaRefusalResetsAt(breach, block);
    const fromSelector = options?.fromFamilySelector ?? member !== null;
    const target =
      member === null
        ? "this request"
        : fromSelector
          ? `"${member}", the member its family selector resolved to`
          : `"${member}"`;
    const error = new Error(
      `${who} (${harnessId}) cannot send ${target}: ` +
        (quotaRefusal.basis === "owner_reserve" && breach?.weekly_keep_percent
          ? heldByRule({ excluded: null }, breach)
          : `${block?.reopening === "unknown" ? "the vendor denied usage without a reopening time" : quotaRefusal.basis === "owner_reserve" ? "the saved quota reserve was reached" : quotaRefusal.basis === "provider_window" ? "an observed vendor window is spent" : "a vendor cooldown is active"} ` +
            `(${quotaRefusal.constraintId ?? "cooldown"}${resetsAt ? `; resets ${resetsAt}` : ""})`) +
        "; the task was not sent",
    );
    const typed = Object.assign(error, {
      accountScoped: true as const,
      // A refusal with no reopening time never wears a code a timer heals (#558).
      code:
        block?.reopening === "unknown"
          ? REOPENING_UNKNOWN_REFUSAL_CODE
          : "subscription_window_exhausted",
      category: "harness_unavailable",
      resetsAt,
      quotaRefusal,
    });
    quotaRefusalWithScope(typed, {
      harness: harnessId,
      profileId: subject,
      model: member,
      constraintId: quotaRefusal.constraintId,
    });
    return typed;
  };
  if (policy) check.loginGeneration = () => policy.rules().bindingGeneration;
  return check;
}

/** The family-account seam a run's admission hands its routes. */
export interface FamilyAccountAdmission {
  memberBlock(
    harnessId: string,
    defaultRoute: "local_session" | "api_key" | null,
    declared?: DeclaredAuthModes,
  ): FamilyMemberBlock;
  /** The ordinary account choice for this lane with `excluded` left out, or
   * null when the lane is pinned, profile-less, or no other account admits. */
  reselect(
    harnessId: string,
    model: string | null,
    defaultRoute: "local_session" | "api_key" | null,
    excluded: ReadonlySet<string>,
  ): Promise<CredentialProfile | null>;
  /** The lane re-admitted whole on `profile` (`admitLaneAccount`): route,
   * verification, pin and that account's own readiness, nothing of the last. */
  subject(route: RoutedAdapter, profile: CredentialProfile): Promise<LaneAccountSubject>;
  /** Records the pool verdict the family decision reached over the accounts it
   * tried and the rest (`route.account.pool_exhausted`), in place of the one
   * `reselect` reached over the rest alone. */
  poolExhausted?(harnessId: string, verdict: Error & { resetsAt?: string | null }): void;
}

/**
 * Prepare on the admitted account. A spent prepared id or an absent family
 * lets ordinary account choice re-admit the whole lane, each account once.
 *
 * Only absent families defer the first catalog refusal to spawn unless
 * `unserved: "refuse"` requires it now. A sole spent account keeps its own
 * quota code and reset; a spent id among several accounts or a cause in the
 * remaining pool uses the ordinary pool verdict. Absence is not quota evidence,
 * and inconclusive Ask readiness keeps its retryable refusal without a reset.
 * Known refusals carry `familyUnserved`; an unread/empty list stays deferred.
 * Stop ends without a verdict; unexpected account-choice errors propagate.
 */
export async function prepareFamilyAccount<A extends { profile: CredentialProfile | null }>(args: {
  harnessId: string;
  model: string | null;
  defaultRoute: "local_session" | "api_key" | null;
  /** The send's resolved auth preference and the modes its manifest declares:
   * they name the default subject's route when `defaultRoute` cannot (#121). A
   * function is read on each account, as that account's send would resolve it. */
  authPreference?: AuthPreference | null | (() => AuthPreference | null);
  declared?: DeclaredAuthModes;
  admission: () => A;
  admit: (profile: CredentialProfile) => Promise<void>;
  restore: (admission: A) => void;
  prepare: () => Promise<PreparedHarnessProcessing>;
  seam: Pick<FamilyAccountAdmission, "memberBlock" | "reselect" | "poolExhausted"> | undefined;
  unserved?: "defer" | "refuse";
  /** The run's Stop: once it fires no further account is chosen, admitted or read. */
  signal?: AbortSignal | undefined;
}): Promise<PreparedHarnessProcessing | undefined> {
  const tried: TriedAccount[] = [];
  // null = this account refused it (recorded in `tried`); undefined = no
  // known blocker (an unread list), deferred to the spawn gate.
  const tryAccount = async (): Promise<PreparedHarnessProcessing | undefined | null> => {
    const profile = args.admission().profile;
    try {
      const prepared = await args.prepare();
      const member = selectorSentModel(
        args.model,
        prepared.receipt.submittedNative ?? prepared.model,
      );
      const block = args.seam?.memberBlock(args.harnessId, args.defaultRoute, args.declared);
      const blocked = member
        ? block?.(profile, member, {
            fromFamilySelector: isModelFamilySelector(args.model),
            authPreference:
              typeof args.authPreference === "function"
                ? args.authPreference()
                : args.authPreference,
          })
        : null;
      if (!blocked) return prepared;
      tried.push({ profile, blocker: blocked });
      return null;
    } catch (error) {
      // An unresolvable selector is refused by the lane's own spawn gate, as
      // that attempt's typed failure; every other error is rethrown.
      if (!(error instanceof ModelFamilyUnresolvedError)) throw error;
      if (!error.accountScoped) return undefined;
      tried.push({ profile, blocker: error });
      return null;
    }
  };
  const first = args.admission();
  const served = await tryAccount();
  if (served !== null) return served;
  const excluded = new Set(first.profile ? [first.profile.profile_id] : []);
  // The ordinary choice's own rows for the accounts it refused before any
  // preparation (e.g. an account-wide cooldown): the rest of the pool.
  let rest: readonly PoolExhaustionCandidate[] = [];
  // The ordinary choice's retryable "readiness unknown" Ask refusal (INV-135),
  // as distinct from a definitive one (signed out) or a quota verdict.
  let readiness: AskReadinessRefusal | null = null;
  const stopped = () => args.signal?.aborted === true;
  while (args.seam && first.profile && !stopped()) {
    let next: CredentialProfile | null;
    try {
      next = await args.seam.reselect(args.harnessId, args.model, args.defaultRoute, excluded);
    } catch (error) {
      // The rows of a pool refusal, or of a readiness refusal of an Ask, that
      // judged only the accounts left after `excluded`.
      const rows = poolRefusalRows(error);
      if (!rows) throw error;
      rest = rows.filter((row) => !excluded.has(row.profile_id));
      if (error instanceof AskReadinessRefusal && error.credentialReadiness?.state === "unknown")
        readiness = error;
      break;
    }
    if (!next || excluded.has(next.profile_id) || stopped()) break;
    excluded.add(next.profile_id);
    await args.admit(next);
    if (stopped()) break;
    const attempt = await tryAccount();
    if (attempt !== null) return attempt;
  }
  // No account serves it: the first account stands (routing keeps judging the
  // selector, not a spent member) and the tried accounts state why.
  args.restore(first);
  // Stop ended the choice: no verdict, no pool event (the caller states the Stop).
  if (stopped()) return undefined;
  // The rest joins only when one of its accounts states a cause (a limit, or
  // not ready: `poolCauseRow`); disabled or incompatible accounts leave the
  // tried accounts' own verdict (e.g. an absent family) standing.
  if (!rest.some(poolCauseRow)) rest = [];
  const pooled = rest.length > 0 || tried.some(({ blocker }) => "quotaRefusal" in blocker);
  if (tried.length === 0 || !(pooled || args.unserved === "refuse")) return undefined;
  // An account whose sign-in check was inconclusive may still serve it: the Ask
  // stays retryable and promises no pool reset (INV-135), exactly as the same
  // pool answers a native model; each tried account's own cause and reset stay
  // in its statement. Otherwise the ordinary pool verdict over all of them.
  const refusal = readiness
    ? familyReadinessUnknown(readiness, tried)
    : familyAccountsRefusal(args.harnessId, args.model, tried, rest);
  if (!readiness && poolRefusalRows(refusal)) args.seam?.poolExhausted?.(args.harnessId, refusal);
  throw Object.assign(refusal, { familyUnserved: true as const });
}

/** The ordinary choice's retryable readiness refusal, naming the accounts the
 * family request already tried and why each could not serve it. */
function familyReadinessUnknown(
  readiness: AskReadinessRefusal,
  tried: readonly TriedAccount[],
): AskReadinessRefusal {
  const causes = tried.map(
    ({ profile, blocker }) => `${profile?.profile_id ?? "default"}: ${blocker.message}`,
  );
  return new AskReadinessRefusal(
    `${readiness.message} Accounts already tried for this family request: ${causes.join("; ")}.`,
    { credentialReadiness: readiness.credentialReadiness, nextActions: readiness.nextActions },
  );
}

/** A refusal `prepareFamilyAccount` threw because no account could serve the
 * family request (quota or catalog), as distinct from any other failure. */
export function isFamilyUnservedRefusal(err: unknown): boolean {
  return err instanceof Error && (err as { familyUnserved?: unknown }).familyUnserved === true;
}

type TriedAccount = {
  profile: CredentialProfile | null;
  blocker: Error & { code?: string; resetsAt?: string | null; quotaRefusal?: unknown };
};

/** The tried accounts' one verdict: only absent families → the first account's
 * catalog refusal; one account alone → its own refusal; a spent member among
 * several, or a cause from the rest of the pool (`rest`, the ordinary choice's
 * own rows) → the ordinary pool verdict over all of them. */
function familyAccountsRefusal(
  harnessId: string,
  model: string | null,
  tried: readonly TriedAccount[],
  rest: readonly PoolExhaustionCandidate[],
): Error {
  const quota = tried.find(({ blocker }) => "quotaRefusal" in blocker);
  if (rest.length === 0 && (!quota || tried.length === 1)) return (quota ?? tried[0]!).blocker;
  return credentialPoolExhausted({
    harnessId,
    model,
    profileId: tried[0]!.profile?.profile_id ?? null,
    reason: "profile_headroom_preflight",
    subjectLimit: null,
    candidates: tried
      .map(({ profile, blocker }): PoolExhaustionCandidate => {
        const spent = "quotaRefusal" in blocker;
        const unknown = blocker.code === REOPENING_UNKNOWN_REFUSAL_CODE;
        return {
          profile_id: profile?.profile_id ?? "default",
          // An account whose list lacks the family is no quota evidence.
          rejected: spent ? "cooldown" : "model_incompatible",
          headroom: null,
          cooldown: spent
            ? {
                resets_at: blocker.resetsAt ?? null,
                ...(unknown ? { reopening: "unknown" as const } : {}),
              }
            : null,
        };
      })
      .concat(rest),
  });
}

/**
 * A dispatch refusal is terminal, except one only THIS account caused: the
 * attempt records it as the try's pre-progress, non-retryable death, so the
 * existing structural rotation may move the same request to the next account
 * (a pin, a `fail` policy, an acted try or an empty pool keep it terminal).
 * Its category is never `auth_failed`/`capability_refused`: those make the
 * rotation's differential verdict record the credential as unusable for the
 * requested selector, which would keep this account off every level of the
 * family (a spent High would block its Low). A spent member reads as a limit,
 * an absent family as this account's configuration. Returns whether the try
 * goes on to that decision.
 */
export function recordAccountRefusal(
  telemetry: Pick<AttemptTelemetry, "transientFailures">,
  err: unknown,
): boolean {
  if (!isAccountScopedRefusal(err)) return false;
  telemetry.transientFailures.push({
    ...classifyAdapterThrow({ errorName: null }),
    category: "quotaRefusal" in err ? "rate_limited" : "config_error",
    retryable: false,
    adapterCode: err.code ?? "account_scoped_refusal",
    accountScoped: true,
  });
  return true;
}

/** The limit route a profile-less send's explicit auth preference states (a
 * named row states its own, `limitSubjectRoute`), when the lane's manifest
 * declares that mode. A preference the lane cannot accept (`subscription` on a
 * key-only lane, `api_key` on a native-only one) or an unknown declaration
 * states no route: null, so every route's limit applies and none is hidden. */
export function preferenceRoute(
  auth: AuthPreference | null | undefined,
  declared: DeclaredAuthModes,
): "local_session" | "api_key" | null {
  const mode = authModeForPreference(auth ?? "auto");
  return mode && declared?.includes(mode) ? mode : null;
}

/** What a reviewer panel's preparation and dispatch read for the same verdict. */
export interface ReviewerFamilyAccounts {
  snapshots: () => readonly QuotaAdmissionSnapshot[];
  accountRules?: (id: string) => AccountRules;
  headroomThreshold?: (id: string) => number;
  /** The ordinary reviewer account choice (`reviewerProfileResolver`). */
  resolve: (
    input: Omit<ReviewerProfileResolutionInput, "repoRoot" | "signal">,
  ) => Promise<CredentialProfile | null>;
}

/** A run's reviewer family accounts: the quota projection the lanes read and
 * the ordinary reviewer account choice (`reviewerProfileResolver`'s call). */
export function reviewerFamilies(
  credentials: Pick<
    OrchestratorCredentials,
    "preflightReviewerProfile" | "accountRules" | "profilePolicy"
  >,
  snapshots: (() => readonly QuotaAdmissionSnapshot[]) | undefined,
  run: { repoRoot: string; signal?: AbortSignal },
): ReviewerFamilyAccounts {
  return {
    snapshots: () => snapshots?.() ?? [],
    accountRules: (id) => credentials.accountRules(run.repoRoot, id),
    headroomThreshold: (id) => credentials.profilePolicy(run.repoRoot, id).headroom_threshold,
    resolve: (input) =>
      credentials.preflightReviewerProfile({
        repoRoot: run.repoRoot,
        signal: run.signal,
        ...input,
      }),
  };
}

/** The family-account seam for ONE reviewer seat: the member its account's
 * preparation chose is judged by that account's quota, and an unpinned seat is
 * moved by the ordinary reviewer account choice with the refused accounts
 * excluded. A pinned seat never moves. */
export function reviewerFamilySeam(
  families: ReviewerFamilyAccounts,
  reviewer: Pick<ReviewerSpec, "authPreference" | "profilePinned">,
): Pick<FamilyAccountAdmission, "memberBlock" | "reselect"> {
  return {
    memberBlock: (harnessId, defaultRoute, declared) =>
      familyMemberBlock(
        families.snapshots,
        harnessId,
        defaultRoute,
        declared,
        () => families.headroomThreshold?.(harnessId) ?? 1,
        families.accountRules && {
          rules: () => families.accountRules!(harnessId),
          pinned: reviewer.profilePinned === true,
        },
      ),
    reselect: async (harnessId, model, _route, excluded) =>
      reviewer.profilePinned === false
        ? families.resolve({
            harnessId,
            model,
            authPreference: reviewer.authPreference ?? "auto",
            credentialProfileId: null,
            excludedProfileIds: excluded,
          })
        : null,
  };
}

/**
 * Check the member chosen by this dispatch's prepareReviewerRunSpec against
 * the running account before the panel's budget lease. Account settings
 * also apply when the host has no poll reader.
 */
export function withReviewerFamilyGate<
  I extends Pick<ReviewCandidateInput, "reviewers" | "onBeforeDispatch">,
>(
  input: I,
  snapshots: (() => readonly QuotaAdmissionSnapshot[]) | undefined,
  headroomThreshold?: (harnessId: string) => number,
  accountRules?: (harnessId: string) => AccountRules,
): I {
  if ((!snapshots && !accountRules) || input.reviewers.length === 0) return input;
  const next = input.onBeforeDispatch;
  const admitted = new Map<number, string>();
  return {
    ...input,
    onBeforeDispatch: async (index: number, actual: HarnessRunSpec) => {
      if (abortSignalFromSpec(actual)?.aborted) return;
      let handoff: (() => void) | undefined;
      const reviewer = input.reviewers[index];
      if (reviewer) {
        carrySelectedLogin(actual.credential_profile, reviewer.credentialProfile);
        const requested = actual.model_hint?.trim() || null;
        const fromFamilySelector = isModelFamilySelector(requested);
        // A flag adapter's submittedNative can be a service tier rather than a model.
        const submitted =
          fromFamilySelector || supportsModelFamilySelectors(reviewer.adapter)
            ? actual.processing?.submittedNative?.trim() || null
            : null;
        // A context selector sends its own expansion, whatever a receipt carries.
        const expansion = supportsModelContextSelectors(reviewer.adapter)
          ? parseModelContextSelector(requested)?.nativeId
          : undefined;
        const member = fromFamilySelector
          ? submitted && !isModelFamilySelector(submitted)
            ? submitted
            : null
          : expansion || submitted || requested || implicitModelFact(actual);
        if (!fromFamilySelector || member !== null) {
          const { adapter, authModes } = reviewer;
          const block = familyMemberBlock(
            snapshots ?? (() => []),
            adapter.id,
            null,
            authModes,
            () => headroomThreshold?.(adapter.id) ?? 1,
            accountRules && {
              rules: () => accountRules(adapter.id),
              pinned: reviewer.profilePinned === true,
            },
          );
          const continuing = Boolean(
            actual.session_id && admitted.get(index) === actual.session_id,
          );
          const blocked = block(actual.credential_profile ?? null, member, {
            fromFamilySelector,
            authPreference: actual.auth_preference ?? null,
            continuing,
          });
          if (blocked) throw blocked;
          // Bind the selector's native id, not a flag adapter's submitted service tier.
          armNativeQuotaAssertion(actual, member, block, {
            fromFamilySelector,
            continuing,
          });
          if (next && !continuing) handoff = () => assertPendingAssignment(actual, member, block);
        }
      }
      await next?.(index, actual);
      if (!abortSignalFromSpec(actual)?.aborted) handoff?.();
      admitted.set(index, actual.session_id);
    },
  };
}
