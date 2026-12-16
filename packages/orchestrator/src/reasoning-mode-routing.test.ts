/**
 * An exact reasoning mode through the engine: frozen as the strict lane's whole
 * effort choice, forwarded only to an adapter that declares it, and refused as a
 * configuration error, before any attempt, where the routed adapter does not.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  EffortPreferenceRejectedError,
  ReasoningModeUnsupportedError,
  runCapture,
  type HarnessAdapter,
} from "@claudexor/core";
import {
  ConformanceReport,
  HarnessCapabilityProfile,
  HarnessManifest,
  ResolvedConfig,
  type ActiveTaskContract,
  type HarnessEvent,
  type HarnessRunSpec,
} from "@claudexor/schema";
import { CODEX_CAPABILITY_PROFILE } from "../../harness-codex/src/capability-profile.js";
import { CLAUDE_CAPABILITY_PROFILE } from "../../harness-claude/src/capability-profile.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";
import { assertReasoningModeDeclared, routeSpecKnobs } from "./route-spec-knobs.js";
import { routingFailureClassification } from "./routing-failure.js";
import { resolveRunInputDefaults } from "./run-input-resolution.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const exact = {
  harnesses: ["codex"],
  primaryHarness: "codex",
  model: "model-a",
  strictModel: true,
  reasoningMode: "persistent",
} satisfies Partial<RunInput>;

function resolve(input: Partial<RunInput>) {
  return resolveRunInputDefaults(
    { repoRoot: "/tmp/project", prompt: "test", mode: "agent", ...input },
    {
      config: ResolvedConfig.parse({
        project: {},
        trust: {},
        global: {
          routing: { eligible_harnesses: [], primary_harness: null },
          harnesses: { codex: { default_model: "settings-model", effort: "high" } },
        },
      }),
      registryIds: ["codex", "claude"],
    },
  );
}

describe("run input resolution", () => {
  it("freezes no Settings effort beside an exact mode; an ordinary strict lane keeps its own", () => {
    expect(resolve(exact)).toMatchObject({
      reasoningMode: "persistent",
      models: { codex: "model-a" },
      efforts: {},
    });
    expect(resolve({ ...exact, reasoningMode: undefined }).efforts).toEqual({ codex: "high" });
  });

  it.each([
    ["a loose route", { ...exact, strictModel: undefined }, "reasoningMode requires strictModel"],
    ["a scalar effort", { ...exact, effort: "max" }, "cannot be combined with effort"],
    ["a lane effort", { ...exact, efforts: { codex: "max" } }, "cannot be combined with effort"],
  ] as const)("refuses %s at the engine boundary too", (_label, input, message) => {
    expect(() => resolve(input)).toThrow(message);
  });
});

const declared = (id: string) =>
  ({
    id,
    capabilityProfile: HarnessCapabilityProfile.parse({ reasoning_modes: ["persistent"] }),
  }) as unknown as HarnessAdapter;
const undeclared = (id: string) => ({ id }) as unknown as HarnessAdapter;
const routed = (adapter: HarnessAdapter) => ({
  adapter,
  settings: {
    defaultModel: "settings-model",
    effort: "low",
    web: null,
    maxTurns: null,
    maxRounds: null,
    toolsAllow: [],
    toolsDeny: [],
    fallbackModel: null,
  },
  supportsMaxTurns: false,
  supportsToolLists: false,
  processingAllowPaid: true,
});
const contract = (extra: Record<string, unknown> = {}) =>
  ({
    external_context: { policy: "auto" },
    max_turns: null,
    routing_models: { codex: "model-a" },
    routing_efforts: { codex: "max" },
    strict_model: true,
    ...extra,
  }) as unknown as ActiveTaskContract;

describe("route spec knobs", () => {
  it("send the exact mode as the lane's whole effort choice, ignoring frozen, hinted and Settings efforts", () => {
    const knobs = routeSpecKnobs(
      routed(declared("codex")),
      contract({ reasoning_mode: "persistent" }),
      "override-model",
      "xhigh",
    );
    expect(knobs).toMatchObject({ model: "model-a", effort: null, reasoningMode: "persistent" });
  });

  it("keep ordinary effort semantics without a mode", () => {
    const frozen = routeSpecKnobs(routed(declared("codex")), contract(), undefined, "xhigh");
    expect(frozen.effort).toBe("max");
    expect(frozen).not.toHaveProperty("reasoningMode");
    const hinted = routeSpecKnobs(
      routed(declared("codex")),
      contract({ routing_efforts: {} }),
      undefined,
      "xhigh",
    );
    expect(hinted.effort).toBe("xhigh");
  });

  it("refuse an adapter that does not declare the mode", () => {
    expect(() =>
      routeSpecKnobs(routed(undeclared("codex")), contract({ reasoning_mode: "persistent" })),
    ).toThrow(ReasoningModeUnsupportedError);
  });
});

describe("the routing refusal", () => {
  it("is a typed, non-retryable configuration error", () => {
    expect(() => assertReasoningModeDeclared(undefined, "persistent")).not.toThrow();
    expect(() => assertReasoningModeDeclared(undeclared("codex"), undefined)).not.toThrow();
    expect(() => assertReasoningModeDeclared(declared("codex"), "persistent")).not.toThrow();
    let caught: unknown;
    try {
      assertReasoningModeDeclared(undeclared("claude"), "persistent");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReasoningModeUnsupportedError);
    expect(caught).toBeInstanceOf(EffortPreferenceRejectedError);
    expect(caught).toMatchObject({ category: "config_error", retryable: false });
    expect(String((caught as Error).message)).toContain("not declared by harness claude");
    expect(routingFailureClassification(caught).category).toBe("config_error");
  });

  it("declares the mode on Codex alone among the shipped profiles checked here", () => {
    expect(CODEX_CAPABILITY_PROFILE.reasoning_modes).toEqual(["persistent"]);
    expect(CLAUDE_CAPABILITY_PROFILE.reasoning_modes).toBeUndefined();
  });
});

async function initRepo(): Promise<string> {
  const repo = tempDir("claudexor-reasoning-mode-");
  await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  await runCapture("git", ["-C", repo, "add", "-A"]);
  await runCapture("git", [
    "-C",
    repo,
    "-c",
    "user.email=t@t.dev",
    "-c",
    "user.name=t",
    "commit",
    "-m",
    "init",
  ]);
  return repo;
}

/** A read-only lane that records each spec it receives and answers once. */
function asker(modes: boolean, specs: HarnessRunSpec[], refuse = false): HarnessAdapter {
  return {
    id: "asker",
    ...(modes
      ? { capabilityProfile: HarnessCapabilityProfile.parse({ reasoning_modes: ["persistent"] }) }
      : {}),
    async discover() {
      return HarnessManifest.parse({
        id: "asker",
        display_name: "asker",
        kind: "local_cli",
        provider_family: "openai",
        capabilities: {
          plan: true,
          review: true,
          read_files: true,
          web_policy: "tools",
          known_models: ["model-a"],
        },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: "asker",
        status: "ok",
        enabled_intents: ["explain", "audit", "plan", "review"],
      });
    },
    async *run(spec): AsyncGenerator<HarnessEvent> {
      specs.push(spec);
      const ts = new Date().toISOString();
      const base = {
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
      } as const;
      if (refuse) {
        yield {
          type: "status",
          ...base,
          effort_resolution: {
            requested: "persistent",
            submitted: null,
            observed: null,
            observedSource: null,
            parameter: "model_reasoning_effort",
            resolution: "rejected",
            source: "live_probe",
            reason: "The model did not confirm Persistent",
          },
        };
        // The typed refusal is carried by the earlier status, not this cleanup error.
        throw new Error("cleanup could not be confirmed");
      }
      yield { type: "started", ...base };
      yield { type: "message", ...base, text: "4" };
      yield { type: "completed", ...base };
    },
  };
}

async function ask(
  modes: boolean,
  input: Partial<RunInput>,
  tier?: "max" | "persistent",
  refuse = false,
) {
  const repo = await initRepo();
  const configDir = tempDir("claudexor-reasoning-mode-config-");
  writeFileSync(
    join(configDir, "config.yaml"),
    JSON.stringify({
      harnesses: { asker: { effort: tier ? "max" : "high" } },
      ...(tier
        ? {
            routing: {
              goal: "quality",
              quality_tiers: { explain: [[{ harness: "asker", model: "model-a", effort: tier }]] },
            },
          }
        : {}),
    }),
  );
  const previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = configDir;
  const specs: HarnessRunSpec[] = [];
  try {
    const result = await new Orchestrator({
      registry: new Map([["asker", asker(modes, specs, refuse)]]),
      reviewers: [],
      quotaSnapshots: () => [],
    }).run({
      repoRoot: repo,
      prompt: "2+2?",
      mode: "ask",
      harnesses: ["asker"],
      model: "model-a",
      strictModel: true,
      ...input,
    });
    return { result, specs };
  } finally {
    if (previousConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previousConfigDir;
  }
}

describe("an Ask run", () => {
  it("hands a declaring lane the mode with no effort, while Settings effort reaches an ordinary run", async () => {
    const withMode = await ask(true, { reasoningMode: "persistent" });
    expect(withMode.result.lifecycle, withMode.result.summary).toBe("succeeded");
    expect(withMode.specs).toHaveLength(1);
    expect(withMode.specs[0]).toMatchObject({
      reasoning_mode: "persistent",
      model_hint: "model-a",
    });
    expect(withMode.specs[0]?.effort_hint ?? null).toBeNull();

    const ordinary = await ask(true, {});
    expect(ordinary.specs[0]?.effort_hint).toBe("high");
    expect(ordinary.specs[0]?.reasoning_mode).toBeUndefined();
  }, 30_000);

  it("refuses the mode on an undeclaring lane before any attempt, as a configuration error", async () => {
    const { result, specs } = await ask(false, { reasoningMode: "persistent" });
    expect(result.lifecycle).toBe("failed");
    expect(specs).toHaveLength(0);
    const failure = readFileSync(join(result.runDir, "final", "failure.yaml"), "utf8");
    expect(failure).toMatch(/^category: config_error$/m);
    expect(failure).toMatch(/^phase: routing$/m);
    expect(result.summary).toContain("reasoningMode=persistent is not declared by harness asker");
  }, 30_000);

  it.each([
    ["persistent", "persistent", true],
    ["persistent", "max", false],
    [undefined, "persistent", false],
    [undefined, "max", true],
  ] as const)(
    "matches requested mode %s only to its actual quality tier (%s)",
    async (mode, tier, matches) => {
      const { result, specs } = await ask(true, { reasoningMode: mode }, tier);
      expect(result.lifecycle, result.summary).toBe(matches ? "succeeded" : "failed");
      if (!matches) {
        expect(result.summary).toContain(
          "quality routing requires a comparable user-declared tier",
        );
        expect(specs).toHaveLength(0);
      } else {
        expect(specs).toHaveLength(1);
        expect(specs[0]?.reasoning_mode).toBe(mode);
        expect(specs[0]?.effort_hint ?? null).toBe(mode ? null : "max");
      }
    },
    30_000,
  );
});

it("records a Plan stream's exact-mode refusal as config_error, even if teardown throws", async () => {
  const { result, specs } = await ask(
    true,
    { mode: "plan", reasoningMode: "persistent" },
    undefined,
    true,
  );
  expect(specs).toHaveLength(1);
  expect(specs[0]?.reasoning_mode).toBe("persistent");
  expect(result.lifecycle).toBe("failed");
  expect(result.summary).toContain("The model did not confirm Persistent");
  const failure = readFileSync(join(result.runDir, "final", "failure.yaml"), "utf8");
  expect(failure).toMatch(/^category: config_error$/m);
  expect(failure).toMatch(/^phase: harness$/m);
  expect(failure).toContain("Check that the exact model and serving account");
}, 30_000);
