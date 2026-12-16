import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { HarnessAdapter } from "@claudexor/core";
import { ConformanceReport, CredentialProfile, HarnessManifest } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { tempStoreRoot } from "./inrun-continuity.test-support.js";
import { Orchestrator } from "./orchestrator.js";

describe("native credit precedence with a harness-scoped model map", () => {
  it.each([
    ["no primary, verified ordinary alternative", null, undefined, "vendor", "claude"],
    [
      "no primary, only local-store proof on the alternative",
      null,
      undefined,
      "local_store",
      "codex",
    ],
    ["configured primary", "codex", undefined, "vendor", "codex"],
    ["explicit primary", null, "codex", "vendor", "codex"],
  ] as const)(
    "keeps when_unavailable semantics with %s",
    async (_, saved, explicit, proof, expected) => {
      const store = tempStoreRoot();
      const sent: Array<{ harness: string; model: string | null; credit: boolean }> = [];
      const adapters = ["codex", "claude"].map((id): HarnessAdapter => ({
        id,
        async discover() {
          return HarnessManifest.parse({
            id,
            display_name: id,
            kind: "local_cli",
            provider_family: "local",
            capabilities: { explain: true, read_files: true, known_models: [`fixture-${id}`] },
            auth_modes: ["local_session"],
            access_profiles_supported: ["readonly"],
          });
        },
        async doctor() {
          return ConformanceReport.parse({
            harness_id: id,
            status: "ok",
            enabled_intents: ["explain"],
            auth_sources: [
              { source: "native_session", availability: "available", verification: "passed" },
            ],
          });
        },
        async probeCredentialProfile(profile) {
          return {
            profile_id: profile.profile_id,
            harness_id: id,
            availability: "available",
            verification: "passed",
            // A named row cannot borrow the default-store doctor's vendor proof.
            verification_source: id === "claude" ? proof : "vendor",
            last_verified_at: new Date().toISOString(),
          };
        },
        async *run(spec) {
          const credit = spec.extra["beforeAccountCreditSend"] as
            ((fingerprint: string) => void) | undefined;
          credit?.("owned-fixture-store");
          sent.push({ harness: id, model: spec.model_hint ?? null, credit: Boolean(credit) });
          const event = { session_id: spec.session_id, ts: new Date().toISOString() };
          yield { ...event, type: "started", credential_route: "vendor_native" };
          yield {
            ...event,
            type: "message",
            text: "Answered by the selected account.",
            final: true,
          };
          yield { ...event, type: "completed" };
        },
      }));
      writeFileSync(
        join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
        JSON.stringify({
          credential_profiles: adapters.map(({ id }) =>
            CredentialProfile.parse({
              profile_id: `${id}-work`,
              harness_id: id,
              display_name: id,
              credential_kind: "config_dir_login",
              isolation_locator: join(store, id),
            }),
          ),
          routing: { goal: "auto", paid_fallback: "when_unavailable", primary_harness: saved },
          harnesses: { claude: { default_model: "fixture-claude" } },
        }),
      );
      const now = Date.now();
      const result = await new Orchestrator({
        registry: new Map(adapters.map((adapter) => [adapter.id, adapter])),
        accountCredits: (profile, model, _config, fingerprint) =>
          profile.profile_id === "codex-work" &&
          model === "fixture-codex" &&
          (fingerprint === undefined || fingerprint === "owned-fixture-store")
            ? {
                client: "fixture",
                harnessId: "codex",
                profileId: profile.profile_id,
                payerId: "payer",
              }
            : undefined,
        quotaSnapshots: () => [
          {
            subject: {
              harness: "codex",
              subject_id: "codex-work",
              credential_route: "vendor_native",
              plan_label: null,
            },
            source: "codex_app_server",
            observed_at: new Date(now).toISOString(),
            freshness: "fresh",
            constraints: [
              {
                id: "codex:primary",
                label: "Included",
                used_ratio: 1,
                resets_at: new Date(now + 3_600_000).toISOString(),
                window_seconds: 3_600,
                cooldown_until: null,
                applies_to_request_kinds: ["text"],
              },
            ],
          },
        ],
      }).run({
        repoRoot: noProjectRepoRoot(),
        mode: "ask",
        prompt: "Use the selected route",
        models: { codex: "fixture-codex" },
        primaryHarness: explicit,
        paidBudget: { kind: "unlimited" },
        web: "off",
      });
      expect(result.lifecycle).toBe("succeeded");
      expect(sent).toEqual([
        { harness: expected, model: `fixture-${expected}`, credit: expected === "codex" },
      ]);
      expect(
        parse(readFileSync(join(result.runDir, "final", "telemetry.yaml"), "utf8")),
      ).toMatchObject({
        routing_rationale: {
          entries: expect.arrayContaining([
            {
              harness_id: "codex",
              billing_knowledge: "metered",
              incremental_cost_usd: null,
              eligible: expected === "codex",
            },
            {
              harness_id: "claude",
              billing_knowledge: proof === "vendor" ? "subscription_entitlement" : "unknown",
              incremental_cost_usd: null,
              eligible: true,
            },
          ]),
        },
      });
    },
  );
});
