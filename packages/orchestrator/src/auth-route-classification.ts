import type { RouteAuthEvidence } from "@claudexor/budget";
import type { DiagnosticGeneration, HarnessAdapter, HarnessRunContext } from "@claudexor/core";
import {
  AUDIO_MIME_TYPES,
  type Attachment,
  type AuthPreference,
  type AuthSourceKind,
  type AuthSourceReadiness,
  type AuthVerification,
  type CredentialProfile,
  type CredentialProfileStatus,
  type HarnessEvent,
  type HarnessRunSpec,
  type ProcessingCostBasis,
} from "@claudexor/schema";

/**
 * Auth-mode classification for route ranking and billing evidence (#121
 * part 1). Two small total maps keep the ladder in `orderPool` /
 * `routeBillingKnowledge` honest: a lane's classification comes from the
 * FROZEN quota-admission credential route when one exists, else from the
 * RESOLVED auth preference (per-run > per-harness config > global config via
 * `authPreferenceForHarness`) — never from the raw run input, which reads
 * `auto` for every config-level preference user.
 */

/** The routing auth mode a frozen quota-admission credential route proves. */
export function authModeForCredentialRoute(
  route: "managed_api_key" | "vendor_native" | null,
): "api_key" | "local_session" | null {
  if (route === "managed_api_key") return "api_key";
  if (route === "vendor_native") return "local_session";
  return null;
}

/** The routing auth mode a RESOLVED preference claims; `auto` claims none
 * (the caller falls back to settled-metric/manifest evidence). */
export function authModeForPreference(
  preference: AuthPreference,
): "api_key" | "local_session" | null {
  if (preference === "api_key") return "api_key";
  if (preference === "subscription") return "local_session";
  return null;
}

/**
 * The billing verification one selected profile's own readiness proves
 * (#260). Only a fresh vendor-backed verdict counts: `passed` from the local
 * store says a login file is present, and a bounded stale observation is
 * never a fresh pass (INV-060: transport proof is not entitlement).
 */
export function profileBillingVerification(status: CredentialProfileStatus): AuthVerification {
  return status.verification_source === "vendor" && status.stale !== true
    ? status.verification
    : "not_run";
}

/** A source the doctor found and did not see fail: the bar an adapter elects it by. */
const usable = (source: AuthSourceReadiness): boolean =>
  source.availability === "available" && source.verification !== "failed";

/**
 * Typed auth-route evidence for one candidate (QA-034): the concrete
 * credential route the resolved auth mode maps to, plus the verification for
 * the credential that route runs under. A profile selected at quota admission
 * is judged by its own verification (#260): the doctor's `auth_sources`
 * describe the default store, a different credential. Only a profile-less
 * route reads them — `local_session` → vendor_native + the native/OAuth source
 * verification; `api_key` → managed_api_key + the key source verification.
 * Unknown route → no evidence (the router keeps its conservative
 * metric-derived billing). Verification is a typed verdict — never inferred
 * from mere availability.
 */
export function authRouteEvidenceFor(
  authMode: "local_session" | "api_key" | "unknown",
  sources: readonly AuthSourceReadiness[],
  profileVerification: AuthVerification | null,
): RouteAuthEvidence | undefined {
  if (authMode === "unknown") return undefined;
  const route = authMode === "api_key" ? "managed_api_key" : "vendor_native";
  if (profileVerification !== null) return { route, verification: profileVerification };
  const source = sources.find(
    (s) =>
      usable(s) &&
      (authMode === "local_session"
        ? s.source === "native_session" || s.source === "oauth_token_env"
        : s.source === "api_key_env" ||
          s.source === "api_key_flag" ||
          s.source === "provider_auth_file"),
  );
  return { route, verification: source?.verification ?? "not_run" };
}

/**
 * When diagnostic generation is forbidden, pin a profileless lane only to its
 * verified native login in the run's environment. Setup tokens and API keys
 * do not qualify. Codex Auto's zero-budget or audio hold is recorded separately.
 */
export function pinnedNativeAdmission(
  mode: DiagnosticGeneration,
  profile: CredentialProfile | null,
  route: "vendor_native" | "managed_api_key" | null,
  sources: readonly AuthSourceReadiness[],
): { pinnedNative?: true } {
  return mode === "forbidden" &&
    profile === null &&
    route === "vendor_native" &&
    verifiedLogin(sources)
    ? { pinnedNative: true }
    : {};
}

export function verifiedLogin(sources: readonly AuthSourceReadiness[]): boolean {
  return sources.some(
    (s) =>
      s.source === "native_session" &&
      s.availability === "available" &&
      s.verification === "passed",
  );
}

/** A profileless send keeps its admission's verified native pin only while it still spawns
 * strictly on that login: no account row and the explicit subscription route. A later send
 * whose effective route left it (another model's account, a pool API key) proves nothing. */
export function pinnedNativeSpawn(
  admission: { pinnedNative?: true } | undefined,
  spec: Pick<HarnessRunSpec, "credential_profile" | "auth_preference">,
): boolean {
  return (
    admission?.pinnedNative === true &&
    !spec.credential_profile &&
    spec.auth_preference === "subscription"
  );
}

/** Whether a request carries a recording the native audio transport would send. */
export function carriesAudio(attachments: readonly Attachment[] | undefined): boolean {
  return attachments?.some((a) => a.kind === "file" && AUDIO_MIME_TYPES.includes(a.mime)) ?? false;
}

/**
 * Hold a default Auto send to the login. This prevents a paid fallback but cannot prove the
 * login's entitlement. The adapter refuses an API key itself for a send that carries the recording,
 * with its own Auto refusal. It cannot recognize the lane's sends without one (a long thread's
 * summary, the Deep Scan reducer) and would elect a payer again, so those name `subscription`.
 * A send moved onto an account row is that row's.
 */
export function holdNativeOnlySend(
  admission: { autoNativeOnly?: "verified" | "unknown" } | undefined,
  spec: Pick<HarnessRunSpec, "credential_profile" | "auth_preference" | "attachments">,
): boolean {
  if (!admission?.autoNativeOnly || spec.credential_profile || spec.auth_preference === "api_key")
    return false;
  if (!carriesAudio(spec.attachments)) spec.auth_preference = "subscription";
  return true;
}

/**
 * Marks a lane without a row that was admitted on the stored Claude setup token: the default
 * login is elected first and was not usable. Both are the `vendor_native` route, but each keeps
 * its sessions in a store of its own (`claudeResumeScope`).
 */
export function setupTokenAdmission(
  profile: CredentialProfile | null,
  route: "vendor_native" | "managed_api_key" | null,
  sources: readonly AuthSourceReadiness[],
): { setupToken?: true } {
  const ready = (name: AuthSourceReadiness["source"]) =>
    sources.some((s) => s.source === name && usable(s));
  const onToken = ready("oauth_token_env") && !ready("native_session");
  return profile === null && route === "vendor_native" && onToken ? { setupToken: true } : {};
}

/** What a lane's admission settled about the credential of a send without an account row. */
type LaneAdmission =
  | {
      profile: CredentialProfile | null;
      route?: "vendor_native" | "managed_api_key" | null;
      setupToken?: true;
    }
  | undefined;

/**
 * The credential source admission chose for an Auto send without an account row. The send stays
 * Auto, even on a model override (fallback or budget downgrade), but the lane's store and session
 * belong to this source, so its launch may use no other. Undefined where nothing is left to elect
 * (an explicit preference, a row) or admission proved no route. Read from the send itself: a hop
 * that moved it onto a row leaves nothing stale. The API key also makes the send metered
 * (admitCurrentProfileDispatch).
 */
export function admittedAuthSource(
  admission: LaneAdmission,
  send: Pick<HarnessRunSpec, "auth_preference" | "credential_profile">,
): AuthSourceKind | undefined {
  if (send.auth_preference !== "auto" || send.credential_profile) return undefined;
  if (admission?.profile !== null) return undefined;
  if (admission.route === "managed_api_key") return "api_key_env";
  if (admission.setupToken) return "oauth_token_env";
  return admission.route ? "native_session" : undefined;
}

/**
 * Identify the store independently of the preference forwarded to the adapter: Auto uses the
 * store of its admitted source.
 */
export type LaneStorePreference = AuthPreference | "oauth_token";
export function laneStorePreference(
  admission: LaneAdmission,
  send: Pick<HarnessRunSpec, "auth_preference" | "credential_profile">,
): LaneStorePreference {
  const source = admittedAuthSource(admission, send);
  if (source === "api_key_env") return "api_key";
  if (source === "oauth_token_env") return "oauth_token";
  return send.auth_preference;
}

/** Start one engine send, holding an adapter that elects its own credential to the admitted one. */
export function launchAdmitted(
  adapter: HarnessAdapter,
  admission: LaneAdmission,
  send: HarnessRunSpec,
  context?: HarnessRunContext,
): AsyncIterable<HarnessEvent> {
  const source = admittedAuthSource(admission, send);
  const launch = source ? { ...context, admittedAuthSource: source } : context;
  return launch && adapter.runWithContext
    ? adapter.runWithContext(send, launch)
    : adapter.run(send);
}

/**
 * The one withheld-$0 reading of a Processing `included` class, at routing and at every send:
 * it stands only on the route's own subscription proof (a named row's vendor verification, or
 * the verified native pin on a `pinnedNativeSpawn`). Any other included receipt is unknown, so
 * the ledger refuses it at $0. Other modes and every other class are returned unchanged.
 */
export function withheldCostBasis(
  mode: DiagnosticGeneration | undefined,
  entitled: boolean,
  basis: ProcessingCostBasis,
): ProcessingCostBasis {
  return mode === "forbidden" && !entitled && basis.kind === "included"
    ? { ...basis, kind: "unknown" }
    : basis;
}
