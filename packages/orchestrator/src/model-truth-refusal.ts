import {
  HarnessUnavailableError,
  ModelCatalogUnavailableError,
  ModelFamilyUnresolvedError,
  ModelSelectionRequiredError,
  type ModelCheck,
} from "@claudexor/core";
import {
  isModelContextSelector,
  isModelFamilySelector,
  type CredentialProfile,
} from "@claudexor/schema";

/**
 * The typed refusal of a model a route's truth source did not admit: a failed
 * catalog read, a declared refused variant, a `family/<key>` selector the list
 * cannot resolve (malformed, or no listed family: the typed selection refusal,
 * never `claudexor models` troubleshooting), a malformed `context/` selector,
 * or an id the list lacks.
 */
export function modelTruthRefusal(args: {
  harnessId: string;
  role: string;
  model: string;
  check: ModelCheck;
  truth: { source: "api" | "manifest"; route: string | null; list: readonly string[] };
  profile: CredentialProfile | null;
  familySelectors: boolean;
  contextSelectors?: boolean;
}): Error {
  const { harnessId, role, model, check, truth, profile } = args;
  if (check.catalogFailure)
    return new ModelCatalogUnavailableError(
      `harness '${harnessId}' refused ${role} '${model}' (truth source: api): ${check.message}`,
      check.catalogFailure,
    );
  if (check.refusedVariant)
    return new HarnessUnavailableError(
      `harness '${harnessId}' refused ${role} '${model}': ${check.message}`,
    );
  if (args.familySelectors && isModelFamilySelector(model)) {
    const on = profile ? ` on account '${profile.profile_id}'` : "";
    return new ModelFamilyUnresolvedError(
      `harness '${harnessId}' refused ${role} '${model}'${on}: ${check.message}`,
    );
  }
  // A `context/` selector refused by its grammar is a selection refusal too.
  if (args.contextSelectors && isModelContextSelector(model))
    return new ModelSelectionRequiredError(
      `harness '${harnessId}' refused ${role} '${model}': ${check.message}`,
    );
  // A pinned profile OWNS this inventory: sending the operator to the
  // profile-less `claudexor models` would print a different account's list.
  // Observations only — which account supplied which list — never a cause
  // guess ("re-authenticate", "plan", "entitlement") the gate cannot know.
  const remedy = profile
    ? `the selected credential profile '${profile.profile_id}' supplied this ${truth.source === "api" ? "live inventory" : "manifest list"} (${truth.list.length} models); inspect that profile's own vendor model list`
    : `run \`claudexor models --harness ${harnessId}\``;
  return new HarnessUnavailableError(
    `harness '${harnessId}' refused ${role} '${model}' (truth source: ${truth.source}${truth.source === "manifest" ? `, route: ${truth.route ?? "undecided"}` : ""}): ${check.message}; ` +
      remedy,
  );
}
