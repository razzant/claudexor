import type { QuotaRequestKind } from "@claudexor/schema";
import {
  fullWeeklyReserveRefusal,
  pinnedWindowBlocked,
  quotaRefusalWithScope,
  subscriptionWindowExhausted,
  usageRefusalText,
} from "./quota-refusal-scope.js";
import type {
  AuthPreference,
  CredentialProfile,
  CreditAdmission,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  ModelSubstitutionObservation,
  PreProgressRefusalObservation,
  QuotaSnapshot,
} from "@claudexor/schema";
import {
  accountPoolRows,
  rankAccountPool,
  selectFromAccountPool,
  type LastServiceReader,
} from "./account-pool.js";
import { askOnce, poolRankArgs, readyInRankOrder } from "./account-readiness-order.js";
import type { SoftObservationRecord } from "./account-observations-ordering.js";
import { poolExhaustionCandidates, refuseUnavailableAskRows } from "./account-admission-refusal.js";
import {
  credentialProfilePolicyProblem,
  HarnessUnavailableError,
  type CredentialProfilePolicyState,
  type DiagnosticGeneration,
} from "@claudexor/core";
import { billingKnowledgeForAuthRoute } from "@claudexor/budget";
import { profileBillingVerification } from "./auth-route-classification.js";
import {
  credentialPoolExhausted,
  profileQuotaBlock,
  withPoolRefusalRows,
} from "./credential-cooldown.js";
import { readyProfilesForRotation } from "./credential-differential.js";
import {
  applicableCredentialUnusable,
  composeCredentialProfileEvidence,
} from "./account-evidence.js";
import {
  creditForSpentAccount,
  hasCreditModelSubstitution,
  selectCreditAccount,
  type CreditAccountReader,
} from "./account-credit-selection.js";
import { preflightDefaultSubject } from "./credential-preflight.js";
import {
  effectiveLimitAction,
  profileHeadroomBreach,
  type ProfilePolicy,
} from "./credential-profile-rotation.js";
import { AccountRules, heldByRule, selectLogin, type LoginGeneration } from "./account-policy.js";
import { weeklyResetDisclosure } from "./weekly-reset-order.js";
import {
  pinnedVerificationSuffix,
  probeCredentialProfileStatus,
  profileStatusAdmits,
  type VendorQuotaObservations,
} from "./credential-profiles.js";

export type AccountResolutionEmit = (
  type:
    | "route.profile.headroom_exceeded"
    | "route.profile.rotated"
    | "route.profile.rotation_exhausted"
    | "route.profile.credential_unusable"
    | "route.account.pool_selected"
    | "route.account.lane_switch"
    | "route.account.pool_exhausted",
  payload: Record<string, unknown>,
) => void;

export type AccountPoolCause = "auth" | "quota" | "unavailable" | "model";

export interface AccountResolutionContext {
  bindingGeneration?: LoginGeneration;
  harnessId: string;
  registry: readonly CredentialProfile[];
  policy: ProfilePolicy;
  /** Static platform cardinality, resolved without vendor discovery/probes. */
  profileCardinality?: CredentialProfilePolicyState;
  snapshots: readonly QuotaSnapshot[];
  quota: VendorQuotaObservations;
  /** Live typed `credential_unusable` observations (A7): a condemned row is
   * refused at the readiness composition point, never re-discovered by
   * spending an attempt. */
  unusable: readonly CredentialUnusableObservation[];
  /** Unified soft observations (refusals, substitutions, server failures) + alias fingerprints. */
  observations?: readonly SoftObservationRecord[];
  fingerprints?: ReadonlyMap<string, string>;
  substitutions?: readonly ModelSubstitutionObservation[];
  refusals?: readonly PreProgressRefusalObservation[];
  /** Durable last-served facts: only the final tie-break among unknown-headroom rows. */
  lastService?: LastServiceReader | null;
  probe: ((profile: CredentialProfile) => Promise<CredentialProfileStatus>) | undefined;
  /** Raw-model selection over logins no proof of which can be reused: prove them in rank
   * order until one is chosen (account-readiness-order.ts). Same choice, fewer checks. */
  probeInRankOrder?: boolean;
  /** With it: an earlier pick of the same selection found this login not ready, and
   * `probe` repeats that answer without a check, so the row takes no turn. */
  knownUnready?: (profile: CredentialProfile) => boolean;
  /** The explicit pin, already resolved/validated by the caller (null = unpinned). */
  pinnedProfile: CredentialProfile | null;
  /** The thread's durable per-harness binding for unpinned turns (D-U1 order 2). */
  boundProfileId: string | null;
  threadId: string | null;
  model: string | null;
  requestKind?: QuotaRequestKind;
  /** Request-local eligibility and the winning (not merely considered) credit tier. */
  creditAdmission?: CreditAccountReader;
  onCreditSelected?: (admission: CreditAdmission) => void;
  /** The ready pool for the first paid send. Raw discovery retains it across catalog reads. */
  creditPool?: Set<CredentialProfile>;
  /** Model incompatibility exclusions for this unpinned selection epoch. */
  excludedProfileIds?: ReadonlySet<string>;
  /** Causes already observed while evaluating this pool, not new probes. */
  noteKnownPoolCause?: (cause: AccountPoolCause) => void;
  /** Default-route estimate of the legacy unprofiled ladder (no-rows harnesses). */
  defaultRoute: "local_session" | "api_key" | null;
  /** Whether the legacy native login is excluded (`native_credentials_enabled: false`). */
  nativeCredentialsDisabled: boolean;
  /** Effective auth preference (run > harness > routing config). */
  authPreference: AuthPreference;
  /** The probe mode the run's readiness admission sampled (readiness-probe.ts). Only
   * `forbidden`, a withheld $0 Ask, changes anything: its unbound pool choice prefers a
   * row its own vendor proof entitles. Absent keeps every choice as it was. */
  diagnosticGeneration?: DiagnosticGeneration;
  /** Only the first selection of an ordinary unbound Auto Ask on an opted-in adapter. */
  noteRecentTimeoutSelection?: (status: CredentialProfileStatus) => void;
  /** Read local evidence after readiness for selections sensitive to changing usage. */
  readPoolEvidence?: () => Pick<AccountResolutionContext, "quota" | "unusable">;
  /** Record that this harness's unpinned route fell to the PAID api_key route. */
  notePoolApiKeyRoute: () => void;
  emit: AccountResolutionEmit;
}

/** A live credential ledger verdict outranks bounded stale auth evidence even
 * on a strict pin. Keep the refusal typed as harness unavailability without
 * inventing a quota/reset code for a credential that is actually revoked. */
function pinnedCredentialUnusable(
  profileId: string,
  harnessId: string,
  observation: CredentialUnusableObservation,
): Error {
  return new HarnessUnavailableError(
    `credential profile "${profileId}" (${harnessId}) credential is unusable ` +
      `(${observation.code}; a pinned account never rotates)` +
      pinnedVerificationSuffix(observation),
  );
}

/** Per-run record of harnesses whose unpinned route took the PAID API-key
 * route under the EXPLICIT `api_key` preference (Q3=A) — the user's paid
 * election over a healthy pool, or the only permitted service of an
 * empty/exhausted one: the spec then carries auth_preference=api_key so the
 * adapter can never spawn back into an exhausted or excluded native login.
 * Keyed by the run-input object. */
export class PoolRouteFlags {
  private readonly flags = new WeakMap<object, Set<string>>();
  note(runKey: object, harnessId: string): void {
    const set = this.flags.get(runKey) ?? new Set<string>();
    set.add(harnessId);
    this.flags.set(runKey, set);
  }
  has(runKey: object, harnessId: string): boolean {
    return this.flags.get(runKey)?.has(harnessId) ?? false;
  }
}

/** The rows whose own composed status proves subscription entitlement by the routing billing
 * rule (#260): fresh vendor evidence on the vendor's login route (pool rows are never API keys).
 * A row's credential kind, a local login file or a stale answer never proves it. */
function entitledRows(observed: ReadonlyMap<string, CredentialProfileStatus>): Set<string> {
  const entitled = new Set<string>();
  for (const [profileId, status] of observed) {
    const verification = profileBillingVerification(status);
    const billing = billingKnowledgeForAuthRoute({ route: "vendor_native", verification });
    if (billing === "subscription_entitlement") entitled.add(profileId);
  }
  return entitled;
}

/** INV-135: strict pin, explicit key route, then ordinary bound/pool accounts.
 * Only a request with an eligible native credit tier can lift a spent window;
 * it never adds a key route or changes the existing quota observations. */
export async function resolveAccountForRun(
  ctx: AccountResolutionContext,
): Promise<CredentialProfile | null> {
  const { harnessId, registry, policy, snapshots, quota, model, emit, probe } = ctx;
  // D13: persisted over-limit rows are not candidates to rank or probe. Fail
  // before the explicit pin, durable binding, paid preference, or pool can
  // choose one identity and make an OS-user-scoped credential look isolated.
  if (ctx.profileCardinality?.ambiguous) {
    throw credentialProfilePolicyProblem(ctx.profileCardinality, "credential_profile_ambiguous");
  }
  // A7-aware readiness (ONE composition point, `readyProfilesForRotation`):
  // probe wrapper + vendor overlay + admission predicate + the live
  // `credential_unusable` refusal. Each row's composed status is kept for the
  // withheld $0 choice below, so no row is probed again for it.
  const observed = new Map<string, CredentialProfileStatus>();
  const readyIds = (
    readEvidence?: AccountResolutionContext["readPoolEvidence"],
    ask = probe,
    rows = registry,
  ) =>
    readyProfilesForRotation({
      registry: rows,
      harnessId,
      policy,
      current: null,
      probe: ask,
      quota,
      unusable: ctx.unusable,
      excluded: ctx.excludedProfileIds,
      model,
      observed,
      noteRefusal: ctx.noteKnownPoolCause,
      readEvidence,
    });
  const headroomThreshold = policy.headroom_threshold;
  const usageOf = { headroomThreshold, model, requestKind: ctx.requestKind };
  const rulesOver = ({ accountFacts }: VendorQuotaObservations) =>
    new AccountRules({ registry, harnessId, policy, facts: accountFacts });
  if (ctx.pinnedProfile) {
    // D-U6: a strict pin refuses a fresh spent window with its reset if known.
    // Unknown or stale usage alone cannot refuse (D3). A live block still can
    // because its deadline is absolute (A4). Of the per-account rules only a
    // weekly reserve binds a pin, even when the week cannot be read.
    const pinned = selectLogin(ctx.pinnedProfile, ctx.bindingGeneration);
    // A7: a prior typed auth/credential failure is stronger than the adapter's
    // bounded stale LKG. Check the ledger before quota or stale admission so a
    // revoked pinned token can never reach the vendor CLI.
    const dead = applicableCredentialUnusable(
      { harness_id: harnessId, profile_id: pinned.profile_id },
      {
        unusable: ctx.unusable,
        quota,
        model,
        route: pinned.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
      },
    );
    if (dead) throw pinnedCredentialUnusable(pinned.profile_id, harnessId, dead);
    // A provider block outranks the owner's reserve whatever the threshold
    // (#318): a spent window is never relabelled as a discretionary reserve.
    const rules = rulesOver(quota);
    const { breach, block } = rules.limits({ ...usageOf, snapshots, profile: pinned });
    if (!breach && !block) return pinned;
    const refusal =
      rules.of(pinned.profile_id).weeklyKeepPercent === 100
        ? fullWeeklyReserveRefusal(pinned.profile_id, harnessId, breach, block)
        : block
          ? pinnedWindowBlocked(pinned.profile_id, harnessId, block, breach)
          : subscriptionWindowExhausted(pinned.profile_id, harnessId, breach!);
    // Window, usage, reset and basis all describe the refusal's controlling evidence.
    const basis = refusal.quotaRefusal;
    if (
      ctx.creditAdmission &&
      ctx.diagnosticGeneration !== "forbidden" &&
      !hasCreditModelSubstitution(ctx, pinned.profile_id)
    ) {
      const credit = creditForSpentAccount(
        ctx.creditAdmission,
        pinned,
        model,
        rules.creditThreshold(pinned.profile_id, headroomThreshold),
        basis?.basis,
        ctx.requestKind,
      );
      if (credit) {
        ctx.onCreditSelected?.(credit);
        return pinned;
      }
    }
    emit("route.profile.headroom_exceeded", {
      harness_id: harnessId,
      profile_id: pinned.profile_id,
      action: "refuse",
      constraint_id: basis?.constraintId ?? null,
      used_ratio: basis?.usedRatio ?? null,
      threshold: breach?.threshold ?? headroomThreshold,
      resets_at: refusal.resetsAt,
      basis: basis?.basis ?? null,
      ...(basis?.basis === "owner_reserve" && breach?.weekly_keep_percent
        ? { weekly_keep_percent: breach.weekly_keep_percent }
        : {}),
    });
    throw quotaRefusalWithScope(refusal, {
      harness: harnessId,
      profileId: pinned.profile_id,
      model,
      requestKind: ctx.requestKind,
      constraintId: basis?.constraintId,
    });
  }
  const pool = accountPoolRows(registry, harnessId);
  // The legacy ladder serves ONLY harnesses with no REGISTERED subscription
  // rows (unmigrated stores). A harness whose rows are all DISABLED must fall
  // through to the pool path below and refuse typed (or take the disclosed
  // paid route) — the ladder would silently spawn back into the same
  // account's default store the owner just toggled off.
  const hasRegisteredRows = registry.some(
    (p) => p.harness_id === harnessId && p.credential_kind !== "api_key",
  );
  if (pool.length === 0 && !hasRegisteredRows) {
    if (ctx.nativeCredentialsDisabled) {
      // No rows AND the native login is excluded: nothing subscription-shaped
      // can serve — never a silent spawn back INTO the disabled login. The
      // paid route serves ONLY the EXPLICIT `api_key` preference (Q3=A);
      // `auto`/`subscription` refuse typed (the admission gate already
      // dropped non-api_key requests for auto pools).
      if (ctx.authPreference !== "api_key") {
        emit("route.account.pool_exhausted", {
          harness_id: harnessId,
          reason: "the CLI login is disabled and no account is registered",
          resets_at: null,
          fallback: null,
        });
        throw Object.assign(
          new Error(
            `no routable ${harnessId} account: the CLI login is disabled ` +
              `(harnesses.${harnessId}.native_credentials_enabled=false), no account is ` +
              `registered, and the paid API-key route requires the explicit api_key ` +
              `preference — connect an account or pin one (--profile)`,
          ),
          {
            code: "credential_pool_exhausted",
            category: "harness_unavailable",
            resetsAt: null,
          },
        );
      }
      ctx.notePoolApiKeyRoute();
      emit("route.account.pool_exhausted", {
        harness_id: harnessId,
        reason: "the CLI login is disabled and no account is registered",
        resets_at: null,
        fallback: "api_key_route",
      });
      return null;
    }
    // Legacy default-subject ladder (unmigrated stores): under an EFFECTIVE
    // `rotate` (explicit, or the A6 kind-aware `auto` on a subscription
    // route), a fresh default-subject headroom breach — or its observed live
    // block (A4) — starts on the next eligible subscription profile instead;
    // effective `fail`/`ask` change nothing.
    const breach = profileHeadroomBreach(
      snapshots,
      harnessId,
      null,
      policy.headroom_threshold,
      model,
      ctx.requestKind,
    );
    const readyProfileIds =
      effectiveLimitAction(policy, ctx.defaultRoute) === "rotate" &&
      ctx.defaultRoute === "local_session" &&
      (breach !== null ||
        profileQuotaBlock(
          snapshots,
          harnessId,
          null,
          ctx.defaultRoute,
          model,
          undefined,
          ctx.requestKind,
        ) !== null)
        ? await readyIds()
        : new Set<string>();
    return preflightDefaultSubject({
      harnessId,
      policy,
      registry,
      snapshots,
      readyProfileIds,
      defaultRoute: ctx.defaultRoute,
      unusable: ctx.unusable,
      model,
      emit,
    });
  }
  // The EXPLICIT `api_key` preference is the user's paid election (Q3=A): it
  // takes the disclosed PAID route BEFORE binding/pool resolution — a healthy
  // subscription pool must never spend subscription quota over that explicit
  // choice (ARCHITECTURE: explicit `api_key` excludes native fallback). Only
  // an explicit pin outranks it (strict pin doctrine, handled above). Mirrors
  // the exhausted-pool paid branch below: noted, disclosed, never a row.
  if (ctx.authPreference === "api_key") {
    ctx.notePoolApiKeyRoute();
    emit("route.account.pool_exhausted", {
      harness_id: harnessId,
      reason: "explicit api_key preference excludes the subscription pool",
      resets_at: null,
      fallback: "api_key_route",
    });
    return null;
  }
  const boundId = ctx.boundProfileId;
  const recentAsk =
    !boundId && ctx.authPreference === "auto" && ctx.noteRecentTimeoutSelection !== undefined;
  const creditTier = ctx.creditAdmission !== undefined && ctx.diagnosticGeneration !== "forbidden";
  const liveRules =
    policy.accounts ||
    policy.skip_extra_usage ||
    policy.prioritize_expiring_bonus ||
    quota.accountFacts?.some((f) => f.harness_id === harnessId && f.shared_key);
  const readPoolEvidence =
    boundId || recentAsk || creditTier || liveRules ? ctx.readPoolEvidence : undefined;
  let poolEvidence = { quota, unusable: ctx.unusable };
  const readEvidence = readPoolEvidence && (() => (poolEvidence = readPoolEvidence()));
  let boundStatus: CredentialProfileStatus | undefined;
  let boundObserved: CredentialProfileStatus | undefined;
  let outsideBinding: CredentialProfile | undefined;
  let boundSwitchReason: string | null = null;
  if (boundId) {
    // D-U1 order 2: the thread's bound account resolves BEFORE the pool —
    // stickiness is not a pool ranking preference, so an explicit
    // rotation_eligible list cannot evict a healthy binding.
    const bound = pool.find((row) => row.profile_id === boundId);
    const evidence = { ...poolEvidence, model, route: "vendor_native" as const };
    const dead = bound ? applicableCredentialUnusable(bound, evidence) : null;
    const rule = rulesOver(quota).of(boundId);
    if (ctx.excludedProfileIds?.has(boundId)) {
      // Excluded because its list lacks the model, because the member a family resolved
      // to there is spent, or because the vendor refused its login: no cause is claimed here.
      boundSwitchReason = "this request already found the bound account unable to serve it";
    } else if (bound && dead) {
      boundSwitchReason = `the bound account's credential is unusable (${dead.code})`;
    } else if (bound && rule.excluded) {
      // Leaving automatic choices ends a binding too; becoming a reserve does not.
      boundSwitchReason = `held back by account settings: ${heldByRule(rule, null)}`;
    } else if (bound) {
      boundStatus = await probeCredentialProfileStatus(bound, probe);
      // Local observations may have changed while the login probe was pending.
      const current = readEvidence?.();
      const status = composeCredentialProfileEvidence(boundStatus, {
        ...evidence,
        ...current,
      });
      boundObserved = status;
      const boundQuota = current?.quota ?? { ...quota, snapshots };
      const rules = rulesOver(boundQuota);
      // A4: an observed live block on the bound row (reactive cooldown /
      // spent window) unbinds it exactly like a fresh breach would.
      const { breach, block } = rules.limits({
        ...usageOf,
        snapshots: boundQuota.snapshots,
        profile: bound,
      });
      const held = heldByRule(rules.of(boundId), block ? null : breach);
      const used = usageRefusalText(breach, block);
      if (profileStatusAdmits(bound, status, { allowStale: true, unpinned: true })) {
        // A ready binding can carry a weekly hold even outside the rotation list.
        ctx.creditPool?.add(bound);
        if (!held && !used) return selectLogin(bound, ctx.bindingGeneration);
        if (!rules.eligibleForAuto(boundId)) outsideBinding = bound;
      }
      boundSwitchReason = held
        ? `held back by account settings: ${held}`
        : (used ?? status.detail ?? `${status.availability}/${status.verification}`);
    } else {
      boundSwitchReason = "the bound account was disabled or removed";
    }
  }
  const ask = probe && askOnce(probe, boundStatus);
  const readyQuota = () => (readPoolEvidence ? poolEvidence.quota : { ...quota, snapshots });
  const readyProfileIds = ctx.probeInRankOrder
    ? await readyInRankOrder({
        pool,
        rank: (ids) => rankAccountPool(poolRankArgs(ctx, readyQuota(), ids)),
        prove: (rows) => readyIds(readEvidence, ask, rows),
        known: ctx.knownUnready,
        observed,
      })
    : await readyIds(readEvidence, ask);
  // Even a pass that permits credits can pick a recovered ordinary login.
  // Keep ready rows before catalog discovery excludes them from later picks.
  if (ctx.creditPool)
    for (const row of pool) if (readyProfileIds.has(row.profile_id)) ctx.creditPool.add(row);
  const poolQuota = readyQuota();
  const recent = new Set(
    recentAsk
      ? [...readyProfileIds].filter(
          (id) => observed.get(id)?.stale_basis === "last_positive_after_timeout",
        )
      : [],
  );
  const selectionArgs = (ids: ReadonlySet<string>) => ({
    ...poolRankArgs({ ...ctx, ...poolEvidence }, poolQuota, ids),
    noteQuotaBlock: ctx.noteKnownPoolCause,
    // A withheld $0 Ask is served only on a row's own proof (auth-route-classification.ts):
    // a proven row goes first; with none, the ranked row stands and its lease refuses.
    ...(ctx.diagnosticGeneration === "forbidden"
      ? { entitledProfileIds: entitledRows(observed) }
      : {}),
  });
  const select = (ids: ReadonlySet<string>) => selectFromAccountPool(selectionArgs(ids));
  const freshIds = recent.size
    ? new Set([...readyProfileIds].filter((id) => !recent.has(id)))
    : readyProfileIds;
  let selection = select(freshIds);
  // A previously confirmed login does not prove present subscription
  // entitlement. A withheld $0 Ask still requires its ordinary fresh proof.
  if (selection.outcome !== "selected" && recent.size && ctx.diagnosticGeneration !== "forbidden") {
    const fallback = select(recent);
    if (fallback.outcome === "selected") selection = fallback;
  }
  const credit =
    selection.outcome === "selected"
      ? undefined
      : selectCreditAccount(ctx, selectionArgs(freshIds), outsideBinding);
  const candidate = selection.outcome === "selected" ? selection.candidate : credit?.candidate;
  if (candidate) {
    const chosen = selectLogin(candidate.profile, ctx.bindingGeneration, {
      pool: credit && ctx.creditPool,
      binding: outsideBinding,
    });
    if (credit) ctx.onCreditSelected?.(credit.admission);
    const dated = recent.has(chosen.profile_id) ? observed.get(chosen.profile_id) : undefined;
    if (dated) ctx.noteRecentTimeoutSelection?.(dated);
    if (boundId && boundId !== chosen.profile_id) {
      // Q1=A: a lane switch is DISCLOSED, never silent (the continuity layer
      // additionally discloses the hydration on the turn).
      emit("route.account.lane_switch", {
        harness_id: harnessId,
        thread_id: ctx.threadId,
        from_profile_id: boundId,
        to_profile_id: chosen.profile_id,
        reason: boundSwitchReason,
      });
    }
    emit("route.account.pool_selected", {
      harness_id: harnessId,
      profile_id: chosen.profile_id,
      quota: candidate.verdict.kind,
      ...(dated
        ? {
            readiness_basis: dated.stale_basis,
            last_verified_at: dated.last_verified_at,
            stale_age_ms: dated.stale_age_ms,
          }
        : {}),
      ...(candidate.verdict.kind === "fresh_headroom"
        ? { headroom: candidate.verdict.headroom }
        : {}),
      ...weeklyResetDisclosure(candidate.weeklyReset),
      ...(candidate.bonusExpiresAt === undefined
        ? {}
        : { bonus_expires_at: candidate.bonusExpiresAt }),
    });
    return chosen;
  }
  const candidates = () =>
    poolExhaustionCandidates(
      { ...ctx, ...poolEvidence, quota: poolQuota, snapshots: poolQuota.snapshots },
      outsideBinding ? new Set([...readyProfileIds, outsideBinding.profile_id]) : readyProfileIds,
      // A binding outside the rotation list was probed separately. It is evidence
      // for this refusal only, never for the pool's entitlement ranking.
      boundObserved && !observed.has(boundObserved.profile_id)
        ? new Map(observed).set(boundObserved.profile_id, boundObserved)
        : observed,
    );
  if (recentAsk) {
    try {
      refuseUnavailableAskRows(harnessId, observed, select);
    } catch (error) {
      // Unchanged refusal; the rows it judged travel with it (poolRefusalRows), so a
      // decision over more accounts than this one saw (a family request's tried
      // accounts, excluded here) refolds them with its own.
      throw error instanceof Error ? withPoolRefusalRows(error, candidates()) : error;
    }
  }
  // The refusal also includes any ready binding outside the rotation list.
  // Report its reset on the event and terminal from the same evidence.
  const failure = credentialPoolExhausted({
    harnessId,
    model,
    requestKind: ctx.requestKind,
    // The bound account's refusal forced this pool choice. An unbound run
    // has no triggering account before dispatch.
    profileId: boundId,
    reason: "profile_headroom_preflight",
    candidates: candidates(),
    subjectLimit: null,
  });
  emit("route.account.pool_exhausted", {
    harness_id: harnessId,
    reason: selection.outcome,
    resets_at: failure.resetsAt,
    fallback: null,
    ...(boundId ? { from_profile_id: boundId } : {}),
  });
  throw failure;
}
