import type { ControlModelCatalogResponse, ModelInputRequirements } from "@claudexor/schema";

/** Why one account catalog does not prove a request's input requirements. */
export interface InputRequirementsShortfall {
  code: "input_requirements_unmet" | "auth_changed";
  message: string;
  context: {
    inputRequirement:
      | "account_changed"
      | "account_unknown"
      | "catalog_unverified"
      | "model_unlisted"
      | "model_ambiguous"
      | "modalities_unknown"
      | "modalities_missing";
    missingModalities?: string[];
    declaredModalities?: string[];
  };
}

/** The one comparison of a client's explicit input requirements with the
 * catalog of the account actually selected. Only positive declarations prove
 * them; unknown, absent and ambiguous metadata do not (INV-104 keeps absence
 * advisory for every request without requirements). Callers supply a catalog
 * read for this operation and refuse before dispatch. */
export function inputRequirementsShortfall(
  requirements: ModelInputRequirements | undefined,
  model: string,
  catalog?: ControlModelCatalogResponse,
): InputRequirementsShortfall | undefined {
  if (!requirements) return undefined;
  const unmet = (
    inputRequirement: InputRequirementsShortfall["context"]["inputRequirement"],
    message: string,
    details: Omit<InputRequirementsShortfall["context"], "inputRequirement"> = {},
  ): InputRequirementsShortfall => ({
    code: "input_requirements_unmet",
    message: `${message} Nothing was sent.`,
    context: { inputRequirement, ...details },
  });
  const expected = requirements.accountFingerprint;
  const actual = catalog?.accountFingerprint ?? null;
  if (expected !== undefined && actual !== expected)
    return actual === null
      ? unmet(
          "account_unknown",
          "The pinned profile's account identity is unknown, so it cannot be the account the input requirements name.",
        )
      : {
          code: "auth_changed",
          message:
            "The account answering for the pinned profile is not the one the input requirements name; discover it again.",
          context: { inputRequirement: "account_changed" },
        };
  if (catalog?.provenance !== "provider_http")
    return unmet(
      "catalog_unverified",
      "The selected account's model catalog was not read from the provider, so it proves no input kind.",
    );
  const entries = catalog.models.filter((entry) => entry.id === model);
  if (entries.length !== 1)
    return entries.length === 0
      ? unmet("model_unlisted", `The selected account's catalog does not list ${model}.`)
      : unmet("model_ambiguous", `The selected account's catalog lists ${model} more than once.`);
  const declared = entries[0]!.inputModalities;
  if (declared.length === 0)
    return unmet(
      "modalities_unknown",
      `The selected account's catalog declares no input kinds for ${model}; unknown is not proof.`,
    );
  const missing = requirements.modalities.filter((modality) => !declared.includes(modality));
  return missing.length === 0
    ? undefined
    : unmet(
        "modalities_missing",
        `The selected account's catalog does not declare ${missing.join(", ")} input for ${model}.`,
        { missingModalities: missing, declaredModalities: [...declared] },
      );
}
