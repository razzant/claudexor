import { createHash } from "node:crypto";
import type {
  ControlModelCatalogResponse,
  HarnessModel,
  ModelCatalogEntry,
} from "@claudexor/schema";

// One read of a Claude login's model picker: its shape, identity and rows.

/** One physical catalog read and the picker resolutions it saw. */
export interface ClaudeCatalogRead {
  catalog: ControlModelCatalogResponse;
  /** Picker selector -> the exact model it resolved to in this read. */
  resolutions: ReadonlyMap<string, string>;
}

/** That read with the login, launcher and program epoch it was taken under. */
export interface SelectedCatalogRead extends ClaudeCatalogRead {
  /** The count of Claude program changes seen when it began. */
  revision: number;
  identity: string | null;
  /** The login's credential generation; an unknown one is never matched. */
  credentialGeneration: number | undefined;
}

/** The picker's selector resolutions as part of the catalog's identity: a
 * `default` that moves to another model, with the same ids listed, is another
 * catalog, so a selection bound to the old one no longer holds. */
export function resolutionDigest(resolutions: ReadonlyMap<string, string>): string {
  const pairs = [...resolutions].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(["claude", pairs]))
    .digest("hex");
}

export function catalogEntry(
  row: HarnessModel,
  efforts: readonly string[],
  cacheOptions: readonly string[],
): ModelCatalogEntry {
  return {
    id: row.id,
    label: row.label ?? null,
    isDefault: row.id === "default",
    contextWindow: row.context_window ?? null,
    maxContextWindow: null,
    maxOutputTokens: null,
    inputModalities: [],
    // Claude's ladder is CLI-wide, not per model: what the installed binary
    // accepts (INV-105), unverified for this account.
    reasoningEfforts: [...efforts],
    reasoningEffortsVerified: false,
    defaultReasoningEffort: null,
    supportedOptions: ["toolChoice", "reasoningEffort", "parallelToolCalls", ...cacheOptions],
  };
}
