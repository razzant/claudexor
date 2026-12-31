import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig, updateGlobalConfig } from "@claudexor/config";
import { codexCreditPayerId, DaemonClient, DaemonServer, QuotaRegistry } from "@claudexor/daemon";
import {
  codexAccountFingerprint,
  createCodexAdapter,
  createCodexModelAdapter,
  parseCodexAccountResources,
  parseCodexRateLimitsResponse,
} from "@claudexor/harness-codex";
import {
  CredentialProfile,
  GlobalConfig,
  ModelCallRequest,
  REOPENING_UNKNOWN_REFUSAL_CODE,
  type CreditApproval,
  type ModelAccountChoice,
} from "@claudexor/schema";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { noProjectRepoRoot } from "@claudexor/util";
import { buildRunOrchestrator } from "./run-orchestrator.js";
import {
  accountCreditsControlServices,
  currentCodexCreditPayer,
  retireChangedCodexCreditGrants,
} from "./credit-admission.js";
import { createModelServices } from "./model-services.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";

const model = "test-model";
const payerClient = "ouroboros-test";
const pinA = { mode: "pin", profileId: "a" } as const;
const preferA = { mode: "auto", preferredProfileId: "a" } as const;
const noSend = { state: "failed", dispatch: { state: "not_started" } };
const exhausted = { ...noSend, problem: { code: "subscription_window_exhausted" } };
const closes: Array<() => Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  const dirs = removals.splice(0).reverse();
  for (const close of closes.splice(0).reverse()) await close();
  return () => dirs.forEach((remove) => remove());
});

/** Real routing, consent, command store, and Codex adapter; all vendor I/O is injected. */
async function fixture(withThird = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-model-credit-")));
  const previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const profiles = (withThird ? ["a", "b", "c"] : ["a", "b"]).map((profile_id) =>
    CredentialProfile.parse({
      profile_id,
      harness_id: "codex",
      credential_kind: "config_dir_login",
      display_name: profile_id,
      isolation_locator: join(root, "profiles", profile_id),
      created_at: "2026-01-01T00:00:00.000Z",
    }),
  );
  const writeFixtureIdentity = (
    profile: CredentialProfile,
    principal: string,
    accountId = profile.profile_id,
  ) => {
    const home = profile.isolation_locator!;
    mkdirSync(home, { recursive: true });
    const claims = {
      exp: Math.floor(Date.now() / 1000) + 3600,
      "https://api.openai.com/auth": {
        chatgpt_user_id: principal,
        chatgpt_account_id: accountId,
      },
    };
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          account_id: accountId,
          access_token: `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test`,
        },
      }),
    );
    const fingerprint = codexAccountFingerprint(home);
    if (!fingerprint) throw new Error("Synthetic profile has no payer fingerprint");
    return codexCreditPayerId(fingerprint);
  };
  const payer = writeFixtureIdentity(profiles[0]!, "person-a");
  writeFixtureIdentity(profiles[1]!, "person-b");
  if (withThird) writeFixtureIdentity(profiles[2]!, "person-c");
  updateGlobalConfig((config) => ({
    ...config,
    credential_profiles: [
      ...profiles,
      CredentialProfile.parse({
        profile_id: "key",
        harness_id: "codex",
        display_name: "Key",
        credential_kind: "api_key",
        secret_ref: "openai:key",
      }),
    ],
  }));
  const sql = await sqlFixture(root);
  closes.push(async () => {
    await sql.close();
    if (previousConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = previousConfigDir;
  });
  const { graph } = sql;
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  let usedPercent = 100;
  let ordinaryUsageAllowed: boolean | null = false;
  let polledBalance: string | null = "4.25";
  let peer: { payerId: string; allowed: boolean; fields: Record<string, unknown> } | undefined;
  const quota = new QuotaRegistry(
    graph.globalEvents,
    [
      async (cycle) => {
        const at = new Date();
        if (cycle?.target?.profile_id === "b" && peer) {
          const poll = {
            ordinaryUsageAllowed: peer.allowed,
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, resetsAt },
              ...peer.fields,
            },
          };
          return {
            snapshots: parseCodexRateLimitsResponse(poll, at, "b"),
            resources: [parseCodexAccountResources(poll, "b", at)],
            codexCreditPayers: [
              {
                profileId: "b",
                payerId: peer.payerId,
                observedAt: at.toISOString(),
                ordinaryUsageAllowed: peer.allowed,
              },
            ],
          };
        }
        const codex = {
          limitId: "codex",
          primary: { usedPercent, resetsAt },
          credits: { hasCredits: polledBalance !== null, balance: polledBalance },
          spendControlReached: false,
          rateLimitReachedType: "rate_limit_reached",
        };
        const allowed = ordinaryUsageAllowed;
        const poll = {
          accountId: "a",
          ordinaryUsageAllowed: allowed,
          rateLimits: codex,
          rateLimitsByLimitId: { codex },
        };
        const snapshots = parseCodexRateLimitsResponse(poll, at, "a");
        if (allowed === null) for (const snapshot of snapshots) snapshot.freshness = "unknown";
        return {
          snapshots,
          resources: [parseCodexAccountResources(poll, "a", at)],
          codexCreditPayers:
            allowed === null
              ? []
              : [
                  {
                    profileId: "a",
                    payerId: payer,
                    observedAt: at.toISOString(),
                    ordinaryUsageAllowed: allowed,
                  },
                ],
        };
      },
    ],
    undefined,
    undefined,
    undefined,
    {
      onBinding: retireChangedCodexCreditGrants,
      currentPayer: currentCodexCreditPayer,
      unusable: graph.accounts.unusable,
    },
  );
  await quota.refresh();
  const consent = accountCreditsControlServices(() => quota);
  const set = async (enabled: boolean) => {
    const row = (await consent.accountCredits({ client: payerClient })).accounts.find(
      (account) => account.profileId === "a",
    )!;
    return consent.updateAccountCredits({
      client: payerClient,
      harnessId: "codex",
      profileId: "a",
      payerId: row.payerId!,
      revision: row.revision!,
      enabled,
    });
  };
  const enabled = (await set(true)).accounts.find((account) => account.profileId === "a")!;
  expect(enabled).toMatchObject({ enabled: true, eligible: true, payerId: payer });
  const approval = { client: payerClient, revisions: [enabled.revision!] };
  const creditAdmission = {
    client: payerClient,
    harnessId: "codex",
    profileId: "a",
    payerId: payer,
  };

  const posts: Array<{ account: string | null; body: string }> = [];
  const reply = {
    mode: "ok" as
      | "ok"
      | "quota_refusal"
      | "undated_quota_refusal"
      | "usage_not_included_http"
      | "usage_not_included_sse"
      | "unknown",
    headers: new Headers(),
  };
  const beforeResponse = vi.fn<() => void | Promise<void>>();
  // b is a real ordinary candidate with an advisory catalog miss.
  const fetchCatalog = vi.fn(async (account: string | null) =>
    Response.json({ models: account === "b" ? [] : [{ slug: model }] }),
  );
  const provider = createCodexModelAdapter({
    clientVersion: async () => ({ version: "0.177.1", source: "verified_transport" }),
    refresh: async () => {
      throw new Error("Synthetic adapter must never refresh through a vendor CLI");
    },
    requestCompression: () => false,
    fetch: async (_url, init) => {
      const account = new Headers(init?.headers).get("ChatGPT-Account-ID");
      if (init?.method !== "POST") return fetchCatalog(account);
      posts.push({ account, body: await new Response(init.body).text() });
      if (reply.mode === "unknown") throw new TypeError("Synthetic indeterminate send");
      if (reply.mode === "usage_not_included_http")
        return Response.json({ error: { type: "usage_not_included" } }, { status: 429 });
      if (reply.mode === "usage_not_included_sse")
        return new Response(
          `data: ${JSON.stringify({ type: "error", error: { code: "usage_not_included" } })}\n\n`,
        );
      if (reply.mode === "quota_refusal" || reply.mode === "undated_quota_refusal")
        return Response.json(
          {
            error: {
              type: "usage_limit_reached",
              ...(reply.mode === "quota_refusal" ? { resets_at: resetsAt } : {}),
            },
          },
          { status: 429 },
        );
      const response = {
        model,
        output: [
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
        ],
        usage: { input_tokens: 3, output_tokens: 2 },
      };
      await beforeResponse();
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
        headers: reply.headers,
      });
    },
  });
  const socket =
    process.platform === "win32"
      ? `\\\\.\\pipe\\cx-model-credit-${randomUUID()}`
      : join(root, "daemon.sock");
  const token = "synthetic-model-credit-control";
  const duringProbe = vi.fn<(profile: CredentialProfile) => Promise<void>>(async () => {});
  const services = createModelServices({
    ...graph.accounts,
    commands: graph.commands,
    resourceQueries: graph.commands.queries,
    resources: () => graph.resources,
    client: new DaemonClient(socket, token),
    quota: () => quota,
    migrationGate: () => null,
    registry: new Map([
      [
        "codex",
        {
          ...createCodexAdapter(),
          program: undefined,
          probeCredentialProfile: async (profile: CredentialProfile) => {
            await duringProbe(profile);
            return {
              profile_id: profile.profile_id,
              harness_id: profile.harness_id,
              availability: "available" as const,
              verification: "passed" as const,
              verification_source: "local_store" as const,
              detail: "Fixture",
              last_verified_at: null,
            };
          },
        },
      ],
    ]),
    sources: [{ adapter: provider, label: "Codex", credentialHarness: "codex" }],
  });
  const server = new DaemonServer({
    socketPath: socket,
    token,
    commands: graph.commands,
    runner: (raw, context) => services.operations.execute(raw, context),
    onCommandTerminal: (record) => services.operations.onCommandTerminal(record),
  });
  closes.push(async () => {
    services.close();
    await server.stop();
  });
  await server.start();
  const run = async (
    account: ModelAccountChoice,
    allowed?: CreditApproval,
    key: string = randomUUID(),
  ) => {
    const body = ModelCallRequest.parse({
      source: "codex",
      model,
      account,
      messages: [{ role: "user", content: "fixture" }],
    });
    const ref = await graph.resources.publishModel(Buffer.from(JSON.stringify(body)));
    const created = await services.routes.createModelOperation(
      ref,
      key,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      allowed,
    );
    await vi.waitFor(
      async () =>
        expect(["queued", "running"]).not.toContain(
          (await services.routes.getModelOperation(created.id)).state,
        ),
      { timeout: 10_000 },
    );
    return services.routes.getModelOperation(created.id);
  };
  return {
    services,
    run,
    approval,
    creditAdmission,
    posts,
    fetchCatalog,
    duringProbe,
    reply,
    set,
    sql,
    beforeResponse,
    observePeer(fields: Record<string, unknown>, shared = true, allowed = false) {
      peer = {
        allowed,
        payerId: shared
          ? writeFixtureIdentity(profiles[1]!, "person-a", "a")
          : writeFixtureIdentity(profiles[1]!, "person-b"),
        fields,
      };
      return quota.refresh({ harness: "codex", profile_id: "b" });
    },
    runCredit(id: "a" | "b") {
      const orchestrator = buildRunOrchestrator({
        accounts: graph.accounts,
        p: { credentialProfileId: id, creditApproval: approval } as Parameters<
          typeof buildRunOrchestrator
        >[0]["p"],
        delegationBudgetAuthority: undefined,
        quotaStore: () => quota,
      });
      const profile = profiles.find((p) => p.profile_id === id)!;
      return orchestrator["deps"].accountCredits!(
        profile,
        model,
        loadConfig(noProjectRepoRoot()).global,
        codexAccountFingerprint(profile.isolation_locator),
      );
    },
    creditView: () => consent.accountCredits({ client: payerClient }),
    observe: (percent: number, allowed: boolean | null, balance: string | null = "4.25") => {
      usedPercent = percent;
      ordinaryUsageAllowed = allowed;
      polledBalance = balance;
      return quota.refresh();
    },
    switchPayer: () => writeFixtureIdentity(profiles[0]!, "changed-a"),
    restorePayer: () => writeFixtureIdentity(profiles[0]!, "person-a"),
  };
}

const disableOrdinarySibling = () =>
  updateGlobalConfig((config) => ({
    ...config,
    credential_profiles: config.credential_profiles.map((p) =>
      p.profile_id === "b" ? { ...p, enabled: false } : p,
    ),
  }));

it.each([
  ["spending control", { spendControlReached: true }],
  ["workspace credit refusal", { rateLimitReachedType: "workspace_member_credits_depleted" }],
  ["explicit depletion", { credits: { hasCredits: false, unlimited: false, balance: "0.00" } }],
] as const)("a newer %s on the same payer vetoes run and raw credit sends", async (_, fields) => {
  const f = await fixture();
  await f.observePeer(fields, false);
  expect(f.runCredit("a")).toEqual(f.creditAdmission);
  await f.observePeer(fields);
  expect.soft(f.runCredit("a")).toBeUndefined();
  expect
    .soft((await f.creditView()).accounts.find((row) => row.profileId === "a")?.eligible)
    .toBe(false);
  expect.soft(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  expect.soft(f.posts).toHaveLength(0);
  await f.observePeer({ credits: { hasCredits: true, balance: "10.00" } });
  expect(f.runCredit("a")).toBeUndefined(); // Only A's own new reading can restore A.
  await f.observe(100, false);
  expect(f.runCredit("a")).toEqual(f.creditAdmission);
  expect(await f.run(pinA, f.approval)).toMatchObject({ state: "succeeded" });
});

it.each([
  ["spending control", { spendControlReached: true }],
  ["workspace refusal", { rateLimitReachedType: "workspace_member_credits_depleted" }],
  ["zero credits", { credits: { hasCredits: false, unlimited: false, balance: "0" } }],
] as const)("disabling another login cannot lift its payer's %s", async (_, fields) => {
  const f = await fixture();
  await f.observePeer(fields, false);
  expect(f.runCredit("a")).toEqual(f.creditAdmission);
  await f.observePeer(fields);
  expect(f.runCredit("a")).toBeUndefined();
  disableOrdinarySibling();
  expect.soft(f.runCredit("a")).toBeUndefined();
  expect
    .soft((await f.creditView()).accounts.find((row) => row.profileId === "a")?.eligible)
    .toBe(false);
  expect.soft(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  expect.soft(f.posts).toHaveLength(0);
  await f.observe(100, false);
  expect(f.runCredit("a")).toEqual(f.creditAdmission);
  expect(await f.run(pinA, f.approval)).toMatchObject({ state: "succeeded" });
});

it("keeps malformed or incomplete peer balances out of payer vetoes", async () => {
  const f = await fixture();
  for (const credits of [
    { hasCredits: false, unlimited: false, balance: "invalid" },
    { hasCredits: null, unlimited: false, balance: "0" },
    { hasCredits: false, balance: "0" },
    { hasCredits: false, unlimited: false, balance: 17 },
    { hasCredits: false, unlimited: false, balance: null },
  ]) {
    await f.observePeer({ credits });
    expect.soft(f.runCredit("a"), JSON.stringify(credits)).toEqual(f.creditAdmission);
  }
});

it("never borrows a credit balance or consent from another login of the same payer", async () => {
  const f = await fixture();
  await f.observe(100, false, null);
  await f.observePeer({ credits: { hasCredits: true, balance: "10.00" } });
  expect(f.runCredit("a")).toBeUndefined();
  expect(f.runCredit("b")).toBeUndefined();
  for (const profileId of ["a", "b"])
    expect(await f.run({ mode: "pin", profileId }, f.approval)).toMatchObject(exhausted);
  expect(f.posts).toHaveLength(0);
});

function configureAccounts(rotation_eligible: string[], accounts?: Record<string, object>) {
  updateGlobalConfig((config) =>
    GlobalConfig.parse({
      ...config,
      harnesses: { codex: { profile_policy: { rotation_eligible, accounts } } },
    }),
  );
}

it("uses manual credits only on a pin and never buys past a pooled weekly reserve", async () => {
  const f = await fixture();
  configureAccounts([], { b: { weekly_keep_percent: 20 } });
  expect(await f.run(preferA, f.approval)).toMatchObject(noSend);
  disableOrdinarySibling();
  configureAccounts([], { a: { role: "manual" } });
  expect(await f.run(preferA, f.approval)).toMatchObject(noSend);
  expect(f.posts).toHaveLength(0);
  expect(await f.run(pinA, f.approval)).toMatchObject({
    state: "succeeded",
    dispatch: { creditAdmission: f.creditAdmission },
  });
  expect(f.posts).toHaveLength(1);
});

it.each([
  "sibling catalog",
  "sibling catalog on the credit pass",
  "bound catalog outside the rotation list",
  "sibling catalog before another read",
  "credit catalog",
  "dispatch flush",
])("keeps a pooled weekly reserve set during the %s, except on a strict pin", async (phase) => {
  const third = phase === "sibling catalog before another read";
  const bound = phase === "bound catalog outside the rotation list";
  const late = phase === "credit catalog" || phase === "dispatch flush";
  const f = await fixture(third);
  const configure = (accounts?: Record<string, object>) =>
    configureAccounts(bound ? ["a"] : [], accounts);
  if (bound) configure();
  // B can recover before the credit pass or during the paid choice, with no week reported.
  const recovered = () => f.observePeer({ primary: { usedPercent: 20 } }, false, true);
  if (late || phase === "sibling catalog on the credit pass") await f.observePeer({}, false);
  if (phase === "sibling catalog on the credit pass")
    f.duringProbe.mockImplementationOnce(async () => {
      await recovered();
    });
  const change = async () => {
    configure({ b: { weekly_keep_percent: 20 } });
    if (late) await recovered();
  };
  if (phase === "dispatch flush") {
    const store = f.sql.store;
    const flush = store.flushed.bind(store);
    vi.spyOn(store, "flushed").mockImplementationOnce(async () => {
      await flush();
      await change();
    });
  } else {
    f.fetchCatalog.mockImplementationOnce(async (id) => {
      await change();
      return Response.json({ models: id === "b" ? [] : [{ slug: model }] });
    });
    if (third)
      f.fetchCatalog.mockImplementationOnce(async () => Response.json({}, { status: 503 }));
  }
  const result = await f.run({ mode: "auto", preferredProfileId: bound ? "b" : "a" }, f.approval);
  expect.soft(f.fetchCatalog.mock.calls.flat()).toEqual(third ? ["b", "c"] : [late ? "a" : "b"]);
  expect.soft(result).toMatchObject({
    ...noSend,
    problem: {
      code: "credential_pool_exhausted",
      message: expect.stringContaining("weekly reserve"),
    },
  });
  expect.soft(f.posts).toHaveLength(0);
  expect(await f.run(pinA, f.approval)).toMatchObject({
    state: "succeeded",
    dispatch: { creditAdmission: f.creditAdmission },
  });
  expect(f.posts.map(({ account }) => account)).toEqual(["a"]);
});

it("keeps a recovered advisory miss ahead of a listed payer on the credit pass", async () => {
  const f = await fixture();
  await f.observePeer({}, false);
  f.duringProbe.mockImplementationOnce(async () => {
    await f.observePeer({ primary: { usedPercent: 20 } }, false, true);
  });
  const result = await f.run(preferA, f.approval);
  expect(f.fetchCatalog.mock.calls.flat()).toEqual(["b"]);
  expect(f.posts.map(({ account }) => account)).toEqual(["b"]);
  expect(result).toMatchObject({
    state: "succeeded",
    dispatch: { route: { credentialProfileId: "b" } },
  });
  expect(result.dispatch).not.toHaveProperty("creditAdmission");
});

it.each(["pool", "busy probe", "shared outage", "listed reserve", "listed first"])(
  "prefers included usage when the first account now needs credits (%s)",
  async (phase) => {
    const outage = phase === "shared outage";
    const listedFirst = phase === "listed first";
    const reserve = phase === "listed reserve";
    const f = await fixture(outage);
    if (reserve) configureAccounts([], { b: { role: "reserve" } });
    await f.observePeer({}, false);
    f.duringProbe.mockImplementationOnce(async () => {
      await f.observe(listedFirst ? 90 : 20, true);
      await f.observePeer({ primary: { usedPercent: 20 } }, false, true);
    });
    // C becomes ready only after discovery has reached A.
    f.duringProbe.mockImplementation(async ({ profile_id }) => {
      if (profile_id === "c" && !f.fetchCatalog.mock.calls.length) throw new Error("not ready");
    });
    if (phase === "busy probe")
      vi.spyOn(f.sql.graph.accounts.capabilities, "reserve").mockImplementation(
        ({ profileId }) => profileId !== "b",
      );
    f.fetchCatalog.mockImplementation(async (id) => {
      if (id === (listedFirst ? "a" : "b")) await f.observe(100, false);
      if (id === "c")
        throw Object.assign(new Error("DNS"), { code: "ENOTFOUND", hostname: "chatgpt.com" });
      const listed = id === "a" ? listedFirst : reserve;
      return Response.json({ models: listed ? [{ slug: model }] : [] });
    });
    const result = await f.run(preferA, f.approval);
    expect(f.fetchCatalog.mock.calls.flat()).toEqual(outage ? ["a", "b", "c"] : ["a", "b"]);
    expect(f.posts.map(({ account }) => account)).toEqual(["b"]);
    expect(result.state).toBe("succeeded");
    expect(result.dispatch).not.toHaveProperty("creditAdmission");
  },
);

it.each([true, false])(
  "still considers the payer when a busy included probe becomes ineligible (listed: %s)",
  async (listed) => {
    const f = await fixture();
    await f.observePeer({}, false);
    f.duringProbe.mockImplementationOnce(async () => {
      await f.observePeer({ primary: { usedPercent: 20 } }, false, true);
    });
    if (listed)
      f.fetchCatalog.mockImplementationOnce(async () =>
        Response.json({ models: [{ slug: model }] }),
      );
    vi.spyOn(f.sql.graph.accounts.capabilities, "reserve").mockImplementationOnce(() => {
      disableOrdinarySibling();
      return false;
    });
    const result = await f.run(preferA, f.approval);
    // One initial probe, one on the credit pass, one when B's read is retained.
    expect(f.duringProbe.mock.calls.filter(([p]) => p.profile_id === "a")).toHaveLength(3);
    expect(f.fetchCatalog.mock.calls.flat()).toEqual(["b", "a"]);
    expect(f.posts.map(({ account }) => account)).toEqual(["a"]);
    expect(result).toMatchObject({
      state: "succeeded",
      dispatch: { creditAdmission: f.creditAdmission },
    });
  },
);

it.each([false, true])(
  "checks the bound reserve after the credit pass login probe (now spent: %s)",
  async (spent) => {
    const f = await fixture();
    configureAccounts(["a"], { b: { weekly_keep_percent: 20 } });
    let probes = 0;
    f.duringProbe.mockImplementation(async ({ profile_id }) => {
      if (profile_id === "b" && ++probes === 2 && spent) await f.observePeer({}, false);
    });
    const result = await f.run({ mode: "auto", preferredProfileId: "b" }, f.approval);
    expect(probes).toBe(2);
    expect(f.fetchCatalog.mock.calls.flat()).toEqual(spent ? ["a"] : []);
    expect(f.posts.map(({ account }) => account)).toEqual(spent ? ["a"] : []);
    expect(result).toMatchObject(
      spent ? { state: "succeeded", dispatch: { creditAdmission: f.creditAdmission } } : noSend,
    );
  },
);

it.each([401, 503])(
  "rechecks the bound login's weekly hold after catalog HTTP %i",
  async (status) => {
    const f = await fixture();
    configureAccounts(["a"]);
    f.fetchCatalog.mockImplementationOnce(async () => {
      configureAccounts(["a"], { b: { weekly_keep_percent: 20 } });
      return Response.json({}, { status });
    });
    const result = await f.run({ mode: "auto", preferredProfileId: "b" }, f.approval);
    expect.soft(f.fetchCatalog.mock.calls.flat()).toEqual(status === 401 ? ["b", "a"] : ["b"]);
    expect.soft(f.posts.map(({ account }) => account)).toEqual(status === 401 ? ["a"] : []);
    expect(result).toMatchObject(
      status === 401
        ? { state: "succeeded", dispatch: { creditAdmission: f.creditAdmission } }
        : noSend,
    );
  },
);

it("reaches Codex credits after an ordinary quota refusal and an unanswered sibling probe", async () => {
  const f = await fixture();
  f.duringProbe.mockImplementation(async ({ profile_id }) => {
    if (profile_id === "b") throw new Error("login check timed out");
  });
  const auto = { mode: "auto" } as const;
  expect(await f.run(auto)).toMatchObject({
    ...noSend,
    problem: {
      code: "credential_pool_exhausted",
      context: {
        poolCause: "unavailable",
        signInAccounts: [{ credentialProfileId: "b", state: "unknown" }],
      },
    },
  });
  expect(f.fetchCatalog).not.toHaveBeenCalled();
  expect(await f.run(auto, f.approval)).toMatchObject({
    state: "succeeded",
    dispatch: { creditAdmission: f.creditAdmission },
  });
  expect(f.fetchCatalog.mock.calls.flat()).toEqual(["a"]);
  expect(f.posts.map(({ account }) => account)).toEqual(["a"]);
});

it("uses the ordinary advisory-miss sibling before a preferred credit account", async () => {
  const f = await fixture();
  const ordinary = await f.run(preferA, f.approval);
  expect(ordinary).toMatchObject({
    state: "succeeded",
    dispatch: {
      state: "response_received",
      route: { credentialProfileId: "b" },
    },
  });
  expect(ordinary.dispatch).not.toHaveProperty("creditAdmission");
  expect(f.posts.map(({ account }) => account)).toEqual(["b"]);
  expect(await f.run(pinA)).toMatchObject(exhausted); // A pin cannot rotate to b.
  expect(await f.run({ mode: "pin", profileId: "key" })).toMatchObject({
    ...noSend,
    problem: { code: "model_account_unavailable" },
  });

  disableOrdinarySibling();
  const paid = await f.run(preferA, f.approval);
  expect(paid).toMatchObject({
    state: "succeeded",
    dispatch: { state: "response_received", creditAdmission: f.creditAdmission },
    cost: { knowledge: "unknown", cashUsd: null, valuationUsd: null },
  });
  expect(f.posts.map(({ account }) => account)).toEqual(["b", "a"]);
  expect(f.posts[1]!.body).not.toMatch(/creditApproval|creditAdmission|ouroboros-test/);
});

it("lets a negotiated catalog read consult credits without granting an inference", async () => {
  const f = await fixture();
  const catalog = f.services.routes.modelCatalog;
  await expect(catalog("codex", "a", model, true)).rejects.toMatchObject({
    code: "subscription_window_exhausted",
  });
  await expect(catalog("codex", "a", model, true, undefined, payerClient)).resolves.toMatchObject({
    credentialProfileId: "a",
    admission: { requestedModel: model },
  });
  expect(f.posts).toHaveLength(0);
  expect(await f.run(pinA, { ...f.approval, client: "another-client" })).toMatchObject(exhausted);
  expect(await f.run(pinA)).toMatchObject(exhausted);
  expect(f.posts).toHaveLength(0);
});

it.each(["absent", "available", "catalog_failed"] as const)(
  "keeps the catalog read at the ordinary-to-credit boundary (sibling: %s)",
  async (sibling) => {
    const f = await fixture();
    if (sibling === "absent") disableOrdinarySibling();
    await f.observe(90, true);
    f.fetchCatalog.mockImplementation(async (account) => {
      if (account === "a") {
        await f.observe(100, false);
        return Response.json({ models: [{ slug: model }] });
      }
      return sibling === "catalog_failed"
        ? Response.json({ error: { code: "server_error" } }, { status: 503 })
        : Response.json({ models: [] });
    });

    const result = await f.run(preferA, f.approval);
    const expected = sibling === "available" ? "b" : "a";
    expect(f.fetchCatalog.mock.calls.flat()).toEqual(sibling === "absent" ? ["a"] : ["a", "b"]);
    expect(f.posts.map(({ account }) => account)).toEqual([expected]);
    expect(result).toMatchObject({
      state: "succeeded",
      dispatch: { state: "response_received", route: { credentialProfileId: expected } },
    });
    expect(result.dispatch.creditAdmission).toEqual(
      expected === "a" ? f.creditAdmission : undefined,
    );
  },
);

it("does not reopen the exhausted account's failed catalog on the credit pass", async () => {
  const f = await fixture();
  disableOrdinarySibling();
  await f.observe(90, true);
  f.fetchCatalog.mockImplementationOnce(async () => {
    await f.observe(100, false);
    return Response.json({ error: { code: "server_error" } }, { status: 503 });
  });
  expect(await f.run(preferA, f.approval)).toMatchObject(noSend);
  expect(f.fetchCatalog.mock.calls.flat()).toEqual(["a"]);
  expect(f.posts).toHaveLength(0);
});

it.each([false, true])(
  "tries the right tier when quota changes during the login probe (ordinary sibling: %s)",
  async (hasSibling) => {
    const f = await fixture();
    if (!hasSibling) disableOrdinarySibling();
    await f.observe(90, true);
    f.duringProbe.mockImplementationOnce(async (profile) => {
      expect(profile.profile_id).toBe("a");
      expect(f.fetchCatalog).not.toHaveBeenCalled();
      await f.observe(100, false);
    });

    const result = await f.run(preferA, f.approval);
    const expected = hasSibling ? "b" : "a";
    expect(f.duringProbe).toHaveBeenCalled();
    expect(f.fetchCatalog.mock.calls.flat()).toEqual([expected]);
    expect(f.posts.map(({ account }) => account)).toEqual([expected]);
    expect(result).toMatchObject({
      state: "succeeded",
      dispatch: { state: "response_received", route: { credentialProfileId: expected } },
    });
    expect(result.dispatch.creditAdmission).toEqual(hasSibling ? undefined : f.creditAdmission);
  },
);

it("keeps measured headroom separate from Codex permission at raw pin and Auto dispatch", async () => {
  const f = await fixture();
  const deny = { ...noSend, problem: { code: REOPENING_UNKNOWN_REFUSAL_CODE } };
  const reported = await f.observe(90, false);
  expect(reported.snapshots[0]?.constraints[0]?.used_ratio).toBe(0.9);
  expect(reported.snapshots[0]).not.toHaveProperty("includedUsageDenied");
  expect(await f.run(pinA)).toMatchObject(deny);
  expect(await f.run(pinA, f.approval)).toMatchObject(deny);
  expect(await f.run(preferA, f.approval)).toMatchObject({
    state: "succeeded",
    dispatch: { route: { credentialProfileId: "b" } },
  });
  await f.observe(85, null);
  expect(await f.run(pinA, f.approval)).toMatchObject(deny);
  await f.observe(100, true);
  expect(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  await f.observe(85, true);
  const recovered = await f.run(pinA, f.approval);
  expect(recovered).toMatchObject({
    state: "succeeded",
    dispatch: { route: { credentialProfileId: "a" } },
  });
  expect(recovered.dispatch).not.toHaveProperty("creditAdmission");
  expect(f.posts.map(({ account }) => account)).toEqual(["b", "a"]);
});

it("does not lift the admin spending veto or the user's reserve", async () => {
  const f = await fixture();
  updateGlobalConfig((config) => ({
    ...config,
    routing: { ...config.routing, paid_fallback: "never" },
  }));
  expect(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  updateGlobalConfig((config) => ({
    ...config,
    routing: { ...config.routing, paid_fallback: "when_unavailable" },
    harnesses: GlobalConfig.parse({
      harnesses: { codex: { profile_policy: { headroom_threshold: 0.9 } } },
    }).harnesses,
  }));
  expect(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  expect(f.posts).toHaveLength(0);
});

it("refuses a revoked grant even when the revocation lands during the dispatch flush", async () => {
  const f = await fixture();
  // The SQL router makes a new command-port wrapper per lookup. They all
  // delegate to this one test-owned store's barrier.
  const store = f.sql.store;
  const flush = store.flushed.bind(store);
  let revoked = false;
  const stub = vi.spyOn(store, "flushed").mockImplementation(async () => {
    await flush();
    if (!revoked) {
      revoked = true;
      await f.set(false);
    }
  });
  try {
    const refused = await f.run(pinA, f.approval);
    expect(refused).toMatchObject({
      ...exhausted,
      dispatch: {
        state: "not_started",
        startedAt: expect.any(String),
        creditAdmission: f.creditAdmission,
      },
    });
    expect(revoked).toBe(true);
    expect(f.posts).toHaveLength(0);
    expect(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  } finally {
    stub.mockRestore();
  }
});

it.each([
  [90, REOPENING_UNKNOWN_REFUSAL_CODE],
  [100, "subscription_window_exhausted"],
] as const)(
  "blocks an ordinary raw request when usage is denied at %i%% during the dispatch flush",
  async (percent, code) => {
    const f = await fixture();
    await f.observe(85, true);
    const store = f.sql.store;
    const flush = store.flushed.bind(store);
    let denied = false;
    const stub = vi.spyOn(store, "flushed").mockImplementation(async () => {
      await flush();
      if (!denied) {
        denied = true;
        await f.observe(percent, false);
      }
    });
    try {
      const result = await f.run(pinA);
      expect(denied).toBe(true);
      expect(f.posts).toHaveLength(0);
      expect(result).toMatchObject({
        ...noSend,
        dispatch: { state: "not_started", startedAt: expect.any(String) },
        problem: { code, retryable: false },
      });
      expect(result.dispatch).not.toHaveProperty("creditAdmission");
    } finally {
      stub.mockRestore();
    }
    await f.observe(85, true);
    expect(await f.run(pinA)).toMatchObject({ state: "succeeded" });
    expect(f.posts.map(({ account }) => account)).toEqual(["a"]);
  },
);

it("does not transfer consent to a different principal on the same managed profile", async () => {
  const f = await fixture();
  f.switchPayer();
  expect(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  expect(f.posts).toHaveLength(0);
});

it.each([
  ["quota_refusal", "subscription_window_exhausted"],
  ["undated_quota_refusal", REOPENING_UNKNOWN_REFUSAL_CODE],
] as const)(
  "preserves %s and blocks the next send despite the previously positive balance",
  async (mode, code) => {
    const f = await fixture();
    f.reply.mode = mode;
    const refused = await f.run(pinA, f.approval);
    expect(refused).toMatchObject({
      state: "failed",
      dispatch: { state: "response_received", creditAdmission: f.creditAdmission },
      problem: {
        code: "subscription_window_exhausted",
        context: { vendorCode: "usage_limit_reached" },
      },
      cost: { cashUsd: null, valuationUsd: null },
    });
    expect(await f.run(pinA, f.approval)).toMatchObject({ ...noSend, problem: { code } });
    expect(f.posts).toHaveLength(1);
  },
);

it.each(["usage_not_included_http", "usage_not_included_sse"] as const)(
  "%s becomes a real Codex refusal and blocks an independent next send",
  async (mode) => {
    const f = await fixture();
    f.reply.mode = mode;
    const first = await f.run(pinA, f.approval, "first-usage-refusal");
    const next = await f.run(pinA, f.approval, "independent-next-send");
    expect(f.posts.map(({ account }) => account)).toEqual(["a"]);
    expect(first).toMatchObject({
      state: "failed",
      dispatch: { state: "response_received", creditAdmission: f.creditAdmission },
      problem: {
        code: "vendor_limit_rejected",
        retryable: false,
        context: { vendorCode: "usage_not_included" },
      },
    });
    expect(first.problem?.context).not.toHaveProperty("resetsAt");
    expect(next).toMatchObject({
      ...noSend,
      problem: { code: REOPENING_UNKNOWN_REFUSAL_CODE },
    });
  },
);

function setCreditHeaders(headers: Headers, balance: string | null) {
  headers.set("x-codex-credits-has-credits", "false");
  headers.set("x-codex-credits-unlimited", "0");
  if (balance !== null) headers.set("x-codex-credits-balance", balance);
}

it.each(["0", null])(
  "Codex raw depletion: a successful response with balance %s blocks the next operation",
  async (balance) => {
    const f = await fixture();
    setCreditHeaders(f.reply.headers, balance);
    // This observation is not a full quota poll. Unconsumed rate-window headers
    // must not turn the active spent window into ordinary availability.
    f.reply.headers.set("x-codex-primary-used-percent", "20");
    f.reply.headers.set("x-codex-primary-reset-at", "1");
    const first = await f.run(pinA, f.approval, "successful-credit-send");
    const next = await f.run(pinA, f.approval, "separate-after-depletion");
    expect(first).toMatchObject({
      state: "succeeded",
      problem: null,
      dispatch: { state: "response_received", creditAdmission: f.creditAdmission },
      cost: { knowledge: "unknown", cashUsd: null },
    });
    expect(first.response.state).toBe("ready");
    if (first.response.state === "ready") {
      expect(f.sql.graph.resources.readModel(first.response.ref).toString("utf8")).not.toContain(
        "x-codex-credits",
      );
    }
    expect(next.id).not.toBe(first.id);
    expect(next).toMatchObject(exhausted);
    expect(f.posts.map(({ account }) => account)).toEqual(["a"]);

    await f.observe(100, false);
    expect(await f.run(pinA, f.approval)).toMatchObject({
      state: "succeeded",
      dispatch: { creditAdmission: f.creditAdmission },
    });
  },
);

it.each([
  ["missing flag", null, "0"],
  ["contradictory amount", "0", "4.25"],
  ["malformed amount", "0", "not-a-number"],
] as const)(
  "Codex raw depletion: %s does not invalidate a paired balance",
  async (_label, unlimited, balance) => {
    const f = await fixture();
    setCreditHeaders(f.reply.headers, balance);
    if (unlimited === null) f.reply.headers.delete("x-codex-credits-unlimited");
    expect(await f.run(pinA, f.approval)).toMatchObject({ state: "succeeded" });
    expect(await f.run(pinA, f.approval)).toMatchObject({
      state: "succeeded",
      dispatch: { creditAdmission: f.creditAdmission },
    });
    expect(f.posts.map(({ account }) => account)).toEqual(["a", "a"]);
  },
);

it.each(["payer", "generation"] as const)(
  "Codex raw depletion: ignores a response after its %s changed",
  async (changed) => {
    const f = await fixture();
    setCreditHeaders(f.reply.headers, "0");
    f.beforeResponse.mockImplementationOnce(() => {
      if (changed === "payer") f.switchPayer();
      else f.sql.graph.accounts.unusable.credentials.clearSubject("codex", "a");
    });
    expect(await f.run(pinA, f.approval)).toMatchObject({ state: "succeeded" });
    if (changed === "payer") f.restorePayer();
    expect(await f.run(pinA, f.approval)).toMatchObject({
      state: "succeeded",
      dispatch: { creditAdmission: f.creditAdmission },
    });
    expect(f.posts.map(({ account }) => account)).toEqual(["a", "a"]);
  },
);

it("Codex raw depletion: positive headers cannot supply missing paired credit proof", async () => {
  const f = await fixture();
  await f.observe(85, true);
  setCreditHeaders(f.reply.headers, "4.25");
  f.reply.headers.set("x-codex-credits-has-credits", "true");
  f.beforeResponse.mockImplementationOnce(async () => {
    await f.observe(100, false, null);
  });
  const first = await f.run(pinA);
  expect(first).toMatchObject({ state: "succeeded", dispatch: { state: "response_received" } });
  expect(first.dispatch).not.toHaveProperty("creditAdmission");
  expect(await f.run(pinA, f.approval)).toMatchObject(exhausted);
  expect(f.posts.map(({ account }) => account)).toEqual(["a"]);
});

it("replays an unknown credit send with the exact original approval and never sends it twice", async () => {
  const f = await fixture();
  f.reply.mode = "unknown";
  const key = "credit-unknown";
  const first = await f.run(pinA, f.approval, key);
  expect(first).toMatchObject({
    state: "interrupted",
    dispatch: { state: "unknown", creditAdmission: f.creditAdmission },
    problem: { code: "transport_unknown" },
    cost: { cashUsd: null, valuationUsd: null },
  });
  await f.set(false);
  expect(await f.run(pinA, f.approval, key)).toEqual(first);
  await expect(f.run(pinA, undefined, key)).rejects.toMatchObject({ code: "idempotency_conflict" });
  expect(f.posts).toHaveLength(1);
});
