import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadableStream } from "node:stream/web";
import { describe, expect, it, vi } from "vitest";
import { afterEachClosed } from "./test-support/after-each-closed.js";
import { updateGlobalConfig } from "@claudexor/config";
import { noProjectRepoRoot } from "@claudexor/util";
import { accountPoolsProjection } from "./accounts-projection.js";
import type { ModelAdapter } from "@claudexor/core";
import {
  AccountObservationLedger,
  createAccountEvidence,
  CredentialUnusableLedger,
  DaemonClient,
  DaemonServer,
  ModelCapabilityLedger,
  QuotaRegistry,
} from "@claudexor/daemon";
import { createCodexAdapter } from "@claudexor/harness-codex";
import { providerProblem, readResponsesStream } from "../../harness-codex/src/responses.js";
import {
  ControlAccountRoutingEvidenceResponse,
  CredentialProfile,
  GlobalConfig,
  ModelCallRequest,
  isModelOperation,
  type CredentialProfileStatus,
  type ModelCallResult,
  type ModelCatalogEntry,
} from "@claudexor/schema";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { createCredentialProfilesService } from "./accounts-services.js";
import { createModelServices } from "./model-services.js";

const cleanups: Array<() => Promise<void>> = [];
const removals: string[] = [];

afterEachClosed(async () => {
  const owned = removals.splice(0);
  for (const close of cleanups.splice(0).reverse()) await close();
  return () => {
    for (const dir of owned) rmSync(dir, { recursive: true, force: true });
  };
});

function sseResponse(payload: unknown): Response {
  const bytes = new TextEncoder().encode(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.close();
          return;
        }
        sent = true;
        controller.enqueue(bytes);
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

function modelEntry(id = "gpt-6.2-sol"): ModelCatalogEntry {
  return {
    id,
    label: id,
    isDefault: true,
    contextWindow: 272_000,
    maxContextWindow: 872_000,
    maxOutputTokens: null,
    inputModalities: ["text"],
    reasoningEfforts: ["high"],
    defaultReasoningEffort: "high",
    supportedOptions: ["toolChoice", "cacheKey", "reasoningEffort"],
  };
}

async function setup(args: {
  profiles: Array<{ id: string; fingerprint: string | null; ready?: boolean }>;
  onInvoke: (
    profileId: string,
    fingerprint: string | null,
    request: ModelCallRequest,
  ) => Promise<ModelCallResult>;
}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-mfo-")));
  const sql = await sqlFixture(root);
  const commands = sql.graph.commands;
  const quota = new QuotaRegistry(sql.graph.globalEvents);
  const unusable = new CredentialUnusableLedger();
  const clock = { now: Date.now() };
  const observations = new AccountObservationLedger(
    () => new Date(clock.now),
    () => false,
    unusable.credentials,
  );
  const capabilities = new ModelCapabilityLedger(unusable.credentials, () => clock.now);
  const fpById = new Map(args.profiles.map((p) => [p.id, p.fingerprint]));
  const readyById = new Map(args.profiles.map((p) => [p.id, p.ready ?? true]));
  const profiles = args.profiles.map((p) =>
    CredentialProfile.parse({
      profile_id: p.id,
      harness_id: "codex",
      display_name: p.id,
      credential_kind: "config_dir_login",
      isolation_locator: join(root, p.id),
    }),
  );
  const cfg = GlobalConfig.parse({ credential_profiles: profiles });
  const probe = vi.fn<(p: CredentialProfile) => Promise<CredentialProfileStatus>>(async (p) => ({
    profile_id: p.profile_id,
    harness_id: p.harness_id,
    availability: readyById.get(p.profile_id) ? "available" : "unavailable",
    verification: readyById.get(p.profile_id) ? "passed" : "not_run",
    verification_source: "local_store",
    detail: "fixture",
    last_verified_at: null,
  }));
  const dispatchedProfiles: string[] = [];
  const adapter: ModelAdapter = {
    id: "codex",
    inventoryAbsence: "advisory",
    catalog: async ({ profile }) => ({
      source: "codex",
      credentialProfileId: profile.profile_id,
      accountFingerprint: fpById.get(profile.profile_id) ?? null,
      observedAt: new Date(clock.now).toISOString(),
      sourceProgram: null,
      provenance: "provider_http",
      clientVersion: "0.156.1",
      clientVersionSource: "verified_transport",
      models: [modelEntry()],
    }),
    invoke: async (request, context) => {
      const fp = fpById.get(context.profile.profile_id) ?? null;
      const route = {
        source: "codex",
        credentialProfileId: context.profile.profile_id,
        accountFingerprint: fp,
        model: request.model,
      };
      await context.onDispatch(route);
      dispatchedProfiles.push(context.profile.profile_id);
      return args.onInvoke(context.profile.profile_id, fp, request);
    },
  };
  const socket =
    process.platform === "win32"
      ? `\\\\.\\pipe\\cx-mfo-${randomUUID()}`
      : join(root, "daemon.sock");
  const client = new DaemonClient(socket, "fixture-control");
  const services = createModelServices({
    commands,
    resourceQueries: commands.queries,
    resources: () => sql.graph.resources,
    client,
    quota: () => quota,
    config: () => cfg,
    unusable,
    observations,
    capabilities,
    migrationGate: () => null,
    registry: new Map([
      ["codex", { ...createCodexAdapter(), program: undefined, probeCredentialProfile: probe }],
    ]),
    sources: [{ adapter, label: "Codex", credentialHarness: "codex" }],
  });
  const server = new DaemonServer({
    socketPath: socket,
    token: "fixture-control",
    commands,
    runner: (params, ctx) =>
      isModelOperation(params)
        ? services.operations.execute(params, ctx)
        : Promise.resolve({ lifecycle: "succeeded" }),
    onCommandTerminal: (record) => services.operations.onCommandTerminal(record),
  });
  await server.start();
  removals.push(root);
  cleanups.push(async () => {
    services.close();
    await server.stop();
    await sql.close();
  });

  const run = async (
    account: ModelCallRequest["account"] = { mode: "auto" },
    extra: Partial<ModelCallRequest> = {},
  ) => {
    const ref = await sql.graph.resources.publishModel(
      Buffer.from(
        JSON.stringify(
          ModelCallRequest.parse({
            source: "codex",
            model: "gpt-6.2-sol",
            account,
            messages: [{ role: "user", content: "ping" }],
            ...extra,
          }),
        ),
      ),
    );
    const started = await services.routes.createModelOperation(
      ref,
      randomUUID(),
      undefined,
      undefined,
      undefined,
      true,
      true,
    );
    await vi.waitFor(
      async () =>
        expect(["queued", "running"]).not.toContain(
          (await services.routes.getModelOperation(started.id)).state,
        ),
      { timeout: 10_000 },
    );
    return services.routes.getModelOperation(started.id);
  };

  return {
    cfg,
    probe,
    root,
    quota,
    observations,
    capabilities,
    dispatchedProfiles,
    profiles,
    clock,
    run,
    routingEvidence: createCredentialProfilesService(() => quota, {
      ...sql.graph.accounts,
      unusable,
      observations,
      capabilities,
    }).accountRoutingEvidence,
  };
}

function okResult(profileId: string, fingerprint: string | null): ModelCallResult {
  return {
    outcome: "completed",
    message: { role: "assistant", content: "ok" },
    route: {
      source: "codex",
      credentialProfileId: profileId,
      accountFingerprint: fingerprint,
      model: "gpt-6.2-sol",
    },
    usage: {
      input_tokens: 10,
      output_tokens: 2,
      cached_input_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
    },
    appliedOptions: {},
    problem: null,
    cost: {
      knowledge: "unknown",
      billing: "unknown",
      source: "codex.responses",
      provenance: ["fixture"],
      estimatedUsd: null,
      cashUsd: null,
      valuationUsd: null,
      valuationKnowledge: "unknown",
    },
  };
}

describe("Model failure observations, SSE retry-after, QuotaRegistry gating & duplicate identities", () => {
  it("replays the exact Dec 10 SSE server_is_overloaded frame: zero QuotaRegistry poisoning, alias demotion, clean sibling routing & clear on service", async () => {
    const incidentEvent = {
      type: "error",
      sequence_number: 3,
      error: {
        message: "Our servers are currently overloaded. Please try again later.",
        type: "service_unavailable_error",
        param: null,
        code: "server_is_overloaded",
        headers: { "retry-after": "364", "retry-after-ms": "364000" },
      },
    };
    const overloadIds = new Set(["alias-a", "alias-b"]);
    const f = await setup({
      profiles: [
        { id: "alias-a", fingerprint: "0123456789ab" },
        { id: "alias-b", fingerprint: "0123456789ab" },
        { id: "gptpro8", fingerprint: "fp-gptpro8" },
      ],
      onInvoke: async (profileId, fingerprint) => {
        if (overloadIds.has(profileId)) {
          return readResponsesStream(
            sseResponse(incidentEvent),
            {
              source: "codex",
              credentialProfileId: profileId,
              accountFingerprint: fingerprint,
              model: "gpt-6.2-sol",
            },
            false,
            { typedRefusals: true },
            () => f.clock.now,
          );
        }
        return okResult(profileId, fingerprint);
      },
    });
    // Pre-seed known alias fingerprint as local store seeding does on real installs.
    f.observations.noteFingerprint("codex", "alias-a", "0123456789ab");
    f.observations.noteFingerprint("codex", "alias-b", "0123456789ab");

    // 1. First Auto call picks lexical-first alias-a and hits SSE overload.
    const first = await f.run();
    expect(first.state).toBe("failed");
    expect(first.problem?.code).toBe("provider_failed");
    expect(first.problem?.context.vendorCode).toBe("server_is_overloaded");
    expect(first.problem?.context.retryAfterMs).toBe(364_000);
    expect(first.problem?.context.resetsAt).toBeUndefined();
    expect(first.problem?.context.failure).toEqual({
      cause: "overload",
      scope: "unknown",
      generation: "unknown",
      retryAfterMs: 364_000,
      otherCleanAccountsAvailable: true,
    });
    // CRITICAL: QuotaRegistry must NOT receive any reactive cooldown on overload!
    expect(f.quota.read().snapshots).toEqual([]);
    expect(f.observations.liveOverloads()).toMatchObject([
      {
        profile_id: "alias-a",
        account_fingerprint: "0123456789ab",
        cause: "overload",
        expires_at: new Date(f.clock.now + 364_000).toISOString(),
      },
    ]);
    updateGlobalConfig((cfg) => ({ ...cfg, credential_profiles: f.profiles }));
    const evidence = ControlAccountRoutingEvidenceResponse.parse(
      await f.routingEvidence({ observations: true }),
    );
    expect(evidence.overloads).toMatchObject([
      {
        harness_id: "codex",
        profile_id: "alias-a",
        requested_model: "gpt-6.2-sol",
        account_fingerprint: "0123456789ab",
        cause: "overload",
        observed_at: new Date(f.clock.now).toISOString(),
        expires_at: new Date(f.clock.now + 364_000).toISOString(),
      },
    ]);
    expect(evidence.duplicateIdentities).toEqual([
      {
        harness_id: "codex",
        account_fingerprint: "0123456789ab",
        profile_ids: ["alias-a", "alias-b"],
      },
    ]);

    // 2. Second Auto call skips BOTH alias-a AND its alias alias-b,
    //    landing directly on clean sibling gptpro8!
    const second = await f.run();
    expect(second.state).toBe("succeeded");
    expect(f.dispatchedProfiles).toEqual(["alias-a", "gptpro8"]);

    // 3. When gptpro8 also overloads, otherCleanAccountsAvailable becomes false,
    //    and the pool STILL never exhausts (ordering-only!).
    overloadIds.add("gptpro8");
    f.clock.now += 1000;
    const third = await f.run();
    expect(third.state).toBe("failed");
    expect(third.problem?.context.failure).toMatchObject({
      cause: "overload",
      otherCleanAccountsAvailable: false,
    });
    expect(f.quota.read().snapshots).toEqual([]);

    // 4. All accounts marked: a 4th Auto call still dispatches (oldest-marked first), never credential_pool_exhausted.
    overloadIds.clear();
    const fourth = await f.run();
    expect(fourth.state).toBe("succeeded");
    expect(fourth.dispatch.route?.credentialProfileId).toBe("alias-a");
    // Service on alias-a immediately clears its overload mark.
    expect(f.observations.liveOverloads().map((o) => o.profile_id)).toEqual(["gptpro8"]);
  });

  it("reports otherCleanAccountsAvailable=false when the only other profile is a duplicate fingerprint alias or unready", async () => {
    const incidentEvent = {
      type: "error",
      error: {
        type: "service_unavailable_error",
        code: "server_is_overloaded",
        headers: { "retry-after": "120" },
      },
    };
    const f = await setup({
      profiles: [
        { id: "alias_a", fingerprint: "same-fp" },
        { id: "alias_b", fingerprint: "same-fp" },
        { id: "logged_out_c", fingerprint: "distinct-fp", ready: false },
      ],
      onInvoke: async (profileId, fingerprint) =>
        readResponsesStream(
          sseResponse(incidentEvent),
          {
            source: "codex",
            credentialProfileId: profileId,
            accountFingerprint: fingerprint,
            model: "gpt-6.2-sol",
          },
          false,
          { typedRefusals: true },
          () => f.clock.now,
        ),
    });
    f.observations.noteFingerprint("codex", "alias_a", "same-fp");
    f.observations.noteFingerprint("codex", "alias_b", "same-fp");
    f.observations.noteFingerprint("codex", "logged_out_c", "distinct-fp");

    const failed = await f.run();
    expect(failed.problem?.context.failure).toEqual({
      cause: "overload",
      scope: "unknown",
      generation: "unknown",
      retryAfterMs: 120_000,
      otherCleanAccountsAvailable: false,
    });
    expect(f.observations.duplicateIdentities(f.profiles)).toEqual([
      { harness_id: "codex", account_fingerprint: "same-fp", profile_ids: ["alias_a", "alias_b"] },
    ]);
  });

  it("makes a bound preferred Auto account yield on overload while explicit pins never record or yield", async () => {
    let failA = true;
    const f = await setup({
      profiles: [
        { id: "a", fingerprint: "fp-a" },
        { id: "b", fingerprint: "fp-b" },
      ],
      onInvoke: async (profileId, fingerprint) => {
        if (profileId === "a" && failA) {
          return {
            ...okResult(profileId, fingerprint),
            outcome: "failed",
            message: null,
            route: {
              source: "codex",
              credentialProfileId: profileId,
              accountFingerprint: fingerprint,
              model: null,
            },
            problem: providerProblem(
              503,
              { error: { code: "server_is_overloaded" } },
              new Headers({ "retry-after": "45" }),
              f.clock.now,
            ),
          };
        }
        return okResult(profileId, fingerprint);
      },
    });

    // Explicit pin on "a" fails with 503 + Retry-After: never marks observations, never writes QuotaRegistry.
    const pinned = await f.run({ mode: "pin", profileId: "a" });
    expect(pinned.state).toBe("failed");
    expect(pinned.problem?.context.failure).toEqual({
      cause: "overload",
      scope: "unknown",
      generation: "unknown",
      retryAfterMs: 45_000,
    });
    expect(f.observations.liveOverloads()).toEqual([]);
    expect(f.quota.read().snapshots).toEqual([]);

    // Bound Auto with preferredProfileId: "a" hits 503 overload -> records mark -> next bound Auto yields to "b"!
    const boundFirst = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(boundFirst.state).toBe("failed");
    expect(boundFirst.problem?.context.failure).toMatchObject({
      cause: "overload",
      retryAfterMs: 45_000,
      otherCleanAccountsAvailable: true,
    });
    expect(f.observations.liveOverloads()).toHaveLength(1);
    expect(f.quota.read().snapshots).toEqual([]);

    const boundSecond = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(boundSecond.state).toBe("succeeded");
    expect(boundSecond.dispatch.route?.credentialProfileId).toBe("b");

    // Explicit pin still reaches "a" even while marked.
    failA = false;
    const pinAgain = await f.run({ mode: "pin", profileId: "a" });
    expect(pinAgain.state).toBe("succeeded");
    expect(pinAgain.dispatch.route?.credentialProfileId).toBe("a");
  });

  it("still ingests genuine HTTP 429 rate_limit into QuotaRegistry while gating 5xx overload out", async () => {
    const f = await setup({
      profiles: [{ id: "a", fingerprint: "fp-a" }],
      onInvoke: async (profileId, fingerprint) => ({
        ...okResult(profileId, fingerprint),
        outcome: "failed",
        message: null,
        route: {
          source: "codex",
          credentialProfileId: profileId,
          accountFingerprint: fingerprint,
          model: null,
        },
        problem: providerProblem(
          429,
          { error: { code: "rate_limit_exceeded" } },
          new Headers({ "retry-after": "30" }),
          f.clock.now,
        ),
      }),
    });

    const failed = await f.run();
    expect(failed.problem?.context.failure).toEqual({
      cause: "rate_limit",
      scope: "account",
      generation: "not_started",
      retryAfterMs: 30_000,
    });
    expect(f.observations.liveOverloads()).toEqual([]);
    expect(f.quota.read().snapshots).toHaveLength(1);
  });

  it("omits sibling availability if the overload probe cannot establish readiness", async () => {
    const f = await setup({
      profiles: [
        { id: "a", fingerprint: "fp-a" },
        { id: "b", fingerprint: "fp-b" },
      ],
      onInvoke: async (id, fp) => {
        f.probe.mockClear().mockRejectedValue(new Error("transient login CLI timeout"));
        return {
          ...okResult(id, fp),
          outcome: "failed",
          message: null,
          problem: providerProblem(503, { error: { code: "server_is_overloaded" } }),
        };
      },
    });
    const result = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(f.dispatchedProfiles).toEqual(["a"]);
    expect(f.probe.mock.calls.map(([p]) => p.profile_id)).toEqual(["b"]);
    const failure = result.problem?.context.failure;
    expect(failure).toMatchObject({ cause: "overload" });
    expect(failure).not.toHaveProperty("otherCleanAccountsAvailable");
  });

  it("keeps string_above_max_length distinct from another 400 before generation", async () => {
    let code = "string_above_max_length";
    const f = await setup({
      profiles: [
        { id: "a", fingerprint: "fp-a" },
        { id: "b", fingerprint: "fp-b" },
      ],
      onInvoke: async (id, fp) => {
        const base = okResult(id, fp);
        return {
          ...base,
          outcome: "failed",
          message: null,
          usage: { ...base.usage, output_tokens: 0, reasoning_tokens: 0 },
          route: { ...base.route, model: null },
          problem: providerProblem(
            400,
            { error: { code, headers: { "retry-after-ms": "60000" } } },
            undefined,
            f.clock.now,
          ),
        };
      },
    });
    const failed = await f.run();
    expect(failed.problem?.context.failure).toMatchObject({
      cause: "context_overflow",
      scope: "request",
      generation: "not_started",
    });
    expect(failed.problem?.context).not.toHaveProperty("retryOnOtherAccount");
    expect(f.observations.liveRefusals()).toEqual([]);
    expect(f.quota.read().snapshots).toEqual([]);
    code = "invalid_request";
    const refused = await f.run();
    expect(refused.problem?.context).toMatchObject({ httpStatus: 400, retryOnOtherAccount: true });
    expect(f.observations.liveRefusals()).toMatchObject([{ profile_id: "a" }]);
  });

  it("keeps Orchestrator preProgressPoolEvidence aligned with next_up under server overload and alias marks", async () => {
    const { preProgressPoolEvidence } =
      await import("../../orchestrator/src/pre-progress-refusal.js");
    const { selectFromAccountPool } = await import("@claudexor/orchestrator");
    const accounts = createAccountEvidence();
    const { observations } = accounts;
    const profiles = ["alias-a", "alias-b", "gptpro8"].map((id) =>
      CredentialProfile.parse({
        profile_id: id,
        harness_id: "codex",
        display_name: id,
        credential_kind: "config_dir_login",
        isolation_locator: join(process.env.CLAUDEXOR_CONFIG_DIR!, id),
      }),
    );
    observations.noteFingerprint("codex", "alias-a", "0123456789ab");
    observations.noteFingerprint("codex", "alias-b", "0123456789ab");
    observations.noteFingerprint("codex", "gptpro8", "fp-8");
    observations.recordServerFailure({
      harness_id: "codex",
      profile_id: "alias-a",
      requested_model: "gpt-6.2-sol",
      account_fingerprint: "0123456789ab",
      cause: "overload",
      retry_after_ms: 364_000,
    });
    const memory = {
      live: () => observations.liveRefusals(),
      observations: () => observations.live().filter((r) => r.kind !== "substituted"),
      fingerprints: (h: string) => observations.fingerprintsFor(h),
      generation: (h: string, p: string) => observations.generation(h, p),
      record: () => {},
      clear: () => {},
    };
    const pool = selectFromAccountPool({
      registry: profiles,
      harnessId: "codex",
      snapshots: [],
      readyProfileIds: new Set(profiles.map((p) => p.profile_id)),
      headroomThreshold: 1,
      model: "gpt-6.2-sol",
      ...preProgressPoolEvidence(memory, "codex"),
    });
    expect(pool.outcome).toBe("selected");
    if (pool.outcome === "selected") expect(pool.candidate.profile.profile_id).toBe("gptpro8");
    updateGlobalConfig((cfg) => ({
      ...cfg,
      credential_profiles: profiles,
      harnesses: {
        ...cfg.harnesses,
        codex: { ...cfg.harnesses.codex, default_model: "gpt-6.2-sol" },
      },
    }));
    const pools = await accountPoolsProjection(noProjectRepoRoot(), accounts, [], {
      statuses: [],
      profiles: profiles.map((profile) => ({
        profile,
        status: {
          harness_id: "codex",
          profile_id: profile.profile_id,
          availability: "available",
          verification: "passed",
          verification_source: "local_store",
          detail: "fixture",
          last_verified_at: null,
        },
      })),
    });
    expect(pools.find((p) => p.harness_id === "codex")?.next_up).toEqual({
      kind: "profile",
      profileId: "gptpro8",
    });
  });

  it("retains a marked bound account outside rotation_eligible and prefers the exact bound alias when no distinct clean sibling exists", async () => {
    // 1. Same-identity alias pair ("a" and "z" share fp-shared); bound history belongs to "z".
    // When both are marked and no distinct clean sibling exists, selection prefers "z" over "a".
    const f = await setup({
      profiles: [
        { id: "a", fingerprint: "fp-shared" },
        { id: "z", fingerprint: "fp-shared" },
      ],
      onInvoke: async (profileId, fingerprint) => okResult(profileId, fingerprint),
    });
    f.observations.noteFingerprint("codex", "a", "fp-shared");
    f.observations.noteFingerprint("codex", "z", "fp-shared");
    f.observations.recordServerFailure({
      harness_id: "codex",
      profile_id: "z",
      requested_model: "gpt-6.2-sol",
      account_fingerprint: "fp-shared",
      cause: "overload",
      retry_after_ms: 120_000,
    });
    const bound = await f.run(
      { mode: "auto", preferredProfileId: "z" },
      {
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "prev",
            nativeContinuation: {
              format: "codex.responses.v1",
              route: {
                source: "codex",
                credentialProfileId: "z",
                accountFingerprint: "fp-shared",
                model: "gpt-6.2-sol",
              },
              payload: [{ type: "message", role: "assistant", content: [] }],
            },
          },
          { role: "user", content: "next" },
        ],
      },
    );
    expect(bound.state).toBe("succeeded");
    expect(bound.dispatch.route?.credentialProfileId).toBe("z");

    // 2. Restricted rotation_eligible=[b] where b is logged out and a is ready+marked: a still serves.
    const restricted = await setup({
      profiles: [
        { id: "a", fingerprint: "fp-a" },
        { id: "b", fingerprint: "fp-b", ready: false },
      ],
      onInvoke: async (id, fp) => okResult(id, fp),
    });
    restricted.cfg.harnesses.codex = GlobalConfig.parse({
      harnesses: { codex: { profile_policy: { rotation_eligible: ["b"] } } },
    }).harnesses.codex!;
    restricted.observations.recordServerFailure({
      harness_id: "codex",
      profile_id: "a",
      requested_model: "gpt-6.2-sol",
      account_fingerprint: "fp-a",
      cause: "overload",
      retry_after_ms: 120_000,
    });
    const exhausted = await restricted.run();
    expect(exhausted.problem).toMatchObject({
      code: "auth_required",
      context: { signInAccounts: [{ credentialProfileId: "b", state: "required" }] },
    });
    expect(restricted.dispatchedProfiles).toEqual([]);
    const fallback = await restricted.run({ mode: "auto", preferredProfileId: "a" });
    expect(fallback.state).toBe("succeeded");
    expect(restricted.dispatchedProfiles).toEqual(["a"]);
  });
});
