import { describe, expect, it } from "vitest";
import { ControlModelCatalogResponse, type ModelCatalogEntry } from "@claudexor/schema";
import { inputRequirementsShortfall } from "./model-input-requirements.js";

const entry = (id: string, inputModalities: string[]): ModelCatalogEntry => ({
  id,
  label: null,
  isDefault: false,
  contextWindow: null,
  maxContextWindow: null,
  maxOutputTokens: null,
  inputModalities,
  reasoningEfforts: [],
  defaultReasoningEffort: null,
  supportedOptions: [],
});
const catalog = (
  models: ModelCatalogEntry[],
  overrides: Partial<ControlModelCatalogResponse> = {},
): ControlModelCatalogResponse =>
  ControlModelCatalogResponse.parse({
    source: "codex",
    credentialProfileId: "work",
    accountFingerprint: "account-A",
    observedAt: "2026-12-20T00:00:00.000Z",
    provenance: "provider_http",
    models,
    ...overrides,
  });
const audio = { modalities: ["audio"] };
const reason = (value: ReturnType<typeof inputRequirementsShortfall>) =>
  value && [value.code, value.context.inputRequirement];

describe("inputRequirementsShortfall", () => {
  it("leaves a request without requirements to the advisory catalog rule", () => {
    expect(inputRequirementsShortfall(undefined, "m", catalog([]))).toBeUndefined();
  });

  it("is met only when the one listed model declares every modality exactly", () => {
    const listed = catalog([entry("m", ["text", "image", "audio"])]);
    expect(inputRequirementsShortfall({ modalities: ["audio", "image"] }, "m", listed)).toBe(
      undefined,
    );
    expect(inputRequirementsShortfall(audio, "m", catalog([entry("m", ["Audio"])]))).toEqual({
      code: "input_requirements_unmet",
      message:
        "The selected account's catalog does not declare audio input for m. Nothing was sent.",
      context: {
        inputRequirement: "modalities_missing",
        missingModalities: ["audio"],
        declaredModalities: ["Audio"],
      },
    });
  });

  it.each([
    ["model_unlisted", catalog([entry("other", ["audio"])])],
    ["model_ambiguous", catalog([entry("m", ["audio"]), entry("m", ["audio"])])],
    ["modalities_unknown", catalog([entry("m", [])])],
    ["catalog_unverified", catalog([entry("m", ["audio"])], { provenance: "fixture" })],
  ])("does not take %s for proof", (expected, read) => {
    expect(reason(inputRequirementsShortfall(audio, "m", read))).toEqual([
      "input_requirements_unmet",
      expected,
    ]);
  });

  it("checks a pinned account's identity before its catalog", () => {
    const proved = catalog([entry("m", ["audio"])]);
    const pinned = (accountFingerprint: string) => ({ ...audio, accountFingerprint });
    expect(inputRequirementsShortfall(pinned("account-A"), "m", proved)).toBeUndefined();
    expect(reason(inputRequirementsShortfall(pinned("account-B"), "m", proved))).toEqual([
      "auth_changed",
      "account_changed",
    ]);
    const unknown = catalog([entry("m", ["audio"])], { accountFingerprint: null });
    expect(reason(inputRequirementsShortfall(pinned("account-A"), "m", unknown))).toEqual([
      "input_requirements_unmet",
      "account_unknown",
    ]);
    expect(inputRequirementsShortfall(audio, "m", unknown)).toBeUndefined();
  });
});
