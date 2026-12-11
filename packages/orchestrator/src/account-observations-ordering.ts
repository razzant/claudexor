import type {
  ModelSubstitutionObservation,
  PreProgressRefusalObservation,
} from "@claudexor/schema";

export type SoftObservationKind = "refused" | "substituted" | "server";

/** Shared shape for all ordering-only account observations (refusals, substitutions, server failures). */
export interface SoftObservationRecord {
  kind: SoftObservationKind;
  harness_id: string;
  profile_id: string;
  requested_model: string | null;
  account_fingerprint?: string | null;
  observed_at: string;
  expires_at: string;
}

/** Kinds that make a bound preferred Auto account yield to clean siblings (INV-135). */
export const BOUND_YIELD_OBSERVATION_KINDS: ReadonlySet<SoftObservationKind> = new Set([
  "refused",
  "server",
]);

export interface SoftObservationMarks {
  readonly byProfile: ReadonlyMap<string, number>;
  readonly byFingerprint: ReadonlyMap<string, number>;
  markedAt(profileId: string, fingerprint?: string | null): number | undefined;
  isMarked(profileId: string, fingerprint?: string | null): boolean;
}

/**
 * Single ordering-evidence reader shared by pool ranking, preferred-account
 * admission and catalog selection. Resolves marks by profile id and by verified
 * full account fingerprint so duplicate profiles of one account share pressure.
 */
export function liveSoftObservationMarks(args: {
  observations?: readonly SoftObservationRecord[];
  refusals?: readonly PreProgressRefusalObservation[];
  substitutions?: readonly ModelSubstitutionObservation[];
  harnessId: string;
  model: string | null | undefined;
  now: number;
  fingerprints?: ReadonlyMap<string, string>;
  kinds?: ReadonlySet<SoftObservationKind>;
}): SoftObservationMarks {
  const byProfile = new Map<string, number>();
  const byFingerprint = new Map<string, number>();
  const targetModel = args.model ?? null;
  const note = (
    kind: SoftObservationKind,
    harnessId: string,
    profileId: string,
    requestedModel: string | null,
    observedAt: string,
    expiresAt: string,
    fingerprint?: string | null,
  ) => {
    if (args.kinds && !args.kinds.has(kind)) return;
    if (harnessId !== args.harnessId || requestedModel !== targetModel) return;
    const observed = Date.parse(observedAt);
    const expires = Date.parse(expiresAt);
    if (!Number.isFinite(observed) || !Number.isFinite(expires) || expires <= args.now) return;
    const currentProfileFp = args.fingerprints?.get(profileId) ?? null;
    const fp = fingerprint ?? currentProfileFp;
    if (fp) byFingerprint.set(fp, Math.max(observed, byFingerprint.get(fp) ?? observed));
    // Only bind by profile_id when the row carries no fingerprint or still matches the
    // profile's current verified fingerprint (prevents stale A/F rows matching re-logged A/G).
    if (!fingerprint || !currentProfileFp || currentProfileFp === fingerprint) {
      byProfile.set(profileId, Math.max(observed, byProfile.get(profileId) ?? observed));
    }
  };

  for (const obs of args.observations ?? []) {
    note(
      obs.kind,
      obs.harness_id,
      obs.profile_id,
      obs.requested_model,
      obs.observed_at,
      obs.expires_at,
      obs.account_fingerprint,
    );
  }
  for (const obs of args.refusals ?? []) {
    note(
      "refused",
      obs.harness_id,
      obs.profile_id,
      obs.requested_model,
      obs.observed_at,
      obs.expires_at,
    );
  }
  for (const obs of args.substitutions ?? []) {
    note(
      "substituted",
      obs.harness_id,
      obs.profile_id,
      obs.requested_model,
      obs.observed_at,
      obs.expires_at,
    );
  }

  const markedAt = (profileId: string, fingerprint?: string | null): number | undefined => {
    const fp = fingerprint ?? args.fingerprints?.get(profileId) ?? null;
    const p = byProfile.get(profileId);
    const f = fp ? byFingerprint.get(fp) : undefined;
    if (p === undefined) return f;
    if (f === undefined) return p;
    return Math.max(p, f);
  };

  return {
    byProfile,
    byFingerprint,
    markedAt,
    isMarked: (profileId, fingerprint) => markedAt(profileId, fingerprint) !== undefined,
  };
}
