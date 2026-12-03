import type { spawnProcess } from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { describe, expect, it } from "vitest";
import { CodexContextWindow } from "./app-server-context-window.js";
import type { JsonObject } from "./app-server-protocol.js";
import { runCodexAppServer } from "./app-server-run.js";

const BASE = { model: "current", model_provider: null, model_context_window: null };
const ROW = { slug: "current", context_window: 272_000, max_context_window: 872_000 };
const WIN = { requested_tokens: 872_000, observed_tokens: 828_400 };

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
    model?: string;
    resume?: boolean;
    managed?: boolean;
    observed?: unknown;
  } = {},
) {
  const calls: JsonObject[] = [];
  const launches: JsonObject[] = [];
  const spawn: typeof spawnProcess = async function* (bin, args, opts = {}) {
    launches.push({ bin, args, cwd: opts.cwd, env: opts.env, inheritEnv: opts.inheritEnv });
    if (args.includes("debug")) {
      yield { type: "stdout", line: JSON.stringify({ models: options.models ?? [ROW] }) };
      yield { type: "exit", code: options.catalogFails ? 1 : 0, signal: null, durationMs: 0 };
      return;
    }
    const queue: string[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    const push = (value: JsonObject) => {
      queue.push(JSON.stringify(value));
      wake?.();
    };
    const bound = setTimeout(() => {
      ended = true;
      wake?.();
    }, 2_000);
    opts.onSpawn?.({
      closed: Promise.resolve(),
      write(line) {
        const call = JSON.parse(line) as JsonObject;
        calls.push(call);
        const respond = (result: JsonObject) => push({ id: call["id"], result });
        switch (call["method"]) {
          case "initialize":
            respond({ userAgent: "codex/0.169.0" });
            break;
          case "config/read":
            if (options.config === null)
              push({ id: call["id"], error: { code: -32601, message: "unknown method" } });
            else respond({ config: { ...BASE, ...options.config } });
            break;
          case "thread/start":
          case "thread/resume":
            respond({ thread: { id: "root" } });
            break;
          case "turn/start": {
            // A child, old or unattributed update cannot establish the receipt.
            push(usage("child", "turn", 876_000));
            push(usage("root", "previous", 877_000));
            push(usage(undefined, "turn", 878_000));
            push(usage("root", undefined, 879_000));
            push(usage("root", "turn", "880000"));
            respond({ turn: { id: "turn" } });
            push({ method: "turn/started", params: { threadId: "root", turn: { id: "turn" } } });
            push(
              usage("root", "turn", options.observed === undefined ? 828_400 : options.observed),
            );
            push(usage("root", "previous", 881_000));
            push(usage("root", "turn", 0));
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
            break;
          }
          case "thread/read":
            respond({ thread: { status: { type: "idle" } } });
            break;
          case "thread/goal/get":
            respond({ goal: null });
            break;
          case "thread/backgroundTerminals/list":
            respond({ terminals: [] });
            break;
        }
      },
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
      yield { type: "exit", code: 0, signal: null, durationMs: 0 };
    } finally {
      clearTimeout(bound);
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
      options.managed === false
        ? undefined
        : {
            profile_id: "fake-native",
            harness_id: "codex",
            display_name: "Synthetic Codex login",
            credential_kind: "config_dir_login",
            isolation_locator: "/synthetic-native",
          },
  });
  const events: HarnessEvent[] = [];
  for await (const event of runCodexAppServer({
    bin: process.execPath,
    args: ["-c", "cli_auth_credentials_store=file"],
    spec,
    env: { CODEX_HOME: "/synthetic-native" },
    spawn,
    effort: "high",
  }))
    events.push(HarnessEvent.parse(event));
  const thread = calls.find(
    ({ method }) => method === "thread/start" || method === "thread/resume",
  );
  expect(events.filter(({ type }) => type === "error")).toEqual([]);
  return { launches, calls, thread, completed: events.find(({ type }) => type === "completed")! };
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
    const { thread, completed } = await runFixture({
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
  });

  it.each([
    ["explicit window", { config: { model_context_window: 64_000 } }, false],
    ["unknown window setting", { config: { model_context_window: undefined } }, false],
    ["custom provider", { config: { model_provider: "elsewhere" } }, false],
    ["custom catalog", { config: { model_catalog_json: "custom.json" } }, false],
    ["unsupported config RPC", { config: null }, false],
    ["model-less resume", { resume: true }, false],
    ["unmanaged home", { managed: false }, false],
    ["catalog from other model", { models: [{ ...ROW, slug: "different" }] }, true],
    ["ambiguous model", { models: [ROW, ROW] }, true],
    ["missing maximum", { models: [{ ...ROW, max_context_window: null }] }, true],
    ["unextended model", { models: [{ ...ROW, max_context_window: ROW.context_window }] }, true],
    ["failed catalog process", { catalogFails: true }, true],
  ] as const)("keeps native defaults: %s", async (_label, raw, probed) => {
    const options = raw as Parameters<typeof runFixture>[0];
    const { launches, thread, completed } = await runFixture({ ...options, observed: null });
    expect(launches).toHaveLength(probed ? 2 : 1);
    expect((thread?.["params"] as JsonObject)["config"]).not.toHaveProperty("model_context_window");
    expect(completed.native_context_window).toEqual({
      requested_tokens: null,
      observed_tokens: null,
    });
  });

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

  it("does not borrow a superseded root turn's observation on a later turn or process", () => {
    const tracker = new CodexContextWindow();
    tracker.sent("thread/resume", { config: { model_context_window: 872_000 } });
    tracker.sent("turn/start", {});
    tracker.acceptedTurn("first");
    tracker.observe("thread/tokenUsage/updated", usage("root", "first", 828_400).params, "root");
    expect(tracker.receipt("first")).toEqual(WIN);
    tracker.sent("turn/start", {});
    tracker.acceptedTurn("second");
    tracker.observe("thread/tokenUsage/updated", usage("root", "first", 828_400).params, "root");
    expect(tracker.receipt("second")).toEqual({ requested_tokens: 872_000, observed_tokens: null });
    expect(new CodexContextWindow().receipt("second")).toEqual({
      requested_tokens: null,
      observed_tokens: null,
    });
  });
});
