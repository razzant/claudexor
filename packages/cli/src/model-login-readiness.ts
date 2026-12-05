import {
  DatedPositives,
  ReadInvalidated,
  SharedRead,
  observeHarnessProgram,
  onProgramObservationChange,
  waitForRead,
  type CredentialProfileProbeOptions,
  type HarnessAdapter,
  type ProgramObservation,
  type RecentAskReadinessCheck,
} from "@claudexor/core";
import type { CredentialGeneration } from "@claudexor/daemon";
import { CredentialProfileStatus, type CredentialProfile } from "@claudexor/schema";
import { startModelPreparation } from "@claudexor/util";

const scopeOf = (harnessId: string, profileId: string) => `${harnessId}\0${profileId}`;
type SignOut = { profile: string; status: CredentialProfileStatus };
function confirmedSignOut(
  profile: CredentialProfile,
  status: CredentialProfileStatus,
): SignOut | undefined {
  return status.harness_id === profile.harness_id &&
    status.profile_id === profile.profile_id &&
    !status.stale &&
    status.verification_source === "vendor" &&
    status.availability === "unavailable" &&
    status.verification === "failed"
    ? { profile: JSON.stringify(profile), status }
    : undefined;
}

type LoginRead = {
  status: CredentialProfileStatus;
  stillCurrent?: RecentAskReadinessCheck;
};

function positiveLoginTime(status: CredentialProfileStatus): number | undefined {
  const at = Date.parse(status.last_verified_at ?? "");
  return status.availability === "available" &&
    status.verification === "passed" &&
    !status.stale &&
    at <= Date.now()
    ? at
    : undefined;
}

function isQuietTimeout(status: CredentialProfileStatus, timedOut: boolean): boolean {
  return timedOut && status.availability === "unknown" && status.verification === "not_run";
}

/** Admission-grade raw observations, separate from accountObservations display
 * projections, shared by raw-model selection and run start. Quota, revocation,
 * policy and selection never enter this owner. */
export class ModelLoginReadiness {
  private readonly reads = new SharedRead<LoginRead>();
  private readonly positives = new DatedPositives<CredentialProfileStatus, SignOut>();
  private readonly unsubscribe: () => void;
  private readonly programUnsubscribe: () => void;
  private closed = false;

  constructor(private readonly credentials: CredentialGeneration) {
    // A program change ends only that harness's probes and positives.
    this.programUnsubscribe = onProgramObservationChange((harness) =>
      this.invalidate((scope) => !harness || scope.startsWith(`${harness}\0`)),
    );
    this.unsubscribe = credentials.onChange((subject) =>
      this.invalidate(
        (scope) => !subject || scope === scopeOf(subject.harnessId, subject.profileId),
      ),
    );
  }

  prune(profiles: readonly CredentialProfile[]): void {
    const live = new Set(profiles.map((row) => scopeOf(row.harness_id, row.profile_id)));
    this.positives.drop((scope) => !live.has(scope));
  }

  private invalidate(matches: (scope: string) => boolean = () => true): void {
    this.reads.invalidate(matches);
    this.positives.drop(matches);
  }

  /** Run start's login probe for one adapter, under the rule raw-model selection
   * uses (INV-135, owner decision 2026-11-18): the same owner, key and positives.
   * An adapter that versions no login files can never reuse one: it keeps its own
   * probe, without this owner's program observation. */
  runStartProbe(adapter: HarnessAdapter): NonNullable<HarnessAdapter["probeCredentialProfile"]> {
    if (!adapter.credentialProfileIdentity) return adapter.probeCredentialProfile!.bind(adapter);
    const unbounded = new AbortController().signal;
    return (profile, signal = unbounded, options) =>
      this.probe(profile, adapter, signal, {
        options,
        // A change during this Ask's physical check ends that observation. Do
        // not start another one on the newly changed identity for this decision.
        retry: !options?.allowRecentAfterTimeout,
      });
  }

  /** Order a physical Accounts probe with admission probes. Its refusal can retire a login. */
  observeDisplayProbe(profile: CredentialProfile, recentAsk = false) {
    const publish = this.positives.observe(scopeOf(profile.harness_id, profile.profile_id));
    return (status: CredentialProfileStatus, localTimeout = false) => {
      // Refresh itself still shows unknown on timeout. An inconclusive local
      // timeout neither renews a dated fact nor erases it like a refusal would.
      if (!isQuietTimeout(status, localTimeout)) {
        if (positiveLoginTime(status) === undefined)
          publish(undefined, recentAsk ? confirmedSignOut(profile, status) : undefined);
        else if (recentAsk) publish("preserve");
      }
    };
  }

  close(): void {
    this.closed = true;
    this.programUnsubscribe();
    this.unsubscribe();
    this.invalidate();
  }

  /** `observed` may be one program observation shared by a selection's profiles;
   * the check after a physical probe and a retry always observe again. A pin's
   * physical probe keeps its own wait and never joins an ordinary one. */
  async probe(
    profile: CredentialProfile,
    adapter: HarnessAdapter,
    signal: AbortSignal,
    {
      observed,
      options,
      reuse = true,
      retry = true,
    }: {
      observed?: Promise<ProgramObservation>;
      options?: CredentialProfileProbeOptions;
      reuse?: boolean;
      retry?: boolean;
    } = {},
  ): Promise<CredentialProfileStatus> {
    signal.throwIfAborted();
    const finish = startModelPreparation();
    const scope = scopeOf(profile.harness_id, profile.profile_id);
    const identity = async (current = observeHarnessProgram(adapter.program)) => {
      const generation = this.credentials.generation(profile.harness_id, profile.profile_id);
      const [files, program] = await Promise.all([
        adapter.credentialProfileIdentity?.(profile) ?? null,
        current,
      ]);
      return Number.isFinite(generation) &&
        generation === this.credentials.generation(profile.harness_id, profile.profile_id) &&
        files !== null &&
        program.program?.path &&
        program.program.version
        ? JSON.stringify([profile, generation, files, program.key])
        : null;
    };
    const key = await waitForRead(identity(observed), signal);
    const maxAge = adapter.recentAskReadinessMaxAgeMs;
    // A timed-probe adapter always checks live; its dated fact is never a hit.
    const hit = maxAge === undefined ? this.positives.get(scope, key, reuse) : undefined;
    if (hit) {
      finish("loginReady");
      return hit;
    }
    const recentAsk =
      maxAge !== undefined && options?.allowRecentAfterTimeout === true && !options.pinned;
    const joinKey =
      key === null ? null : options?.pinned ? `${key}\0pinned` : recentAsk ? `${key}\0recent` : key;
    const result = await this.reads
      .read(scope, joinKey, signal, async (physicalSignal) => {
        const publish = this.positives.observe(scope);
        const startedAt = Date.now();
        const prior = recentAsk ? this.positives.witness(scope, key, maxAge!) : undefined;
        try {
          let timedOut = false;
          const status = CredentialProfileStatus.parse(
            await adapter.probeCredentialProfile!(
              profile,
              physicalSignal,
              maxAge !== undefined
                ? {
                    pinned: options?.pinned,
                    onLocalTimeout: () => {
                      timedOut = true;
                    },
                  }
                : options,
            ),
          );
          physicalSignal.throwIfAborted();
          if (status.profile_id !== profile.profile_id || status.harness_id !== profile.harness_id)
            throw new Error("Login probe returned another profile");
          const completedAt = Date.now();
          // A login or program change during the probe still answers this probe;
          // only an answer under one unchanged identity is retained for reuse.
          const unchanged = key !== null && (await identity()) === key;
          physicalSignal.throwIfAborted();
          const observedAt = positiveLoginTime(status);
          if (unchanged && isQuietTimeout(status, timedOut)) {
            const signOut = () => {
              const newer = prior?.retirementReason();
              return newer?.profile === JSON.stringify(profile) ? newer.status : undefined;
            };
            if (!prior?.isCurrent()) return { status: signOut() ?? status };
            const verifiedAt = prior.value.last_verified_at;
            return {
              status: {
                ...status,
                stale: true,
                stale_age_ms: Date.now() - Date.parse(verifiedAt ?? ""),
                stale_basis: "last_positive_after_timeout" as const,
                last_verified_at: verifiedAt,
              },
              stillCurrent: async (dispatchSignal) => {
                // Bind only the previous fact. Dispatch supplies its own
                // signal, never the signal of a waiter that joined the probe.
                if (this.closed) return false;
                dispatchSignal?.throwIfAborted();
                const read = identity();
                if ((await (dispatchSignal ? waitForRead(read, dispatchSignal) : read)) !== key)
                  return false;
                if (prior.isCurrent()) return true;
                const refusal = signOut();
                return refusal ? { signedOut: refusal.detail ?? "vendor rejected sign-in" } : false;
              },
            } satisfies LoginRead;
          }
          // A refusal (or a non-timeout unknown) retires the old fact. A
          // success under a different epoch never restores it.
          if (observedAt === undefined)
            publish(
              undefined,
              unchanged && maxAge !== undefined ? confirmedSignOut(profile, status) : undefined,
              completedAt,
            );
          else if (unchanged && (maxAge === undefined || status.verification_source === "vendor"))
            publish({ key, at: Math.min(startedAt, observedAt), value: status });
          return { status };
        } catch (error) {
          // A probe that failed, not one its waiters left or a change ended, is too.
          if (!physicalSignal.aborted) publish();
          throw error;
        }
      })
      .finally(() => finish("loginProbe"))
      .catch(async (error: unknown) => {
        // A credential or program change, not this caller leaving, ended the
        // probe: ask once more under the new identity. Nothing aborted is kept.
        if (!retry || signal.aborted || this.closed || !(error instanceof ReadInvalidated))
          throw error;
        return {
          status: await this.probe(profile, adapter, signal, { options, reuse, retry: false }),
        };
      });
    signal.throwIfAborted();
    if ("stillCurrent" in result && result.stillCurrent)
      options?.onRecentAfterTimeout?.(result.stillCurrent);
    return structuredClone(result.status);
  }
}
