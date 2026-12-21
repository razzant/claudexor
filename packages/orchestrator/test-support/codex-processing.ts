import { expect, onTestFinished } from "vitest";
import { basename, join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { CredentialProfile, type HarnessEvent, type HarnessRunSpec } from "@claudexor/schema";
import { ArtifactStore } from "@claudexor/artifact-store";
import { clearCodexEffortCache, createCodexAdapter } from "../../harness-codex/src/index.js";
import { readModelListEfforts } from "../../harness-codex/src/effort-probe.js";
import { codexUsageRefusal } from "../../harness-codex/src/retry-signals.js";
import { Orchestrator, type RunInput } from "../src/orchestrator.js";

type Account = "first" | "second";

/** A pair of subscription accounts whose native settings, catalog and limits can change between runs. */
export function codexProcessingFixture() {
  const root = mkdtempSync(join(tmpdir(), "codex-processing-"));
  const homes = mkdtempSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "processing-homes-"));
  onTestFinished(() => {
    clearCodexEffortCache();
    rmSync(root, { recursive: true, force: true });
    rmSync(homes, { recursive: true, force: true });
  }, 0); // Synchronous cleanup (#376).
  const profiles = (["first", "second"] as const).map((id) => {
    mkdirSync(join(homes, id), { recursive: true });
    return CredentialProfile.parse({
      profile_id: id,
      harness_id: "codex",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: join(homes, id),
    });
  });
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      routing: { paid_fallback: "never" },
      credential_profiles: profiles,
      harnesses: { codex: { profile_policy: { limit_action: "rotate" } } },
    }),
  );
  const state = {
    tiers: { first: ["priority"], second: ["priority"] } as Record<Account, string[]>,
    exhausted: new Set<Account>(),
  };
  const configure = (id: Account, tier: string | undefined) => {
    rmSync(join(homes, id, "config.toml"), { force: true });
    if (tier) writeFileSync(join(homes, id, "config.toml"), `service_tier = "${tier}"\n`);
  };
  const launches: Array<{ args: string[]; spec: HarnessRunSpec }> = [];
  const adapter = createCodexAdapter({
    detectVersion: async () => "codex-cli 0.156.1",
    hasApiKey: () => false,
    codexApiKey: () => {
      throw new Error("subscription must not consult an API fallback");
    },
    resolveProfileSecret: () => {
      throw new Error("subscription must not read API secrets");
    },
    probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
    probeEfforts: async (_bin, env) =>
      readModelListEfforts([
        {
          id: "account-model",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          serviceTiers: (state.tiers[basename(env?.CODEX_HOME ?? "") as Account] ?? []).map(
            (id) => ({ id }),
          ),
        },
      ]),
    runCliHarness: async function* (options): AsyncGenerator<HarnessEvent> {
      launches.push({ args: options.args, spec: options.spec });
      const account = options.spec.credential_profile?.profile_id as Account;
      const raw = state.exhausted.has(account)
        ? [
            { type: "thread.started", thread_id: `native-${launches.length}` },
            { type: "turn.failed", error: { message: "usage limit reached" } },
          ]
        : [
            { type: "thread.started", thread_id: `native-${launches.length}` },
            {
              type: "item.completed",
              item: {
                type: "agent_message",
                text: JSON.stringify({
                  work_report: { state: "completed", required_inputs: [] },
                  output: "Finished",
                }),
              },
            },
            { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } },
          ];
      for (const item of raw) yield* options.parseEvent?.(item, options.spec.session_id) ?? [];
      yield {
        type: "completed",
        session_id: options.spec.session_id,
        ts: new Date().toISOString(),
        // The words above are a diagnostic; only this typed refusal rotates the account.
        ...(state.exhausted.has(account)
          ? { rate_limit: codexUsageRefusal("usage_limit_exceeded")! }
          : {}),
      };
    },
  });
  const orchestrator = new Orchestrator({
    registry: new Map([["codex", adapter]]),
    reviewers: [],
    quotaSnapshots: () =>
      profiles.map((profile) => ({
        subject: {
          harness: "codex",
          credential_route: "vendor_native" as const,
          subject_id: profile.profile_id,
          plan_label: "pro",
        },
        constraints: [],
        source: "codex_app_server",
        observed_at: new Date().toISOString(),
        freshness: "fresh" as const,
      })),
  });
  const store = new ArtifactStore(root);
  const run = async (extra: Partial<RunInput> = {}) => {
    // Each run probes the accounts afresh, as a new daemon command would.
    clearCodexEffortCache();
    const result = await orchestrator.run({
      repoRoot: root,
      workspaceKind: "directory",
      inPlace: true,
      mode: "agent",
      prompt: "Return a short answer",
      harnesses: ["codex"],
      review: false,
      models: { codex: "account-model" },
      effort: "high",
      authPreference: "subscription",
      paidBudget: { kind: "finite", maxUsd: 0 },
      web: "off",
      ...extra,
    });
    expect(result.lifecycle, result.summary).toBe("succeeded");
    return result;
  };
  return { store, state, configure, launches, run };
}
