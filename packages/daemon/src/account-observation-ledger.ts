import { credentialMutationWindowOpen } from "@claudexor/core";
import {
  AccountOverloadObservation as AccountOverloadObservationSchema,
  ModelSubstitutionObservation as ModelSubstitutionObservationSchema,
  PreProgressRefusalObservation as PreProgressRefusalObservationSchema,
  type AccountOverloadObservation,
  type CredentialProfile,
  type DuplicateAccountIdentity,
  type ModelSubstitutionObservation,
  type PreProgressRefusalObservation,
} from "@claudexor/schema";
import { CredentialGeneration, type CredentialBindingScope } from "./credential-generation.js";

/** Retention for pre-progress refusal marks (ordering only, never a vendor reset). */
export const REFUSAL_OBSERVATION_TTL_MS = 60 * 60_000;
/** Retention for served-model substitution marks (ordering only, never cleared on success). */
export const SUBSTITUTION_OBSERVATION_TTL_MS = 30 * 60_000;
/** Upper bound for vendor retry-after and default retention for undated server failures. */
export const SERVER_OBSERVATION_TTL_MS = 15 * 60_000;
/** Bounded memory per observation kind so overload waves never evict refusals or substitutions. */
export const MAX_OBSERVATIONS_PER_KIND = 64;
const MAX_INDEX_ENTRIES = 512;

export type AccountObservationKind = "refused" | "substituted" | "server";

export interface AccountObservationBinding {
  harnessId: string;
  profileId: string;
  generation: number;
  order: number;
}

export interface AccountSoftObservation {
  kind: AccountObservationKind;
  harness_id: string;
  profile_id: string;
  requested_model: string | null;
  account_fingerprint: string | null;
  cause?: "overload" | "server_error";
  observed_at: string;
  expires_at: string;
}

interface StoredObservation {
  obs: AccountSoftObservation;
  order: number;
  /** Registered profiles that independently contributed to this identity row. */
  contributors: Set<string>;
}

/**
 * The daemon's single bounded, self-expiring, generation-bound ordering memory
 * for subscription accounts (INV-135):
 *   - `refused`: started session or definite HTTP 4xx refused before progress (1h, clears on service)
 *   - `substituted`: raw-model operation served a different model (30m, kept across single success)
 *   - `server`: raw-model Auto operation settled in overload or server_error (clamped retry-after
 *     up to 15m, or 15m when undated; clears immediately on matching service)
 *
 * All three kinds are ORDERING-ONLY: they never exclude the last eligible account,
 * never exhaust a pool, never touch a strict pin, and never write quota. When
 * profiles share a verified full `accountFingerprint`, they share soft marks and
 * are disclosed as duplicate identities without auto-disabling.
 */
export class AccountObservationLedger {
  private readonly refused = new Map<string, StoredObservation>();
  private readonly substituted = new Map<string, StoredObservation>();
  private readonly server = new Map<string, StoredObservation>();
  private readonly servedOrders = new Map<string, number>();
  private readonly fingerprints = new Map<string, string>();
  private sequence = 0;

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly mutating: (harnessId: string) => boolean = credentialMutationWindowOpen,
    readonly credentials: CredentialGeneration = new CredentialGeneration(mutating),
  ) {}

  /** Bind one attempt before dispatch so late outcomes respect credential generation and order. */
  bind(harnessId: string, profileId: string): AccountObservationBinding {
    return {
      harnessId,
      profileId,
      generation: this.generation(harnessId, profileId),
      order: ++this.sequence,
    };
  }

  /** Whether a bound attempt still belongs to the account's live credential generation. */
  current(binding: AccountObservationBinding): boolean {
    return this.generation(binding.harnessId, binding.profileId) === binding.generation;
  }

  /** Remember (or clear, when an accepted fresh catalog reports null) a verified full provider
   * account fingerprint for zero-I/O alias sharing. When a generation is supplied, stale reads
   * after a credential mutation are ignored. */
  noteFingerprint(
    harnessId: string,
    profileId: string,
    fingerprint: string | null | undefined,
    binding?: AccountObservationBinding | number,
  ): void {
    if (this.mutating(harnessId)) return;
    if (typeof binding === "number") {
      if (this.generation(harnessId, profileId) !== binding) return;
    } else if (binding && !this.current(binding)) {
      return;
    }
    const id = subjectKey(harnessId, profileId);
    if (fingerprint === null) {
      this.fingerprints.delete(id);
      return;
    }
    if (!fingerprint) return;
    const prev = this.fingerprints.get(id);
    this.fingerprints.delete(id);
    this.fingerprints.set(id, fingerprint);
    boundMap(this.fingerprints, MAX_INDEX_ENTRIES);
    if (prev !== fingerprint) this.promoteProfileRows(harnessId, profileId, fingerprint);
  }

  fingerprintOf(harnessId: string, profileId: string): string | null {
    return this.fingerprints.get(subjectKey(harnessId, profileId)) ?? null;
  }

  /** Known `profile_id -> account_fingerprint` map for one harness (zero I/O). */
  fingerprintsFor(harnessId: string): ReadonlyMap<string, string> {
    const prefix = `${harnessId}\0`;
    const out = new Map<string, string>();
    for (const [k, fp] of this.fingerprints) {
      if (k.startsWith(prefix)) out.set(k.slice(prefix.length), fp);
    }
    return out;
  }

  /** Disclose enabled registered rows sharing a verified provider account identity. */
  duplicateIdentities(
    profiles: readonly CredentialProfile[],
    fallbackFingerprint?: (profile: CredentialProfile) => string | null,
  ): DuplicateAccountIdentity[] {
    const groups = new Map<
      string,
      { harness_id: string; account_fingerprint: string; ids: Set<string> }
    >();
    for (const profile of profiles) {
      if (!profile.enabled || profile.credential_kind === "api_key") continue;
      const fp =
        this.fingerprintOf(profile.harness_id, profile.profile_id) ??
        fallbackFingerprint?.(profile) ??
        null;
      if (!fp) continue;
      const gk = `${profile.harness_id}\0${fp}`;
      const group = groups.get(gk) ?? {
        harness_id: profile.harness_id,
        account_fingerprint: fp,
        ids: new Set<string>(),
      };
      group.ids.add(profile.profile_id);
      groups.set(gk, group);
    }
    return [...groups.values()]
      .filter((group) => group.ids.size >= 2)
      .map((group) => ({
        harness_id: group.harness_id,
        account_fingerprint: group.account_fingerprint,
        profile_ids: [...group.ids].sort(),
      }))
      .sort(
        (a, b) =>
          a.harness_id.localeCompare(b.harness_id) ||
          a.account_fingerprint.localeCompare(b.account_fingerprint),
      );
  }

  /** Record a pre-progress refusal observation (1h retention, clears on matching service). */
  recordRefusal(
    value: Omit<PreProgressRefusalObservation, "observed_at" | "expires_at"> & {
      account_fingerprint?: string | null;
    },
    binding?: AccountObservationBinding,
  ): void {
    if (!this.canWrite(value.harness_id, binding)) return;
    const { account_fingerprint, ...raw } = value;
    const fp = this.resolveFingerprint(
      value.harness_id,
      value.profile_id,
      account_fingerprint,
      binding,
    );
    const order = binding ? binding.order : ++this.sequence;
    if (
      binding &&
      this.servedAfter(value.harness_id, value.profile_id, value.requested_model, fp, order)
    )
      return;
    const at = this.now().getTime();
    const obs = PreProgressRefusalObservationSchema.parse({
      ...raw,
      observed_at: new Date(at).toISOString(),
      expires_at: new Date(at + REFUSAL_OBSERVATION_TTL_MS).toISOString(),
    });
    this.upsert(this.refused, { kind: "refused", ...obs, account_fingerprint: fp }, order);
  }

  /** Record a served-model substitution observation (30m retention, never cleared by single success). */
  recordSubstitution(
    value: Omit<ModelSubstitutionObservation, "observed_at" | "expires_at"> & {
      account_fingerprint?: string | null;
    },
    binding?: AccountObservationBinding,
  ): void {
    if (!this.canWrite(value.harness_id, binding)) return;
    const { account_fingerprint, ...raw } = value;
    const fp = this.resolveFingerprint(
      value.harness_id,
      value.profile_id,
      account_fingerprint,
      binding,
    );
    const order = binding ? binding.order : ++this.sequence;
    const at = this.now().getTime();
    const obs = ModelSubstitutionObservationSchema.parse({
      ...raw,
      observed_at: new Date(at).toISOString(),
      expires_at: new Date(at + SUBSTITUTION_OBSERVATION_TTL_MS).toISOString(),
    });
    this.upsert(this.substituted, { kind: "substituted", ...obs, account_fingerprint: fp }, order);
  }

  /** Record an Auto raw-model overload or server_error observation (ordering only, clears on service). */
  recordServerFailure(
    value: {
      harness_id: string;
      profile_id: string;
      requested_model: string;
      account_fingerprint?: string | null;
      cause: "overload" | "server_error";
      retry_after_ms?: number;
    },
    binding?: AccountObservationBinding,
  ): void {
    if (!this.canWrite(value.harness_id, binding)) return;
    const { retry_after_ms, account_fingerprint, ...raw } = value;
    const fp = this.resolveFingerprint(
      value.harness_id,
      value.profile_id,
      account_fingerprint,
      binding,
    );
    const order = binding ? binding.order : ++this.sequence;
    if (
      binding &&
      this.servedAfter(value.harness_id, value.profile_id, value.requested_model, fp, order)
    )
      return;
    const nowMs = this.now().getTime();
    let ttlMs = SERVER_OBSERVATION_TTL_MS;
    if (retry_after_ms !== undefined && Number.isFinite(retry_after_ms)) {
      if (retry_after_ms === 0) {
        // Newer zero-delay hint clears older server marks and fences older in-flight failures.
        this.recordOrderFloor(value.harness_id, value.profile_id, value.requested_model, fp, order);
        this.deleteMatchingOlder(
          this.server,
          value.harness_id,
          value.profile_id,
          value.requested_model,
          fp,
          order,
        );
        return;
      }
      if (retry_after_ms > 0) {
        ttlMs = Math.min(Math.round(retry_after_ms), SERVER_OBSERVATION_TTL_MS);
      }
    }
    const obs = AccountOverloadObservationSchema.parse({
      ...raw,
      account_fingerprint: fp,
      observed_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + ttlMs).toISOString(),
    });
    this.upsert(this.server, { kind: "server", ...obs }, order);
  }

  /** Matching service clears refusal and server-failure marks no newer than this attempt
   * for this profile and its verified fingerprint aliases; substitution marks stay until expiry. */
  clearServed(
    harnessId: string,
    profileId: string,
    requestedModel: string | null,
    accountFingerprint?: string | null,
    binding?: AccountObservationBinding,
  ): void {
    if (this.mutating(harnessId)) return;
    if (binding && !this.current(binding)) return;
    const fp = this.resolveFingerprint(harnessId, profileId, accountFingerprint, binding);
    const order = binding ? binding.order : ++this.sequence;
    const keys = [identityKey(harnessId, "p", profileId, requestedModel)];
    if (fp) keys.push(identityKey(harnessId, "fp", fp, requestedModel));
    for (const sk of keys) {
      this.servedOrders.set(sk, Math.max(this.servedOrders.get(sk) ?? -1, order));
    }
    boundMap(this.servedOrders, MAX_INDEX_ENTRIES);
    for (const map of [this.refused, this.server]) {
      this.deleteMatchingOlder(map, harnessId, profileId, requestedModel, fp, order);
    }
  }

  /** All live soft observations across every kind (the single read path for routing). */
  live(): readonly AccountSoftObservation[] {
    this.pruneAll();
    return [
      ...[...this.refused.values()].map((r) => r.obs),
      ...[...this.substituted.values()].map((r) => r.obs),
      ...[...this.server.values()].map((r) => r.obs),
    ];
  }

  liveRefusals(): readonly PreProgressRefusalObservation[] {
    this.prune(this.refused);
    return [...this.refused.values()].map(({ obs }) => ({
      harness_id: obs.harness_id,
      profile_id: obs.profile_id,
      requested_model: obs.requested_model,
      observed_at: obs.observed_at,
      expires_at: obs.expires_at,
    }));
  }

  liveSubstitutions(): readonly ModelSubstitutionObservation[] {
    this.prune(this.substituted);
    return [...this.substituted.values()]
      .filter(({ obs }) => obs.requested_model !== null)
      .map(({ obs }) => ({
        harness_id: obs.harness_id,
        profile_id: obs.profile_id,
        requested_model: obs.requested_model!,
        observed_at: obs.observed_at,
        expires_at: obs.expires_at,
      }));
  }

  liveOverloads(): readonly AccountOverloadObservation[] {
    this.prune(this.server);
    return [...this.server.values()]
      .filter(({ obs }) => obs.requested_model !== null && obs.cause !== undefined)
      .map(({ obs }) => ({
        harness_id: obs.harness_id,
        profile_id: obs.profile_id,
        requested_model: obs.requested_model!,
        account_fingerprint: obs.account_fingerprint,
        cause: obs.cause!,
        observed_at: obs.observed_at,
        expires_at: obs.expires_at,
      }));
  }

  generation(harnessId: string, profileId: string): number {
    return this.credentials.generation(harnessId, profileId);
  }

  /** Wholesale credential change (login/logout): every soft observation is void. */
  noteCredentialChange(bindingScope: CredentialBindingScope = null): void {
    this.refused.clear();
    this.substituted.clear();
    this.server.clear();
    this.servedOrders.clear();
    this.fingerprints.clear();
    this.credentials.noteCredentialChange(bindingScope);
  }

  /** One account's credential changed: void its own contributions across every kind and model,
   * preserving shared fingerprint evidence that another live alias independently contributed. */
  clearSubject(harnessId: string, profileId: string, keepsBinding = false): void {
    for (const map of [this.refused, this.substituted, this.server]) {
      for (const [k, row] of map) {
        if (row.obs.harness_id !== harnessId) continue;
        if (!row.contributors.has(profileId) && row.obs.profile_id !== profileId) continue;
        row.contributors.delete(profileId);
        if (row.contributors.size === 0) {
          map.delete(k);
        } else if (row.obs.profile_id === profileId) {
          const replacement = [...row.contributors][0]!;
          row.obs = { ...row.obs, profile_id: replacement };
        }
      }
    }
    if (!keepsBinding) {
      this.fingerprints.delete(subjectKey(harnessId, profileId));
      const prefix = `${harnessId}\0p:${profileId}\0`;
      for (const k of this.servedOrders.keys()) {
        if (k.startsWith(prefix)) this.servedOrders.delete(k);
      }
    }
    this.credentials.clearSubject(harnessId, profileId, keepsBinding);
  }

  private canWrite(harnessId: string, binding?: AccountObservationBinding): boolean {
    if (this.mutating(harnessId)) return false;
    return binding ? this.current(binding) : true;
  }

  private resolveFingerprint(
    harnessId: string,
    profileId: string,
    provided: string | null | undefined,
    binding?: AccountObservationBinding,
  ): string | null {
    if (provided) {
      // Only seed an unknown slot here; catalog observation owns authoritative identity switches.
      if (this.fingerprintOf(harnessId, profileId) === null) {
        this.noteFingerprint(harnessId, profileId, provided, binding);
      }
      return provided;
    }
    return this.fingerprintOf(harnessId, profileId);
  }

  private recordOrderFloor(
    harnessId: string,
    profileId: string,
    requestedModel: string | null,
    fingerprint: string | null,
    order: number,
  ): void {
    const keys = [identityKey(harnessId, "p", profileId, requestedModel)];
    if (fingerprint) keys.push(identityKey(harnessId, "fp", fingerprint, requestedModel));
    for (const sk of keys) {
      this.servedOrders.set(sk, Math.max(this.servedOrders.get(sk) ?? -1, order));
    }
    boundMap(this.servedOrders, MAX_INDEX_ENTRIES);
  }

  private servedAfter(
    harnessId: string,
    profileId: string,
    requestedModel: string | null,
    fingerprint: string | null,
    order: number,
  ): boolean {
    if (
      (this.servedOrders.get(identityKey(harnessId, "p", profileId, requestedModel)) ?? -1) > order
    )
      return true;
    return (
      fingerprint !== null &&
      (this.servedOrders.get(identityKey(harnessId, "fp", fingerprint, requestedModel)) ?? -1) >
        order
    );
  }

  private promoteProfileRows(harnessId: string, profileId: string, fingerprint: string): void {
    for (const map of [this.refused, this.substituted, this.server]) {
      for (const [k, row] of [...map.entries()]) {
        if (
          row.obs.harness_id !== harnessId ||
          row.obs.profile_id !== profileId ||
          row.obs.account_fingerprint !== null
        )
          continue;
        map.delete(k);
        if (
          map !== this.substituted &&
          this.servedAfter(harnessId, profileId, row.obs.requested_model, fingerprint, row.order)
        )
          continue;
        const targetKey = identityKey(harnessId, "fp", fingerprint, row.obs.requested_model);
        const existing = map.get(targetKey);
        const promoted: AccountSoftObservation = { ...row.obs, account_fingerprint: fingerprint };
        if (existing && existing.order > row.order) {
          for (const id of row.contributors) existing.contributors.add(id);
          continue;
        }
        const contributors = new Set([...(existing?.contributors ?? []), ...row.contributors]);
        map.set(targetKey, { obs: promoted, order: row.order, contributors });
      }
    }
  }

  private deleteMatchingOlder(
    map: Map<string, StoredObservation>,
    harnessId: string,
    profileId: string,
    requestedModel: string | null,
    fp: string | null,
    order: number,
  ): void {
    for (const [k, row] of map) {
      if (row.obs.harness_id !== harnessId || row.obs.requested_model !== requestedModel) continue;
      if (row.order > order) continue;
      const obsFp =
        row.obs.account_fingerprint ?? this.fingerprintOf(row.obs.harness_id, row.obs.profile_id);
      const sameIdentity =
        fp !== null && obsFp !== null
          ? obsFp === fp
          : row.obs.profile_id === profileId || row.contributors.has(profileId);
      if (sameIdentity) map.delete(k);
    }
  }

  private upsert(
    map: Map<string, StoredObservation>,
    obs: AccountSoftObservation,
    order: number,
  ): void {
    this.prune(map);
    const idKey = obs.account_fingerprint
      ? identityKey(obs.harness_id, "fp", obs.account_fingerprint, obs.requested_model)
      : identityKey(obs.harness_id, "p", obs.profile_id, obs.requested_model);
    if (obs.account_fingerprint) {
      const legacyKey = identityKey(obs.harness_id, "p", obs.profile_id, obs.requested_model);
      const legacy = map.get(legacyKey);
      if (legacy && legacy.order <= order) map.delete(legacyKey);
    }
    const existing = map.get(idKey);
    if (existing && existing.order > order) {
      existing.contributors.add(obs.profile_id);
      return;
    }
    if (!existing && map.size >= MAX_OBSERVATIONS_PER_KIND) {
      const earliest = [...map.entries()].reduce((a, b) =>
        Date.parse(a[1].obs.expires_at) <= Date.parse(b[1].obs.expires_at) ? a : b,
      );
      map.delete(earliest[0]);
    }
    const contributors = new Set(existing?.contributors ?? []);
    contributors.add(obs.profile_id);
    map.set(idKey, { obs, order, contributors });
  }

  private pruneAll(): void {
    this.prune(this.refused);
    this.prune(this.substituted);
    this.prune(this.server);
  }

  private prune(map: Map<string, StoredObservation>): void {
    const now = this.now().getTime();
    for (const [k, row] of map) {
      if (Date.parse(row.obs.expires_at) <= now) map.delete(k);
    }
  }
}

function subjectKey(harnessId: string, profileId: string): string {
  return `${harnessId}\0${profileId}`;
}

function identityKey(
  harnessId: string,
  namespace: "fp" | "p",
  identity: string,
  requestedModel: string | null,
): string {
  // Explicit namespace prefix prevents a user-chosen 64-hex profile id from colliding with a fingerprint.
  // `\u0001` keeps the null default model distinct from a model named "".
  return [harnessId, `${namespace}:${identity}`, requestedModel ?? "\u0001"].join("\0");
}

function boundMap<T>(map: Map<string, T>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value!);
}
