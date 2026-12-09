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
import { createClaudeAdapter } from "@claudexor/harness-claude";
import type { CredentialProfile } from "@claudexor/schema";
import { CLAUDE_INIT_REQUEST_ID } from "../../harness-claude/src/interactive.js";
import {
  bustCredentialStatusCaches,
  bustGlobalCredentialStatusCaches,
  bustLoginCredentialState,
} from "./credential-status-invalidation.js";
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

describe("a credential change the daemon observes voids the cached Claude picker (#572)", () => {
  beforeAll(() => mkdirSync(work.isolation_locator as string, { recursive: true }));

  it.each([
    [
      "a setup-job login window opening or closing, a re-login into the same profile included",
      work,
      () => bustLoginCredentialState(failingQuota, accounts, readiness, "claude"),
    ],
    [
      "a daemon-observed login lifecycle",
      work,
      () => bustGlobalCredentialStatusCaches(failingQuota, accounts),
    ],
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
