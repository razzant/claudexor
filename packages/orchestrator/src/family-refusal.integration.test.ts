import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import {
  ModelFamilyUnresolvedError,
  assertFamilyEffortPlaceable,
  selectModelFamilyVariant,
  type HarnessAdapter,
} from "@claudexor/core";
import { ConformanceReport, HarnessManifest, isModelFamilySelector } from "@claudexor/schema";
import type { ReviewerSpec } from "@claudexor/review";
import { Orchestrator } from "./orchestrator.js";

/**
 * A `family/<key>` lane that its own spawn gate refuses (`model_selection_required`)
 * ends that lane: neither the same harness's `fallback_model` nor the next harness
 * stands in for the chosen family. An ordinary runtime failure of a native id
 * keeps the configured same-harness retry (negative control).
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "family-refusal-"));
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
        provider_family: id === "carrier" ? "cursor" : "local",
        capabilities: {
          implement: true,
          repair: true,
          plan: true,
          read_files: true,
          explain: true,
          audit: true,
          known_models: ["composer-2", "grok-4.7-high"],
          model_inventory_absence: "advisory",
          effort_levels: [],
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write"],
      }),
    doctor: async () =>
      ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["implement", "repair", "plan", "explain", "audit"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      }),
  };
}

it.each([
  { mode: "ask", model: "family/grok-4.7", refused: true },
  { mode: "plan", model: "family/grok-4.7", refused: true },
  { mode: "ask", model: "grok-4.7-high", refused: false },
] as const)(
  "$mode with $model: a family refusal sends nothing else; a native failure keeps fallback_model",
  async ({ mode, model, refused }) => {
    const root = repo();
    writeFileSync(
      join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
      JSON.stringify({ harnesses: { carrier: { fallback_model: "composer-2" } } }),
    );
    const sent: Array<{ harness: string; model: string | null }> = [];
    const carrier: HarnessAdapter = {
      ...ready("carrier"),
      effortParameter: "--model",
      // An unreadable/empty account list at every preparation: routing defers
      // the selector, and the lane's own spawn gate refuses it before any spawn.
      prepareProcessing: async (spec) => {
        if (isModelFamilySelector(spec.model))
          throw new ModelFamilyUnresolvedError(
            `model family selector "${spec.model}" was refused before the task was sent: the account listed no models`,
          );
        return {
          model: spec.model,
          receipt: {
            requested: null,
            submitted: null,
            submittedNative: spec.model,
            observed: "unknown",
            observedNative: [],
            reason: null,
            source: "fixture",
          },
          costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
        };
      },
      async *run(spec) {
        sent.push({ harness: "carrier", model: spec.model_hint });
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "started" };
        if (spec.model_hint === "grok-4.7-high") {
          yield { ...common, type: "error", error: "fixture transport failure" };
          yield { ...common, type: "completed" };
          return;
        }
        yield { ...common, type: "message", text: "Fixture finished", final: true };
        yield { ...common, type: "completed" };
      },
    };
    const sibling: HarnessAdapter = {
      ...ready("sibling"),
      async *run(spec) {
        sent.push({ harness: "sibling", model: spec.model_hint });
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "message", text: "sibling answer", final: true };
        yield { ...common, type: "completed" };
      },
    };
    const events: string[] = [];
    const result = await new Orchestrator({
      registry: new Map([
        ["carrier", carrier],
        ["sibling", sibling],
      ]),
      reviewers: [],
    }).run({
      repoRoot: root,
      mode,
      prompt: "fixture",
      harnesses: ["carrier", "sibling"],
      models: { carrier: model },
      effort: "high",
      authPreference: "subscription",
      review: false,
      web: "off",
      onEvent: (event) => events.push(event.type),
    });
    if (refused) {
      // Zero native invocations: not the fallback model, not the next harness.
      expect(sent, result.summary).toEqual([]);
      expect(events.filter((type) => /route\.fallback/.test(type))).toEqual([]);
      expect(result.lifecycle, result.summary).toBe("failed");
      const failure = new ArtifactStore(root).readYaml(
        join(result.runDir, "final", "failure.yaml"),
      );
      expect(JSON.stringify(failure)).toContain("model_selection_required");
    } else {
      expect(sent.slice(0, 2), result.summary).toEqual([
        { harness: "carrier", model: "grok-4.7-high" },
        { harness: "carrier", model: "composer-2" },
      ]);
      expect(events).toContain("route.fallback.started");
    }
  },
);

it.each([{ attempts: 3, review: false }, { untilClean: true }] as const)(
  "convergence %o ends on the lane's typed family refusal: one attempt, no sibling, code kept",
  async (strategy) => {
    const root = repo();
    const familyPreparations: string[] = [];
    const sent: string[] = [];
    const carrier: HarnessAdapter = {
      ...ready("carrier"),
      effortParameter: "--model",
      prepareProcessing: async (spec) => {
        familyPreparations.push(String(spec.model));
        throw new ModelFamilyUnresolvedError(
          `model family selector "${spec.model}" was refused before the task was sent: the account listed no models`,
        );
      },
      async *run(spec) {
        sent.push(`carrier:${spec.model_hint}`);
        yield { session_id: spec.session_id, ts: new Date().toISOString(), type: "completed" };
      },
    };
    const sibling: HarnessAdapter = {
      ...ready("sibling"),
      async *run(spec) {
        sent.push(`sibling:${spec.model_hint}`);
        yield { session_id: spec.session_id, ts: new Date().toISOString(), type: "completed" };
      },
    };
    // Two reading reviewer families so `untilClean` is admissible; never reached.
    const reviewer = (id: string, providerFamily: "openai" | "anthropic"): ReviewerSpec => ({
      providerFamily,
      requestedModel: null,
      adapter: {
        id,
        discover: async () =>
          HarnessManifest.parse({
            id,
            display_name: id,
            kind: "local_cli",
            provider_family: providerFamily,
            access_profiles_supported: ["readonly"],
            capabilities: { review: true, read_files: true },
          }),
        doctor: async () =>
          ConformanceReport.parse({ harness_id: id, status: "ok", enabled_intents: ["review"] }),
        async *run(spec) {
          sent.push(`${id}:review`);
          yield { session_id: spec.session_id, ts: new Date().toISOString(), type: "completed" };
        },
      },
    });
    const result = await new Orchestrator({
      registry: new Map([
        ["carrier", carrier],
        ["sibling", sibling],
      ]),
      reviewers: [reviewer("review-a", "openai"), reviewer("review-b", "anthropic")],
    }).run({
      repoRoot: root,
      mode: "agent",
      prompt: "fixture",
      harnesses: ["carrier", "sibling"],
      primaryHarness: "carrier",
      models: { carrier: "family/grok-4.7" },
      effort: "high",
      authPreference: "subscription",
      web: "off",
      ...strategy,
    });
    expect(sent, result.summary).toEqual([]);
    expect(result.lifecycle, result.summary).toBe("failed");
    // Routing's estimate and the single attempt's own spawn gate; no further attempt.
    expect(familyPreparations.length, JSON.stringify(familyPreparations)).toBeLessThanOrEqual(2);
    const failure = new ArtifactStore(root).readYaml(join(result.runDir, "final", "failure.yaml"));
    expect(JSON.stringify(failure)).toContain("model_selection_required");
  },
);

it.each([
  { model: "family/", malformed: true },
  { model: "family/grok 4.7", malformed: true },
  { model: " family/ ", malformed: true },
  { model: "family/grok-4.7", malformed: false },
  { model: "grok-4.7-high", malformed: false },
] as const)(
  "preflight of $model: a selector its grammar refuses is typed before any list is read",
  async ({ model, malformed }) => {
    const root = repo();
    let listReads = 0;
    const sent: string[] = [];
    const listed = ["grok-4.7-low", "grok-4.7-high"];
    const carrier: HarnessAdapter = {
      ...ready("carrier"),
      effortParameter: "--model",
      models: async () => {
        listReads += 1;
        return listed.map((id) => ({ id, label: null, origin: "live" }) as never);
      },
      // The Cursor/Antigravity order: an account-independent refusal before the read.
      prepareProcessing: async (spec) => {
        if (isModelFamilySelector(spec.model)) assertFamilyEffortPlaceable(spec.model, spec.effort);
        listReads += 1;
        const rows = listed.map((id) => ({ id, label: null, origin: "live" }) as never);
        const level = isModelFamilySelector(spec.model)
          ? selectModelFamilyVariant(spec.effort, spec.model, rows)
          : { model: spec.model, effort: undefined };
        return {
          model: level.model,
          receipt: {
            requested: null,
            submitted: null,
            submittedNative: level.model,
            observed: "unknown",
            observedNative: [],
            reason: null,
            source: "fixture",
          },
          costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
          ...(level.effort ? { effort: level.effort } : {}),
        };
      },
      async *run(spec) {
        sent.push(String(spec.processing?.submittedNative ?? spec.model_hint));
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "message", text: "done", final: true };
        yield { ...common, type: "completed" };
      },
    };
    const result = await new Orchestrator({
      registry: new Map([["carrier", carrier]]),
      reviewers: [],
    }).run({
      repoRoot: root,
      mode: "ask",
      prompt: "fixture",
      harnesses: ["carrier"],
      models: { carrier: model },
      effort: "high",
      authPreference: "subscription",
      review: false,
      web: "off",
    });
    if (malformed) {
      expect(listReads).toBe(0);
      expect(sent).toEqual([]);
      expect(result.lifecycle).toBe("failed");
      const failure = new ArtifactStore(root).readYaml(
        join(result.runDir, "final", "failure.yaml"),
      );
      expect(failure).toMatchObject({ code: "model_selection_required" });
    } else {
      // Controls: a well-formed family and a native id are read and served as before.
      expect(listReads).toBeGreaterThan(0);
      expect(result.lifecycle, result.summary).toBe("succeeded");
      expect(sent).toEqual(["grok-4.7-high"]);
    }
  },
);
