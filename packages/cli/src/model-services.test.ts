import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AccountObservationLedger,
  CredentialGeneration,
  CredentialUnusableLedger,
  DaemonClient,
  DaemonServer,
  ModelCapabilityLedger,
  QuotaRegistry,
} from "@claudexor/daemon";
import { createCodexAdapter, createCodexModelAdapter } from "@claudexor/harness-codex";
import { createClaudeAdapter, createClaudeModelAdapter } from "@claudexor/harness-claude";
import {
  ControlGcReceipt,
  ControlProblem,
  CredentialProfile,
  GlobalConfig,
  ModelCallRequest,
  ModelCallResult,
  ModelFailureFact,
  type HarnessModel,
  QuotaAbsence,
  QuotaSnapshot,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  ControlAccountRoutingEvidenceResponse,
  ControlModelOperationDetail,
  isModelOperation,
  type CredentialProfileStatus,
  type ModelCatalogEntry,
  type ControlModelCatalogResponse,
  type ModelInventoryAbsence,
} from "@claudexor/schema";
import {
  SharedRead,
  DOCTOR_TTL_MS,
  observeHarnessProgram,
  programObservationPublisher,
  invalidateProgramObservations,
  bindCredentialMutationWindow,
  type HarnessAdapter,
  type ModelAdapter,
} from "@claudexor/core";
import { createCredentialProfilesService } from "./accounts-services.js";
import { routingEvidenceLines } from "./account-routing-read.js";
import { updateGlobalConfig } from "@claudexor/config";
import {
  accountObservations,
  displayAccountObservation,
  retainAccountProbeObservations,
} from "./account-observations.js";

beforeEach(() => accountObservations.invalidate());

import { ModelLoginReadiness } from "./model-login-readiness.js";
import { createModelServices, defaultModelSources } from "./model-services.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";
import { requestBodyText } from "../../harness-codex/src/test-support/request-body.js";
import { wav } from "../../harness-codex/src/test-support/wav.js";
import { computeCodexAccountFingerprint } from "../../harness-codex/src/model-auth.js";
import { chunks } from "../../daemon/src/store/test-support/resource-fixture.js";

const cleanups: Array<() => Promise<void>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  // This test's removals, taken before its closes: a later test never runs them.
  const ownedRemovals = removals.splice(0).reverse();
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

type ClaudeSeams = NonNullable<Parameters<typeof createClaudeModelAdapter>[0]>;

function model(id = "test-model"): ModelCatalogEntry {
  return {
    id,
    label: null,
    isDefault: true,
    contextWindow: 272000,
    maxContextWindow: 872000,
    maxOutputTokens: null,
    inputModalities: ["text"],
    reasoningEfforts: ["medium"],
    defaultReasoningEffort: "medium",
    supportedOptions: [],
  };
}

async function fixture(
  options: {
    lazy?: boolean;
    adapter?: ModelAdapter;
    inventoryAbsence?: ModelInventoryAbsence;
    nativeAdapter?: HarnessAdapter;
    /** Omit `sources` so the host's default model transports are composed. */
    defaultSources?: boolean;
    /** Also offer opt-in Claude: its real model adapter with these seams, one synthetic login. */
    claude?: ClaudeSeams;
    /** More synthetic Claude logins, `claude-02` to this number. */
    claudeLogins?: number;
    /** What the native Claude adapter declares besides its login probe. */
    claudeNative?: Partial<HarnessAdapter>;
  } = {},
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-ms-")));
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
  const refusals = {
    live: () => observations.liveRefusals(),
    record: (value: Parameters<AccountObservationLedger["recordRefusal"]>[0]) =>
      observations.recordRefusal(value),
    clear: (harnessId: string, profileId: string, model: string | null) =>
      observations.clearServed(harnessId, profileId, model),
  };
  const substitutions = {
    live: () => observations.liveSubstitutions(),
    record: (value: Parameters<AccountObservationLedger["recordSubstitution"]>[0]) =>
      observations.recordSubstitution(value),
  };
  // The model each account's terminal response discloses; absent = the requested one.
  const served: Record<string, string | null> = {};
  // Accounts whose terminal response ran out of room rather than completing.
  const incomplete = new Set<string>();
  const resources = vi.fn(() => sql.graph.resources);
  const profiles = ["a", "b"].map((id) =>
    CredentialProfile.parse({
      profile_id: id,
      harness_id: "codex",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: join(root, id),
    }),
  );
  // A synthetic config-dir login (no credential), inside the owned root the locator check requires.
  let claudeLogin: CredentialProfile | null = null;
  if (options.claude) {
    const owned = realpathSync.native(process.env.CLAUDEXOR_CONFIG_DIR!);
    const claudeDir = mkdtempSync(join(owned, "cx-ms-claude-"));
    removals.push(() => rmSync(claudeDir, { recursive: true, force: true }));
    claudeLogin = CredentialProfile.parse({
      profile_id: "claude-a",
      harness_id: "claude",
      display_name: "claude-a",
      credential_kind: "config_dir_login",
      isolation_locator: claudeDir,
    });
  }
  const moreClaude = Array.from({ length: (options.claudeLogins ?? 1) - 1 }, (_, i) => {
    const id = `claude-${String(i + 2).padStart(2, "0")}`;
    const locator = join(claudeLogin!.isolation_locator!, id);
    mkdirSync(locator);
    return { ...claudeLogin!, profile_id: id, display_name: id, isolation_locator: locator };
  });
  const cfg = GlobalConfig.parse({
    credential_profiles: claudeLogin ? [...profiles, claudeLogin, ...moreClaude] : profiles,
  });
  const catalogModels: Record<string, ModelCatalogEntry[]> = { a: [model()], b: [model()] };
  const failures: Record<string, string> = {};
  // The vendor-shaped `context` each account's typed refusal carries. A
  // vendor-named reset by default; a test that means a different vendor fact
  // (an HTTP status, say) declares it per account, as the live producer does.
  const vendorReset = { resetsAt: new Date(Date.now() + 60000).toISOString() };
  const failureContext: Record<string, Record<string, unknown>> = {};
  const probe = vi.fn<(profile: CredentialProfile) => Promise<CredentialProfileStatus>>(
    async (profile) => ({
      profile_id: profile.profile_id,
      harness_id: profile.harness_id,
      availability: "available" as const,
      verification: "passed" as const,
      verification_source: "local_store" as const,
      detail: "test profile ready",
      last_verified_at: null,
    }),
  );
  // Same stub as Codex: the account probe is faked, the native program is not read.
  const claudeNative: Array<[string, HarnessAdapter]> = options.claude
    ? [
        [
          "claude",
          {
            ...createClaudeAdapter(),
            program: undefined,
            probeCredentialProfile: probe,
            ...options.claudeNative,
          },
        ],
      ]
    : [];
  // The host's default Claude entry (label, harness, processing) around the real adapter, with seams.
  const defaults = options.claude
    ? defaultModelSources({ CLAUDEXOR_CLAUDE_MODEL_SOURCE: "on" })
    : [];
  const defaultClaude = defaults.find((source) => source.adapter.id === "claude") ?? null;
  const claudeSource = options.claude
    ? [
        {
          ...defaultClaude!,
          adapter: createClaudeModelAdapter({
            scratchRoot: () => join(root, "claude-scratch"),
            // The installed binary's live `--effort` ladder, without a real `--help`.
            probeEffortLevels: async () => ({
              levels: ["low", "medium", "high", "xhigh", "max"],
              live: true,
            }),
            detectVersion: async () => "2.1.340",
            // Nor the machine's own `claude`: the installed program stays unknown.
            observeProgram: async () => ({
              selection: null,
              program: null,
              key: "no-program",
              versionSource: "unknown" as const,
            }),
            ...options.claude,
          }),
        },
      ]
    : [];
  const catalog = vi.fn<ModelAdapter["catalog"]>(async ({ profile }) => ({
    source: "codex",
    credentialProfileId: profile.profile_id,
    accountFingerprint: profile.profile_id,
    observedAt: new Date().toISOString(),
    sourceProgram: null,
    provenance: "fixture exact catalog",
    clientVersion: "0.156.1",
    clientVersionSource: "verified_transport",
    models: catalogModels[profile.profile_id]!,
  }));
  const invoke = vi.fn<ModelAdapter["invoke"]>(async (request, context) => {
    expect(context.catalog).toMatchObject({
      source: "codex",
      credentialProfileId: context.profile.profile_id,
      accountFingerprint: context.profile.profile_id,
    });
    const route = {
      source: "codex",
      credentialProfileId: context.profile.profile_id,
      accountFingerprint: context.profile.profile_id,
      model: request.model,
    };
    await context.onDispatch(route);
    const code = failures[context.profile.profile_id];
    return ModelCallResult.parse({
      outcome: code
        ? "failed"
        : incomplete.has(context.profile.profile_id)
          ? "incomplete"
          : "completed",
      message: code ? null : { role: "assistant", content: "own model reply" },
      route:
        context.profile.profile_id in served
          ? { ...route, model: served[context.profile.profile_id] }
          : route,
      usage: code ? {} : { input_tokens: 5, output_tokens: 3 },
      cost: {
        knowledge: "unknown",
        billing: "unknown",
        source: "fixture",
        provenance: ["fixture"],
      },
      appliedOptions: {},
      problem: code
        ? {
            code,
            message: "fixture refusal",
            retryable: false,
            context: failureContext[context.profile.profile_id] ?? vendorReset,
          }
        : null,
    });
  });
  const socket =
    process.platform === "win32" ? `\\\\.\\pipe\\cx-ms-${randomUUID()}` : join(root, "daemon.sock");
  const client = new DaemonClient(socket, "fixture-control");
  const warn = vi.fn();
  const services = createModelServices({
    commands,
    resourceQueries: commands.queries,
    resources,
    client,
    quota: () => quota,
    config: () => cfg,
    unusable,
    observations,
    capabilities,
    warn,
    migrationGate: () => null,
    // These provider/readiness stubs read no native program; program-observation tests own that boundary.
    registry: new Map<string, HarnessAdapter>([
      [
        "codex",
        options.nativeAdapter ?? {
          ...createCodexAdapter(),
          program: undefined,
          probeCredentialProfile: probe,
        },
      ],
      ...claudeNative,
    ]),
    ...(options.defaultSources
      ? {}
      : {
          sources: [
            {
              adapter: options.adapter ?? {
                id: "codex",
                inventoryAbsence: options.inventoryAbsence,
                catalog,
                invoke,
              },
              label: "Codex",
              credentialHarness: "codex",
            },
            ...claudeSource,
          ],
        }),
  });
  const agentRunner = vi.fn(async () => ({ lifecycle: "succeeded" }));
  const server = new DaemonServer({
    socketPath: socket,
    token: "fixture-control",
    commands,
    runner: (params, context) =>
      isModelOperation(params) ? services.operations.execute(params, context) : agentRunner(),
    onCommandTerminal: (record) => services.operations.onCommandTerminal(record),
  });
  if (!options.lazy) await server.start();
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  cleanups.push(async () => {
    services.close();
    // Every adapter built here (the defaults' Codex too) may subscribe to
    // program observations; none outlives its fixture.
    for (const source of [...defaults, ...claudeSource]) source.adapter.close?.();
    await server.stop();
    await sql.close();
  });
  const run = async (
    account: ModelCallRequest["account"] = { mode: "auto" },
    changes: Partial<ModelCallRequest> = {},
    captureRoutingEvidence = true,
    typedRefusals?: boolean,
    includeModelLimits?: boolean,
  ) => {
    const ref = await resources().publishModel(
      Buffer.from(
        JSON.stringify(
          ModelCallRequest.parse({
            source: "codex",
            model: "test-model",
            account,
            messages: [{ role: "system", content: "own prompt" }],
            ...changes,
          }),
        ),
      ),
    );
    // A routing-aware host asks for routing evidence; strict legacy shapes are tested separately.
    const started = await services.routes.createModelOperation(
      ref,
      randomUUID(),
      undefined,
      undefined,
      undefined,
      captureRoutingEvidence ? true : undefined,
      typedRefusals,
      undefined,
      includeModelLimits,
    );
    // Dispatch waits on the store's durable barrier (one flusher pass, 200 ms cadence);
    // vitest's 1 s default is too tight for that on a contended host.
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
    root,
    capabilities,
    observations,
    refusals,
    routingStatus: createCredentialProfilesService(() => quota, {
      ...sql.graph.accounts,
      capabilities,
      observations,
    }).accountRoutingEvidence,
    services,
    resources,
    profiles,
    claudeLogin,
    cfg,
    catalogModels,
    failures,
    failureContext,
    catalog,
    invoke,
    probe,
    quota,
    unusable,
    substitutions,
    served,
    incomplete,
    clock,
    client,
    warn,
    agentRunner,
    run,
  };
}

describe("production model service composition", () => {
  it("model operations and catalog selection judge each window at the decision (#457)", async () => {
    const f = await fixture();
    f.cfg.harnesses.codex = GlobalConfig.parse({
      harnesses: {
        codex: {
          profile_policy: {
            limit_action: "rotate",
            rotation_eligible: [],
            headroom_threshold: 0.9,
          },
        },
      },
    }).harnesses.codex!;
    // A three-minute-old reading: the short window reset a minute ago, the
    // weekly window is current at 95% against the 90% reserve.
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    f.quota.upsert({
      subject: {
        harness: "codex",
        credential_route: "vendor_native",
        plan_label: null,
        subject_id: "a",
      },
      source: "codex_app_server",
      observed_at: at(-3 * 60_000),
      freshness: "fresh",
      constraints: [
        {
          id: "codex:primary",
          label: "5h",
          used_ratio: 1,
          window_seconds: 18_000,
          resets_at: at(-60_000),
          cooldown_until: null,
        },
        {
          id: "codex:secondary",
          label: "weekly",
          used_ratio: 0.95,
          window_seconds: 604_800,
          resets_at: at(3 * 86_400_000),
          cooldown_until: null,
        },
      ],
    });
    // Display keeps aggregate aging; selection does not lose the weekly reserve.
    expect(f.quota.read().snapshots[0]?.freshness).toBe("stale");
    const pinned = await f.run({ mode: "pin", profileId: "a" });
    expect(pinned.problem).toMatchObject({
      code: "subscription_window_exhausted",
      context: { refusal_basis: "owner_reserve", constraint_id: "codex:secondary" },
    });
    expect(pinned.dispatch.state).toBe("not_started");
    expect((await f.run()).dispatch.route?.credentialProfileId).toBe("b");
    expect((await f.services.routes.modelCatalog("codex")).credentialProfileId).toBe("b");
    expect(f.invoke.mock.calls.every(([, context]) => context.profile.profile_id === "b")).toBe(
      true,
    );
  });

  it("a model call and its catalog take the account whose week ends first when asked to (INV-135)", async () => {
    const f = await fixture();
    const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    for (const [id, used_ratio, days] of [
      ["a", 0.1, 6],
      ["b", 0.6, 1],
    ] as const)
      f.quota.upsert({
        subject: {
          harness: "codex",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: id,
        },
        source: "codex_app_server",
        observed_at: at(0),
        freshness: "fresh",
        constraints: [
          {
            id: "codex:secondary",
            label: "weekly",
            used_ratio,
            window_seconds: 604_800,
            resets_at: at(days),
            cooldown_until: null,
          },
        ],
      });
    const account = async () => [
      (await f.run()).dispatch.route?.credentialProfileId,
      (await f.services.routes.modelCatalog("codex")).credentialProfileId,
    ];
    expect(await account()).toEqual(["a", "a"]);
    f.cfg.harnesses.codex = GlobalConfig.parse({
      harnesses: { codex: { profile_policy: { order: "weekly_reset_first" } } },
    }).harnesses.codex!;
    expect(await account()).toEqual(["b", "b"]);
    expect((await f.run({ mode: "pin", profileId: "a" })).dispatch.route).toMatchObject({
      credentialProfileId: "a",
    });
  });

  /** Save these rules for Codex accounts, as Settings does. */
  const savePolicy = (f: Awaited<ReturnType<typeof fixture>>, profile_policy: object) => {
    const { credential_profiles } = f.cfg;
    f.cfg.harnesses.codex = GlobalConfig.parse({
      credential_profiles,
      harnesses: { codex: { profile_policy } },
    }).harnesses.codex!;
  };
  /** The provider proved that a and b spend one allowance. */
  const shareAllowance = (f: Awaited<ReturnType<typeof fixture>>) => {
    const read = f.quota.readAdmission.bind(f.quota);
    const accountFacts = ["a", "b"].map((profile_id) => ({
      harness_id: "codex",
      profile_id,
      shared_key: "one-workspace",
    }));
    vi.spyOn(f.quota, "readAdmission").mockImplementation((now) => ({
      ...read(now),
      accountFacts,
    }));
  };

  it("a model call and its catalog keep the owner's rules for single accounts (INV-135)", async () => {
    const f = await fixture();
    const observed_at = new Date().toISOString();
    const resets_at = new Date(Date.now() + 86_400_000).toISOString();
    for (const [subject_id, used_ratio] of [
      ["a", 0.1],
      ["b", 0.6],
    ] as const)
      f.quota.upsert({
        subject: {
          harness: "codex",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id,
        },
        source: "codex_app_server",
        observed_at,
        freshness: "fresh",
        constraints: [
          {
            id: "codex:secondary",
            label: "weekly",
            used_ratio,
            window_seconds: 604_800,
            resets_at,
            cooldown_until: null,
          },
        ],
      });
    /** The account that a call was sent on, or why nothing was sent. */
    const sent = async (account?: ModelCallRequest["account"]) => {
      const { dispatch, problem } = await f.run(account);
      return dispatch.route?.credentialProfileId ?? problem;
    };
    const catalog = async () => (await f.services.routes.modelCatalog("codex")).credentialProfileId;
    const pinA = { mode: "pin", profileId: "a" } as const;
    expect([await sent(), await catalog()]).toEqual(["a", "a"]);
    savePolicy(f, { accounts: { a: { role: "manual" } } });
    expect([await sent(), await catalog(), await sent(pinA)]).toEqual(["b", "b", "a"]);
    // A weekly reserve holds for a pin too.
    savePolicy(f, { accounts: { a: { weekly_keep_percent: 95 } } });
    expect([await sent(), await catalog()]).toEqual(["b", "b"]);
    expect(await sent(pinA)).toMatchObject({
      code: "subscription_window_exhausted",
      context: { refusal_basis: "owner_reserve", constraint_id: "codex:secondary" },
    });
    // With both held back the refusal names each rule, and nothing was sent.
    const calls = f.invoke.mock.calls.length;
    savePolicy(f, { accounts: { a: { role: "manual" }, b: { weekly_keep_percent: 40 } } });
    expect(await sent()).toMatchObject({
      message: expect.stringContaining(
        `held back by account settings: "a" (manual only; pin it to use it), "b" (weekly reserve of 40% reached; resets ${resets_at})`,
      ),
      context: {
        heldAccounts: [{ credentialProfileId: "a" }, { credentialProfileId: "b" }],
      },
    });
    expect(f.invoke).toHaveBeenCalledTimes(calls);
  });

  it("a usage limit on one login of a proven allowance is the last call sent on either (INV-135)", async () => {
    const f = await fixture();
    shareAllowance(f);
    f.failures.a = "subscription_window_exhausted";
    expect((await f.run()).dispatch.route?.credentialProfileId).toBe("a");
    for (const account of [{ mode: "auto" }, { mode: "pin", profileId: "b" }] as const)
      expect(await f.run(account)).toMatchObject({
        dispatch: { state: "not_started" },
        problem: { code: "subscription_window_exhausted" },
      });
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it.each(["manual", "shared"])(
    "offers no other account after an overload when the only one is %s (INV-135)",
    async (reason) => {
      const overloaded = async (rule: boolean) => {
        const f = await fixture();
        if (rule && reason === "manual") savePolicy(f, { accounts: { b: { role: "manual" } } });
        if (rule && reason === "shared") shareAllowance(f);
        f.failures.a = "provider_failed";
        f.failureContext.a = {
          failure: { cause: "overload", scope: "provider", generation: "not_started" },
        };
        const failure = (await f.run()).problem?.context.failure;
        return ModelFailureFact.parse(failure).otherCleanAccountsAvailable;
      };
      expect([await overloaded(false), await overloaded(true)]).toEqual([true, false]);
    },
  );

  it.each(["model_unavailable", "model_capability_refused"])(
    "retains a dispatched %s with explicit model_not_found at model scope",
    async (code) => {
      const f = await fixture();
      f.failures.a = code;
      f.failureContext.a = { httpStatus: 404, vendorCode: "model_not_found" };
      const failed = await f.run({ mode: "pin", profileId: "a" });
      expect(failed.problem?.code).toBe(code);
      expect(f.unusable.live()).toMatchObject([
        { profile_id: "a", model: "test-model", code: "capability_refused" },
      ]);
      expect((await f.run()).dispatch.route?.credentialProfileId).toBe("b");
      await expect(f.services.routes.modelCatalog("codex", "a")).resolves.toMatchObject({
        credentialProfileId: "a",
      });
    },
  );

  it.each(["model_unavailable", "model_capability_refused"])(
    "does not turn a pre-dispatch %s into an account restriction",
    async (code) => {
      const f = await fixture();
      f.invoke.mockImplementationOnce(async (request, context) =>
        ModelCallResult.parse({
          outcome: "failed",
          message: null,
          route: {
            source: "codex",
            credentialProfileId: context.profile.profile_id,
            accountFingerprint: context.profile.profile_id,
            model: request.model,
          },
          usage: {},
          cost: {
            knowledge: "unknown",
            billing: "unknown",
            source: "fixture",
            provenance: ["fixture"],
          },
          appliedOptions: {},
          problem: {
            code,
            message: "preparation failed",
            retryable: false,
            context: { vendorCode: "model_not_found", generationStarted: false },
          },
        }),
      );
      const refused = await f.run({ mode: "pin", profileId: "a" });
      // The guard is reached: the intended problem arrives without a dispatch.
      expect(refused.problem?.code).toBe(code);
      expect(refused.dispatch.state).toBe("not_started");
      expect(f.unusable.live()).toEqual([]);
      expect((await f.run({ mode: "pin", profileId: "a" })).state).toBe("succeeded");
    },
  );

  it.each(["late_failure", "late_success", "concurrent_success"] as const)(
    "retains operation results without allowing %s to overwrite newer account evidence",
    async (scenario) => {
      const f = await fixture();
      if (scenario === "late_failure") {
        f.failures.a = "auth_required";
        f.failureContext.a = { httpStatus: 401 };
      }
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const active = new Promise<void>((resolve) => {
        started = resolve;
      });
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementationOnce(async (request, context) => {
        const result = await invoke(request, context);
        started();
        await gate;
        return result;
      });
      const pending = f.run({ mode: "pin", profileId: "a" });
      await active;
      if (scenario !== "concurrent_success") f.unusable.clearSubject("codex", "a");
      if (scenario !== "late_failure")
        f.unusable.record({
          harness_id: "codex",
          profile_id: "a",
          credential_route: "vendor_native",
          model: null,
          code: "auth_revoked",
          source: "attempt_stream",
          detail: "newer refusal",
          observed_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        });
      release();
      const result = await pending;
      expect(result.state).toBe(scenario === "late_failure" ? "failed" : "succeeded");
      if (scenario === "late_failure") {
        expect(result.problem?.code).toBe("auth_required");
        expect(f.unusable.live()).toEqual([]);
        expect(f.quota.read().snapshots).toEqual([]);
      } else expect(f.unusable.live()).toMatchObject([{ detail: "newer refusal" }]);
      expect(f.invoke).toHaveBeenCalledTimes(1);
    },
  );

  it("binds a catalog refusal before its RPC, so a later login cannot be poisoned", async () => {
    const f = await fixture();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });
    f.catalog.mockImplementationOnce(async () => {
      started();
      await gate;
      throw Object.assign(new Error("vendor refusal"), {
        problem: ControlProblem.parse({
          code: "auth_required",
          message: "vendor refusal",
          retryable: false,
        }),
      });
    });
    const pending = f.services.routes.modelCatalog("codex", "a");
    const settled = pending.catch((error: unknown) => error);
    await active;
    f.unusable.clearSubject("codex", "a");
    release();
    expect(await settled).toMatchObject({ problem: { code: "auth_required" } });
    expect(f.unusable.live()).toEqual([]);
    expect(f.invoke).not.toHaveBeenCalled();
    await expect(f.services.routes.modelCatalog("codex", "a")).resolves.toMatchObject({
      credentialProfileId: "a",
    });
  });

  async function codexFixture(provider: typeof fetch) {
    const adapter = createCodexModelAdapter({
      fetch: provider,
      now: () => 1900000000000,
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      readAuthFile: async () =>
        JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            account_id: "fixture",
            id_token: `fixture.${Buffer.from('{"sub":"fixture"}').toString("base64url")}.signature`,
            access_token: `fixture.${Buffer.from('{"exp":2100000000}').toString("base64url")}.signature`,
          },
        }),
    });
    const f = await fixture({ adapter });
    // The real adapter validates its managed home, unlike the fixture's fake
    // adapter. Keep both profile and auth resolution under this test's root.
    process.env.CLAUDEXOR_CONFIG_DIR = f.root;
    return f;
  }

  it("carries WAV in user content and tool outputs with frames in order through a streamed model resource", async () => {
    // Two minutes at 48 kHz: more base64 than a control request body may carry.
    const data = wav(48_000 * 120, { rate: 48_000 }).toString("base64");
    const clip = wav(4).toString("base64");
    const frame = "data:image/jpeg;base64,AABB";
    const call = { name: "video_read", arguments: '{"start":3}' };
    let posted;
    const provider = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method !== "POST")
        return Response.json({
          models: [{ slug: "test-model", input_modalities: ["text", "image"] }],
        });
      const { input, tools } = JSON.parse(await requestBodyText(init));
      // Avoid retaining or diffing a 15 MB string on assertion failure.
      const audio = input[2].content[2];
      audio.audio_url = audio.audio_url === `data:audio/wav;base64,${data}`;
      posted = { input, tools };
      return new Response(
        `data: ${JSON.stringify({ type: "response.completed", response: { model: "test-model", output: [] } })}\n\n`,
      );
    });
    const f = await codexFixture(provider);
    expect((await f.services.routes.modelSources()).sources[0]).not.toHaveProperty("inputClasses");
    expect((await f.services.routes.modelSources("accounts")).sources[0]).toMatchObject({
      id: "codex",
      inputClasses: [
        {
          kind: "file",
          mime_types: ["audio/wav", "audio/mpeg", "audio/mp4", "audio/webm", "audio/ogg"],
          max_bytes: 52_428_800,
          max_count: 128,
          transport: "base64_inline",
          roles: ["user", "tool"],
        },
      ],
    });
    expect(provider).not.toHaveBeenCalled();
    const request = ModelCallRequest.parse({
      source: "codex",
      model: "test-model",
      account: { mode: "pin", profileId: "a" },
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: call }],
        },
        {
          role: "tool",
          tool_call_id: "c1",
          content: [
            { type: "text", text: "3 s" },
            { type: "input_audio", input_audio: { format: "wav", data: clip } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "start" },
            { type: "image_url", image_url: { url: frame, detail: "low" } },
            { type: "input_audio", input_audio: { format: "wav", data } },
            { type: "text", text: "end" },
          ],
        },
      ],
      tools: [
        { type: "function", function: { name: "video_read", parameters: { type: "object" } } },
      ],
    });
    const bytes = Buffer.from(JSON.stringify(request));
    const store = f.resources();
    const { uploadId } = store.create(
      {
        purpose: "model",
        kind: "file",
        mime: "application/json",
        name: "input.json",
        sizeBytes: bytes.length,
      },
      randomUUID(),
    );
    await store.write(uploadId, chunks(bytes));
    const finalized = await store.finalize(uploadId, undefined, randomUUID());
    const { resourceId, sha256, sizeBytes } = finalized;
    const started = await f.services.routes.createModelOperation(
      { resourceId, sha256, sizeBytes },
      randomUUID(),
    );
    await vi.waitFor(
      async () =>
        expect((await f.services.routes.getModelOperation(started.id)).state).toBe("succeeded"),
      { timeout: 10000 },
    );
    expect(posted).toEqual({
      input: [
        { type: "function_call", call_id: "c1", ...call },
        {
          type: "function_call_output",
          call_id: "c1",
          output: [
            { type: "input_text", text: "3 s" },
            { type: "input_audio", audio_url: `data:audio/wav;base64,${clip}` },
          ],
        },
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "start" },
            { type: "input_image", image_url: frame, detail: "low" },
            { type: "input_audio", audio_url: true },
            { type: "input_text", text: "end" },
          ],
        },
      ],
      tools: [
        { type: "function", name: "video_read", parameters: { type: "object" }, strict: false },
      ],
    });
    expect(provider.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(f.agentRunner).not.toHaveBeenCalled();
  });

  it("preserves raw Ultra preference order through catalog parsing into the only generation", async () => {
    const provider = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.method !== "POST")
        return Response.json({
          models: [
            {
              slug: "test-model",
              supported_reasoning_levels: ["low", "max", "ultra"].map((effort) => ({ effort })),
              multi_agent_version: "v2",
              multi_agent_reasoning_effort: "low",
            },
          ],
        });
      const body = JSON.parse(await requestBodyText(init));
      expect(body.reasoning.effort).toBe("max");
      return new Response(
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            model: "test-model",
            output: [],
            reasoning: { effort: "max" },
          },
        })}\n\n`,
      );
    });
    const f = await codexFixture(provider);
    const request = ModelCallRequest.parse({
      source: "codex",
      model: "test-model",
      account: { mode: "pin", profileId: "a" },
      messages: [{ role: "user", content: "test" }],
      options: { reasoningEffort: "ultra" },
    });
    const ref = await f.resources().publishModel(Buffer.from(JSON.stringify(request)));
    const started = await f.services.routes.createModelOperation(
      ref,
      randomUUID(),
      undefined,
      true,
    );
    await vi.waitFor(
      async () =>
        expect((await f.services.routes.getModelOperation(started.id)).state).toBe("succeeded"),
      { timeout: 10_000 },
    );
    const result = ModelCallResult.parse(
      JSON.parse((await f.services.routes.readModelResult(started.id)).bytes.toString()),
    );
    expect(result).toMatchObject({
      outcome: "completed",
      effortResolution: {
        requested: "ultra",
        submitted: "max",
        observed: "max",
        resolution: "downward",
      },
    });
    expect(provider.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "POST"]);
    expect(f.agentRunner).not.toHaveBeenCalled();
  });

  it("enumerates distinct enabled account inventories without selecting the inference account", async () => {
    const f = await fixture({ lazy: true });
    f.catalogModels.a = [model("only-a")];
    f.catalogModels.b = [
      {
        ...model("only-b"),
        contextWindow: 1000000,
        processing: {
          modes: ["standard", "fast"],
          nativeModes: [{ mode: "fast", id: "priority" }],
          defaultNativeMode: "auto",
          eligible: true,
          source: "fixture",
          observedAt: "2026-09-12T00:00:00.000Z",
        },
      },
    ];
    const view = await f.services.routes.modelAccountCatalog("codex");
    expect(view.partial).toBe(false);
    expect(
      view.accounts.map((row) => [
        row.credentialProfileId,
        row.catalog?.models[0]?.id,
        row.catalog?.models[0]?.contextWindow,
      ]),
    ).toEqual([
      ["a", "only-a", 272000],
      ["b", "only-b", 1000000],
    ]);
    expect(view.accounts[1]?.catalog?.models[0]?.processing?.nativeModes).toEqual([
      { mode: "fast", id: "priority" },
    ]);
    expect(
      view.accounts.every((row) => row.availability === "available" && row.problem === null),
    ).toBe(true);
    expect(f.invoke).not.toHaveBeenCalled();
    f.catalog.mockClear();
    const pinned = await f.services.routes.modelAccountCatalog("codex", "b");
    expect(pinned.accounts.map((row) => row.credentialProfileId)).toEqual(["b"]);
    expect(f.catalog).not.toHaveBeenCalled();
    f.cfg.credential_profiles[1]!.enabled = false;
    await expect(f.services.routes.modelAccountCatalog("codex", "b")).rejects.toMatchObject({
      code: "model_account_unavailable",
    });
    expect(
      (await f.services.routes.modelAccountCatalog("codex")).accounts.map(
        (row) => row.credentialProfileId,
      ),
    ).toEqual(["a"]);
  });

  it("keeps partial inventory failures separate from missing authentication and preserves observation time", async () => {
    const f = await fixture({ lazy: true });
    const observedAt = "2026-09-10T00:00:00.000Z";
    f.catalog.mockImplementation(async ({ profile }) => {
      if (profile.profile_id === "b") throw new Error("network failed");
      return {
        source: "codex",
        credentialProfileId: "a",
        accountFingerprint: "a",
        observedAt,
        sourceProgram: null,
        provenance: "existing_cache",
        clientVersion: null,
        clientVersionSource: null,
        models: [model()],
      };
    });
    const partial = await f.services.routes.modelAccountCatalog("codex");
    expect(partial.partial).toBe(true);
    expect(partial.accounts[0]?.catalog).toMatchObject({
      observedAt,
      sourceProgram: null,
      provenance: "existing_cache",
    });
    expect(partial.accounts[1]).toMatchObject({
      credentialProfileId: "b",
      availability: "unknown",
      catalog: null,
      problem: { code: "model_catalog_unavailable" },
    });
    expect(f.unusable.live()).toEqual([]);
    const original = f.probe.getMockImplementation()!;
    f.probe.mockImplementation(async (profile) =>
      profile.profile_id === "b"
        ? { ...(await original(profile)), availability: "unavailable", verification: "failed" }
        : original(profile),
    );
    f.catalog.mockClear();
    accountObservations.invalidate(); // Explicit credential-state invalidation.
    const missing = await f.services.routes.modelAccountCatalog("codex");
    expect(missing.accounts[1]).toMatchObject({
      credentialProfileId: "b",
      availability: "unavailable",
      catalog: null,
      problem: { code: "auth_unavailable" },
    });
    expect(f.catalog).toHaveBeenCalledTimes(1);
  });

  it("retains quota-exhausted account catalogs without admitting an inference", async () => {
    const f = await fixture({ lazy: true });
    const resetsAt = new Date(Date.now() + 60000).toISOString();
    f.quota.ingest("codex", {
      type: "error",
      ts: new Date().toISOString(),
      session_id: "quota",
      credential_profile_id: "b",
      credential_route: "vendor_native",
      rate_limit: { resets_at: resetsAt, retry_delay_ms: null },
    });
    const view = await f.services.routes.modelAccountCatalog("codex");
    expect(view.accounts[1]).toMatchObject({
      availability: "unavailable",
      problem: { code: "subscription_window_exhausted" },
      catalog: { credentialProfileId: "b" },
    });
    expect(f.catalog).toHaveBeenCalledTimes(2);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("constructs without creating the ResourceStore or probing accounts in recovery", async () => {
    const f = await fixture({ lazy: true });
    expect(f.resources).not.toHaveBeenCalled();
    expect(f.probe).not.toHaveBeenCalled();
    expect(await f.services.routes.modelSources()).toEqual({
      sources: [{ id: "codex", label: "Codex", credentialHarness: "codex" }],
    });
    expect(f.resources).not.toHaveBeenCalled();
    await expect(f.services.routes.modelCatalog("claude")).rejects.toMatchObject({
      code: "model_source_unavailable",
    });
  });

  it("offers Claude Code as a default source only when the operator turns it on", async () => {
    vi.stubEnv("CLAUDEXOR_CLAUDE_MODEL_SOURCE", undefined);
    const f = await fixture({ lazy: true, defaultSources: true }).finally(() => vi.unstubAllEnvs());
    expect(await f.services.routes.modelSources()).toEqual({
      sources: [{ id: "codex", label: "Codex", credentialHarness: "codex" }],
    });
    const accounts = await f.services.routes.modelSources("accounts");
    expect(accounts.sources.map((source) => [source.id, source.processingPreferences])).toEqual([
      ["codex", ["standard", "fast", "ultrafast", "economy"]],
    ]);
    // Composition alone probes nothing: no account read, no native program.
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.resources).not.toHaveBeenCalled();
    const offered = (env: NodeJS.ProcessEnv) => {
      const sources = defaultModelSources(env);
      const rows = sources.map(({ adapter, credentialHarness, processingPreferences }) => [
        adapter.id,
        credentialHarness,
        adapter.inventoryAbsence,
        processingPreferences,
      ]);
      for (const { adapter } of sources) adapter.close?.();
      return rows;
    };
    expect(offered({})).toEqual([["codex", "codex", "advisory", undefined]]);
    expect(offered({ CLAUDEXOR_CLAUDE_MODEL_SOURCE: "off" })).toEqual(offered({}));
    expect(offered({ CLAUDEXOR_CLAUDE_MODEL_SOURCE: "claude" })).toEqual(offered({}));
    // It submits no processing preference, so none is offered for it.
    expect(offered({ CLAUDEXOR_CLAUDE_MODEL_SOURCE: " On " })).toEqual([
      ["codex", "codex", "advisory", undefined],
      ["claude", "claude", "advisory", []],
    ]);
  });

  it("composes Claude Code from the default registration only on opt-in, and starts no Agent", async () => {
    const composed = async (value: string) => {
      vi.stubEnv("CLAUDEXOR_CLAUDE_MODEL_SOURCE", value);
      try {
        const f = await fixture({ lazy: true, defaultSources: true });
        return { f, ids: (await f.services.routes.modelSources()).sources.map(({ id }) => id) };
      } finally {
        vi.unstubAllEnvs();
      }
    };
    const on = await composed("on");
    const off = await composed("off");
    expect(on.ids).toEqual(["codex", "claude"]);
    expect(off.ids).toEqual(["codex"]);
    await expect(off.f.services.routes.modelCatalog("claude")).rejects.toMatchObject({
      code: "model_source_unavailable",
    });
    expect(on.f.probe).not.toHaveBeenCalled();
    expect(on.f.agentRunner).not.toHaveBeenCalled();
  });

  it("serves a Claude step as one launch: a corrected structured reply is one canonical call, a partial one is never rerun", async () => {
    const MODEL = "claude-haiku-5-5";
    const lines = (...frames: unknown[]) =>
      frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
    const init = {
      type: "system",
      subtype: "init",
      apiKeySource: "none",
      tools: ["StructuredOutput"],
    };
    const turn = (id: string, content: unknown[]) => ({
      type: "assistant",
      message: { id, model: MODEL, role: "assistant", content },
      parent_tool_use_id: null,
    });
    const toolResult = (id: string, content: string, is_error = false) => ({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
    });
    const terminal = (extra: Record<string, unknown>) => ({
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "tool_use",
      ...extra,
    });
    const reply = {
      content: null,
      tool_calls: [{ name: "get_weather", arguments: { city: "Paris" } }],
    };
    let stdout = "";
    const spawn = vi.fn(async (_launch: Parameters<NonNullable<ClaudeSeams["spawn"]>>[0]) => ({
      code: 0,
      signal: null,
      stdout: Buffer.from(stdout, "utf8"),
      stderr: "",
      stdoutEnded: true,
    }));
    const probeAuthStatus = vi.fn(async (_bin?: string, _options?: { env?: unknown }) => ({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
    }));
    const probeModels = async (): Promise<{ rows: HarnessModel[]; observedAtMs: number }> => ({
      rows: [
        {
          id: MODEL,
          label: null,
          context_window: null,
          routes: null,
          origin: "live",
          resolved_model: null,
        },
      ],
      observedAtMs: Date.now(),
    });
    const f = await fixture({ claude: { spawn, probeAuthStatus, probeModels } });
    const call = {
      source: "claude",
      model: MODEL,
      messages: [
        { role: "system", content: "own prompt" },
        { role: "user", content: "Weather in Paris?" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "get_weather",
            description: "Current weather.",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
            },
          },
        },
      ],
    } satisfies Partial<ModelCallRequest>;
    const stored = async (id: string) =>
      ModelCallResult.parse(
        JSON.parse((await f.services.routes.readModelResult(id)).bytes.toString()),
      );

    // The CLI corrected its own first structured reply inside the one launch.
    stdout = lines(
      init,
      turn("msg_1", [
        { type: "tool_use", id: "tu_1", name: "StructuredOutput", input: { content: "DRAFT" } },
      ]),
      toolResult("tu_1", "tool_calls is required", true),
      turn("msg_2", [{ type: "tool_use", id: "tu_2", name: "StructuredOutput", input: reply }]),
      toolResult("tu_2", "ok"),
      terminal({
        structured_output: reply,
        result: JSON.stringify(reply),
        usage: {
          input_tokens: 13,
          cache_read_input_tokens: 7,
          cache_creation_input_tokens: 5,
          output_tokens: 4,
        },
      }),
    );
    const corrected = await f.run(undefined, call);
    const result = await stored(corrected.id);
    expect(corrected).toMatchObject({
      state: "succeeded",
      dispatch: { state: "response_received", route: { credentialProfileId: "claude-a" } },
      problem: null,
    });
    expect(result.message?.tool_calls).toEqual([
      {
        id: expect.stringMatching(/^call_[0-9a-f]{24}$/),
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Paris"}' },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("DRAFT");
    expect(result.cost.provenance.join(" ")).toContain("disclosed 2 provider responses");
    expect(result.usage).toMatchObject({ input_tokens: 25, output_tokens: 4 });
    expect(corrected.usage).toEqual(result.usage);
    expect(spawn).toHaveBeenCalledTimes(1);
    // The synthetic config-dir login is what the vendor CLI is probed and launched with.
    const configDir = f.claudeLogin!.isolation_locator;
    expect(spawn.mock.calls[0]![0].env).toMatchObject({ CLAUDE_CONFIG_DIR: configDir });
    expect(probeAuthStatus).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ env: expect.objectContaining({ CLAUDE_CONFIG_DIR: configDir }) }),
    );

    // Output streamed, then the CLI failed: the generation started, so no rerun is offered.
    stdout = lines(
      init,
      turn("msg_3", [{ type: "text", text: "Half an ans" }]),
      terminal({ is_error: true, api_error_status: 529, stop_reason: "end_turn" }),
    );
    const partial = await f.run(undefined, call);
    expect(partial).toMatchObject({
      state: "interrupted",
      dispatch: { state: "response_received" },
      problem: {
        code: "provider_failed",
        retryable: false,
        context: { httpStatus: 529, failure: { generation: "started" } },
      },
    });
    expect(partial.problem?.context.retryOnOtherAccount).not.toBe(true);
    expect(await stored(partial.id)).toMatchObject({ outcome: "incomplete", message: null });
    expect(f.capabilities.live()).toEqual([]);
    // The provider still failed this login: it orders after others for a while,
    // although the started generation is never offered to another account.
    expect(f.observations.liveOverloads()).toMatchObject([
      { harness_id: "claude", profile_id: "claude-a", cause: "overload" },
    ]);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(f.agentRunner).not.toHaveBeenCalled();
  });

  describe("Claude step evidence on the shared account owners", () => {
    const lines = (...frames: unknown[]) =>
      frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n";
    const init = (model = "claude-sonnet-5-5") => ({
      type: "system",
      subtype: "init",
      model,
      apiKeySource: "none",
      tools: [],
      claude_code_version: "2.1.340",
    });
    const reply = (
      model: string,
      start: Record<string, unknown> = init(model),
      ...before: unknown[]
    ) =>
      lines(
        start,
        ...before,
        {
          type: "assistant",
          message: {
            id: "msg_1",
            model,
            role: "assistant",
            content: [{ type: "text", text: "Hi" }],
          },
          parent_tool_use_id: null,
        },
        {
          type: "result",
          subtype: "success",
          is_error: false,
          stop_reason: "end_turn",
          result: "Hi",
          usage: { input_tokens: 9, output_tokens: 2 },
        },
      );
    /** A launch the API refused before generating, after the given frames. */
    const refused = (terminal: Record<string, unknown>, ...before: unknown[]) =>
      lines(init(), ...before, {
        type: "result",
        subtype: "success",
        is_error: true,
        stop_reason: "end_turn",
        ...terminal,
      });
    const limit = (info: Record<string, unknown>) => ({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", ...info },
    });

    /** The picker resolves these aliases; every other row is an exact id, or,
     * like `sonnet`, an alias this picker leaves unresolved. */
    const aliases: Record<string, string> = {
      haiku: "claude-haiku-5-5",
      default: "claude-opus-5-5[1m]",
      "opus[1m]": "claude-opus-5-5[1m]",
    };
    async function claudeSteps(...models: string[]) {
      return claudeFixture({}, ...models);
    }
    async function claudeFixture(
      {
        seams,
        ...options
      }: Pick<NonNullable<Parameters<typeof fixture>[0]>, "claudeLogins" | "claudeNative"> & {
        seams?: ClaudeSeams;
      },
      ...models: string[]
    ) {
      let stdout = "";
      const spawn = vi.fn(async () => ({
        code: 0,
        signal: null,
        stdout: Buffer.from(stdout, "utf8"),
        stderr: "",
        stdoutEnded: true,
      }));
      // At each login check: the catalog read's, then the launch's.
      const hooks: { auth?: () => void } = {};
      const f = await fixture({
        ...options,
        claude: {
          spawn,
          probeAuthStatus: async () => {
            hooks.auth?.();
            return { loggedIn: true, authed: true, authMethod: "claude.ai", probeError: null };
          },
          probeModels: async () => ({
            rows: models.map((id) => ({
              id,
              label: null,
              context_window: null,
              routes: null,
              origin: "live" as const,
              resolved_model: aliases[id] ?? null,
            })),
            observedAtMs: Date.now(),
          }),
          ...seams,
        },
      });
      const step = (
        model: string,
        next: string,
        account?: ModelCallRequest["account"],
        includeModelLimits?: boolean,
      ) => {
        stdout = next;
        const messages = [
          { role: "system" as const, content: "own prompt" },
          { role: "user" as const, content: "Hi?" },
        ];
        const changes = { source: "claude", model, messages };
        return f.run(account, changes, true, undefined, includeModelLimits);
      };
      return { ...f, spawn, step, hooks };
    }

    it("checks one login of 23 before a step instead of every one, and still proves the launched one", async () => {
      const step = async (
        native: Partial<HarnessAdapter> | undefined,
        signedOut: string[],
        account?: ModelCallRequest["account"],
      ) => {
        const f = await claudeFixture(
          { claudeLogins: 23, claudeNative: native },
          "claude-sonnet-5-5",
        );
        const ready = f.probe.getMockImplementation()!;
        f.probe.mockImplementation(async (profile) =>
          signedOut.includes(profile.profile_id)
            ? {
                ...(await ready(profile)),
                availability: "unavailable" as const,
                verification: "not_run" as const,
              }
            : ready(profile),
        );
        let proofs = 0;
        f.hooks.auth = () => void proofs++;
        const run = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"), account);
        return {
          served: run.dispatch.route?.credentialProfileId ?? run.problem?.code,
          // One `claude auth status` child each: admission, then the served
          // login's catalog read and its launch.
          children: [f.probe.mock.calls.length, proofs],
          launches: f.spawn.mock.calls.length,
          asked: f.probe.mock.calls.map(([profile]) => profile.profile_id),
        };
      };
      // An adapter that versions its login files, here none it can read, keeps
      // the whole-pool check: what every Claude step did before.
      const whole = { credentialProfileIdentity: async () => null };
      const before = await step(whole, []);
      expect(before).toMatchObject({ served: "claude-02", children: [23, 2], launches: 1 });
      const after = await step(undefined, []);
      expect(after).toMatchObject({ served: "claude-02", children: [1, 2], launches: 1 });

      // Two logins lost meanwhile are passed over, never launched.
      const lost = ["claude-02", "claude-03"];
      const passed = await step(undefined, lost);
      expect(passed).toMatchObject({ served: "claude-04", children: [3, 2], launches: 1 });
      expect((await step(whole, lost)).served).toBe("claude-04");
      // A preferred login is asked first; a lost pin starts nothing elsewhere.
      const preferred = { mode: "auto" as const, preferredProfileId: "claude-09" };
      expect(await step(undefined, [], preferred)).toMatchObject({
        served: "claude-09",
        asked: ["claude-09"],
      });
      expect(await step(undefined, lost, { mode: "pin", profileId: "claude-02" })).toMatchObject({
        served: "auth_unavailable",
        children: [1, 0],
        launches: 0,
      });
      // With none left every login is asked once, and nothing is launched.
      const all = Array.from({ length: 23 }, (_, i) =>
        i === 0 ? "claude-a" : `claude-${String(i + 1).padStart(2, "0")}`,
      );
      const none = await step(undefined, all);
      expect(none).toMatchObject({ children: [23, 0], launches: 0 });
      expect(new Set(none.asked).size).toBe(23);
      expect(none.served).toBe((await step(whole, all)).served);
    });

    // The order must reach the login checks too: they decide which login a step gets.
    it("checks first, and serves, the login whose week ends first when asked to (INV-135)", async () => {
      const step = async (profile_policy: { order?: "weekly_reset_first" }) => {
        const f = await claudeFixture({ claudeLogins: 3 }, "claude-sonnet-5-5");
        const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
        for (const [subject_id, used_ratio, days] of [
          ["claude-a", 0.5, 4],
          ["claude-02", 0.1, 6],
          ["claude-03", 0.8, 1],
        ] as const)
          f.quota.upsert({
            subject: {
              harness: "claude",
              credential_route: "vendor_native",
              plan_label: null,
              subject_id,
            },
            source: "claude_oauth_usage",
            observed_at: at(0),
            freshness: "fresh",
            constraints: [
              {
                id: "seven_day",
                label: "7 day",
                used_ratio,
                window_seconds: 604_800,
                resets_at: at(days),
                cooldown_until: null,
              },
            ],
          });
        f.cfg.harnesses.claude = GlobalConfig.parse({
          harnesses: { claude: { profile_policy } },
        }).harnesses.claude!;
        const run = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
        return [
          run.dispatch.route?.credentialProfileId ?? run.problem?.code,
          ...f.probe.mock.calls.map(([profile]) => profile.profile_id),
        ];
      };
      expect(await step({})).toEqual(["claude-02", "claude-02"]);
      expect(await step({ order: "weekly_reset_first" })).toEqual(["claude-03", "claude-03"]);
    });

    describe("a selector over 23 logins, listed or not", () => {
      const logins = Array.from({ length: 23 }, (_, i) =>
        i === 0 ? "claude-a" : `claude-${String(i + 1).padStart(2, "0")}`,
      );
      /** Rows as recorded on 2.1.280, where no row is named `opus`. */
      const recorded = ["default", "opus[1m]", "sonnet", "haiku"];
      const others = ["sonnet", "haiku"];
      /** What `claude auth status` answered; Claude's own profile probe reads it. */
      const answers = {
        ready: { loggedIn: true, authed: true, authMethod: "claude.ai", probeError: null },
        signedOut: { loggedIn: false, authed: false, authMethod: null, probeError: null },
        wrongMethod: { loggedIn: true, authed: false, authMethod: "api_key", probeError: null },
        timedOut: { loggedIn: false, authed: false, authMethod: null, probeError: "timed out" },
        // A timeout over a recent positive answer: not enough for a pool login.
        stale: {
          loggedIn: true,
          authed: true,
          authMethod: "claude.ai",
          probeError: null,
          stale: true,
          staleAgeMs: 1000,
        },
      };
      type Answer = keyof typeof answers;
      /** One step over 23 logins: who was checked, whose list was read and who ran. */
      async function pooled(
        model: string,
        {
          account,
          lists = () => recorded,
          login = () => "ready",
          wholePool = false,
          spent = [],
          terminal,
          onRead,
        }: {
          account?: ModelCallRequest["account"];
          lists?: (profileId: string) => string[];
          login?: (profileId: string) => Answer;
          /** Check the whole pool on every pick, as an adapter with versioned login files does. */
          wholePool?: boolean;
          spent?: string[];
          /** The launch's result instead of a reply. */
          terminal?: string;
          onRead?: (profileId: string, signIn: (profileId: string) => void) => void;
        } = {},
      ) {
        const read: string[] = [];
        const checked: string[] = [];
        // The shared producer of a login's status, over that login's answer.
        const native = createClaudeAdapter({
          probeAuthStatus: async (_bin, options) => {
            const id = basename(options!.configDir!);
            return answers[login(id.startsWith("claude-") ? id : "claude-a")];
          },
        });
        const f = await claudeFixture({
          claudeLogins: logins.length,
          claudeNative: {
            probeCredentialProfile: (profile, signal) => {
              checked.push(profile.profile_id);
              return native.probeCredentialProfile!(profile, signal);
            },
            ...(wholePool ? { credentialProfileIdentity: async () => null } : {}),
          },
          seams: {
            probeModels: async (spec) => {
              const id = spec!.credentialProfile!.profile_id;
              read.push(id);
              onRead?.(id, (signedIn) => f.unusable.credentials.clearSubject("claude", signedIn));
              return {
                rows: lists(id).map((row) => ({
                  id: row,
                  label: null,
                  context_window: null,
                  routes: null,
                  origin: "live" as const,
                  resolved_model: aliases[row] ?? null,
                })),
                observedAtMs: Date.now(),
              };
            },
          },
        });
        for (const id of spent)
          f.quota.upsert(
            QuotaSnapshot.parse({
              subject: {
                harness: "claude",
                subject_id: id,
                credential_route: "vendor_native",
                plan_label: null,
              },
              constraints: [
                {
                  id: "five_hour",
                  label: "5h",
                  used_ratio: 1,
                  window_seconds: 18000,
                  resets_at: new Date(Date.now() + 3_600_000).toISOString(),
                  cooldown_until: null,
                },
              ],
              source: "claude_oauth_usage",
              observed_at: new Date().toISOString(),
              freshness: "fresh",
            }),
          );
        let proofs = 0;
        f.hooks.auth = () => void proofs++;
        const run = await f.step(model, terminal ?? reply("claude-opus-5-5"), account);
        const sent = f.spawn.mock.calls as unknown as Array<[{ args: string[] }]>;
        return {
          served: run.dispatch.route?.credentialProfileId ?? run.problem?.code,
          reason: run.routing?.selectionReason,
          problem: run.problem,
          checked,
          read,
          proofs,
          models: sent.map(([{ args }]) => args[args.indexOf("--model") + 1]),
        };
      }

      it("asks one login of 23 for a selector its list names", async () => {
        const first = { reason: "listed", proofs: 2, models: ["opus[1m]"] };
        // One admission check, then its catalog read's own and its launch's.
        expect(await pooled("opus[1m]")).toEqual({
          served: "claude-02",
          problem: null,
          checked: ["claude-02"],
          read: ["claude-02"],
          ...first,
        });
        const preferred = { mode: "auto" as const, preferredProfileId: "claude-09" };
        expect(await pooled("opus[1m]", { account: preferred })).toMatchObject({
          served: "claude-09",
          checked: ["claude-09"],
          read: ["claude-09"],
          proofs: 2,
        });
        // A signed-out login, a spent one (no check at all) and one without that model.
        const passed = await pooled("opus[1m]", {
          login: (id) => (id === "claude-02" ? "signedOut" : "ready"),
          spent: ["claude-03"],
          lists: (id) => (id === "claude-04" ? others : recorded),
        });
        expect(passed).toEqual({
          served: "claude-05",
          problem: null,
          checked: ["claude-02", "claude-04", "claude-05"],
          read: ["claude-04", "claude-05"],
          ...first,
          proofs: 3,
        });
      });

      it("gives an unlisted alias to the one login that lists it, however late it is asked", async () => {
        // Until the last list is read, this pool looks like one where none names `opus`.
        const late = await pooled("opus", {
          lists: (id) => (id === "claude-23" ? [...recorded, "opus"] : recorded),
        });
        expect(late).toMatchObject({ served: "claude-23", reason: "listed", models: ["opus"] });
      });

      it("reads every login's list for a name none lists, then sends it unchanged once", async () => {
        for (const model of ["opus", "claude-made-up-9"]) {
          const missing = await pooled(model);
          expect(missing).toMatchObject({
            served: "claude-02",
            reason: "unlisted_fallback",
            models: [model],
            // One login check per catalog read, then the launch's own.
            proofs: logins.length + 1,
          });
          for (const asked of [missing.checked, missing.read]) {
            expect(asked).toHaveLength(logins.length);
            expect(new Set(asked)).toEqual(new Set(logins));
          }
        }
        // A pin asks no other login.
        const pinned = { account: { mode: "pin" as const, profileId: "claude-05" } };
        expect(await pooled("opus", pinned)).toMatchObject({
          served: "claude-05",
          reason: "pinned",
          read: ["claude-05"],
          models: ["opus"],
        });
      });

      it.each(["signedOut", "wrongMethod", "timedOut", "stale"] as const)(
        "asks a login that answered %s once, however many lists miss the name",
        async (answer) => {
          const lost = ["claude-02", "claude-03", "claude-04"];
          const login = (id: string): Answer => (lost.includes(id) ? answer : "ready");
          const missing = await pooled("opus", { login });
          expect(missing).toMatchObject({
            served: "claude-05",
            reason: "unlisted_fallback",
            models: ["opus"],
            proofs: logins.length - lost.length + 1,
          });
          for (const id of lost)
            expect([id, missing.checked.filter((asked) => asked === id).length]).toEqual([id, 1]);
          // A remembered timeout widens no later pick: every ready login after the
          // first pick's own batch is asked when its turn comes, and only then.
          const spare = missing.checked.length - logins.length;
          expect(spare).toBeLessThanOrEqual(answer === "timedOut" || answer === "stale" ? 3 : 0);
        },
      );

      it.each(["signedOut", "wrongMethod", "timedOut", "stale"] as const)(
        "gives the whole pool's own refusal when every login answered %s",
        async (answer) => {
          const none = await pooled("opus", { login: () => answer });
          expect(none).toMatchObject({ read: [], models: [], proofs: 0 });
          expect([...none.checked].sort()).toEqual([...logins].sort());
          const whole = await pooled("opus", { login: () => answer, wholePool: true });
          expect(none.problem).toEqual(whole.problem);
        },
      );

      it("asks a passed-over login again once it signed in during the selection", async () => {
        let back = false;
        const signedIn = await pooled("opus", {
          login: (id) => (id === "claude-02" && !back ? "signedOut" : "ready"),
          lists: (id) => (id === "claude-02" ? ["opus"] : recorded),
          onRead: (id, signIn) => {
            if (id !== "claude-03") return;
            back = true;
            signIn("claude-02");
          },
        });
        expect(signedIn).toMatchObject({ served: "claude-02", reason: "listed", proofs: 3 });
        expect(signedIn.checked).toEqual(["claude-02", "claude-03", "claude-02"]);
      });

      it.each([
        ["signed in since", "ready", true],
        ["still signed out", "signedOut", false],
      ] as const)(
        "looks for another account afresh after a refusal: %s",
        async (_name, later, clean) => {
          // Only claude-02 could follow; the selection had found it signed out.
          const spent = logins.filter((id) => id !== "claude-02" && id !== "claude-03");
          let selecting = true;
          const run = await pooled("opus[1m]", {
            login: (id) => (id !== "claude-02" ? "ready" : selecting ? "signedOut" : later),
            onRead: () => void (selecting = false),
            spent,
            terminal: refused({ api_error_status: 404, api_error_code: "model_not_found" }),
          });
          expect(run).toMatchObject({
            served: "claude-03",
            problem: { context: { retryOnOtherAccount: clean } },
          });
          expect(run.checked.slice(0, 3)).toEqual(["claude-02", "claude-03", "claude-02"]);
          // With no login ready, the resolver asks the rest once to explain the refusal.
          expect(run.checked.slice(3).sort()).toEqual(clean ? [] : [...spent].sort());
        },
      );
    });

    it("lists the window a step's result stated, marked as observed, until that login signs in again", async () => {
      // A real file, so the launcher has an identity; the launch itself is a stub.
      const f = await claudeFixture({ seams: { resolveBin: () => process.execPath } }, "haiku");
      const row = async () =>
        (await f.services.routes.modelCatalog("claude", "claude-a", "haiku")).models[0]!;
      expect(await row()).toMatchObject({ contextWindow: null, maxOutputTokens: null });
      const answer = reply("claude-haiku-5-5").replace(
        '"usage":',
        '"modelUsage":{"claude-haiku-5-5":{"contextWindow":200000,"maxOutputTokens":64000,"costBasis":"list"}},"usage":',
      );
      const limits = async (includeModelLimits?: boolean) => {
        const run = await f.step("haiku", answer, undefined, includeModelLimits);
        expect(run.state).toBe("succeeded");
        const { bytes } = await f.services.routes.readModelResult(run.id);
        return ModelCallResult.parse(JSON.parse(bytes.toString())).modelLimits;
      };
      // Learned from any result, published only in one created with the option.
      expect(await limits()).toBeUndefined();
      expect(await row()).toMatchObject({
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
        limitsObservation: { model: "claude-haiku-5-5", observedAt: expect.any(String) },
      });
      expect(await limits(true)).toEqual({
        model: "claude-haiku-5-5",
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      });
      f.unusable.credentials.clearSubject("claude", "claude-a");
      expect(await row()).toMatchObject({ contextWindow: null, maxOutputTokens: null });
      expect((await row()).limitsObservation).toBeUndefined();
    });

    it("keeps a weekly Opus refusal to Opus on that login, and pauses the login on an undated one", async () => {
      const f = await claudeSteps("claude-opus-5-5", "claude-sonnet-5-5");
      const resetsAt = Math.floor(Date.now() / 1000) + 3600;
      const opus = await f.step(
        "claude-opus-5-5",
        refused(
          { api_error_status: 429 },
          limit({ status: "blocked", rateLimitType: "seven_day_opus", resetsAt }),
        ),
      );
      expect(opus).toMatchObject({
        state: "failed",
        dispatch: { state: "response_received" },
        problem: {
          code: "subscription_window_exhausted",
          context: { vendorCode: "seven_day_opus" },
        },
      });
      expect(f.quota.read().snapshots.flatMap((snapshot) => snapshot.constraints)).toContainEqual(
        expect.objectContaining({
          applies_to_models: ["opus"],
          applies_to_model_prefixes: ["claude-opus-"],
        }),
      );
      const again = await f.step("claude-opus-5-5", reply("claude-opus-5-5"));
      expect(again.dispatch.state).toBe("not_started");
      expect(f.spawn).toHaveBeenCalledTimes(1);
      const sonnet = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
      expect(sonnet.state).toBe("succeeded");
      expect(f.spawn).toHaveBeenCalledTimes(2);
      // The window owns this refusal: no soft or capability mark.
      expect(f.refusals.live()).toEqual([]);
      expect(f.capabilities.live()).toEqual([]);

      // A refusing window that names no reset is still a timed window: the login pauses.
      const g = await claudeSteps("claude-sonnet-5-5");
      const undated = await g.step(
        "claude-sonnet-5-5",
        refused({ api_error_status: 429 }, limit({ rateLimitType: "five_hour" })),
      );
      expect(undated.problem?.code).toBe("subscription_window_exhausted");
      // No reset is invented for the caller.
      expect(undated.problem?.context.resetsAt ?? null).toBeNull();
      expect(g.quota.read().snapshots.map((snapshot) => snapshot.subject.subject_id)).toEqual([
        "claude-a",
      ]);
      const paused = await g.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
      expect(paused.dispatch.state).toBe("not_started");
      expect(g.spawn).toHaveBeenCalledTimes(1);
    });

    it("records each window one launch was refused by, whichever came first", async () => {
      const now = Math.floor(Date.now() / 1000);
      const at = (seconds: number) => new Date(seconds * 1000).toISOString();
      const account = limit({ rateLimitType: "five_hour", resetsAt: now + 600 });
      const opus = limit({
        status: "blocked",
        rateLimitType: "seven_day_opus",
        resetsAt: now + 7200,
      });
      for (const order of [
        [account, opus],
        [opus, account],
      ]) {
        const f = await claudeSteps("claude-opus-5-5", "claude-sonnet-5-5");
        const refusal = await f.step(
          "claude-opus-5-5",
          refused({ api_error_status: 429 }, ...order),
        );
        expect(refusal.problem?.code).toBe("subscription_window_exhausted");
        const windows = f.quota.read().snapshots.flatMap((snapshot) => snapshot.constraints);
        expect(windows).toContainEqual(
          expect.objectContaining({ id: "cooldown:seven_day_opus", resets_at: at(now + 7200) }),
        );
        expect(windows).toContainEqual(
          expect.objectContaining({ id: "cooldown", resets_at: at(now + 600) }),
        );
        // The account-wide window pauses every model of the login.
        const sonnet = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
        expect(sonnet.dispatch.state).toBe("not_started");
        expect(f.spawn).toHaveBeenCalledTimes(1);
      }
      // One window refused twice keeps its later reset in either order: the
      // login stays paused between the two resets.
      const earlier = limit({ rateLimitType: "five_hour", resetsAt: now - 60 });
      for (const order of [
        [account, earlier],
        [earlier, account],
      ]) {
        const f = await claudeSteps("claude-sonnet-5-5");
        const refusal = await f.step(
          "claude-sonnet-5-5",
          refused({ api_error_status: 429 }, ...order),
        );
        expect(refusal.problem?.context.resetsAt).toBe(at(now + 600));
        const windows = f.quota.read().snapshots.flatMap((snapshot) => snapshot.constraints);
        expect(windows.filter((constraint) => constraint.id === "cooldown")).toEqual([
          expect.objectContaining({ resets_at: at(now + 600) }),
        ]);
        const paused = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
        expect(paused.dispatch.state).toBe("not_started");
        expect(f.spawn).toHaveBeenCalledTimes(1);
      }
    });

    it.each([
      ["a later window's recording fails once", false, 1],
      ["an earlier window's recording keeps failing", true, 2],
    ] as const)("keeps each refused window's scope when %s", async (_n, opusFirst, failures) => {
      const now = Math.floor(Date.now() / 1000);
      const at = (seconds: number) => new Date(seconds * 1000).toISOString();
      const account = limit({ rateLimitType: "five_hour", resetsAt: now + 600 });
      const opus = limit({
        status: "blocked",
        rateLimitType: "seven_day_opus",
        resetsAt: now + 7200,
      });
      const f = await claudeSteps("claude-opus-5-5");
      const ingest = f.quota.ingest.bind(f.quota);
      let attempts = 0;
      vi.spyOn(f.quota, "ingest").mockImplementation((harnessId, value, payer) => {
        const refusal = (value as { rate_limit?: { constraint_id?: string } }).rate_limit;
        if (refusal?.constraint_id === "seven_day_opus" && ++attempts <= failures)
          throw new Error("quota store unavailable");
        ingest(harnessId, value, payer);
      });
      const order = opusFirst ? [opus, account] : [account, opus];
      await f.step("claude-opus-5-5", refused({ api_error_status: 429 }, ...order));
      expect(f.warn).toHaveBeenCalledWith(
        expect.stringContaining("Model quota evidence was not recorded"),
      );
      // One more attempt, never a third; no refusal becomes the account's.
      expect(attempts).toBe(2);
      const windows = f.quota.read().snapshots.flatMap((snapshot) => snapshot.constraints);
      const cooldowns = windows
        .filter((constraint) => constraint.id.startsWith("cooldown"))
        .map(({ id, resets_at }) => [id, resets_at]);
      expect(cooldowns.sort()).toEqual([
        ["cooldown", at(now + 600)],
        ...(failures === 1 ? [["cooldown:seven_day_opus", at(now + 7200)]] : []),
      ]);
    });

    it("keeps a refusal that followed a partial reply on the login, with no retry offer", async () => {
      const partial = {
        type: "assistant",
        message: {
          id: "msg_1",
          model: "claude-sonnet-5-5",
          role: "assistant",
          content: [{ type: "text", text: "Hal" }],
        },
        parent_tool_use_id: null,
      };
      const f = await claudeSteps("claude-sonnet-5-5");
      const limited = await f.step(
        "claude-sonnet-5-5",
        refused({ api_error_status: 429 }, partial, limit({ rateLimitType: "five_hour" })),
      );
      expect(limited.problem).toMatchObject({
        code: "subscription_window_exhausted",
        context: { failure: { generation: "started" } },
      });
      expect(limited.problem?.context.retryOnOtherAccount).toBeUndefined();
      const paused = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
      expect(paused.dispatch.state).toBe("not_started");
      const g = await claudeSteps("claude-sonnet-5-5");
      const denied = await g.step(
        "claude-sonnet-5-5",
        refused({ api_error_status: 403, api_error_code: "verification_required" }, partial),
      );
      expect(denied.problem?.context).toMatchObject({ entitlementDenial: "verification_required" });
      expect(denied.problem?.context.retryOnOtherAccount).toBeUndefined();
      expect(g.unusable.live()).toEqual([
        expect.objectContaining({ harness_id: "claude", profile_id: "claude-a" }),
      ]);
    });

    it("judges an alias by the catalog read that selected it", async () => {
      const f = await claudeSteps("haiku", "claude-haiku-5-5");
      const result = async (id: string) =>
        JSON.parse((await f.services.routes.readModelResult(id)).bytes.toString());
      const served = await f.step("haiku", reply("claude-haiku-5-5"));
      expect(served.state).toBe("succeeded");
      expect(await result(served.id)).toMatchObject({
        route: { model: "claude-haiku-5-5" },
        modelMismatch: null,
      });
      expect(f.substitutions.live()).toEqual([]);
      const swapped = await f.step("haiku", reply("claude-sonnet-5-5"));
      expect(await result(swapped.id)).toMatchObject({
        modelMismatch: { requested: "haiku", observed: "claude-sonnet-5-5" },
      });
      expect(f.substitutions.live()).toMatchObject([{ requested_model: "haiku" }]);
    });

    it.each([
      ["haiku", "claude-haiku-5-5", []],
      ["haiku", "claude-sonnet-5-5", ["haiku"]],
      ["sonnet", "claude-sonnet-5-5", ["sonnet"]],
    ] as const)(
      "heals a coded 404 of %s by a later launch of it answered by %s only on a stated match",
      async (requested, answered, left) => {
        const f = await claudeSteps("haiku", "sonnet", "claude-haiku-5-5", "claude-sonnet-5-5");
        const held = (stdout: string) => {
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          f.spawn.mockImplementationOnce(async () => {
            await gate;
            return {
              code: 0,
              signal: null,
              stdout: Buffer.from(stdout, "utf8"),
              stderr: "",
              stdoutEnded: true,
            };
          });
          return release;
        };
        const blocked = () => f.unusable.live().map((row) => row.model);
        const notFound = refused({ api_error_status: 404, api_error_code: "model_not_found" });
        const refusals = [held(notFound), held(notFound)];
        const served = held(reply(answered));
        const exact = f.step(answered, "");
        await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledTimes(1));
        const selector = f.step(requested, "");
        await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledTimes(2));
        // Launched before either refusal is known, it is served after both.
        const later = f.step(requested, "");
        await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledTimes(3));
        for (const release of refusals) release();
        expect((await exact).problem?.code).toBe("model_unavailable");
        expect((await selector).problem?.code).toBe("model_unavailable");
        expect(blocked().sort()).toEqual([answered, requested].sort());
        served();
        expect((await later).state).toBe("succeeded");
        // The id that answered always heals. The selector heals only when the
        // adapter stated that it answered: a shared name or an unknown verdict
        // proves nothing.
        expect(blocked()).toEqual(left);
      },
    );

    it("refuses the login for every model on a typed subscription denial, with no soft mark or retry offer", async () => {
      const f = await claudeSteps("claude-sonnet-5-5", "claude-opus-5-5");
      const denied = await f.step(
        "claude-sonnet-5-5",
        refused({ api_error_status: 403, api_error_code: "verification_required" }),
      );
      expect(denied).toMatchObject({
        state: "failed",
        dispatch: { state: "response_received" },
        problem: {
          code: "provider_refused",
          context: { entitlementDenial: "verification_required" },
        },
      });
      expect(denied.problem?.context.retryOnOtherAccount).toBeUndefined();
      expect(f.unusable.live()).toEqual([
        expect.objectContaining({ harness_id: "claude", profile_id: "claude-a" }),
      ]);
      expect(f.refusals.live()).toEqual([]);
      expect(f.capabilities.live()).toEqual([]);
      // Another model of the same login is not launched either.
      const other = await f.step("claude-opus-5-5", reply("claude-opus-5-5"));
      expect(other.dispatch.state).toBe("not_started");
      // A strict pin also names this hold's remedy, as run admission does.
      const pinned = await f.step("claude-opus-5-5", reply("claude-opus-5-5"), {
        mode: "pin",
        profileId: "claude-a",
      });
      expect(pinned.problem).toMatchObject({
        code: "auth_unavailable",
        message:
          "The pinned model account has no verified current authentication: verification_required",
      });
      expect(f.spawn).toHaveBeenCalledTimes(1);
    });

    it("names a verification hold recorded while a pin's login was probed", async () => {
      const f = await claudeSteps("claude-sonnet-5-5");
      const ready = f.probe.getMockImplementation()!;
      f.probe.mockImplementationOnce(async (profile) => {
        // Another launch's typed denial lands while this pin's login is probed.
        f.unusable.record({
          harness_id: "claude",
          credential_route: "vendor_native",
          profile_id: "claude-a",
          model: null,
          code: "capability_refused",
          source: "attempt_stream",
          detail: "verification_required",
          observed_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
        return ready(profile);
      });
      const pinned = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"), {
        mode: "pin",
        profileId: "claude-a",
      });
      expect(f.probe).toHaveBeenCalledTimes(1);
      expect(pinned.problem).toMatchObject({
        code: "auth_unavailable",
        message:
          "The pinned model account has no verified current authentication: verification_required",
      });
      expect(f.spawn).not.toHaveBeenCalled();
    });

    it("refuses the login when a failed launch's retried request carried the exact denial, never after a recovered one", async () => {
      const denial = {
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 10,
        error: "oauth_org_not_allowed",
      };
      // The retry recovered: the reply stands and nothing is refused.
      const f = await claudeSteps("claude-sonnet-5-5");
      const recovered = await f.step(
        "claude-sonnet-5-5",
        reply("claude-sonnet-5-5", init(), denial),
      );
      expect(recovered.state).toBe("succeeded");
      expect(f.unusable.live()).toEqual([]);
      // The typed retry, then an uncoded 403: the login is refused for every model.
      const g = await claudeSteps("claude-sonnet-5-5", "claude-opus-5-5");
      const denied = await g.step("claude-sonnet-5-5", refused({ api_error_status: 403 }, denial));
      expect(denied.problem).toMatchObject({
        code: "provider_refused",
        context: { entitlementDenial: "oauth_org_not_allowed" },
      });
      expect(g.unusable.live()).toEqual([
        expect.objectContaining({ harness_id: "claude", profile_id: "claude-a", model: null }),
      ]);
      const other = await g.step("claude-opus-5-5", reply("claude-opus-5-5"));
      expect(other.dispatch.state).toBe("not_started");
      // A pin names no detail of a denial that is not a verification hold.
      const pinned = await g.step("claude-opus-5-5", reply("claude-opus-5-5"), {
        mode: "pin",
        profileId: "claude-a",
      });
      expect(pinned.problem).toMatchObject({ code: "auth_unavailable" });
      expect(pinned.problem?.message).toBe(
        "The pinned model account has no verified current authentication",
      );
      expect(g.spawn).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["an oversized request", { api_error_status: 413 }, "request_too_large"],
      [
        "a client too old for the model",
        { api_error_status: 400, api_error_code: "claude_code_version_too_old" },
        "vendor_cli_too_old",
      ],
    ])("marks no account for %s", async (_label, terminal, code) => {
      const f = await claudeSteps("claude-sonnet-5-5");
      const failed = await f.step("claude-sonnet-5-5", refused(terminal));
      expect(failed).toMatchObject({ state: "failed", problem: { code } });
      expect(failed.problem?.context.retryOnOtherAccount).toBeUndefined();
      expect(f.refusals.live()).toEqual([]);
      expect(f.capabilities.live()).toEqual([]);
      expect(f.unusable.live()).toEqual([]);
      // The login keeps serving.
      expect((await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"))).state).toBe(
        "succeeded",
      );
      expect(f.spawn).toHaveBeenCalledTimes(2);
    });

    it("lets usage billed to a foreign key source vouch for nothing of the managed login", async () => {
      const f = await claudeSteps("claude-sonnet-5-5");
      const foreign = reply("claude-sonnet-5-5", { ...init(), apiKeySource: "ANTHROPIC_API_KEY" });
      const withheld = await f.step("claude-sonnet-5-5", foreign);
      expect(withheld.problem?.code).toBe("credential_source_unconfirmed");
      expect(f.unusable.honored()).toEqual([]);
      // The managed login's own service still vouches for it.
      expect((await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"))).state).toBe(
        "succeeded",
      );
      expect(f.unusable.honored().some((row) => row.profile_id === "claude-a")).toBe(true);
    });

    it("records a login's native windows whatever the terminal, never a foreign key's or a replaced login's", async () => {
      const resetsAt = Math.floor(Date.now() / 1000) + 3600;
      const refusal = limit({ rateLimitType: "five_hour", resetsAt });
      const f = await claudeSteps("claude-sonnet-5-5");
      // A success measured near its limit keeps the measurement and pauses nothing.
      const warning = limit({
        status: "allowed_warning",
        rateLimitType: "seven_day",
        utilization: 0.9,
        resetsAt,
      });
      const warned = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5", init(), warning));
      expect(warned.state).toBe("succeeded");
      expect(f.quota.read().snapshots.flatMap((snapshot) => snapshot.constraints)).toContainEqual(
        expect.objectContaining({ id: "seven_day", used_ratio: 0.9 }),
      );
      // A refusal reported before the launch ended without a result pauses the login.
      await f.step("claude-sonnet-5-5", lines(init(), refusal));
      const paused = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
      expect(paused.dispatch.state).toBe("not_started");
      expect(f.spawn).toHaveBeenCalledTimes(2);

      const g = await claudeSteps("claude-sonnet-5-5");
      // Billed to an announced key, the window is not this login's.
      await g.step(
        "claude-sonnet-5-5",
        reply("claude-sonnet-5-5", { ...init(), apiKeySource: "ANTHROPIC_API_KEY" }, refusal),
      );
      // The login was replaced during the launch: its window binds no current credential.
      g.spawn.mockImplementationOnce(async () => {
        g.unusable.credentials.clearSubject("claude", "claude-a");
        return {
          code: 0,
          signal: null,
          stdout: Buffer.from(lines(init(), refusal), "utf8"),
          stderr: "",
          stdoutEnded: true,
        };
      });
      await g.step("claude-sonnet-5-5", "");
      expect(g.quota.read().snapshots).toEqual([]);
      expect((await g.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"))).state).toBe(
        "succeeded",
      );
    });

    it("orders a login's measurements by when they arrived, not by when their launch ended", async () => {
      const f = await claudeSteps("claude-sonnet-5-5");
      const t0 = Date.now();
      const resetsAt = Math.floor(t0 / 1000) + 3600;
      const measured = async (utilization: number, receivedAt: number) => {
        const stdout = reply(
          "claude-sonnet-5-5",
          init(),
          limit({ status: "allowed", rateLimitType: "seven_day", utilization, resetsAt }),
        );
        // The capture's receipt clock, keyed by the window line's ending LF.
        const lf = stdout.indexOf("\n", stdout.indexOf("rate_limit_event"));
        const exit = {
          code: 0,
          signal: null,
          stdout: Buffer.from(stdout, "utf8"),
          stderr: "",
          stdoutEnded: true,
          rateLimitReceivedAt: [{ lastLF: lf, at: receivedAt }],
        };
        f.spawn.mockImplementationOnce(async () => exit);
        expect((await f.step("claude-sonnet-5-5", stdout)).state).toBe("succeeded");
      };
      // The second launch ends last, but its window was read before the first one's.
      await measured(0.6, t0 - 1000);
      await measured(0.3, t0 - 5000);
      const windows = f.quota.read().snapshots.flatMap((snapshot) => snapshot.constraints);
      expect(windows.filter((constraint) => constraint.id === "seven_day")).toEqual([
        expect.objectContaining({ used_ratio: 0.6 }),
      ]);
    });

    it("paces the login when its native window could not be recorded at first", async () => {
      const f = await claudeSteps("claude-sonnet-5-5");
      const ingest = f.quota.ingest.bind(f.quota);
      let failed = false;
      vi.spyOn(f.quota, "ingest").mockImplementation((harnessId, value, payer) => {
        if (!failed && (value as { rate_limit?: unknown }).rate_limit) {
          failed = true;
          throw new Error("quota store unavailable");
        }
        ingest(harnessId, value, payer);
      });
      const resetsAt = Math.floor(Date.now() / 1000) + 600;
      const refusal = await f.step(
        "claude-sonnet-5-5",
        refused({ api_error_status: 429 }, limit({ rateLimitType: "five_hour", resetsAt })),
      );
      expect(refusal.problem?.code).toBe("subscription_window_exhausted");
      expect(failed).toBe(true);
      expect(f.warn).toHaveBeenCalledWith(
        expect.stringContaining("Model quota evidence was not recorded"),
      );
      // The window's one more attempt at the step's end holds the login.
      const paused = await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"));
      expect(paused.dispatch.state).toBe("not_started");
      expect(f.spawn).toHaveBeenCalledTimes(1);
    });

    /** Another run's weekly Opus refusal of this login. */
    const opusWindow = (f: { quota: QuotaRegistry }) =>
      f.quota.ingest("claude", {
        type: "status",
        session_id: "fixture-other-run",
        ts: new Date().toISOString(),
        credential_route: "vendor_native",
        credential_profile_id: "claude-a",
        rate_limit: {
          resets_at: new Date(Date.now() + 3_600_000).toISOString(),
          retry_delay_ms: null,
          constraint_id: "seven_day_opus",
          applies_to_models: ["opus"],
          applies_to_model_prefixes: ["claude-opus-"],
        },
      });

    it("holds a default its read resolves to Opus behind a weekly Opus window, through dispatch", async () => {
      // The selector names no family; the selected read's resolution meets the window.
      const f = await claudeSteps("default", "claude-sonnet-5-5");
      opusWindow(f);
      const held = await f.step("default", reply("claude-opus-5-5"));
      expect(held.dispatch.state).toBe("not_started");
      expect(f.spawn).not.toHaveBeenCalled();
      // No mark under either name, and the login still serves other models.
      expect(f.refusals.live()).toEqual([]);
      expect((await f.step("claude-sonnet-5-5", reply("claude-sonnet-5-5"))).state).toBe(
        "succeeded",
      );
      // Recorded after selection, before the launch: the dispatch gate asks again.
      const g = await claudeSteps("default");
      let checks = 0;
      g.hooks.auth = () => {
        if (++checks === 2) opusWindow(g);
      };
      const late = await g.step("default", reply("claude-opus-5-5"));
      expect(late.dispatch.state).toBe("not_started");
      expect(checks).toBe(2);
      expect(g.spawn).not.toHaveBeenCalled();
    });

    it.each(["launch", "admission", "display"] as const)(
      "judges a slower picker read a newer, different read replaced (%s)",
      async (kind) => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let reads = 0;
        const spawn = vi.fn();
        const f = await fixture({
          claude: {
            spawn,
            probeAuthStatus: async () => ({
              loggedIn: true,
              authed: true,
              authMethod: "claude.ai",
              probeError: null,
            }),
            // The version probe never answered: each operation reads its own picker.
            observeProgram: async () => ({
              selection: null,
              program: null,
              key: "unanswered",
              versionSource: "unknown" as const,
            }),
            // The first read saw default as Sonnet, then answered after a newer read saw Opus.
            probeModels: async () => {
              const first = ++reads === 1;
              const observedAtMs = Date.now() - (first ? 1000 : 0);
              if (first) await gate;
              const resolved = first ? "claude-sonnet-5-5" : "claude-opus-5-5[1m]";
              const row = { id: "default", label: null, context_window: null, routes: null };
              return {
                rows: [{ ...row, origin: "live" as const, resolved_model: resolved }],
                observedAtMs,
              };
            },
          },
        });
        opusWindow(f);
        const step: Partial<ModelCallRequest> = {
          source: "claude",
          model: "default",
          messages: [
            { role: "system", content: "own prompt" },
            { role: "user", content: "Hi?" },
          ],
        };
        // The slower read is a launch, a pinned GET admitting the same
        // selector, or a display that names no model.
        const model = kind === "admission" ? "default" : undefined;
        const read = () => f.services.routes.modelCatalog("claude", "claude-a", model, !!model);
        const slow: Promise<unknown> =
          kind === "launch" ? f.run(undefined, step) : read().catch((error: unknown) => error);
        await vi.waitFor(() => expect(reads).toBe(1));
        // The newer read resolves default to Opus, which the weekly window holds.
        expect((await f.run(undefined, step)).dispatch.state).toBe("not_started");
        release();
        const expected = {
          launch: { dispatch: { state: "not_started" }, problem: { code: "auth_changed" } },
          admission: { code: "auth_changed" },
          // A display names no model: its older read is returned, unbound.
          display: { source: "claude", credentialProfileId: "claude-a" },
        }[kind];
        expect(await slow).toMatchObject(expected);
        expect(spawn).not.toHaveBeenCalled();
      },
    );

    it("keeps an uncoded 404 an unclassified refusal: a soft mark, no model condemned", async () => {
      const f = await claudeSteps("claude-sonnet-5-5");
      const refused404 = await f.step("claude-sonnet-5-5", refused({ api_error_status: 404 }));
      expect(refused404.problem).toMatchObject({
        code: "provider_refused",
        context: { httpStatus: 404 },
      });
      expect(f.unusable.live()).toEqual([]);
      expect(f.refusals.live()).toMatchObject([
        { profile_id: "claude-a", requested_model: "claude-sonnet-5-5" },
      ]);
    });
  });

  it("catalog omission uses Auto and pin reads only its exact account, without a union", async () => {
    const f = await fixture();
    f.catalogModels.a = [model("only-a")];
    f.catalogModels.b = [model("only-b")];
    expect((await f.services.routes.modelCatalog("codex")).credentialProfileId).toBe("a");
    f.catalog.mockClear();
    const catalog = await f.services.routes.modelCatalog("codex", "b");
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["b"]);
    expect(catalog.models.map((entry) => entry.id)).toEqual(["only-b"]);
    expect(catalog.models[0]?.maxContextWindow).toBe(872000);
    await expect(f.services.routes.modelCatalog("codex", "absent")).rejects.toMatchObject({
      code: "model_account_unavailable",
    });
    f.cfg.credential_profiles[1]!.enabled = false;
    await expect(f.services.routes.modelCatalog("codex", "b")).rejects.toMatchObject({
      code: "model_account_unavailable",
    });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("model-aware Auto discovery finds a recovered compatible account without borrowing capacity", async () => {
    const f = await fixture();
    f.catalogModels.a = [model("only-a")];
    f.catalogModels.b = [{ ...model("test-model"), maxContextWindow: 500000 }];
    expect((await f.services.routes.modelCatalog("codex")).credentialProfileId).toBe("a");
    f.catalog.mockClear();
    const catalog = await f.services.routes.modelCatalog("codex", undefined, "test-model");
    expect(f.catalog.mock.calls.map(([input]) => input.profile.profile_id)).toEqual(["a", "b"]);
    expect(catalog.credentialProfileId).toBe("b");
    expect(catalog.accountFingerprint).toBe("b");
    expect(catalog.models).toEqual(f.catalogModels.b);
    await expect(f.services.routes.modelCatalog("codex", "a", "test-model")).rejects.toMatchObject({
      code: "model_unavailable",
    });
    expect(f.invoke).not.toHaveBeenCalled();
    expect(f.resources).not.toHaveBeenCalled();
  });

  it("keeps a usable preferred account and dispatches model commands before Agent normalization", async () => {
    const f = await fixture();
    const done = await f.run({ mode: "auto", preferredProfileId: "b" });
    expect(done.state).toBe("succeeded");
    expect(done.dispatch.route?.credentialProfileId).toBe("b");
    expect(f.agentRunner).not.toHaveBeenCalled();
    expect(await f.client.list({ page: { limit: 200, state: null, cursor: null } })).toEqual([]);
    expect(f.invoke).toHaveBeenCalledTimes(1);
    const read = await f.services.routes.readModelResult(done.id);
    expect(JSON.parse(read.bytes.toString()).message.content).toBe("own model reply");
    expect((await f.services.routes.getModelOperation(done.id)).response.state).toBe("ready");
    await f.services.routes.acknowledgeModelResult(done.id, read.sha256);
    expect(f.resources().listModelResources()).toEqual([]);
  });

  it("uses the same resolver to skip a preferred account lacking this model before any inference", async () => {
    const f = await fixture();
    f.catalogModels.b = [model("different")];
    const done = await f.run({ mode: "auto", preferredProfileId: "b" });
    expect(done.dispatch.route?.credentialProfileId).toBe("a");
    expect(f.catalog.mock.calls.map(([context]) => context.profile.profile_id)).toEqual(["b", "a"]);
    expect(f.invoke).toHaveBeenCalledTimes(1);
    const pinned = await f.run({ mode: "pin", profileId: "b" });
    expect(pinned.problem?.code).toBe("model_unavailable");
    // The first gate a pinned caller hits names the declared client version
    // too (issue #339): the version filter, not the account, decided the list.
    expect(pinned.problem?.message).toContain("client_version 0.156.1");
    expect(pinned.dispatch.state).toBe("not_started");
    f.catalogModels.a = [];
    const unsupported = await f.run();
    expect(unsupported.problem?.code).toBe("model_unavailable");
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it.each(["auto", "pin"] as const)(
    "advisory %s admits an explicit unlisted model without borrowing another account",
    async (mode) => {
      const f = await fixture({ inventoryAbsence: "advisory" });
      f.catalogModels.a = [];
      f.failures.b = "subscription_window_exhausted";
      await f.run({ mode: "pin", profileId: "b" });
      f.catalog.mockClear();
      f.invoke.mockClear();
      const done = await f.run(mode === "pin" ? { mode, profileId: "a" } : { mode });
      expect(done.state).toBe("succeeded");
      expect(done.dispatch.route?.credentialProfileId).toBe("a");
      expect(f.catalog).toHaveBeenCalledTimes(1);
      expect(f.invoke).toHaveBeenCalledTimes(1);
      expect(f.invoke.mock.calls[0]![0].model).toBe("test-model");
      const catalog = await f.services.routes.modelCatalog("codex", "a", "test-model", true);
      expect(catalog.models).toEqual([]);
      expect(catalog.admission).toEqual({
        requestedModel: "test-model",
        inventoryAbsence: "advisory",
      });
      expect(await f.services.routes.modelCatalog("codex", "a", "test-model")).not.toHaveProperty(
        "admission",
      );
    },
  );

  it("advisory requested-model observation and generation still obey model-scoped quota", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.catalogModels.a = [];
    f.failures.a = "subscription_window_exhausted";
    await f.run({ mode: "pin", profileId: "a" });
    // Display and admission reads see the same model-scoped windows.
    const scoped = <T extends { snapshots: QuotaSnapshot[] }>(state: T): T => ({
      ...state,
      snapshots: state.snapshots.map((row) => ({
        ...row,
        constraints: row.constraints.map((constraint) => ({
          ...constraint,
          applies_to_models: ["test-model"],
          applies_to_model_prefixes: [],
          applies_to_unspecified_model: false,
        })),
      })),
    });
    const readQuota = f.quota.read.bind(f.quota);
    const readAdmission = f.quota.readAdmission.bind(f.quota);
    vi.spyOn(f.quota, "read").mockImplementation(() => scoped(readQuota()));
    vi.spyOn(f.quota, "readAdmission").mockImplementation(() => scoped(readAdmission()));
    const other = await f.services.routes.modelCatalog("codex", "a", "other-model", true);
    expect(other.admission?.requestedModel).toBe("other-model");
    const blocked = await f.run({ mode: "pin", profileId: "a" });
    expect(blocked.problem?.code).toBe("subscription_window_exhausted");
    expect(blocked.dispatch.state).toBe("not_started");
    await expect(
      f.services.routes.modelCatalog("codex", "a", "test-model", true),
    ).rejects.toMatchObject({ code: "subscription_window_exhausted" });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    const sibling = await f.services.routes.modelCatalog("codex", undefined, "test-model", true);
    expect(sibling.credentialProfileId).toBe("b");
    expect(sibling.admission?.requestedModel).toBe("test-model");
  });

  it("an authoritative source preserves catalog absence beside unrelated quota", async () => {
    const f = await fixture();
    f.failures.b = "subscription_window_exhausted";
    await f.run({ mode: "pin", profileId: "b" });
    f.invoke.mockClear();
    f.catalogModels.a = [];
    const done = await f.run();
    expect(done.problem).toMatchObject({
      code: "credential_pool_exhausted",
      context: { poolCause: "unavailable", resetsAt: null },
    });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("catalog failure plus genuine quota retains unavailability without a whole-request reset", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.failures.b = "subscription_window_exhausted";
    const pinned = await f.run({ mode: "pin", profileId: "b" });
    expect(pinned.problem?.code).toBe("subscription_window_exhausted");
    expect(f.quota.read().snapshots.map((s) => s.subject.subject_id)).toEqual(["b"]);
    f.invoke.mockClear();
    f.catalog.mockClear();
    f.catalog.mockRejectedValue(
      Object.assign(new Error("catalog offline"), {
        problem: ControlProblem.parse({
          code: "catalog_unavailable",
          message: "catalog offline",
          retryable: true,
        }),
      }),
    );
    const done = await f.run();
    expect(done.problem).toMatchObject({
      code: "credential_pool_exhausted",
      context: { poolCause: "unavailable", resetsAt: null },
    });
    expect(done.dispatch.state).toBe("not_started");
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
    expect(f.invoke).not.toHaveBeenCalled();
    await expect(
      f.services.routes.modelCatalog("codex", "a", "test-model", true),
    ).rejects.toMatchObject({ problem: { code: "catalog_unavailable" } });
  });

  it("records confirmed quota in the shared registry; the next Auto operation rotates but pin refuses", async () => {
    const f = await fixture();
    f.failures.a = "subscription_window_exhausted";
    const first = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(first.problem?.code).toBe("subscription_window_exhausted");
    expect(f.quota.read().snapshots[0]?.subject.subject_id).toBe("a");
    const next = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(next.dispatch.route?.credentialProfileId).toBe("b");
    const pinned = await f.run({ mode: "pin", profileId: "a" });
    expect(pinned.problem?.code).toBe("subscription_window_exhausted");
    expect(pinned.dispatch.state).toBe("not_started");
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it("states a served-model mismatch as a typed fact; the next Auto operation prefers other accounts", async () => {
    const f = await fixture();
    const result = async (id: string) =>
      JSON.parse((await f.services.routes.readModelResult(id)).bytes.toString());
    f.served.a = "other-model";
    const first = await f.run();
    // One generation, an unchanged outcome and a fact the caller can act on.
    expect(first.state).toBe("succeeded");
    expect(first.problem).toBeNull();
    expect(first.routing).toMatchObject({
      selectionReason: "listed",
      poolEvents: [{ type: "route.account.pool_selected", payload: { profile_id: "a" } }],
    });
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
    expect(first.dispatch.route).toMatchObject({ credentialProfileId: "a", model: "other-model" });
    expect(await result(first.id)).toMatchObject({
      outcome: "completed",
      message: { content: "own model reply" },
      modelMismatch: { requested: "test-model", observed: "other-model" },
    });
    expect(f.substitutions.live()).toMatchObject([
      {
        harness_id: "codex",
        profile_id: "a",
        requested_model: "test-model",
      },
    ]);
    const next = await f.run();
    expect(next.dispatch.route?.credentialProfileId).toBe("b");
    expect(await result(next.id)).not.toHaveProperty("modelMismatch");
    // A preferred account and a pin are resolved before the ordering.
    f.clock.now += 60_000;
    const preferred = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(preferred.dispatch.route?.credentialProfileId).toBe("a");
    const pinned = await f.run({ mode: "pin", profileId: "a" });
    expect(pinned.dispatch.route?.credentialProfileId).toBe("a");
    expect(f.invoke).toHaveBeenCalledTimes(4);
  });

  it("takes turns through a fully substituting pool and restores the order when observations expire", async () => {
    const f = await fixture();
    f.served.a = f.served.b = "other-model";
    const chosen: Array<string | undefined> = [];
    for (let i = 0; i < 4; i += 1) {
      f.clock.now += 60_000;
      const done = await f.run();
      expect(done.state).toBe("succeeded");
      chosen.push(done.dispatch.route?.credentialProfileId);
    }
    // Never refused: a marked account is still selected, oldest observation first.
    expect(chosen).toEqual(["a", "b", "a", "b"]);
    f.clock.now += 31 * 60_000;
    expect(f.substitutions.live()).toEqual([]);
    expect((await f.run()).dispatch.route?.credentialProfileId).toBe("a");
  });

  it("states the mismatch on an incomplete terminal response too", async () => {
    // An answer that ran out of room was still produced by the other model.
    const f = await fixture();
    f.served.a = "other-model";
    f.incomplete.add("a");
    const run = await f.run({ mode: "pin", profileId: "a" });
    expect(
      JSON.parse((await f.services.routes.readModelResult(run.id)).bytes.toString()),
    ).toMatchObject({
      outcome: "incomplete",
      modelMismatch: { requested: "test-model", observed: "other-model" },
    });
    expect(f.substitutions.live()).toMatchObject([
      { profile_id: "a", requested_model: "test-model" },
    ]);
  });

  it("records no mismatch without a known, different model on a terminal response", async () => {
    const f = await fixture();
    f.served.a = null;
    const unknown = await f.run({ mode: "pin", profileId: "a" });
    expect(
      JSON.parse((await f.services.routes.readModelResult(unknown.id)).bytes.toString()),
    ).not.toHaveProperty("modelMismatch");
    f.served.a = "other-model";
    f.failures.a = "provider_failed";
    f.failureContext.a = {};
    const failed = await f.run({ mode: "pin", profileId: "a" });
    expect(failed.state).toBe("failed");
    expect(
      JSON.parse((await f.services.routes.readModelResult(failed.id)).bytes.toString()),
    ).not.toHaveProperty("modelMismatch");
    expect(f.substitutions.live()).toEqual([]);
  });

  it("keeps a source's own verdict that a differently named answer is the requested model", async () => {
    // A source that resolves its selectors (an alias, a dated snapshot) says so itself.
    const f = await fixture();
    f.served.a = "test-model-20261201";
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (request, context) => ({
      ...(await invoke(request, context)),
      modelMismatch: null,
    }));
    const done = await f.run({ mode: "pin", profileId: "a" });
    expect(done.state).toBe("succeeded");
    expect(done.dispatch.route).toMatchObject({ model: "test-model-20261201" });
    expect(
      JSON.parse((await f.services.routes.readModelResult(done.id)).bytes.toString()),
    ).toMatchObject({ modelMismatch: null });
    expect(f.substitutions.live()).toEqual([]);
  });

  it("names the requested model on a failure beside, never instead of, the observed one (#649)", async () => {
    const f = await fixture();
    const stored = async (id: string) =>
      ModelCallResult.parse(
        JSON.parse((await f.services.routes.readModelResult(id)).bytes.toString()),
      );
    // A pinned non-capability HTTP failure: no capability decoration names it.
    f.failures.a = "provider_failed";
    f.failureContext.a = { httpStatus: 503 };
    f.served.a = null;
    const unobserved = await f.run({ mode: "pin", profileId: "a" });
    expect(unobserved).toMatchObject({
      state: "failed",
      dispatch: { state: "response_received", route: { credentialProfileId: "a", model: null } },
      problem: {
        code: "provider_failed",
        context: { httpStatus: 503, requestedModel: "test-model" },
      },
    });
    expect((await stored(unobserved.id)).problem).toEqual(unobserved.problem);
    // A failed terminal that disclosed another model keeps it as the observed route model.
    f.served.a = "other-model";
    const substituted = await f.run({ mode: "pin", profileId: "a" });
    expect(substituted).toMatchObject({
      dispatch: { route: { model: "other-model" } },
      problem: { context: { requestedModel: "test-model" } },
    });
    expect(await stored(substituted.id)).not.toHaveProperty("modelMismatch");
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it("states a mismatch on an incomplete answer unchanged while its problem names the request (#649)", async () => {
    const f = await fixture({
      adapter: {
        id: "codex",
        catalog: async ({ profile }) => ({
          source: "codex",
          credentialProfileId: profile.profile_id,
          accountFingerprint: profile.profile_id,
          observedAt: new Date().toISOString(),
          sourceProgram: null,
          provenance: "fixture exact catalog",
          clientVersion: "0.156.1",
          clientVersionSource: "verified_transport",
          models: [model()],
        }),
        invoke: async (request, context) => {
          const route = {
            source: "codex",
            credentialProfileId: context.profile.profile_id,
            accountFingerprint: context.profile.profile_id,
            model: request.model,
          };
          await context.onDispatch(route);
          return ModelCallResult.parse({
            outcome: "incomplete",
            message: { role: "assistant", content: "partial reply" },
            route: { ...route, model: "other-model" },
            usage: { input_tokens: 5, output_tokens: 3 },
            cost: {
              knowledge: "unknown",
              billing: "unknown",
              source: "fixture",
              provenance: ["f"],
            },
            appliedOptions: {},
            problem: { code: "provider_incomplete", message: "ran out of room", retryable: false },
          });
        },
      },
    });
    const done = await f.run({ mode: "pin", profileId: "a" });
    expect(done).toMatchObject({
      state: "interrupted",
      dispatch: { state: "response_received", route: { model: "other-model" } },
      problem: { code: "provider_incomplete", context: { requestedModel: "test-model" } },
    });
    expect(
      ModelCallResult.parse(
        JSON.parse((await f.services.routes.readModelResult(done.id)).bytes.toString()),
      ),
    ).toMatchObject({
      outcome: "incomplete",
      route: { model: "other-model" },
      modelMismatch: { requested: "test-model", observed: "other-model" },
      problem: done.problem,
    });
  });

  it("names the requested model on refusals before any dispatch, with no route (#649)", async () => {
    const f = await fixture();
    const unknownPin = await f.run({ mode: "pin", profileId: "missing" });
    expect(unknownPin).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started", route: null },
      response: { state: "absent" },
      problem: { code: "model_account_unavailable", context: { requestedModel: "test-model" } },
    });
    f.catalog.mockRejectedValueOnce(
      Object.assign(new Error("catalog unavailable"), {
        problem: ControlProblem.parse({
          code: "catalog_unavailable",
          message: "catalog unavailable",
          retryable: false,
        }),
      }),
    );
    const catalogRefusal = await f.run({ mode: "pin", profileId: "a" }, { model: "other-model" });
    expect(catalogRefusal).toMatchObject({
      dispatch: { state: "not_started", route: null },
      problem: {
        code: "catalog_unavailable",
        context: { source: "codex", credentialProfileId: "a", requestedModel: "other-model" },
      },
    });
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("types an all-quota pool before catalog polling or another generation", async () => {
    const f = await fixture();
    f.failures.a = f.failures.b = "subscription_window_exhausted";
    await f.run({ mode: "pin", profileId: "a" });
    await f.run({ mode: "pin", profileId: "b" });
    const done = await f.run();
    expect(done.problem).toMatchObject({
      code: "subscription_window_exhausted",
      context: { poolCause: "quota", resetsAt: expect.any(String) },
    });
    expect(done.dispatch.state).toBe("not_started");
    await expect(f.services.routes.modelCatalog("codex")).rejects.toMatchObject({
      problem: { code: "subscription_window_exhausted", context: { poolCause: "quota" } },
    });
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.catalog).toHaveBeenCalledTimes(2);
  });

  it.each(["empty", "disabled"])(
    "keeps an %s pool unavailable instead of inventing quota or logout",
    async (kind) => {
      const f = await fixture();
      if (kind === "empty") f.cfg.credential_profiles = [];
      else
        f.cfg.credential_profiles.forEach((profile) => {
          profile.enabled = false;
        });
      const done = await f.run();
      expect(done.problem).toMatchObject({
        code: "credential_pool_exhausted",
        context: { poolCause: "unavailable", resetsAt: null },
      });
      expect(f.invoke).not.toHaveBeenCalled();
      expect(f.catalog).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["auth_required", "auth_required", "auth_required", "auth"],
    ["auth_required", "subscription_window_exhausted", "credential_pool_exhausted", "mixed"],
  ])("preserves the proved pool causes %s + %s", async (a, b, expectedCode, poolCause) => {
    const f = await fixture();
    f.failures.a = a;
    f.failures.b = b;
    // Declare the vendor fact that accompanies each code on the live route: a
    // rejected credential arrives as HTTP 401, a spent window as a reset time.
    for (const [id, code] of [
      ["a", a],
      ["b", b],
    ] as const)
      f.failureContext[id] =
        code === "auth_required"
          ? { httpStatus: 401 }
          : { resetsAt: new Date(Date.now() + 60000).toISOString() };
    await f.run({ mode: "pin", profileId: "a" });
    await f.run({ mode: "pin", profileId: "b" });
    const done = await f.run();
    expect(done.problem).toMatchObject({ code: expectedCode, context: { poolCause } });
    expect(done.dispatch.state).toBe("not_started");
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });

  it("does not let a final catalog refusal relabel a mixed pool as all-auth or all-quota", async () => {
    const f = await fixture();
    f.catalog.mockImplementation(async (context) => {
      throw Object.assign(new Error("catalog refusal"), {
        problem: ControlProblem.parse({
          code:
            context.profile.profile_id === "a" ? "auth_required" : "subscription_window_exhausted",
          message: "catalog refusal",
          retryable: false,
        }),
      });
    });
    const done = await f.run();
    expect(done.problem).toMatchObject({
      code: "credential_pool_exhausted",
      context: { poolCause: "mixed" },
    });
    expect(f.catalog).toHaveBeenCalledTimes(2);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  const unreachable = (sharedEndpoint = false, errorCode = "ENOTFOUND") =>
    // The live adapter's refusal when the catalog fetch never reached the provider.
    Object.assign(new Error("fetch failed"), {
      problem: ControlProblem.parse({
        code: "catalog_unavailable",
        message: `The model provider could not be reached from this machine (${errorCode}).`,
        retryable: true,
        context: {
          cause: "network",
          errorCode,
          ...(sharedEndpoint ? { networkScope: "shared_endpoint" } : {}),
        },
      }),
    });
  it.each(["ENOTFOUND", "ECONNREFUSED"])(
    "names account-scoped %s as a network outage only after trying both catalogs",
    async (errorCode) => {
      const f = await fixture();
      f.catalog.mockRejectedValue(unreachable(false, errorCode));
      const done = await f.run();
      expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b"]);
      expect(done.problem).toMatchObject({
        code: "catalog_unavailable",
        message: expect.stringContaining(`could not be reached from this machine (${errorCode})`),
        retryable: true,
        context: { poolCause: "network", cause: "network", errorCode, poolCauses: [] },
      });
      expect(f.invoke).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "stops selection and catalog reads on a proven shared outage (preferred=%s)",
    async (preferred) => {
      const f = await fixture();
      if (!preferred) {
        f.cfg.credential_profiles.push({
          ...f.profiles[0]!,
          profile_id: "c",
          isolation_locator: join(f.root, "c"),
        });
        f.catalogModels.c = [model()];
      }
      const admissions = vi.spyOn(f.quota, "readAdmission");
      const readiness = vi.spyOn(f.services.loginReadiness, "probe");
      let atFailure: number[] = [];
      f.catalog.mockImplementation(async () => {
        atFailure = [admissions.mock.calls.length, readiness.mock.calls.length];
        throw unreachable(true);
      });
      const done = await f.run(
        preferred ? { mode: "auto", preferredProfileId: "a" } : { mode: "auto" },
      );
      expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
      if (preferred)
        expect(f.probe.mock.calls.map(([profile]) => profile.profile_id)).toEqual(["a"]);
      expect([admissions.mock.calls.length, readiness.mock.calls.length]).toEqual(atFailure);
      expect(done.problem).toMatchObject({
        code: "catalog_unavailable",
        retryable: true,
        context: {
          poolCause: "network",
          cause: "network",
          errorCode: "ENOTFOUND",
          networkScope: "shared_endpoint",
          poolCauses: [],
        },
      });
      expect(f.invoke).not.toHaveBeenCalled();
    },
  );

  async function sharedOutageWithFallback(accountFingerprint: string | null) {
    const f = await fixture({ inventoryAbsence: "advisory" });
    const read = f.catalog.getMockImplementation()!;
    f.catalogModels.a = []; // Valid advisory fallback; do not finish selection at A.
    const first = {
      ...(await read({ profile: f.profiles[0]!, signal: new AbortController().signal })),
      accountFingerprint,
    };
    const duringOutage: { occupy?: () => void } = {};
    f.catalog.mockImplementation(async ({ profile }) => {
      if (profile.profile_id === "a") return first;
      duringOutage.occupy?.();
      throw unreachable(true);
    });
    const run = async () => {
      const done = await f.run({ mode: "auto", preferredProfileId: "a" });
      expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b"]);
      return done;
    };
    return { ...f, first, duringOutage, run };
  }

  const sharedOutageProblem = {
    code: "catalog_unavailable",
    retryable: true,
    context: {
      poolCause: "network",
      cause: "network",
      errorCode: "ENOTFOUND",
      networkScope: "shared_endpoint",
    },
  };

  function occupyFirst(
    f: Awaited<ReturnType<typeof fixture>>,
    first: ControlModelCatalogResponse,
    profileId = "a",
    take = true,
  ) {
    const bound = f.capabilities.bind("codex", first, "test-model");
    expect(f.capabilities.current(bound)).toBe(true);
    f.capabilities.refuse(
      bound,
      "fixture-refusal",
      ControlProblem.parse({
        code: "model_capability_refused",
        message: "fixture model refused",
        retryable: false,
      }),
      ModelCallRequest.parse({
        source: "codex",
        model: "test-model",
        account: { mode: "auto" },
        messages: [{ role: "system", content: "fixture earlier request" }],
      }),
    );
    expect(f.capabilities.state("codex", profileId, "test-model")).toBe("provisional");
    f.clock.now += 4 * 60 * 60_000;
    expect(f.capabilities.state("codex", profileId, "test-model")).toBe("probe_due");
    if (!take) return;
    expect(f.capabilities.reserve(bound, "another-operation")).toBe(true);
    expect(f.capabilities.state("codex", profileId, "test-model")).toBe("probing");
  }

  it("does not pick again when the only bound fallback's probe belongs to another operation", async () => {
    const f = await sharedOutageWithFallback("a");
    f.duringOutage.occupy = () => occupyFirst(f, f.first);
    const done = await f.run();
    expect(f.capabilities.state("codex", "a", "test-model")).toBe("probing");
    expect(done.problem).toMatchObject(sharedOutageProblem);
    expect(done.dispatch.state).toBe("not_started");
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("uses the next already-read bound catalog when the first cannot be reserved", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    const third = { ...f.profiles[0]!, profile_id: "c", isolation_locator: join(f.root, "c") };
    f.cfg.credential_profiles.push(third);
    f.catalogModels.a = f.catalogModels.b = [];
    const read = f.catalog.getMockImplementation()!;
    let first: ControlModelCatalogResponse | undefined;
    f.catalog.mockImplementation(async (ctx) => {
      if (ctx.profile.profile_id === "c") {
        occupyFirst(f, first!);
        throw unreachable(true);
      }
      const catalog = await read(ctx);
      if (ctx.profile.profile_id === "a") first = catalog;
      return catalog;
    });
    const done = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b", "c"]);
    expect(f.capabilities.state("codex", "a", "test-model")).toBe("probing");
    expect(done.dispatch.route).toMatchObject({
      credentialProfileId: "b",
      accountFingerprint: "b",
    });
    expect(done.state).toBe("succeeded");
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps previously read fallbacks when a probe reservation races before shared DNS", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.cfg.credential_profiles.push({
      ...f.profiles[0]!,
      profile_id: "c",
      isolation_locator: join(f.root, "c"),
    });
    f.catalogModels.a = [];
    const read = f.catalog.getMockImplementation()!;
    const probeCatalog = await f.services.routes.modelCatalog("codex", "b");
    f.catalog.mockClear(); // The setup read is not part of the Auto selection.
    occupyFirst(f, probeCatalog, "b", false);
    const reserve = f.capabilities.reserve.bind(f.capabilities);
    vi.spyOn(f.capabilities, "reserve").mockImplementation((binding, owner) => {
      if (binding.profileId !== "b") return reserve(binding, owner);
      expect(f.capabilities.state("codex", "b", "test-model")).toBe("probe_due");
      expect(reserve(binding, "other-operation")).toBe(true);
      const taken = reserve(binding, owner);
      expect(taken).toBe(false);
      return taken;
    });
    let firstCatalog: ControlModelCatalogResponse | undefined;
    f.catalog.mockImplementation(async (ctx) => {
      if (ctx.profile.profile_id === "c") {
        expect(f.capabilities.state("codex", "b", "test-model")).toBe("probing");
        expect(f.invoke).not.toHaveBeenCalled();
        throw unreachable(true);
      }
      const catalog = await read(ctx);
      if (ctx.profile.profile_id === "a") firstCatalog = catalog;
      return catalog;
    });
    const done = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b", "c"]);
    expect(done.state).toBe("succeeded");
    expect(done.dispatch.route).toMatchObject({
      credentialProfileId: "a",
      accountFingerprint: "a",
    });
    expect(done.routing?.selectionReason).toBe("unlisted_fallback");
    expect(firstCatalog).toBeDefined();
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ model: "test-model" }),
      expect.objectContaining({ catalog: firstCatalog }),
    );
  });

  it("shared DNS preserves an already ranked undated cooldown without claiming a quota reset", async () => {
    const f = await fixture();
    f.quota.ingest("codex", {
      type: "status",
      session_id: "fixture-old-run",
      ts: new Date().toISOString(),
      credential_route: "vendor_native",
      credential_profile_id: "b",
      rate_limit: {
        applies_to_request_kinds: ["text"],
        resets_at: null,
        retry_delay_ms: null,
        reopening: "unknown",
      },
    });
    f.catalog.mockRejectedValue(unreachable(true));
    const done = await f.run();
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
    expect(done.problem).toMatchObject({
      code: "catalog_unavailable",
      context: { poolCause: "network", poolCauses: ["unavailable"] },
    });
    expect(done.problem?.context.resetsAt).toBeUndefined();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("refuses before invoke when the fallback cannot bind its already-read catalog", async () => {
    const f = await sharedOutageWithFallback(null);
    const done = await f.run();
    expect(done.problem).toMatchObject(sharedOutageProblem);
    expect(done.dispatch.state).toBe("not_started");
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("dispatches once with the eligible fallback's known account and original catalog", async () => {
    const f = await sharedOutageWithFallback("a");
    const done = await f.run();
    expect(done.state).toBe("succeeded");
    expect(done.problem).toBeNull();
    expect(done.dispatch.route).toMatchObject({
      credentialProfileId: "a",
      accountFingerprint: "a",
    });
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(f.invoke).toHaveBeenCalledWith(
      expect.objectContaining({ model: "test-model" }),
      expect.objectContaining({ catalog: f.first }),
    );
  });

  it("does not reopen catalog discovery when the dispatched fallback refuses the model", async () => {
    const f = await sharedOutageWithFallback("a");
    f.failures.a = "model_capability_refused";
    f.failureContext.a = { generationStarted: false, capabilityKind: "fixture" };
    const done = await f.run();
    expect(done.dispatch.route?.credentialProfileId).toBe("a");
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(done.problem).toMatchObject({
      code: "model_capability_refused",
      context: { retryOnOtherAccount: false, alternativeRemains: false },
    });
  });

  it.each([
    [false, "quota"],
    [true, "quota"],
    [false, "auth"],
    [true, "auth"],
  ] as const)(
    "keeps observed pool causes with shared DNS marker %s and sibling %s",
    async (shared, cause) => {
      const f = await fixture();
      f.failures.b = cause === "quota" ? "subscription_window_exhausted" : "auth_required";
      if (cause === "auth") f.failureContext.b = { httpStatus: 401 };
      await f.run({ mode: "pin", profileId: "b" });
      f.invoke.mockClear();
      f.catalog.mockReset();
      const admissions = vi.spyOn(f.quota, "readAdmission");
      const readiness = vi.spyOn(f.services.loginReadiness, "probe");
      let admissionsAtCatalog = -1;
      let readinessAtCatalog = -1;
      f.catalog.mockImplementation(async () => {
        admissionsAtCatalog = admissions.mock.calls.length;
        readinessAtCatalog = readiness.mock.calls.length;
        throw unreachable(shared);
      });
      const done = await f.run();
      expect(done.problem).toMatchObject({
        code: "catalog_unavailable",
        retryable: true,
        context: {
          cause: "network",
          errorCode: "ENOTFOUND",
          poolCause: "network",
          poolCauses: [cause],
        },
      });
      expect(done.problem?.context.resetsAt).toBeUndefined();
      expect(done.dispatch.state).toBe("not_started");
      expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
      expect(admissions.mock.calls.length - admissionsAtCatalog).toBe(shared ? 0 : 1);
      if (shared) expect(readiness.mock.calls.length).toBe(readinessAtCatalog);
      expect(f.invoke).not.toHaveBeenCalled();
    },
  );

  it("keeps an observed missing ChatGPT login beside shared DNS without probing again", async () => {
    const f = await fixture();
    const ready = f.probe.getMockImplementation()!;
    f.probe.mockImplementation((profile) =>
      profile.profile_id === "b"
        ? Promise.resolve({
            profile_id: "b",
            harness_id: "codex",
            availability: "unavailable",
            verification: "not_run",
            verification_source: "local_store",
            detail: "no ChatGPT login in the profile CODEX_HOME (run the profile login)",
            last_verified_at: null,
          })
        : ready(profile),
    );
    f.catalog.mockRejectedValue(unreachable(true));
    const done = await f.run();
    expect(done.problem).toMatchObject({
      ...sharedOutageProblem,
      context: { ...sharedOutageProblem.context, poolCauses: ["unavailable"] },
    });
    expect(done.problem?.context.resetsAt).toBeUndefined();
    expect(f.probe.mock.calls.map(([profile]) => profile.profile_id).sort()).toEqual(["a", "b"]);
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
    expect(done.dispatch.state).toBe("not_started");
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("keeps a known model-scoped refusal alongside shared DNS without another selection", async () => {
    const f = await fixture();
    f.failures.b = "model_capability_refused";
    f.failureContext.b = { httpStatus: 404, vendorCode: "model_not_found" };
    const prior = await f.run({ mode: "pin", profileId: "b" });
    expect(prior.problem?.code).toBe("model_capability_refused");
    expect(f.unusable.live()).toMatchObject([
      { profile_id: "b", model: "test-model", code: "capability_refused" },
    ]);
    f.invoke.mockClear();
    f.catalog.mockReset();
    const admissions = vi.spyOn(f.quota, "readAdmission");
    const readiness = vi.spyOn(f.services.loginReadiness, "probe");
    let readsAtFailure: number[] = [];
    f.catalog.mockImplementation(async () => {
      readsAtFailure = [admissions.mock.calls.length, readiness.mock.calls.length];
      throw unreachable(true);
    });
    const done = await f.run();
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
    expect(done.problem).toMatchObject({
      ...sharedOutageProblem,
      context: { ...sharedOutageProblem.context, poolCauses: ["model"] },
    });
    expect(done.problem?.context.resetsAt).toBeUndefined();
    expect(done.dispatch.state).toBe("not_started");
    expect([admissions.mock.calls.length, readiness.mock.calls.length]).toEqual(readsAtFailure);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each([
    [true, "The selected Codex account's catalog could not be reached."],
    [false, "catalog refusal"],
    [false, "Codex did not return a model catalog."],
  ] as const)(
    "keeps a catalog failure without network evidence as an unavailable pool (%s, %s)",
    async (retryable, message) => {
      const f = await fixture();
      f.catalog.mockRejectedValue(
        Object.assign(new Error(retryable ? "network is unreachable" : "catalog refusal"), {
          problem: ControlProblem.parse({
            code: "catalog_unavailable",
            message,
            retryable,
            context: {},
          }),
        }),
      );
      const done = await f.run();
      expect(done.problem).toMatchObject({
        code: "credential_pool_exhausted",
        message: "No managed account can currently serve this model request",
        context: { poolCause: "unavailable", resetsAt: null },
      });
      expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b"]);
      expect(f.invoke).not.toHaveBeenCalled();
    },
  );

  it("preserves existing vendor-poller auth proof for Auto and pin without another probe generation", async () => {
    const f = await fixture();
    const read = f.quota.read.bind(f.quota);
    vi.spyOn(f.quota, "read").mockImplementation(() => ({
      ...read(),
      absences: f.profiles.map((profile) =>
        QuotaAbsence.parse({
          subject: {
            harness: "codex",
            subject_id: profile.profile_id,
            credential_route: "vendor_native",
          },
          reason: "auth_revoked",
          observed_at: new Date().toISOString(),
          detail: "fixture vendor refusal",
        }),
      ),
    }));
    expect((await f.run()).problem).toMatchObject({
      code: "auth_required",
      context: { poolCause: "auth" },
    });
    expect((await f.run({ mode: "pin", profileId: "a" })).problem?.code).toBe("auth_required");
    expect(f.probe).not.toHaveBeenCalled();
    expect(f.catalog).not.toHaveBeenCalled();
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("keeps unproven profile failure distinct from a sibling's confirmed auth failure", async () => {
    const f = await fixture();
    f.failureContext.a = { httpStatus: 401 };
    f.failures.a = "auth_required";
    await f.run({ mode: "pin", profileId: "a" });
    const original = f.probe.getMockImplementation()!;
    f.probe.mockImplementation(async (profile) =>
      profile.profile_id === "b"
        ? { ...(await original(profile)), availability: "unknown", verification: "not_run" }
        : original(profile),
    );
    const done = await f.run();
    expect(done.problem).toMatchObject({
      code: "credential_pool_exhausted",
      context: { poolCause: "unavailable" },
    });
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it.each(["rate_limited", "auth_refresh_failed"])(
    "records the vendor-named reset for a typed %s without reinterpreting it as logout",
    async (code) => {
      const f = await fixture();
      f.failures.a = code;
      const reset = new Date(f.clock.now + 60_000).toISOString();
      f.failureContext.a = { resetsAt: reset };
      const done = await f.run({ mode: "pin", profileId: "a" });
      expect(done.problem?.code).toBe(code);
      expect(f.quota.read().snapshots).toMatchObject([
        {
          subject: { subject_id: "a" },
          constraints: [{ id: "cooldown", resets_at: reset, cooldown_until: reset }],
        },
      ]);
      expect(f.unusable.live()).toEqual([]);
    },
  );

  it("writes no cooldown when a rate limit arrives without a vendor reset or delay", async () => {
    const f = await fixture();
    f.catalog.mockRejectedValueOnce(
      Object.assign(new Error("rate limited"), {
        problem: ControlProblem.parse({
          code: "rate_limited",
          message: "rate limited",
          retryable: true,
        }),
      }),
    );
    const done = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(done.state).toBe("succeeded");
    expect(done.dispatch.route?.credentialProfileId).toBe("b");
    expect(f.quota.read().snapshots).toEqual([]);
    expect(f.unusable.live()).toEqual([]);
  });

  it("a Codex usage refusal with no reopening keeps raw-model demand off the account until its own recheck, whatever a read says (#318)", async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: t0, shouldAdvanceTime: true });
    try {
      const f = await fixture();
      const refusedAt = Date.now();
      // The Codex adapter's typed refusal, through the daemon's own ingest.
      f.quota.ingest("codex", {
        type: "status",
        session_id: "earlier-run",
        ts: new Date().toISOString(),
        credential_route: "vendor_native",
        credential_profile_id: "a",
        rate_limit: {
          applies_to_request_kinds: ["text"],
          resets_at: null,
          retry_delay_ms: null,
          reopening: "unknown",
        },
      });
      const refusal = () =>
        f.quota
          .read()
          .snapshots.flatMap((snapshot) => snapshot.constraints)
          .filter((constraint) => constraint.id === REOPENING_UNKNOWN_COOLDOWN_ID);
      const [kept] = refusal();
      const recheck = Date.parse(kept!.cooldown_until!);
      // The existing bounded default: five minutes from the refusal, no vendor time.
      expect(recheck - refusedAt).toBeGreaterThanOrEqual(5 * 60_000);
      expect(recheck - Date.now()).toBeLessThanOrEqual(5 * 60_000);
      vi.setSystemTime(recheck - 60_000);
      // A Refresh's newer recognized read with nothing measured retires nothing.
      f.quota.upsert({
        subject: {
          harness: "codex",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "a",
        },
        constraints: [],
        source: "codex_app_server",
        observed_at: new Date().toISOString(),
        freshness: "fresh",
      });
      expect(refusal()).toEqual([kept]);
      const early = await f.run({ mode: "pin", profileId: "a" });
      expect(early.dispatch.state).toBe("not_started");
      // Typed, with no invented reset, and naming the requested model (#649).
      expect(early.problem).toMatchObject({
        code: "vendor_limit_rejected",
        context: { resetsAt: null, requestedModel: "test-model" },
      });
      // Auto demand meanwhile is served by the other account, never by "a".
      expect((await f.run()).dispatch.route?.credentialProfileId).toBe("b");
      expect(f.invoke.mock.calls.map(([, context]) => context.profile.profile_id)).toEqual(["b"]);
      vi.setSystemTime(recheck);
      const due = await f.run({ mode: "pin", profileId: "a" });
      expect(due.state).toBe("succeeded");
      expect(due.dispatch.route?.credentialProfileId).toBe("a");
      expect(f.invoke.mock.calls.map(([, context]) => context.profile.profile_id)).toEqual([
        "b",
        "a",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a status-less provider failure without a cooldown or a verdict", async () => {
    const f = await fixture();
    f.failureContext.a = {};
    f.failures.a = "provider_failed";
    const done = await f.run({ mode: "pin", profileId: "a" });
    expect(done.problem?.code).toBe("provider_failed");
    expect(f.quota.read().snapshots).toEqual([]);
    expect(f.unusable.live()).toEqual([]);
  });

  it("condemns a credential only on the adapter's confirmed auth loss, not on a bare 401", async () => {
    const f = await fixture();
    // The adapter emits this code precisely because a 401 on a token whose
    // freshness it could not confirm is no proof that a new login is needed.
    f.failureContext.a = { httpStatus: 401 };
    f.failures.a = "auth_refresh_failed";
    expect(await f.run({ mode: "pin", profileId: "a" })).toMatchObject({
      dispatch: { state: "response_received", route: { credentialProfileId: "a" } },
      problem: { code: "auth_refresh_failed", context: { httpStatus: 401 } },
    });
    expect(f.unusable.live()).toEqual([]);
    expect(f.quota.read().snapshots).toEqual([]);
    const g = await fixture();
    g.failureContext.a = { httpStatus: 401 };
    g.failures.a = "auth_required";
    expect(await g.run({ mode: "pin", profileId: "a" })).toMatchObject({
      dispatch: { state: "response_received", route: { credentialProfileId: "a" } },
      problem: { code: "auth_required", context: { httpStatus: 401 } },
    });
    expect(g.unusable.live()).toMatchObject([
      { profile_id: "a", code: "auth_revoked", model: null, detail: "authentication_failed" },
    ]);
    expect(g.quota.read().snapshots).toEqual([]);
  });

  it("rejects a pin and moves Auto to a sibling after confirmed authentication loss", async () => {
    const f = await fixture();
    f.failureContext.a = { httpStatus: 401 };
    f.failures.a = "auth_required";
    await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(f.unusable.live()[0]).toMatchObject({
      harness_id: "codex",
      profile_id: "a",
      code: "auth_revoked",
    });
    const pinned = await f.run({ mode: "pin", profileId: "a" });
    expect(pinned.problem).toMatchObject({
      code: "auth_required",
      context: { credentialProfileId: "a" },
    });
    expect(pinned.dispatch.state).toBe("not_started");
    expect(f.invoke).toHaveBeenCalledTimes(1);
    expect(
      (await f.run({ mode: "auto", preferredProfileId: "a" })).dispatch.route?.credentialProfileId,
    ).toBe("b");
  });

  it.each(["auth_required", "subscription_window_exhausted", "catalog_unavailable"])(
    "tries the sibling after catalog %s before inference, while preserving strict pin",
    async (code) => {
      const f = await fixture();
      const original = f.catalog.getMockImplementation()!;
      // The vendor fact each refusal carries on the live route: a rejected
      // sign-in arrives as HTTP 401 with no reset time, a spent window names one.
      const vendorFact =
        code === "auth_required"
          ? { httpStatus: 401 }
          : code === "subscription_window_exhausted"
            ? { resetsAt: new Date(Date.now() + 60000).toISOString() }
            : {};
      f.catalog.mockImplementation(async (context) => {
        if (context.profile.profile_id === "a")
          throw Object.assign(new Error("catalog refused"), {
            problem: ControlProblem.parse({
              code,
              message: "catalog refused",
              retryable: false,
              context: vendorFact,
            }),
          });
        return original(context);
      });
      const done = await f.run({ mode: "auto", preferredProfileId: "a" });
      expect(done.state).toBe("succeeded");
      expect(done.dispatch.route?.credentialProfileId).toBe("b");
      expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b"]);
      expect(f.invoke).toHaveBeenCalledTimes(1);
      const g = await fixture();
      g.catalog.mockRejectedValueOnce(
        Object.assign(new Error("catalog refused"), {
          problem: ControlProblem.parse({ code, message: "catalog refused", retryable: false }),
        }),
      );
      const pinned = await g.run({ mode: "pin", profileId: "a" });
      expect(pinned.problem).toMatchObject({
        code,
        context: { source: "codex", credentialProfileId: "a" },
      });
      expect(pinned.dispatch.state).toBe("not_started");
      expect(g.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a"]);
      expect(g.invoke).not.toHaveBeenCalled();
    },
  );

  it("does not turn local verification failure into a confirmed sign-in requirement", async () => {
    const f = await fixture();
    f.unusable.record({
      harness_id: "codex",
      profile_id: "a",
      code: "verification_failed",
      source: "local_probe",
      model: null,
      detail: "probe failed",
      observed_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60000).toISOString(),
    });
    const result = await f.run({ mode: "pin", profileId: "a" });
    expect(result.state).toBe("failed");
    expect(result.problem?.code).toBe("auth_unavailable");
    expect(result.dispatch.state).toBe("not_started");
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("preserves a catalog authentication refusal when every Auto account needs sign-in", async () => {
    const f = await fixture();
    f.catalog.mockRejectedValue(
      Object.assign(new Error("login required"), {
        problem: ControlProblem.parse({
          code: "auth_required",
          message: "login required",
          retryable: false,
        }),
      }),
    );
    const done = await f.run();
    expect(done.problem?.code).toBe("auth_required");
    expect(f.catalog).toHaveBeenCalledTimes(2);
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "bounds catalog quota rejection without reset, even if evidence recording fails (%s)",
    async (brokenEvidence) => {
      const f = await fixture();
      f.catalog.mockRejectedValue(
        Object.assign(new Error("quota refused"), {
          problem: ControlProblem.parse({
            code: "subscription_window_exhausted",
            message: "quota refused",
            retryable: true,
          }),
        }),
      );
      if (brokenEvidence)
        vi.spyOn(f.quota, "ingest").mockImplementation(() => {
          throw new Error("journal unavailable");
        });
      const done = await f.run({ mode: "auto", preferredProfileId: "a" });
      expect(done.problem?.code).toBe("subscription_window_exhausted");
      expect(done.problem?.context.resetsAt).toBeNull();
      if (brokenEvidence) {
        expect(f.quota.ingest).toHaveBeenCalledTimes(2);
        expect(f.warn).toHaveBeenCalledWith(
          expect.stringContaining("quota evidence was not recorded: Error: journal unavailable"),
        );
      } else expect(f.warn).not.toHaveBeenCalled();
      expect(f.catalog.mock.calls.map(([context]) => context.profile.profile_id)).toEqual([
        "a",
        "b",
      ]);
      expect(f.invoke).not.toHaveBeenCalled();
    },
  );

  it("refuses a catalog for another account and never borrows an API-key row", async () => {
    const f = await fixture();
    const catalog = await f.services.routes.modelCatalog("codex", "b");
    f.catalog.mockResolvedValueOnce(catalog);
    expect((await f.run({ mode: "pin", profileId: "a" })).problem?.code).toBe(
      "model_catalog_identity_mismatch",
    );
    f.cfg.credential_profiles.push(
      CredentialProfile.parse({
        profile_id: "paid",
        harness_id: "codex",
        display_name: "Paid",
        credential_kind: "api_key",
        secret_ref: "openai:paid",
      }),
    );
    expect((await f.run({ mode: "pin", profileId: "paid" })).problem?.code).toBe(
      "model_account_unavailable",
    );
    expect(f.invoke).not.toHaveBeenCalled();
  });

  it("keeps legacy GC receipt shape and exposes model cleanup only on request", async () => {
    const f = await fixture();
    const cancel = vi.fn(async () => {});
    const hasMore = vi.fn(() => true);
    const gc = f.services.withRetention(
      Object.assign(
        async (request: { dry_run: boolean }) =>
          ControlGcReceipt.parse({
            dry_run: request.dry_run,
            started_at: new Date().toISOString(),
            finished_at: new Date().toISOString(),
            policy: {
              runs_max_age_days: 30,
              reviews_max_age_days: 14,
              keep_last_runs_per_project: 1,
            },
            examined_runs: 0,
            kept: {},
            freed_bytes: 0,
          }),
        { cancel, hasMore },
      ),
    );
    await gc.cancel!();
    expect(cancel).toHaveBeenCalledOnce();
    expect(gc.hasMore?.()).toBe(true);
    expect(hasMore).toHaveBeenCalledOnce();
    const reconcile = vi
      .spyOn(f.services.operations, "reconcileResources")
      .mockReturnValue({ released: ["model-ref"], errors: ["cleanup pending"] });
    for (const dry_run of [true, false]) {
      const legacy = await gc({ dry_run });
      expect(legacy).not.toHaveProperty("model_payloads");
      expect(legacy.errors).toEqual(["cleanup pending"]);
      const detailed = await gc({ dry_run, model_payload_report: true });
      expect(detailed.model_payloads).toEqual({
        released: ["model-ref"],
        errors: ["cleanup pending"],
      });
    }
    expect(reconcile.mock.calls).toEqual([[true], [true], [false], [false]]);
  });

  it("aborts in-flight catalog work when the daemon starts its graceful close", async () => {
    const f = await fixture();
    f.catalog.mockImplementationOnce(
      async ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("catalog cancelled")), {
            once: true,
          });
        }),
    );
    const catalog = f.services.routes.modelCatalog("codex").catch((error: unknown) => error);
    await vi.waitFor(() => expect(f.catalog).toHaveBeenCalled());
    f.services.close();
    expect(await catalog).toMatchObject({ message: "catalog cancelled" });
    expect(f.invoke).not.toHaveBeenCalled();
  });
});

describe("account/model capability routing", () => {
  const refusal = {
    generationStarted: false,
    capabilityKind: "model_not_supported",
    capabilityEvidence: "provider_text",
    providerReason:
      "The 'test-model' model is not supported when using Codex with a ChatGPT account.",
  };
  async function refusing() {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.failures.a = "model_capability_refused";
    f.failureContext.a = refusal;
    return f;
  }

  async function codexFixture(reply: (account: string) => Response) {
    const posts = vi.fn(reply);
    const catalogs = vi.fn((_account: string) =>
      Response.json({ models: [{ slug: "test-model" }] }),
    );
    const adapter = createCodexModelAdapter({
      now: () => 1900000000000,
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      readAuthFile: async (path) => {
        const id = basename(dirname(path));
        const token = (claims: object) =>
          `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
        return JSON.stringify({
          tokens: {
            account_id: id,
            access_token: token({ exp: 2100000000 }),
            id_token: token({ sub: id }),
          },
        });
      },
      fetch: async (_url, init) => {
        const id = new Headers(init?.headers).get("chatgpt-account-id")!;
        return init?.method === "POST" ? posts(id) : catalogs(id);
      },
      refresh: async () => {
        throw new Error("No refresh in the synthetic response fixture.");
      },
    });
    const f = await fixture({ adapter });
    process.env.CLAUDEXOR_CONFIG_DIR = f.root;
    updateGlobalConfig(() => f.cfg);
    return { ...f, posts, catalogs };
  }

  it.each([false, true])(
    "a content refusal authorizes no retry and creates no account evidence (typedRefusals=%s)",
    async (typedRefusals) => {
      const privateWords = "The picnic fixture has a lavender napkin.";
      const f = await codexFixture(() =>
        Response.json(
          { error: { code: "cyber_policy", message: privateWords } },
          { status: 400, headers: { "retry-after": "17", "x-request-id": privateWords } },
        ),
      );
      const account = { mode: "auto", preferredProfileId: "a" } as const;
      const first = await f.run(account, {}, true, typedRefusals);
      expect(first).toMatchObject({
        state: "failed",
        dispatch: { state: "response_received", route: { credentialProfileId: "a", model: null } },
        problem: {
          code: typedRefusals ? "provider_content_refused" : "invalid_request",
          retryable: false,
          context: { vendorCode: "cyber_policy", httpStatus: 400 },
        },
      });
      expect(first.problem!.context).not.toHaveProperty("retryOnOtherAccount");
      expect(first.problem!.context).not.toHaveProperty("generationStarted");
      const next = await f.run(account, { retryOfOperationId: first.id }, true, typedRefusals);
      expect(next).toMatchObject({
        dispatch: { state: "not_started" },
        problem: { code: "model_retry_invalid" },
      });
      expect(f.posts.mock.calls).toEqual([["a"]]);
      expect(f.catalogs.mock.calls).toEqual([["a"]]);
      expect(f.agentRunner).not.toHaveBeenCalled();
      expect(f.refusals.live()).toEqual([]);
      expect(f.capabilities.live()).toEqual([]);
      expect(f.unusable.live()).toEqual([]);
      expect(f.substitutions.live()).toEqual([]);
      expect(f.observations.liveOverloads()).toEqual([]);
      expect(f.quota.read().snapshots).toEqual([]);
      const { bytes } = await f.services.routes.readModelResult(first.id);
      const result = ModelCallResult.parse(JSON.parse(bytes.toString()));
      expect(result).not.toHaveProperty("failureEvidence");
      const accounts = await f.routingStatus({
        capabilities: true,
        credentialUnusable: true,
        observations: true,
      });
      expect(accounts.overloads).toEqual([]);
      const lines = routingEvidenceLines({ routingEvidence: accounts }, "codex", "a");
      expect(lines).toEqual([]);
      const visible = JSON.stringify([first, result, accounts, f.warn.mock.calls]);
      expect(visible).not.toContain(privateWords);
    },
  );

  it.each([false, true])(
    "a completed refusal cannot confirm the first account (typedRefusals=%s)",
    async (typedRefusals) => {
      const privateWords = "Only the fixture knows the napkin colour.";
      const refused = { type: "refusal", refusal: "" };
      const event = {
        type: "response.completed",
        response: {
          model: "test-model",
          usage: { input_tokens: 9, output_tokens: 2 },
          output: [{ type: "message", role: "assistant", content: [refused] }],
        },
      };
      const f = await codexFixture((id) =>
        id === "a"
          ? Response.json(
              { error: { code: "model_not_supported", message: privateWords } },
              { status: 400 },
            )
          : new Response(`data: ${JSON.stringify(event)}\n\n`),
      );
      const account = { mode: "auto", preferredProfileId: "a" } as const;
      const first = await f.run(account, {}, true, typedRefusals);
      expect(first.problem?.context.retryOnOtherAccount).toBe(true);
      const before = f.capabilities.live();
      expect(before).toMatchObject([{ profile_id: "a", state: "provisional" }]);
      const second = await f.run(account, { retryOfOperationId: first.id }, true, typedRefusals);
      expect(second).toMatchObject({
        state: "succeeded",
        dispatch: { state: "response_received", route: { credentialProfileId: "b" } },
        routing: { differentialOutcome: "inconclusive" },
        usage: { input_tokens: 9, output_tokens: 2 },
        problem: null,
      });
      const { bytes } = await f.services.routes.readModelResult(second.id);
      expect(ModelCallResult.parse(JSON.parse(bytes.toString()))).toMatchObject({
        outcome: "completed",
        message: { role: "assistant", content: typedRefusals ? [refused] : "" },
      });
      expect(f.capabilities.live()).toEqual(before);
      expect(f.posts.mock.calls).toEqual([["a"], ["b"]]);
      const accounts = await f.routingStatus({ capabilities: true });
      const lines = routingEvidenceLines({ routingEvidence: accounts }, "codex", "a");
      expect(lines.join(" ")).toContain("model_not_supported");
      const visible = JSON.stringify([first, second, accounts, lines, f.warn.mock.calls]);
      expect(visible).not.toContain(privateWords);
    },
  );
  it("protects the factual code in a legacy Codex error without an adapter callback", async () => {
    const f = await fixture();
    f.failures.a = "provider_refused";
    f.failureContext.a = { httpStatus: 403, vendorCode: "cyber_policy", retryAfterMs: 1000 };
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementationOnce(async (request, context) => {
      const result = await invoke(request, context);
      return { ...result, problem: { ...result.problem!, retryable: true } };
    });
    const done = await f.run({ mode: "auto", preferredProfileId: "a" }, {}, false);
    expect(done.problem).toMatchObject({ code: "provider_refused", retryable: false });
    expect(done.problem?.context).not.toHaveProperty("retryOnOtherAccount");
    expect(f.refusals.live()).toEqual([]);
    expect(f.capabilities.live()).toEqual([]);
    expect(f.quota.read().snapshots).toEqual([]);
    expect(f.invoke).toHaveBeenCalledTimes(1);
  });

  it("a content refusal leaves a due account probe and substitution history intact", async () => {
    let probing = false;
    const f = await codexFixture(() => {
      if (!probing)
        return Response.json({ error: { code: "model_not_supported" } }, { status: 400 });
      const content = [{ type: "refusal", refusal: "" }];
      const response = {
        model: "different-model",
        output: [{ type: "message", role: "assistant", content }],
      };
      return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`);
    });
    f.cfg.credential_profiles[1]!.enabled = false;
    const first = await f.run();
    expect(first.problem?.code).toBe("model_capability_refused");
    f.clock.now += 4 * 60 * 60_000;
    const before = f.capabilities.live();
    f.substitutions.record({
      harness_id: "codex",
      profile_id: "a",
      requested_model: "older-model",
    });
    const substitutions = f.substitutions.live();
    expect(substitutions).toMatchObject([{ profile_id: "a", requested_model: "older-model" }]);
    expect(before).toMatchObject([{ profile_id: "a", state: "probe_due" }]);
    probing = true;
    const probe = await f.run(
      { mode: "auto" },
      { messages: [{ role: "user", content: "A different picnic question." }] },
    );
    expect(probe).toMatchObject({ state: "succeeded", routing: { selectionReason: "probe" } });
    const { bytes } = await f.services.routes.readModelResult(probe.id);
    expect(ModelCallResult.parse(JSON.parse(bytes.toString()))).toMatchObject({
      modelMismatch: { requested: "test-model", observed: "different-model" },
      message: { role: "assistant", content: "" },
    });
    expect(f.capabilities.live()).toEqual(before);
    expect(f.substitutions.live()).toEqual(substitutions);
    expect(f.posts.mock.calls).toEqual([["a"], ["a"]]);
  });
  it("still records a soft overload observation (never quota) when the display option is enabled", async () => {
    const f = await codexFixture(() =>
      Response.json(
        { error: { code: "server_error", message: "The fixture is busy." } },
        { status: 503, headers: { "retry-after": "60" } },
      ),
    );
    const first = await f.run({ mode: "auto", preferredProfileId: "a" }, {}, true, true);
    expect(first.problem).toMatchObject({
      code: "provider_failed",
      retryable: true,
      context: {
        httpStatus: 503,
        vendorCode: "server_error",
        retryAfterMs: 60000,
        failure: {
          cause: "overload",
          scope: "unknown",
          generation: "unknown",
          retryAfterMs: 60000,
          otherCleanAccountsAvailable: true,
        },
      },
    });
    expect(f.quota.read().snapshots).toEqual([]);
    expect(f.observations.liveOverloads()).toMatchObject([
      { profile_id: "a", requested_model: "test-model", cause: "overload" },
    ]);
    expect(f.capabilities.live()).toEqual([]);
    expect(f.refusals.live()).toEqual([]);
    expect(f.posts.mock.calls).toEqual([["a"]]);
  });
  it.each([
    ["available", "passed", true],
    ["unavailable", "not_run", false],
    ["unknown", "not_run", undefined],
  ] as const)(
    "asks a login its selection found signed out afresh after an overload: now %s/%s",
    async (availability, verification, available) => {
      let later = false;
      const probeCredentialProfile = vi.fn(
        async ({ profile_id, harness_id }: CredentialProfile) => ({
          profile_id,
          harness_id,
          ...(profile_id === "b"
            ? { availability: "available" as const, verification: "passed" as const }
            : later
              ? { availability, verification }
              : { availability: "unavailable" as const, verification: "not_run" as const }),
          verification_source: "local_store" as const,
          last_verified_at: null,
        }),
      );
      // As Claude's: no versioned login files, so its selection remembers refusals.
      const f = await fixture({
        nativeAdapter: {
          ...createCodexAdapter(),
          program: undefined,
          credentialProfileIdentity: undefined,
          probeCredentialProfile,
        },
      });
      f.failures.b = "provider_failed";
      f.failureContext.b = {
        failure: { cause: "overload", scope: "provider", generation: "not_started" },
      };
      const read = f.catalog.getMockImplementation()!;
      f.catalog.mockImplementation((context) => {
        later = true;
        return read(context);
      });
      const run = await f.run();
      expect(run.dispatch.route?.credentialProfileId).toBe("b");
      const failure = run.problem?.context.failure as Record<string, unknown>;
      expect(failure.otherCleanAccountsAvailable).toBe(available);
      expect(probeCredentialProfile.mock.calls.map(([row]) => row.profile_id)).toEqual([
        "a",
        "b",
        "a",
      ]);
    },
  );
  it.each([
    { capabilityKind: "model_not_supported", capabilityEvidence: "provider_text" },
    { capabilityKind: "model_not_found", capabilityEvidence: "provider_text" },
    {
      capabilityKind: "model_not_supported",
      capabilityEvidence: "provider_code",
      vendorCode: "model_not_supported",
    },
  ])("only demotes capability evidence without explicit model_not_found: %j", async (context) => {
    const f = await refusing();
    f.failureContext.a = { ...refusal, ...context };
    await f.run();
    expect(f.capabilities.live()).toMatchObject([{ profile_id: "a", state: "provisional" }]);
    expect(f.unusable.live()).toEqual([]);
  });
  it("prefers a listed account over a preferred advisory miss, retaining all-miss fallback", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.catalogModels.a = [];
    const first = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(first.dispatch.route?.credentialProfileId).toBe("b");
    expect(first.routing?.selectionReason).toBe("listed");
    f.catalogModels.b = [];
    const fallback = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(fallback.dispatch.route?.credentialProfileId).toBe("a");
    expect(fallback.routing?.selectionReason).toBe("unlisted_fallback");
  });
  it("refuses a retained fallback whose fingerprint-less catalog another read changed", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.catalogModels.a = f.catalogModels.b = [];
    const read = f.catalog.getMockImplementation()!;
    f.catalog.mockImplementation(async (ctx) => {
      const catalog = { ...(await read(ctx)), accountFingerprint: null };
      if (ctx.profile.profile_id === "b") {
        // While B is read, another request's GET observes A's changed catalog.
        f.catalogModels.a = [model("other-model")];
        await f.services.routes.modelCatalog("codex", "a");
      }
      return catalog;
    });
    const done = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b", "a"]);
    expect(done.problem).toMatchObject({ code: "auth_changed" });
    expect(done.dispatch.state).toBe("not_started");
    expect(f.invoke).not.toHaveBeenCalled();
  });
  it("offers no other account on a read a newer, different read of it replaced", async () => {
    const f = await refusing();
    const read = f.catalog.getMockImplementation()!;
    let raced = false;
    f.catalog.mockImplementation(async (ctx) => {
      const catalog = await read(ctx);
      if (ctx.profile.profile_id !== "b" || raced) return catalog;
      raced = true;
      // While the alternative scan reads B, another request's GET records a newer, different B.
      f.catalogModels.b = [model("other-model")];
      await f.services.routes.modelCatalog("codex", "b");
      return { ...catalog, observedAt: new Date(Date.now() - 1000).toISOString() };
    });
    const first = await f.run();
    // No other read is made for the scan.
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.profile.profile_id)).toEqual(["a", "b", "b"]);
    expect(first.problem).toMatchObject({
      code: "model_capability_refused",
      context: { retryOnOtherAccount: false, alternativeRemains: false },
    });
  });
  it("marks immediately, yields a preferred account, and confirms only a correlated successful retry", async () => {
    const f = await refusing();
    const first = await f.run();
    expect(first.problem).toMatchObject({
      code: "model_capability_refused",
      retryable: false,
      context: {
        retryOnOtherAccount: true,
        accountMode: "auto",
        credentialProfileId: "a",
        requestedModel: "test-model",
        operationId: first.id,
      },
    });
    expect(f.capabilities.live()[0]?.state).toBe("provisional");
    expect(f.unusable.live()).toEqual([]);
    const second = await f.run(
      { mode: "auto", preferredProfileId: "a" },
      { retryOfOperationId: first.id },
    );
    expect(second.state).toBe("succeeded");
    expect(second.dispatch.route?.credentialProfileId).toBe("b");
    expect(second.routing?.differentialOutcome).toBe("confirmed");
    expect(f.capabilities.live()[0]?.state).toBe("confirmed");
    expect(
      (await f.run({ mode: "auto", preferredProfileId: "a" })).dispatch.route?.credentialProfileId,
    ).toBe("b");
    delete f.failures.a;
    expect(
      (await f.run({ mode: "auto" }, { model: "different-model" })).dispatch.route
        ?.credentialProfileId,
    ).toBe("a");
    expect(f.capabilities.live()).toHaveLength(1);
  });
  it("an equivalent refusal returns the original problem and retains both provisional marks", async () => {
    const f = await refusing();
    f.failures.b = "model_capability_refused";
    f.failureContext.b = { ...refusal, providerReason: "B cannot serve this model either" };
    const first = await f.run();
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementationOnce(async (request, context) => {
      const result = await invoke(request, context);
      return { ...result, problem: { ...result.problem!, message: "separate second refusal" } };
    });
    const second = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
    expect(second.problem).toMatchObject({
      code: first.problem!.code,
      message: first.problem!.message,
      context: {
        credentialProfileId: "a",
        retryOnOtherAccount: false,
        differentialOutcome: "equivalent_refusal",
        providerReason: refusal.providerReason,
        accountsTried: [
          { credentialProfileId: "a", providerReason: refusal.providerReason },
          { credentialProfileId: "b", providerReason: "B cannot serve this model either" },
        ],
      },
    });
    expect(f.capabilities.live()).toMatchObject([
      { profile_id: "a", state: "provisional", provider_reason: refusal.providerReason },
      {
        profile_id: "b",
        state: "provisional",
        provider_reason: "B cannot serve this model either",
      },
    ]);
    // Both also order last for Agent runs of this model, through the shared observation.
    expect(
      f.refusals
        .live()
        .map((row) => row.profile_id)
        .sort(),
    ).toEqual(["a", "b"]);
    const third = await f.run({ mode: "auto" }, { retryOfOperationId: second.id });
    expect(third.problem?.code).toBe("model_retry_invalid");
    expect(f.invoke).toHaveBeenCalledTimes(2);
  });
  it("a pin never rotates or creates a mark, and no alternative means retryOnOtherAccount=false", async () => {
    const f = await refusing();
    const pin = await f.run({ mode: "pin", profileId: "a" });
    expect(pin.problem?.context).toMatchObject({
      retryOnOtherAccount: false,
      accountMode: "pin",
      accountsTried: [{ credentialProfileId: "a" }],
    });
    expect(pin.routing?.selectionReason).toBe("pinned");
    expect(f.capabilities.live()).toEqual([]);
    f.cfg.credential_profiles[1]!.enabled = false;
    expect((await f.run()).problem?.context.retryOnOtherAccount).toBe(false);
    expect(f.invoke.mock.calls.map(([, ctx]) => ctx.profile.profile_id)).toEqual(["a", "a"]);
  });
  it("withholds the retry signal when history continuation is bound to the refusing account", async () => {
    const withHistory = (credentialProfileId: string): Partial<ModelCallRequest> => ({
      messages: [
        { role: "user", content: "earlier question" },
        {
          role: "assistant",
          content: "earlier answer",
          nativeContinuation: {
            route: {
              source: "codex",
              credentialProfileId,
              accountFingerprint: null,
              model: "earlier-model",
            },
            format: "codex.responses.v1",
            payload: [],
          },
        },
        { role: "user", content: "next question" },
      ],
    });
    const f = await refusing();
    const blocked = await f.run({ mode: "auto" }, withHistory("a"));
    expect(blocked.problem?.context).toMatchObject({
      credentialProfileId: "a",
      retryOnOtherAccount: false,
      retryBlockedBy: "native_continuation",
    });
    expect(blocked.routing?.differentialOutcome).toBe("provisional");
    expect(f.capabilities.live()).toMatchObject([{ profile_id: "a", state: "provisional" }]);
    const retry = await f.run(
      { mode: "auto" },
      { ...withHistory("a"), retryOfOperationId: blocked.id },
    );
    expect(retry.problem?.code).toBe("model_retry_invalid");
    expect(f.invoke).toHaveBeenCalledTimes(1);

    // Predicate-only: this mocked adapter accepts history bound to b on account a.
    // The real Codex transport rejects such history locally with
    // invalid_continuation, so only the blocking predicate is checked here; a
    // top-level turn continuation resets on a new route and never blocks.
    const open = await refusing();
    const elsewhere = await open.run(
      { mode: "auto" },
      {
        ...withHistory("b"),
        nativeContinuation: {
          route: {
            source: "codex",
            credentialProfileId: "a",
            accountFingerprint: null,
            model: "test-model",
          },
          format: "codex.turn.v1",
          payload: { turnState: "turn-state" },
        },
      },
    );
    expect(elsewhere.problem?.context.retryOnOtherAccount).toBe(true);
    expect(elsewhere.problem?.context).not.toHaveProperty("retryBlockedBy");
  });
  it("keeps a history-bound preferred account first while it is unmarked, even when unlisted", async () => {
    const bound = (credentialProfileId: string): Partial<ModelCallRequest> => ({
      messages: [
        { role: "user", content: "earlier question" },
        {
          role: "assistant",
          content: "earlier answer",
          nativeContinuation: {
            route: {
              source: "codex",
              credentialProfileId,
              accountFingerprint: null,
              model: "test-model",
            },
            format: "codex.responses.v1",
            payload: [],
          },
        },
        { role: "user", content: "next question" },
      ],
    });
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.catalogModels.a = [];
    const kept = await f.run({ mode: "auto", preferredProfileId: "a" }, bound("a"));
    expect(kept.dispatch.route?.credentialProfileId).toBe("a");
    expect(kept.routing?.selectionReason).toBe("preferred");
    // Without bound history, or bound to another account, listed-first still applies.
    const unbound = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(unbound.dispatch.route?.credentialProfileId).toBe("b");
    expect(unbound.routing?.selectionReason).toBe("listed");
    const elsewhere = await f.run({ mode: "auto", preferredProfileId: "a" }, bound("b"));
    expect(elsewhere.dispatch.route?.credentialProfileId).toBe("b");
    // A marked preferred account yields even when the history is bound to it.
    f.failures.a = "model_capability_refused";
    f.failureContext.a = refusal;
    const refused = await f.run({ mode: "auto", preferredProfileId: "a" }, bound("a"));
    expect(refused.problem?.context).toMatchObject({
      retryOnOtherAccount: false,
      retryBlockedBy: "native_continuation",
    });
    const moved = await f.run({ mode: "auto", preferredProfileId: "a" }, bound("a"));
    expect(moved.dispatch.route?.credentialProfileId).toBe("b");
    expect(moved.routing?.selectionReason).toBe("listed");
  });
  it("names one stable mark episode until success clears it", async () => {
    const f = await refusing();
    const first = await f.run();
    const started = f.capabilities.live()[0]!.observed_at;
    expect(first.problem?.context).toMatchObject({
      alternativeRemains: true,
      modelMarks: [{ credentialProfileId: "a", since: started, state: "provisional" }],
    });
    // A later refusal of the same mark (only "a" is left) renews it, not the episode.
    f.cfg.credential_profiles[1]!.enabled = false;
    f.clock.now += 60_000;
    const renewed = await f.run();
    expect(renewed.dispatch.route?.credentialProfileId).toBe("a");
    expect(renewed.problem?.context).toMatchObject({
      alternativeRemains: false,
      modelMarks: [{ credentialProfileId: "a", since: started }],
    });
    // Success ends the episode; the next refusal starts a new one.
    delete f.failures.a;
    expect((await f.run()).state).toBe("succeeded");
    expect(f.capabilities.live()).toEqual([]);
    f.failures.a = "model_capability_refused";
    f.clock.now += 60_000;
    const again = await f.run();
    const restarted = (again.problem?.context.modelMarks as Array<{ since: string }>)[0]!.since;
    expect(restarted).not.toBe(started);
    expect(restarted).toBe(f.capabilities.live()[0]!.observed_at);
  });
  it("lists every live mark of the model and says when no unmarked account is left", async () => {
    const f = await refusing();
    f.failures.b = "model_capability_refused";
    f.failureContext.b = { ...refusal, providerReason: "B cannot serve this model either" };
    const first = await f.run();
    f.clock.now += 1_000;
    const second = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
    const marks = Object.fromEntries(
      f.capabilities.live().map((m) => [m.profile_id, m.observed_at]),
    );
    expect(marks.a).not.toBe(marks.b);
    expect(second.problem?.context).toMatchObject({ alternativeRemains: false });
    expect(
      [...(second.problem?.context.modelMarks as Array<Record<string, unknown>>)].sort((x, y) =>
        String(x.credentialProfileId).localeCompare(String(y.credentialProfileId)),
      ),
    ).toMatchObject([
      { credentialProfileId: "a", since: marks.a, providerReason: refusal.providerReason },
      {
        credentialProfileId: "b",
        since: marks.b,
        providerReason: "B cannot serve this model either",
      },
    ]);
    // Later helpers that land on a marked fallback report the same set.
    const later = await f.run();
    expect(
      (later.problem?.context.modelMarks as Array<{ since: string }>).map((m) => m.since).sort(),
    ).toEqual([marks.a, marks.b].sort());
  });
  const unrecognized = { httpStatus: 400, vendorCode: "invalid_request_error" };
  it("demotes any refusing account at once, offers one retry, and confirms a mark only when another account serves", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.failures.a = "invalid_request";
    f.failureContext.a = unrecognized;
    const first = await f.run();
    expect(first.problem).toMatchObject({
      code: "invalid_request",
      context: {
        capabilityKind: "unclassified",
        generationStarted: false,
        retryOnOtherAccount: true,
        accountMode: "auto",
        credentialProfileId: "a",
        operationId: first.id,
        accountsTried: [
          {
            credentialProfileId: "a",
            capabilityKind: "unclassified",
            providerReason: "fixture refusal (invalid_request_error)",
          },
        ],
      },
    });
    // Structural diagnostics only, and the context never repeats the message.
    expect(first.problem?.context).not.toHaveProperty("markObservedAt");
    expect(first.problem?.context).not.toHaveProperty("providerReason");
    expect(f.capabilities.live()).toEqual([]);
    expect(f.refusals.live()).toMatchObject([{ profile_id: "a", requested_model: "test-model" }]);
    const second = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
    expect(second.state).toBe("succeeded");
    expect(second.dispatch.route?.credentialProfileId).toBe("b");
    expect(second.routing?.differentialOutcome).toBe("confirmed");
    expect(f.capabilities.live()).toMatchObject([
      {
        profile_id: "a",
        state: "confirmed",
        provider_reason: "fixture refusal (invalid_request_error)",
      },
    ]);
    expect((await f.run()).dispatch.route?.credentialProfileId).toBe("b");
    expect(f.unusable.live()).toEqual([]);
  });
  it("marks nothing when the other account refuses too, yet both accounts order last for the model", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.failures.a = "invalid_request";
    f.failureContext.a = unrecognized;
    f.failures.b = "invalid_request";
    f.failureContext.b = { ...unrecognized };
    const first = await f.run();
    const second = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
    expect(second.problem).toMatchObject({
      code: "invalid_request",
      context: {
        credentialProfileId: "b",
        retryOnOtherAccount: false,
        differentialOutcome: "inconclusive",
        retryOfOperationId: first.id,
        accountsTried: [{ credentialProfileId: "a" }, { credentialProfileId: "b" }],
      },
    });
    expect(second.routing?.differentialOutcome).toBe("inconclusive");
    expect(f.capabilities.live()).toEqual([]);
    expect(
      f.refusals
        .live()
        .map((row) => row.profile_id)
        .sort(),
    ).toEqual(["a", "b"]);
    const third = await f.run({ mode: "auto" }, { retryOfOperationId: second.id });
    expect(third.problem?.code).toBe("model_retry_invalid");
    // A normal new operation may use an unmarked third account.
    f.cfg.credential_profiles.push({
      ...f.profiles[1]!,
      profile_id: "c",
      isolation_locator: join(f.root, "c"),
    });
    f.catalogModels.c = [model()];
    const fresh = await f.run();
    expect(fresh.state).toBe("succeeded");
    expect(fresh.dispatch.route?.credentialProfileId).toBe("c");
  });
  it("orders a recently refusing listed account after an unlisted one, and success clears it", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.catalogModels.b = [];
    f.failures.a = "invalid_request";
    f.failureContext.a = unrecognized;
    const first = await f.run();
    expect(first.dispatch.route?.credentialProfileId).toBe("a");
    const next = await f.run();
    expect(next.dispatch.route?.credentialProfileId).toBe("b");
    expect(next.routing?.selectionReason).toBe("unlisted_fallback");
    delete f.failures.a;
    f.cfg.credential_profiles[1]!.enabled = false;
    expect((await f.run()).state).toBe("succeeded");
    expect(f.refusals.live()).toEqual([]);
  });
  it("tries a recently refusing account before one that cannot serve the model", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.failures.a = "model_capability_refused";
    f.failureContext.a = refusal;
    f.cfg.credential_profiles[1]!.enabled = false;
    await f.run();
    expect(f.capabilities.live()).toMatchObject([{ profile_id: "a" }]);
    f.cfg.credential_profiles[1]!.enabled = true;
    // B lists the model and serves it, but one request of its was refused.
    f.failures.b = "invalid_request";
    f.failureContext.b = unrecognized;
    const refused = await f.run();
    expect(refused.dispatch.route?.credentialProfileId).toBe("b");
    // A refusal-only alternative grants no retry; B itself has no mark, so this is
    // not "every account is marked" for a host.
    expect(refused.problem?.context).toMatchObject({
      retryOnOtherAccount: false,
      alternativeRemains: false,
      modelMarks: [{ credentialProfileId: "a" }],
    });
    delete f.failures.b;
    const next = await f.run();
    expect(next.state).toBe("succeeded");
    expect(next.dispatch.route?.credentialProfileId).toBe("b");
    expect(f.refusals.live().map((row) => row.profile_id)).toEqual(["a"]);
  });
  it("keeps a refusal-only account as an alternative for alternativeRemains", async () => {
    const f = await refusing();
    f.refusals.record({ harness_id: "codex", profile_id: "b", requested_model: "test-model" });
    const refused = await f.run();
    expect(refused.dispatch.route?.credentialProfileId).toBe("a");
    expect(refused.problem?.context).toMatchObject({
      retryOnOtherAccount: false,
      alternativeRemains: true,
    });
  });
  it("does not let an older in-flight refusal undo a newer request's service", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.cfg.credential_profiles[1]!.enabled = false;
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const active = new Promise<void>((resolve) => {
      started = resolve;
    });
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementationOnce(async (request, context) => {
      started();
      await gate;
      f.failures.a = "invalid_request";
      f.failureContext.a = unrecognized;
      const result = await invoke(request, context);
      delete f.failures.a;
      return result;
    });
    const older = f.run();
    await active;
    expect((await f.run()).state).toBe("succeeded");
    release();
    expect((await older).problem?.code).toBe("invalid_request");
    expect(f.refusals.live()).toEqual([]);
  });
  it.each([
    ["HTTP 403", "provider_refused", { httpStatus: 403 }],
    ["an unrecognized HTTP 404", "invalid_request", { httpStatus: 404 }],
    ["HTTP 413", "invalid_request", { httpStatus: 413 }],
    ["HTTP 422 naming no parameter", "invalid_request", { httpStatus: 422 }],
  ] as const)(
    "treats %s before generation as a refusal that may be the account's",
    async (_n, code, context) => {
      const f = await fixture({ inventoryAbsence: "advisory" });
      f.failures.a = code;
      f.failureContext.a = { ...context };
      const done = await f.run();
      expect(done.problem?.context).toMatchObject({
        capabilityKind: "unclassified",
        retryOnOtherAccount: true,
      });
      expect(f.refusals.live()).toMatchObject([{ profile_id: "a" }]);
    },
  );
  it("grants no retry onto an account that answered with another model, yet counts it as left", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.served.b = "other-model";
    const substituted = await f.run({ mode: "auto", preferredProfileId: "b" });
    expect(substituted.dispatch.route).toMatchObject({
      credentialProfileId: "b",
      model: "other-model",
    });
    delete f.served.b;
    f.failures.a = "model_capability_refused";
    f.failureContext.a = refusal;
    const refused = await f.run();
    expect(refused.dispatch.route?.credentialProfileId).toBe("a");
    expect(refused.problem?.context).toMatchObject({
      retryOnOtherAccount: false,
      alternativeRemains: true,
    });
  });
  it("orders a listed account that answered with another model after an unlisted one", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.catalogModels.b = [];
    f.served.a = "other-model";
    const first = await f.run();
    expect(first.dispatch.route).toMatchObject({ credentialProfileId: "a", model: "other-model" });
    const next = await f.run();
    expect(next.dispatch.route?.credentialProfileId).toBe("b");
    expect(next.routing?.selectionReason).toBe("unlisted_fallback");
  });
  it.each([
    ["a pinned account", "invalid_request", { httpStatus: 400 }, { mode: "pin", profileId: "a" }],
    ["sign-in", "auth_required", { httpStatus: 401 }, { mode: "auto" }],
    ["a rate limit", "rate_limited", { httpStatus: 429 }, { mode: "auto" }],
    ["quota", "subscription_window_exhausted", { httpStatus: 400 }, { mode: "auto" }],
    ["a server failure", "provider_failed", { httpStatus: 503 }, { mode: "auto" }],
    ["a stream error", "invalid_request", {}, { mode: "auto" }],
    [
      "an exceeded context",
      "invalid_request",
      { httpStatus: 400, vendorCode: "context_length_exceeded" },
      { mode: "auto" },
    ],
    [
      "a named request parameter",
      "invalid_request",
      { httpStatus: 400, parameter: "temperature" },
      { mode: "auto" },
    ],
    ["an unsupported parameter", "unsupported_parameter", { httpStatus: 400 }, { mode: "auto" }],
    ["the processing fallback", "processing_unavailable", { httpStatus: 400 }, { mode: "auto" }],
    ["sign-in by its code alone", "auth_required", { httpStatus: 400 }, { mode: "auto" }],
    ["sign-in by its status alone", "invalid_request", { httpStatus: 401 }, { mode: "auto" }],
    ["a rate limit by its code alone", "rate_limited", { httpStatus: 400 }, { mode: "auto" }],
    ["a rate limit by its status alone", "invalid_request", { httpStatus: 429 }, { mode: "auto" }],
    ["a timeout", "invalid_request", { httpStatus: 408 }, { mode: "auto" }],
    ["a conflict", "invalid_request", { httpStatus: 409 }, { mode: "auto" }],
    ["a revoked sign-in by its code alone", "auth_revoked", { httpStatus: 400 }, { mode: "auto" }],
    [
      "an invalid continuation by its code alone",
      "invalid_continuation",
      { httpStatus: 400 },
      { mode: "auto" },
    ],
  ] as const)(
    "keeps %s out of the unrecognized-refusal path",
    async (_name, code, context, account) => {
      const f = await fixture({ inventoryAbsence: "advisory" });
      f.failures.a = code;
      f.failureContext.a = { ...context };
      f.cfg.credential_profiles[1]!.enabled = false;
      const done = await f.run(account as ModelCallRequest["account"]);
      expect(done.problem?.code).toBe(code);
      expect(done.problem?.context).not.toHaveProperty("retryOnOtherAccount");
      expect(f.refusals.live()).toEqual([]);
      expect(f.capabilities.live()).toEqual([]);
    },
  );
  it.each([
    ["incomplete", "started", "response_received"],
    ["unknown", "unknown", "unknown"],
  ] as const)(
    "offers no retry for a refusal on an %s outcome, where generation may have begun",
    async (outcome, generation, dispatch) => {
      // The same 400 that a failed outcome turns into a retry on account B.
      const f = await fixture({ inventoryAbsence: "advisory" });
      f.failures.a = "invalid_request";
      f.failureContext.a = {
        ...unrecognized,
        failure: { cause: "bad_request", scope: "request", generation },
      };
      const invoke = f.invoke.getMockImplementation()!;
      f.invoke.mockImplementationOnce(async (request, context) => ({
        ...(await invoke(request, context)),
        outcome,
      }));
      const done = await f.run();
      expect(done).toMatchObject({ state: "interrupted", dispatch: { state: dispatch } });
      expect(done.problem?.code).toBe("invalid_request");
      expect(done.problem?.context).not.toHaveProperty("retryOnOtherAccount");
      expect(done.problem?.context).not.toHaveProperty("generationStarted");
      expect(f.refusals.live()).toEqual([]);
      expect(f.capabilities.live()).toEqual([]);
      expect(f.invoke).toHaveBeenCalledTimes(1);
    },
  );
  it("keeps the 4.4.0 strict shapes for clients that ask for no routing evidence", async () => {
    const f = await refusing();
    const legacy = await f.run({ mode: "auto" }, {}, false);
    // Capability facts in problem.context stay ungated: the retry grant needs no flag.
    expect(legacy.problem?.context.retryOnOtherAccount).toBe(true);
    expect(legacy).not.toHaveProperty("routing");
    expect(() =>
      ControlModelOperationDetail.omit({ routing: true, preparation: true }).strict().parse(legacy),
    ).not.toThrow();
    const { bytes } = await f.services.routes.readModelResult(legacy.id);
    const result = JSON.parse(bytes.toString("utf8"));
    expect(result).not.toHaveProperty("routing");
    expect(() => ModelCallResult.omit({ routing: true }).strict().parse(result)).not.toThrow();
    const evidence = await f.routingStatus();
    expect(evidence).not.toHaveProperty("capabilities");
    expect(() =>
      ControlAccountRoutingEvidenceResponse.pick({ refusals: true, lastService: true })
        .strict()
        .parse(evidence),
    ).not.toThrow();
    // Only a client that asks receives the field (its rows are covered by the HTTP consumer test).
    expect(await f.routingStatus({ capabilities: true })).toHaveProperty("capabilities");
    const routed = await f.run();
    expect(routed.routing?.selectionReason).toBeDefined();
  });
  it.each(["provisional", "confirmed", "probe_due", "probing"])(
    "does not offer a fresh retry when the only alternative is %s",
    async (state) => {
      const f = await refusing();
      f.failures.b = "model_capability_refused";
      f.failureContext.b = refusal;
      const prior = await f.run({ mode: "auto", preferredProfileId: "b" });
      if (state === "confirmed") f.capabilities.settleRetry(prior.id, "confirmed");
      if (state === "probe_due" || state === "probing") f.clock.now += 4 * 60 * 60_000;
      if (state === "probing") {
        const catalog = await f.catalog({
          profile: f.profiles[1]!,
          signal: new AbortController().signal,
        });
        expect(
          f.capabilities.reserve(
            f.capabilities.bind("codex", catalog, "test-model"),
            "other-probe",
          ),
        ).toBe(true);
      }
      expect(f.capabilities.state("codex", "b", "test-model")).toBe(state);
      const first = await f.run({ mode: "auto", preferredProfileId: "a" });
      expect(first.problem?.context.retryOnOtherAccount).toBe(false);
      expect(first.dispatch.route?.credentialProfileId).toBe("a");
      expect(f.invoke).toHaveBeenCalledTimes(2);
    },
  );
  it("allows a marked account as the last fallback instead of disabling it", async () => {
    const f = await refusing();
    await f.run();
    f.cfg.credential_profiles[1]!.enabled = false;
    const next = await f.run();
    expect(next.dispatch.route?.credentialProfileId).toBe("a");
    expect(next.routing?.selectionReason).toBe("marked_fallback");
    expect(f.cfg.credential_profiles.find((p) => p.profile_id === "a")?.enabled).toBe(true);
  });
  it.each(["invalid_request", "unsupported_parameter", "transport_unknown"])(
    "does not mark or suggest a capability retry for %s",
    async (code) => {
      const f = await fixture();
      f.failures.a = code;
      f.failureContext.a = {};
      const result = await f.run();
      expect(result.problem?.code).toBe(code);
      expect(result.problem?.context.retryOnOtherAccount).toBeUndefined();
      expect(f.capabilities.live()).toEqual([]);
    },
  );
  it("does not mark a refusal after output or on an unknown outcome", async () => {
    const f = await refusing();
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (req, ctx) => ({
      ...(await invoke(req, ctx)),
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cached_input_tokens: null,
        cache_write_tokens: null,
        reasoning_tokens: null,
      },
    }));
    const partial = await f.run();
    expect(partial).toMatchObject({
      state: "failed",
      dispatch: { state: "response_received" },
      problem: { code: "model_capability_refused" },
      usage: { output_tokens: 1 },
    });
    expect(f.capabilities.live()).toEqual([]);
    f.invoke.mockImplementation(async (req, ctx) => ({
      ...(await invoke(req, ctx)),
      outcome: "unknown",
    }));
    const unknown = await f.run();
    expect(unknown).toMatchObject({
      state: "interrupted",
      dispatch: { state: "unknown" },
      problem: { code: "model_capability_refused" },
    });
    expect(f.invoke).toHaveBeenCalledTimes(2);
    expect(f.capabilities.live()).toEqual([]);
  });
  it("reads existing pre-progress refusal memory and clears it on service", async () => {
    const f = await fixture();
    f.refusals.record({ harness_id: "codex", profile_id: "a", requested_model: "test-model" });
    const first = await f.run();
    expect(first.dispatch.route?.credentialProfileId).toBe("b");
    expect(first.routing?.poolEvents.length).toBeGreaterThan(0);
    await f.run({ mode: "pin", profileId: "a" });
    expect(f.refusals.live()).toEqual([]);
  });
  it("probes after four hours and clears on observed catalog change before expiry", async () => {
    const f = await refusing();
    await f.run();
    f.clock.now += 4 * 60 * 60_000;
    delete f.failures.a;
    const probe = await f.run();
    expect(probe.dispatch.route?.credentialProfileId).toBe("a");
    expect(probe.routing?.selectionReason).toBe("probe");
    expect(f.capabilities.live()).toEqual([]);
    f.failures.a = "model_capability_refused";
    await f.run();
    delete f.failures.a;
    expect(f.capabilities.live()).toMatchObject([{ profile_id: "a", state: "provisional" }]);
    f.catalogModels.a = [model(), model("new-model")];
    // The soft refusal ranks a behind b. A fresh catalog read must retire
    // the old capability mark before any successful generation can clear it.
    expect((await f.run()).dispatch.route?.credentialProfileId).toBe("b");
    const calls = f.invoke.mock.calls.length;
    expect((await f.services.routes.modelCatalog("codex", "a")).models.map((m) => m.id)).toContain(
      "new-model",
    );
    expect(f.invoke).toHaveBeenCalledTimes(calls);
    expect(f.capabilities.live()).toEqual([]);
    f.cfg.credential_profiles[1]!.enabled = false;
    expect((await f.run()).dispatch.route?.credentialProfileId).toBe("a");
    expect(f.capabilities.live()).toEqual([]);
    expect(f.refusals.live()).toEqual([]);
  });
  it.each(["disabled", "unmarked", "marked"])(
    "a concurrent call still dispatches while a probes and b is %s",
    async (other) => {
      const f = await refusing();
      await f.run();
      f.clock.now += 4 * 60 * 60_000;
      if (other === "disabled") f.cfg.credential_profiles[1]!.enabled = false;
      if (other === "marked") {
        f.failures.b = "model_capability_refused";
        f.failureContext.b = refusal;
        await f.run({ mode: "auto", preferredProfileId: "b" });
        delete f.failures.b;
      }
      const invoke = f.invoke.getMockImplementation()!;
      let signalStarted!: () => void;
      let finishProbe!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const finish = new Promise<void>((resolve) => {
        finishProbe = resolve;
      });
      f.invoke.mockImplementationOnce(async (req, ctx) => {
        const result = await invoke(req, ctx);
        signalStarted();
        await finish;
        return result;
      });
      const probe = f.run();
      await started;
      try {
        expect(f.capabilities.state("codex", "a", "test-model")).toBe("probing");
        delete f.failures.a;
        const concurrent = await f.run();
        expect(concurrent.state).toBe("succeeded");
        expect(concurrent.dispatch.route?.credentialProfileId).toBe(
          other === "disabled" ? "a" : "b",
        );
        expect(concurrent.routing?.selectionReason).toBe(
          other === "unmarked" ? "listed" : "marked_fallback",
        );
      } finally {
        finishProbe();
        await probe;
      }
      // The older probe's refusal cannot resurrect evidence cleared by newer service.
      if (other === "disabled") expect(f.capabilities.live()).toEqual([]);
    },
  );
  it("uses an unmarked advisory miss before a listed expired mark on a correlated retry", async () => {
    const f = await refusing();
    f.cfg.credential_profiles.push({
      ...f.profiles[1]!,
      profile_id: "c",
      isolation_locator: join(f.root, "c"),
    });
    f.catalogModels.c = [];
    f.failures.b = "model_capability_refused";
    f.failureContext.b = refusal;
    await f.run({ mode: "auto", preferredProfileId: "b" });
    f.clock.now += 4 * 60 * 60_000;
    const first = await f.run({ mode: "auto", preferredProfileId: "a" });
    expect(first.dispatch.route?.credentialProfileId).toBe("a");
    expect(f.capabilities.state("codex", "b", "test-model")).toBe("probe_due");
    // The retry signal must scan past B's expired row to find clean C.
    expect(first.problem?.context.retryOnOtherAccount).toBe(true);
    const retry = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
    expect(retry.dispatch.route?.credentialProfileId).toBe("c");
    expect(retry.routing?.selectionReason).toBe("unlisted_fallback");
    expect(f.capabilities.state("codex", "b", "test-model")).toBe("probe_due");
  });
  it("reads the marks after discovery, so a mark a sibling's catalog change clears is not reported", async () => {
    const f = await fixture({ inventoryAbsence: "advisory" });
    f.cfg.credential_profiles.push({
      ...f.profiles[1]!,
      profile_id: "c",
      isolation_locator: join(f.root, "c"),
    });
    f.catalogModels.c = [model()];
    // C is marked while it is the only account.
    f.cfg.credential_profiles[0]!.enabled = false;
    f.cfg.credential_profiles[1]!.enabled = false;
    f.failures.c = "model_capability_refused";
    f.failureContext.c = refusal;
    await f.run();
    expect(f.capabilities.live()).toMatchObject([{ profile_id: "c" }]);
    delete f.failures.c;
    f.cfg.credential_profiles[0]!.enabled = true;
    f.cfg.credential_profiles[1]!.enabled = true;
    f.failures.a = "invalid_request";
    f.failureContext.a = unrecognized;
    f.failures.b = "model_capability_refused";
    f.failureContext.b = refusal;
    const first = await f.run();
    expect(first.dispatch.route?.credentialProfileId).toBe("a");
    expect(first.problem?.context.retryOnOtherAccount).toBe(true);
    // C's catalog changes before the retry leg's discovery reads it.
    f.catalogModels.c = [model(), model("new-model")];
    const second = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
    expect(second.dispatch.route?.credentialProfileId).toBe("b");
    expect(second.problem?.context).toMatchObject({
      alternativeRemains: true,
      modelMarks: [{ credentialProfileId: "b" }],
    });
    expect(second.problem?.context.modelMarks).toHaveLength(1);
    expect(f.capabilities.live().map((mark) => mark.profile_id)).toEqual(["b"]);
  });
  it("keeps a received success when capability evidence maintenance fails", async () => {
    const f = await fixture();
    vi.spyOn(f.capabilities, "served").mockImplementation(() => {
      throw new Error("evidence failed");
    });
    const result = await f.run();
    expect(result.state).toBe("succeeded");
    expect(result.routing?.selectionReason).toBe("listed");
    expect(f.warn).toHaveBeenCalledWith(
      expect.stringContaining("capability evidence was not recorded: Error: evidence failed"),
    );
    const { bytes } = await f.services.routes.readModelResult(result.id);
    expect(ModelCallResult.parse(JSON.parse(bytes.toString())).message?.content).toBe(
      "own model reply",
    );
  });
  it("serves while a login holds the credential window and keeps earlier marks", async () => {
    const f = await refusing();
    const first = await f.run();
    expect(first.problem?.context.retryOnOtherAccount).toBe(true);
    expect(f.capabilities.live()).toMatchObject([{ profile_id: "a", state: "provisional" }]);
    delete f.failures.a;
    bindCredentialMutationWindow(() => true);
    try {
      // A retry signalled before the window stays claimable; nothing settles.
      const retry = await f.run({ mode: "auto" }, { retryOfOperationId: first.id });
      expect(retry.state).toBe("succeeded");
      expect(retry.dispatch.route?.credentialProfileId).toBe("b");
      expect(retry.routing?.differentialOutcome).toBeUndefined();
      const auto = await f.run();
      expect(auto.state).toBe("succeeded");
      expect(auto.dispatch.route?.credentialProfileId).toBe("b");
      const pinned = await f.run({ mode: "pin", profileId: "a" });
      expect(pinned.state).toBe("succeeded");
      expect(pinned.dispatch.route?.credentialProfileId).toBe("a");
      // Unknown generations record and forget nothing.
      expect(f.capabilities.live()).toMatchObject([{ profile_id: "a", state: "provisional" }]);
    } finally {
      bindCredentialMutationWindow(null);
    }
    expect(f.capabilities.state("codex", "a", "test-model")).toBe("provisional");
  });
  it("does not dispatch a catalog observed across a credential mutation", async () => {
    const f = await fixture();
    const catalog = f.catalog.getMockImplementation()!;
    f.catalog.mockImplementation(async (context) => {
      const result = await catalog(context);
      f.capabilities.credentials.clearSubject("codex", context.profile.profile_id);
      return result;
    });
    expect((await f.run()).problem?.code).toBe("auth_changed");
    expect(f.invoke).not.toHaveBeenCalled();
  });
  it("reaches serving C after A and B refuse equivalently through the real Codex adapter", async () => {
    const posts: string[] = [];
    const reason =
      "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
    const adapter = createCodexModelAdapter({
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      readAuthFile: async (path) => {
        const id = basename(dirname(path));
        const jwt = (value: unknown) =>
          `fixture.${Buffer.from(JSON.stringify(value)).toString("base64url")}.signature`;
        return JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            account_id: id,
            access_token: jwt({ exp: 2100000000 }),
            id_token: jwt({
              sub: id,
              "https://api.openai.com/auth": { chatgpt_plan_type: id === "c" ? "pro" : "free" },
            }),
          },
        });
      },
      fetch: async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ models: [{ slug: "gpt-6.1-sol" }] });
        const id = new Headers(init.headers).get("chatgpt-account-id")!;
        posts.push(id);
        if (id !== "c") return Response.json({ detail: reason }, { status: 400 });
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6.1-sol", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "served by C" }] }], usage: { input_tokens: 2, output_tokens: 3 } } })}\n\n`,
        );
      },
    });
    const f = await fixture({ adapter });
    f.cfg.credential_profiles.push({
      ...f.profiles[1]!,
      profile_id: "c",
      isolation_locator: join(f.root, "c"),
    });
    process.env.CLAUDEXOR_CONFIG_DIR = f.root;
    updateGlobalConfig(() => f.cfg);
    for (const [id, used] of [
      ["a", 0.01],
      ["b", 0.02],
      ["c", 0.4],
    ] as const)
      f.quota.upsert(
        QuotaSnapshot.parse({
          subject: {
            harness: "codex",
            subject_id: id,
            credential_route: "vendor_native",
            plan_label: null,
          },
          constraints: [
            {
              id: "five_hour",
              label: "5h",
              used_ratio: used,
              window_seconds: 18000,
              resets_at: null,
              cooldown_until: null,
            },
          ],
          source: "codex_app_server",
          observed_at: new Date().toISOString(),
          freshness: "fresh",
        }),
      );
    const first = await f.run({ mode: "auto" }, { model: "gpt-6.1-sol" });
    expect(first.problem?.context).toMatchObject({
      credentialProfileId: "a",
      retryOnOtherAccount: true,
    });
    const retry = await f.run(
      { mode: "auto" },
      { model: "gpt-6.1-sol", retryOfOperationId: first.id },
    );
    expect(retry.problem).toMatchObject({
      code: first.problem!.code,
      message: first.problem!.message,
      context: {
        credentialProfileId: "a",
        providerReason: reason,
        retryOnOtherAccount: false,
        differentialOutcome: "equivalent_refusal",
        accountsTried: [
          { credentialProfileId: "a", providerReason: reason },
          { credentialProfileId: "b", providerReason: reason },
        ],
      },
    });
    expect(retry.routing?.differentialOutcome).toBe("equivalent_refusal");
    expect(f.capabilities.live()).toMatchObject([
      { profile_id: "a", state: "provisional" },
      { profile_id: "b", state: "provisional" },
    ]);
    const third = await f.run({ mode: "auto" }, { model: "gpt-6.1-sol" });
    expect(third.state).toBe("succeeded");
    expect(third.dispatch.route?.credentialProfileId).toBe("c");
    expect(third.routing?.selectionReason).toBe("listed");
    expect(posts).toEqual(["a", "b", "c"]);
    expect(f.unusable.live()).toEqual([]);
    expect(f.cfg.credential_profiles.map((p) => [p.profile_id, p.enabled])).toEqual([
      ["a", true],
      ["b", true],
      ["c", true],
    ]);
  });
  it("serves the real Codex HTTP refusal through daemon operations, receipts and Accounts status", async () => {
    const posts: Array<{ account: string; body: unknown }> = [];
    const adapter = createCodexModelAdapter({
      clientVersion: async () => ({ version: "0.156.1", source: "verified_transport" }),
      now: () => Date.now(),
      readAuthFile: async (path) => {
        const id = basename(dirname(path));
        const jwt = (value: unknown) =>
          `fixture.${Buffer.from(JSON.stringify(value)).toString("base64url")}.signature`;
        return JSON.stringify({
          auth_mode: "chatgpt",
          tokens: {
            account_id: id,
            access_token: jwt({ exp: 2100000000 }),
            id_token: jwt({
              sub: id,
              "https://api.openai.com/auth": { chatgpt_plan_type: id === "a" ? "free" : "pro" },
            }),
          },
        });
      },
      fetch: async (_url, init) => {
        if (init?.method !== "POST") return Response.json({ models: [{ slug: "gpt-6.1-sol" }] });
        const account = new Headers(init.headers).get("chatgpt-account-id")!;
        posts.push({ account, body: JSON.parse(await requestBodyText(init)) });
        if (account === "a")
          return Response.json(
            {
              detail:
                "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
            },
            { status: 400 },
          );
        return new Response(
          `data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-6.1-sol", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "served by B" }] }], usage: { input_tokens: 2, output_tokens: 3 } } })}\n\n`,
        );
      },
    });
    const f = await fixture({ adapter });
    process.env.CLAUDEXOR_CONFIG_DIR = f.root;
    updateGlobalConfig(() => f.cfg);
    for (const [id, used] of [
      ["a", 0.01],
      ["b", 0.4],
    ] as const)
      f.quota.upsert(
        QuotaSnapshot.parse({
          subject: {
            harness: "codex",
            subject_id: id,
            credential_route: "vendor_native",
            plan_label: null,
          },
          constraints: [
            {
              id: "five_hour",
              label: "5h",
              used_ratio: used,
              window_seconds: 18000,
              resets_at: null,
              cooldown_until: null,
            },
          ],
          source: "codex_app_server",
          observed_at: new Date().toISOString(),
          freshness: "fresh",
        }),
      );
    const { DaemonControlApiServer } = await import("../../control-api/src/daemon-server.js");
    const api = new DaemonControlApiServer({
      token: "fixture-control",
      daemon: f.client,
      services: { ...f.services.routes, accountRoutingEvidence: f.routingStatus },
    });
    const address = await api.start();
    cleanups.push(() => api.stop());
    const endpoint = `http://${address.host}:${address.port}/v2`;
    const headers = {
      Authorization: "Bearer fixture-control",
      "X-Claudexor-Protocol-Major": "3",
      "Content-Type": "application/json",
    };
    const run = async (account: ModelCallRequest["account"], retryOfOperationId?: string) => {
      const input = ModelCallRequest.parse({
        source: "codex",
        model: "gpt-6.1-sol",
        account,
        messages: [{ role: "user", content: "hello" }],
        ...(retryOfOperationId ? { retryOfOperationId } : {}),
      });
      const request = await f.resources().publishModel(Buffer.from(JSON.stringify(input)));
      const response = await fetch(`${endpoint}/model-operations?captureRoutingEvidence=true`, {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ request }),
      });
      expect(response.ok).toBe(true);
      const started = (await response.json()) as { id: string };
      await vi.waitFor(
        async () =>
          expect(["queued", "running"]).not.toContain(
            (await f.services.routes.getModelOperation(started.id)).state,
          ),
        { timeout: 10000 },
      );
      const inspected = await fetch(`${endpoint}/model-operations/${started.id}`, { headers });
      return (await inspected.json()) as Awaited<ReturnType<typeof f.run>>;
    };
    const first = await run({ mode: "auto" });
    expect(first.problem).toMatchObject({
      code: "model_capability_refused",
      context: {
        httpStatus: 400,
        credentialProfileId: "a",
        requestedModel: "gpt-6.1-sol",
        generationStarted: false,
        retryOnOtherAccount: true,
        accountMode: "auto",
        accountsTried: [
          {
            credentialProfileId: "a",
            providerReason:
              "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
          },
        ],
        nextStep: expect.any(String),
      },
    });
    expect(posts.map((p) => p.account)).toEqual(["a"]);
    const second = await run({ mode: "auto" }, first.id);
    expect(second.state).toBe("succeeded");
    expect(second.dispatch.route?.credentialProfileId).toBe("b");
    expect(second.routing?.differentialOutcome).toBe("confirmed");
    expect(posts[0]!.body).toEqual(posts[1]!.body);
    const status = ControlAccountRoutingEvidenceResponse.parse(
      await (
        await fetch(`${endpoint}/accounts/routing-evidence?includeCapabilities=true`, { headers })
      ).json(),
    );
    expect(status.capabilities).toMatchObject([
      {
        profile_id: "a",
        requested_model: "gpt-6.1-sol",
        state: "confirmed",
        provider_reason: expect.any(String),
        observed_at: expect.any(String),
        expires_at: expect.any(String),
      },
    ]);
    const third = await run({ mode: "auto" });
    expect(third.dispatch.route?.credentialProfileId).toBe("b");
    expect(third.routing?.selectionReason).toBe("listed");
    const pin = await run({ mode: "pin", profileId: "a" });
    expect(pin.problem?.context.retryOnOtherAccount).toBe(false);
    expect(pin.routing?.selectionReason).toBe("pinned");
    expect(posts.map((p) => p.account)).toEqual(["a", "b", "b", "a"]);
    expect(f.unusable.live()).toEqual([]);
    expect(f.cfg.credential_profiles.map((p) => [p.profile_id, p.enabled])).toEqual([
      ["a", true],
      ["b", true],
    ]);
  });
});

async function readinessFixture() {
  const root = mkdtempSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "readiness-"));
  const home = join(root, "profile");
  mkdirSync(home);
  writeFileSync(join(home, "auth.json"), "fixture login identity");
  writeFileSync(join(home, "config.toml"), "fixture settings");
  const bin = join(root, "codex");
  writeFileSync(bin, "#!/bin/sh\necho codex 0.156.1\n", { mode: 0o755 });
  const previous = process.env.CLAUDEXOR_CODEX_BIN;
  process.env.CLAUDEXOR_CODEX_BIN = bin;
  const clock = { now: Date.now(), mutating: false };
  const profile = CredentialProfile.parse({
    profile_id: "ready",
    harness_id: "codex",
    display_name: "Ready",
    credential_kind: "config_dir_login",
    isolation_locator: home,
  });
  const probe = vi.fn(
    async (
      candidate: CredentialProfile,
      _signal?: AbortSignal,
    ): Promise<CredentialProfileStatus> => ({
      profile_id: candidate.profile_id,
      harness_id: candidate.harness_id,
      availability: "available",
      verification: "passed",
      verification_source: "local_store",
      last_verified_at: new Date(clock.now).toISOString(),
    }),
  );
  const adapter = { ...createCodexAdapter(), probeCredentialProfile: probe };
  const publishProgram = async () => {
    const observed = await observeHarnessProgram(adapter.program, undefined, undefined, {
      probe: false,
    });
    programObservationPublisher(adapter.program!)({ ...observed.selection!, version: "0.156.1" });
  };
  await publishProgram();
  const credentials = new CredentialGeneration(() => clock.mutating);
  const owner = new ModelLoginReadiness(credentials);
  const call = (signal = new AbortController().signal) => owner.probe(profile, adapter, signal);
  cleanups.push(async () => {
    owner.close();
  });
  removals.push(() => {
    if (previous === undefined) delete process.env.CLAUDEXOR_CODEX_BIN;
    else process.env.CLAUDEXOR_CODEX_BIN = previous;
    invalidateProgramObservations("codex");
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    home,
    bin,
    profile,
    probe,
    adapter,
    clock,
    credentials,
    owner,
    call,
    publishProgram,
  };
}

function holdReadinessProbe(f: Awaited<ReturnType<typeof readinessFixture>>) {
  const identity = vi.spyOn(f.adapter, "credentialProfileIdentity");
  const raw = f.probe.getMockImplementation()!;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.probe.mockImplementation(async (profile, signal) => {
    await gate;
    return raw(profile, signal);
  });
  return {
    release,
    async afterSecondIdentity() {
      // Neither reader can finish a physical probe. Let the second real
      // file read settle and its waiter join before inspecting the signals.
      await vi.waitFor(() => expect(identity).toHaveBeenCalledTimes(2));
      await identity.mock.results[1]!.value;
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

describe("explicit input requirements through model services and the real Codex adapter", () => {
  const fingerprint = (account: string) => computeCodexAccountFingerprint(account, account);
  const listing = (modalities?: string[], slug = "test-model") => ({
    models: [{ slug, ...(modalities ? { input_modalities: modalities } : {}) }],
  });
  const completed = () =>
    new Response(
      `data: ${JSON.stringify({
        type: "response.completed",
        response: { model: "test-model", output: [], usage: { input_tokens: 3, output_tokens: 1 } },
      })}\n\n`,
    );
  async function requirementFixture(catalog: Record<string, unknown>) {
    const posts = vi.fn((_account: string) => completed());
    const catalogs = vi.fn((account: string): Response | Promise<Response> =>
      Response.json(catalog[account]),
    );
    const adapter = createCodexModelAdapter({
      now: () => 1900000000000,
      clientVersion: async () => ({
        version: "0.156.1",
        source: "verified_transport",
        program: { path: "/fixture/codex", version: "0.156.1" },
        programKey: "program-1",
      }),
      // Known file versions let a successful read be remembered, as installed.
      profileIdentity: async (profile) => `files-${profile.profile_id}`,
      readAuthFile: async (path) => {
        const id = basename(dirname(path));
        const token = (claims: object) =>
          `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
        return JSON.stringify({
          tokens: {
            account_id: id,
            access_token: token({ exp: 2100000000 }),
            id_token: token({ sub: id }),
          },
        });
      },
      fetch: async (_url, init) => {
        const id = new Headers(init?.headers).get("chatgpt-account-id")!;
        return init?.method === "POST" ? posts(id) : catalogs(id);
      },
      refresh: async () => {
        throw new Error("No refresh in the synthetic response fixture.");
      },
    });
    const f = await fixture({ adapter });
    process.env.CLAUDEXOR_CONFIG_DIR = f.root;
    updateGlobalConfig(() => f.cfg);
    return { ...f, posts, catalogs };
  }
  const audio = (pinned?: string, modalities = ["audio"]) => ({
    inputRequirements: {
      modalities,
      ...(pinned ? { accountFingerprint: fingerprint(pinned) } : {}),
    },
  });

  it("Auto passes over an account whose fresh catalog does not prove the input and sends once", async () => {
    const f = await requirementFixture({
      a: listing(["text", "image"]),
      b: listing(["text", "image", "audio"]),
    });
    const result = await f.run({ mode: "auto", preferredProfileId: "a" }, audio());
    expect(result).toMatchObject({
      state: "succeeded",
      dispatch: { state: "response_received", route: { credentialProfileId: "b" } },
      problem: null,
    });
    expect(f.catalogs.mock.calls).toEqual([["a"], ["b"]]);
    expect(f.posts.mock.calls).toEqual([["b"]]);
  });

  it("Auto names each account's reason and sends nothing when no account proves the input", async () => {
    const f = await requirementFixture({ a: listing(), b: listing(["text"]) });
    const result = await f.run({ mode: "auto", preferredProfileId: "a" }, audio());
    expect(result).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started" },
      problem: { code: "input_requirements_unmet", retryable: false },
    });
    expect(result.problem!.context.unmetAccounts).toEqual([
      { credentialProfileId: "a", inputRequirement: "modalities_unknown" },
      { credentialProfileId: "b", inputRequirement: "modalities_missing" },
    ]);
    expect(f.posts).not.toHaveBeenCalled();
  });

  it("keeps both a withdrawn account and a separate modality shortfall before dispatch", async () => {
    const f = await requirementFixture({});
    f.catalogs.mockImplementation((account) => {
      if (account === "a") f.cfg.credential_profiles[0]!.enabled = false;
      return Response.json(listing(account === "a" ? ["audio"] : ["text"]));
    });
    const result = await f.run({ mode: "auto", preferredProfileId: "a" }, audio());
    expect(result).toMatchObject({
      dispatch: { state: "not_started" },
      problem: {
        code: "credential_pool_exhausted",
        context: {
          poolCause: "unavailable",
          unavailableAccounts: ["a"],
          unmetAccounts: [{ credentialProfileId: "b", inputRequirement: "modalities_missing" }],
        },
      },
    });
    expect(f.catalogs.mock.calls).toEqual([["a"], ["b"]]);
    expect(f.posts).not.toHaveBeenCalled();
  });

  it("keeps a failed catalog's reason when the other account cannot prove the input", async () => {
    const f = await requirementFixture({ a: listing(["text"]) });
    f.catalogs.mockImplementation((account) =>
      account === "b" ? new Response("{}", { status: 500 }) : Response.json(listing(["text"])),
    );
    const failed = await f.run({ mode: "auto", preferredProfileId: "a" }, audio());
    expect(failed).toMatchObject({
      dispatch: { state: "not_started" },
      problem: { code: "credential_pool_exhausted" },
    });
    expect(f.posts).not.toHaveBeenCalled();
  });

  it("keeps an unreachable provider's reason when the other account cannot prove the input", async () => {
    const f = await requirementFixture({ a: listing(["text"]) });
    f.catalogs.mockImplementation((account) => {
      if (account === "a") return Response.json(listing(["text"]));
      const cause = Object.assign(new Error("connect"), {
        code: "ECONNREFUSED",
        syscall: "connect",
      });
      throw Object.assign(new TypeError("fetch failed"), { cause });
    });
    const unreachable = await f.run({ mode: "auto", preferredProfileId: "a" }, audio());
    expect(unreachable).toMatchObject({
      dispatch: { state: "not_started" },
      problem: {
        code: "catalog_unavailable",
        retryable: true,
        context: { poolCause: "network", errorCode: "ECONNREFUSED" },
      },
    });
    expect(unreachable.problem!.message).toContain(
      "except accounts whose catalogs do not prove the requested input",
    );
    expect(f.posts).not.toHaveBeenCalled();
  });

  it("preserves a provider overload without implying a text-only sibling can serve the audio", async () => {
    const f = await requirementFixture({ a: listing(["text"]), b: listing(["audio"]) });
    f.posts.mockImplementation(() =>
      Response.json(
        { error: { code: "server_error" } },
        { status: 503, headers: { "retry-after": "60" } },
      ),
    );
    const result = await f.run({ mode: "auto", preferredProfileId: "a" }, audio(), true, true);
    expect(result.problem).toMatchObject({
      code: "provider_failed",
      retryable: true,
      context: { httpStatus: 503, failure: { cause: "overload", retryAfterMs: 60_000 } },
    });
    expect(result.problem?.context.failure).not.toHaveProperty("otherCleanAccountsAvailable");
    expect(f.observations.liveOverloads()).toMatchObject([{ profile_id: "b", cause: "overload" }]);
    expect(f.catalogs.mock.calls).toEqual([["a"], ["b"]]);
    expect(f.posts.mock.calls).toEqual([["b"]]);
  });

  it.each([
    ["audio_too_large", false],
    [undefined, true],
  ] as const)(
    "routes a parameterless HTTP 400 (%s) by the vendor code, not the message",
    async (code, retry) => {
      const f = await requirementFixture({ a: listing(["audio"]), b: listing(["audio"]) });
      f.posts.mockImplementationOnce(() =>
        Response.json(
          { error: { code, message: "The combined audio input is too large." } },
          { status: 400 },
        ),
      );
      const bytes = Buffer.from(
        "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
        "hex",
      );
      const account = { mode: "auto", preferredProfileId: "a" } as const;
      const first = await f.run(account, {
        ...audio(),
        messages: [
          {
            role: "user",
            content: [
              {
                type: "input_audio",
                input_audio: { format: "wav", data: bytes.toString("base64") },
              },
            ],
          },
        ],
      });
      expect(first.problem).toMatchObject({
        code: "invalid_request",
        context: { httpStatus: 400 },
      });
      expect(first.problem?.context.vendorCode).toBe(code);
      if (retry) expect(first.problem?.context.retryOnOtherAccount).toBe(true);
      else expect(first.problem?.context).not.toHaveProperty("retryOnOtherAccount");
      expect(f.refusals.live().map((row) => row.profile_id)).toEqual(retry ? ["a"] : []);
      expect(f.posts.mock.calls).toEqual([["a"]]);
      const next = await f.run(account);
      expect(next.dispatch.route?.credentialProfileId).toBe(retry ? "b" : "a");
    },
  );

  it("a pin proves its own account: met sends once, a missing input or another account sends nothing", async () => {
    const f = await requirementFixture({
      a: listing(["text", "audio"]),
      b: listing(["text", "image"]),
    });
    const served = await f.run({ mode: "pin", profileId: "a" }, audio("a"));
    expect(served).toMatchObject({
      state: "succeeded",
      dispatch: { route: { credentialProfileId: "a" } },
    });
    const missing = await f.run({ mode: "pin", profileId: "b" }, audio("b"));
    expect(missing).toMatchObject({
      state: "failed",
      dispatch: { state: "not_started" },
      problem: {
        code: "input_requirements_unmet",
        context: {
          credentialProfileId: "b",
          requestedModel: "test-model",
          inputRequirement: "modalities_missing",
          missingModalities: ["audio"],
          declaredModalities: ["text", "image"],
        },
      },
    });
    const foreign = await f.run({ mode: "pin", profileId: "a" }, audio("b"));
    expect(foreign).toMatchObject({
      dispatch: { state: "not_started" },
      problem: { code: "auth_changed", context: { inputRequirement: "account_changed" } },
    });
    expect(f.posts.mock.calls).toEqual([["a"]]);
  });

  it("only the explicit requirement makes an unlisted model a refusal (INV-104 stays advisory)", async () => {
    const f = await requirementFixture({ a: listing(["text", "audio"], "other-model") });
    const ordinary = await f.run({ mode: "pin", profileId: "a" });
    expect(ordinary).toMatchObject({
      state: "succeeded",
      dispatch: { state: "response_received" },
    });
    const required = await f.run({ mode: "pin", profileId: "a" }, audio("a"));
    expect(required).toMatchObject({
      dispatch: { state: "not_started" },
      problem: {
        code: "input_requirements_unmet",
        context: { inputRequirement: "model_unlisted" },
      },
    });
    expect(f.posts.mock.calls).toEqual([["a"]]);
  });

  it("ordinary Auto keeps its remembered catalog; only a request with requirements reads again", async () => {
    const f = await requirementFixture({ a: listing(["text", "audio"]), b: listing(["text"]) });
    const auto = { mode: "auto", preferredProfileId: "a" } as const;
    expect((await f.run(auto)).state).toBe("succeeded");
    expect((await f.run(auto)).state).toBe("succeeded");
    expect(f.catalogs.mock.calls).toEqual([["a"]]);
    expect((await f.run(auto, audio())).state).toBe("succeeded");
    expect(f.catalogs.mock.calls).toEqual([["a"], ["a"]]);
    expect(f.posts.mock.calls).toEqual([["a"], ["a"], ["a"]]);
  });

  it("an account change during discovery still fails auth_changed before any send", async () => {
    const f = await requirementFixture({ a: listing(["audio"]) });
    f.catalogs.mockImplementation((account) => {
      f.capabilities.credentials.clearSubject("codex", account);
      return Response.json(listing(["audio"]));
    });
    const result = await f.run({ mode: "pin", profileId: "a" }, audio("a"));
    expect(result).toMatchObject({
      dispatch: { state: "not_started" },
      problem: { code: "auth_changed" },
    });
    expect(f.posts).not.toHaveBeenCalled();
  });

  it("offers a capability retry only where another account also proves the input", async () => {
    const refuse = () =>
      Response.json(
        { error: { code: "model_not_supported", message: "Not served for this account." } },
        { status: 400 },
      );
    const auto = { mode: "auto", preferredProfileId: "a" } as const;
    const ordinary = await requirementFixture({ a: listing(["audio"]), b: listing(["text"]) });
    ordinary.posts.mockImplementation(refuse);
    expect((await ordinary.run(auto)).problem?.context.retryOnOtherAccount).toBe(true);
    const required = await requirementFixture({ a: listing(["audio"]), b: listing(["text"]) });
    required.posts.mockImplementation(refuse);
    const refused = await required.run(auto, audio());
    expect(refused.problem?.context.retryOnOtherAccount).toBe(false);
    expect(required.posts.mock.calls).toEqual([["a"]]);
  });

  it("a capability retry carries the same requirements, bound by the retry digest", async () => {
    const f = await requirementFixture({ a: listing(["audio"]), b: listing(["audio"]) });
    f.posts.mockImplementation((account) =>
      account === "a"
        ? Response.json(
            {
              error: {
                code: "model_not_supported",
                message: "The 'test-model' model is not supported for this account.",
              },
            },
            { status: 400 },
          )
        : completed(),
    );
    const auto = { mode: "auto", preferredProfileId: "a" } as const;
    const first = await f.run(auto, audio());
    expect(first.problem?.context.retryOnOtherAccount).toBe(true);
    const changed = await f.run(auto, {
      ...audio(undefined, ["audio", "image"]),
      retryOfOperationId: first.id,
    });
    expect(changed).toMatchObject({
      dispatch: { state: "not_started" },
      problem: { code: "model_retry_invalid" },
    });
    const retry = await f.run(auto, { ...audio(), retryOfOperationId: first.id });
    expect(retry).toMatchObject({
      state: "succeeded",
      dispatch: { route: { credentialProfileId: "b" } },
    });
    expect(f.posts.mock.calls).toEqual([["a"], ["b"]]);
  });
});

describe("admission-grade login readiness", () => {
  it.each(["auth.json", "config.toml", "program", "profile", "generation", "login_window"])(
    "reuses unchanged positive probes, but probes once after %s changes",
    async (change) => {
      const f = await readinessFixture();
      const first = await f.call();
      expect(await f.call()).toEqual(first);
      expect(f.probe).toHaveBeenCalledTimes(1);
      if (change === "auth.json" || change === "config.toml")
        writeFileSync(join(f.home, change), "changed fixture identity");
      if (change === "program") {
        writeFileSync(f.bin, "#!/bin/sh\necho codex 0.156.1 # replaced\n");
        await f.publishProgram();
      }
      if (change === "profile") f.profile.display_name = "Renamed";
      if (change === "generation") f.credentials.clearSubject("codex", "ready");
      if (change === "login_window") f.clock.mutating = true;
      await f.call();
      expect(f.probe).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    "negative",
    "unknown",
    "failed",
    "undated",
    "stale",
    "unknown_program",
    "unknown_files",
    "unknown_generation",
  ])("never reuses %s readiness", async (basis) => {
    const f = await readinessFixture();
    const raw = f.probe.getMockImplementation()!;
    f.probe.mockImplementation(async (profile, signal) => ({
      ...(await raw(profile, signal)),
      ...(basis === "negative" ? { availability: "unavailable" as const } : {}),
      ...(basis === "unknown" ? { availability: "unknown" as const } : {}),
      ...(basis === "failed" ? { verification: "failed" as const } : {}),
      ...(basis === "undated" ? { last_verified_at: null } : {}),
      ...(basis === "stale" ? { stale: true } : {}),
    }));
    if (basis === "unknown_program") f.adapter.program = undefined;
    if (basis === "unknown_generation") f.clock.mutating = true;
    if (basis === "unknown_files") rmSync(join(f.home, "auth.json"));
    await f.call();
    await f.call();
    expect(f.probe).toHaveBeenCalledTimes(2);
  });
  it("expires from the physical probe date; hits never extend it", async () => {
    const f = await readinessFixture();
    const date = vi.spyOn(Date, "now").mockImplementation(() => f.clock.now);
    try {
      const first = await f.call();
      f.clock.now += DOCTOR_TTL_MS - 1;
      expect((await f.call()).last_verified_at).toBe(first.last_verified_at);
      expect(f.probe).toHaveBeenCalledTimes(1);
      f.clock.now += 2;
      expect((await f.call()).last_verified_at).not.toBe(first.last_verified_at);
      expect(f.probe).toHaveBeenCalledTimes(2);
    } finally {
      date.mockRestore();
    }
  });
  it("run start and raw-model selection share one dated positive (owner decision 2026-11-18)", async () => {
    const f = await readinessFixture();
    const runStart = f.owner.runStartProbe(f.adapter);
    const first = await runStart(f.profile);
    expect(await f.call()).toEqual(first);
    expect(await runStart(f.profile)).toEqual(first);
    expect(f.probe).toHaveBeenCalledTimes(1);
    f.credentials.clearSubject("codex", f.profile.profile_id);
    await runStart(f.profile);
    expect(f.probe).toHaveBeenCalledTimes(2);
  });
  /** Two physical probes of one key held open; each answers when told to. */
  async function heldProbes(f: Awaited<ReturnType<typeof readinessFixture>>) {
    const clock = vi.spyOn(Date, "now").mockReturnValue(f.clock.now);
    removals.push(() => clock.mockRestore());
    const raw = f.probe.getMockImplementation()!;
    const answers: Array<(answer: boolean | "throw") => void> = [];
    f.probe.mockImplementation(
      (profile, signal) =>
        new Promise((resolve, reject) => {
          answers.push((answer) =>
            answer === "throw"
              ? reject(new Error("probe process failed"))
              : void raw(profile, signal).then((status) =>
                  resolve(
                    answer
                      ? status
                      : { ...status, availability: "unavailable", verification: "not_run" },
                  ),
                ),
          );
        }),
    );
    const runStart = f.owner.runStartProbe(f.adapter);
    const older = f.call();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    const newer = runStart(f.profile, undefined, { pinned: true });
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    return { answers, older, newer, runStart };
  }
  it.each(["older first", "newer first"])(
    "a newer physical sign-out outranks an older success answering %s",
    async (order) => {
      const f = await readinessFixture();
      const { answers, older, newer, runStart } = await heldProbes(f);
      if (order === "older first") {
        answers[0]!(true);
        expect((await older).availability).toBe("available");
      }
      answers[1]!(false);
      expect((await newer).availability).toBe("unavailable");
      if (order === "newer first") {
        answers[0]!(true);
        expect((await older).availability).toBe("available");
      }
      const again = runStart(f.profile, undefined, { pinned: true });
      await vi.waitFor(() => expect(answers).toHaveLength(3));
      answers[2]!(false);
      expect((await again).availability).toBe("unavailable");
      expect(f.probe).toHaveBeenCalledTimes(3);
    },
  );
  it.each(["older first", "newer first"])(
    "a newer success after an older physical refusal answering %s is remembered",
    async (order) => {
      const f = await readinessFixture();
      const { answers, older, newer, runStart } = await heldProbes(f);
      const refusal = async () => {
        answers[0]!(false);
        expect((await older).availability).toBe("unavailable");
      };
      if (order === "older first") await refusal();
      answers[1]!(true);
      expect((await newer).availability).toBe("available");
      if (order === "newer first") await refusal();
      f.probe.mockImplementationOnce(async () => {
        throw new Error("unexpected third probe");
      });
      expect((await runStart(f.profile)).availability).toBe("available");
      expect(f.probe).toHaveBeenCalledTimes(2);
    },
  );
  it("a newer probe that throws drops an older remembered success", async () => {
    const f = await readinessFixture();
    const { answers, older, newer, runStart } = await heldProbes(f);
    answers[0]!(true);
    expect((await older).availability).toBe("available");
    answers[1]!("throw");
    await expect(newer).rejects.toThrow("probe process failed");
    const again = runStart(f.profile);
    await vi.waitFor(() => expect(answers).toHaveLength(3));
    answers[2]!(true);
    expect((await again).availability).toBe("available");
    expect(f.probe).toHaveBeenCalledTimes(3);
  });
  it("run start keeps the own probe of an adapter that versions no login files", async () => {
    const f = await readinessFixture();
    const adapter = { ...f.adapter, credentialProfileIdentity: undefined };
    const runStart = f.owner.runStartProbe(adapter);
    await runStart(f.profile, undefined, { pinned: true });
    await runStart(f.profile);
    expect(f.probe).toHaveBeenCalledTimes(2);
    expect(f.probe.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
      { pinned: true },
      undefined,
    ]);
  });
  it("a run-start pin's physical probe keeps the pin fact and never joins an ordinary one", async () => {
    const f = await readinessFixture();
    const held = holdReadinessProbe(f);
    const runStart = f.owner.runStartProbe(f.adapter);
    const ordinary = runStart(f.profile);
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledOnce());
    const pinned = runStart(f.profile, undefined, { pinned: true });
    try {
      await held.afterSecondIdentity();
      expect(f.probe.mock.calls.map((call) => (call as unknown[])[2])).toEqual([
        undefined,
        { pinned: true },
      ]);
    } finally {
      held.release();
      await Promise.all([ordinary, pinned]);
    }
  });
  it("shares a raw probe, keeps the remaining reader, and cancels when all leave", async () => {
    const f = await readinessFixture();
    const held = holdReadinessProbe(f);
    const one = new AbortController(),
      two = new AbortController();
    const a = f.call(one.signal).catch((e) => e);
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledOnce());
    const b = f.call(two.signal).catch((e) => e);
    try {
      await held.afterSecondIdentity();
      expect(f.probe).toHaveBeenCalledOnce();
      const firstReason = new Error("first caller left");
      one.abort(firstReason);
      expect(await a).toBe(firstReason);
      expect(f.probe.mock.calls[0]![1]!.aborted).toBe(false);
      const lastReason = new Error("last caller left");
      two.abort(lastReason);
      expect(await b).toBe(lastReason);
      expect(f.probe.mock.calls[0]![1]!.aborted).toBe(true);
    } finally {
      held.release();
    }
    await f.call();
    expect(f.probe).toHaveBeenCalledTimes(2);
    await f.call();
    expect(f.probe).toHaveBeenCalledTimes(2);
  });
  it("a generation change ends a pending probe, asks once more under the new identity, and never retains the late answer", async () => {
    const f = await readinessFixture();
    const raw = f.probe.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.probe.mockImplementationOnce(async (profile, signal) => {
      await gate;
      return { ...(await raw(profile, signal)), detail: "late answer" };
    });
    const pending = f.call().catch((e) => e);
    await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
    f.credentials.clearSubject("codex", "ready");
    expect(await pending).toMatchObject({ availability: "available", verification: "passed" });
    expect(f.probe.mock.calls[0]![1]!.aborted).toBe(true);
    expect(f.probe).toHaveBeenCalledTimes(2);
    release();
    expect((await f.call()).detail).not.toBe("late answer");
    await f.call();
    expect(f.probe).toHaveBeenCalledTimes(2);
  });
  it("a physical Accounts refusal retires a pinned login, while display reads cannot admit or revoke", async () => {
    const f = await readinessFixture();
    const adapter = retainAccountProbeObservations(f.adapter);
    const pin = () => f.owner.runStartProbe(adapter)(f.profile, undefined, { pinned: true });
    const display = async (fresh: boolean) =>
      (await displayAccountObservation(f.profile, adapter, fresh, undefined, f.owner)).status;
    const raw = f.probe.getMockImplementation()!;
    const logout = async () => ({
      ...(await raw(f.profile)),
      availability: "unavailable" as const,
      verification: "failed" as const,
    });

    expect((await display(true)).availability).toBe("available");
    f.probe.mockImplementationOnce(logout);
    expect((await pin()).availability).toBe("unavailable");
    expect((await pin()).availability).toBe("available");
    f.probe.mockImplementationOnce(logout);
    expect((await display(true)).availability).toBe("unavailable");
    f.probe.mockImplementationOnce(logout);
    expect((await pin()).availability).toBe("unavailable");
    expect(f.probe).toHaveBeenCalledTimes(5);

    // A new physical success can admit even while an old display refusal is retained.
    expect((await f.call()).availability).toBe("available");
    expect((await display(false)).availability).toBe("unavailable");
    expect((await pin()).availability).toBe("available");
    expect(f.probe).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])(
    "orders a physical Accounts refusal and an admission success by probe start (display first=%s)",
    async (displayFirst) => {
      const f = await readinessFixture();
      const adapter = retainAccountProbeObservations(f.adapter);
      const display = () => displayAccountObservation(f.profile, adapter, true, undefined, f.owner);
      const success = await f.call();
      const refusal = {
        ...success,
        availability: "unavailable" as const,
        verification: "failed" as const,
      };
      let release!: () => void;
      const hold = new Promise<void>((done) => {
        release = done;
      });
      f.probe.mockImplementationOnce(async () => {
        await hold;
        return displayFirst ? refusal : success;
      });
      const physical = () =>
        f.owner.probe(f.profile, adapter, new AbortController().signal, { reuse: false });
      const first = displayFirst ? display() : physical();
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(2));
      f.probe.mockResolvedValueOnce(displayFirst ? success : refusal);
      await (displayFirst ? physical() : display());
      release();
      await first;
      await f.call();
      expect(f.probe).toHaveBeenCalledTimes(displayFirst ? 3 : 4);
    },
  );

  it("reuses a dated login for public catalog reads and refreshes both facts for Accounts", async () => {
    const ready = await readinessFixture();
    const f = await fixture({ nativeAdapter: ready.adapter });
    f.cfg.credential_profiles[0]!.isolation_locator = ready.home;
    expect((await f.run({ mode: "pin", profileId: "a" })).state).toBe("succeeded");
    expect((await f.run({ mode: "pin", profileId: "a" })).state).toBe("succeeded");
    expect(ready.probe).toHaveBeenCalledTimes(1);
    expect(f.catalog.mock.calls.map(([ctx]) => ctx.reuseCatalog)).toEqual([true, true]);
    await f.services.routes.modelCatalog("codex", "a");
    await f.services.routes.modelCatalog("codex", "a");
    expect(ready.probe).toHaveBeenCalledTimes(1);
    expect(f.catalog).toHaveBeenCalledTimes(4);
    await f.services.routes.modelAccountCatalog("codex", "a");
    await f.services.routes.modelAccountCatalog("codex", "a");
    expect(f.catalog).toHaveBeenCalledTimes(5);
    expect(ready.probe).toHaveBeenCalledTimes(2);
    accountObservations.invalidateCatalogs();
    await displayAccountObservation(f.cfg.credential_profiles[0]!, ready.adapter, true);
    await f.services.routes.modelAccountCatalog("codex", "a");
    expect(ready.probe).toHaveBeenCalledTimes(3);
    expect(f.catalog.mock.calls.slice(2).map(([ctx]) => !!ctx.reuseCatalog)).toEqual([
      false,
      false,
      false,
      false,
    ]);
    const probes = ready.probe.mock.calls.length;
    const beforeRevocation = f.quota.read();
    vi.spyOn(f.quota, "read").mockReturnValue({
      ...beforeRevocation,
      absences: [
        QuotaAbsence.parse({
          subject: { harness: "codex", credential_route: "vendor_native", subject_id: "a" },
          reason: "auth_revoked",
          observed_at: new Date().toISOString(),
          detail: "fixture revocation",
        }),
      ],
    });
    await expect(f.services.routes.modelCatalog("codex", "a")).rejects.toMatchObject({
      code: "auth_required",
    });
    expect(ready.probe).toHaveBeenCalledTimes(probes);
    expect(f.catalog).toHaveBeenCalledTimes(6);
  });
  it.each(["unchanged", "changed"])(
    "a pin admits a probe answer whose login identity was %s during the probe",
    async (identity) => {
      const ready = await readinessFixture();
      const f = await fixture({ nativeAdapter: ready.adapter });
      f.cfg.credential_profiles[0]!.isolation_locator = ready.home;
      const raw = ready.probe.getMockImplementation()!;
      ready.probe.mockImplementationOnce(async (profile, signal) => {
        if (identity === "changed") writeFileSync(join(ready.home, "auth.json"), "refreshed");
        return raw(profile, signal);
      });
      expect((await f.run({ mode: "pin", profileId: "a" })).state).toBe("succeeded");
      await f.run({ mode: "pin", profileId: "a" });
      // Only an answer under one unchanged identity is reused.
      expect(ready.probe).toHaveBeenCalledTimes(identity === "changed" ? 2 : 1);
    },
  );
  it.each(["claude", "codex"])(
    "a %s program change ends only that harness's in-flight probes and positives",
    async (harness) => {
      const f = await readinessFixture();
      const raw = f.probe.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let abortedWhileRunning: boolean | undefined;
      f.probe.mockImplementationOnce(async (profile, signal) => {
        await gate;
        abortedWhileRunning = signal!.aborted;
        return raw(profile, signal);
      });
      const pending = f.call().catch((e) => e);
      await vi.waitFor(() => expect(f.probe).toHaveBeenCalledTimes(1));
      invalidateProgramObservations(harness);
      await f.publishProgram();
      release();
      // Ended or not, the caller is answered: a Codex change by one probe under the new identity.
      expect(await pending).toMatchObject({ availability: "available" });
      await vi.waitFor(() => expect(abortedWhileRunning).toBe(harness === "codex"));
      await f.call();
      expect(f.probe).toHaveBeenCalledTimes(harness === "codex" ? 2 : 1);
      invalidateProgramObservations(harness);
      await f.publishProgram();
      await f.call();
      expect(f.probe).toHaveBeenCalledTimes(harness === "codex" ? 3 : 1);
    },
  );
  it.each(["its login window closes", "its caller leaves"])(
    "a pinned probe in flight when %s",
    async (event) => {
      const ready = await readinessFixture();
      const f = await fixture({ lazy: true, nativeAdapter: ready.adapter });
      f.cfg.credential_profiles[0]!.isolation_locator = ready.home;
      const raw = ready.probe.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let abortedWhileRunning: boolean | undefined;
      ready.probe.mockImplementationOnce(async (profile, signal) => {
        await gate;
        abortedWhileRunning = signal!.aborted;
        return raw(profile, signal);
      });
      let loginWindow = true;
      bindCredentialMutationWindow(() => loginWindow);
      try {
        const caller = new AbortController();
        const pending = f.services.routes
          .modelCatalog("codex", "a", undefined, false, caller.signal)
          .catch((e) => e);
        await vi.waitFor(() => expect(ready.probe).toHaveBeenCalledTimes(1));
        if (event === "its caller leaves") caller.abort(new Error("caller left"));
        else {
          loginWindow = false;
          f.unusable.noteCredentialChange();
        }
        release();
        const result = await pending;
        await vi.waitFor(() => expect(abortedWhileRunning).toBe(true));
        // A lifecycle is answered by one more probe under the new identity; a
        // departed caller ends its probe as before, with no second one.
        expect(result).toMatchObject(
          event === "its caller leaves" ? { message: "caller left" } : { credentialProfileId: "a" },
        );
        expect(ready.probe).toHaveBeenCalledTimes(event === "its caller leaves" ? 1 : 2);
      } finally {
        bindCredentialMutationWindow(null);
      }
    },
  );
});

describe("fresh decisions after catalog waits", () => {
  it.each(["unchanged", "quota", "refusal", "disabled"])(
    "rechecks %s evidence after waiting",
    async (change) => {
      const f = await fixture({ lazy: true });
      const raw = f.catalog.getMockImplementation()!;
      let release!: () => void, started!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const active = new Promise<void>((resolve) => {
        started = resolve;
      });
      const reads = new SharedRead<Awaited<ReturnType<ModelAdapter["catalog"]>>>();
      const physical = vi.fn(async (context: Parameters<ModelAdapter["catalog"]>[0]) => {
        if (context.profile.profile_id === "a") {
          started();
          await gate;
        }
        return raw(context);
      });
      f.catalog.mockImplementation((context) =>
        reads.read(
          context.profile.profile_id,
          JSON.stringify([context.profile, context.credentialGeneration]),
          context.signal,
          (signal) => physical({ ...context, signal }),
        ),
      );
      const pending = Promise.all([
        f.services.routes.modelCatalog("codex", undefined, "test-model"),
        f.services.routes.modelCatalog("codex", undefined, "test-model"),
      ]);
      await active;
      await vi.waitFor(() => expect(f.catalog).toHaveBeenCalledTimes(2));
      expect(physical).toHaveBeenCalledTimes(1);
      if (change === "refusal")
        f.refusals.record({ harness_id: "codex", profile_id: "a", requested_model: "test-model" });
      if (change === "disabled") f.cfg.credential_profiles[0]!.enabled = false;
      if (change === "quota")
        f.quota.upsert(
          QuotaSnapshot.parse({
            subject: { harness: "codex", credential_route: "vendor_native", subject_id: "a" },
            constraints: [
              {
                id: "session",
                label: "Session",
                window_seconds: null,
                used_ratio: 1,
                resets_at: new Date(Date.now() + 60000).toISOString(),
              },
            ],
            source: "codex_app_server",
            observed_at: new Date().toISOString(),
            freshness: "fresh",
          }),
        );
      release();
      expect((await pending).map((result) => result.credentialProfileId)).toEqual(
        change === "unchanged" ? ["a", "a"] : ["b", "b"],
      );
    },
  );
  const unavailable = () =>
    Object.assign(new Error("transport limit"), {
      problem: ControlProblem.parse({
        code: "catalog_unavailable",
        message: "catalog transport limit",
        retryable: true,
      }),
    });
  const spent = (harness: string, subject: string, resetsAt = Date.now() + 60_000) =>
    QuotaSnapshot.parse({
      subject: { harness, credential_route: "vendor_native", subject_id: subject },
      constraints: [
        {
          id: "session",
          label: "Session",
          window_seconds: null,
          used_ratio: 1,
          resets_at: new Date(resetsAt).toISOString(),
        },
      ],
      source: harness === "codex" ? "codex_app_server" : "claude_oauth_usage",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
    });
  const reads = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.catalog.mock.calls.map(([context]) => context.profile.profile_id);
  it.each(["unchanged", "changed"])(
    "typed catalog transport failure moves Auto to its next candidate while facts are %s",
    async (facts) => {
      const f = await fixture({ lazy: true });
      f.catalog.mockImplementationOnce(async () => {
        if (facts === "changed") f.quota.upsert(spent("claude", "work"));
        throw unavailable();
      });
      expect((await f.services.routes.modelCatalog("codex")).credentialProfileId).toBe("b");
      expect(reads(f)).toEqual(["a", "b"]);
      expect((await f.services.routes.modelCatalog("codex")).credentialProfileId).toBe("a");
    },
  );
  it.each(["claude quota", "account b quota", "account b refusal", "account b disabled"])(
    "keeps a read account and reads it once when %s changes during its read",
    async (change) => {
      const f = await fixture({ lazy: true });
      const raw = f.catalog.getMockImplementation()!;
      f.catalog.mockImplementationOnce(async (context) => {
        if (change === "claude quota") f.quota.upsert(spent("claude", "work"));
        if (change === "account b quota") f.quota.upsert(spent("codex", "b"));
        if (change === "account b refusal")
          f.refusals.record({
            harness_id: "codex",
            profile_id: "b",
            requested_model: "test-model",
          });
        if (change === "account b disabled") f.cfg.credential_profiles[1]!.enabled = false;
        return raw(context);
      });
      const selected = await f.services.routes.modelCatalog("codex", undefined, "test-model");
      expect(selected.credentialProfileId).toBe("a");
      expect(reads(f)).toEqual(["a"]);
    },
  );
  it.each(["nothing", "its quota exhausted", "its harness disabled"])(
    "a pin with %s during its read gets the typed outcome of an immediate repeat",
    async (change) => {
      const f = await fixture({ lazy: true });
      const raw = f.catalog.getMockImplementation()!;
      f.catalog.mockImplementationOnce(async (context) => {
        if (change === "its quota exhausted") f.quota.upsert(spent("codex", "a"));
        if (change === "its harness disabled")
          f.cfg.harnesses.codex = GlobalConfig.parse({
            harnesses: { codex: { enabled: false } },
          }).harnesses.codex!;
        return raw(context);
      });
      const outcome = async () => {
        const result = await f.services.routes.modelCatalog("codex", "a").catch((e) => e);
        const { code, message, problem, credentialProfileId } = result;
        return { code, message, problem, credentialProfileId };
      };
      const first = await outcome();
      expect(first).toEqual(await outcome());
      expect(first).toMatchObject(
        change === "nothing"
          ? { credentialProfileId: "a" }
          : change === "its harness disabled"
            ? { code: "model_source_unavailable" }
            : {
                code: "subscription_window_exhausted",
                problem: { context: { resetsAt: expect.any(String) } },
              },
      );
    },
  );
  it.each(["a and b", "b"])(
    "after a catalog refusal, final quota facts blocking %s give the outcome of an immediate repeat",
    async (blocked) => {
      const f = await fixture({ lazy: true });
      const raw = f.catalog.getMockImplementation()!;
      const resetsAt = Date.now() + 3_600_000;
      f.catalog.mockImplementation(async (context) => {
        if (context.profile.profile_id === "a") throw unavailable();
        for (const id of blocked === "b" ? ["b"] : ["a", "b"])
          f.quota.upsert(spent("codex", id, resetsAt));
        return raw(context);
      });
      const first = await f.services.routes.modelCatalog("codex").catch((e) => e);
      const repeat = await f.services.routes.modelCatalog("codex").catch((e) => e);
      expect(first.problem).toEqual(repeat.problem);
      expect(first.problem).toMatchObject(
        blocked === "b"
          ? { code: "credential_pool_exhausted", context: { poolCause: "unavailable" } }
          : {
              code: "subscription_window_exhausted",
              context: { poolCause: "quota", resetsAt: new Date(resetsAt).toISOString() },
            },
      );
    },
  );
  it.each(["bare managed secret", "default subject", "row"])(
    "a %s change during a named row's catalog read ends it only for that row",
    async (change) => {
      const f = await fixture({ lazy: true });
      const raw = f.catalog.getMockImplementation()!;
      let physical!: AbortSignal;
      f.catalog.mockImplementationOnce(async (context) => {
        physical = context.signal;
        if (change === "bare managed secret") f.unusable.clearDefaultSubjects();
        if (change === "default subject") f.unusable.clearSubject("codex", null);
        if (change === "row") f.unusable.clearSubject("codex", "a");
        return raw(context);
      });
      const result = await f.services.routes.modelCatalog("codex", "a").catch((e) => e);
      expect(physical.aborted).toBe(change === "row");
      // The row's own change ends its read, which runs once more under the new generation.
      expect(result).toMatchObject({ credentialProfileId: "a" });
      expect(f.catalog).toHaveBeenCalledTimes(change === "row" ? 2 : 1);
    },
  );
  it.each(["its login window closes", "its caller leaves", "its account changes"])(
    "a pinned catalog read in flight when %s",
    async (event) => {
      const f = await fixture({ lazy: true });
      const raw = f.catalog.getMockImplementation()!;
      const generations: number[] = [];
      let loginWindow = event === "its login window closes";
      const caller = new AbortController();
      let first!: AbortSignal;
      f.catalog.mockImplementation(async (context) => {
        generations.push(context.credentialGeneration ?? Number.NaN);
        return raw(context);
      });
      f.catalog.mockImplementationOnce(async (context) => {
        first = context.signal;
        generations.push(context.credentialGeneration ?? Number.NaN);
        if (event === "its caller leaves") caller.abort(new Error("caller left"));
        if (event === "its login window closes") {
          loginWindow = false;
          f.unusable.noteCredentialChange();
        }
        if (event === "its account changes") f.unusable.clearSubject("codex", "a");
        // The ended read still answers, as a vendor may, for the old account.
        return { ...(await raw(context)), accountFingerprint: "old account" };
      });
      bindCredentialMutationWindow(() => loginWindow);
      try {
        const result = await f.services.routes
          .modelCatalog("codex", "a", undefined, false, caller.signal)
          .catch((e) => e);
        expect(first.aborted).toBe(true);
        if (event === "its caller leaves") {
          expect(result).toMatchObject({ message: "caller left" });
          expect(generations).toHaveLength(1);
        } else {
          // One more read under the new generation; the ended read is never served.
          expect(result).toMatchObject({ credentialProfileId: "a", accountFingerprint: "a" });
          expect(generations).toHaveLength(2);
          expect(Number.isFinite(generations[1])).toBe(true);
          expect(generations[1]).not.toBe(generations[0]);
        }
      } finally {
        bindCredentialMutationWindow(null);
      }
    },
  );
  it("passes catalog cancellation and shutdown to raw work", async () => {
    const f = await fixture({ lazy: true });
    let received!: AbortSignal;
    f.catalog.mockImplementationOnce(async ({ signal }) => {
      received = signal;
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });
    const controller = new AbortController();
    const pending = f.services.routes
      .modelCatalog("codex", "a", undefined, false, controller.signal)
      .catch((e) => e);
    await vi.waitFor(() => expect(received).toBeDefined());
    controller.abort();
    await pending;
    expect(received.aborted).toBe(true);
    await expect(f.services.routes.modelCatalog("codex", "a")).resolves.toMatchObject({
      credentialProfileId: "a",
    });
    f.catalog.mockImplementationOnce(async ({ signal }) => {
      received = signal;
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    });
    const stopped = f.services.routes.modelCatalog("codex", "a").catch((e) => e);
    await vi.waitFor(() => expect(received.aborted).toBe(false));
    f.services.close();
    await stopped;
    expect(received.aborted).toBe(true);
  });
});

it("shutdown ends a durable operation's pending catalog independently of its creating connection", async () => {
  const f = await fixture();
  let entered!: () => void, physical!: AbortSignal;
  const active = new Promise<void>((resolve) => {
    entered = resolve;
  });
  f.catalog.mockImplementationOnce(async ({ signal }) => {
    physical = signal;
    entered();
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("catalog stopped")), { once: true }),
    );
  });
  const operation = f.run({ mode: "pin", profileId: "a" });
  await active;
  expect(physical.aborted).toBe(false);
  f.services.close();
  expect(physical.aborted).toBe(true);
  expect((await operation).dispatch.state).toBe("not_started");
  expect(f.invoke).not.toHaveBeenCalled();
});

it("keeps preparation timing inspection opt-in and exposes measured selection phases", async () => {
  const f = await fixture();
  const done = await f.run();
  expect(done).not.toHaveProperty("preparation");
  const timed = await f.services.routes.getModelOperation(done.id, true);
  expect(timed.preparation!.steps).toMatchObject({
    payloadRead: { count: 1 },
    payloadParse: { count: 1 },
    admission: { count: 1 },
    loginProbe: { count: 2 },
    catalogRead: { count: 1 },
    selection: { count: 1 },
    reserve: { count: 1 },
  });
  expect(timed.preparation!.totalMs).toBeGreaterThanOrEqual(
    timed.preparation!.steps.catalogRead!.totalMs,
  );
});

it("counts reused login readiness apart from physical probes", async () => {
  const ready = await readinessFixture();
  const f = await fixture({ nativeAdapter: ready.adapter });
  f.cfg.credential_profiles[0]!.isolation_locator = ready.home;
  const steps = async () => {
    const done = await f.run({ mode: "pin", profileId: "a" });
    return (await f.services.routes.getModelOperation(done.id, true)).preparation!.steps;
  };
  const probed = await steps();
  expect(probed.loginProbe).toMatchObject({ count: 1 });
  expect(probed).not.toHaveProperty("loginReady");
  const reused = await steps();
  expect(reused.loginReady).toMatchObject({ count: 1 });
  expect(reused).not.toHaveProperty("loginProbe");
});
