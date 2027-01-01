import { claudeCreditFamily, claudeModelBase } from "@claudexor/schema";
import {
  HarnessUnavailableError,
  readModelCatalog,
  type DiagnosticGeneration,
} from "@claudexor/core";
import {
  allowsPaidRoute,
  eligibleHarnesses,
  type BudgetLedger,
  type RouteAuthEvidence,
  type RouterCandidate,
} from "@claudexor/budget";
import type { EventLog } from "@claudexor/event-log";
import type {
  AuthPreference,
  AuthSourceReadiness,
  CredentialProfile,
  CredentialUnusableObservation,
  CreditAdmission,
  GlobalConfig,
  HarnessRunSpec,
  PaidBudget,
  PaidFallback,
  QuotaSnapshot,
} from "@claudexor/schema";
import { AdmissionProfileProbes } from "./account-admission-probes.js";
import { AskReadinessRefusal, unknownAskReadiness } from "./account-admission-refusal.js";
import { applicableCredentialUnusable } from "./account-evidence.js";
import { AccountRules } from "./account-policy.js";
import {
  carriesAudio,
  pinnedNativeAdmission,
  setupTokenAdmission,
  verifiedLogin,
} from "./auth-route-classification.js";
import { effectiveAuthPreference } from "./credential-profiles.js";
import { profileQuotaBlock } from "./credential-cooldown.js";
import { pollerCredentialRejections } from "./credential-differential.js";
import { profileHeadroomBreach } from "./credential-profile-rotation.js";
import type { OrchestratorCredentials } from "./orchestrator-credentials.js";
import { laneCostEvidence } from "./orchestrator-route-ranking.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import { prepareRoutedProcessing, quotaAdmissionModel } from "./processing-routing.js";
import { claudeCreditTarget, type RunCreditReader } from "./run-credit-dispatch.js";

/** Everything a lane's admission decides about the account it will spawn on. */
export type LaneAccountSubject = Pick<
  RoutedAdapter,
  | "quotaAdmission"
  | "paidFallback"
  | "billingVerificationForProfile"
  | "assertCurrentAskReadiness"
  | "readAccountCredits"
>;

export interface LaneAdmissionContext {
  input: RunInput;
  credentials: Pick<
    OrchestratorCredentials,
    | "selectedProfileBillingVerification"
    | "assertRecentAskDispatch"
    | "poolApiKeyRoute"
    | "preflightProfile"
  > &
    Partial<Pick<OrchestratorCredentials, "accountRules">>;
  probes: AdmissionProfileProbes;
  diagnosticGeneration: DiagnosticGeneration;
  noPaidBudget?: boolean;
  authSources: (harnessId: string) => readonly AuthSourceReadiness[];
  authPreference: (harnessId: string) => AuthPreference;
  paidFallback: PaidFallback;
  migrationGate?: (harnessId: string) => { reason: string } | null;
  readAccountCredits?: RunCreditReader;
}

/** A known native credit transport, even when this run may only use included quota. */
export function canReadmitCreditLane(
  routed: RoutedAdapter,
  supported: readonly string[] | undefined,
): boolean {
  const { profile, route } = routed.quotaAdmission;
  return Boolean(
    route === "vendor_native" &&
    profile?.credential_kind === "config_dir_login" &&
    supported?.includes(routed.adapter.id),
  );
}

/** Same account resolver at route planning and when taking a new lease for a
 * named native lane. A second admission cannot switch credential kind, even
 * if the formerly named pool disappeared or settings now request a key. */
export async function selectLaneAccount(
  ctx: LaneAdmissionContext,
  routed: RoutedAdapter,
  model: string | null,
  ledger?: BudgetLedger,
  log?: EventLog,
  namedNativeOnly = false,
): Promise<RoutedAdapter> {
  const id = routed.adapter.id;
  let credit: CreditAdmission | undefined;
  const profile = await ctx.credentials.preflightProfile(
    ctx.input,
    id,
    model,
    log,
    routed.authRouteEstimate,
    ctx.diagnosticGeneration,
    ctx.probes,
    ledger,
    routed.refusedLogins,
    {
      creditAdmission: ctx.readAccountCredits,
      onCreditSelected: (selected) => {
        credit = selected;
      },
    },
  );
  if (namedNativeOnly && profile?.credential_kind !== "config_dir_login")
    throw new HarnessUnavailableError(`${id} no longer has an admissible named native account`);
  // The ordinary selector can look free even though this login's
  // default is Fable with a spent included week. Determine funding before
  // leasing. Only an already eligible, approved Fable window needs a read.
  if (
    !credit &&
    id === "claude" &&
    profile?.credential_kind === "config_dir_login" &&
    (model === null || ["default", "best"].includes(claudeModelBase(model)!)) &&
    ctx.readAccountCredits?.(profile, "fable", undefined, model)
  ) {
    const read = await readModelCatalog(routed.adapter, {
      cwd: ctx.input.repoRoot,
      credentialProfile: profile,
      authPreference: "subscription",
      ownedCapture: true,
      abortSignal: ctx.input.signal,
    });
    if (read.status === "listed") {
      const resolved = claudeCreditTarget(model, read.models);
      if (claudeCreditFamily(resolved) === "fable")
        credit = ctx.readAccountCredits(profile, resolved, undefined, model);
    }
  }
  return { ...routed, ...(await admitLaneAccount(ctx, routed, model, profile, credit)) };
}

type NativeCreditPolicy = {
  input: RunInput;
  credentials: OrchestratorCredentials;
  ledger: BudgetLedger;
  readConfig: () => GlobalConfig;
  unusable: () => readonly CredentialUnusableObservation[];
  migrationGate: LaneAdmissionContext["migrationGate"];
  alternatives: readonly RoutedAdapter[];
};

type NativeLaneReadmission = {
  creditPolicy: NativeCreditPolicy;
  routed: RoutedAdapter;
  log: EventLog;
  paidBudget: PaidBudget;
  snapshots: () => QuotaSnapshot[];
  cwd: string;
  envForProfile?: (profile: CredentialProfile | null) => Record<string, string>;
};

export class CreditLeasePolicyRefusal extends HarnessUnavailableError {
  constructor(
    id: string,
    readonly ordinaryHarnesses: readonly string[],
  ) {
    super(
      `${id} account credits are excluded by when_unavailable: ${ordinaryHarnesses.join(", ")} can use included service.`,
    );
  }
}

/** Use the already verified lanes and live local evidence; do not probe another provider. */
function creditLeasePolicyRefusal(
  args: NativeCreditPolicy,
  accountCredit: CreditAdmission,
): CreditLeasePolicyRefusal | undefined {
  const { input, ledger, credentials } = args;
  const config = args.readConfig();
  const { harnessId } = accountCredit;
  const paid = { harnessId, accountCredit };
  const policy = {
    paidFallback: config.routing.paid_fallback,
    primaryHarness: input.primaryHarness,
  };
  // The credit reader and dispatch guard own the unconditional `never` refusal.
  if (
    policy.paidFallback !== "when_unavailable" ||
    args.alternatives.length === 0 ||
    allowsPaidRoute(paid, policy, true)
  )
    return undefined;
  const quota = credentials.vendorQuotaObservations();
  const unusable = args.unusable();
  const pollerRefusals = pollerCredentialRejections(quota);
  const now = Date.now();
  const alternatives: RouterCandidate[] = args.alternatives.flatMap((lane) => {
    const id = lane.adapter.id;
    const settings = config.harnesses[id];
    const { profile, route, profileVerification, credit } = lane.quotaAdmission;
    if (
      id === harnessId ||
      credit ||
      settings?.enabled === false ||
      (!profile && settings?.native_credentials_enabled === false) ||
      args.migrationGate?.(id)
    )
      return [];
    const authRoute: RouteAuthEvidence | undefined = profile
      ? { route, verification: profileVerification ?? "not_run" }
      : lane.rankingAuthRoute;
    const credentialRoute = route ?? authRoute?.route;
    if (credentialRoute !== "vendor_native") return [];
    const model = quotaAdmissionModel(lane);
    const subjectId = profile?.profile_id ?? null;
    if (
      pollerRefusals.some(
        (refusal) =>
          refusal.harness_id === id &&
          refusal.profile_id === subjectId &&
          refusal.credential_route === credentialRoute,
      )
    )
      return [];
    if (
      profile &&
      (!config.credential_profiles.some(
        (row) =>
          row.enabled &&
          row.harness_id === id &&
          row.profile_id === subjectId &&
          row.credential_kind === profile.credential_kind &&
          row.isolation_locator === profile.isolation_locator &&
          row.secret_ref === profile.secret_ref,
      ) ||
        applicableCredentialUnusable(profile, { quota, unusable, model, route: credentialRoute }))
    )
      return [];
    const { headroom_threshold: threshold } = credentials.profilePolicy(input.repoRoot, id);
    const snapshots = quota.snapshots.filter((s) => s.subject.credential_route === credentialRoute);
    if (profile) {
      const rules = new AccountRules({
        registry: config.credential_profiles,
        harnessId: id,
        policy: settings?.profile_policy,
        facts: quota.accountFacts,
      });
      if (input.credentialProfileId !== subjectId && rules.of(profile.profile_id).excluded)
        return [];
      const { block, breach } = rules.limits({
        snapshots,
        profile,
        model,
        headroomThreshold: threshold,
        requestKind: "text",
        now,
      });
      if (block || breach) return [];
    } else if (
      profileQuotaBlock(snapshots, id, null, "local_session", model, new Date(now)) ||
      profileHeadroomBreach(snapshots, id, null, threshold, model, "text", now)
    )
      return [];
    return [
      {
        harnessId: id,
        available: true,
        credentialRoute,
        credentialSubjectId: subjectId,
        quotaModel: model,
        authRoute,
        costEvidence: laneCostEvidence(lane, authRoute),
      },
    ];
  });
  const ordinary = eligibleHarnesses(alternatives, { ledger, now, paidFallback: "never" });
  return ordinary.length
    ? new CreditLeasePolicyRefusal(harnessId, [...new Set(ordinary.map((lane) => lane.harnessId))])
    : undefined;
}

export type CreditPolicyCheck = (credit: CreditAdmission) => CreditLeasePolicyRefusal | undefined;

/** Same live comparison before a new lease, a paid rotation and the actual send. */
export function creditPolicyCheck(args: NativeCreditPolicy): CreditPolicyCheck {
  return (credit) => creditLeasePolicyRefusal(args, credit);
}

/** Claude reads a login through a child process, and a check without an answer would end the
 * run. A run that may not spend keeps its account while nothing the engine already knows
 * refuses the next send: its usage, the account rules, a changed or a rejected login. */
function keepsClaudeAccount({ routed, creditPolicy }: NativeLaneReadmission): boolean {
  const { profile } = routed.quotaAdmission;
  if (routed.adapter.id !== "claude" || routed.readAccountCredits || !profile) return false;
  const model = quotaAdmissionModel(routed);
  if (routed.familyMemberBlock?.(profile, model, { nativeSend: true }) !== null) return false;
  const quota = creditPolicy.credentials.vendorQuotaObservations();
  const unusable = [...creditPolicy.unusable(), ...pollerCredentialRejections(quota)];
  return !applicableCredentialUnusable(profile, { quota, unusable, model, route: "vendor_native" });
}

/** Re-admit just the named account and its costs for a separately scheduled
 * attempt. Harness capability was already admitted in the original route
 * context; running another doctor here can itself send a billable generation.
 */
export async function readmitNamedNativeLane(args: NativeLaneReadmission): Promise<RoutedAdapter> {
  const { routed, log, creditPolicy } = args;
  const { input, ledger, credentials, migrationGate } = creditPolicy;
  const config = creditPolicy.readConfig();
  const id = routed.adapter.id;
  const { model } = routed.quotaAdmission;
  input.signal?.throwIfAborted();
  const blocked = migrationGate?.(id);
  if (blocked) throw new HarnessUnavailableError(blocked.reason);
  if (config.harnesses[id]?.enabled === false)
    throw new HarnessUnavailableError(`${id} is disabled in settings`);
  ledger.replacePoolQuotaSnapshots(id, "vendor_native", args.snapshots());
  if (keepsClaudeAccount(args)) return routed;
  const probes = new AdmissionProfileProbes();
  const diagnosticGeneration = routed.diagnosticGeneration ?? "allowed";
  // The shared account selector probes the pool itself. A strict pin returns
  // its exact row there, so reuse its ordinary named readiness check first.
  if (credentials.effectiveProfileId(input, id) !== null) {
    const ready = await credentials.admitRouteRows({
      input,
      harnessId: id,
      model,
      defaultReady: false,
      quota: credentials.vendorQuotaObservations(),
      unusable: creditPolicy.unusable(),
      probe: credentials.admissionProbe(input, routed.adapter, probes),
    });
    input.signal?.throwIfAborted();
    if (!ready.admitted)
      throw new HarnessUnavailableError(
        `${id} credential profile is not ready: ${ready.pinVerdict}`,
      );
  }
  const fresh = await selectLaneAccount(
    {
      input,
      credentials,
      probes,
      diagnosticGeneration,
      authSources: () => [], // the required named account cannot use default-store evidence
      authPreference: (id) =>
        effectiveAuthPreference(
          input.authPreference,
          config.harnesses[id]?.auth_preference,
          config.routing.auth_preference,
        ),
      paidFallback: config.routing.paid_fallback,
      readAccountCredits: routed.readAccountCredits,
      migrationGate,
    },
    routed,
    model,
    ledger,
    log,
    true,
  );
  input.signal?.throwIfAborted();
  ledger.replacePoolQuotaSnapshots(id, "vendor_native", args.snapshots());
  const checkCreditPolicy = creditPolicyCheck(creditPolicy);
  const credit = fresh.quotaAdmission.credit;
  const refusal = credit && checkCreditPolicy(credit);
  if (refusal) throw refusal;
  const selection = routed.processingIntent
    ? { ...input, processingIntent: { ...input.processingIntent, [id]: routed.processingIntent } }
    : input;
  const refused = await prepareRoutedProcessing(
    [fresh],
    selection,
    args.cwd,
    config,
    args.paidBudget,
    () => args.envForProfile?.(fresh.quotaAdmission.profile),
    diagnosticGeneration,
  );
  input.signal?.throwIfAborted();
  if (refused.length) throw refused[0]!.error;
  if (fresh.readAccountCredits) fresh.checkCreditPolicy = checkCreditPolicy;
  return fresh;
}

/**
 * The one admitted subject of a lane on ONE account: its route, that account's
 * billing verification, the verified native pin, and — when the ordinary choice
 * picked a dated login after a local timeout — that login's one-attempt Ask
 * readiness (its stillCurrent recheck and the run-wide single handoff). A
 * family lane moved to another account (`prepareFamilyAccount`) is re-admitted
 * here, so no field of the first account's admission survives the move.
 * `assertCurrentAskReadiness` is always present as a key so an assignment
 * clears a previous account's callback.
 */
export async function admitLaneAccount(
  ctx: LaneAdmissionContext,
  routed: Pick<RoutedAdapter, "adapter" | "authRouteEstimate">,
  model: string | null,
  profile: CredentialProfile | null,
  credit?: CreditAdmission,
): Promise<LaneAccountSubject> {
  const harnessId = routed.adapter.id;
  const route = profile
    ? profile.credential_kind === "api_key"
      ? ("managed_api_key" as const)
      : ("vendor_native" as const)
    : // The explicitly-opted PAID route (Q3=A) classifies as managed_api_key.
      ctx.credentials.poolApiKeyRoute(ctx.input, harnessId)
      ? ("managed_api_key" as const)
      : routed.authRouteEstimate === "api_key"
        ? ("managed_api_key" as const)
        : routed.authRouteEstimate === "local_session"
          ? ("vendor_native" as const)
          : null;
  // The app-server's audio transport allows an explicitly selected API key,
  // including a bound key profile. A doctor estimate cannot make that choice.
  const defaultAuto =
    harnessId === "codex" && profile === null && ctx.authPreference(harnessId) === "auto";
  const audio = defaultAuto && carriesAudio(ctx.input.attachments);
  if (audio && route === "managed_api_key") {
    throw Object.assign(
      new HarnessUnavailableError(
        "Codex audio cannot switch from Auto to an OpenAI API key. Choose the key explicitly or restore native ChatGPT sign-in; nothing was sent.",
      ),
      {
        category: "harness_unavailable",
        code: "native_attachment_unavailable",
        nextActions: ["Choose OpenAI API-key auth explicitly or restore native Codex sign-in."],
      },
    );
  }
  const profileVerification = profile
    ? await ctx.credentials.selectedProfileBillingVerification(profile, ctx.probes)
    : null;
  const sources = ctx.authSources(harnessId);
  const pin = pinnedNativeAdmission(ctx.diagnosticGeneration, profile, route, sources);
  // Do not change which modes may run diagnostics. At zero budget, hold even text-only
  // sends on a native Codex lane to its login. A missing source receipt proves no price.
  const hold = audio || (defaultAuto && ctx.noPaidBudget && route === "vendor_native");
  const recent = ctx.probes.recentSelection(profile);
  const sharedWith =
    profile && route === "vendor_native"
      ? ctx.credentials.accountRules?.(ctx.input.repoRoot, harnessId).of(profile.profile_id)
          .sharedWith
      : undefined;
  return {
    quotaAdmission: {
      model,
      profile,
      route,
      profileVerification,
      ...(sharedWith?.length ? { sharedWith } : {}),
      ...(credit ? { credit } : {}),
      ...pin,
      ...(hold
        ? {
            autoNativeOnly:
              route === "vendor_native" && verifiedLogin(sources)
                ? ("verified" as const)
                : ("unknown" as const),
          }
        : {}),
      ...setupTokenAdmission(profile, route, sources),
      ...(recent ? { recentTimeout: true as const } : {}),
    },
    paidFallback: ctx.paidFallback,
    readAccountCredits: ctx.readAccountCredits,
    billingVerificationForProfile: (actual: CredentialProfile) =>
      recent
        ? Promise.resolve("not_run" as const)
        : ctx.credentials.selectedProfileBillingVerification(actual),
    assertCurrentAskReadiness:
      recent && profile
        ? async (spec: HarnessRunSpec) => {
            await ctx.credentials.assertRecentAskDispatch(ctx.input, profile, recent, spec);
            const migrationBlock = ctx.migrationGate?.(harnessId);
            if (migrationBlock)
              throw new AskReadinessRefusal(migrationBlock.reason, {
                nextActions: ["Check the accounts migration state before retrying."],
              });
            if (!ctx.probes.takeRecentHandoff())
              throw unknownAskReadiness(harnessId, "the dated Ask attempt was already used");
          }
        : undefined,
  };
}
