import type { HarnessAdapter, RecentAskReadinessCheck } from "@claudexor/core";
import type { CredentialProfile, CredentialProfileStatus } from "@claudexor/schema";
import type { RunInput } from "./orchestrator.js";

export type ProfileProbe = NonNullable<HarnessAdapter["probeCredentialProfile"]>;
export type RecentAskSelection = {
  status: CredentialProfileStatus;
  stillCurrent: RecentAskReadinessCheck;
};

const keyOf = ({ harness_id, profile_id }: Pick<CredentialProfile, "harness_id" | "profile_id">) =>
  `${harness_id}\0${profile_id}`;

/** A fresh daemon Ask may retain its own work. Prior work or a belt child
 * cannot use this grace to open a new account session. */
export function isFreshAskInput(input: RunInput): boolean {
  const { from, adopt, planned } = input.continuation ?? {};
  return !(from || adopt || planned || input.planRef || input.retryOf || input.delegatedFromRunId);
}

/** Logins without a current answer, tried only when no proven one can serve. `recent`: an
 * ordinary Ask's login, confirmed before a local timeout. `silent`: a lane's own account, when
 * the check for a later launch gave no answer. That launch checks the login again. An answer,
 * or a refusal the engine already knows, leaves `observed` no silent row. */
export function unprovenLogins(
  observed: ReadonlyMap<string, CredentialProfileStatus>,
  { ready, laneProfileId }: { ready: Iterable<string>; laneProfileId?: string | null },
): { recent: Set<string>; silent: Set<string> } {
  const lane = laneProfileId ? observed.get(laneProfileId) : undefined;
  const silent = lane?.availability === "unknown" && lane.verification === "not_run";
  return {
    recent: new Set(
      [...ready].filter((id) => observed.get(id)?.stale_basis === "last_positive_after_timeout"),
    ),
    silent: new Set(silent ? [lane.profile_id] : []),
  };
}

/** One admission pass's probes. Normal billing reuses the selected raw status;
 * the dated Ask also binds the admission owner's local-only recheck. */
export class AdmissionProfileProbes {
  private readonly made = new Map<string, Promise<CredentialProfileStatus>>();
  private readonly checks = new Map<string, RecentAskReadinessCheck>();
  private readonly chosen = new Map<string, RecentAskSelection>();
  private recentSent = false;

  /** `laneProfileId`: the account its lane was admitted on, when a later launch chooses
   * again (`unprovenLogins`). */
  constructor(readonly laneProfileId: string | null = null) {}

  noteRecentSelection(status: CredentialProfileStatus): void {
    const key = keyOf(status);
    const stillCurrent = this.checks.get(key);
    if (stillCurrent) this.chosen.set(key, { status, stillCurrent });
  }

  recentSelection(profile: CredentialProfile | null): RecentAskSelection | undefined {
    return profile ? this.chosen.get(keyOf(profile)) : undefined;
  }

  record(
    probe: ProfileProbe | undefined,
    recentAsk = false,
    signal?: AbortSignal,
  ): ProfileProbe | undefined {
    return (
      probe &&
      ((profile, ...wait) => {
        const key = keyOf(profile);
        if (recentAsk) {
          const made = this.made.get(key);
          if (made) return made;
          const status = probe(profile, signal, {
            allowRecentAfterTimeout: true,
            onRecentAfterTimeout: (check) => this.checks.set(key, check),
          }).then((row) =>
            // A status field alone cannot stand in for a current, bound check.
            row.stale_basis === "last_positive_after_timeout" && !this.checks.has(key)
              ? {
                  ...row,
                  stale: undefined,
                  stale_basis: undefined,
                  stale_age_ms: undefined,
                  last_verified_at: null,
                }
              : row,
          );
          this.made.set(key, status);
          return status;
        }
        const status = probe(profile, ...wait);
        this.made.set(key, status);
        return status;
      })
    );
  }

  /** A run may dispatch on this dated basis once, even if future adapters
   * share the policy. A predispatch refusal has not consumed that attempt. */
  takeRecentHandoff(): boolean {
    if (this.recentSent) return false;
    this.recentSent = true;
    return true;
  }

  /** This exact row's recorded probe, else the adapter probe itself. */
  reuse(profile: CredentialProfile, probe: ProfileProbe | undefined): ProfileProbe | undefined {
    const made = this.made.get(keyOf(profile));
    return made ? () => made : probe;
  }
}
