/**
 * Quota and catalog fit of the member `prepareHarnessProcessing` resolved on
 * this account (2026-12-03 decision). Reuse ordinary account choice at admission
 * and the typed account-scoped refusal at dispatch. The family and level stay fixed.
 */
import {
  ModelFamilyUnresolvedError,
  abortSignalFromSpec,
  confirmedNativeModel,
  type PreparedHarnessProcessing,
  type ProcessingAdmission,
} from "@claudexor/core";
import {
  REOPENING_UNKNOWN_REFUSAL_CODE,
  isModelFamilySelector,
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
import { limitSubjectRoute, profileHeadroomBreach } from "./credential-profile-rotation.js";
import { authModeForPreference } from "./auth-route-classification.js";
import { AskReadinessRefusal } from "./account-admission-refusal.js";
import {
  quotaRefusalBasis,
  quotaRefusalResetsAt,
  quotaRefusalWithScope,
} from "./quota-refusal-scope.js";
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
};

/** The auth modes the lane's manifest declares it can accept (`auth_modes`:
 * capability, not readiness); absent = unknown, so no preference names a route. */
export type DeclaredAuthModes = HarnessManifest["auth_modes"] | null | undefined;

export type FamilyMemberBlock = (
  profile: CredentialProfile | null,
  member: string | null,
  options?: FamilyMemberBlockOptions,
) => AccountScopedRefusal | null;

export function familyMemberBlock(
  snapshots: () => readonly QuotaAdmissionSnapshot[],
  harnessId: string,
  defaultRoute: "local_session" | "api_key" | null,
  declared?: DeclaredAuthModes,
  readHeadroomThreshold?: () => number,
): FamilyMemberBlock {
  return (profile, member, options) => {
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
    // Use the router's exact model scope, never consumer-alias containment.
    const exact = snapshots().map((snapshot) => ({
      ...snapshot,
      constraints: snapshot.constraints.filter((c) => quotaConstraintAppliesToModel(c, member)),
    }));
    const now = new Date();
    const block = profileQuotaBlock(exact, harnessId, subject, route, member, now);
    // A fresh spent window can lack a reset; the clock-based block alone misses it.
    const breach =
      options?.nativeSend && profile && route === "local_session"
        ? profileHeadroomBreach(
            exact.filter((s) => s.subject.credential_route === "vendor_native"),
            harnessId,
            subject,
            readHeadroomThreshold?.() ?? 1,
            member,
            "text",
            now.getTime(),
          )
        : null;
    const quotaRefusal = quotaRefusalBasis(breach, block);
    if (!quotaRefusal) return null;
    const resetsAt = quotaRefusalResetsAt(breach, block);
    const who = subject ? `credential profile "${subject}"` : "the default credentials";
    const fromSelector = options?.fromFamilySelector ?? member !== null;
    const target =
      member === null
        ? "this request"
        : fromSelector
          ? `"${member}", the member its family selector resolved to`
          : `"${member}"`;
    const error = new Error(
      `${who} (${harnessId}) cannot send ${target}: ` +
        `${block?.reopening === "unknown" ? "the vendor denied usage without a reopening time" : quotaRefusal.basis === "owner_reserve" ? "the saved quota reserve was reached" : quotaRefusal.basis === "provider_window" ? "an observed vendor window is spent" : "a vendor cooldown is active"} ` +
        `(${quotaRefusal.constraintId ?? "cooldown"}${resetsAt ? `; resets ${resetsAt}` : ""}); the task was not sent`,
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
 * Prepare a family request on its admitted account; when that account cannot
 * serve it (its prepared member is spent, or its read list lacks the family),
 * let the ordinary account choice pick the next one and prepare there, each
 * account once. `admit` re-admits the request on the chosen account as one
 * subject (its route, verification and readiness, `admitLaneAccount`).
 *
 * When no account serves, the accounts it tried decide, with no second policy:
 * - only absent families: the first account stands with no prepared result, so
 *   the spawn gate states the typed catalog refusal (`unserved: "refuse"`, a
 *   reviewer panel that must refuse before any candidate spends, throws it);
 * - a spent member on the one account it may use (pinned, profile-less, or no
 *   other admits): that account's own quota refusal, code and reset kept;
 * - several accounts with a spent member among them, or a cause on the
 *   accounts the ordinary choice itself refused (its typed pool rows, e.g. an
 *   account-wide cooldown or an account not ready): the ordinary pool verdict
 *   over all of them (`credentialPoolExhausted`: earliest reset of its members
 *   or unknown; an account without the family is model-incompatible, never
 *   quota evidence, and a not-ready one's windows promise no reopening);
 * - except when the ordinary choice refused an Ask because an account's
 *   sign-in check was inconclusive: its retryable readiness refusal, with no
 *   reset, naming each tried account's own cause (INV-135).
 * Stop ends it with no verdict. Any other error of that choice is rethrown, never read as "no account".
 * Quota refusals are thrown so the caller treats them exactly like an ordinary
 * account preflight refusal. Every refusal it throws is `familyUnserved`.
 * An unread or empty list is no known blocker: it stays deferred either way.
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
      const member = prepared.receipt.submittedNative ?? prepared.model;
      const block = args.seam?.memberBlock(args.harnessId, args.defaultRoute, args.declared);
      const blocked =
        isModelFamilySelector(args.model) && member && !isModelFamilySelector(member)
          ? block?.(profile, member, {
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
  /** The ordinary reviewer account choice (`reviewerProfileResolver`). */
  resolve: (
    input: Omit<ReviewerProfileResolutionInput, "repoRoot" | "signal">,
  ) => Promise<CredentialProfile | null>;
}

/** A run's reviewer family accounts: the quota projection the lanes read and
 * the ordinary reviewer account choice (`reviewerProfileResolver`'s call). */
export function reviewerFamilies(
  credentials: Pick<OrchestratorCredentials, "preflightReviewerProfile">,
  snapshots: (() => readonly QuotaAdmissionSnapshot[]) | undefined,
  run: { repoRoot: string; signal?: AbortSignal },
): ReviewerFamilyAccounts {
  return {
    snapshots: () => snapshots?.() ?? [],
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
      familyMemberBlock(families.snapshots, harnessId, defaultRoute, declared),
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
 * The reviewer's spawn gate for the same verdict: at each actual dispatch the
 * member that dispatch's own preparation chose (`prepareReviewerRunSpec`, on
 * the account that runs) is judged against THAT account's quota; a spent member
 * refuses the seat before the task is sent. The verdict never reads an earlier
 * account's member, and the panel's own admission (budget lease) runs after it
 * unchanged. Without a quota source or any reviewers the input is returned unchanged.
 */
export function withReviewerFamilyGate<
  I extends Pick<ReviewCandidateInput, "reviewers" | "onBeforeDispatch">,
>(
  input: I,
  snapshots: (() => readonly QuotaAdmissionSnapshot[]) | undefined,
  headroomThreshold?: (harnessId: string) => number,
): I {
  if (!snapshots || input.reviewers.length === 0) return input;
  const next = input.onBeforeDispatch;
  return {
    ...input,
    onBeforeDispatch: async (index: number, actual: HarnessRunSpec) => {
      if (abortSignalFromSpec(actual)?.aborted) return;
      const reviewer = input.reviewers[index];
      if (reviewer) {
        const fromFamilySelector = isModelFamilySelector(actual.model_hint);
        const submitted = actual.processing?.submittedNative?.trim() || null;
        const member = fromFamilySelector
          ? submitted && !isModelFamilySelector(submitted)
            ? submitted
            : null
          : submitted || actual.model_hint?.trim() || implicitModelFact(actual);
        if (!fromFamilySelector || member !== null) {
          const { adapter, authModes } = reviewer;
          const block = familyMemberBlock(
            snapshots,
            adapter.id,
            null,
            authModes,
            () => headroomThreshold?.(adapter.id) ?? 1,
          );
          const blocked = block(actual.credential_profile ?? null, member, {
            fromFamilySelector,
            authPreference: actual.auth_preference ?? null,
          });
          if (blocked) throw blocked;
          // For a flag adapter, submittedNative is a service tier, not its model.
          armNativeQuotaAssertion(
            actual,
            fromFamilySelector ? member : actual.model_hint?.trim() || null,
            block,
            { fromFamilySelector },
          );
        }
      }
      await next?.(index, actual);
    },
  };
}

/** Check the resolved `(profile, model)` quota at dispatch and bind the same check for
 * every in-call continuation process `spec` may start (family selectors and explicit ids). */
export function admitFamilyMember(
  spec: HarnessRunSpec,
  nativeModel: string | null,
  check: FamilyMemberBlock | undefined,
): HarnessRunSpec {
  if (!check) return spec;
  const fromFamilySelector = isModelFamilySelector(spec.model_hint);
  const member = fromFamilySelector
    ? nativeModel && !isModelFamilySelector(nativeModel)
      ? nativeModel
      : null
    : nativeModel?.trim() || spec.model_hint?.trim() || null;
  if (fromFamilySelector && !member) return spec;
  const refused = check(spec.credential_profile ?? null, member, {
    fromFamilySelector,
    authPreference: spec.auth_preference ?? null,
  });
  if (refused) throw refused;
  return bindFamilyMemberAdmission(spec, member, check, { fromFamilySelector });
}

type QuotaCheck = (
  profile: CredentialProfile | null,
  member: string | null,
  options?: FamilyMemberBlockOptions,
) => Error | null;

/** Bind the same quota decision for the native writer, which has no await
 * between checking known evidence and sending. It neither grants credits nor
 * repeats the separate async processing/budget owner. */
export function armNativeQuotaAssertion(
  spec: HarnessRunSpec,
  member: string | null,
  check: QuotaCheck,
  options?: FamilyMemberBlockOptions,
): (actual: HarnessRunSpec) => void {
  const assertQuota = (actual: HarnessRunSpec, native?: { model: string | null }): void => {
    const confirmed = native?.model?.trim() || implicitModelFact(actual);
    const judged = member ?? (options?.fromFamilySelector ? null : confirmed);
    const refused = check(actual.credential_profile ?? spec.credential_profile ?? null, judged, {
      ...options,
      authPreference: actual.auth_preference ?? spec.auth_preference ?? null,
      ...(native ? { nativeSend: true as const } : {}),
    });
    if (refused) throw refused;
  };
  spec.extra["assertNativeSendQuota"] = (actual: HarnessRunSpec, model: string | null = null) => {
    abortSignalFromSpec(actual)?.throwIfAborted();
    assertQuota(actual, { model });
  };
  return assertQuota;
}

/** Keep rechecking before processing admission, including adapters that
 * do not expose a synchronous physical-send boundary. */
export function bindFamilyMemberAdmission(
  spec: HarnessRunSpec,
  member: string | null,
  check: QuotaCheck,
  options?: FamilyMemberBlockOptions,
): HarnessRunSpec {
  const bound = { ...spec, extra: { ...spec.extra } };
  const assertQuota = armNativeQuotaAssertion(bound, member, check, options);
  const prior = spec.extra["processingAdmission"];
  bound.extra["processingAdmission"] = async (actual: HarnessRunSpec) => {
    if (abortSignalFromSpec(actual)?.aborted) return;
    assertQuota(actual);
    if (typeof prior === "function") await (prior as ProcessingAdmission)(actual);
  };
  return bound;
}

/** The model an in-call continuation's confirmed conversation reported
 * (`confirmedNativeModel`), when it is a plain id: it only replaces an unknown
 * (implicit) model in the quota judgement, never a resolved one, and never
 * chooses the route. A window of another model group or profile still does
 * not apply to it. */
function implicitModelFact(actual: HarnessRunSpec): string | null {
  const model = confirmedNativeModel(actual);
  return model && !isModelFamilySelector(model) ? model : null;
}
