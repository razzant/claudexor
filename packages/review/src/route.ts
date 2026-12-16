import {
  supportsModelContextSelectors,
  supportsModelFamilySelectors,
  type HarnessAdapter,
} from "@claudexor/core";
import type { ProviderFamily, RouteProof } from "@claudexor/schema";
import {
  RouteProof as RouteProofSchema,
  isModelContextSelector,
  isModelContextSelectorForHarness,
  isModelFamilySelector,
  parseModelContextSelectorForHarness,
} from "@claudexor/schema";

export interface RouteRequested {
  harness_id: string;
  provider_family: ProviderFamily;
  model_hint?: string | null;
  credential_profile_id?: string | null;
}

export interface RouteObserved {
  provider?: string | null;
  model_id?: string | null;
  credential_profile_id?: string | null;
  evidence_source?: RouteProof["observed"]["evidence_source"];
}

/**
 * Build a RouteProof from observed model evidence or an accepted native CLI
 * model argument. `verified` says the stream reported a model for the
 * requested account, not that it equals the request: a display label (Cursor
 * answers a 1M selector with "Gemini 4 Neon 1M Extra High") proves no context
 * window, token limit or price, so the request and the observation stay apart.
 */
export function buildRouteProof(
  requested: RouteRequested,
  observed: RouteObserved,
  diversityAgainst: string[] = [],
): RouteProof {
  const evidenceSource = observed.evidence_source ?? "unavailable";
  const hasObserved = Boolean(observed.model_id) && evidenceSource !== "unavailable";
  // A named profile is part of the identity claim, not just diagnostic text.
  // Model evidence alone cannot prove that the intended account ran: a
  // missing or different harness-emitted profile id therefore stays
  // unverified. An unpinned slot deliberately has no identity to compare.
  const profileMatches =
    typeof requested.credential_profile_id !== "string" ||
    observed.credential_profile_id === requested.credential_profile_id;
  const status =
    !hasObserved || !profileMatches
      ? "unverified"
      : evidenceSource === "metadata"
        ? "accepted_model_arg"
        : "verified";
  return RouteProofSchema.parse({
    requested: {
      harness_id: requested.harness_id,
      provider_family: requested.provider_family,
      model_hint: requested.model_hint ?? null,
      ...(requested.credential_profile_id !== undefined
        ? { credential_profile_id: requested.credential_profile_id ?? null }
        : {}),
    },
    observed: {
      provider: observed.provider ?? null,
      model_id: observed.model_id ?? null,
      ...(observed.credential_profile_id !== undefined
        ? { credential_profile_id: observed.credential_profile_id ?? null }
        : {}),
      evidence_source: evidenceSource,
    },
    diversity_against: diversityAgainst,
    status,
  });
}

/**
 * Mark same-model-fallback when supposedly-distinct routes collapse onto one
 * STREAM-OBSERVED model. Only `verified` proofs count as real observations —
 * an `accepted_model_arg` (argv echo) or `unverified` proof is not evidence the
 * CLI ran that model, so it must not trigger a false same-model-fallback claim.
 *
 * Intentional same-family repeats of the same requested model stay verified,
 * but distinct requested model hints within one family must still be flagged if
 * the native CLI reports the same observed model for all of them.
 */
export function classifyDiversity(
  proofs: RouteProof[],
  /** Per proof index, the model the seat actually submitted (`acceptedModelArgument`):
   * a `family/<key>` request is compared by the member it resolved to, so a
   * family seat and a native seat that asked for that same member are one model,
   * not a collapse (`comparableModel`). The proofs keep their original requests. */
  submitted: readonly (string | undefined)[] = [],
): RouteProof[] {
  const familiesByObservedModel = new Map<string, Set<ProviderFamily>>();
  const requestedHintsByObservedModel = new Map<string, Set<string>>();
  // One exact native argument has one comparison key on its own harness,
  // whether the reviewer named it directly or used the selector that sends it.
  const contextLevels = new Map<string, Map<string, string>>();
  for (const { requested } of proofs) {
    const harness = requested.harness_id;
    const selection = parseModelContextSelectorForHarness(harness, requested.model_hint);
    if (!selection) continue;
    const levels = contextLevels.get(harness) ?? new Map<string, string>();
    levels.set(selection.nativeId, selection.modelId);
    contextLevels.set(harness, levels);
  }
  for (const [index, p] of proofs.entries()) {
    if (p.status === "verified" && p.observed.model_id) {
      const families =
        familiesByObservedModel.get(p.observed.model_id) ?? new Set<ProviderFamily>();
      families.add(p.requested.provider_family);
      familiesByObservedModel.set(p.observed.model_id, families);
      const requestedHints =
        requestedHintsByObservedModel.get(p.observed.model_id) ?? new Set<string>();
      const hint = comparableModel(
        p.requested.harness_id,
        submitted[index] ?? p.requested.model_hint ?? "",
        contextLevels.get(p.requested.harness_id),
      );
      if (hint !== null) requestedHints.add(hint);
      requestedHintsByObservedModel.set(p.observed.model_id, requestedHints);
    }
  }
  return proofs.map((p) => {
    const observedModel = p.observed.model_id;
    const collapsed =
      p.status === "verified" &&
      observedModel &&
      ((familiesByObservedModel.get(observedModel)?.size ?? 0) > 1 ||
        (requestedHintsByObservedModel.get(observedModel)?.size ?? 0) > 1);
    return collapsed ? { ...p, status: "same_model_fallback" as const } : p;
  });
}

/**
 * The model one seat's hint names for the diversity check: none for a family
 * whose member is unknown; for a `context/` request on the harness that expands
 * it, its own level id, raw or as sent, because the selector fixes the model
 * and level and a window is no other model (nor does a label prove one).
 */
function comparableModel(
  harness: string,
  hint: string,
  contextLevels: ReadonlyMap<string, string> | undefined,
): string | null {
  if (isModelFamilySelector(hint)) return null;
  if (isModelContextSelectorForHarness(harness, hint))
    return parseModelContextSelectorForHarness(harness, hint)?.modelId ?? null;
  return contextLevels?.get(hint) ?? hint;
}

/**
 * The `--model` argument a completed reviewer attempt proves was accepted: the
 * native id its own preparation submitted, else the requested id. A
 * `family/<key>` selector, or a `context/` selector its adapter expands, is
 * engine vocabulary the vendor never received, so it proves nothing (undefined).
 *
 * The native argument is the MODEL only on a model-id effort carrier: the
 * adapter declares `effortParameter: "--model"` (Cursor, Antigravity), so its
 * level is a token of the submitted id. Codex submits a service tier
 * (`service_tier=priority`) and Claude a fast-mode control
 * (`fastMode=true`); a service control is not a model, so on those carriers
 * only the requested id — the `--model` argument the CLI did receive —
 * remains.
 */
export function acceptedModelArgument(
  reviewer: {
    requestedModel?: string | null;
    adapter?:
      | ({ readonly effortParameter?: string } & Partial<Pick<HarnessAdapter, "modelContexts">>)
      | null;
  },
  spec: { processing?: { submittedNative?: string | null } | null },
): string | undefined {
  const native = spec.processing?.submittedNative ?? null;
  const nativeIsModelId = supportsModelFamilySelectors(reviewer.adapter);
  const accepted = nativeIsModelId ? (native ?? reviewer.requestedModel) : reviewer.requestedModel;
  const selector =
    isModelFamilySelector(accepted) ||
    (supportsModelContextSelectors(reviewer.adapter) && isModelContextSelector(accepted));
  return accepted && !selector ? accepted : undefined;
}

/** A reviewer attempt's route model and evidence: the stream's observation,
 * else the accepted `--model` argument as metadata. */
export function reviewerRouteObservation(out: {
  observedModel?: string;
  observedSource: RouteProof["observed"]["evidence_source"];
  acceptedModel?: string;
}): { routeModel?: string; routeSource: RouteProof["observed"]["evidence_source"] } {
  if (out.observedModel || !out.acceptedModel)
    return { routeModel: out.observedModel, routeSource: out.observedSource };
  return { routeModel: out.acceptedModel, routeSource: "metadata" };
}
