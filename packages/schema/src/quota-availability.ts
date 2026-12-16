import {
  QuotaAvailability,
  REACTIVE_COOLDOWN_SOURCE,
  isReopeningUnknownCooldownId,
  quotaSnapshotIdentity,
  quotaSourceTraits,
  quotaConstraintAppliesToRequestKind,
  type QuotaConstraint,
  type QuotaSnapshot,
  type QuotaRequestKind,
  type QuotaModelScopedExhaustion,
  type ControlQuotaResponse,
} from "./quota.js";
import {
  effortVariantFamily,
  isModelFamilySelector,
  modelFamilySelectorKey,
} from "./model-family.js";
import { parseModelContextSelectorForHarness } from "./model-context.js";

/** Millisecond instant of a still-future ISO timestamp, else null. */
function futureMs(iso: string | null, now: number): number | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  return Number.isFinite(at) && at > now ? at : null;
}

/** Literal family matching belongs to the quota contract, shared by display
 * and admission. Prefixes must be declared by the vendor-specific producer;
 * neither a missing model nor an unknown family proves a match. */
export function quotaModelPrefixMatches(
  prefixes: readonly string[] | undefined,
  model: string,
): boolean {
  return prefixes?.some((prefix) => prefix.length > 0 && model.startsWith(prefix)) === true;
}

/**
 * How a model-scoped quota window applies to a `family/<key>` selector that has
 * not chosen its member yet (null when `model` is not a selector). The selector
 * has not committed to any listed id, so an exact id list never applies through
 * family membership: a window spent on `<key>`'s High member must not refuse a
 * Low request (and a Fast key never reaches a Standard one). Only a window that
 * names the selector itself or a producer-declared prefix of the key governs it;
 * a malformed selector is governed by no scoped window (it is refused before any
 * spawn anyway). Admission judges the resolved member by its own native id
 * wherever the running account's preparation has chosen one. Shared by display
 * and admission so both answer the same question.
 */
export function quotaFamilySelectorScopeApplies(
  model: string,
  scopedModels: readonly string[] | null | undefined,
  prefixes: readonly string[] | undefined,
): boolean | null {
  if (!isModelFamilySelector(model)) return null;
  const key = modelFamilySelectorKey(model);
  if (key === null) return false;
  return scopedModels?.includes(model) === true || quotaModelPrefixMatches(prefixes, key);
}

/** API-parameter model matching, deliberately looser than the router's exact
 * `quotaConstraintAppliesToModel` (@claudexor/budget): consumers pass whatever
 * model string they route with ("claude-fable-5", "fable", a bracketed
 * variant), while producers publish vendor alias lists — so match by
 * case-insensitive alias containment in either direction. A null/empty scope
 * list is a vendor-wide window and matches every model. */
function modelScopeMatches(scope: readonly string[] | null | undefined, model: string): boolean {
  if (scope == null || scope.length === 0) return true;
  const target = model.trim().toLowerCase();
  return scope.some((alias) => {
    const candidate = alias.trim().toLowerCase();
    return (
      candidate !== "" &&
      target !== "" &&
      (candidate === target ||
        (!distinctLevelVariants(candidate, target) &&
          (candidate.includes(target) || target.includes(candidate))))
    );
  });
}

/** Two different ids that each name their own effort level are two listed
 * variants, never aliases of each other: a window on `…-high-fast` is not one
 * on `…-high` (or the reverse). Aliases without a level keep containment. */
function distinctLevelVariants(a: string, b: string): boolean {
  return (
    a !== b && Boolean(effortVariantFamily(a)?.level) && Boolean(effortVariantFamily(b)?.level)
  );
}

/** Derive one snapshot's typed model-aware availability — a pure projection
 * over the snapshot's own constraints, never an aggregate across subjects.
 * Blocking semantics mirror the router's `BudgetLedger`: a window
 * blocks while its cooldown_until is in the future, or while used_ratio >= 1
 * with a still-future resets_at (a spent ratio whose reset elapsed or is
 * unknown is stale data, not a live block). Without `model`, only windows that
 * apply to EVERY model can block; model-scoped spent windows are disclosed in
 * model_scoped_exhaustions and leave state available — including a spent
 * scoped window whose reset is UNKNOWN (disclosed with resets_at null, never
 * blocking); one whose reset ELAPSED is provably released and not disclosed.
 * With `model`, scoped windows matching it block too (exactly, for a source
 * whose traits say its scope is one run's exact id; given the snapshot's
 * subject, a context selector is judged there by the expansion it sends).
 * Full-coverage inference ("every model is
 * covered by some spent scoped window") is deliberately not attempted: the
 * model universe is unknowable here, so that case stays available + disclosed. */
/** Two scoped constraints cover overlapping model groups when they share a
 * model id, share a declared family prefix, or one's prefix matches the other's
 * model id. Pure helper shared by reactive unspecified-model inheritance. */
function scopedConstraintsOverlap(a: QuotaConstraint, b: QuotaConstraint): boolean {
  const aModels = a.applies_to_models ?? [];
  const bModels = b.applies_to_models ?? [];
  const aPrefixes = a.applies_to_model_prefixes ?? [];
  const bPrefixes = b.applies_to_model_prefixes ?? [];
  return (
    aModels.some((m) => bModels.includes(m)) ||
    aPrefixes.some((p) => bPrefixes.includes(p)) ||
    aModels.some((m) => quotaModelPrefixMatches(bPrefixes, m)) ||
    bModels.some((m) => quotaModelPrefixMatches(aPrefixes, m))
  );
}

function subjectKey(snapshot: Pick<QuotaSnapshot, "subject">): string {
  return JSON.stringify([
    snapshot.subject.harness,
    snapshot.subject.credential_route,
    snapshot.subject.subject_id ?? null,
  ]);
}

/** Collect each subject's primary-source (`vendorAuthenticated`) constraints
 * that explicitly declare `applies_to_unspecified_model: true` (e.g. AGY
 * `/model`-scoped group windows). */
function unspecifiedModelGroupsBySubject(
  snapshots: readonly QuotaSnapshot[],
): Map<string, QuotaConstraint[]> {
  const groups = new Map<string, QuotaConstraint[]>();
  for (const snapshot of snapshots) {
    if (!quotaSourceTraits(snapshot.source).vendorAuthenticated) continue;
    for (const constraint of snapshot.constraints) {
      if (constraint.applies_to_unspecified_model !== true) continue;
      const key = subjectKey(snapshot);
      const list = groups.get(key) ?? [];
      list.push(constraint);
      groups.set(key, list);
    }
  }
  return groups;
}

/** Project reactive cooldown snapshots with `applies_to_unspecified_model: true`
 * whenever the same subject's authenticated primary snapshot already declares
 * that an overlapping model group governs unspecified-model runs (e.g. AGY
 * `/model` confirmed Claude while a third-party `agy_rate_limit` cooldown is
 * active). Pure and idempotent; does not mutate stored or journaled records. */
export function withInheritedUnspecifiedModelScope(
  snapshots: readonly QuotaSnapshot[],
): QuotaSnapshot[] {
  const groups = unspecifiedModelGroupsBySubject(snapshots);
  if (groups.size === 0) return [...snapshots];
  return snapshots.map((snapshot) => {
    if (REACTIVE_COOLDOWN_SOURCE[snapshot.subject.harness] !== snapshot.source) return snapshot;
    const primary = groups.get(subjectKey(snapshot));
    if (!primary?.length) return snapshot;
    let changed = false;
    const constraints = snapshot.constraints.map((constraint) => {
      const scoped =
        (constraint.applies_to_models?.length ?? 0) > 0 ||
        (constraint.applies_to_model_prefixes?.length ?? 0) > 0;
      if (
        !scoped ||
        constraint.applies_to_unspecified_model !== undefined ||
        !primary.some((group) => scopedConstraintsOverlap(constraint, group))
      ) {
        return constraint;
      }
      changed = true;
      return { ...constraint, applies_to_unspecified_model: true };
    });
    return changed ? { ...snapshot, constraints } : snapshot;
  });
}

export function quotaSnapshotAvailability(
  snapshot: Pick<QuotaSnapshot, "constraints"> & Partial<Pick<QuotaSnapshot, "source" | "subject">>,
  opts: {
    now?: Date;
    model?: string | null;
    requestKind?: QuotaRequestKind;
    /** Same-subject primary constraints declaring `applies_to_unspecified_model: true`. */
    unspecifiedModelGroups?: readonly QuotaConstraint[];
  } = {},
): QuotaAvailability {
  const now = (opts.now ?? new Date()).getTime();
  // A source scoped to one run's exact id has no aliases to widen (its traits).
  const exactIds =
    snapshot.source !== undefined && quotaSourceTraits(snapshot.source).exactModelScope;
  // That id is the one the vendor received: on the snapshot's harness a
  // `context/` selector sent its expansion (harness-cursor `cursorLimitScopeModel`).
  const sent =
    exactIds && snapshot.subject
      ? parseModelContextSelectorForHarness(snapshot.subject.harness, opts.model)?.nativeId
      : undefined;
  const model = sent ?? opts.model ?? null;
  const blocking: string[] = [];
  const scopedExhaustions: QuotaModelScopedExhaustion[] = [];
  let sawExhausted = false;
  let sawUnknownReopening = false;
  let earliestRelease: { iso: string; at: number } | null = null;
  for (const constraint of snapshot.constraints) {
    if (!quotaConstraintAppliesToRequestKind(constraint, opts.requestKind)) continue;
    const unknownReopening = isReopeningUnknownCooldownId(constraint.id);
    const resetAt = futureMs(constraint.resets_at, now);
    const cooldownAt = futureMs(constraint.cooldown_until, now);
    const exhausted =
      constraint.used_ratio !== null && constraint.used_ratio >= 1 && resetAt !== null;
    const cooling = cooldownAt !== null;
    // A spent ratio with an UNKNOWN reset never blocks (BudgetLedger mirror:
    // stale data, not a live block), but a scoped one is still DISCLOSED below
    // with resets_at null; an elapsed reset is provably released and stays
    // undisclosed.
    const spentUnknownReset =
      constraint.used_ratio !== null && constraint.used_ratio >= 1 && constraint.resets_at === null;
    if (!exhausted && !cooling && !spentUnknownReset) continue;
    // A constraint stays blocked until EVERY active condition lifts, so its
    // own release is the LATER of the two; the snapshot-level resets_at below
    // is the EARLIEST such release across blocking constraints. A
    // disclosure-only window (spent, unknown reset) has no release instant.
    // An unknown-reopening refusal (`cooldown:reopening_unknown*`) keeps its
    // engine recheck on `constraint.cooldown_until` only, never as a vendor
    // `resets_at` (#558 / #819).
    const release =
      !exhausted && !cooling
        ? null
        : exhausted && cooling
          ? (resetAt as number) >= (cooldownAt as number)
            ? { iso: constraint.resets_at as string, at: resetAt as number }
            : { iso: constraint.cooldown_until as string, at: cooldownAt as number }
          : exhausted
            ? { iso: constraint.resets_at as string, at: resetAt as number }
            : { iso: constraint.cooldown_until as string, at: cooldownAt as number };
    const scope = constraint.applies_to_models ?? null;
    const prefixes = constraint.applies_to_model_prefixes;
    const scoped = (scope !== null && scope.length > 0) || (prefixes?.length ?? 0) > 0;
    if (scoped) {
      scopedExhaustions.push({
        constraint_id: constraint.id,
        applies_to_models: [...(scope ?? [])],
        ...(prefixes?.length ? { applies_to_model_prefixes: [...prefixes] } : {}),
        resets_at: unknownReopening ? null : (release?.iso ?? null),
      });
    }
    if (release === null) continue;
    // The projection and the router must answer the SAME question: a scoped
    // window that declares it governs the unspecified-model route blocks a
    // bare run, or the Accounts card would read "available" for an account the
    // router is already refusing.
    const inheritedUnspecified =
      constraint.applies_to_unspecified_model === undefined &&
      snapshot.source !== undefined &&
      !quotaSourceTraits(snapshot.source).vendorAuthenticated &&
      opts.unspecifiedModelGroups?.some((group) => scopedConstraintsOverlap(constraint, group)) ===
        true;
    if (
      scoped &&
      (model === null
        ? constraint.applies_to_unspecified_model !== true && !inheritedUnspecified
        : !(
            quotaFamilySelectorScopeApplies(model, scope, prefixes) ??
            (quotaModelPrefixMatches(prefixes, model) ||
              (scope !== null &&
                scope.length > 0 &&
                (exactIds ? scope.includes(model) : modelScopeMatches(scope, model))))
          ))
    )
      continue;
    blocking.push(constraint.id);
    if (exhausted) sawExhausted = true;
    if (unknownReopening) {
      sawUnknownReopening = true;
    } else if (earliestRelease === null || release.at < earliestRelease.at) {
      earliestRelease = release;
    }
  }
  return QuotaAvailability.parse({
    state: blocking.length === 0 ? "available" : sawExhausted ? "exhausted" : "cooldown",
    blocking_constraints: blocking,
    resets_at: sawUnknownReopening ? null : (earliestRelease?.iso ?? null),
    model_scoped_exhaustions: scopedExhaustions,
  });
}

/** Decorate a quota response with per-snapshot availability projections —
 * applied at the /v2/quota and atomic Accounts response boundaries so
 * journals and raw projection signatures stay byte-identical. */
export function withQuotaAvailability(
  response: ControlQuotaResponse,
  opts: { now?: Date; model?: string | null; requestKind?: QuotaRequestKind } = {},
): ControlQuotaResponse {
  const unspecifiedGroups = unspecifiedModelGroupsBySubject(response.snapshots);
  return {
    ...response,
    snapshots: response.snapshots.map((snapshot) => ({
      ...snapshot,
      snapshot_id: quotaSnapshotIdentity(snapshot),
      availability: quotaSnapshotAvailability(snapshot, {
        ...opts,
        ...(REACTIVE_COOLDOWN_SOURCE[snapshot.subject.harness] === snapshot.source
          ? { unspecifiedModelGroups: unspecifiedGroups.get(subjectKey(snapshot)) }
          : {}),
      }),
    })),
  };
}
