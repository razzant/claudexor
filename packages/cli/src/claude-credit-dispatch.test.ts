import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it, vi } from "vitest";
import { mintRunScopeMarker, runCliHarness, type CliRunLoopOptions } from "@claudexor/core";
import { DaemonClient, DaemonServer, LiveInputRegistry } from "@claudexor/daemon";
import { createClaudeAdapter, createClaudeModelAdapter } from "@claudexor/harness-claude";
import { Orchestrator } from "@claudexor/orchestrator";
import {
  claudeModelBase,
  ModelCallRequest,
  RunTelemetry,
  type CreditApproval,
  type ModelAccountChoice,
} from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import {
  clearClaudeModelProbeCache,
  probeClaudeModels,
  type ClaudeModelProbeDeps,
} from "../../harness-claude/src/model-probe.js";
import { mapClaudeRun } from "../../harness-claude/src/model-stream.js";
import { bindModelAccountEvidence } from "./model-account-evidence.js";
import { createModelServices } from "./model-services.js";
import { createDaemonAgentRunner } from "./daemon-agent-runner.js";
import * as registryModule from "./registry.js";
import * as scopes from "./run-scope-index.js";
import { buildRunOrchestrator } from "./run-orchestrator.js";
import {
  approval,
  claudeCreditFixture,
  fableWeek,
  model,
  patch,
  target,
} from "./test-support/claude-credit-fixture.js";

const probeAuthStatus = async () => ({
  loggedIn: true,
  authed: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  probeError: null,
});
const probeEffortLevels = async () => ({ levels: ["high"], live: true });
const fable = "claude-fable-5-2";
const picker = [
  {
    id: "default",
    label: null,
    context_window: null,
    routes: null,
    origin: "live" as const,
    resolved_model: fable,
  },
  { id: model, label: null, context_window: null, routes: null, origin: "live" as const },
];
const sonnet = [{ ...picker[0]!, resolved_model: model }, picker[1]!];
const frames = [
  {
    type: "system",
    subtype: "init",
    model,
    apiKeySource: "none",
    tools: [],
    claude_code_version: "2.1.340",
  },
  {
    type: "assistant",
    message: {
      id: "msg_1",
      model,
      role: "assistant",
      content: [{ type: "text", text: "Hello" }],
      usage: { speed: "standard" },
    },
    parent_tool_use_id: null,
  },
  {
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    result: "Hello",
    usage: { input_tokens: 9, output_tokens: 2 },
    total_cost_usd: 0.12,
    modelUsage: { [model]: { costBasis: "list" } },
  },
];
const pin = { mode: "pin", profileId: "a" } as const;

function refuseModel(f: ReturnType<typeof claudeCreditFixture>, marked: string) {
  f.accounts.unusable.record({
    harness_id: "claude",
    profile_id: "a",
    credential_route: "vendor_native",
    model: marked,
    code: "capability_refused",
    source: "attempt_stream",
    detail: "Synthetic refusal",
    observed_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
  });
}

function native(run: typeof runCliHarness) {
  return {
    ...createClaudeAdapter({
      probeAuthStatus,
      probeEffortLevels,
      detectVersion: async () => "2.1.340",
      installation: () => ({ path: null, advisory: null }),
      probeModels: async () => picker,
      probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "fixture" }),
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
      runCliHarness: run,
    }),
    program: undefined,
  };
}

describe("Claude Extra usage at the actual send boundaries", () => {
  async function rawFixture(ids = ["a", "b"]) {
    const sql = await sqlFixture(process.env.CLAUDEXOR_CONFIG_DIR!);
    const { graph, store } = sql;
    const f = claudeCreditFixture(ids, graph.accounts);
    const socket =
      process.platform === "win32"
        ? `\\\\.\\pipe\\cx-extra-${randomUUID()}`
        : join(tmpdir(), `cx-${randomUUID()}.sock`);
    const token = "synthetic";
    const calls: string[] = [];
    let expectedModel = model;
    const probeModels = vi.fn(async () => ({ rows: picker, observedAtMs: Date.now() }));
    const adapter = createClaudeModelAdapter({
      resolveBin: () => process.execPath,
      scratchRoot: () => join(f.root, "scratch"),
      probeAuthStatus,
      probeEffortLevels,
      probeModels,
      observeProgram: async () => ({
        selection: null,
        program: { path: process.execPath, version: "2.1.340" },
        key: "fixture",
        versionSource: "remembered",
      }),
      detectVersion: async () => "2.1.340",
      spawn: async ({ args, env }) => {
        const requested = args[args.indexOf("--model") + 1];
        expect(requested).toBe(expectedModel);
        calls.push(basename(env.CLAUDE_CONFIG_DIR!));
        return {
          code: 0,
          signal: null,
          stdout: Buffer.from(
            frames
              .map((frame) =>
                JSON.stringify(frame).replaceAll(
                  model,
                  expectedModel === "default" ? fable : model,
                ),
              )
              .join("\n") + "\n",
          ),
          stderr: "",
          stdoutEnded: true,
        };
      },
    });
    const services = createModelServices({
      ...graph.accounts,
      commands: graph.commands,
      resourceQueries: graph.commands.queries,
      resources: () => graph.resources,
      client: new DaemonClient(socket, token),
      quota: () => f.registry,
      migrationGate: () => null,
      registry: new Map([
        [
          "claude",
          native(() => {
            throw new Error("Unexpected Agent launch");
          }),
        ],
      ]),
      sources: [
        { adapter, label: "Claude", credentialHarness: "claude", processingPreferences: [] },
      ],
    });
    const server = new DaemonServer({
      socketPath: socket,
      token,
      commands: graph.commands,
      runner: (raw, ctx) => services.operations.execute(raw, ctx),
      onCommandTerminal: (record) => services.operations.onCommandTerminal(record),
    });
    const close = async () => {
      services.close();
      await server.stop();
      await sql.close();
    };
    try {
      await server.start();
      const launch = async (
        account: ModelAccountChoice,
        requested: string,
        grant?: CreditApproval,
      ) => {
        expectedModel = requested;
        const body = ModelCallRequest.parse({
          source: "claude",
          model: requested,
          account,
          messages: [
            { role: "system", content: "fixture" },
            { role: "user", content: "hello" },
          ],
        });
        const ref = await graph.resources.publishModel(Buffer.from(JSON.stringify(body)));
        const receipt = await services.routes.createModelOperation(
          ref,
          randomUUID(),
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          grant,
        );
        await vi.waitFor(
          async () =>
            expect(["queued", "running"]).not.toContain(
              (await services.routes.getModelOperation(receipt.id)).state,
            ),
          { timeout: 10000 },
        );
        return services.routes.getModelOperation(receipt.id);
      };
      return { f, store, launch, calls, adapter, probeModels, services, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  it("binds both included and paid raw selections to the approved request's picker", async () => {
    const { f, launch, calls, adapter, probeModels, services, close } = await rawFixture(["a"]);
    const generation = f.accounts.credentials.generation("claude", "a");
    const catalog = adapter.catalog;
    const read = vi.spyOn(adapter, "catalog");
    const invoke = vi.spyOn(adapter, "invoke");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    probeModels.mockImplementationOnce(async () => {
      await pending;
      return { rows: sonnet, observedAtMs: f.at - 1 };
    });
    const earlier = services.routes.modelAccountCatalog("claude", "a");
    try {
      await vi.waitFor(() => expect(probeModels).toHaveBeenCalledOnce());
      f.writeLogin("a", "replacement");
      f.state.plan = "team";
      f.state.prepaid = null;
      await f.registry.refresh();
      const payer = await f.set();
      const grant = approval(payer);
      expect(f.read(payer, model, true)?.payerId).toBe(payer.payerId);
      expect(f.read(payer, fable, true)).toBeUndefined();

      read.mockImplementationOnce((context) => {
        // Release even if the second caller joined the earlier capture.
        setImmediate(release);
        return catalog(context);
      });
      expect(await launch(pin, "default", grant)).toMatchObject({
        dispatch: { state: "not_started", startedAt: null },
        problem: { code: "subscription_window_exhausted", context: { model: fable } },
      });
      expect(Number.isFinite(generation)).toBe(true);
      const generations = read.mock.calls.map(([context]) => context.credentialGeneration);
      expect(generations).toEqual([generation, generation]);
      expect(probeModels).toHaveBeenCalledTimes(2);

      const rejectOtherPicker = async () => {
        // Restore the approved Fable login after reading the Sonnet login's picker.
        probeModels.mockResolvedValueOnce({ rows: sonnet, observedAtMs: Date.now() });
        read.mockImplementationOnce(async (context) => {
          f.writeLogin("a");
          const result = await catalog(context);
          f.writeLogin("a", "replacement");
          return result;
        });
        expect(await launch(pin, "default", grant)).toMatchObject({
          dispatch: { state: "not_started", startedAt: null },
          problem: { code: "auth_changed" },
        });
        expect(invoke).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
      };
      await rejectOtherPicker();

      // Sonnet now looks included, but this login's default still needs credits.
      const usage = f.state.usage.get("a")!;
      usage.five_hour = { utilization: 20 };
      usage.limits = [fableWeek(f.at)];
      f.state.now++;
      await f.registry.refresh();
      await rejectOtherPicker();
      // Auto can reuse its own picker on the credit pass.
      expect((await launch({ mode: "auto" }, "default", grant)).dispatch).toMatchObject({
        state: "response_received",
        creditAdmission: { payerId: payer.payerId },
      });
      expect(probeModels).toHaveBeenCalledTimes(5);
      expect(calls).toEqual(["a"]);
    } finally {
      release();
      invoke.mockRestore();
      read.mockRestore();
      await earlier.finally(close);
    }
  });

  it("uses one raw launch and vetoes recovered siblings and revoked approvals after SQL flush", async () => {
    const { f, store, launch, calls, probeModels, close } = await rawFixture();
    try {
      await f.registry.refresh();
      const grant = approval(await f.set());
      const send = (account: ModelAccountChoice, authorized = true, requested = model) =>
        launch(account, requested, authorized ? grant : undefined);
      const refused = { state: "failed", dispatch: { state: "not_started" } };
      expect(await send(pin, false)).toMatchObject(refused);
      const paid = await send({ mode: "auto" });
      expect(paid).toMatchObject({
        state: "succeeded",
        dispatch: {
          state: "response_received",
          route: { credentialProfileId: "a", model },
          creditAdmission: { client: "synthetic", harnessId: "claude", profileId: "a" },
        },
        cost: {
          knowledge: "unknown",
          cashUsd: null,
          valuationUsd: 0.12,
          billing: "metered",
          processing: { kind: "paid_credits", debit: "unobserved" },
        },
      });
      expect(calls).toEqual(["a"]);
      const flush = store.flushed.bind(store);
      const duringFlush = async (
        change: () => Promise<unknown>,
        requested = model,
        account: ModelAccountChoice = pin,
      ) => {
        const spy = vi.spyOn(store, "flushed").mockImplementationOnce(async () => {
          await flush();
          await change();
        });
        try {
          const result = await send(account, true, requested);
          expect(result).toMatchObject({
            ...refused,
            dispatch: { state: "not_started", startedAt: expect.any(String) },
          });
          expect(spy).toHaveBeenCalled();
          return result;
        } finally {
          spy.mockRestore();
        }
      };
      const wall = f.state.usage.get("b")!.five_hour;
      for (const account of [pin, { mode: "auto" }] as const) {
        await duringFlush(
          async () => f.policy({ accounts: { a: { weekly_keep_percent: 20 } } }),
          model,
          account,
        );
        f.policy({});
      }
      const refreshPeer = (value: unknown) => {
        f.state.now++;
        f.state.usage.get("b")!.five_hour = value;
        return f.registry.refresh(target("b"));
      };
      await duringFlush(() => refreshPeer({ utilization: 0 }));
      expect(await send(pin)).toMatchObject(refused);
      expect((await send({ mode: "auto", preferredProfileId: "a" })).dispatch).toMatchObject({
        route: { credentialProfileId: "b" },
      });
      await refreshPeer(wall);
      const usage = f.state.usage.get("a")!;
      usage.five_hour = { utilization: 20 };
      usage.limits = [fableWeek(f.at)];
      await f.registry.refresh(target("a"));
      // The included Sonnet choice is already journaled when the login changes.
      probeModels.mockResolvedValueOnce({ rows: sonnet, observedAtMs: Date.now() });
      const swapped = await duringFlush(async () => f.writeLogin("a", "replacement"), "default");
      expect(swapped.problem?.code).toBe("auth_changed");
      expect(swapped.dispatch.creditAdmission).toBeUndefined();
      f.writeLogin("a");
      expect(await send(pin, false, "default")).toMatchObject(refused);
      const alias = await send(pin, true, "default");
      expect(alias.dispatch).toMatchObject({
        state: "response_received",
        creditAdmission: { harnessId: "claude", profileId: "a" },
      });
      // Only A's picker was read. B's spent Fable week cannot establish
      // which family its own "default" would use after its general quota recovers.
      f.state.usage.get("b")!.limits = [fableWeek(f.at)];
      await duringFlush(() => refreshPeer({ utilization: 10 }), "default");
      await refreshPeer(wall);
      // Only the resolved Fable week is spent. Neither spelling may carry
      // a substitution, at the SQL barrier or on the next pinned request.
      for (const marked of ["default", fable]) {
        await duringFlush(async () => {
          f.accounts.observations.recordSubstitution({
            harness_id: "claude",
            profile_id: "a",
            requested_model: marked,
          });
        }, "default");
        expect((await send(pin, true, "default")).dispatch).toMatchObject({
          state: "not_started",
          startedAt: null,
        });
        f.accounts.observations.clearSubject("claude", "a", true);
      }
      await duringFlush(async () => refuseModel(f, "default"), "default");
      usage.five_hour = wall;
      usage.limits = [];
      f.state.now++;
      await f.registry.refresh(target("a"));
      await duringFlush(() => f.set(false));
      expect(calls).toEqual(["a", "b", "a"]);
    } finally {
      await close();
    }
  });
});

async function runFixture(ids?: string[]) {
  const f = claudeCreditFixture(ids);
  await f.registry.refresh();
  const granted = approval(await f.set());
  const launches: string[] = [];
  const trace: string[] = [];
  const hooks: {
    duringPersistence?: () => Promise<unknown>;
    uncertain?: boolean;
    model: string | null;
    otherDefault?: string;
    response?: { type: string }[];
  } = { model };
  const defaultFor = (id?: string) => (id === "b" ? (hooks.otherDefault ?? fable) : fable);
  // Preserve real parsing, model selection, the lease, and runCliHarness's
  // persistence -> admission -> MOVE order. No vendor child is started.
  const adapter = native((options: CliRunLoopOptions) =>
    runCliHarness({
      ...options,
      program: undefined,
      persistBeforeSpawn: async (signal) => {
        await options.persistBeforeSpawn?.(signal);
        trace.push("persist");
        await hooks.duringPersistence?.();
      },
      beforeSpawn: () => {
        trace.push("move");
        options.beforeSpawn?.();
      },
      spawn: async function* (_bin, args, opts) {
        opts?.onLaunched?.();
        const id = basename(opts!.env!.CLAUDE_CONFIG_DIR!);
        launches.push(id);
        const requested = hooks.model;
        if (requested === null) expect(args).not.toContain("--model");
        else expect(args[args.indexOf("--model") + 1]).toBe(requested);
        const served =
          requested === null || ["default", "best"].includes(claudeModelBase(requested) ?? "")
            ? defaultFor(id)
            : requested;
        for (const frame of hooks.uncertain ? frames.slice(0, 1) : (hooks.response ?? frames))
          yield {
            type: "stdout" as const,
            line: JSON.stringify(
              frame.type === "result"
                ? {
                    ...frame,
                    ...(options.session?.initialStdin
                      ? {
                          user_message_uuids: [
                            JSON.parse(options.session.initialStdin.trim().split("\n").at(-1)!)
                              .uuid,
                          ],
                        }
                      : {}),
                    ...(!hooks.response && {
                      structured_output: {
                        work_report: { state: "completed", required_inputs: [] },
                      },
                    }),
                  }
                : frame,
            ).replaceAll(model, served),
          };
        yield { type: "exit" as const, code: hooks.uncertain ? 1 : 0, signal: null };
      },
    }),
  );
  adapter.models = async (spec) => {
    const resolution = defaultFor(spec?.credentialProfile?.profile_id);
    const row = { ...picker[0]!, resolved_model: resolution };
    return [row, { ...row, id: "best" }, picker[1]!];
  };
  // The scripted process seam has no OS child to settle.
  const runScopes: NonNullable<ConstructorParameters<typeof Orchestrator>[0]["runScopes"]> = {
    open: async () => ({ marker: mintRunScopeMarker() }),
    settle: async () => ({
      coverage: "tree_only",
      census: "unsupported",
      censusFailure: null,
      ended: [],
      survivors: [],
      unreadable: [],
      reusedGroups: [],
      settled: false,
      incomplete: false,
      completeness: "not_provable",
      completenessReason: "synthetic",
      restricted: false,
      durationMs: 0,
    }),
  };
  const execute = async (maxUsd?: number, pinned = true, authorized = true) => {
    const holder = buildRunOrchestrator({
      accounts: f.accounts,
      quotaStore: () => f.registry,
      delegationBudgetAuthority: undefined,
      p: {
        credentialProfileId: pinned ? "a" : null,
        creditApproval: authorized ? granted : undefined,
      } as Parameters<typeof buildRunOrchestrator>[0]["p"],
    });
    const engine = new Orchestrator({
      ...holder["deps"],
      registry: new Map([["claude", adapter]]),
      runScopes,
    });
    const repoRoot = noProjectRepoRoot();
    mkdirSync(repoRoot, { recursive: true });
    const result = await engine.run({
      repoRoot,
      mode: "ask",
      prompt: "Synthetic question",
      harnesses: ["claude"],
      ...(hooks.model === null ? {} : { models: { claude: hooks.model } }),
      authPreference: "subscription",
      credentialProfileId: pinned ? "a" : null,
      web: "off",
      review: false,
      processingPreference: "standard",
      paidBudget: maxUsd === undefined ? { kind: "unlimited" } : { kind: "finite", maxUsd },
    });
    return {
      result,
      get telemetry() {
        return RunTelemetry.parse(
          parse(readFileSync(join(result.runDir, "final", "telemetry.yaml"), "utf8")),
        );
      },
    };
  };
  return { f, execute, hooks, launches, trace, adapter, runScopes, granted };
}

it("keeps a Standard Claude Ask metered, reports unknown debit, and never spends at zero", async () => {
  const { execute, launches } = await runFixture();
  expect((await execute(0)).result.lifecycle).toBe("failed");
  expect((await execute(undefined, true, false)).result.lifecycle).toBe("failed");
  expect(launches).toEqual([]);
  const finite = await execute(1);
  expect(launches).toEqual(["a"]);
  expect(finite.result.facts).toMatchObject({ lifecycle: "failed", reason: "cost_unverifiable" });
  expect(finite.telemetry.attempts[0]).toMatchObject({
    processing_cost_basis: { kind: "paid_credits", debit: "unobserved" },
    usage_cost: { cashKnowledge: "unknown", valuationUsd: 0.12 },
    credit_admissions: [{ harness_id: "claude", profile_id: "a", client: "synthetic" }],
  });
  const success = await execute(undefined, false);
  expect(success.result.lifecycle, JSON.stringify(success.result.facts)).toBe("succeeded");
  expect(launches).toEqual(["a", "a"]);
});

it("uses the selected login's picker after pool exhaustion and keeps --model omitted", async () => {
  const { execute, hooks, adapter, launches } = await runFixture();
  hooks.model = null;
  adapter.models = async (spec) => (spec?.credentialProfile?.profile_id === "a" ? picker : []);
  expect((await execute(undefined, false, false)).result.lifecycle).toBe("failed");
  expect(launches).toEqual([]);
  const paid = await execute(undefined, false);
  expect(paid.result.lifecycle, JSON.stringify(paid.result.facts)).toBe("succeeded");
  expect(launches).toEqual(["a"]);
  expect(paid.telemetry.attempts[0]).toMatchObject({
    requested_model: null,
    observed_model: fable,
    processing_cost_basis: { kind: "paid_credits", debit: "unobserved" },
    credit_admissions: [{ harness_id: "claude", profile_id: "a" }],
  });
});

it.each([
  { previous: "cached", requested: "default" },
  { previous: "pending", requested: null },
])("ignores the old login's $previous picker for $requested", async ({ previous, requested }) => {
  const { f, execute, hooks, adapter, launches } = await runFixture(["a"]);
  hooks.model = requested;
  const identity = () => ({ path: join(f.root, "stub-claude"), ino: 1, size: 1, mtimeMs: 1 });
  const reads: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deps: ClaudeModelProbeDeps = {
    binaryIdentity: identity,
    binaryIdentityOnPath: identity,
    runCapture: async (_bin, _args, options) => {
      const id = basename(options!.env!.CLAUDE_CONFIG_DIR!);
      const file = join(f.root, "profiles", id, ".claude.json");
      const account = JSON.parse(readFileSync(file, "utf8"));
      const resolution = account.oauthAccount.accountUuid === "previous-user" ? model : fable;
      reads.push(id + "/" + resolution);
      if (previous === "pending" && resolution === model) await pending;
      const stdout = JSON.stringify({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: JSON.parse(options!.input!).request_id,
          response: { models: [{ value: "default", resolvedModel: resolution }] },
        },
      });
      return { code: 0, signal: null, stdout, stderr: "" };
    },
  };
  // The same managed directory can change hands without a daemon invalidation.
  f.writeLogin("a", "previous-user");
  const spec = { cwd: f.root, credentialProfile: f.profiles[0]! };
  const prior = probeClaudeModels(spec, deps);
  try {
    if (previous === "cached") await prior;
    else await vi.waitFor(() => expect(reads).toHaveLength(1));
    f.writeLogin("a");
    f.state.plan = "team";
    f.state.prepaid = null;
    f.state.now++;
    await f.registry.refresh();
    adapter.models = (query) => {
      const read = probeClaudeModels(query, deps);
      // Let even a caller that joined the old flight complete.
      setImmediate(release);
      return read;
    };
    // General quota is spent, but this Team seat has no proven Fable week.
    const refused = await execute();
    expect(reads).toEqual(["a/" + model, "a/" + fable]);
    expect(refused.result.lifecycle).toBe("failed");
    expect(launches).toEqual([]);
    // With only the Fable week spent, the pre-lease choice needs this
    // login's own resolution too. The old cached Sonnet would look free.
    const usage = f.state.usage.get("a")!;
    usage.five_hour = { utilization: 5 };
    usage.limits = [fableWeek(f.at)];
    f.state.now++;
    await f.registry.refresh();
    const paid = await execute();
    expect(paid.result.lifecycle, JSON.stringify(paid.result.facts)).toBe("succeeded");
    expect(paid.telemetry.attempts[0]?.credit_admissions).toMatchObject([{ profile_id: "a" }]);
    expect(launches).toEqual(["a"]);
    // Ordinary work keeps the shared picker and the original selector.
    const count = reads.length;
    usage.limits = [fableWeek(f.at, 25)];
    f.state.now++;
    await f.registry.refresh();
    const included = await execute();
    expect(included.result.lifecycle).toBe("succeeded");
    expect(included.telemetry.attempts.some((row) => row.credit_admissions?.length)).toBe(false);
    expect(launches).toEqual(["a", "a"]);
    expect(reads).toHaveLength(count);
  } finally {
    release();
    await prior;
    clearClaudeModelProbeCache();
  }
});

it.each([
  { reason: "no default", rows: [picker[1]!] },
  { reason: "hint only", rows: [{ ...picker[0]!, origin: "hint" as const }] },
  { reason: "no resolution", rows: [{ ...picker[0]!, resolved_model: null }] },
])("keeps an unresolved default ($reason) eligible only for included usage", async ({ rows }) => {
  const { f, execute, hooks, adapter, launches } = await runFixture(["a"]);
  hooks.model = null;
  adapter.models = async () => rows;
  const refused = await execute();
  expect(refused.result.lifecycle).toBe("failed");
  expect(launches).toEqual([]);
  expect(refused.telemetry.attempts.some((r) => r.credit_admissions?.length)).toBe(false);
  f.state.usage.get("a")!.five_hour = { utilization: 10 };
  f.state.now++;
  await f.registry.refresh();
  const ordinary = await execute();
  expect(ordinary.result.lifecycle).toBe("succeeded");
  expect(launches).toEqual(["a"]);
  expect(ordinary.telemetry.attempts.some((r) => r.credit_admissions?.length)).toBe(false);
});

it.each([
  { requested: "default", marked: "default" },
  { requested: null, marked: "default" },
  { requested: null, marked: fable },
])("blocks a late $marked substitution for $requested", async ({ requested, marked }) => {
  const { f, execute, hooks, launches, trace } = await runFixture(["a"]);
  hooks.model = requested;
  hooks.duringPersistence = async () =>
    f.accounts.observations.recordSubstitution({
      harness_id: "claude",
      profile_id: "a",
      requested_model: marked,
    });
  const refused = await execute();
  expect(refused.result.lifecycle).toBe("failed");
  expect(trace).toEqual(["persist"]);
  expect(launches).toEqual([]);
  expect(refused.telemetry.attempts.some((r) => r.credit_admissions?.length)).toBe(false);
});

it.each(["default", "best", "default[1m]", null])(
  "honors a refusal of %s recorded during persistence before the paid launch",
  async (requested) => {
    const { f, execute, hooks, launches, trace } = await runFixture(["a"]);
    hooks.model = requested;
    hooks.duringPersistence = async () => refuseModel(f, requested ?? "default");
    const refused = await execute();
    expect(refused.result.lifecycle).toBe("failed");
    expect(trace).toEqual(["persist"]);
    expect(launches).toEqual([]);
    expect(refused.telemetry.attempts.some((r) => r.credit_admissions?.length)).toBe(false);
  },
);

it("rechecks the entire Claude pool after writer persistence and before a session move", async () => {
  const { f, execute, hooks, launches, trace } = await runFixture();
  hooks.duringPersistence = async () => {
    f.state.now++;
    f.state.usage.get("b")!.five_hour = { utilization: 0 };
    await f.registry.refresh(target("b"));
  };
  const refused = await execute();
  expect(refused.result.lifecycle).toBe("failed");
  expect(trace).toEqual(["persist"]);
  expect(launches).toEqual([]);
  expect(refused.telemetry.attempts.every((row) => !row.credit_admissions?.length)).toBe(true);
  delete hooks.duringPersistence;
  const success = await execute(undefined, false);
  expect(success.result.lifecycle, JSON.stringify(success.result.facts)).toBe("succeeded");
  expect(launches).toEqual(["b"]);
});

it.each([false, true])("honors a weekly reserve added during persistence (pin=%s)", async (pin) => {
  const { f, execute, hooks, launches, trace } = await runFixture();
  hooks.duringPersistence = async () => {
    f.policy({ accounts: { a: { weekly_keep_percent: 20 } } });
  };
  expect((await execute(undefined, pin)).result.lifecycle).toBe("failed");
  expect(trace).toEqual(["persist"]);
  expect(launches).toEqual([]);
});

it.each(["fable[1m]", "default", "default[1m]", "best", null])(
  "uses a reserve's included Team Fable week before credits for %s",
  async (requested) => {
    const { f, execute, hooks, launches } = await runFixture();
    f.state.plan = "team";
    f.state.prepaid = null;
    f.policy({ accounts: { b: { role: "reserve" } } });
    for (const [id, usage] of f.state.usage) {
      usage.five_hour = { utilization: 5 };
      usage.limits = [fableWeek(f.at, id === "a" ? 100 : 25)];
    }
    f.state.now++;
    await f.registry.refresh();
    hooks.model = requested;
    expect((await execute()).result.lifecycle).toBe("failed");
    expect(launches).toEqual([]);
    const ordinary = await execute(undefined, false);
    expect(ordinary.result.lifecycle).toBe("succeeded");
    expect(launches).toEqual(["b"]);
    expect(ordinary.telemetry.attempts.some((r) => r.credit_admissions?.length)).toBe(false);
  },
);

it("does not use A's default resolution as evidence that B's own default is spent", async () => {
  const { f, execute, hooks, launches } = await runFixture();
  hooks.otherDefault = model;
  for (const usage of f.state.usage.values()) {
    usage.five_hour = { utilization: 5 };
    usage.limits = [fableWeek(f.at)];
  }
  f.state.now++;
  await f.registry.refresh();
  hooks.model = "default";
  expect.soft((await execute()).result.lifecycle).toBe("failed");
  expect.soft(launches).toEqual([]);
  const ordinary = await execute(undefined, false);
  expect(ordinary.result.lifecycle).toBe("succeeded");
  expect(launches).toEqual(["b"]);
  expect(ordinary.telemetry.attempts.some((r) => r.credit_admissions?.length)).toBe(false);
  hooks.model = fable;
  const paid = await execute(undefined, false);
  expect(paid.result.lifecycle).toBe("succeeded");
  expect(paid.telemetry.attempts[0]?.credit_admissions).toMatchObject([{ profile_id: "a" }]);
  expect(launches).toEqual(["b", "a"]);
});

it("uses the freshly polled payer when both have grants and the spent sibling is paced", async () => {
  const { f, execute, granted, launches } = await runFixture();
  const catalog = () => f.services.accountCredits({ client: granted.client, model });
  const both = await f.services.updateAccountCredits(patch((await catalog()).accounts[1]!, true));
  granted.revisions.push(both.accounts[1]!.revision!);
  expect(both.accounts.map((row) => row.eligible)).toEqual([true, true]);

  // Identical usage figures from another primary poll renew only B's proof.
  f.state.paced.add("a");
  f.state.now += 300001;
  vi.setSystemTime(f.state.now);
  try {
    await f.registry.refresh();
    expect((await catalog()).accounts.map((row) => row.eligible)).toEqual([false, true]);
    const paid = await execute(undefined, false);
    expect(paid.result.lifecycle).toBe("succeeded");
    expect(paid.telemetry.attempts[0]?.credit_admissions).toMatchObject([{ profile_id: "b" }]);
    expect(launches).toEqual(["b"]);
  } finally {
    vi.useRealTimers();
  }
});

it("does not retry an uncertain Claude credit launch", async () => {
  const { execute, hooks, launches } = await runFixture();
  hooks.uncertain = true;
  expect((await execute()).result.lifecycle).toBe("failed");
  expect(launches).toEqual(["a"]);
});

const failedResult = {
  type: "result",
  subtype: "success",
  is_error: true,
  terminal_reason: "api_error",
};
it.each([
  ["HTTP 402", { ...failedResult, api_error_status: 402 }],
  ["billing_error", { ...failedResult, api_error_status: 400, api_error_code: "billing_error" }],
  ["retry", { type: "system", subtype: "api_retry", error: "billing_error" }],
  [
    "overage",
    { type: "rate_limit_event", rate_limit_info: { status: "allowed", overageStatus: "rejected" } },
  ],
] as const)("%s refusal on raw text or Ask blocks the next paid launch", async (_, denial) => {
  const { f, execute, hooks, launches } = await runFixture();
  const response = [frames[0]!, denial, ...(denial.type === "result" ? [] : frames.slice(1))];
  const evidence = bindModelAccountEvidence({
    harnessId: "claude",
    profileId: "a",
    model,
    unusable: f.accounts.unusable,
    quota: () => f.registry,
  });
  const result = mapClaudeRun({
    request: ModelCallRequest.parse({
      source: "claude",
      model,
      account: pin,
      messages: [{ role: "user", content: "hello" }],
    }),
    context: { onRateLimits: evidence.rateLimits },
    route: { source: "claude", credentialProfileId: "a", accountFingerprint: null, model },
    appliedOptions: {},
    exit: {
      code: denial.type === "result" ? 1 : 0,
      signal: null,
      stdout: Buffer.from(response.map((frame) => JSON.stringify(frame)).join("\n") + "\n"),
      stderr: "",
      stdoutEnded: true,
    },
    toolReply: false,
    nowMs: f.at,
    responseIdentity: "fixture",
    resolutions: undefined,
    cancelled: false,
  });
  evidence.observe(
    result.problem,
    result.usage,
    result.route.model,
    result.outcome === "failed",
    true,
  );
  evidence.finish();
  const blocked = { enabled: true, eligible: false, reason: "provider_spending_blocked" };
  expect.soft(await f.row(), "raw").toMatchObject(blocked);
  await execute();
  expect.soft(launches, "after raw").toEqual([]);
  f.state.now++;
  await f.registry.refresh();
  expect((await f.row()).eligible).toBe(true);
  hooks.response = response;
  await execute();
  expect.soft(await f.row(), "Ask").toMatchObject(blocked);
  delete hooks.response;
  await execute();
  expect(launches).toEqual(["a"]);
});

it.each([
  ["fable[1m]", "max"],
  ["default", "max"],
  [fable, "team"],
  ["default", "team"],
  [null, "team"],
])(
  "admits a %s request only against its own dated included Fable week on %s",
  async (requested, plan) => {
    const { f, execute, hooks, launches } = await runFixture(plan === "team" ? ["a"] : undefined);
    f.state.plan = plan;
    if (plan === "team") f.state.prepaid = null;
    const usage = f.state.usage.get("a")!;
    usage.five_hour = { utilization: 25 };
    usage.limits = [fableWeek(f.at)];
    f.state.now++;
    await f.registry.refresh(target("a"));
    hooks.model = requested;
    expect((await execute(undefined, true, false)).result.lifecycle).toBe("failed");
    expect(launches).toEqual([]);
    const paid = await execute();
    expect(paid.result.lifecycle, JSON.stringify(paid.result.facts)).toBe("succeeded");
    expect(paid.telemetry.attempts[0]?.credit_admissions).toMatchObject([
      { profile_id: "a", harness_id: "claude" },
    ]);
    expect(launches).toEqual(["a"]);
  },
);

it("refuses a changed login generation even after another valid poll of the same payer", async () => {
  const { f, execute, hooks, launches } = await runFixture();
  hooks.duringPersistence = async () => {
    f.accounts.credentials.noteCredentialChange({ harnessId: "claude", profileId: "a" });
    f.state.now++;
    await f.registry.refresh(target("a"));
  };
  expect((await execute()).result.lifecycle).toBe("failed");
  expect(launches).toEqual([]);
});

it("runs a daemon thread turn on its approved login without lending that approval to the next turn", async () => {
  const { f, adapter, runScopes, granted, launches } = await runFixture();
  const registry = vi
    .spyOn(registryModule, "buildRegistry")
    .mockReturnValue(new Map([["claude", adapter]]));
  const scope = vi
    .spyOn(scopes, "daemonRunScopeIndex")
    .mockReturnValue(runScopes as ReturnType<typeof scopes.daemonRunScopeIndex>);
  const threadId = "t-claude";
  const bindTurnRun = vi.fn();
  const runner = createDaemonAgentRunner({
    accounts: f.accounts,
    quotaStore: () => f.registry,
    threads: {
      getThread: () => ({
        id: threadId,
        workspace: { mode: "in_place" },
        credential_profile_id: "a",
        run_ids: [],
      }),
      assertKnownIds: () => ({ threadId }),
      createTurn: () => ({ id: "t-1" }),
      bindTurnRun,
      turnsFor: () => [],
      sessionsForThread: () => [],
      laneCheckpointsForThread: () => [],
      resumeMap: () => ({}),
      recordRunEvent: () => {},
      recordSession: () => {},
      setTurnContinuity: () => {},
    } as never,
    commands: { getByRunId: () => undefined, select: () => [] },
    interactions: { register: () => () => {} } as never,
    liveInputs: new LiveInputRegistry({ pendingForRun: () => [] }),
    resources: () => ({ resolve: () => [] }) as never,
    bus: { publish: () => {} } as never,
    delegationBudgetAuthority: undefined as never,
  });
  const send = async (approve: boolean) =>
    (await runner(
      {
        mode: "ask",
        scope: { kind: "none" },
        prompt: "A turn",
        threadId,
        harnesses: ["claude"],
        models: { claude: model },
        authPreference: "subscription",
        paidBudget: { kind: "unlimited" },
        ...(approve ? { creditApproval: granted } : {}),
      },
      { jobId: randomUUID(), signal: new AbortController().signal, onRunStart: () => {} },
    )) as Awaited<ReturnType<Orchestrator["run"]>>;
  try {
    const paid = await send(true);
    if (paid.lifecycle !== "succeeded")
      throw new Error(readFileSync(join(paid.runDir, "final", "failure.yaml"), "utf8"));
    expect(bindTurnRun).toHaveBeenCalledWith("t-1", paid.runId);
    const receipt = RunTelemetry.parse(
      parse(readFileSync(join(paid.runDir, "final", "telemetry.yaml"), "utf8")),
    );
    expect(receipt.attempts[0]?.credit_admissions).toMatchObject([
      { harness_id: "claude", profile_id: "a" },
    ]);
    expect((await send(false)).lifecycle).toBe("failed");
    expect(launches).toEqual(["a"]);
  } finally {
    scope.mockRestore();
    registry.mockRestore();
  }
});
