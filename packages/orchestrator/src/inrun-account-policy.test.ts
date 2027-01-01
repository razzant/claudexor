/**
 * The owner's rules for single accounts (INV-135) inside a run, through the real orchestrator
 * and an offline fake harness: who takes the work over after a limit. The rules themselves are
 * covered in account-policy.test.ts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  CredentialProfile,
  CredentialProfileStatus,
  CredentialUnusableObservation,
  type AccountPolicyFact,
  type QuotaSnapshot,
} from "@claudexor/schema";
import {
  claudeProcessingCost,
  prepareClaudeProcessing,
} from "../../harness-claude/src/processing.js";
import { poolExhaustionCandidates } from "./account-admission-refusal.js";
import { AccountRules, heldByRule } from "./account-policy.js";
import { credentialPoolExhausted } from "./credential-cooldown.js";
import { rotationExhaustionCandidates } from "./rotation-exhaustion.js";
import {
  fileStoreContinuity,
  limit,
  run,
  saveAccountRules,
  tempStoreRoot,
} from "./inrun-continuity.test-support.js";

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const weekSnapshot = (profileId: string, hours: number, used = 0.2): QuotaSnapshot => ({
  subject: {
    harness: "claude",
    credential_route: "vendor_native",
    plan_label: null,
    subject_id: profileId,
  },
  source: "claude_oauth_usage",
  observed_at: new Date().toISOString(),
  freshness: "fresh",
  constraints: [
    {
      id: "seven_day",
      label: "seven_day",
      used_ratio: used,
      window_seconds: 604_800,
      resets_at: inHours(hours),
      cooldown_until: null,
    },
  ],
});

it.each([
  ["manual_only", "manual only; pin it to use it"],
  ["extra_usage_enabled", "paid extra usage is on; pin it to use it"],
] as const)(
  "keeps %s in admission and rotation but never suggests pinning a full reserve",
  (rejected, pin) => {
    const profile = CredentialProfile.parse({
      profile_id: "a",
      display_name: "a",
      harness_id: "claude",
      credential_kind: "config_dir_login",
      isolation_locator: "/tmp/claudexor-test/claude-a",
    });
    const facts = [{ harness_id: "claude", profile_id: "a", extra_usage_enabled: true }];
    const reason = "vendor_limit_rejected";
    const spent = weekSnapshot("a", 1, 1);
    for (const full of [false, true]) {
      const snapshots = full ? [spent] : [];
      const common = {
        harnessId: "claude",
        registry: [profile],
        snapshots,
        policy: {
          rotation_eligible: [],
          limit_action: "rotate" as const,
          headroom_threshold: 1,
          skip_extra_usage: true as const,
          accounts: {
            a: {
              ...(rejected === "manual_only" ? { role: "manual" as const } : {}),
              ...(full ? { weekly_keep_percent: 100 } : {}),
            },
          },
        },
      };
      const rules = new AccountRules({ ...common, facts });
      const readyProfileIds = new Set<string>();
      const admission = poolExhaustionCandidates(
        {
          ...common,
          quota: { snapshots, absences: [], accountFacts: facts },
          unusable: [],
          probe: undefined,
          pinnedProfile: null,
          boundProfileId: null,
          threadId: null,
          model: null,
          defaultRoute: "local_session",
          nativeCredentialsDisabled: false,
          authPreference: "auto",
          notePoolApiKeyRoute() {},
          emit() {},
        },
        readyProfileIds,
        [],
      );
      const rotate = (current: CredentialProfile | null) =>
        rotationExhaustionCandidates({ ...common, current, rules, readyProfileIds, reason });
      const held = full ? "100% weekly reserve prevents new work" : pin;
      expect.soft(heldByRule(rules.of("a"), null)).toBe(held);
      for (const candidates of [admission, rotate(null)]) {
        expect.soft(candidates).toMatchObject([{ rejected, held }]);
      }
      if (full) {
        const candidates = rotate(profile);
        expect(
          credentialPoolExhausted({
            harnessId: "claude",
            profileId: "a",
            candidates,
            reason,
            subjectLimit: { resets_at: inHours(2) },
          }),
        ).toMatchObject({
          resetsAt: null,
          problem: {
            context: { poolCauses: [], heldAccounts: [{ credentialProfileId: "a", reason: held }] },
          },
        });
      }
    }
  },
);

it.each(["b", "c"])("fallback keeps B's selected login when %s signs in", async (changed) => {
  let selected = false;
  const result = await run({
    mode: "ask",
    harnessId: "claude",
    profiles: ["a", "b"],
    root: tempStoreRoot(),
    storeRoot: tempStoreRoot(),
    limitAction: "fail",
    maxRetries: 0,
    harnessSettings: { fallback_model: "m2" },
    capabilities: { known_models: ["m1", "m2"] },
    models: async () =>
      ["m1", "m2"].map((id) => ({ id, label: null, context_window: null, routes: null })),
    deps: {
      preProgressRefusals: {
        live: () => [],
        generation: () => Number(selected),
        bindingGeneration: (_h, id) => Number(selected && id === changed),
        record() {},
        clear() {},
      },
    },
    continuity: fileStoreContinuity({
      async resumeBlocked(sessionId) {
        // The original choice was A. Only the fallback takes B's session.
        selected = sessionId === "stored-b";
        return null;
      },
    }),
    input: {
      workspaceKind: "directory",
      strictModel: false,
      threadId: "thread-fallback",
      resumeSessions: { claude: { sessionId: "stored-b", profileId: "b" } },
    },
    script: function* ({ model, emit }) {
      if (model === "m1") {
        saveAccountRules("claude", { a: { role: "manual" } });
        yield emit({ type: "error", error: "fixture failure" });
        yield emit({ type: "completed", payload: { exit_code: 1 } });
        return;
      }
      yield emit({ type: "message", final: true, text: "done" });
      yield emit({ type: "completed" });
    },
  });
  expect(selected).toBe(true);
  expect(result.spawns.map(({ profile }) => profile)).toEqual(changed === "b" ? ["a"] : ["a", "b"]);
  expect(result.result.lifecycle).toBe(changed === "b" ? "failed" : "succeeded");
});

it("spends one attempt on two logins of one proven allowance, whichever hop meets them", async () => {
  const attempts = async (facts: AccountPolicyFact[]) => {
    const o = await run({
      mode: "ask",
      profiles: ["a", "b", "c"],
      // The other login of a's allowance is allowed to take over, after c.
      rotationEligible: ["a", "c", "b"],
      deps: { accountFacts: () => facts },
      script: function* ({ profile, emit }) {
        yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
        yield* limit(emit);
      },
    });
    const { payload } = o.events.findLast((e) => e.type === "route.profile.rotation_exhausted")!;
    return {
      spawned: o.spawns.map((spawn) => spawn.profile),
      passedOver: (payload["candidates"] as Array<Record<string, unknown>>).map(
        (row) => `${row["profile_id"]}: ${row["rejected"]}`,
      ),
    };
  };
  expect(await attempts([])).toEqual({
    spawned: ["a", "c", "b"],
    passedOver: ["a: already_tried", "b: current", "c: already_tried"],
  });
  const shared = ["a", "b"].map((profile_id) => ({
    harness_id: "fake",
    profile_id,
    shared_key: "one-workspace",
  }));
  expect(await attempts(shared)).toEqual({
    spawned: ["a", "c"],
    passedOver: ["a: already_tried", "b: shared_limit", "c: current"],
  });
});

it("hands work over by the rules saved at that moment, not by those the run began with", async () => {
  /** The accounts that worked, when these rules were saved while the first one did. */
  const worked = async (saved?: Parameters<typeof saveAccountRules>[1]) => {
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      continuity: null,
      script: function* ({ profile, emit }) {
        yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
        if (profile === "a") {
          if (saved) saveAccountRules("claude", saved);
          yield* limit(emit);
          return;
        }
        yield emit({ type: "message", text: "finished", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    return o.spawns.map((spawn) => spawn.profile);
  };
  expect(await worked()).toEqual(["a", "b"]);
  expect(await worked({ b: { role: "manual" } })).toEqual(["a", "c"]);
  expect(await worked({ b: { role: "reserve" } })).toEqual(["a", "c"]);
  // No current reading shows b's week.
  expect(await worked({ b: { weekly_keep_percent: 20 } })).toEqual(["a", "c"]);
  // Leaving an account is no choice of it.
  expect(await worked({ a: { role: "manual" } })).toEqual(["a", "b"]);
});

it.each(["manual", "disabled"])(
  "offers no sign-in for a login made %s during its try",
  async (change) => {
    const { result, events } = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a"],
      script: function* ({ emit }) {
        if (change === "manual") saveAccountRules("claude", { a: { role: "manual" } });
        else {
          const file = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
          const cfg = JSON.parse(readFileSync(file, "utf8"));
          cfg.credential_profiles[0].enabled = false;
          writeFileSync(file, JSON.stringify(cfg));
        }
        yield emit({
          type: "status",
          status: { kind: "api_retry", error_category: "authentication_failed" },
        });
        yield emit({ type: "error", error: "HTTP 401" });
        yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
      },
    });
    expect(
      events.find((e) => e.type === "route.profile.credential_unusable")?.payload,
    ).toMatchObject({
      profile_id: "a",
      code: "auth_revoked",
    });
    expect(result.summary).toContain("credential pool exhausted");
    expect(result.summary).not.toContain('"a" needs sign-in');
  },
);

it.each([
  { change: "no sign-in check answers any more", spawned: ["a", "a"] },
  { change: "only the sign-in check of a gives no answer", spawned: ["a", "b"] },
  { change: "the week of a is spent", spawned: ["a", "b"] },
  { change: "a is made manual", spawned: ["a", "b"] },
  { change: "a is disabled", spawned: ["a", "b"] },
  { change: "the vendor rejects the login of a", spawned: ["a", "b"] },
  { change: "a is signed out and b is disabled", spawned: ["a"] },
])("repairs on $spawned after changed files when $change", async ({ change, spawned }) => {
  // Without a permission to spend. The first attempt leaves changed files, so the rotation
  // inside an attempt cannot move the work any more: only the next attempt's choice can. An
  // answer about a login decides, silence does not end the run.
  let launched = 0;
  const { result, spawns } = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: tempStoreRoot(),
    deps: {
      accountCreditHarnesses: ["codex", "claude"],
      quotaSnapshots: () => [
        weekSnapshot("a", 24, launched && change.includes("week") ? 1 : 0.2),
        weekSnapshot("b", 24, 0.3),
      ],
      credentialUnusable: () =>
        launched && change.includes("rejects")
          ? [
              CredentialUnusableObservation.parse({
                harness_id: "claude",
                profile_id: "a",
                model: null,
                code: "auth_revoked",
                source: "attempt_stream",
                detail: null,
                observed_at: new Date().toISOString(),
                expires_at: inHours(1),
              }),
            ]
          : [],
      runStartProbe: () => async (profile) =>
        CredentialProfileStatus.parse({
          profile_id: profile.profile_id,
          harness_id: "claude",
          verification_source: "local_store",
          ...(launched &&
          change.includes("check") &&
          (profile.profile_id === "a" || !change.includes("only"))
            ? { availability: "unknown", verification: "not_run" }
            : launched && change.includes("signed out") && profile.profile_id === "a"
              ? { availability: "unavailable", verification: "failed" }
              : {
                  availability: "available",
                  verification: "passed",
                  last_verified_at: new Date().toISOString(),
                }),
        }),
    },
    input: {
      attempts: 2,
      paidBudget: { kind: "unlimited" },
      tests: [
        {
          program: process.execPath,
          args: ["-e", "process.exit(require('node:fs').existsSync('ready.txt') ? 0 : 3)"],
          envAllowlist: [],
        },
      ],
    },
    *script({ spec, emit }) {
      launched += 1;
      yield emit({ type: "started" });
      writeFileSync(join(spec.cwd, launched === 1 ? "begun.txt" : "ready.txt"), "work");
      if (change.includes("manual")) saveAccountRules("claude", { a: { role: "manual" } });
      if (change.includes("disabled")) {
        const file = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
        const cfg = JSON.parse(readFileSync(file, "utf8"));
        cfg.credential_profiles[change.startsWith("a is disabled") ? 0 : 1].enabled = false;
        writeFileSync(file, JSON.stringify(cfg));
      }
      yield emit({ type: "message", text: `Attempt ${launched}`, final: true });
      yield emit({ type: "completed" });
    },
  });
  expect(spawns.map((spawn) => spawn.profile)).toEqual(spawned);
  expect(result.lifecycle, result.summary).toBe(spawned.length === 2 ? "succeeded" : "failed");
});

it("gives a kept Claude account the spending policy saved during the first attempt", async () => {
  const launches: unknown[] = [];
  const { result, spawns } = await run({
    mode: "agent",
    harnessId: "claude",
    profiles: ["a", "b"],
    storeRoot: tempStoreRoot(),
    adapterControls: {
      async prepareProcessing({ model, preference, allowPaid }) {
        const receipt = prepareClaudeProcessing(preference, undefined, allowPaid);
        return { model, receipt, costBasis: claudeProcessingCost(receipt, true) };
      },
    },
    deps: { accountCreditHarnesses: ["codex", "claude"] },
    input: {
      attempts: 2,
      paidBudget: { kind: "unlimited" },
      processingPreference: "fast",
      tests: [
        {
          program: process.execPath,
          args: ["-e", "process.exit(require('node:fs').existsSync('ready.txt') ? 0 : 3)"],
          envAllowlist: [],
        },
      ],
    },
    *script({ spec, emit }) {
      launches.push([spec.processing?.submitted, spec.extra["paidFallback"]]);
      yield emit({ type: "started" });
      writeFileSync(join(spec.cwd, launches.length === 1 ? "begun.txt" : "ready.txt"), "work");
      const file = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
      const cfg = JSON.parse(readFileSync(file, "utf8"));
      cfg.routing = { ...cfg.routing, paid_fallback: "never" };
      writeFileSync(file, JSON.stringify(cfg));
      yield emit({ type: "message", text: "done", final: true });
      yield emit({ type: "completed" });
    },
  });
  expect(result.lifecycle, result.summary).toBe("succeeded");
  expect(spawns.map((spawn) => spawn.profile)).toEqual(["a", "a"]);
  expect(launches).toEqual([
    ["fast", "when_unavailable"],
    ["standard", "never"],
  ]);
});

it("reads both live rotation priorities from one rules snapshot when saved mid-run", async () => {
  const facts: AccountPolicyFact[] = [
    { harness_id: "claude", profile_id: "b", bonus_expires_at: inHours(1) },
  ];
  const snapshots = [
    weekSnapshot("a", 0.5, 0.1),
    weekSnapshot("b", 48, 0.2),
    weekSnapshot("c", 2, 0.2),
  ];
  const savePolicy = (patch: Record<string, unknown>) => {
    const file = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete cfg.harnesses.claude.profile_policy[k];
      else cfg.harnesses.claude.profile_policy[k] = v;
    }
    writeFileSync(file, JSON.stringify(cfg));
  };
  const nextAfterA = async (
    startOrder: "default" | "weekly_reset_first",
    patch: Record<string, unknown>,
  ) => {
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      root: tempStoreRoot(),
      storeRoot: tempStoreRoot(),
      profileOrder: startOrder === "weekly_reset_first" ? "weekly_reset_first" : undefined,
      continuity: null,
      deps: { quotaSnapshots: () => snapshots, accountFacts: () => facts },
      script: function* ({ profile, emit }) {
        yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
        if (profile === "a") {
          savePolicy(patch);
          yield* limit(emit);
          return;
        }
        yield emit({ type: "message", text: "finished", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    return o.spawns.map((s) => s.profile);
  };
  // Saved mid-run: weekly_reset_first picks c (2h week) over b (48h week).
  expect(await nextAfterA("default", { order: "weekly_reset_first" })).toEqual(["a", "c"]);
  // Saved mid-run: both priorities together pick b (1h bonus) ahead of c (2h week).
  expect(
    await nextAfterA("default", { order: "weekly_reset_first", prioritize_expiring_bonus: true }),
  ).toEqual(["a", "b"]);
  // Saved mid-run: turning weekly_reset_first off restores policy order (b before c).
  expect(await nextAfterA("weekly_reset_first", { order: undefined })).toEqual(["a", "b"]);
});

it.each([false, true])("keeps disabled A's shared limit (open login: %s)", async (open) => {
  const harnessId = open ? "codex" : "fake";
  const shared = ["a", "b"].map((profile_id) => ({
    harness_id: harnessId,
    profile_id,
    shared_key: "one-workspace",
  }));
  const o = await run({
    mode: "ask",
    harnessId,
    profiles: ["a", "b", "c"],
    rotationEligible: ["a", "c", "b"],
    deps: {
      accountFacts: () => shared,
      // An unrelated default login hides the epoch but leaves this allowance known.
      preProgressRefusals: open
        ? {
            live: () => [],
            generation: () => Number.NaN,
            bindingGeneration: () => Number.NaN,
            record() {},
            clear() {},
          }
        : undefined,
    },
    script: function* ({ profile, emit }) {
      yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
      if (profile === "c") {
        const file = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
        const cfg = JSON.parse(readFileSync(file, "utf8"));
        cfg.credential_profiles.find((p: { profile_id: string }) => p.profile_id === "a").enabled =
          false;
        writeFileSync(file, JSON.stringify(cfg));
      }
      yield* limit(emit);
    },
  });
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "c"]);
  const exhausted = o.events.findLast((e) => e.type === "route.profile.rotation_exhausted")!;
  expect(
    (exhausted.payload["candidates"] as Array<Record<string, unknown>>).map(
      (row) => `${row["profile_id"]}: ${row["rejected"]}`,
    ),
  ).toEqual(["a: already_tried", "b: shared_limit", "c: current"]);
});

it.each([
  [1, 1, "c"],
  [1, 2, "b"],
  [Number.NaN, Number.NaN, "b"],
  [Number.NaN, 2, "b"],
] as const)(
  "late shared proof during pre-dispatch await on A's login %s → %s selects %s",
  async (initial, current, expected) => {
    let lateFacts: AccountPolicyFact[] = [];
    let genA: number = initial;
    let sawModelsForB = false;
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: ["a", "b", "c"],
      continuity: null,
      models: async (profileId) => {
        if (profileId === "b") {
          sawModelsForB = true;
          genA = current;
          lateFacts = ["a", "b"].map((profile_id) => ({
            harness_id: "claude",
            profile_id,
            shared_key: "late-shared",
          }));
        }
        return [{ id: "m1", label: null, context_window: null, routes: null }];
      },
      deps: {
        accountFacts: () => lateFacts,
        preProgressRefusals: {
          live: () => [],
          generation: () => genA,
          bindingGeneration: (_h, id) => (id === "a" ? genA : 1),
          record() {},
          clear() {},
        },
      },
      script: function* ({ profile, emit }) {
        yield emit({ type: "started", payload: { native_session_id: `sid-${profile}` } });
        if (profile === "a") {
          yield* limit(emit);
          return;
        }
        yield emit({ type: "message", text: `done-by-${profile}`, final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(sawModelsForB).toBe(true);
    expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
    expect(o.spawns.map((s) => s.profile)).toEqual(["a", expected]);
  },
);
