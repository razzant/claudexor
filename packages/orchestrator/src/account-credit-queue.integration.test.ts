import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { shouldVerifyApiKey, type HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  HarnessManifest,
  RuntimeConcurrencyCaps,
  type HarnessEvent,
  type HarnessRunSpec,
  type Intent,
  type QuotaAdmissionSnapshot,
  type RunEvent,
} from "@claudexor/schema";
import { tempStoreRoot } from "./inrun-continuity.test-support.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";

const MODEL = "m1";
const FINGERPRINT = "fixture-c-owned-store";
const INTENTS: Intent[] = ["plan", "explain", "audit", "implement", "synthesize"];
const PLAN = "# Plan using recovered included usage\n\n## Open Questions\n- (none)";
type Harness = "codex" | "claude";
type Send = [
  harness: Harness,
  intent: Intent,
  profile: string | null,
  model: string | null,
  paid: boolean,
];

function quota(profile: "b" | "c", ratio = 1): QuotaAdmissionSnapshot {
  const now = Date.now();
  return {
    subject: {
      harness: "codex",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: profile,
    },
    source: "codex_app_server",
    freshness: "fresh",
    observed_at: new Date(now).toISOString(),
    constraints: [
      {
        id: "codex:primary",
        label: "Included",
        used_ratio: ratio,
        window_seconds: 3600,
        resets_at: new Date(now + 3_600_000).toISOString(),
        cooldown_until: null,
        applies_to_request_kinds: ["text"],
      },
    ],
  };
}

function fixture(options: {
  harnesses?: Harness[];
  parallel?: number;
  smoke?: Harness;
  dispatched?: (send: Send) => string | null | Promise<string | null>;
}) {
  const harnesses = options.harnesses ?? ["codex"];
  const repoRoot = tempStoreRoot();
  const storesRoot = tempStoreRoot();
  writeFileSync(join(repoRoot, "README.md"), "Fixture project\n");
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      routing: { paid_fallback: "allowed_within_cap" },
      runtime: { transient_retry: { max_retries: 0 } },
      credential_profiles: (harnesses.includes("claude")
        ? [
            ["codex", "b"],
            ["codex", "c"],
            ["claude", "a"],
          ]
        : [
            ["codex", "b"],
            ["codex", "c"],
          ]
      ).map(([harness, profile]) => ({
        harness_id: harness,
        profile_id: profile,
        display_name: profile,
        credential_kind: "config_dir_login",
        isolation_locator: join(storesRoot, `${harness}-${profile}`),
      })),
    }),
  );
  const snapshots = [quota("b"), quota("c")];
  const sends: Send[] = [];
  const events: RunEvent[] = [];
  const smokeDispatches: { harness: Harness; afterWorkSends: number; scoped: boolean }[] = [];
  function adapter(harness: Harness): HarnessAdapter {
    const keySource = harness === "codex" ? "provider_auth_file" : "api_key_env";
    return {
      id: harness,
      async discover() {
        return HarnessManifest.parse({
          id: harness,
          display_name: harness,
          kind: "local_cli",
          provider_family: harness === "codex" ? "openai" : "anthropic",
          capabilities: {
            plan: true,
            explain: true,
            audit: true,
            implement: true,
            synthesize: true,
            read_files: true,
            known_models: [MODEL],
          },
          auth_modes: ["local_session", "api_key"],
          access_profiles_supported: ["readonly", "workspace_write"],
        });
      },
      async doctor(spec) {
        // Simulate an absent default login plus a configured key, independently
        // of the ready named login below. Count only the synthetic paid smoke,
        // not discovery or a generation-free status probe.
        const apiKeyAvailable = options.smoke === harness;
        const nativeReady = !apiKeyAvailable;
        const preference =
          spec.authSource === "native_session"
            ? "subscription"
            : spec.authSource === keySource
              ? "api_key"
              : (spec.authPreference ?? "auto");
        const keyReady =
          spec.diagnosticGeneration !== "forbidden" &&
          (spec.authSource === undefined || spec.authSource === keySource) &&
          shouldVerifyApiKey({ preference, apiKeyAvailable, nativeReady });
        if (keyReady) {
          smokeDispatches.push({
            harness,
            afterWorkSends: sends.length,
            scoped: spec.fresh === true && spec.env !== undefined,
          });
        }
        return ConformanceReport.parse({
          harness_id: harness,
          status: nativeReady || keyReady ? "ok" : "degraded",
          enabled_intents: nativeReady || keyReady ? INTENTS : [],
          auth_sources: [
            {
              source: "native_session",
              availability: nativeReady ? "available" : "unavailable",
              verification: nativeReady ? "passed" : "not_run",
            },
            {
              source: keySource,
              availability: apiKeyAvailable ? "available" : "unavailable",
              verification: keyReady ? "passed" : "not_run",
            },
          ],
        });
      },
      async probeCredentialProfile(profile) {
        return {
          profile_id: profile.profile_id,
          harness_id: harness,
          availability: "available",
          verification: "passed",
          verification_source: "vendor",
          last_verified_at: new Date().toISOString(),
        };
      },
      async models() {
        return [{ id: MODEL, label: null, context_window: null, routes: null }];
      },
      async *run(spec: HarnessRunSpec) {
        const profile = spec.credential_profile?.profile_id ?? null;
        const admit = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string, model: string | null) => void) | undefined;
        if (admit) admit(FINGERPRINT, spec.model_hint ?? null);
        else (spec.extra["markPhysicalDispatchStarted"] as () => void)();
        const send: Send = [harness, spec.intent, profile, spec.model_hint ?? null, Boolean(admit)];
        sends.push(send);
        const emit = (event: Partial<HarnessEvent>) =>
          ({
            session_id: spec.session_id,
            ts: new Date().toISOString(),
            credential_route: "vendor_native",
            credential_profile_id: profile,
            ...event,
          }) as HarnessEvent;
        yield emit({ type: "started" });
        const answer = options.dispatched ? await options.dispatched(send) : PLAN;
        if (answer === null) {
          yield emit({ type: "error", error: "Fixture planner failed without a plan" });
        } else {
          if (spec.intent === "implement") writeFileSync(join(spec.cwd, "result.txt"), answer);
          yield emit({
            type: "message",
            text: answer,
            final: true,
            payload: { final_source: "result" },
          });
        }
        yield emit({ type: "completed" });
      },
    };
  }
  const orch = new Orchestrator({
    registry: new Map(harnesses.map((id) => [id, adapter(id)])),
    reviewers: [],
    quotaSnapshots: () => snapshots,
    runtimeConcurrencyCaps: RuntimeConcurrencyCaps.parse({
      max_parallel_candidates: options.parallel,
    }),
    accountCreditHarnesses: ["codex"],
    accountCredits: (profile, model, _config, fingerprint) =>
      profile.harness_id === "codex" &&
      profile.profile_id === "c" &&
      model === MODEL &&
      (fingerprint === undefined || fingerprint === FINGERPRINT)
        ? { client: "fixture", harnessId: "codex", profileId: "c", payerId: "payer-c" }
        : undefined,
  });
  return {
    sends,
    events,
    smokeDispatches,
    recoverB: () => {
      snapshots[0] = quota("b", 0.25);
    },
    run: (input: Pick<RunInput, "mode"> & Partial<RunInput>) =>
      orch.run({
        repoRoot,
        workspaceKind: "directory",
        prompt: "Plan and report on the fixture project.",
        harnesses,
        models: { codex: MODEL, ...(harnesses.includes("claude") ? { claude: MODEL } : {}) },
        paidBudget: { kind: "unlimited" },
        authPreference: "auto",
        web: "off",
        ...input,
        onEvent: (event) => events.push(event),
      }),
  };
}

it.each([false, true])(
  "re-admits the fifth Deep Scan scout (strict pin: %s)",
  async (pinned) => {
    let started = 0;
    let release!: () => void;
    const firstWave = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture({
      async dispatched([, intent]) {
        if (intent === "synthesize") return "Combined scout evidence";
        const scout = ++started;
        if (scout === 4) {
          f.recoverB();
          release();
        }
        if (scout <= 4) await firstWave;
        return `Scout evidence ${scout}`;
      },
    });
    // If the first wave does not reach the fake transport, release any waiting
    // peer with a clear failure instead of hanging the whole test file.
    const bailout = setTimeout(release, 10_000);
    try {
      const result = await f.run({
        mode: "ask",
        deepScan: true,
        n: 5,
        ...(pinned ? { credentialProfileId: "c" } : {}),
      });
      expect(
        f.sends.filter(([, intent]) => intent === "audit"),
        result.summary,
      ).toEqual([
        ...Array.from({ length: 4 }, () => ["codex", "audit", "c", MODEL, true]),
        ["codex", "audit", pinned ? "c" : "b", MODEL, pinned],
      ]);
    } finally {
      clearTimeout(bailout);
    }
  },
  20_000,
);

it("re-admits the queued Best-of candidate after the first physical send", async () => {
  const f = fixture({
    parallel: 1,
    dispatched() {
      if (f.sends.length === 1) f.recoverB();
      return "Candidate output";
    },
  });
  const result = await f.run({
    mode: "agent",
    n: 2,
    inPlace: false,
    review: true,
    synthesis: "never",
  });
  expect(f.sends, result.summary).toEqual([
    ["codex", "implement", "c", MODEL, true],
    ["codex", "implement", "b", MODEL, false],
  ]);
});

it("re-admits the serial Plan fallback after its first planner fails", async () => {
  const f = fixture({
    harnesses: ["claude", "codex"],
    dispatched([harness]) {
      if (harness === "codex") return PLAN;
      f.recoverB();
      return null;
    },
  });
  const result = await f.run({ mode: "plan", primaryHarness: "claude" });
  expect(f.sends, result.summary).toEqual([
    ["claude", "plan", "a", MODEL, false],
    ["codex", "plan", "b", MODEL, false],
  ]);
  expect(f.events).toContainEqual(
    expect.objectContaining({
      type: "route.fallback.started",
      payload: expect.objectContaining({ from_harness: "claude", to_harness: "codex" }),
    }),
  );
  expect(result.lifecycle).toBe("succeeded");
  expect(readFileSync(join(result.runDir, "final", "plan.md"), "utf8")).toContain(PLAN);
});

it.each(["codex", "claude"] as const)(
  "adds no paid doctor smoke after Council drafts (%s synthesizer)",
  async (primary) => {
    const f = fixture({
      harnesses: primary === "codex" ? ["codex"] : ["claude", "codex"],
      smoke: primary,
      dispatched([, intent]) {
        if (intent === "plan") f.recoverB();
        return intent === "synthesize" ? PLAN : "# Original Council draft";
      },
    });
    const result = await f.run({ mode: "plan", council: true, n: 2, primaryHarness: primary });
    expect(f.smokeDispatches).toContainEqual({ harness: primary, afterWorkSends: 0, scoped: true });
    expect(f.smokeDispatches.filter(({ afterWorkSends }) => afterWorkSends > 0)).toEqual([]);
    expect(f.sends.filter(([, intent]) => intent === "plan")).toHaveLength(
      primary === "codex" ? 1 : 2,
    );
    expect(f.sends.at(-1), result.summary).toEqual([
      primary,
      "synthesize",
      primary === "codex" ? "b" : "a",
      MODEL,
      false,
    ]);
    expect(result.lifecycle).toBe("succeeded");
  },
);
