import type {
  AuthVerification,
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  HarnessRunSpec,
} from "@claudexor/schema";
import { isDeepStrictEqual } from "node:util";
import {
  HarnessUnavailableError,
  abortSignalFromSpec,
  bindCredentialExecutionObserverFactory,
  credentialExecutionSubject,
  credentialProfilePolicyProblem,
  credentialProfilePolicyState,
  isOrdinaryAsk,
  stampCredentialProfileSelection,
  type DiagnosticGeneration,
} from "@claudexor/core";
import type { HarnessAdapter } from "@claudexor/core";
import type { EventLog } from "@claudexor/event-log";
import type { BudgetLedger } from "@claudexor/budget";
import { accountPoolRows } from "./account-pool.js";
import { AskReadinessRefusal, unknownAskReadiness } from "./account-admission-refusal.js";
import { profileQuotaBlock } from "./credential-cooldown.js";
import { limitSubjectRoute, profileHeadroomBreach } from "./credential-profile-rotation.js";
import { quotaRefusalBasis, quotaRefusalResetsAt } from "./quota-refusal-scope.js";
import {
  AdmissionProfileProbes,
  isFreshAskInput,
  type ProfileProbe,
  type RecentAskSelection,
} from "./account-admission-probes.js";
import { PoolRouteFlags, resolveAccountForRun } from "./account-resolution.js";
import type { AttemptOutputMarkers } from "./attemptOutputMarkers.js";
import { profileBillingVerification } from "./auth-route-classification.js";
import {
  currentSubjectProber,
  pollerCredentialRejections,
  readyProfilesForRotation,
} from "./credential-differential.js";
import {
  probeCredentialProfileStatus,
  profileStatusAdmits,
  resolveCredentialProfile,
  selectedProfileAvailability,
  type ProfilePolicy,
  type VendorQuotaObservations,
} from "./credential-profiles.js";
import { composeCredentialProfileEvidence } from "./account-evidence.js";
import {
  preProgressRefusalSubject,
  type PreProgressRefusalSubject,
  type ServiceProducer,
} from "./pre-progress-refusal.js";
import type { TransientFailureObservation } from "./transientClassify.js";
import type { RunInput } from "./orchestrator.js";
import type {
  CredentialResolutionHost,
  ReviewerProfileResolutionInput,
} from "./orchestrator-credentials.js";
export class OrchestratorCredentials {
  /** Q3=A explicit paid-route flags, keyed per run input (see PoolRouteFlags). */
  private readonly poolApiKeyRoutes = new PoolRouteFlags();

  constructor(private readonly host: CredentialResolutionHost) {}

  /** Run start reuses a dated positive login probe under the rule raw-model
   * selection uses (INV-135, owner decision 2026-11-18); a host without that owner
   * keeps the adapter's physical probe. Mid-run rotation keeps physical probes. */
  runStartProbe(adapter: HarnessAdapter | undefined): ProfileProbe | undefined {
    if (!adapter?.probeCredentialProfile) return undefined;
    return this.host.runStartProbe?.(adapter) ?? adapter.probeCredentialProfile.bind(adapter);
  }

  /** The EXPLICIT pin (INV-135): strict. Null = unpinned (preflightProfile). */
  effectiveProfileId(input: RunInput, _harnessId: string): string | null {
    return input.credentialProfileId ?? null;
  }

  /** #363: tell the adapter's spawn-time route check whether `spec`'s resolved
   * profile is this run's explicit pin; only an unpinned choice may start on a
   * row's bounded last positive status answer. */
  stampProfileSelection(spec: HarnessRunSpec, input: RunInput, harnessId: string): void {
    bindCredentialExecutionObserverFactory(spec, this.host.credentialObserverFactory?.());
    stampCredentialProfileSelection(spec, {
      pinned: this.effectiveProfileId(input, harnessId) !== null,
    });
  }

  poolApiKeyRoute(input: RunInput, harnessId: string): boolean {
    return this.poolApiKeyRoutes.has(input, harnessId);
  }

  /** Whether the native/CLI login is EXCLUDED from this harness's credential
   * ladder (INV-135). When excluded, a harness with no effective profile has
   * nothing routable and must refuse — never silently fall back into it. */
  nativeCredentialsDisabled(repoRoot: string, harnessId: string): boolean {
    return (
      this.host.config(repoRoot)?.global.harnesses?.[harnessId]?.native_credentials_enabled ===
      false
    );
  }

  resolveCredentialProfile(input: RunInput, harnessId: string): CredentialProfile | null {
    const explicit = input.credentialProfileId ?? null;
    const wanted = this.effectiveProfileId(input, harnessId);
    if (!wanted) return null;
    const registry = this.host.config(input.repoRoot)?.global.credential_profiles ?? [];
    try {
      return resolveCredentialProfile(registry, wanted, harnessId);
    } catch (err) {
      // With Active removed, `wanted` is always the explicit pin; keep the
      // fail-closed guard so any future non-pin source still refuses loudly.
      if (!explicit) {
        throw new Error(
          `harness "${harnessId}" credential profile "${wanted}" is unusable: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      throw err;
    }
  }

  /** Routing, billing, model facts and quota share the selected profile's credential_kind.
   * Never use default-route evidence; null means no selected or resolvable profile. */
  profileAuthRoute(input: RunInput, harnessId: string): "local_session" | "api_key" | null {
    try {
      const profile = this.resolveCredentialProfile(input, harnessId);
      if (!profile) return null;
      return profile.credential_kind === "api_key" ? "api_key" : "local_session";
    } catch {
      return null;
    }
  }

  profilePolicy(repoRoot: string, harnessId: string): ProfilePolicy {
    const policy = this.host.config(repoRoot)?.global.harnesses?.[harnessId]?.profile_policy;
    // A6: an ABSENT policy means `auto` (kind-aware: rotate for subscription
    // subjects, fail for metered) — resolved later by effectiveLimitAction.
    return policy ?? { limit_action: "auto", rotation_eligible: [], headroom_threshold: 1 };
  }

  /** The quota poller's authenticated vendor evidence for THIS decision epoch,
   * read once so every profile in the epoch is judged against one observation
   * set. This is what makes profile readiness at admission mean the same thing
   * it means on the Accounts card (INV-135 honesty). */
  vendorQuotaObservations(): VendorQuotaObservations {
    return {
      snapshots: this.host.quotaSnapshots(),
      absences: this.host.quotaAbsences(),
      honored: this.host.credentialEvidence?.()?.honored?.(),
    };
  }

  /** Fresh profile readiness for one rotation decision epoch (composition in
   * `readyProfilesForRotation`): probe wrapper + vendor overlay + admission
   * predicate + the A7 live-observation refusal. */
  async readyProfileIdsForRotation(
    input: RunInput,
    harnessId: string,
    current: Pick<CredentialProfile, "profile_id" | "credential_kind"> | null,
    excluded: ReadonlySet<string> = new Set(),
    model: string | null = null,
  ): Promise<ReadonlySet<string>> {
    const adapter = this.host.registry().get(harnessId);
    return readyProfilesForRotation({
      registry: this.host.config(input.repoRoot)?.global.credential_profiles ?? [],
      harnessId,
      policy: this.profilePolicy(input.repoRoot, harnessId),
      current,
      excluded,
      probe: adapter?.probeCredentialProfile?.bind(adapter),
      quota: this.vendorQuotaObservations(),
      unusable: this.host.credentialUnusable(),
      model,
    });
  }

  /** #363: bind one try's pre-progress refusal and last-served subject before
   * its session spawns, so its outcome never crosses a credential change made
   * mid-try. */
  bindPreProgressRefusal(harnessId: string, spec: HarnessRunSpec, producer: ServiceProducer) {
    return preProgressRefusalSubject(this.host.preProgressRefusals(), harnessId, spec, producer);
  }

  /** A7 wiring for one reactive rotation decision: the sibling differential
   * prober of the CURRENT subject plus this epoch's live observations, and the
   * #363 sink for a started session's pre-progress refusal. */
  rotationObservations(
    adapter: HarnessAdapter,
    spec: HarnessRunSpec,
    transients: readonly TransientFailureObservation[],
    refusal: PreProgressRefusalSubject | null,
  ) {
    const quota = this.vendorQuotaObservations();
    const authority = this.host.credentialEvidence?.();
    const binding = authority?.bind(credentialExecutionSubject(adapter.id, spec));
    return {
      probeCurrentSubject: currentSubjectProber({
        harnessId: adapter.id,
        profile: spec.credential_profile ?? null,
        model: spec.model_hint ?? null,
        route: credentialExecutionSubject(adapter.id, spec).route,
        quota,
        transients,
        probe: adapter.probeCredentialProfile?.bind(adapter),
        // #363: a verdict about a credential the try no longer holds — a
        // login or profile change landed since it spawned — is not recorded.
        record: (obs) => {
          // Keep the verdict/event, while its dispatch-bound observer owns storage.
          if (obs.source === "attempt_stream" && this.host.credentialObserverFactory?.()) return;
          if (authority && binding)
            authority.recordBound(binding, {
              ...obs,
              ...(binding.subject.route ? { credential_route: binding.subject.route } : {}),
            });
          else if (refusal?.current() ?? true) this.host.recordCredentialUnusable(obs);
        },
      }),
      liveUnusable: [...this.host.credentialUnusable(), ...pollerCredentialRejections(quota)],
      notePreProgressRefusal: () => refusal?.note(),
    };
  }

  /** #363 clearing: a try whose account made agent progress, or delivered
   * without an error, served its requested model — its refusal mark is stale. */
  noteTryServed(
    refusal: PreProgressRefusalSubject | null,
    markers: AttemptOutputMarkers,
    delivered: boolean,
  ): void {
    try {
      refusal?.noteServed(markers, delivered);
    } catch {
      /* ordering evidence must never fail the attempt */
    }
  }

  /**
   * Row admission for one harness lane (INV-135): an explicit pin is judged
   * alone (bounded stale LKG allowed, a last positive after a timeout not);
   * otherwise, when the default login is not ready, the bound row and then
   * every enabled pool row are judged on their OWN readiness until one admits
   * (only the bound row may consume stale LKG; any unpinned row may consume a
   * last positive after a timeout, #363). When unpinned rows exist and
   * none admits, `unreadyRows` names each row with what its probe observed —
   * the default login's doctor advice never speaks for registered rows (#363).
   * Every probe runs under the run's cancellation; the pin's probe also carries
   * the pin fact, so a slow native sign-in check is awaited, never guessed,
   * while unpinned rows keep the ordinary probe budget (#532).
   */
  async admitRouteRows(args: {
    input: RunInput;
    harnessId: string;
    defaultReady: boolean;
    model: string | null;
    quota: VendorQuotaObservations;
    unusable: readonly CredentialUnusableObservation[];
    probe: ProfileProbe | undefined;
  }): Promise<{ admitted: boolean; pinVerdict: string | null; unreadyRows: string | null }> {
    const { input, harnessId } = args;
    const registry = this.host.config(input.repoRoot)?.global.credential_profiles ?? [];
    const explicitPin = this.effectiveProfileId(input, harnessId);
    const bound = input.threadAccountBindings?.[harnessId] ?? null;
    const candidateIds: string[] = [];
    if (explicitPin) {
      candidateIds.push(explicitPin);
    } else if (!args.defaultReady) {
      const pool = accountPoolRows(registry, harnessId);
      candidateIds.push(
        ...(bound && pool.some((row) => row.profile_id === bound) ? [bound] : []),
        ...pool.map((row) => row.profile_id).filter((rowId) => rowId !== bound),
      );
    }
    const verdicts: string[] = [];
    let lastVerdict: string | null = null;
    const adapterProbe = args.probe;
    const pinned = explicitPin ? { pinned: true } : undefined;
    const probe =
      adapterProbe && ((profile: CredentialProfile) => adapterProbe(profile, input.signal, pinned));
    for (const candidateId of candidateIds) {
      const verdict = await selectedProfileAvailability({
        registry,
        profileId: candidateId,
        harnessId,
        probe,
        // `verification: passed` from the local store only means a login file
        // is present. The poller's authenticated vendor call is the only
        // liveness evidence; admission must act on it or dispatch may use a revoked token.
        quota: args.quota,
        unusable: args.unusable,
        model: args.model,
        // Only an explicit/bound route may consume bounded stale LKG evidence;
        // only an unpinned one may consume a last positive after a timeout.
        allowStale: explicitPin !== null || bound === candidateId,
        unpinned: explicitPin === null,
      });
      if (verdict === "available") return { admitted: true, pinVerdict: null, unreadyRows: null };
      lastVerdict = verdict;
      verdicts.push(`${candidateId}: ${verdict ?? "not ready"}`);
    }
    return {
      admitted: false,
      pinVerdict: explicitPin ? lastVerdict : null,
      unreadyRows:
        !explicitPin && verdicts.length > 0
          ? `${harnessId} has no ready account (${verdicts.join("; ")})`
          : null,
    };
  }

  /** Resolve one reviewer slot through the ordinary account-pool owner. */
  async preflightReviewerProfile(
    input: ReviewerProfileResolutionInput,
  ): Promise<CredentialProfile | null> {
    const adapter = this.host.registry().get(input.harnessId);
    const registry = this.host.config(input.repoRoot)?.global.credential_profiles ?? [];
    const profileCardinality = credentialProfilePolicyState({ adapter, registry });
    if (profileCardinality.ambiguous)
      throw credentialProfilePolicyProblem(profileCardinality, "credential_profile_ambiguous");
    let pinnedProfile: CredentialProfile | null = null;
    if (input.credentialProfileId) {
      try {
        pinnedProfile = resolveCredentialProfile(
          registry,
          input.credentialProfileId,
          input.harnessId,
        );
      } catch (error) {
        throw new HarnessUnavailableError(error instanceof Error ? error.message : String(error));
      }
    }
    if (input.credentialProfileId && !pinnedProfile) {
      throw new HarnessUnavailableError(
        `reviewer credential profile "${input.credentialProfileId}" is unknown, disabled, or belongs to another harness (${input.harnessId})`,
      );
    }
    const quota = this.vendorQuotaObservations();
    // The reviewer preflight must prove an explicit pin before any model
    // inventory call. The ordinary resolver intentionally keeps this probe
    // optional for legacy run admission; this caller opts into the stricter
    // reviewer contract without changing ordinary runs.
    if (pinnedProfile) {
      // The seat's pin waits for its sign-in check like a run's pin (#532).
      const adapterProbe = this.runStartProbe(adapter);
      const status = composeCredentialProfileEvidence(
        await probeCredentialProfileStatus(
          pinnedProfile,
          adapterProbe && ((profile) => adapterProbe(profile, input.signal, { pinned: true })),
        ),
        {
          quota,
          unusable: this.host.credentialUnusable(),
          model: input.model,
          route: pinnedProfile.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
        },
      );
      if (!profileStatusAdmits(pinnedProfile, status)) {
        throw new HarnessUnavailableError(
          `reviewer credential profile "${pinnedProfile.profile_id}" (${input.harnessId}) is not ready: ${status.detail ?? `${status.availability}/${status.verification}`}`,
        );
      }
    }
    const defaultRoute =
      input.authPreference === "api_key"
        ? "api_key"
        : input.authPreference === "subscription"
          ? "local_session"
          : null;
    return resolveAccountForRun({
      harnessId: input.harnessId,
      registry,
      policy: this.profilePolicy(input.repoRoot, input.harnessId),
      profileCardinality,
      snapshots: this.host.quotaSnapshots(),
      quota,
      unusable: this.host.credentialUnusable(),
      refusals: this.host.preProgressRefusals()?.live(),
      lastService: this.host.preProgressRefusals()?.services,
      probe: this.runStartProbe(adapter),
      pinnedProfile,
      excludedProfileIds: input.excludedProfileIds,
      boundProfileId: null,
      threadId: null,
      model: input.model,
      defaultRoute,
      nativeCredentialsDisabled: this.nativeCredentialsDisabled(input.repoRoot, input.harnessId),
      authPreference: input.authPreference,
      // Reviewer resolution has no ordinary RunInput identity to retain. The
      // selected profile is returned directly; explicit api_key remains in the
      // auth preference and therefore needs no pool flag.
      notePoolApiKeyRoute: () => {},
      emit: () => {},
    });
  }

  async preflightProfile(
    input: RunInput,
    harnessId: string,
    model: string | null,
    log: EventLog | undefined,
    defaultRoute: "local_session" | "api_key" | null,
    /** The probe mode its run's admission sampled once (readiness-probe.ts), also for a later
     * send's fresh choice: only a withheld $0 Ask's unbound pool choice reads it. */
    diagnosticGeneration?: DiagnosticGeneration,
    probes?: AdmissionProfileProbes,
    ledger?: BudgetLedger,
  ): Promise<CredentialProfile | null> {
    const adapter = this.host.registry().get(harnessId);
    const registry = this.host.config(input.repoRoot)?.global.credential_profiles ?? [];
    const profileCardinality = credentialProfilePolicyState({ adapter, registry });
    if (profileCardinality.ambiguous)
      throw credentialProfilePolicyProblem(profileCardinality, "credential_profile_ambiguous");
    const probe =
      probes && adapter ? this.admissionProbe(input, adapter, probes) : this.runStartProbe(adapter);
    const quota = this.vendorQuotaObservations();
    return resolveAccountForRun({
      harnessId,
      registry,
      policy: this.profilePolicy(input.repoRoot, harnessId),
      profileCardinality,
      snapshots: quota.snapshots,
      quota,
      unusable: this.host.credentialUnusable(),
      refusals: this.host.preProgressRefusals()?.live(),
      lastService: this.host.preProgressRefusals()?.services,
      probe,
      pinnedProfile: this.resolveCredentialProfile(input, harnessId),
      boundProfileId: input.threadAccountBindings?.[harnessId] ?? null,
      threadId: input.threadId ?? null,
      model,
      defaultRoute,
      nativeCredentialsDisabled: this.nativeCredentialsDisabled(input.repoRoot, harnessId),
      authPreference: this.host.authPreferenceForHarness(
        input.repoRoot,
        harnessId,
        input.authPreference,
      ),
      diagnosticGeneration,
      ...(probes && this.recentTimeoutEligible(input, harnessId)
        ? {
            noteRecentTimeoutSelection: (status: CredentialProfileStatus) =>
              probes.noteRecentSelection(status),
            readPoolEvidence: () => {
              const quota = this.vendorQuotaObservations();
              ledger?.replacePoolQuotaSnapshots(harnessId, "vendor_native", quota.snapshots);
              return { quota, unusable: this.host.credentialUnusable() };
            },
          }
        : {}),
      notePoolApiKeyRoute: () => this.poolApiKeyRoutes.note(input, harnessId),
      emit: (type, payload) => log?.emit(type, payload),
    });
  }

  recentTimeoutEligible(input: RunInput, harnessId: string): boolean {
    const adapter = this.host.registry().get(harnessId);
    return (
      adapter?.recentAskReadinessMaxAgeMs !== undefined &&
      adapter.credentialProfileIdentity !== undefined &&
      isOrdinaryAsk(input) &&
      !input.threadAccountBindings?.[harnessId] &&
      !input.resumeSessions?.[harnessId] &&
      isFreshAskInput(input) &&
      this.effectiveProfileId(input, harnessId) === null &&
      this.host.authPreferenceForHarness(input.repoRoot, harnessId, input.authPreference) === "auto"
    );
  }

  /** On this path the ordinary quota-aware pool pass owns the physical reads.
   * No serial lane-gate sweep first: its waiting time could expire the proof. */
  recentAskPool(input: RunInput, harnessId: string): boolean {
    return (
      this.recentTimeoutEligible(input, harnessId) &&
      accountPoolRows(this.host.config(input.repoRoot).global.credential_profiles ?? [], harnessId)
        .length > 0
    );
  }

  admissionProbe(
    input: RunInput,
    adapter: HarnessAdapter,
    probes: AdmissionProfileProbes,
  ): ProfileProbe | undefined {
    return probes.record(
      this.runStartProbe(adapter),
      this.recentTimeoutEligible(input, adapter.id),
      input.signal,
    );
  }

  /** Billing uses only the exact profile's probe (#260). */
  async selectedProfileBillingVerification(
    profile: CredentialProfile,
    probes?: AdmissionProfileProbes,
  ): Promise<AuthVerification> {
    const adapterProbe = this.runStartProbe(this.host.registry().get(profile.harness_id));
    const observed = await probeCredentialProfileStatus(
      profile,
      probes?.reuse(profile, adapterProbe) ?? adapterProbe,
    );
    const composed = composeCredentialProfileEvidence(observed, {
      quota: this.vendorQuotaObservations(),
      unusable: this.host.credentialUnusable(),
      route: profile.credential_kind === "api_key" ? "managed_api_key" : "vendor_native",
    });
    return profileBillingVerification(composed);
  }

  /** One local recheck at handoff, after preparation and its awaited disclosures.
   * A dated choice authorizes neither a new login probe nor a different row. */
  async assertRecentAskDispatch(
    input: RunInput,
    selectedProfile: CredentialProfile,
    selection: RecentAskSelection,
    spec: HarnessRunSpec,
  ): Promise<void> {
    const harness = selectedProfile.harness_id;
    if (
      !isDeepStrictEqual(spec.credential_profile, selectedProfile) ||
      spec.resume_session_id ||
      spec.auth_preference !== "auto"
    )
      throw unknownAskReadiness(harness);
    const signal = abortSignalFromSpec(spec);
    const stillCurrent = await selection.stillCurrent(signal).catch(() => false);
    signal?.throwIfAborted();
    const config = this.host.config(input.repoRoot).global;
    const registry = config.credential_profiles ?? [];
    const policy = this.profilePolicy(input.repoRoot, harness);
    const adapter = this.host.registry().get(harness);
    const cardinality = credentialProfilePolicyState({ adapter, registry });
    const eligible =
      this.recentTimeoutEligible(input, harness) &&
      config.harnesses?.[harness]?.enabled !== false &&
      !cardinality.ambiguous &&
      accountPoolRows(registry, harness).some((row) => isDeepStrictEqual(row, selectedProfile)) &&
      (policy.rotation_eligible.length === 0 ||
        policy.rotation_eligible.includes(selectedProfile.profile_id));
    if (!eligible) throw unknownAskReadiness(harness);
    if (typeof stillCurrent === "object")
      throw new AskReadinessRefusal(
        `${harness} account "${selectedProfile.profile_id}" requires sign-in: ${stillCurrent.signedOut}. No Ask was sent.`,
        { nextActions: ["Sign in to the named account in Accounts, then retry."] },
      );

    const quota = this.vendorQuotaObservations();
    const unusable = this.host.credentialUnusable();
    const profileId = selectedProfile.profile_id;
    // Some adapters encode effort in the submitted model id. Neither model
    // spelling exempts this send from its applicable observed restrictions.
    const models = new Set([spec.model_hint ?? null]);
    if (spec.processing?.submittedNative) models.add(spec.processing.submittedNative);
    for (const model of models) {
      const composed = composeCredentialProfileEvidence(selection.status, {
        quota,
        unusable,
        model,
        route: "vendor_native",
      });
      if (composed.availability === "unavailable" || composed.verification === "failed")
        throw new AskReadinessRefusal(
          `${harness} account "${profileId}" is no longer ready: ${composed.detail ?? "the credential was refused"}. No Ask was sent.`,
          { nextActions: ["Check the account's reported refusal in Accounts before retrying."] },
        );
      const breach = profileHeadroomBreach(
        quota.snapshots,
        harness,
        profileId,
        policy.headroom_threshold,
        model,
      );
      const block = profileQuotaBlock(
        quota.snapshots,
        harness,
        profileId,
        limitSubjectRoute(selectedProfile),
        model,
      );
      const basis = quotaRefusalBasis(breach, block);
      if (basis) {
        const unknown = block?.reopening === "unknown";
        throw new AskReadinessRefusal(
          `${harness} account "${profileId}" became unavailable before dispatch (${basis.basis}). No Ask was sent.`,
          {
            ...(unknown ? {} : { code: "subscription_window_exhausted" as const }),
            resetsAt: unknown ? null : quotaRefusalResetsAt(breach, block),
            quotaRefusal: basis,
            nextActions: ["Check the named account's quota or vendor refusal before retrying."],
          },
        );
      }
    }
    if (stillCurrent !== true)
      throw unknownAskReadiness(harness, `${profileId}: prior sign-in proof changed or expired`);
  }
}
