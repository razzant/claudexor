import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { updateGlobalConfig } from "@claudexor/config";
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
async function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-model-credit-")));
  const previousConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const profiles = ["a", "b"].map((profile_id) =>
    CredentialProfile.parse({
      profile_id,
      harness_id: "codex",
      credential_kind: "config_dir_login",
      display_name: profile_id,
      isolation_locator: join(root, "profiles", profile_id),
      created_at: "2026-01-01T00:00:00.000Z",
    }),
  );
  const writeFixtureIdentity = (profile: CredentialProfile, principal: string) => {
    const home = profile.isolation_locator!;
    mkdirSync(home, { recursive: true });
    const claims = {
      exp: Math.floor(Date.now() / 1000) + 3600,
      "https://api.openai.com/auth": {
        chatgpt_user_id: principal,
        chatgpt_account_id: profile.profile_id,
      },
    };
    writeFileSync(
      join(home, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          account_id: profile.profile_id,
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
  const quota = new QuotaRegistry(
    graph.globalEvents,
    [
      async () => {
        const at = new Date();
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
