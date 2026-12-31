import type {
  CredentialKind,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  QuotaAdmissionSnapshot,
  QuotaConstraint,
  QuotaRequestKind,
  QuotaSnapshot,
} from "@claudexor/schema";
import {
  ControlProblem,
  isUnsupportedLocationStatus,
  REACTIVE_COOLDOWN_SOURCE,
  isReopeningUnknownCooldownId,
  quotaSnapshotAvailability,
  quotaSourceTraits,
} from "@claudexor/schema";

/**
 * Typed verdict that a credential subject's own observed quota evidence blocks
 * spending right now (A4 cooldown reader). `kind` distinguishes a spent window
 * with a known future reset (`exhausted`) from a live rate-limit cooldown
 * (`cooldown`); `resets_at` is the earliest known release instant, and the
 * id and kind describe the window that owns that instant.
 */
export interface QuotaBlock {
  blocked: true;
  constraint_id: string | null;
  /** Null while a usage refusal with no reopening time is active (#558): no
   * time is known for the account, whatever its cooldown or other windows say. */
  resets_at: string | null;
  /** Set only for that refusal: no reader may present it as a window a timer heals. */
  reopening?: "unknown";
  /** That refusal's bounded engine cooldown end: a recheck instant, never a reset. */
  recheck_at?: string;
  kind: "exhausted" | "cooldown";
}

/**
 * Does any observed quota window BLOCK this subject right now?
 *
 * Deliberately NOT a third copy of blocking semantics: each subject snapshot is
 * judged by the schema's own `quotaSnapshotAvailability` projection — the same
 * verdict the /v2/quota surface and the Accounts card show — so preflight can
 * never dispatch into a window the projection already calls unavailable.
 *
 * Two deliberate contrasts with `profileHeadroomBreach` (which stays fresh-only
 * for its configured usage threshold):
 * - STALE evidence blocks too. A cooldown/reset instant is absolute clock
 *   truth: the registry keeps a stale snapshot alive exactly because its
 *   `cooldown_until` still extends into the future (activeSnapshots), and a
 *   reactive vendor limit observed six minutes ago is still a live limit even
 *   though its snapshot has aged past the 5-minute fresh horizon.
 * - Blocking is EVIDENCE-of-limit, not usage-ratio proximity: an expired or
 *   unknown-reset window never blocks (the projection treats it as stale data).
 *
 * Model scope fails OPEN by construction: the projection matches by
 * case-insensitive alias containment, so a vendor display label
 * ("Gemini 3.7 Flash High") that cannot be proven to cover the routed slug
 * ("grok-4.6" — or even an unprovable "gemini-3.7-flash") leaves the subject
 * spendable rather than cooling every model on the account. A scoped window
 * with NO model context blocks only when it declares it governs the
 * unspecified-model route.
 *
 * The subject KEY includes `credential_route` (final-review fix): the
 * native-session default and the managed-api-key default of one harness BOTH
 * carry subject_id=null, so without the route an api_key cooldown would cool
 * the subscription session (and vice versa). `subjectRoute` speaks the
 * callers' vocabulary (`limitSubjectRoute`); `null` = honestly unknown route —
 * fail open to the legacy any-route match rather than unblocking on a
 * technicality (no current caller passes null).
 */
export function profileQuotaBlock(
  snapshots: readonly QuotaAdmissionSnapshot[],
  harnessId: string,
  profileId: string | null,
  subjectRoute: "local_session" | "api_key" | null,
  model?: string | null,
  now?: Date,
  requestKind?: QuotaRequestKind,
): QuotaBlock | null {
  const wantRoute =
    subjectRoute === "local_session"
      ? "vendor_native"
      : subjectRoute === "api_key"
        ? "managed_api_key"
        : null;
  const matching = snapshots.filter(
    (snapshot) =>
      snapshot.subject.harness === harnessId &&
      (snapshot.subject.subject_id ?? null) === profileId &&
      (wantRoute === null || snapshot.subject.credential_route === wantRoute),
  );
  if (matching.length === 0) return null;
  let unspecifiedGroupsByRoute: Map<string, QuotaConstraint[]> | null = null;
  const unspecifiedGroupsFor = (
    snapshot: QuotaSnapshot,
  ): readonly QuotaConstraint[] | undefined => {
    if (model != null || REACTIVE_COOLDOWN_SOURCE[snapshot.subject.harness] !== snapshot.source) {
      return undefined;
    }
    const route = snapshot.subject.credential_route;
    let groups = unspecifiedGroupsByRoute?.get(route);
    if (groups === undefined) {
      groups = [];
      for (const candidate of matching) {
        if (
          candidate.subject.credential_route !== route ||
          !quotaSourceTraits(candidate.source).vendorAuthenticated
        ) {
          continue;
        }
        for (const constraint of candidate.constraints) {
          if (constraint.applies_to_unspecified_model === true) groups.push(constraint);
        }
      }
      unspecifiedGroupsByRoute ??= new Map();
      unspecifiedGroupsByRoute.set(route, groups);
    }
    return groups.length > 0 ? groups : undefined;
  };
  let dated: QuotaBlock | null = null;
  let includedUsageDenied = false;
  for (const snapshot of matching) {
    includedUsageDenied ||= requestKind !== "image" && snapshot.includedUsageDenied === true;
    const unspecifiedModelGroups = unspecifiedGroupsFor(snapshot);
    const opts = {
      now,
      model: model ?? null,
      requestKind,
      ...(unspecifiedModelGroups ? { unspecifiedModelGroups } : {}),
    };
    const availability = quotaSnapshotAvailability(snapshot, opts);
    if (availability.state === "available") continue;
    // #558: an active, applicable usage refusal with no reopening time decides
    // the account's verdict whatever else blocks it. Another window's date
    // keeps its meaning for that window only and promises nothing about the
    // account; the refusal's own cooldown end is a recheck, never a reset.
    const refusal = snapshot.constraints.find(
      (constraint) =>
        isReopeningUnknownCooldownId(constraint.id) &&
        availability.blocking_constraints.includes(constraint.id),
    );
    if (refusal) {
      const recheckAt = refusal.cooldown_until ? Date.parse(refusal.cooldown_until) : Number.NaN;
      const nowMs = (now ?? new Date()).getTime();
      const recheck =
        Number.isFinite(recheckAt) && recheckAt > nowMs ? refusal.cooldown_until : null;
      return {
        blocked: true,
        constraint_id: refusal.id,
        resets_at: null,
        reopening: "unknown",
        ...(recheck ? { recheck_at: recheck } : {}),
        kind: "cooldown",
      };
    }
    if (dated) continue;
    // One snapshot may block on several windows. Report the window whose own
    // release is the projection's earliest recheck instant, with that window's
    // kind, so id, kind and reset never come from different windows.
    const controlling = snapshot.constraints
      .filter((constraint) => availability.blocking_constraints.includes(constraint.id))
      .map((constraint) => ({
        id: constraint.id,
        own: quotaSnapshotAvailability(
          { constraints: [constraint], source: snapshot.source, subject: snapshot.subject },
          opts,
        ),
      }))
      .find(({ own }) => own.resets_at === availability.resets_at);
    dated = {
      blocked: true,
      constraint_id: controlling?.id ?? availability.blocking_constraints[0] ?? null,
      resets_at: availability.resets_at,
      kind:
        controlling && controlling.own.state !== "available"
          ? controlling.own.state
          : availability.state,
    };
  }
  return (
    dated ??
    (includedUsageDenied
      ? {
          blocked: true,
          constraint_id: "codex:ordinary_usage_denied",
          resets_at: null,
          reopening: "unknown",
          kind: "exhausted",
        }
      : null)
  );
}

/**
 * One row of `route.profile.rotation_exhausted` candidate evidence, as the
 * pool-exhausted terminal consumes it. Structural on purpose: the rotation
 * module's rows satisfy it without this module importing that module (the
 * import runs the other way).
 */
export interface PoolExhaustionCandidate {
  profile_id: string;
  credential_kind?: CredentialKind;
  rejected: string;
  /** The probe's remedy for a not_ready row, independent of its quota. */
  signIn?: SignInAccount["state"];
  locationRefusal?: string;
  /** What a person reads about the owner's own rule that holds this account back
   * (`heldByRule`); null or absent when none does. */
  held?: string | null;
  /** `used_ratio: null` = a weekly reserve that no current reading could check. */
  headroom: {
    resets_at: string | null;
    used_ratio?: number | null;
    weekly_keep_percent?: number;
  } | null;
  cooldown: { resets_at: string | null; reopening?: "unknown" } | null;
  /** A7: a live `credential_unusable` verdict about this row's credential —
   * dead-credential evidence for the terminal's claim, and an exclusion from
   * the reset fold (a dead credential's windows promise no reopen). */
  unusable?: { code: string } | null;
}

/** Rejection labels that keep a row a POOL MEMBER for the reset fold. The
 * other labels (`not_ready`, `not_in_rotation_policy`,
 * `credential_kind_mismatch`) mark identities rotation could never select, so
 * their quota evidence must not shape the pool's reopen promise. */
const POOL_MEMBER_REJECTIONS = new Set([
  "current",
  "already_tried",
  "headroom_exceeded",
  "weekly_usage_unknown",
  "cooldown",
  "not_selected",
]);

/**
 * Whether one exhaustion row is CREDENTIAL-LAYER EVIDENCE for the pool
 * terminal's claim (final-review fix): the fold's member labels plus
 * `credential_unusable` — a dead credential IS a pool member whose typed
 * verdict is evidence, even though the reset fold excludes its windows (they
 * promise no reopen). Rows naming identities rotation could never select
 * (`not_ready`, `not_in_rotation_policy`, `credential_kind_mismatch`) never
 * count: an api_key sibling's stale cooldown must not let a subscription
 * subject's structural death terminalize as "the credential pool refused".
 * Nor does an account's own weekly reserve: it stops new work and explains no
 * failure of the work the account already had.
 */
export function poolMemberEvidence(candidate: PoolExhaustionCandidate): boolean {
  if (
    !POOL_MEMBER_REJECTIONS.has(candidate.rejected) &&
    candidate.rejected !== "credential_unusable"
  )
    return false;
  return (
    (candidate.headroom !== null && candidate.headroom.weekly_keep_percent === undefined) ||
    candidate.cooldown !== null ||
    (candidate.unusable ?? null) !== null
  );
}

/** A full reserve survives every reset. Only the refusal uses this label:
 * the ready account still participates in ordinary and paid admission. */
export const fullWeeklyHold = {
  rejected: "weekly_reserve_full",
  held: "100% weekly reserve prevents new work",
  headroom: null,
  cooldown: null,
  unusable: null,
} as const;

/** Rejections of an account that no quota window or login could make serve
 * this request (disabled, model-incompatible, outside the rotation policy, kept
 * out by the owner's rule, the wrong credential kind), or whose cause another row
 * already states (a sharer of the account that just hit its limit): such a row
 * states no cause of the pool's refusal. */
const NO_CAUSE_REJECTIONS = new Set([
  "disabled",
  "model_incompatible",
  "not_in_rotation_policy",
  "credential_kind_mismatch",
  "manual_only",
  "extra_usage_enabled",
  fullWeeklyHold.rejected,
  "shared_limit",
]);

/** Rejections by the owner's own rules for one account. The terminal names them: without
 * that a person would look for a quota or sign-in problem the account does not have. */
const RULE_REJECTIONS = new Set([
  "manual_only",
  "extra_usage_enabled",
  fullWeeklyHold.rejected,
  "headroom_exceeded",
  "weekly_usage_unknown",
]);

/** Whether one exhaustion row states a cause of the pool's refusal
 * (`poolCauses`): a `not_ready` row can explain a missing login,
 * though only pool members' windows ever shape its reset. */
export function poolCauseRow(candidate: PoolExhaustionCandidate): boolean {
  return !NO_CAUSE_REJECTIONS.has(candidate.rejected);
}

export type HeldAccount = { credentialProfileId: string; reason: string };
export type SignInAccount = { credentialProfileId: string; state: "required" | "unknown" };

/** #793: preserve the vendor's diagnosis for a signed-in but ineligible account. */
export function signInEvidence(
  status?: CredentialProfileStatus,
): Pick<PoolExhaustionCandidate, "signIn" | "locationRefusal"> {
  if (isUnsupportedLocationStatus(status))
    return { locationRefusal: status?.detail ?? "unsupported location" };
  if (status?.availability === "unavailable") {
    if (status.verification === "not_run") return { signIn: "required" };
    if (status.verification === "failed" && status.verification_source === "vendor")
      return { signIn: "required" };
  }
  if (status?.availability === "available" && status.verification === "failed")
    return { signIn: "required" };
  return { signIn: "unknown" };
}

const compareId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Put actionable logins first, including when HTTP has to truncate the list. */
export function orderedSignInAccounts(accounts: readonly SignInAccount[]): SignInAccount[] {
  const states = new Map<string, SignInAccount["state"]>();
  for (const { credentialProfileId, state } of accounts)
    if (state === "required" || !states.has(credentialProfileId))
      states.set(credentialProfileId, state);
  return Array.from(states, ([credentialProfileId, state]) => ({
    credentialProfileId,
    state,
  })).sort((a, b) => {
    if (a.state !== b.state) return a.state === "required" ? -1 : 1;
    return compareId(a.credentialProfileId, b.credentialProfileId);
  });
}

export function signInAccountsText(accounts: readonly SignInAccount[]): string {
  return accounts
    .map(({ credentialProfileId: id, state }) =>
      state === "required"
        ? `; "${id}" needs sign-in`
        : `; sign-in for "${id}" could not be checked`,
    )
    .join("");
}

/** The accounts a pool refusal names as held back by their own rules, in one phrase. */
export function heldAccountsText(held: readonly HeldAccount[]): string {
  return held.length > 0
    ? `; held back by account settings: ${held.map((row) => `"${row.credentialProfileId}" (${row.reason})`).join(", ")}`
    : "";
}

const POOL_ROWS = Symbol("credentialPoolRows");

/** The candidate rows a pool decision judged, or null for any other error. */
export function poolRefusalRows(err: unknown): readonly PoolExhaustionCandidate[] | null {
  return err instanceof Error
    ? ((err as { [POOL_ROWS]?: readonly PoolExhaustionCandidate[] })[POOL_ROWS] ?? null)
    : null;
}

/** Attach the rows a pool decision judged to its refusal (not serialized), so
 * a later decision over a wider set of accounts refolds them (`poolRefusalRows`). */
export function withPoolRefusalRows<E extends Error>(
  error: E,
  rows: readonly PoolExhaustionCandidate[],
): E {
  return Object.defineProperty(error, POOL_ROWS, { value: rows });
}

/** The provider block controls the recheck even when undated (#558). Only
 * without a block can the breaching window supply its reset. The date is the
 * earliest recheck, not a promise that the whole account is ready then. */
export function quotaRefusalResetsAt(
  breach: PoolExhaustionCandidate["headroom"],
  block: PoolExhaustionCandidate["cooldown"],
): string | null {
  if (block?.reopening === "unknown") return null;
  return block ? block.resets_at : (breach?.resets_at ?? null);
}

const memberReset = (row: PoolExhaustionCandidate) =>
  quotaRefusalResetsAt(row.headroom, row.cooldown);

const earliestReset = (limits: Array<string | null>) =>
  limits.length > 0 && limits.every((at): at is string => at !== null)
    ? limits.reduce((earliest, at) => (Date.parse(at) < Date.parse(earliest) ? at : earliest))
    : null;

/**
 * The WHOLE pool refused, MACHINE-READABLY (A5).
 *
 * Mirrors `subscriptionWindowExhausted`'s reasoning: nothing malfunctioned —
 * no credential in this harness's rotation pool can serve the run right now,
 * which is exactly what `harness_unavailable` means. The message stays human;
 * the machine reads `code` and `resetsAt`, which the run terminal lifts onto
 * `final/failure.yaml` verbatim.
 *
 * `resetsAt` folds the EARLIEST known reset WITHIN the pool — the first
 * instant any member reopens — including the current/default subject's own
 * observed limit (`subjectLimit`, consulted only when no candidate row already
 * carries the subject's evidence). Omit it for a dead credential or a 100%
 * weekly reserve because a reset cannot release either. This reverses the
 * ACROSS-CANDIDATES rule (`unanimousDeclaredFailure` keeps the LATEST reset:
 * every slot must reopen); here ONE reopened member is enough to retry. Same
 * honesty rule as there: a limit-evidenced member with an UNKNOWN reset makes
 * the pool's reset unknown — a partial answer is worse than none — while
 * members rejected without limit evidence (e.g. structurally dead) never
 * poison the fold.
 */
export function credentialPoolExhausted(args: {
  harnessId: string;
  model?: string | null;
  requestKind?: QuotaRequestKind;
  /** The triggering subject: a pinned profile id, or null for the default. */
  profileId: string | null;
  reason:
    "profile_headroom_preflight" | "vendor_limit_rejected" | "structural_pre_progress_failure";
  candidates: readonly PoolExhaustionCandidate[];
  /** The triggering subject's own observed limit evidence, when the candidate
   * rows cannot carry it (the default subject has no row; a just-observed
   * typed limit may not be ingested into the registry yet). */
  subjectLimit: { resets_at: string | null } | null;
  /** The differential probe's verdict on the triggering subject (A7), when it
   * found the credential itself dead — the terminal then says so instead of
   * promising a quota reset that will never help. */
  subjectUnusable?: Pick<CredentialUnusableObservation, "code"> | null;
  subjectLoginEligible?: boolean;
}): Error & { resetsAt: string | null } {
  // A dead credential's quota windows promise no reopen: a row with a live
  // `credential_unusable` verdict never joins the fold, whatever its label.
  const candidates = args.candidates.toSorted((a, b) => compareId(a.profile_id, b.profile_id));
  const subjectRow = candidates.find((c) => c.profile_id === args.profileId);
  // Rules may have changed since the triggering try. Its stream cannot
  // restore a reset or login remedy the account's rule has ruled out.
  const subjectHeld = subjectRow?.rejected === fullWeeklyHold.rejected;
  const members = candidates.filter(
    (c) =>
      POOL_MEMBER_REJECTIONS.has(c.rejected) &&
      !c.unusable &&
      !(c === subjectRow && args.subjectUnusable) &&
      (c.headroom !== null || c.cooldown !== null),
  );
  // A member refused with no known reopening (#558) promises no instant, whatever
  // else it reports: one such member leaves the pool's reset unknown.
  const limits = members.map(memberReset);
  // Same rule for the triggering subject: its own observed limit joins the
  // fold only while its credential is not observed dead — the terminal must
  // not promise the DEAD subject's reset as the instant the pool reopens.
  if (
    args.subjectLimit &&
    !subjectHeld &&
    !args.subjectUnusable &&
    !members.some((c) => c.profile_id === args.profileId)
  ) {
    limits.push(args.subjectLimit.resets_at);
  }
  const resetsAt = earliestReset(limits);
  const subject = args.profileId ? `profile "${args.profileId}"` : "the default credentials";
  // Compact typed causes, not a claim inferred from "pool exhausted" prose.
  // Disabled/model-incompatible rows cannot become usable by quota or login.
  const signIns: SignInAccount[] = [];
  const quotaLimits: Array<string | null> = [];
  const causes = new Set<string>();
  for (const candidate of candidates) {
    if (!poolCauseRow(candidate)) continue;
    const unusable = (candidate === subjectRow && args.subjectUnusable) || candidate.unusable;
    const state =
      unusable?.code === "auth_revoked"
        ? "required"
        : unusable?.code === "verification_failed" &&
            candidate.credential_kind === "config_dir_login"
          ? "unknown"
          : candidate.signIn;
    // Stored keys and OAuth tokens can be revoked too, but have no sign-in flow.
    if (
      state &&
      (candidate !== subjectRow || args.subjectLoginEligible !== false) &&
      (!candidate.credential_kind || candidate.credential_kind === "config_dir_login")
    )
      signIns.push({ credentialProfileId: candidate.profile_id, state });
    if (state === "required") causes.add("auth");
    else if (
      !unusable &&
      POOL_MEMBER_REJECTIONS.has(candidate.rejected) &&
      (candidate.headroom || candidate.cooldown) &&
      // Neither an undated usage refusal (#558) nor an unread week proves quota.
      candidate.cooldown?.reopening !== "unknown" &&
      candidate.headroom?.used_ratio !== null
    ) {
      causes.add("quota");
      quotaLimits.push(memberReset(candidate));
    } else causes.add("unavailable");
  }
  // Without a row the subject's refusal proves auth, but no eligible login.
  if (!subjectRow && args.subjectUnusable?.code === "auth_revoked") causes.add("auth");
  const poolCauses = [...causes];
  const signInAccounts = orderedSignInAccounts(signIns);
  const cause =
    poolCauses.length === 1 && poolCauses[0] === "auth"
      ? "no available account has usable authentication"
      : poolCauses.length === 1 && poolCauses[0] === "quota"
        ? "the available accounts have an active quota limit"
        : "the available accounts cannot serve this request";
  const held = candidates.flatMap(({ profile_id, rejected, held: reason }) =>
    reason && RULE_REJECTIONS.has(rejected) ? [{ credentialProfileId: profile_id, reason }] : [],
  );
  const error = new Error(
    `credential pool exhausted for "${args.harnessId}": ${cause}; ${subject} has no eligible replacement` +
      (args.subjectUnusable
        ? `; the subject's credential itself was observed unusable (${args.subjectUnusable.code})`
        : "") +
      (resetsAt ? `; earliest pool reset ${resetsAt}` : "") +
      candidates
        .map((c) => (c.locationRefusal ? `; ${c.profile_id}: ${c.locationRefusal}` : ""))
        .join("") +
      signInAccountsText(signInAccounts) +
      heldAccountsText(held),
  );
  return Object.assign(withPoolRefusalRows(error, args.candidates), {
    code: "credential_pool_exhausted",
    // No internal failure occurred. No account can serve now, and only the causes
    // tell whether a reset would help.
    category: "harness_unavailable",
    resetsAt,
    problem: ControlProblem.parse({
      code: "credential_pool_exhausted",
      message: error.message,
      retryable: false,
      context: {
        resetsAt,
        model: args.model ?? null,
        requestKind: args.requestKind ?? "text",
        subject: { harness: args.harnessId, profile_id: args.profileId },
        poolCauses,
        // An unread protected week can undate the pool without hiding a proven limit.
        ...(quotaLimits.length ? { quotaResetsAt: earliestReset(quotaLimits) } : {}),
        ...(signInAccounts.length > 0 ? { signInAccounts } : {}),
        ...(held.length > 0 ? { heldAccounts: held } : {}),
      },
    }),
  });
}
