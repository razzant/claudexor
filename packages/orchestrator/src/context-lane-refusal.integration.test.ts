import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  HarnessManifest,
  RoutePoolDegradedPayload,
  type RunEvent,
} from "@claudexor/schema";
import { prepareCursorProcessing } from "../../harness-cursor/src/processing.js";
import { Orchestrator } from "./orchestrator.js";

/**
 * A `context/` selector that the run's effort contradicts ends only its own
 * lane in Auto: omitted before account-specific processing preparation and
 * before anything is sent, with the typed cause in the pool's disclosure, while
 * another lane answers.
 * The same lane chosen explicitly is refused (`model_selection_required`) and
 * nothing stands in for it.
 */
const SELECTOR = "context/1m/gemini-4-neon-xhigh";
const NATIVE = "gemini-4-neon[context=1m,reasoning_effort=xhigh]";
const LEGACY = "gemini-4-neon-xhigh";
const OTHER_NATIVE = "gemini-4-neon[reasoning_effort=xhigh,context=1m]";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "context-lane-refusal-"));
  roots.push(root);
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "f"],
    { cwd: root, stdio: "pipe" },
  );
  return root;
}

function ready(id: string): Pick<HarnessAdapter, "id" | "discover" | "doctor"> {
  return {
    id,
    discover: async () =>
      HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: id === "cursor" ? "cursor" : "local",
        capabilities: {
          implement: true,
          plan: true,
          read_files: true,
          explain: true,
          effort_levels: [],
          model_inventory_absence: "advisory",
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write"],
      }),
    doctor: async () =>
      ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["plan", "explain", "implement"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      }),
  };
}

it.each(["implicit", "explicit", "Auto override"] as const)(
  "%s pool: the run's effort contradicts a context selector",
  async (pool) => {
    const root = repo();
    const emptyAuto = pool === "Auto override";
    const effort = emptyAuto ? "low" : "high";
    writeFileSync(
      join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
      JSON.stringify(
        emptyAuto
          ? { routing: { eligible_harnesses: ["cursor"] } }
          : { harnesses: { cursor: { default_model: SELECTOR } } },
      ),
    );
    const prepared: string[] = [];
    const sent: string[] = [];
    const carrier: HarnessAdapter = {
      ...ready("cursor"),
      effortParameter: "--model",
      // Its presence declares that this adapter expands context selectors.
      modelContexts: async () => [],
      prepareProcessing: async (spec) => {
        prepared.push(String(spec.model));
        const { preference, model, allowPaid, effort } = spec;
        return prepareCursorProcessing(preference, model, [], allowPaid, effort);
      },
      async *run(spec) {
        sent.push(`cursor:${spec.model_hint}`);
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "message", text: "carrier answer", final: true };
        yield { ...common, type: "completed" };
      },
    };
    const sibling: HarnessAdapter = {
      ...ready("sibling"),
      async *run(spec) {
        sent.push("sibling");
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "message", text: "sibling answer", final: true };
        yield { ...common, type: "completed" };
      },
    };
    const events: RunEvent[] = [];
    const result = await new Orchestrator({
      registry: new Map([
        ["cursor", carrier],
        ["sibling", sibling],
      ]),
      reviewers: [],
    }).run({
      repoRoot: root,
      mode: "ask",
      prompt: "fixture",
      ...(pool === "explicit" ? { harnesses: ["cursor", "sibling"] } : {}),
      ...(emptyAuto ? { harnesses: [], models: { cursor: SELECTOR } } : {}),
      effort,
      authPreference: "subscription",
      review: false,
      web: "off",
      onEvent: (event) => events.push(event),
    });
    // Doctor/readiness can run; no refused selector is prepared for processing or sent.
    expect(prepared).toEqual([]);
    if (pool !== "explicit") {
      expect(result.lifecycle, result.summary).toBe("succeeded");
      expect(sent).toEqual(["sibling"]);
      const degraded = RoutePoolDegradedPayload.parse(
        events.find((event) => event.type === "route.pool.degraded")?.payload,
      );
      expect(degraded.dropped_lanes).toEqual([
        expect.objectContaining({
          harness_id: "cursor",
          stage: "model",
          detail: expect.stringContaining(
            `model context selector "${SELECTOR}" was refused before the task was sent: effort "${effort}" contradicts the level "xhigh"`,
          ),
        }),
      ]);
    } else {
      expect(sent).toEqual([]);
      expect(result.lifecycle, result.summary).toBe("failed");
      const failure = new ArtifactStore(root).readYaml(
        join(result.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({ code: "model_selection_required" });
    }
  },
);

it.each([
  [SELECTOR, "when_unavailable", 0, false],
  [NATIVE, "when_unavailable", 0, false],
  [SELECTOR, "never", 1, false],
  [NATIVE, "never", 1, false],
  [SELECTOR, "when_unavailable", 1, true],
  [NATIVE, "when_unavailable", 1, true],
  [LEGACY, "never", 0, true],
  [OTHER_NATIVE, "never", 0, true],
] as const)(
  "Agent model %s at paid_fallback %s and $%s: dispatch=%s",
  async (model, policy, cap, allowDispatch) => {
    const root = repo();
    const context = model === SELECTOR || model === NATIVE;
    writeFileSync(
      join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
      JSON.stringify({
        routing: { paid_fallback: policy },
        // A previously saved native ID or vendor extension keeps its old behavior.
        ...(!context ? { harnesses: { cursor: { default_model: model } } } : {}),
      }),
    );
    const sent: Array<{ requested: string | null; native: string | null }> = [];
    const adapter: HarnessAdapter = {
      ...ready("cursor"),
      effortParameter: "--model",
      modelContexts: async () => [],
      prepareProcessing: async ({ preference, model, allowPaid, effort }) =>
        prepareCursorProcessing(preference, model, [], allowPaid, effort),
      async *run(spec) {
        sent.push({
          requested: spec.model_hint,
          native: spec.processing?.submittedNative ?? null,
        });
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "started", credential_route: "vendor_native" };
        yield { ...common, type: "message", text: "fixture answer", final: true };
        // Let the permitted unknown-price case settle on a receipt instead of
        // relying on an absence of usage to complete a finite-budget run.
        if (context)
          yield {
            ...common,
            type: "usage",
            usage: { cost_usd: 0.01, cost_basis: { kind: "cash", source: "fixture.debit" } },
          };
        yield { ...common, type: "completed" };
      },
    };
    const result = await new Orchestrator({
      registry: new Map([["cursor", adapter]]),
      reviewers: [],
    }).run({
      repoRoot: root,
      mode: "agent",
      prompt: "fixture",
      harnesses: ["cursor"],
      ...(context ? { models: { cursor: model } } : {}),
      authPreference: "subscription",
      paidBudget: { kind: "finite", maxUsd: cap },
      inPlace: true,
      review: false,
      web: "off",
    });
    expect(sent, result.summary).toEqual(
      allowDispatch ? [{ requested: model, native: context ? NATIVE : model }] : [],
    );
    if (!allowDispatch) expect(result.lifecycle, result.summary).toBe("failed");
  },
);
