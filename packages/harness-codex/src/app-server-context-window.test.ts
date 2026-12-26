import {
  CONTINUITY_IDENTITY_MISMATCH_CODE,
  WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE,
  type spawnProcess,
} from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { describe, expect, it } from "vitest";
import type { JsonObject } from "./app-server-protocol.js";
import { runCodexAppServer } from "./app-server-run.js";

const BASE = { model: "current", model_provider: null, model_context_window: null };
const ROW = { slug: "current", context_window: 272_000, max_context_window: 872_000 };
const WIN = { requested_tokens: 872_000, observed_tokens: 828_400 };
const PROOF_LIMIT = { pgid: 313, reason: WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE };
const CATALOG_LIMIT = 4 * 1024 * 1024;

function matchingCatalogFrames(bytes: number): string[] {
  const row = (slug: string, description: string) => JSON.stringify({ ...ROW, slug, description });
  const prefix = [
    '{"models":[',
    `${JSON.stringify(ROW)},`,
    `${row("other", "é".repeat(CATALOG_LIMIT / 4))},`,
  ];
  const fixedBytes = Buffer.byteLength([...prefix, row("padding", ""), "]}"].join("\n")) + 1;
  return [...prefix, row("padding", "x".repeat(bytes - fixedBytes)), "]}"];
}

function usage(
  threadId: string | undefined,
  turnId: string | undefined,
  modelContextWindow: unknown,
) {
  return {
    method: "thread/tokenUsage/updated",
    params: {
      threadId,
      turnId,
      tokenUsage: { modelContextWindow, last: { inputTokens: 5 } },
    },
  };
}

async function runFixture(
  options: {
    config?: JsonObject | null;
    models?: JsonObject[];
    catalogFails?: boolean;
    catalogLines?: string[];
    stopAt?: "config" | "catalog" | "usage";
    catalogCleanup?:
      | "survivor-event"
      | "survivor-callback"
      | "proof-event"
      | "proof-callback"
      | "permission-denied";
    serverProofLimitation?: boolean;
    serverSurvivors?: readonly number[];
    approval?: boolean;
    written?: boolean;
    disconnect?: boolean;
    omitTurnReplyId?: boolean;
    nextTurn?: "known" | "unknown";
    implicitStartThread?: boolean;
    savedProvider?: string;
    defaultModels?: JsonObject[];
    modelCursor?: string;
    model?: string;
    resume?: boolean;
    wrongResumeId?: boolean;
    legacyDisconnect?: boolean;
    managed?: false | "default";
    observed?: unknown;
    /** A resumed thread's earlier turn starts and reports usage after dispatch, before the reply. */
    inflight?: boolean;
    /** This run's own turn starts and reports usage before the reply names it. */
    earlyOwn?: boolean;
    refuseTurn?: boolean;
  } = {},
) {
  const calls: JsonObject[] = [];
  const launches: JsonObject[] = [];
  const readEnd: (boolean | undefined)[] = [];
  const stop = new AbortController();
  let catalogAborted: boolean | undefined;
  const spawn: typeof spawnProcess = async function* (bin, args, opts = {}) {
    launches.push(
      structuredClone({ bin, args, cwd: opts.cwd, env: opts.env, inheritEnv: opts.inheritEnv }),
    );
    readEnd.push(opts.allowUnconfirmedReadEnd);
    if (args.includes("debug")) {
      if (options.stopAt === "catalog") stop.abort();
      const report = options.catalogCleanup;
      const evidence = report?.startsWith("survivor")
        ? { rootPid: 314, survivors: [314], unresolved: [] }
        : {
            rootPid: 313,
            survivors: [],
            unresolved:
              report === "permission-denied"
                ? [{ pgid: 313, reason: "permission_denied" }]
                : [PROOF_LIMIT],
          };
      if (report?.endsWith("callback")) {
        opts.onTerminationUnconfirmed?.(evidence);
        throw new Error("synthetic catalog stdout frame exceeded its size limit");
      }
      for (const line of options.catalogLines ?? [
        JSON.stringify({ models: options.models ?? [ROW] }),
      ])
        yield { type: "stdout", line };
      // A clean exit is still possible after the reader crosses its own aggregate limit.
      catalogAborted = opts.abortSignal?.aborted;
      if (report !== "survivor-event" && report !== "permission-denied")
        yield { type: "exit", code: options.catalogFails || report ? 1 : 0, signal: null };
      if (report) yield { type: "termination_unconfirmed", ...evidence };
      return;
    }
    const queue: string[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let closedNormally = false;
    const serverEvidence = {
      rootPid: 211,
      survivors: [...(options.serverSurvivors ?? [])],
      unresolved: options.serverProofLimitation ? [{ ...PROOF_LIMIT, pgid: 211 }] : [],
    };
    const push = (value: JsonObject) => {
      queue.push(JSON.stringify(value));
      wake?.();
    };
    const startSuccessor = () => {
      push({
        method: "turn/started",
        params: {
          ...(options.implicitStartThread ? {} : { threadId: "root" }),
          turn: { id: "goal" },
        },
      });
      push(usage("root", "turn", 999_999));
      push(usage("child", "goal", 999_999));
      push(usage(undefined, "goal", 999_999));
      if (options.nextTurn === "known") push(usage("root", "goal", 812_000));
      push({
        method: "turn/completed",
        params: {
          threadId: "root",
          turn: { id: "goal", status: options.stopAt === "usage" ? "interrupted" : "completed" },
        },
      });
    };
    const bound = setTimeout(() => {
      ended = true;
      wake?.();
    }, 2_000);
    const write = (line: string) => {
      const call = JSON.parse(line) as JsonObject;
      calls.push(call);
      const respond = (result: JsonObject) => push({ id: call["id"], result });
      switch (call["method"]) {
        case "initialize":
          respond({ userAgent: "codex/0.169.0" });
          break;
        case "config/read":
          if (options.stopAt === "config") stop.abort();
          else if (options.config === null)
            push({ id: call["id"], error: { code: -32601, message: "unknown method" } });
          else respond({ config: { ...BASE, ...options.config } });
          break;
        case "model/list":
          respond({ data: options.defaultModels ?? [], nextCursor: options.modelCursor ?? null });
          break;
        case "thread/start":
        case "thread/resume":
          if (options.legacyDisconnect) {
            ended = true;
            wake?.();
          } else respond({ thread: { id: options.wrongResumeId ? "wrong-thread" : "root" } });
          if (options.wrongResumeId) push(usage("wrong-thread", "turn", 999_999));
          if (options.resume && !options.wrongResumeId)
            push({
              method: "turn/started",
              params: { threadId: "root", turn: { id: "previous" } },
            });
          break;
        case "turn/start": {
          if (options.approval) {
            push({
              id: "approval-1",
              method: "item/fileChange/requestApproval",
              params: { threadId: "root", turnId: "turn", itemId: "patch-1" },
            });
            break;
          }
          // A child, old or unattributed update cannot establish the receipt.
          push(usage("child", "turn", 876_000));
          push(usage("root", "previous", 877_000));
          push(usage(undefined, "turn", 878_000));
          push(usage("root", undefined, 879_000));
          push(usage("root", "turn", "880000"));
          if (options.inflight) {
            push({
              method: "turn/started",
              params: { threadId: "root", turn: { id: "inflight" } },
            });
            push(usage("root", "inflight", 870_000));
          }
          const own = () => {
            push({ method: "turn/started", params: { threadId: "root", turn: { id: "turn" } } });
            push(
              usage("root", "turn", options.observed === undefined ? 828_400 : options.observed),
            );
          };
          if (options.earlyOwn) own();
          if (options.refuseTurn) {
            push({ id: call["id"], error: { code: -32600, message: "turn refused" } });
            break;
          }
          respond({ turn: options.omitTurnReplyId ? {} : { id: "turn" } });
          if (!options.earlyOwn) own();
          push(usage("root", "previous", 881_000));
          push(usage("root", "turn", 0));
          if (options.disconnect) {
            ended = true;
            break;
          }
          if (options.stopAt === "usage") break;
          push({
            method: "item/completed",
            params: {
              threadId: "root",
              turnId: "turn",
              item: { type: "agentMessage", id: "message", text: "answer" },
            },
          });
          push({
            method: "turn/completed",
            params: { threadId: "root", turn: { id: "turn", status: "completed" } },
          });
          if (options.nextTurn) startSuccessor();
          break;
        }
        case "thread/read":
          respond({
            thread: {
              id: "root",
              modelProvider: options.savedProvider ?? "openai",
              status: { type: "idle" },
            },
          });
          break;
        case "turn/interrupt":
          respond({});
          if (
            options.stopAt === "usage" &&
            options.nextTurn &&
            (call["params"] as JsonObject)["turnId"] === "turn"
          )
            startSuccessor();
          break;
        case "thread/goal/get":
          respond({ goal: null });
          break;
        case "thread/backgroundTerminals/list":
          respond({ terminals: [] });
          break;
      }
    };
    opts.onSpawn?.({
      closed: Promise.resolve(),
      write,
      ...(options.written === undefined
        ? {}
        : {
            async send(line: string) {
              const call = JSON.parse(line) as JsonObject;
              if (call["method"] === "thread/start" || call["method"] === "thread/resume") {
                calls.push(call);
                ended = true;
                wake?.();
                if (!options.written) return { outcome: "not_written", reason: "failed" } as const;
              } else write(line);
              return { outcome: "written" } as const;
            },
          }),
      end() {
        ended = true;
        wake?.();
      },
    });
    try {
      while (!ended || queue.length) {
        const line = queue.shift();
        if (line !== undefined) yield { type: "stdout", line };
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
      }
      closedNormally = true;
      yield { type: "exit", code: 0, signal: null };
      if (options.serverProofLimitation || options.serverSurvivors)
        yield { type: "termination_unconfirmed", ...serverEvidence };
    } finally {
      clearTimeout(bound);
      if (!closedNormally && (options.serverProofLimitation || options.serverSurvivors))
        opts.onTerminationUnconfirmed?.(serverEvidence);
    }
  };
  const spec = HarnessRunSpec.parse({
    session_id: "test-window",
    intent: "implement",
    prompt: "work",
    cwd: process.cwd(),
    access: "readonly",
    model_hint: options.model,
    resume_session_id: options.resume ? "root" : undefined,
    env_inheritance: "clean",
    credential_profile:
      options.managed !== undefined
        ? undefined
        : {
            profile_id: "fake-native",
            harness_id: "codex",
            display_name: "Synthetic Codex login",
            credential_kind: "config_dir_login",
            isolation_locator: "/synthetic-native",
          },
  });
  spec.extra["abortSignal"] = stop.signal;
  const events: HarnessEvent[] = [];
  for await (const event of runCodexAppServer({
    bin: process.execPath,
    args: ["-c", "cli_auth_credentials_store=file"],
    spec,
    env: { CODEX_HOME: "/synthetic-native" },
    managedSubscription: options.managed !== false,
    spawn,
    effort: "high",
  })) {
    events.push(HarnessEvent.parse(event));
    if (
      options.stopAt === "usage" &&
      event.type === "status" &&
      event.native_context_window?.observed_tokens
    )
      stop.abort();
  }
  // The adapter catches discovery failures, so check both process options after the run.
  expect(readEnd).toEqual(launches.length === 1 ? [undefined] : [undefined, true]);
  const thread = calls.find(
    ({ method }) => method === "thread/start" || method === "thread/resume",
  );
  return {
    launches,
    calls,
    thread,
    events,
    catalogAborted,
    completed: events.find(({ type }) => type === "completed")!,
  };
}

describe("managed native Codex context window", () => {
  it("sends the exact catalog maximum over thread/start and observes a different usable size", async () => {
    const { launches, calls, thread, completed } = await runFixture({
      model: "current",
      config: { model: "default", chatgpt_base_url: "https://example.test/" },
    });
    expect(launches).toHaveLength(2);
    const { args, ...native } = launches[0]!;
    const launchArgs = (args as string[]).slice(0, -2);
    expect(launches[1]).toEqual({ ...native, args: [...launchArgs, "debug", "models"] });
    expect(thread?.method).toBe("thread/start");
    expect(calls.find(({ method }) => method === "config/read")?.["params"]).toEqual({
      cwd: process.cwd(),
      includeLayers: false,
    });
    expect(thread?.["params"]).toMatchObject({
      model: "current",
      config: {
        model_context_window: 872_000,
        model_reasoning_effort: "high",
        project_doc_fallback_filenames: ["CLAUDE.md"],
      },
    });
    expect((thread?.["params"] as JsonObject)["config"]).not.toHaveProperty(
      "model_auto_compact_token_limit",
    );
    expect(completed.native_context_window).toEqual(WIN);
  });

  it("supports an explicit-model resume without changing its thread identity or auto-compact choice", async () => {
    const { thread, completed, events } = await runFixture({
      resume: true,
      model: "current",
      config: { model_auto_compact_token_limit: 99_000 },
    });
    expect(thread).toMatchObject({
      method: "thread/resume",
      params: { threadId: "root", config: { model_context_window: 872_000 } },
    });
    expect((thread?.["params"] as JsonObject)["config"]).not.toHaveProperty(
      "model_auto_compact_token_limit",
    );
    expect(completed.native_context_window).toEqual(WIN);
    expect(
      events
        .filter(({ type, native_context_window }) => type === "status" && native_context_window)
        .map(({ native_context_window }) => native_context_window?.observed_tokens),
    ).toEqual([828_400]);
  });

  it.each([
    ["explicit window", { config: { model_context_window: 64_000 } }, false, "explicit_window"],
    ["unknown window setting", { config: { model_context_window: undefined } }, false],
    ["custom provider", { config: { model_provider: "elsewhere" } }, false],
    ["custom catalog", { config: { model_catalog_json: "custom.json" } }, false],
    [
      "custom catalog on the default OpenAI provider",
      {
        config: {
          model_providers: { openai: { model_catalog_url: "https://example.test/models" } },
        },
      },
      false,
    ],
    [
      "custom catalog on the explicitly selected OpenAI provider",
      {
        config: {
          model_provider: "openai",
          model_providers: { openai: { model_catalog_url: "https://example.test/models" } },
        },
      },
      false,
    ],
    [
      "legacy selected profile supplies a different model",
      { config: { profile: "selected", profiles: { selected: { model: "small" } } } },
      false,
    ],
    [
      "legacy selected profile can override provider settings even with an explicit model hint",
      {
        model: "current",
        config: {
          profile: "selected",
          profiles: {
            selected: {
              model_provider: "custom",
              model_catalog_json: "custom.json",
            },
          },
        },
      },
      false,
    ],
    ["unsupported config RPC", { config: null }, false],
    ["model-less resume", { resume: true }, false],
    ["unmanaged home", { managed: false }, false],
    ["saved custom provider", { resume: true, model: "current", savedProvider: "custom" }, false],
    ["saved unknown provider", { resume: true, model: "current", savedProvider: "" }, false],
    [
      "paged default",
      {
        config: { model: null },
        defaultModels: [{ model: "current", isDefault: true }],
        modelCursor: "next",
      },
      false,
    ],
    [
      "two defaults",
      {
        config: { model: null },
        defaultModels: [
          { model: "current", isDefault: true },
          { model: "other", isDefault: true },
        ],
      },
      false,
    ],
    ["bad catalog JSON", { catalogLines: ["[broken"] }, true],
    ["catalog from other model", { models: [{ ...ROW, slug: "different" }] }, true],
    ["ambiguous model", { models: [ROW, ROW] }, true],
    [
      "missing maximum",
      { models: [{ ...ROW, max_context_window: null }] },
      true,
      "no_longer_window",
    ],
    [
      "unextended model",
      { models: [{ ...ROW, max_context_window: ROW.context_window }] },
      true,
      "no_longer_window",
    ],
    ["unreadable maximum", { models: [{ ...ROW, max_context_window: "872000" }] }, true],
    ["failed catalog process", { catalogFails: true }, true],
  ] as const)("keeps native defaults: %s", async (_label, raw, probed, reason?: string) => {
    const options = raw as Parameters<typeof runFixture>[0];
    const { launches, thread, completed } = await runFixture({ ...options, observed: null });
    expect(launches).toHaveLength(probed ? 2 : 1);
    expect((thread?.["params"] as JsonObject)["config"]).not.toHaveProperty("model_context_window");
    expect(completed.native_context_window).toEqual({
      requested_tokens: null,
      observed_tokens: null,
    });
    expect(completed.native_context_window_default_reason).toBe(reason ?? "not_established");
  });

  it("carries the reason beside every receipt of the run", async () => {
    const { events } = await runFixture({ config: { model_context_window: 64_000 } });
    const receipts = events.filter(({ native_context_window }) => native_context_window);
    expect(receipts.map(({ type }) => type)).toEqual(["started", "status", "completed"]);
    for (const event of receipts)
      expect(event.native_context_window_default_reason).toBe("explicit_window");
  });

  it.each([-1, 1])("honors the aggregate catalog byte limit (offset %i)", async (delta) => {
    const bytes = CATALOG_LIMIT + delta;
    const catalogLines = matchingCatalogFrames(bytes);
    expect(catalogLines.every((line) => Buffer.byteLength(line) < CATALOG_LIMIT)).toBe(true);
    const json = catalogLines.join("\n");
    expect(Buffer.byteLength(json) + 1).toBe(bytes);
    expect(JSON.parse(json).models[0]).toEqual(ROW);

    const { catalogAborted, thread, completed } = await runFixture({
      catalogLines,
      observed: null,
    });
    expect(catalogAborted).toBe(delta > 0);
    const config = (thread?.["params"] as JsonObject)["config"];
    if (delta > 0) expect(config).not.toHaveProperty("model_context_window");
    else expect(config).toHaveProperty("model_context_window", WIN.requested_tokens);
    expect(completed.native_context_window).toEqual({
      requested_tokens: delta < 0 ? WIN.requested_tokens : null,
      observed_tokens: null,
    });
  });

  it.each([
    ["after the reply", false],
    ["before the reply", true],
  ] as const)(
    "keeps a resumed predecessor's in-flight usage out of this run's window; own frames %s count",
    async (_label, earlyOwn) => {
      const { completed, events } = await runFixture({
        resume: true,
        model: "current",
        inflight: true,
        earlyOwn,
      });
      expect(
        events
          .filter(({ type, native_context_window }) => type === "status" && native_context_window)
          .map(({ native_context_window }) => native_context_window?.observed_tokens),
      ).toEqual([828_400]);
      expect(completed.native_context_window).toEqual(WIN);
    },
  );

  it.each([false, true])(
    "a resumed turn the reply does not name keeps the window unknown, the launch unchanged (in-flight predecessor: %s)",
    async (inflight) => {
      const { completed, events } = await runFixture({
        resume: true,
        model: "current",
        inflight,
        omitTurnReplyId: true,
      });
      // Legacy launch, unchanged: the first root turn/started names the started
      // event, here a replayed predecessor turn, so it proves no ownership.
      expect(events.find(({ type }) => type === "started")?.payload).toMatchObject({
        native_turn_id: "previous",
      });
      expect(
        events.filter(({ native_context_window }) => native_context_window?.observed_tokens),
      ).toEqual([]);
      expect(completed.native_context_window).toEqual({
        requested_tokens: WIN.requested_tokens,
        observed_tokens: null,
      });
    },
  );

  it.each([false, true])(
    "observes nothing when this run's turn/start is refused (own early frames: %s)",
    async (earlyOwn) => {
      const { completed, events } = await runFixture({
        resume: true,
        model: "current",
        inflight: true,
        earlyOwn,
        refuseTurn: true,
      });
      expect(events.some(({ type }) => type === "error")).toBe(true);
      expect(
        events.filter(({ native_context_window }) => native_context_window?.observed_tokens),
      ).toEqual([]);
      expect(completed.native_context_window).toEqual({
        requested_tokens: WIN.requested_tokens,
        observed_tokens: null,
      });
    },
  );

  it("reports the request with unknown observation when no current root update carries a number", async () => {
    const { completed } = await runFixture({ observed: null });
    expect(completed.native_context_window).toEqual({
      requested_tokens: 872_000,
      observed_tokens: null,
    });
  });

  it("uses the effective config model on a fresh start without sending a model hint", async () => {
    const { thread, completed } = await runFixture();
    expect(thread?.["params"]).toMatchObject({ model: null });
    expect(completed.native_context_window).toEqual(WIN);
  });

  it("uses the engine-owned default store and a single native default without changing the model parameter", async () => {
    const { calls, thread, completed } = await runFixture({
      managed: "default",
      config: { model: null },
      defaultModels: [{ id: "not-the-slug", model: "current", isDefault: true }],
      omitTurnReplyId: true,
    });
    expect(calls.some(({ method }) => method === "model/list")).toBe(true);
    expect(thread?.["params"]).toMatchObject({ model: null });
    expect(completed.native_context_window).toEqual(WIN);
  });

  it("uses the OpenAI catalog when other providers and unselected legacy profiles have custom catalogs", async () => {
    const { launches, thread, completed } = await runFixture({
      config: {
        model_provider: "openai",
        profile: null,
        profiles: { unused: { model: "small", model_catalog_json: "custom.json" } },
        model_providers: {
          openai: {},
          custom: { model_catalog_url: "https://example.test/models" },
        },
      },
    });
    expect(launches).toHaveLength(2);
    expect(thread?.["params"]).toMatchObject({
      model: null,
      config: { model_context_window: 872_000 },
    });
    expect(completed.native_context_window).toEqual(WIN);
  });

  it.each(["config", "catalog"] as const)(
    "cancels without thread or turn dispatch during %s discovery",
    async (stopAt) => {
      const { calls, completed, events } = await runFixture({ stopAt });
      expect(calls.map(({ method }) => method)).not.toContain("thread/start");
      expect(calls.map(({ method }) => method)).not.toContain("turn/start");
      expect(completed.payload?.["code"]).toBe("user_cancelled");
      expect(events.some(({ type }) => type === "error")).toBe(false);
      expect(completed.native_context_window).toEqual({
        requested_tokens: null,
        observed_tokens: null,
      });
    },
  );

  it.each(["survivor-event", "survivor-callback"] as const)(
    "does not dispatch while catalog termination is unconfirmed (%s)",
    async (catalogCleanup) => {
      const { thread, completed, events } = await runFixture({ catalogCleanup });
      expect(thread).toBeUndefined();
      expect(completed.aborted).not.toBe(true);
      expect(events.find(({ type }) => type === "error")?.error).toBe(
        "Codex did not dispatch the thread",
      );
      expect(completed.payload).toMatchObject({
        code: "codex_control_loss",
        termination_unconfirmed: { survivors: [314] },
      });
    },
  );

  it.each(["proof-event", "proof-callback"] as const)(
    "discloses catalog-only proof limitation and continues on defaults (%s)",
    async (catalogCleanup) => {
      const { calls, thread, completed, events } = await runFixture({ catalogCleanup });
      expect((thread?.["params"] as JsonObject)["config"]).not.toHaveProperty(
        "model_context_window",
      );
      expect(calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
      expect(events.some(({ type, final }) => type === "message" && final)).toBe(true);
      expect(events.some(({ type }) => type === "error")).toBe(false);
      expect(completed.native_context_window).toEqual({
        requested_tokens: null,
        observed_tokens: 828_400,
      });
      expect(completed.payload?.["termination_unconfirmed"]).toEqual({
        survivors: [],
        unresolved: [PROOF_LIMIT],
      });
    },
  );

  it("does not start a turn when the catalog's direct group is unreadable and has not closed", async () => {
    const { calls, thread, completed, events } = await runFixture({
      catalogCleanup: "permission-denied",
    });
    expect(thread).toBeUndefined();
    expect(calls.some(({ method }) => method === "turn/start")).toBe(false);
    for (const event of [events.find(({ type }) => type === "error"), completed]) {
      expect(event?.payload).toMatchObject({
        code: "codex_control_loss",
        termination_unconfirmed: {
          survivors: [],
          unresolved: [{ pgid: 313, reason: "permission_denied" }],
        },
      });
    }
  });

  it.each(["proof-event", "survivor-callback"] as const)(
    "preserves both process reports and does not claim a confirmed Stop (%s)",
    async (catalogCleanup) => {
      const { thread, completed, events } = await runFixture({
        stopAt: "catalog",
        catalogCleanup,
        serverProofLimitation: true,
      });
      expect(thread).toBeUndefined();
      expect(events.some(({ type }) => type === "error")).toBe(true);
      expect(completed).toMatchObject({ aborted: true, payload: { code: "codex_control_loss" } });
      expect(completed.payload?.["termination_unconfirmed"]).toEqual({
        survivors: catalogCleanup === "proof-event" ? [] : [314],
        unresolved: [
          { ...PROOF_LIMIT, pgid: 211 },
          ...(catalogCleanup === "proof-event" ? [PROOF_LIMIT] : []),
        ],
      });
    },
  );

  it.each([
    { name: "catalog proof limit only", catalogCleanup: "proof-event", unresolved: [PROOF_LIMIT] },
    {
      name: "server proof limit only",
      managed: false,
      serverProofLimitation: true,
      unresolved: [{ ...PROOF_LIMIT, pgid: 211 }],
    },
    {
      name: "both proof limits",
      catalogCleanup: "proof-event",
      serverProofLimitation: true,
      unresolved: [{ ...PROOF_LIMIT, pgid: 211 }, PROOF_LIMIT],
    },
    { name: "server survivor", managed: false, serverSurvivors: [211], unresolved: [] },
  ] as const)(
    "distinguishes an approval refusal from loss of server control ($name)",
    async ({ unresolved, ...fixture }) => {
      const survivors = "serverSurvivors" in fixture ? (fixture.serverSurvivors ?? []) : [];
      const { calls, completed, events } = await runFixture({ ...fixture, approval: true });
      expect(calls).toContainEqual({ id: "approval-1", result: { decision: "decline" } });
      const code = survivors.length ? "codex_control_loss" : "codex_approval_required";
      for (const event of [events.find(({ type }) => type === "error"), completed]) {
        expect(event?.payload).toMatchObject({
          code,
          termination_unconfirmed: { survivors, unresolved },
        });
      }
    },
  );

  it("keeps Stop unconfirmed even when the only evidence is the catalog proof limitation", async () => {
    const { thread, completed, events } = await runFixture({
      stopAt: "catalog",
      catalogCleanup: "proof-event",
    });
    expect(thread).toBeUndefined();
    expect(events.find(({ type }) => type === "error")?.payload?.["code"]).toBe(
      "codex_control_loss",
    );
    expect(completed).toMatchObject({
      aborted: true,
      payload: {
        code: "codex_control_loss",
        termination_unconfirmed: { survivors: [], unresolved: [PROOF_LIMIT] },
      },
    });
  });

  it.each([
    ["known", false],
    ["unknown", false],
    ["known", true],
    ["unknown", true],
  ] as const)(
    "tracks the next native goal turn (%s, implicit thread=%s) without a turn/start RPC",
    async (nextTurn, implicitStartThread) => {
      const { completed, events } = await runFixture({ nextTurn, implicitStartThread });
      expect(completed.payload?.["native_turn_id"]).toBe("goal");
      const receipts = events.filter(
        ({ type, native_context_window }) => type === "status" && native_context_window,
      );
      expect(
        receipts.map(({ native_context_window }) => native_context_window!.observed_tokens),
      ).toEqual(nextTurn === "known" ? [828_400, null, 812_000] : [828_400, null]);
      expect(receipts.every(({ payload }) => payload?.["buffered"] === true)).toBe(true);
      expect(completed.native_context_window).toEqual({
        requested_tokens: 872_000,
        observed_tokens: nextTurn === "known" ? 812_000 : null,
      });
    },
  );

  it.each(["known", "unknown"] as const)(
    "keeps only the successor's own window (%s) when it starts during Stop",
    async (nextTurn) => {
      const { completed, calls } = await runFixture({
        stopAt: "usage",
        nextTurn,
        implicitStartThread: true,
      });
      expect(calls.some(({ method }) => method === "turn/interrupt")).toBe(true);
      expect(completed.aborted).toBe(true);
      expect(completed.native_context_window).toEqual({
        requested_tokens: 872_000,
        observed_tokens: nextTurn === "known" ? 812_000 : null,
      });
    },
  );

  it.each([false, true])(
    "retains the window and cleanup on both mismatch events without a turn (catalog proof=%s)",
    async (catalogProof) => {
      const { events, calls, completed } = await runFixture({
        resume: true,
        model: "current",
        wrongResumeId: true,
        ...(catalogProof ? { catalogCleanup: "proof-event" } : {}),
        serverProofLimitation: true,
      });
      expect(calls.some(({ method }) => method === "turn/start")).toBe(false);
      for (const event of [events.find(({ type }) => type === "error"), completed]) {
        expect(event?.payload?.["code"]).toBe(CONTINUITY_IDENTITY_MISMATCH_CODE);
        expect(event?.payload?.["termination_unconfirmed"]).toEqual({
          survivors: [],
          unresolved: [{ ...PROOF_LIMIT, pgid: 211 }, ...(catalogProof ? [PROOF_LIMIT] : [])],
        });
        expect(event?.native_context_window).toEqual({
          requested_tokens: catalogProof ? null : 872_000,
          observed_tokens: null,
        });
      }
    },
  );

  it("keeps the request unknown when the legacy writer hands off bytes but receives no reply", async () => {
    const { thread, completed, events } = await runFixture({ legacyDisconnect: true });
    expect(thread?.["params"]).toMatchObject({ config: { model_context_window: 872_000 } });
    expect(events.some(({ type }) => type === "error")).toBe(true);
    expect(completed.native_context_window).toEqual({
      requested_tokens: null,
      observed_tokens: null,
    });
  });

  it.each(["Stop", "disconnect"])(
    "retains the current root observation in the terminal after %s",
    async (why) => {
      const { completed } = await runFixture(
        why === "Stop" ? { stopAt: "usage" } : { disconnect: true },
      );
      expect(completed.payload?.["code"]).toBe(
        why === "Stop" ? "user_cancelled" : "codex_app_server_failure",
      );
      expect(completed.native_context_window).toEqual(WIN);
    },
  );

  it.each([true, false])(
    "requires write proof without an RPC reply (written=%s)",
    async (written) => {
      const { completed, events } = await runFixture({ written, disconnect: true });
      expect(events.some(({ type }) => type === "error")).toBe(true);
      expect(completed.native_context_window).toEqual({
        requested_tokens: written ? 872_000 : null,
        observed_tokens: null,
      });
    },
  );
});
