/**
 * #572: the daemon's one credential-invalidation owner also voids the Claude
 * model picker the adapter caches per profile. Offline: a stub `claude` on disk
 * answers the prompt-free initialize probe from a side file, so the account
 * behind a profile can change while the binary identity, the other half of the
 * cache key, stays the same. No vendor binary, account, keychain or network.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { updateGlobalConfig } from "@claudexor/config";
import { QuotaRegistry, createAccountEvidence } from "@claudexor/daemon";
import { createClaudeAdapter, probeAuthStatus } from "@claudexor/harness-claude";
import type { CredentialProfile } from "@claudexor/schema";
import { CLAUDE_INIT_REQUEST_ID } from "../../harness-claude/src/interactive.js";
import {
  bustCredentialStatusCaches,
  setupLoginObserver,
  bustLoginCredentialState,
  type CredentialMutationSubject,
} from "./credential-status-invalidation.js";
import { observedUpdate } from "./setup-credential-window.js";
import { ensureBootstrapProfile } from "./profile-registration.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

// Select the offline fixture for every dynamic program observation.
const stub = vi.hoisted(() => {
  const dir = `${(process.env.TMPDIR ?? "/tmp").replace(/\/+$/, "")}/claudexor-572-picker-${process.pid}`;
  process.env.CLAUDEXOR_CLAUDE_BIN = `${dir}/claude`;
  return { dir, bin: `${dir}/claude`, answer: `${dir}/answer`, spawns: `${dir}/spawns` };
});

beforeAll(() => {
  mkdirSync(stub.dir, { recursive: true });
  writeFileSync(
    stub.bin,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\necho spawn >> "${stub.spawns}"\n/bin/cat "${stub.answer}"\n`,
    { mode: 0o755 },
  );
});
afterAll(() => rmSync(stub.dir, { recursive: true, force: true }));

/** The account whose picker the profile's store now answers with. */
function signIn(account: string): void {
  writeFileSync(
    stub.answer,
    JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: CLAUDE_INIT_REQUEST_ID,
        response: { models: [{ value: account, displayName: account, resolvedModel: account }] },
      },
    }) + "\n",
  );
}
const spawns = () =>
  existsSync(stub.spawns)
    ? readFileSync(stub.spawns, "utf8").split("\n").filter(Boolean).length
    : 0;

const work = {
  profile_id: "work",
  harness_id: "claude",
  display_name: "Work",
  credential_kind: "config_dir_login",
  isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR as string, "profiles", "claude", "work"),
  secret_ref: null,
  enabled: true,
  created_at: null,
} as CredentialProfile;
const keyed = {
  ...work,
  profile_id: "keyed",
  credential_kind: "api_key",
  isolation_locator: null,
  secret_ref: "anthropic:keyed",
} as CredentialProfile;

const adapter = createClaudeAdapter({
  resolveProfileSecret: (ref) => (ref === "anthropic:keyed" ? "placeholder-not-a-key" : null),
});
async function picker(profile: CredentialProfile, fresh = false): Promise<string[]> {
  const rows = await adapter.models!({ cwd: stub.dir, credentialProfile: profile, fresh });
  return rows.filter((row) => row.origin === "live").map((row) => row.id);
}

const accounts = createAccountEvidence();
/** A later invalidation step can throw while a global quota generation
 * awaits recovery; it must not prevent the earlier model-cache clear. */
const failingQuota = () =>
  ({
    noteCredentialChange() {
      throw new Error("quota generation awaiting recovery");
    },
  }) as unknown as QuotaRegistry;
const readiness = { invalidate() {} };

it.each(["codex", "claude"] as const)(
  "limits an unnamed %s login to the row at its known default store",
  (harness) => {
    const root = mkdtempSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "login-policy-"));
    vi.stubEnv("CLAUDEXOR_CONFIG_DIR", root);
    vi.stubEnv("CLAUDEXOR_CODEX_NATIVE_HOME", undefined);
    vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", undefined);
    try {
      const other = {
        ...work,
        profile_id: `${harness}-default`,
        harness_id: harness,
        isolation_locator: join(root, "other"),
      };
      updateGlobalConfig((cfg) => ({ ...cfg, credential_profiles: [other] }));
      const journal = memoryEventLedger(new Date().toISOString());
      const mark = (profile_id: string) =>
        journal.append("quota.policy.poll", {
          version: 1,
          target: { harness, profile_id },
          observed_at: new Date().toISOString(),
          ...(harness === "claude" ? { extra: true } : { binding: "sha256:" + "a".repeat(64) }),
        });
      const open = () => new QuotaRegistry(journal);
      const login = (quota: QuotaRegistry) =>
        setupLoginObserver({ quota, accounts }, readiness, () => {});
      mark(other.profile_id);
      login(open())(harness, null, false);
      expect(open().readAccountPolicyFacts()).toEqual([]); // No row proved the scope.
      const home = ensureBootstrapProfile(harness);
      mark(other.profile_id);
      mark(home.profile_id);
      const quota = open();
      const [sibling] = quota.readAccountPolicyFacts();
      expect(sibling?.profile_id).toBe(other.profile_id);
      for (const completed of [false, true]) {
        login(quota)(harness, null, completed);
        expect(quota.readAccountPolicyFacts()).toEqual([sibling]);
        expect(open().readAccountPolicyFacts()).toEqual([sibling]);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

describe("a credential change the daemon observes voids the cached Claude picker (#572)", () => {
  beforeAll(() => mkdirSync(work.isolation_locator as string, { recursive: true }));

  const login = setupLoginObserver({ quota: failingQuota(), accounts }, readiness, () => {});
  it.each([
    ["a re-login into the same profile", work, () => login("claude", work.profile_id, true)],
    ["a login into the default store", work, () => login("claude", null, true)],
    [
      "the profile's removal before its id is reused",
      work,
      () =>
        bustCredentialStatusCaches(failingQuota, accounts, {
          harnessId: "claude",
          profileId: "work",
        }),
    ],
    [
      // A deleted key needs no clear: a credential scope without its secret
      // answers the hint rows before the cache is read.
      "a new key stored under the profile's secret",
      keyed,
      () => bustCredentialStatusCaches(failingQuota, accounts, { secretName: "anthropic:keyed" }),
    ],
    [
      "a mutation without a subject (migration rollback, failed cleanup)",
      work,
      () => bustCredentialStatusCaches(failingQuota, accounts),
    ],
  ])("%s, even when the quota step after it throws", async (_label, profile, change) => {
    signIn("first-account");
    expect(await picker(profile, true)).toEqual(["first-account"]);
    const spawned = spawns();
    // Another account now answers for the same profile: same scope key, same binary.
    signIn("second-account");
    expect(await picker(profile)).toEqual(["first-account"]);
    expect(change).toThrow("quota generation awaiting recovery");
    expect(await picker(profile)).toEqual(["second-account"]);
    expect(spawns()).toBe(spawned + 1);
    // The probe after the change caches normally.
    expect(await picker(profile)).toEqual(["second-account"]);
    expect(spawns()).toBe(spawned + 1);
  });
});

describe("AGY reactive cooldowns stay intact across unrelated secret mutations (#819)", () => {
  const T0 = Date.parse("2026-12-09T12:00:00.000Z");
  let cfgDir: string;
  let prevCfgDir: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    cfgDir = mkdtempSync(join(tmpdir(), "claudexor-819-agy-"));
    prevCfgDir = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = cfgDir;
  });

  afterEach(() => {
    if (prevCfgDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = prevCfgDir;
    rmSync(cfgDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("preserves valid config_dir_login AGY cooldowns when bare or unrelated secrets change while still clearing other evidence", () => {
    const profiles: CredentialProfile[] = [
      {
        profile_id: "acct-a",
        harness_id: "agy",
        display_name: "acct-a",
        credential_kind: "config_dir_login",
        isolation_locator: join(cfgDir, "profiles", "agy-acct-a"),
        secret_ref: null,
        enabled: true,
        created_at: null,
      },
      {
        profile_id: "acct-b",
        harness_id: "agy",
        display_name: "acct-b",
        credential_kind: "config_dir_login",
        isolation_locator: join(cfgDir, "profiles", "agy-acct-b"),
        secret_ref: null,
        enabled: true,
        created_at: null,
      },
      {
        profile_id: "solo",
        harness_id: "codex",
        display_name: "Solo",
        credential_kind: "api_key",
        isolation_locator: null,
        secret_ref: "openai:solo",
        enabled: true,
        created_at: null,
      },
    ];
    updateGlobalConfig((cfg) => ({ ...cfg, credential_profiles: profiles }));

    const ev = createAccountEvidence();
    const reg = new QuotaRegistry(
      memoryEventLedger(new Date(T0).toISOString()),
      [],
      () => new Date(T0 + 1_000),
    );
    for (const id of ["acct-a", "acct-b"]) {
      reg.ingest("agy", {
        type: "error",
        session_id: `s-${id}`,
        ts: new Date(T0).toISOString(),
        credential_route: "vendor_native",
        credential_profile_id: id,
        error: "Third-party quota reached",
        rate_limit: {
          applies_to_models: ["claude-opus-4-6-thinking"],
          applies_to_model_prefixes: ["claude-", "gpt-"],
          resets_at: new Date(T0 + 3_600_000).toISOString(),
          retry_delay_ms: 3_600_000,
        },
      });
    }
    ev.unusable.record({
      harness_id: "cursor",
      profile_id: null,
      model: null,
      code: "auth_revoked",
      source: "attempt_stream",
      detail: null,
      observed_at: new Date(T0).toISOString(),
      expires_at: new Date(T0 + 60_000).toISOString(),
    });
    ev.unusable.record({
      harness_id: "codex",
      profile_id: "solo",
      model: null,
      code: "auth_revoked",
      source: "attempt_stream",
      detail: null,
      observed_at: new Date(T0).toISOString(),
      expires_at: new Date(T0 + 60_000).toISOString(),
    });

    bustCredentialStatusCaches(() => reg, ev, { secretName: "openai" });
    bustCredentialStatusCaches(() => reg, ev, { secretName: "agy" });
    expect(ev.unusable.live().map((obs) => [obs.harness_id, obs.profile_id])).toEqual([
      ["codex", "solo"],
    ]);

    bustCredentialStatusCaches(() => reg, ev, { secretName: "openai:solo" });
    expect(ev.unusable.live()).toEqual([]);

    const active = (id: string) =>
      (reg
        .read()
        .snapshots.find((s) => s.source === "agy_rate_limit" && s.subject.subject_id === id)
        ?.constraints.length ?? 0) > 0;
    expect([active("acct-a"), active("acct-b")]).toEqual([true, true]);
  });
});

describe("an AGY login preserves known refusals unless binding changes or fresh /quota confirms availability (#819)", () => {
  const T0 = Date.parse("2026-12-09T12:00:00.000Z");
  let cfgDir: string;
  let prevCfgDir: string | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    cfgDir = mkdtempSync(join(tmpdir(), "claudexor-819-login-"));
    prevCfgDir = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = cfgDir;
  });
  afterEach(() => {
    if (prevCfgDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = prevCfgDir;
    rmSync(cfgDir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  const job = (
    state: string,
    nativeCommand: { commandStarted: boolean; permitIssuedAt: string | null } | undefined,
  ) =>
    ({
      harness: "agy",
      profileId: "acct-a",
      state,
      execution: { permitIssuedAt: new Date(T0).toISOString() },
      nativeCommand,
    }) as never;
  const started = { commandStarted: true, permitIssuedAt: new Date(T0).toISOString() };
  const notStarted = { commandStarted: false, permitIssuedAt: new Date(T0).toISOString() };
  const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  async function runLoginTransition(options: {
    closing: ReturnType<typeof job>;
    refusal?: "third-party" | "individual-dated" | "individual-unknown";
    quotaConstraints?: Array<{
      id: string;
      label: string;
      applies_to_models: string[];
      applies_to_model_prefixes: string[];
      used_ratio: number | null;
      window_seconds: number | null;
      resets_at: string | null;
      cooldown_until: string | null;
    }>;
  }) {
    const refreshCalls: Array<unknown> = [];
    const refresher = options.quotaConstraints
      ? [
          {
            vendor: "agy",
            refresh: async (cycle?: { target?: unknown }) => {
              refreshCalls.push(cycle?.target ?? null);
              return {
                snapshots: [
                  {
                    subject: {
                      harness: "agy",
                      credential_route: "vendor_native" as const,
                      plan_label: null,
                      subject_id: "acct-a",
                    },
                    source: "agy_command_usage" as const,
                    observed_at: new Date().toISOString(),
                    freshness: "fresh" as const,
                    constraints: options.quotaConstraints!,
                  },
                ],
                absences: [],
              };
            },
          },
        ]
      : [];
    const reg = new QuotaRegistry(
      memoryEventLedger(new Date(T0).toISOString()),
      refresher,
      () => new Date(),
    );
    const kind = options.refusal ?? "third-party";
    reg.ingest("agy", {
      type: "error",
      session_id: "s-old",
      ts: new Date(T0).toISOString(),
      credential_route: "vendor_native",
      credential_profile_id: "acct-a",
      error:
        kind === "third-party"
          ? "Third-party quota reached"
          : kind === "individual-dated"
            ? "Individual quota reached. Resets in 1h."
            : "Individual quota reached.",
      rate_limit:
        kind === "third-party"
          ? {
              applies_to_models: ["claude-opus-4-6-thinking"],
              applies_to_model_prefixes: ["claude-", "gpt-"],
              resets_at: new Date(T0 + 3_600_000).toISOString(),
              retry_delay_ms: 3_600_000,
            }
          : kind === "individual-dated"
            ? {
                resets_at: new Date(T0 + 3_600_000).toISOString(),
                retry_delay_ms: 3_600_000,
              }
            : {
                resets_at: null,
                retry_delay_ms: null,
                reopening: "unknown" as const,
              },
    });
    const ev = createAccountEvidence();
    const opening = job("queued", undefined);
    let current = { ...(opening as object), execution: undefined } as never;
    const store = {
      status: () => current,
      update: (_id: string, next: unknown) => (current = next as never),
    };
    const update = observedUpdate(
      store as never,
      {
        onCredentialStateMayHaveChanged: (h, p, loginCompleted) =>
          bustLoginCredentialState(() => reg, ev, { invalidate() {} }, h, p, loginCompleted),
      },
      () => {},
    );
    vi.setSystemTime(T0 + 2_000);
    (update as (id: string, patch: unknown) => unknown)("j", opening);
    vi.setSystemTime(T0 + 3_000);
    (update as (id: string, patch: unknown) => unknown)("j", options.closing);
    await flushAsync();
    const constraints =
      reg
        .read()
        .snapshots.find((s) => s.source === "agy_rate_limit" && s.subject.subject_id === "acct-a")
        ?.constraints.length ?? 0;
    return { reg, ev, refreshCalls, refusalSurvives: constraints > 0 };
  }

  const healthyAgyQuota = [
    {
      id: "gemini-5h",
      label: "5-hour",
      applies_to_models: ["gemini-3.1-pro-high"],
      applies_to_model_prefixes: ["gemini-"],
      used_ratio: 0,
      window_seconds: 18_000,
      resets_at: null,
      cooldown_until: null,
    },
    {
      id: "3p-5h",
      label: "5-hour",
      applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
      applies_to_model_prefixes: ["claude-", "gpt-"],
      used_ratio: 0,
      window_seconds: 18_000,
      resets_at: null,
      cooldown_until: null,
    },
  ];

  it("keeps refusals without triggering quota refresh when login is still open, did not start, failed, or cancelled", async () => {
    for (const closing of [
      job("running", started),
      job("succeeded", notStarted),
      job("failed", started),
      job("cancelled", started),
    ]) {
      const result = await runLoginTransition({
        closing,
        refusal: "individual-dated",
        quotaConstraints: healthyAgyQuota,
      });
      expect(result.refreshCalls).toEqual([]);
      expect(result.refusalSurvives).toBe(true);
    }
  });

  it("preserves Third-party and unknown-reopening refusals across a completed login without assuming account change", async () => {
    const thirdParty = await runLoginTransition({
      closing: job("succeeded", started),
      refusal: "third-party",
      quotaConstraints: healthyAgyQuota,
    });
    expect(thirdParty.refreshCalls).toEqual([{ harness: "agy", profile_id: "acct-a" }]);
    expect(thirdParty.refusalSurvives).toBe(true);

    const unknownReopening = await runLoginTransition({
      closing: job("succeeded", started),
      refusal: "individual-unknown",
      quotaConstraints: healthyAgyQuota,
    });
    expect(unknownReopening.refreshCalls).toEqual([{ harness: "agy", profile_id: "acct-a" }]);
    expect(unknownReopening.refusalSurvives).toBe(true);
  });

  it("resolves dated Individual holds only when post-login /quota confirms full coverage, and keeps them on unavailable or incomplete /quota", async () => {
    // + control: completed login refreshes /quota -> all groups available -> retires dated Individual.
    const healthy = await runLoginTransition({
      closing: job("succeeded", started),
      refusal: "individual-dated",
      quotaConstraints: healthyAgyQuota,
    });
    expect(healthy.refreshCalls).toEqual([{ harness: "agy", profile_id: "acct-a" }]);
    expect(healthy.refusalSurvives).toBe(false);

    // - control: same/exhausted/unknown /quota preserves dated Individual.
    const unknownUsage = await runLoginTransition({
      closing: job("succeeded", started),
      refusal: "individual-dated",
      quotaConstraints: [healthyAgyQuota[0]!, { ...healthyAgyQuota[1]!, used_ratio: null }],
    });
    expect(unknownUsage.refusalSurvives).toBe(true);

    // - control: unavailable refresher (no /quota source) preserves dated Individual without throwing.
    const noRefresher = await runLoginTransition({
      closing: job("succeeded", started),
      refusal: "individual-dated",
    });
    expect(noRefresher.refusalSurvives).toBe(true);
  });

  it("retires AGY refusals on an explicit binding replacement but keeps them on keepsBinding edits", async () => {
    const result = await runLoginTransition({
      closing: job("succeeded", started),
      refusal: "third-party",
    });
    expect(result.refusalSurvives).toBe(true);

    bustCredentialStatusCaches(() => result.reg, result.ev, {
      harnessId: "agy",
      profileId: "acct-a",
      keepsBinding: true,
    });
    expect(
      (result.reg
        .read()
        .snapshots.find((s) => s.source === "agy_rate_limit" && s.subject.subject_id === "acct-a")
        ?.constraints.length ?? 0) > 0,
    ).toBe(true);

    bustCredentialStatusCaches(() => result.reg, result.ev, {
      harnessId: "agy",
      profileId: "acct-a",
    });
    expect(
      result.reg
        .read()
        .snapshots.find((s) => s.source === "agy_rate_limit" && s.subject.subject_id === "acct-a")
        ?.constraints ?? [],
    ).toEqual([]);
  });
});

describe("a credential mutation ends only the Claude login reads it can change", () => {
  const other = {
    ...work,
    profile_id: "other",
    isolation_locator: join(work.isolation_locator as string, "..", "other"),
  } as CredentialProfile;
  let previous: CredentialProfile[] = [];
  beforeAll(() => {
    updateGlobalConfig((cfg) => {
      previous = cfg.credential_profiles;
      return { ...cfg, credential_profiles: [work, other, keyed] };
    });
  });
  afterAll(() => updateGlobalConfig((cfg) => ({ ...cfg, credential_profiles: previous })));
  const quota = () => ({ noteCredentialChange() {} }) as unknown as QuotaRegistry;
  const authed = '{"loggedIn":true,"authMethod":"claude.ai"}';

  it.each<[string, CredentialMutationSubject | undefined, boolean]>([
    ["another harness's profile", { harnessId: "codex", profileId: "work" }, false],
    ["a secret", { secretName: "anthropic:keyed" }, false],
    ["a key row", { harnessId: "claude", profileId: "keyed" }, false],
    ["another login", { harnessId: "claude", profileId: "other", keepsBinding: true }, false],
    ["this login's toggle", { harnessId: "claude", profileId: "work", keepsBinding: true }, true],
    ["this login's removal", { harnessId: "claude", profileId: "work", removedRow: work }, true],
    ["an unresolvable Claude profile", { harnessId: "claude", profileId: "missing" }, true],
    ["no subject (a login lifecycle, settings)", undefined, true],
  ])("%s", async (_label, subject, ends) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = probeAuthStatus(stub.bin, {
      configDir: work.isolation_locator as string,
      runCapture: async () => {
        await gate;
        return { code: 0, signal: null, stdout: authed, stderr: "" };
      },
    });
    try {
      bustCredentialStatusCaches(quota, accounts, subject);
    } finally {
      release();
    }
    expect((await read).probeError).toBe(ends ? "claude auth status probe aborted" : null);
  });
});
