/** INV-135. Real settings CLI → loopback API → SQL daemon → admitted adapter.
 * Only discovery of the daemon, vendor replies and the harness runs are local fixtures.
 * Each automatic choice has an expected winner independent of both engine projections. */
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { loadConfig, updateGlobalConfig } from "@claudexor/config";
import { bindCredentialMutationWindow, credentialMutationWindowOpen } from "@claudexor/core";
import { DaemonControlApiServer } from "@claudexor/control-api";
import {
  EngineStore,
  createPartition,
  createSqlDaemonServices,
  setGlobalGenerationInTx,
  type QuotaRefresher,
} from "@claudexor/daemon";
import { ControlAccountPoolsResponse, ControlSettingsSnapshot } from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import * as migration from "./accounts-unified-migration.js";
import { createCredentialProfilesService } from "./accounts-services.js";
import { parseArgs } from "./args.js";
import { parseClaudeAccountResources } from "./claude-account-resources.js";
import { parseClaudeOauthUsage } from "./claude-oauth-codec.js";
import { refreshCodexQuota } from "./codex-quota-source.js";
import { accountsCommandWithDeps } from "./credential-commands.js";
import { currentCodexCreditPayer } from "./credit-admission.js";
import { controlApiFetch } from "./live.js";
import { settingsCommand } from "./settings-command.js";
import { settingsControlServices } from "./settings-service.js";
import { setupLoginObserver } from "./credential-status-invalidation.js";
import { ensureBootstrapProfile } from "./profile-registration.js";
import { mutationOpen, observedUpdate } from "./setup-credential-window.js";
import { SqlSetupJobStore } from "./sql-setup-store.js";
import { queuedSetupJob } from "./test-support/queued-setup-job.js";
import { createSqlDaemonRuntime } from "./sql-daemon-runtime.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";
import { captureText } from "./test-support/command-output.js";
import {
  fixtureRegistry,
  recorder,
  resetRecorder,
} from "./test-support/profile-admission-adapters.js";
import {
  closeDaemons,
  configure,
  finishFixture,
  http,
  terminal,
  type Row,
} from "./test-support/profile-admission-daemon.js";

const addr = vi.hoisted(() => {
  const root = process.env.CLAUDEXOR_CONFIG_DIR!; // fresh per file in vitest.setup.ts
  for (const key of ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR"])
    vi.stubEnv(key, root);
  for (const key of ["CLAUDEXOR_CODEX_NATIVE_HOME", "CLAUDEXOR_CLAUDE_NATIVE_DIR"])
    vi.stubEnv(key, undefined);
  return { baseUrl: "", token: "fixture" };
});
vi.mock("./daemon-run.js", async (original) => ({
  ...(await original<typeof import("./daemon-run.js")>()),
  ensureDaemon: async () => ({ addr }),
  connectDaemonIfRunning: async () => ({ addr }),
}));
vi.mock("./registry.js", async (original) => {
  const actual = await original<typeof import("./registry.js")>();
  const { HarnessGateway } = await import("@claudexor/gateway");
  const { fixtureRegistry } = await import("./test-support/profile-admission-adapters.js");
  const registry = () => new Map([...fixtureRegistry].filter(([id]) => !id.startsWith("fake-")));
  return { ...actual, buildRegistry: registry, buildGateway: () => new HarnessGateway(registry()) };
});

const closers: Array<() => Promise<void>> = [];
beforeEach(resetRecorder);
afterEachClosed(async () => {
  const owned = closers.splice(0).reverse();
  const release = await closeDaemons();
  for (const close of owned) await close();
  return release;
}, 60_000);
afterAll(() => {
  finishFixture();
  vi.unstubAllEnvs();
}, 0);

type Harness = Row["harness"];
const profiles = (harness: Harness, ...ids: string[]) =>
  configure(
    ids.map((id) => ({ harness, id })),
    ids,
  );

// Reopen the same database without an initial refresh to test replay.
async function open(root: string, ...refreshers: QuotaRefresher[]) {
  const store = await EngineStore.open({
    daemonDir: join(root, "daemon"),
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
  });
  if (!store.prepare("SELECT value FROM meta WHERE key='global_pid'").get())
    store.transaction(() => setGlobalGenerationInTx(store, createPartition(store, "global").pid));
  const graph = createSqlDaemonServices(store, {
    purgeFiles: async () => [root],
    refreshers,
    codexCreditBindings: { currentPayer: currentCodexCreditPayer },
  });
  const runtime = createSqlDaemonRuntime(graph, {
    server: { socketPath: join(root, "unused.sock"), token: addr.token },
    authReadiness: () => ({ invalidate: () => {} }),
  });
  const control = new DaemonControlApiServer({
    token: addr.token,
    daemon: runtime.client,
    bus: runtime.bus,
    pollMs: 5,
    terminalFilesPending: runtime.terminalFilesPending,
    services: {
      ...createCredentialProfilesService(() => graph.quota, graph.accounts),
      ...settingsControlServices(noProjectRepoRoot(), undefined, () => {}),
    },
  });
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      await control.stop();
      await runtime.stop();
      await graph.close();
      await store.close();
    })());
  closers.push(close);
  const { host, port } = await control.start();
  addr.baseUrl = `http://${host}:${port}`;
  return {
    graph,
    client: runtime.client,
    modelCatalog: runtime.models.routes.modelCatalog,
    base: addr.baseUrl,
    close,
  };
}
type Daemon = Awaited<ReturnType<typeof open>>;

async function settings(...args: string[]) {
  const { code, text } = await captureText(() =>
    settingsCommand(parseArgs(["settings", ...args]), true),
  );
  expect(code, text).toBe(0);
  return ControlSettingsSnapshot.parse(JSON.parse(text)).harnesses;
}
const set = (harness: Harness, key: string, value: string) =>
  settings("set", `harness.${harness}.${key}`, value);
const rule = (
  harness: Harness,
  profileId: string,
  role: "auto" | "manual" | "reserve",
  weeklyKeepPercent = 0,
) => set(harness, "account_policy", JSON.stringify({ profileId, role, weeklyKeepPercent }));

async function pool(harness: Harness) {
  const response = await controlApiFetch(addr, "/account-pools");
  expect(response.status).toBe(200);
  const pools = ControlAccountPoolsResponse.parse(await response.json()).accountPools;
  return pools.find((row) => row.harness_id === harness)!;
}
async function accounts() {
  const { code, text } = await captureText(() =>
    accountsCommandWithDeps(parseArgs(["accounts"]), false),
  );
  expect(code, text).toBe(0);
  return text;
}

async function ask(daemon: Daemon, harness: Harness, pin?: string) {
  const reply = await http(daemon, "POST", "/runs", {
    scope: { kind: "none" },
    mode: "ask",
    prompt: "Answer in one word",
    harnesses: [harness],
    ...(pin ? { credentialProfileId: pin } : {}),
  });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  const run = await terminal(daemon, String(reply.body.runId));
  const spawns = recorder.spawns.splice(0).map((row) => row.profile);
  return {
    ...run,
    spawns,
    event: (type: string) => run.events.find((e) => e.type === type)?.payload,
  };
}

async function winner(daemon: Daemon, harness: Harness, expected: string) {
  expect((await pool(harness)).next_up).toEqual({ kind: "profile", profileId: expected });
  const run = await ask(daemon, harness);
  expect(run.state, run.error ?? "").toBe("succeeded");
  expect(run.spawns).toEqual([expected]);
  const selected = run.event("route.account.pool_selected");
  expect(selected).toMatchObject({ profile_id: expected });
  return selected;
}

async function refused(daemon: Daemon, harness: Harness, pin: string) {
  const run = await ask(daemon, harness, pin);
  expect(run.state).toBe("failed");
  expect(run.spawns).toEqual([]);
  const reason = run.event("route.profile.headroom_exceeded");
  expect(reason).toMatchObject({ profile_id: pin, action: "refuse" });
  return reason;
}

const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString();
function claude(
  id: string,
  used: number | null,
  hoursLeft: number,
  options: {
    five?: number;
    bonus?: string;
    extra?: boolean;
    at?: Date;
  } = {},
) {
  const at = options.at ?? new Date();
  const raw = {
    five_hour: { utilization: options.five ?? 5, resets_at: hours(3) },
    seven_day: used === null ? null : { utilization: used, resets_at: hours(hoursLeft) },
    extra_usage: options.extra === undefined ? null : { is_enabled: options.extra },
    cedar_ember: {
      eligible: true,
      grants: options.bonus
        ? [
            {
              id: "fixture",
              resets_left: 1,
              usable_now: true,
              clears: ["seven_day"],
              ends_at: options.bonus,
            },
          ]
        : [],
    },
  };
  return {
    snapshot: parseClaudeOauthUsage(raw, id, null, at)!,
    resource: parseClaudeAccountResources(raw, id, at),
  };
}
function pollClaude(...rows: ReturnType<typeof claude>[]) {
  return { snapshots: rows.map((r) => r.snapshot), resources: rows.map((r) => r.resource) };
}

it("excludes manual and extra usage only from auto, preserves a weekly floor, then orders ordinary accounts before reserves across restart", async () => {
  const claudeIds = ["desk", "paid", "saved", "early", "later", "spare"];
  const codexIds = ["alpha", "copy", "other"];
  const fixture = configure(
    [
      ...claudeIds.map((id) => ({ harness: "claude" as const, id })),
      ...codexIds.map((id) => ({ harness: "codex" as const, id })),
    ],
    [...claudeIds, ...codexIds],
  );
  const codex = codexPoll(fixture);
  codex.row("alpha", 5);
  codex.row("copy", 5);
  codex.row("other", 50, { workspace: "second" });
  const responses = (bonus: string, five = 5) =>
    pollClaude(
      claude("desk", 1, 0.25),
      claude("paid", 3, 0.5, { extra: true }),
      claude("saved", 80, 1),
      claude("early", 40, 2, { five }),
      claude("later", 70, 8, { five, bonus }),
      claude("spare", 2, 9, { bonus: hours(0.125) }),
    );
  let reply = responses(hours(4));
  const start = () => open(fixture.configDir, async () => reply, codex.refresh);
  let daemon = await start();
  await daemon.graph.quota.refresh();
  await set("claude", "profile_order", "weekly_reset_first");
  await winner(daemon, "claude", "desk");
  await rule("claude", "desk", "manual");
  await winner(daemon, "claude", "paid");
  await set("claude", "skip_extra_usage", "true");
  await winner(daemon, "claude", "saved");
  await rule("claude", "saved", "auto", 20);
  await rule("claude", "spare", "reserve");
  await set("claude", "prioritize_expiring_bonus", "true");
  await winner(daemon, "claude", "early"); // 2h week beats a 4h grant
  for (const id of ["desk", "paid"]) {
    const run = await ask(daemon, "claude", id);
    expect(run.state, run.error ?? "").toBe("succeeded");
    expect(run.spawns).toEqual([id]);
  }
  const urgent = hours(1);
  reply = responses(urgent);
  await daemon.graph.quota.refresh();
  expect(await winner(daemon, "claude", "later")).toMatchObject({ bonus_expires_at: urgent });
  await rule("codex", "copy", "manual");
  await rule("codex", "other", "reserve");
  codex.methods.length = 0;
  await daemon.close();
  daemon = await start();
  expect((await settings("show")).claude).toMatchObject({
    profileOrder: "weekly_reset_first",
    skipExtraUsage: true,
    prioritizeExpiringBonus: true,
    accountPolicies: {
      desk: { role: "manual" },
      spare: { role: "reserve" },
      saved: { weeklyKeepPercent: 20 },
    },
  });
  const rows = (await pool("claude")).policy!.accounts;
  expect(rows.find((r) => r.profile_id === "paid")).toMatchObject({
    extra_usage_enabled: true,
    excluded_reason: expect.stringMatching(/extra usage/),
  });
  expect(rows.find((r) => r.profile_id === "later")).toMatchObject({
    extra_usage_enabled: null,
    bonus_expires_at: urgent,
    excluded_reason: null,
  });
  await winner(daemon, "claude", "later");
  // A replayed common allowance keeps the manual role even on its other login.
  await winner(daemon, "codex", "other");
  expect(codex.methods).toEqual([]);
  reply = responses(urgent, 100);
  await daemon.graph.quota.refresh();
  await winner(daemon, "claude", "spare");
});

it("refuses pinned rows at the exact weekly boundary or without a current week, never on five-hour usage alone", async () => {
  const { configDir } = profiles("claude", "held", "missing", "aged", "ok");
  const reply = pollClaude(
    claude("held", 80, 1),
    claude("missing", null, 2),
    claude("aged", 10, 3, { at: new Date(Date.now() - 6 * 60_000) }),
    claude("ok", 79, 4, { five: 90 }),
  );
  const daemon = await open(configDir, async () => reply);
  await daemon.graph.quota.refresh();
  for (const id of ["held", "missing", "aged", "ok"]) await rule("claude", id, "auto", 20);
  await winner(daemon, "claude", "ok");
  for (const id of ["held", "missing", "aged"]) {
    expect(await refused(daemon, "claude", id)).toMatchObject({
      basis: "owner_reserve",
      weekly_keep_percent: 20,
      used_ratio: id === "held" ? 0.8 : null,
    });
  }
  await rule("claude", "ok", "manual", 20);
  expect((await pool("claude")).next_up).toMatchObject({
    kind: "none",
    reason: expect.stringMatching(/unknown.*20%/),
  });
  const exhausted = await ask(daemon, "claude");
  expect(exhausted.state).toBe("failed");
  expect(exhausted.spawns).toEqual([]);
  expect(exhausted.event("route.account.pool_exhausted")).toMatchObject({ fallback: null });
  await rule("claude", "missing", "auto");
  expect(
    loadConfig(noProjectRepoRoot()).global.harnesses.claude?.profile_policy.accounts,
  ).not.toHaveProperty("missing");
  await winner(daemon, "claude", "missing");
});

// Run the real Codex poll (including its check of the same user and workspace
// before and after the reply) against a pipe instead of an app-server process.
function codexPoll(fixture: ReturnType<typeof configure>) {
  const byHome = new Map<string, unknown>();
  const methods: string[] = [];
  function row(
    id: string,
    used: number,
    options: {
      user?: string;
      workspace?: string;
      legacy?: boolean;
      bonus?: number;
      five?: number;
    } = {},
  ) {
    const { user = "person", workspace = "office", legacy, bonus, five = 5 } = options;
    const home = fixture.home(id);
    if (!byHome.has(home)) {
      mkdirSync(home, { recursive: true });
      const claims = {
        email: "same@example.invalid",
        "https://api.openai.com/auth": { chatgpt_user_id: user, chatgpt_account_id: workspace },
      };
      const access_token = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.stub`;
      writeFileSync(
        join(home, "auth.json"),
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: { access_token, id_token: access_token, account_id: workspace },
        }),
      );
    }
    const now = Math.floor(Date.now() / 1000);
    byHome.set(home, {
      accountId: workspace,
      ...(legacy ? {} : { ordinaryUsageAllowed: true }),
      rateLimits: {
        limitId: "codex",
        planType: "team",
        primary: { usedPercent: five, windowDurationMins: 300, resetsAt: now + 3600 },
        secondary: { usedPercent: used, windowDurationMins: 10080, resetsAt: now + 86400 },
      },
      rateLimitResetCredits: {
        availableCount: bonus ? 1 : 0,
        credits: bonus
          ? [
              {
                id: "gift",
                status: "available",
                resetType: "codexRateLimits",
                expiresAt: bonus,
              },
            ]
          : [],
      },
    });
  }
  const start = ((_bin: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    const child = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new Writable({
      write(chunk, _encoding, done) {
        const { method, id } = JSON.parse(String(chunk));
        methods.push(method);
        const result =
          method === "account/rateLimits/read" ? byHome.get(options.env.CODEX_HOME!) : {};
        // The two sequential profile reads should carry distinct observation times.
        if (id !== undefined)
          setTimeout(() => stdout.write(JSON.stringify({ id, result }) + "\n"), 2);
        done();
      },
    });
    return Object.assign(child, {
      stdout,
      stderr,
      stdin,
      kill() {
        stdout.end();
        stderr.end();
        return child.emit("exit", 0, null);
      },
    });
  }) as unknown as typeof spawn;
  const refresh = () =>
    refreshCodexQuota({
      bin: process.execPath,
      baseEnv: {},
      spawn: start,
      cycle: { foreground: true, shouldRefresh: (subject) => subject.subject_id !== null },
    });
  return { row, refresh, methods };
}

it("counts one confirmed allowance once, promotes its bonus without weekly ordering and keeps unconfirmed matches independent", async () => {
  const fixture = profiles("codex", "alpha", "copy", "other", "colleague", "legacy");
  const { row, refresh, methods } = codexPoll(fixture);
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  row("alpha", 60);
  row("copy", 10, { bonus: expiry });
  row("other", 40, { workspace: "second" });
  row("colleague", 80, { user: "peer" });
  row("legacy", 90, { legacy: true }); // same local login, no authenticated usage permission
  const daemon = await open(fixture.configDir, refresh);
  const text = await accounts();
  expect(text.match(/codex\/\w+: .*\(same@example\.invalid\)/g)).toHaveLength(5);
  expect(text.match(/same subscription limit as (?:alpha|copy)\b/g)).toHaveLength(2);
  expect(text).toMatch(/pool order .*codex: other/);
  const rows = (await pool("codex")).policy!.accounts;
  expect(rows).toHaveLength(5);
  for (const [id, others] of Object.entries({
    alpha: ["copy"],
    copy: ["alpha"],
    other: [],
    colleague: [],
    legacy: [],
  }))
    expect(rows.find((r) => r.profile_id === id)?.shared_with).toEqual(others);
  // Two logins with 40% headroom together must not outweigh 60% on another allowance.
  await winner(daemon, "codex", "other");
  await set("codex", "prioritize_expiring_bonus", "true");
  expect(await winner(daemon, "codex", "alpha")).toMatchObject({
    headroom: 0.4,
    bonus_expires_at: new Date(expiry * 1000).toISOString(),
  });
  await rule("codex", "copy", "reserve");
  await winner(daemon, "codex", "other");
  await rule("codex", "alpha", "manual");
  expect((await pool("codex")).policy!.accounts.find((r) => r.profile_id === "copy")?.role).toBe(
    "manual",
  );
  // The other login must not retain pre-reset priority for the same grant.
  await rule("codex", "alpha", "auto");
  await rule("codex", "copy", "auto");
  daemon.graph.quota.invalidateAccountResources({ harness: "codex", profile_id: "alpha" });
  const reset = await pool("codex");
  expect(reset.policy!.accounts.find((r) => r.profile_id === "copy")?.bonus_expires_at).toBeNull();
  await winner(daemon, "codex", "other");
  expect(new Set(methods)).toEqual(
    new Set(["initialize", "initialized", "account/rateLimits/read"]),
  );
});

/** Issue the normal setup permit without launching a vendor program. */
function openDefaultLogin(daemon: Daemon, harness: Harness) {
  const { graph } = daemon;
  const root = join(process.env.CLAUDEXOR_CONFIG_DIR!, "daemon");
  const jobs = () => new SqlSetupJobStore(root, graph.store, graph.globalEvents);
  const store = jobs();
  const now = new Date().toISOString();
  const job = queuedSetupJob("setup-login", now);
  store.create({
    ...job,
    harness,
    authCapability: job.authCapability && {
      ...job.authCapability,
      disclosure: { ...job.authCapability.disclosure, harness },
    },
  });
  const errors: string[] = [];
  const log = (message: string) => errors.push(message);
  const update = observedUpdate(
    store,
    {
      onCredentialStateMayHaveChanged: setupLoginObserver(graph, { invalidate() {} }, log),
    },
    (_, message) => log(message),
  );
  bindCredentialMutationWindow(mutationOpen(store));
  const execution = {
    executionId: "exec-1",
    commandDigest: "a".repeat(64),
    manifestDigest: "b".repeat(64),
    observedAt: now,
    processGroup: {
      schemaVersion: 1 as const,
      pgid: 71,
      leader: {
        status: "known" as const,
        pid: 71,
        platform: "linux" as const,
        source: "procfs_stat" as const,
        startToken: "fixture:71",
        processGroupId: 71,
      },
    },
  };
  update(job.jobId, { state: "waiting_for_input", phase: "launching", startedAt: now });
  update(job.jobId, { execution });
  update(job.jobId, { phase: "awaiting_user", execution: { ...execution, permitIssuedAt: now } });
  expect(errors).toEqual([]);
  return {
    replay: () => bindCredentialMutationWindow(mutationOpen(jobs())),
    close: () => {
      bindCredentialMutationWindow(mutationOpen(store));
      update(job.jobId, {
        state: "cancelled",
        phase: "completed",
        finishedAt: new Date().toISOString(),
        outcome: { reason: "cancelled_by_user" },
      });
      expect(errors).toEqual([]);
      expect(credentialMutationWindowOpen()).toBe(false);
    },
  };
}

it("keeps a shared weekly reserve during an unrelated default Codex login", async () => {
  const fixture = profiles("codex", "b", "c");
  const home = ensureBootstrapProfile("codex");
  const { row, refresh } = codexPoll(fixture);
  row("b", 85);
  row("c", 85);
  const daemon = await open(fixture.configDir, refresh);
  await daemon.graph.quota.refresh();
  await rule("codex", "b", "auto", 20);
  const facts = () => daemon.graph.quota.readAccountPolicyFacts();
  const before = facts();
  expect(before.map((r) => r.profile_id).sort()).toEqual(["b", "c"]);
  expect(await refused(daemon, "codex", "c")).toMatchObject({ weekly_keep_percent: 20 });
  try {
    const login = openDefaultLogin(daemon, "codex");
    expect(credentialMutationWindowOpen("codex", home.profile_id)).toBe(true);
    expect(credentialMutationWindowOpen("codex", "b")).toBe(true);
    expect(currentCodexCreditPayer("c")).toBeNull();
    expect.soft(facts()).toEqual(before);
    const pin = await ask(daemon, "codex", "c");
    expect.soft(pin.spawns).toEqual([]);
    expect
      .soft(pin.event("route.profile.headroom_exceeded"))
      .toMatchObject({ weekly_keep_percent: 20 });
    expect.soft((await ask(daemon, "codex")).spawns).toEqual([]);
    login.replay();
    const locate = vi.spyOn(migration, "locatorIsDefaultNativeStore");
    try {
      expect.soft(facts()).toEqual(before);
      const resolved = locate.mock.calls.length;
      expect(resolved).toBe(3);
      expect(credentialMutationWindowOpen("codex", "unregistered", "account_policy")).toBe(true);
      expect(facts()).toEqual(before);
      expect(locate).toHaveBeenCalledTimes(resolved);
    } finally {
      locate.mockRestore();
    }
    login.close();
    expect(facts()).toEqual(before);
  } finally {
    bindCredentialMutationWindow(null);
  }
});

it("keeps the default login window broad without a unique store, even across replay", async () => {
  const fixture = profiles("codex", "other");
  const daemon = await open(fixture.configDir);
  try {
    const login = openDefaultLogin(daemon, "codex");
    expect(credentialMutationWindowOpen("codex", "other", "account_policy")).toBe(true);
    const home = ensureBootstrapProfile("codex");
    updateGlobalConfig((cfg) => ({
      ...cfg,
      credential_profiles: [
        ...cfg.credential_profiles,
        {
          ...home,
          profile_id: "alias",
          isolation_locator: home.isolation_locator + "/.",
        },
      ],
    }));
    login.replay();
    for (const id of ["other", home.profile_id, "alias"])
      expect(credentialMutationWindowOpen("codex", id, "account_policy")).toBe(true);
    login.close();
  } finally {
    bindCredentialMutationWindow(null);
  }
});

it("keeps Claude extra usage and observes changes during an unrelated default login", async () => {
  const fixture = profiles("claude", "b", "c");
  const home = ensureBootstrapProfile("claude");
  let extra = true;
  const daemon = await open(fixture.configDir, async () =>
    pollClaude(
      claude("b", 5, 2, { extra }),
      claude("c", 60, 2),
      claude(home.profile_id, 2, 2, { extra: true }),
    ),
  );
  await daemon.graph.quota.refresh();
  await set("claude", "skip_extra_usage", "true");
  await winner(daemon, "claude", "c");
  const facts = () => daemon.graph.quota.readAccountPolicyFacts();
  try {
    const login = openDefaultLogin(daemon, "claude");
    expect(credentialMutationWindowOpen("claude", "b")).toBe(true);
    expect
      .soft(facts())
      .toEqual([{ harness_id: "claude", profile_id: "b", extra_usage_enabled: true }]);
    expect.soft((await ask(daemon, "claude")).spawns).toEqual(["c"]);
    extra = false;
    await daemon.graph.quota.refresh();
    expect
      .soft(facts())
      .toEqual([{ harness_id: "claude", profile_id: "b", extra_usage_enabled: false }]);
    login.close();
    await winner(daemon, "claude", "b");
  } finally {
    bindCredentialMutationWindow(null);
  }
});

it("holds both logins at the strictest weekly reserve and the provider's five-hour limit, including a pin to the other login", async () => {
  const fixture = profiles("codex", "alpha", "copy", "other");
  const { row, refresh } = codexPoll(fixture);
  row("alpha", 80);
  row("copy", 10);
  row("other", 90, { workspace: "second" });
  // The poll still proves an allowance. A failed login probe belongs to just one row.
  recorder.loggedIn.delete(resolve(fixture.home("alpha")));
  const daemon = await open(fixture.configDir, refresh);
  await daemon.graph.quota.refresh();
  await winner(daemon, "codex", "copy");
  await rule("codex", "alpha", "auto", 20);
  await rule("codex", "copy", "auto", 5);
  await winner(daemon, "codex", "other");
  expect(await refused(daemon, "codex", "copy")).toMatchObject({
    basis: "owner_reserve",
    weekly_keep_percent: 20,
    used_ratio: 0.8,
  });
  row("alpha", 80, { five: 100 });
  await daemon.graph.quota.refresh();
  expect(await refused(daemon, "codex", "copy")).toMatchObject({ used_ratio: 1 });
});

it("spends only one attempt on a confirmed allowance before rotating past its alias", async () => {
  const fixture = profiles("codex", "alpha", "copy", "other");
  const { row, refresh } = codexPoll(fixture);
  row("alpha", 10);
  row("copy", 10);
  row("other", 40, { workspace: "second" });
  const daemon = await open(fixture.configDir, refresh);
  await daemon.graph.quota.refresh();
  const adapter = fixtureRegistry.get("codex")!;
  const original = adapter.run;
  const stub = vi.spyOn(adapter, "run").mockImplementationOnce(async function* (spec) {
    for await (const started of original(spec)) {
      if (started.type !== "started") continue;
      yield started;
      yield {
        ...started,
        type: "status",
        status: { kind: "api_retry", error_category: "rate_limit" },
        rate_limit: { resets_at: hours(1), retry_delay_ms: null },
      };
      yield { ...started, type: "error", error: "fixture refused before work" };
      yield {
        ...started,
        type: "completed",
        payload: { exit_code: 1, harness_reported_error: true },
      };
      return;
    }
  });
  try {
    const run = await ask(daemon, "codex");
    expect(run.state, run.error ?? "").toBe("succeeded");
    expect(run.spawns).toEqual(["alpha", "other"]);
  } finally {
    stub.mockRestore();
  }
});
