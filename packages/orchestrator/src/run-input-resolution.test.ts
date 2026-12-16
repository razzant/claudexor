import { describe, expect, it } from "vitest";
import { BudgetLedger, rankHarnesses } from "@claudexor/budget";
import { ResolvedConfig, type EffortHint } from "@claudexor/schema";
import type { RunInput } from "./orchestrator.js";
import { resolveRunInputDefaults } from "./run-input-resolution.js";

function config(
  options: {
    eligible?: string[];
    primary?: string | null;
    harnesses?: Record<string, { default_model?: string; effort?: EffortHint }>;
  } = {},
) {
  return ResolvedConfig.parse({
    project: {},
    trust: {},
    global: {
      routing: {
        eligible_harnesses: options.eligible ?? [],
        primary_harness: options.primary ?? null,
      },
      harnesses: options.harnesses ?? {},
    },
  });
}

function resolve(
  input: Partial<RunInput>,
  options: Parameters<typeof config>[0] & { registry?: Iterable<string> } = {},
) {
  return resolveRunInputDefaults(
    { repoRoot: "/tmp/project", prompt: "test", mode: "agent", ...input },
    {
      config: config(options),
      registryIds: options.registry ?? ["codex", "claude"],
    },
  );
}

describe("resolveRunInputDefaults route freeze", () => {
  it("freezes one pure-Auto lane without turning Auto into an explicit pool", () => {
    const result = resolve(
      {},
      {
        registry: ["codex"],
        harnesses: { codex: { default_model: "settings-model", effort: "high" } },
      },
    );

    expect(result.harnesses).toBeUndefined();
    expect(result.models).toEqual({ codex: "settings-model" });
    expect(result.efforts).toEqual({ codex: "high" });
  });

  it("freezes every settings-backed lane in a multi-lane pure-Auto universe", () => {
    const result = resolve(
      {},
      {
        harnesses: {
          codex: { default_model: "codex-settings", effort: "high" },
          claude: { default_model: "claude-settings", effort: "max" },
        },
      },
    );

    expect(result.harnesses).toBeUndefined();
    expect(result.models).toEqual({ codex: "codex-settings", claude: "claude-settings" });
    expect(result.efforts).toEqual({ codex: "high", claude: "max" });
  });

  it("keeps explicit and Settings-selected pools unchanged", () => {
    const settingsPool = resolve(
      {},
      {
        eligible: ["claude"],
        harnesses: {
          codex: { default_model: "codex-settings", effort: "high" },
          claude: { default_model: "claude-settings", effort: "max" },
        },
      },
    );
    expect(settingsPool.harnesses).toEqual(["claude"]);
    expect(settingsPool.models).toEqual({ claude: "claude-settings" });
    expect(settingsPool.efforts).toEqual({ claude: "max" });

    const explicitPool = resolve(
      { harnesses: ["codex"] },
      {
        eligible: ["claude"],
        harnesses: {
          codex: { default_model: "codex-settings", effort: "high" },
          claude: { default_model: "claude-settings", effort: "max" },
        },
      },
    );
    expect(explicitPool.harnesses).toEqual(["codex"]);
    expect(explicitPool.models).toEqual({ codex: "codex-settings" });
    expect(explicitPool.efforts).toEqual({ codex: "high" });
  });

  it("applies map over scalar over Settings without leaking a model scalar to other lanes", () => {
    const result = resolve(
      {
        harnesses: ["codex", "claude"],
        primaryHarness: "codex",
        model: "scalar-model",
        models: { codex: "mapped-model" },
        effort: "medium",
        efforts: { claude: "max" },
      },
      {
        harnesses: {
          codex: { default_model: "codex-settings", effort: "low" },
          claude: { default_model: "claude-settings", effort: "high" },
        },
      },
    );

    expect(result.model).toBeUndefined();
    expect(result.effort).toBeUndefined();
    expect(result.models).toEqual({ codex: "mapped-model", claude: "claude-settings" });
    expect(result.efforts).toEqual({ codex: "medium", claude: "max" });
  });

  it("leaves empty route maps empty when no lane has a default", () => {
    const result = resolve({}, { registry: ["codex"] });
    expect(result.models).toEqual({});
    expect(result.efforts).toEqual({});
  });

  it("rejects unknown effort-map lanes at the same owner as model-map lanes", () => {
    expect(() => resolve({ efforts: { typo: "high" } }, { registry: ["codex"] })).toThrow(
      "efforts map names unknown harness 'typo'",
    );
  });
});

describe("resolveRunInputDefaults model choice (#395)", () => {
  const withInstance = (
    input: Partial<RunInput>,
    instance: Record<string, string>,
    harnesses: Record<string, { default_model?: string }> = {},
  ) =>
    resolveRunInputDefaults(
      { repoRoot: "/tmp/project", prompt: "test", mode: "agent", ...input },
      {
        config: config({ harnesses }),
        registryIds: ["raw"],
        instanceModel: (id) => instance[id] ?? null,
      },
    );

  it("freezes run, then saved, then the instance's own choice", () => {
    const instance = { raw: "operator/env" };
    const saved = { raw: { default_model: "saved/model" } };
    expect(withInstance({ models: { raw: "run/model" } }, instance, saved).models).toEqual({
      raw: "run/model",
    });
    expect(withInstance({}, instance, saved).models).toEqual({ raw: "saved/model" });
    expect(withInstance({}, instance).models).toEqual({ raw: "operator/env" });
    expect(withInstance({}, {}).models).toEqual({});
  });

  it("treats a blank model as no choice, falling through to the next one", () => {
    const instance = { raw: "operator/env" };
    expect(withInstance({ models: { raw: "   " } }, instance).models).toEqual({
      raw: "operator/env",
    });
    expect(withInstance({}, instance, { raw: { default_model: "  " } }).models).toEqual({
      raw: "operator/env",
    });
    expect(withInstance({ models: { raw: "" } }, {}).models).toEqual({});
    expect(withInstance({ model: "  ", harnesses: ["raw"] }, {}).models).toEqual({});
  });
});

describe("resolveRunInputDefaults with a run's own context selector", () => {
  const SELECTOR = "context/1m/gemini-4-neon-xhigh";
  const saved = { cursor: { effort: "high" }, codex: { effort: "high" } };
  const registry = ["cursor", "codex"];

  it("keeps the level the selector names over a saved effort", () => {
    const mapped = resolve({ models: { cursor: SELECTOR } }, { registry, harnesses: saved });
    expect(mapped.efforts).toEqual({ cursor: "xhigh", codex: "high" });
    // The scalar model routed to the primary is the run's own choice as well.
    const scalar = resolve(
      { harnesses: ["cursor"], model: SELECTOR },
      { registry, harnesses: saved },
    );
    expect(scalar.efforts).toEqual({ cursor: "xhigh" });
  });

  it("records the implicit scalar target without changing the effective primary", () => {
    expect(resolve({ model: SELECTOR }, { registry, eligible: ["cursor"] })).toMatchObject({
      primaryHarness: undefined,
      contextScalarPrimary: "cursor",
    });
    for (const input of [
      { model: SELECTOR, primaryHarness: "cursor" },
      { model: SELECTOR, harnesses: ["cursor"], strictModel: true },
      { models: { cursor: SELECTOR } },
      { model: "gemini-4-neon-xhigh" },
    ]) {
      expect(resolve(input, { registry, primary: "cursor" }).contextScalarPrimary).toBeUndefined();
    }
  });

  it("still carries a run's explicit effort, which the lane then refuses", () => {
    const scalar = resolve(
      { models: { cursor: SELECTOR }, effort: "low" },
      { registry, harnesses: saved },
    );
    expect(scalar.efforts).toEqual({ cursor: "low", codex: "low" });
    const mapped = resolve(
      { models: { cursor: SELECTOR }, efforts: { cursor: "medium" } },
      { registry, harnesses: saved },
    );
    expect(mapped.efforts).toEqual({ cursor: "medium", codex: "high" });
  });

  it("leaves a saved selector, a malformed one and any other harness's string as before", () => {
    // A saved selector is judged with its saved effort, a pair Settings already refuses.
    const savedSelector = resolve(
      {},
      { registry, harnesses: { ...saved, cursor: { default_model: SELECTOR, effort: "high" } } },
    );
    expect(savedSelector.efforts).toEqual({ cursor: "high", codex: "high" });
    const malformed = resolve(
      { models: { cursor: "context/1m/gemini 4 neon-xhigh" } },
      { registry, harnesses: saved },
    );
    expect(malformed.efforts).toEqual({ cursor: "high", codex: "high" });
    const manual = resolve({ models: { codex: SELECTOR } }, { registry, harnesses: saved });
    expect(manual.efforts).toEqual({ cursor: "high", codex: "high" });
  });

  it("freezes a Settings-only selector's own level for the router's exact quality tier", () => {
    const unpaired = resolve(
      { harnesses: ["cursor"] },
      { registry, harnesses: { cursor: { default_model: SELECTOR }, codex: { effort: "high" } } },
    );
    expect(unpaired.models).toEqual({ cursor: SELECTOR });
    expect(unpaired.efforts).toEqual({ cursor: "xhigh" });
    const candidate = {
      harnessId: "cursor",
      available: true,
      model: unpaired.models?.["cursor"],
      effort: unpaired.efforts?.["cursor"],
    };
    expect(
      rankHarnesses([candidate], {
        goal: "quality",
        paidFallback: "when_unavailable",
        intent: "implement",
        qualityTiers: { implement: [[{ harness: "cursor", model: SELECTOR, effort: "xhigh" }]] },
        ledger: new BudgetLedger(),
      }),
    ).toEqual([candidate]);
    // A run's explicit effort still leads: the lane then refuses the pair.
    const explicit = resolve(
      { effort: "low" },
      { registry, harnesses: { cursor: { default_model: SELECTOR } } },
    );
    expect(explicit.efforts).toEqual({ cursor: "low", codex: "low" });
  });

  it("an empty pool is Auto: the run's scalar effort is not lost while its lanes are unknown", () => {
    const auto = resolve(
      { harnesses: [], models: { cursor: SELECTOR }, effort: "low" },
      { registry, eligible: ["cursor"], harnesses: { codex: { default_model: "codex-settings" } } },
    );
    expect(auto.harnesses).toEqual([]);
    expect(auto.effort).toBeUndefined();
    // Without the frozen level the lane would run the selector's xhigh.
    expect(auto.efforts).toEqual({ cursor: "low", codex: "low" });
    expect(auto.models).toEqual({ cursor: SELECTOR, codex: "codex-settings" });
  });
});
