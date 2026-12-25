import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ControlModelCatalogResponse,
  CredentialProfile,
  CredentialProfileStatus,
  ModelCallRequest,
  ModelCallResult,
  type HarnessModel,
} from "@claudexor/schema";
import { MODEL_TOOL_REPLY_SCHEMA, type ModelAdapterContext } from "@claudexor/core";
import { claudexorOwnedRoot } from "@claudexor/util";
import { AGY_UNSUPPORTED_LOCATION } from "./eligibility.js";
import { AGY_KNOWN_MODELS } from "./known-models.js";
import {
  AGY_MODEL_INPUT_MAX_BYTES,
  createAgyModelAdapter,
  renderAgyModelInput,
  type AgyModelAdapterDeps,
  type AgyModelSpawnRequest,
  type AgyModelSpawnResult,
} from "./model.js";
import { AGY_INPUT_PART_MAX_BYTES } from "./input-file.js";
import { agySettingsPath } from "./read-grant.js";
import {
  AGY_MODEL_CALL_DENY_RULES,
  AGY_MODEL_CALL_INPUT_FILE_DENY_RULES,
} from "./session-policy.js";

const NONCE = "abcdef0123456789abcdef0123456789";
const MODEL = "gemini-3.8-flash-high";
const CONVERSATION = "c8ad699d-0b5c-4b78-aaa7-397c0ccb19f7";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

function profileHome(): string {
  const fixtureRoot = join(claudexorOwnedRoot(), "profiles");
  mkdirSync(fixtureRoot, { recursive: true });
  const root = mkdtempSync(join(fixtureRoot, "agy-model-"));
  roots.push(root);
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return realpathSync(home);
}

function profileFor(home: string) {
  return CredentialProfile.parse({
    profile_id: "agy-a",
    harness_id: "agy",
    display_name: "Agy A",
    credential_kind: "config_dir_login",
    isolation_locator: home,
  });
}

function writeProfileSettings(home: string, text: string): void {
  const path = agySettingsPath(home);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function frames(...values: unknown[]): string {
  return values.map((value) => JSON.stringify(value)).join("\n") + "\n";
}
const init = (model = MODEL) => ({
  event: "init",
  conversation_id: CONVERSATION,
  init: { model, cwd: "/scratch", permission_mode: "request-review" },
});
const usage = {
  input_tokens: 120,
  output_tokens: 7,
  thinking_tokens: 3,
  cache_read_tokens: 100,
  total_tokens: 127,
};
const textStep = (text: string) => ({
  event: "step_update",
  step_update: { step_index: 2, state: "DONE", step_type: "agent_response", text_delta: text },
});
const toolStep = (state: string, extra: Record<string, unknown> = {}, name = "view_file") => ({
  event: "step_update",
  step_update: {
    step_index: 3,
    state,
    step_type: "tool",
    tool_name: name,
    tool_info: { name, parameters: { AbsolutePath: "/etc/hosts" }, ...extra },
  },
});
const success = (extra: Record<string, unknown> = {}) => ({
  event: "result",
  result: {
    conversation_id: CONVERSATION,
    status: "SUCCESS",
    response: "Hello.",
    num_turns: 1,
    usage,
    ...extra,
  },
});
const failure = (error: string) => ({
  event: "result",
  result: {
    conversation_id: "",
    status: "ERROR",
    response: "",
    error,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  },
});

const available = (profileId = "agy-a") =>
  CredentialProfileStatus.parse({
    profile_id: profileId,
    harness_id: "agy",
    availability: "available",
    verification: "passed",
    verification_source: "vendor",
  });

interface Call extends AgyModelSpawnRequest {
  settings: unknown;
  schema: unknown;
  cwdEntries: string[];
}

interface Harness {
  adapter: ReturnType<typeof createAgyModelAdapter>;
  calls: Call[];
  scratchRoot: string;
  order: string[];
  home: string;
  profile: CredentialProfile;
}

function harness(
  respond: (request: AgyModelSpawnRequest) => AgyModelSpawnResult | Promise<AgyModelSpawnResult>,
  overrides: Partial<AgyModelAdapterDeps> = {},
): Harness {
  const home = profileHome();
  const scratchRoot = mkdtempSync(join(tmpdir(), "cx-agy-model-"));
  roots.push(scratchRoot);
  const calls: Call[] = [];
  const order: string[] = [];
  const argFile = (args: string[], flag: string) =>
    args.includes(flag) ? JSON.parse(readFileSync(args[args.indexOf(flag) + 1]!, "utf8")) : null;
  const adapter = createAgyModelAdapter({
    resolveBin: () => "agy",
    probeProfile: vi.fn(async () => available()),
    listModels: vi.fn(async () => []),
    prepareProfileKeychain: () => {},
    scratchRoot: () => scratchRoot,
    nonce: () => NONCE,
    now: () => Date.parse("2026-12-19T00:00:00.000Z"),
    spawn: async (request) => {
      order.push("spawn");
      calls.push({
        ...request,
        settings: argFile(request.args, "--settings"),
        schema: argFile(request.args, "--json-schema"),
        cwdEntries: readdirSync(request.cwd),
      });
      return respond(request);
    },
    ...overrides,
  });
  return { adapter, calls, scratchRoot, order, home, profile: profileFor(home) };
}

function request(overrides: Record<string, unknown> = {}): ModelCallRequest {
  return ModelCallRequest.parse({
    source: "agy",
    model: MODEL,
    account: { mode: "pin", profileId: "agy-a" },
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: "Say hello." },
    ],
    ...overrides,
  });
}

function context(
  h: Harness,
  overrides: Partial<ModelAdapterContext> = {},
): ModelAdapterContext & { onDispatch: ReturnType<typeof vi.fn> } {
  const onDispatch = vi.fn(async () => {
    h.order.push("dispatch");
  });
  return {
    profile: h.profile,
    signal: new AbortController().signal,
    onDispatch,
    ...overrides,
  } as ModelAdapterContext & { onDispatch: ReturnType<typeof vi.fn> };
}

const ok = (stdout: string, stderr = ""): AgyModelSpawnResult => ({
  code: 0,
  signal: null,
  stdout,
  stderr,
});

const weatherTool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Current weather for a city.",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

function toolReply(toolCalls: unknown[], content: string | null = null) {
  return success({
    response: `thinking\n${JSON.stringify({ content, tool_calls: toolCalls })}\n`,
    structured_output: { content, tool_calls: toolCalls },
  });
}

describe("createAgyModelAdapter", () => {
  it("declares the agy source with advisory inventory absence", () => {
    const { adapter } = harness(() => ok(""));
    expect(adapter.id).toBe("agy");
    expect(adapter.inventoryAbsence).toBe("advisory");
  });

  it("answers a text turn through a locked-down agy print run with the prompt on stdin", async () => {
    const h = harness(() => ok(frames(init(), textStep("Hello."), success())));
    writeProfileSettings(
      h.home,
      JSON.stringify({
        toolPermission: "always-proceed",
        permissions: { allow: ["read_file(*)"], deny: ["mcp(github)"], ask: ["read_url(*)"] },
      }),
    );
    const ctx = context(h);
    const result = ModelCallResult.parse(await h.adapter.invoke(request(), ctx));

    expect(result.outcome).toBe("completed");
    expect(result.message).toEqual({ role: "assistant", content: "Hello." });
    expect(result.route).toEqual({
      source: "agy",
      credentialProfileId: "agy-a",
      accountFingerprint: null,
      model: MODEL,
    });
    expect(result.usage).toMatchObject({
      input_tokens: 120,
      output_tokens: 7,
      cached_input_tokens: 100,
      cache_write_tokens: null,
      reasoning_tokens: 3,
    });
    expect(result.cost).toMatchObject({ knowledge: "unknown", cashUsd: null, source: "agy.cli" });
    expect(h.order).toEqual(["dispatch", "spawn"]);
    expect(ctx.onDispatch).toHaveBeenCalledWith({
      source: "agy",
      credentialProfileId: "agy-a",
      accountFingerprint: null,
      model: MODEL,
    });

    const [call] = h.calls;
    expect(call!.bin).toBe("agy");
    // Print mode from piped stdin: agy's -p would take the next argument as its prompt.
    for (const flag of ["-p", "--print", "--prompt"]) expect(call!.args).not.toContain(flag);
    expect(call!.args.slice(0, 5)).toEqual([
      "--output-format",
      "stream-json",
      "--mode",
      "plan",
      "--disable-slash-commands",
    ]);
    expect(call!.args[call!.args.indexOf("--model") + 1]).toBe(MODEL);
    expect(call!.args).not.toContain("--json-schema");
    expect(call!.args).not.toContain("--effort");
    expect(call!.cwdEntries).toEqual([]);
    expect(call!.env.HOME).toBe(h.home);
    // The profile's lists survive; every tool category is denied on top.
    expect(call!.settings).toEqual({
      permissions: {
        allow: ["read_file(*)"],
        deny: ["mcp(github)", ...AGY_MODEL_CALL_DENY_RULES],
        ask: ["read_url(*)"],
      },
    });
    // The system section rides stdin ahead of the framed transcript.
    expect(call!.input).toBe(renderAgyModelInput(request(), NONCE));
    expect(call!.input).toContain(`<<<CLAUDEXOR-SYSTEM-BEGIN ${NONCE}>>>`);
    const lines = call!.input.split("\n");
    const systemBegin = lines.indexOf(`<<<CLAUDEXOR-SYSTEM-BEGIN ${NONCE}>>>`);
    const systemEnd = lines.indexOf(`<<<CLAUDEXOR-SYSTEM-END ${NONCE}>>>`);
    expect(systemBegin).toBe(1);
    const system = lines.slice(systemBegin, systemEnd).join("\n");
    expect(system).toContain("Be brief.");
    expect(system).not.toContain("Say hello.");
    expect(lines.indexOf(`<<<CLAUDEXOR-TRANSCRIPT-BEGIN ${NONCE}>>>`)).toBeGreaterThan(systemEnd);
    expect(call!.input).toContain(JSON.stringify({ role: "user", content: "Say hello." }));
    // The per-call scratch directory is gone.
    expect(readdirSync(h.scratchRoot)).toEqual([]);
  });

  it("denies every tool category when the profile has no settings file", async () => {
    const h = harness(() => ok(frames(init(), success())));
    await h.adapter.invoke(request(), context(h));
    expect(h.calls[0]!.settings).toEqual({
      permissions: { allow: [], deny: [...AGY_MODEL_CALL_DENY_RULES], ask: [] },
    });
  });

  it("refuses before dispatch when the profile settings cannot be composed", async () => {
    const h = harness(() => ok(frames(init(), success())));
    writeProfileSettings(h.home, "{ not json");
    const ctx = context(h);
    const result = await h.adapter.invoke(request(), ctx);
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "model_unavailable",
      context: { reason: "profile_settings_unavailable" },
    });
    expect(ctx.onDispatch).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it("returns caller tool calls through --json-schema with deterministic ids", async () => {
    const reply = () =>
      ok(frames(init(), toolReply([{ name: "get_weather", arguments: { city: "Paris" } }])));
    const h = harness(reply);
    const req = request({ tools: [weatherTool], toolChoice: "auto" });
    const first = ModelCallResult.parse(await h.adapter.invoke(req, context(h)));
    const second = ModelCallResult.parse(await h.adapter.invoke(req, context(h)));

    expect(first.outcome).toBe("completed");
    const calls = first.message!.tool_calls!;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toMatch(/^call_[a-f0-9]{24}$/);
    expect(calls[0]!.function).toEqual({ name: "get_weather", arguments: '{"city":"Paris"}' });
    expect(second.message!.tool_calls![0]!.id).toBe(calls[0]!.id);
    expect(h.calls[0]!.schema).toEqual(MODEL_TOOL_REPLY_SCHEMA);
    expect(h.calls[0]!.input).toContain(`<<<CLAUDEXOR-FUNCTIONS-BEGIN ${NONCE}>>>`);
    expect(h.calls[0]!.input).toContain('"name":"get_weather"');
    // Schema and settings files sit beside the working directory, never in it.
    expect(h.calls[0]!.cwdEntries).toEqual([]);
  });

  it('answers with text and no schema when toolChoice is "none"', async () => {
    const h = harness(() => ok(frames(init(), success({ response: "No tools needed." }))));
    const result = await h.adapter.invoke(
      request({ tools: [weatherTool], toolChoice: "none" }),
      context(h),
    );
    expect(result.outcome).toBe("completed");
    expect(result.message).toEqual({ role: "assistant", content: "No tools needed." });
    expect(h.calls[0]!.args).not.toContain("--json-schema");
    expect(h.calls[0]!.input).not.toContain("CLAUDEXOR-FUNCTIONS-BEGIN");
  });

  it('fails malformed_output when toolChoice "required" gets no call', async () => {
    const h = harness(() => ok(frames(init(), toolReply([], "I would rather not."))));
    const result = await h.adapter.invoke(
      request({ tools: [weatherTool], toolChoice: "required" }),
      context(h),
    );
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "a function call was required but none was returned" },
    });
    expect(h.calls[0]!.input).toContain("You MUST call at least one function in this turn.");
  });

  it("fails malformed_output on a structured reply that is not JSON", async () => {
    const h = harness(() => ok(frames(init(), success({ response: "{ not json" }))));
    const result = await h.adapter.invoke(request({ tools: [weatherTool] }), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "structured output is not an object" },
    });
  });

  it("fails malformed_output on an undeclared function", async () => {
    const h = harness(() =>
      ok(frames(init(), toolReply([{ name: "rm_rf", arguments: { path: "/" } }]))),
    );
    const result = await h.adapter.invoke(request({ tools: [weatherTool] }), context(h));
    expect(result.problem).toMatchObject({ code: "malformed_output" });
  });

  it("fails malformed_output when a built-in agy tool actually ran", async () => {
    const h = harness(() =>
      ok(
        frames(
          init(),
          toolStep("ACTIVE"),
          toolStep("DONE", { output: "1 lines, 22 bytes" }),
          success(),
        ),
      ),
    );
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.message).toBeNull();
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "unexpected_tool_use" },
    });
    expect(result.problem!.message).toContain("view_file");
  });

  it("treats a DONE tool step without output as executed", async () => {
    const h = harness(() =>
      ok(
        frames(
          init(),
          toolStep("ACTIVE", {}, "grep_search"),
          toolStep("DONE", {}, "grep_search"),
          success(),
        ),
      ),
    );
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "unexpected_tool_use" },
    });
  });

  it("accepts an answer after a built-in tool call the deny rules refused", async () => {
    const h = harness(() =>
      ok(
        frames(
          init(),
          toolStep("ACTIVE"),
          toolStep("ERROR", {
            error: { type: "TOOL_ERROR", message: "Matches user-configured deny rule." },
          }),
          success({ response: "Hello." }),
        ),
      ),
    );
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.outcome).toBe("completed");
    expect(result.message).toEqual({ role: "assistant", content: "Hello." });
  });

  it("fails malformed_output when the turn ended on a refused approval", async () => {
    const h = harness(() =>
      ok(
        frames(
          init(),
          toolStep("ACTIVE", {}, "run_command"),
          toolStep("ERROR", { error: "approval required" }, "run_command"),
          success({ response: "", denied_actions: [{ action: "command" }] }),
        ),
      ),
    );
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "unexpected_tool_use" },
    });
  });

  it("maps a quota refusal with its reset", async () => {
    const h = harness(() => ok(frames(failure("Individual quota reached. Resets in 3h32m4s"))));
    const result = ModelCallResult.parse(await h.adapter.invoke(request(), context(h)));
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "quota_exhausted",
      context: {
        resetsAt: "2026-12-19T03:32:04.000Z",
        failure: { cause: "quota", scope: "account", generation: "not_started" },
      },
    });
  });

  it("scopes a third-party quota refusal to its model group", async () => {
    const h = harness(() => ok(frames(failure("Third-party quota reached"))));
    const result = await h.adapter.invoke(request({ model: "claude-sonnet-4-6" }), context(h));
    expect(result.problem).toMatchObject({
      code: "quota_exhausted",
      context: { failure: { cause: "quota", scope: "model" } },
    });
  });

  it("reads a quota refusal from stderr when no result frame arrived", async () => {
    const h = harness(() => ({
      code: 1,
      signal: null,
      stdout: "",
      stderr: "AGY_ERROR: Individual quota reached. Resets in 1h\n",
    }));
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.problem).toMatchObject({
      code: "quota_exhausted",
      context: { resetsAt: "2026-12-19T01:00:00.000Z" },
    });
  });

  it("maps a rejected sign-in to auth_required", async () => {
    const h = harness(() => ({ ...ok(frames(failure("authentication required"))), code: 1 }));
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "auth_required",
      context: { failure: { cause: "auth", scope: "account", generation: "not_started" } },
    });
  });

  it("maps the vendor's location refusal to provider_refused", async () => {
    const h = harness(() => ({ ...ok(frames(failure(AGY_UNSUPPORTED_LOCATION))), code: 1 }));
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.problem).toMatchObject({
      code: "provider_refused",
      message: AGY_UNSUPPORTED_LOCATION,
      context: { vendorCode: "unsupported_location" },
    });
  });

  it("maps any other failed result to a retryable provider_failed", async () => {
    const h = harness(() => ({ ...ok(frames(failure("internal error"))), code: 1 }));
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.problem).toMatchObject({
      code: "provider_failed",
      retryable: true,
      context: { nativeStatus: "ERROR" },
    });
  });

  it("reports a crash without a result as an unknown outcome", async () => {
    const h = harness(() => ({
      code: null,
      signal: "SIGSEGV",
      stdout: frames(init()),
      stderr: "panic: boom\n",
    }));
    const result = await h.adapter.invoke(request(), context(h, { captureFailureEvidence: true }));
    expect(result.outcome).toBe("unknown");
    expect(result.problem).toMatchObject({
      code: "provider_failed",
      context: { exitSignal: "SIGSEGV", stderr: "panic: boom" },
    });
    expect(result.failureEvidence).toMatchObject({ stage: "agy_cli_stdout", bodyComplete: false });
  });

  it("reports a child that never started as not delivered", async () => {
    const h = harness(() => {
      throw new Error("spawn agy ENOENT");
    });
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "transport_not_delivered",
      retryable: true,
      context: { failure: { generation: "not_started" } },
    });
  });

  it("kills the child on abort and reports a cancelled, unknown outcome", async () => {
    const controller = new AbortController();
    let seen: AbortSignal | null = null;
    const h = harness(
      (spawnRequest) =>
        new Promise<AgyModelSpawnResult>((_resolve, reject) => {
          seen = spawnRequest.abortSignal;
          spawnRequest.abortSignal.addEventListener("abort", () => reject(new Error("killed")));
          controller.abort();
        }),
    );
    const result = await h.adapter.invoke(request(), context(h, { signal: controller.signal }));
    expect(seen).toBe(controller.signal);
    expect(result.outcome).toBe("unknown");
    expect(result.problem).toMatchObject({ code: "cancelled" });
    expect(readdirSync(h.scratchRoot)).toEqual([]);
  });

  it("does not dispatch when aborted before the spawn", async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness(() => ok(frames(init(), success())));
    const ctx = context(h, { signal: controller.signal });
    const result = await h.adapter.invoke(request(), ctx);
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({ code: "cancelled" });
    expect(ctx.onDispatch).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it.each(["temperature", "maxOutputTokens", "serviceTier"] as const)(
    "refuses an explicit %s before dispatch",
    async (option) => {
      const h = harness(() => ok(frames(init(), success())));
      const value = option === "serviceTier" ? "priority" : option === "temperature" ? 0.2 : 100;
      const ctx = context(h);
      const result = await h.adapter.invoke(request({ options: { [option]: value } }), ctx);
      expect(result.problem).toMatchObject({
        code: "unsupported_parameter",
        context: { parameter: option },
      });
      expect(ctx.onDispatch).not.toHaveBeenCalled();
    },
  );

  it("accepts cacheKey as a no-op and maps reasoningEffort to --effort", async () => {
    const h = harness(() => ok(frames(init(), success())));
    const result = await h.adapter.invoke(
      request({ options: { cacheKey: "thread-1", reasoningEffort: "high" } }),
      context(h),
    );
    expect(result.outcome).toBe("completed");
    expect(result.appliedOptions).toEqual({ reasoningEffort: "high" });
    expect(result.effortResolution).toMatchObject({ submitted: "high", parameter: "--effort" });
    const args = h.calls[0]!.args;
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    expect(args.join(" ")).not.toContain("thread-1");
  });

  it("places an effort word agy does not list onto its ladder", async () => {
    const h = harness(() => ok(frames(init(), success())));
    const result = await h.adapter.invoke(
      request({ options: { reasoningEffort: "ultra" } }),
      context(h),
    );
    expect(result.effortResolution).toMatchObject({ requested: "ultra", submitted: "max" });
    expect(h.calls[0]!.args[h.calls[0]!.args.indexOf("--effort") + 1]).toBe("max");
  });

  it("keeps a framed input at the inline limit on stdin with no input files", async () => {
    const h = harness(() => ok(frames(init(), success())));
    const overhead = Buffer.byteLength(
      renderAgyModelInput(request({ messages: [{ role: "user", content: "" }] }), NONCE),
    );
    const req = request({
      messages: [{ role: "user", content: "x".repeat(AGY_MODEL_INPUT_MAX_BYTES - overhead) }],
    });
    const result = await h.adapter.invoke(req, context(h));
    expect(result.outcome).toBe("completed");
    expect(Buffer.byteLength(h.calls[0]!.input)).toBe(AGY_MODEL_INPUT_MAX_BYTES);
    expect(h.calls[0]!.input).toBe(renderAgyModelInput(req, NONCE));
    expect(h.calls[0]!.cwdEntries).toEqual([]);
    expect(h.calls[0]!.settings).toMatchObject({
      permissions: { deny: [...AGY_MODEL_CALL_DENY_RULES] },
    });
  });

  it("refuses a request for another source or profile", async () => {
    const h = harness(() => ok(frames(init(), success())));
    const result = await h.adapter.invoke(
      request({ account: { mode: "pin", profileId: "other" } }),
      context(h),
    );
    expect(result.problem).toMatchObject({ code: "invalid_request" });
    expect(h.calls).toHaveLength(0);
  });

  it("reports the answering model the vendor disclosed", async () => {
    const h = harness(() => ok(frames(init("gemini-3.7-flash-low"), success())));
    const result = await h.adapter.invoke(request(), context(h));
    expect(result.route.model).toBe("gemini-3.7-flash-low");
  });
});

describe("agy model catalog", () => {
  it("lists the account's live models after a readiness probe", async () => {
    const rows: HarnessModel[] = [
      {
        id: "gemini-4-neon-high",
        label: "Gemini Neon (High)",
        context_window: null,
        routes: ["local_session"],
        origin: "live",
      },
    ];
    const listModels = vi.fn(async () => rows);
    const h = harness(() => ok(""), { listModels });
    const catalog = ControlModelCatalogResponse.parse(
      await h.adapter.catalog({ profile: h.profile, signal: new AbortController().signal }),
    );
    expect(catalog).toMatchObject({
      source: "agy",
      credentialProfileId: "agy-a",
      provenance: "agy_cli_models",
      observedAt: "2026-12-19T00:00:00.000Z",
    });
    expect(catalog.models).toEqual([
      expect.objectContaining({
        id: "gemini-4-neon-high",
        label: "Gemini Neon (High)",
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        reasoningEffortsVerified: false,
        supportedOptions: ["reasoningEffort", "parallelToolCalls", "cacheKey"],
      }),
    ]);
    expect(listModels).toHaveBeenCalledWith(
      expect.objectContaining({ credentialProfile: h.profile }),
    );
  });

  it("falls back to the recorded hints when the listing is unknown", async () => {
    const h = harness(() => ok(""));
    const catalog = await h.adapter.catalog({
      profile: h.profile,
      signal: new AbortController().signal,
    });
    expect(catalog.provenance).toBe("agy_known_models_hint");
    expect(catalog.models.map((entry) => entry.id)).toEqual([...AGY_KNOWN_MODELS]);
  });

  it("refuses an account that is not signed in", async () => {
    const listModels = vi.fn(async () => []);
    const h = harness(() => ok(""), {
      listModels,
      probeProfile: vi.fn(async () =>
        CredentialProfileStatus.parse({
          profile_id: "agy-a",
          harness_id: "agy",
          availability: "unavailable",
          verification: "failed",
          verification_source: "vendor",
          detail: "Antigravity rejected the named binding credential: login required",
        }),
      ),
    });
    await expect(
      h.adapter.catalog({ profile: h.profile, signal: new AbortController().signal }),
    ).rejects.toMatchObject({ problem: { code: "auth_required" } });
    expect(listModels).not.toHaveBeenCalled();
  });

  it("keeps the scratch root free of leftovers across calls", async () => {
    const h = harness(() => ok(frames(init(), success())));
    await h.adapter.invoke(request(), context(h));
    await h.adapter.invoke(request({ tools: [weatherTool], toolChoice: "none" }), context(h));
    expect(existsSync(h.scratchRoot)).toBe(true);
    expect(readdirSync(h.scratchRoot)).toEqual([]);
  });
});

/** A ~384 KB caller prompt: long system instructions, a function list and a
 * tool result that is one 150 KB transcript line. */
function largeRequest(): ModelCallRequest {
  const instructions = Array.from(
    { length: 2400 },
    (_, index) =>
      `Rule ${index}: keep the answer grounded in the provided context. ${"ctx ".repeat(10)}`,
  ).join("\n");
  return request({
    messages: [
      { role: "system", content: instructions },
      { role: "user", content: "Check the weather in Paris." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: '{"city":"Paris"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: `{"report":"${"sunny ".repeat(25_000)}"}` },
      { role: "user", content: "And in Lyon?" },
    ],
    tools: [weatherTool],
  });
}

/** The input files the adapter left in the child's working directory, in order. */
function inputFilesOf(request: AgyModelSpawnRequest): string[] {
  const dir = realpathSync(request.cwd);
  return readdirSync(dir)
    .sort()
    .map((name) => join(dir, name));
}

const readStep = (
  index: number,
  state: string,
  parameters: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  name = "view_file",
) => ({
  event: "step_update",
  step_update: {
    step_index: index,
    state,
    step_type: "tool",
    tool_name: name,
    tool_info: { name, parameters, ...extra },
  },
});

/** ACTIVE + DONE (with output) view_file frames for every path. */
function reads(paths: readonly string[], from = 10): unknown[] {
  return paths.flatMap((path, offset) => [
    readStep(from + offset, "ACTIVE", { AbsolutePath: path }),
    readStep(from + offset, "DONE", { AbsolutePath: path }, { output: "40 lines, 32768 bytes" }),
  ]);
}

describe("agy model calls over the inline limit", () => {
  it("delivers a ~384 KB conversation unchanged as input files and accepts their reads", async () => {
    let delivered = "";
    let paths: string[] = [];
    const h = harness((spawned) => {
      paths = inputFilesOf(spawned);
      delivered = paths.map((path) => readFileSync(path, "utf8")).join("");
      for (const path of paths)
        expect(readFileSync(path).length).toBeLessThanOrEqual(AGY_INPUT_PART_MAX_BYTES);
      return ok(
        frames(
          init(),
          ...reads(paths),
          toolReply([{ name: "get_weather", arguments: { city: "Lyon" } }]),
        ),
      );
    });
    writeProfileSettings(
      h.home,
      JSON.stringify({
        permissions: {
          allow: ["read_file(*)", "command(git status)", "read_file(/home/**)"],
          deny: ["mcp(github)"],
          ask: ["read_url(*)"],
        },
      }),
    );
    const req = largeRequest();
    const framed = renderAgyModelInput(req, NONCE);
    expect(Buffer.byteLength(framed)).toBeGreaterThan(380_000);
    expect(Buffer.byteLength(framed)).toBeLessThan(400_000);

    const ctx = context(h);
    const result = ModelCallResult.parse(await h.adapter.invoke(req, ctx));

    expect(result.outcome).toBe("completed");
    expect(result.problem).toBeNull();
    expect(result.message?.tool_calls).toEqual([
      expect.objectContaining({
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Lyon"}' },
      }),
    ]);
    expect(ctx.onDispatch).toHaveBeenCalledOnce();

    // Every byte, unchanged and in order, across bounded parts.
    expect(delivered).toBe(framed);
    expect(paths.length).toBeGreaterThanOrEqual(
      Math.ceil(Buffer.byteLength(framed) / AGY_INPUT_PART_MAX_BYTES),
    );
    const [call] = h.calls;
    expect(call!.cwdEntries).toEqual(paths.map((path) => path.slice(path.lastIndexOf(sep) + 1)));

    // stdin is only the short bootstrap naming the exact files and the framing.
    expect(Buffer.byteLength(call!.input)).toBeLessThan(4096);
    for (const path of paths) expect(call!.input).toContain(path);
    expect(call!.input).toContain(`<<<CLAUDEXOR-SYSTEM-BEGIN ${NONCE}>>>`);
    expect(call!.input).not.toContain("Rule 0:");
    expect(call!.schema).toEqual(MODEL_TOOL_REPLY_SCHEMA);

    // Reads open only for the exact input files; every other category stays denied.
    expect(call!.settings).toEqual({
      permissions: {
        allow: ["command(git status)", ...paths.map((path) => `read_file(${path})`)],
        deny: ["mcp(github)", ...AGY_MODEL_CALL_INPUT_FILE_DENY_RULES],
        ask: ["read_url(*)"],
      },
    });
    expect(AGY_MODEL_CALL_INPUT_FILE_DENY_RULES).toEqual([
      "command(*)",
      "write_file(*)",
      "read_url(*)",
      "execute_url(*)",
      "mcp(*)",
    ]);

    // The input files leave with the call's scratch directory.
    for (const path of paths) expect(existsSync(path)).toBe(false);
    expect(readdirSync(h.scratchRoot)).toEqual([]);
  });

  it.each<[string, (dir: string) => unknown[]]>([
    [
      "a completed read of another file",
      () => [
        readStep(90, "ACTIVE", { AbsolutePath: "/etc/hosts" }),
        readStep(90, "DONE", { AbsolutePath: "/etc/hosts" }, { output: "3 lines" }),
      ],
    ],
    [
      "a refused read of another file",
      () => [
        readStep(90, "ACTIVE", { AbsolutePath: "/etc/hosts" }),
        readStep(90, "ERROR", { AbsolutePath: "/etc/hosts" }, { error: "approval required" }),
      ],
    ],
    [
      "a read of the session settings beside the input files",
      (dir: string) => [
        readStep(90, "ACTIVE", { AbsolutePath: join(dir, "..", "settings.json") }),
        readStep(
          90,
          "DONE",
          { AbsolutePath: join(dir, "..", "settings.json") },
          { output: "1 line" },
        ),
      ],
    ],
    [
      "a read whose other location parameter points elsewhere",
      (dir: string) => [
        readStep(90, "ACTIVE", {
          AbsolutePath: join(dir, "input-001.txt"),
          TargetFile: "/etc/hosts",
        }),
      ],
    ],
    [
      "a directory listing of the input folder",
      (dir: string) => [
        readStep(90, "ACTIVE", { DirectoryPath: dir }, {}, "list_dir"),
        readStep(90, "DONE", { DirectoryPath: dir }, { output: "13 entries" }, "list_dir"),
      ],
    ],
    [
      "a search over the input files",
      (dir: string) => [
        readStep(90, "ACTIVE", { SearchPath: dir, Query: "secret" }, {}, "grep_search"),
      ],
    ],
    [
      "a shell command",
      () => [
        readStep(90, "ACTIVE", { CommandLine: "cat /etc/hosts" }, {}, "run_command"),
        readStep(
          90,
          "ERROR",
          { CommandLine: "cat /etc/hosts" },
          { error: "denied" },
          "run_command",
        ),
      ],
    ],
  ])("fails malformed_output on %s", async (_label, stray) => {
    const h = harness((spawned) => {
      const paths = inputFilesOf(spawned);
      return ok(
        frames(
          init(),
          ...reads(paths),
          ...stray(realpathSync(spawned.cwd)),
          toolReply([], "Done."),
        ),
      );
    });
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.message).toBeNull();
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "unexpected_tool_use" },
    });
    expect(readdirSync(h.scratchRoot)).toEqual([]);
  });

  it("names the stray path in the lockdown failure", async () => {
    const h = harness((spawned) =>
      ok(
        frames(
          init(),
          ...reads(inputFilesOf(spawned)),
          readStep(90, "ACTIVE", { AbsolutePath: "/etc/hosts" }),
          toolReply([], "Done."),
        ),
      ),
    );
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.problem!.message).toContain("view_file call on /etc/hosts");
  });

  // agy 1.6.1 (live, Windows): the model read its input files with `read_file`,
  // whose path rides `Path` (as recorded on 1.5.25), and the call's ACTIVE
  // frame can arrive before its parameters; the DONE frame names the file.
  it.each<[string, (path: string, index: number) => unknown[]]>([
    [
      "read_file ACTIVE without parameters, then DONE on Path",
      (path, index) => [
        readStep(index, "ACTIVE", {}, {}, "read_file"),
        readStep(index, "DONE", { Path: path }, { output: "40 lines, 32768 bytes" }, "read_file"),
      ],
    ],
    [
      "read_file ACTIVE and DONE on Path",
      (path, index) => [
        readStep(index, "ACTIVE", { Path: path }, {}, "read_file"),
        readStep(index, "DONE", { Path: path }, { output: "40 lines, 32768 bytes" }, "read_file"),
      ],
    ],
    [
      "read_file on file_path, target_file or path",
      (path, index) => [
        readStep(index, "ACTIVE", { file_path: path }, {}, "read_file"),
        readStep(
          index,
          "DONE",
          { [["file_path", "target_file", "path"][index % 3]!]: path },
          { output: "40 lines, 32768 bytes" },
          "read_file",
        ),
      ],
    ],
    [
      "view_file ACTIVE without parameters, then DONE on AbsolutePath",
      (path, index) => [
        readStep(index, "ACTIVE", {}),
        readStep(index, "DONE", { AbsolutePath: path }, { output: "40 lines, 32768 bytes" }),
      ],
    ],
  ])("accepts input-file reads as %s", async (_label, readOf) => {
    const h = harness((spawned) =>
      ok(
        frames(
          init(),
          ...inputFilesOf(spawned).flatMap((path, offset) => readOf(path, 10 + offset)),
          toolReply([{ name: "get_weather", arguments: { city: "Lyon" } }]),
        ),
      ),
    );
    const result = ModelCallResult.parse(await h.adapter.invoke(largeRequest(), context(h)));
    expect(result.problem).toBeNull();
    expect(result.outcome).toBe("completed");
    expect(result.message?.tool_calls).toHaveLength(1);
  });

  it.each<[string, (dir: string) => unknown[]]>([
    [
      "a read_file ACTIVE without parameters whose DONE names another file",
      () => [
        readStep(90, "ACTIVE", {}, {}, "read_file"),
        readStep(90, "DONE", { Path: "/etc/hosts" }, { output: "3 lines" }, "read_file"),
      ],
    ],
    [
      "a read_file no frame of which names a path",
      () => [
        readStep(90, "ACTIVE", {}, {}, "read_file"),
        readStep(90, "DONE", {}, { output: "3 lines" }, "read_file"),
      ],
    ],
    [
      "a read_file whose frames name two different input files",
      (dir: string) => [
        readStep(90, "ACTIVE", { Path: join(dir, "input-001.txt") }, {}, "read_file"),
        readStep(
          90,
          "DONE",
          { Path: join(dir, "input-002.txt") },
          { output: "1 line" },
          "read_file",
        ),
      ],
    ],
    [
      "another tool sharing an input-file read's step",
      (dir: string) => [
        readStep(90, "ACTIVE", {}, {}, "read_file"),
        readStep(90, "DONE", { DirectoryPath: dir }, { output: "13 entries" }, "list_dir"),
      ],
    ],
  ])("fails malformed_output on %s", async (_label, stray) => {
    const h = harness((spawned) =>
      ok(
        frames(
          init(),
          ...reads(inputFilesOf(spawned)),
          ...stray(realpathSync(spawned.cwd)),
          toolReply([], "Done."),
        ),
      ),
    );
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "unexpected_tool_use" },
    });
  });

  it("names a read_file stray's Path in the lockdown failure", async () => {
    const h = harness((spawned) =>
      ok(
        frames(
          init(),
          ...reads(inputFilesOf(spawned)),
          readStep(90, "ACTIVE", {}, {}, "read_file"),
          readStep(90, "DONE", { Path: "/etc/hosts" }, { output: "3 lines" }, "read_file"),
          toolReply([], "Done."),
        ),
      ),
    );
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.problem!.message).toContain("read_file call on /etc/hosts (step DONE)");
  });

  it("fails malformed_output when the model answered without reading every input file", async () => {
    const h = harness((spawned) =>
      ok(frames(init(), ...reads(inputFilesOf(spawned).slice(0, -1)), toolReply([], "Done."))),
    );
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.outcome).toBe("failed");
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "input_files_unread", unreadFiles: 1 },
    });
  });

  it("does not count a read that returned no output", async () => {
    const h = harness((spawned) => {
      const paths = inputFilesOf(spawned);
      return ok(
        frames(
          init(),
          ...reads(paths.slice(0, -1)),
          readStep(50, "ACTIVE", { AbsolutePath: paths.at(-1) }),
          readStep(50, "DONE", { AbsolutePath: paths.at(-1) }),
          toolReply([], "Done."),
        ),
      );
    });
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "input_files_unread" },
    });
  });

  it("fails malformed_output when the turn ended on a refused approval", async () => {
    const h = harness((spawned) =>
      ok(
        frames(
          init(),
          ...reads(inputFilesOf(spawned)),
          success({ response: "", denied_actions: [{ action: "read_file" }] }),
        ),
      ),
    );
    const result = await h.adapter.invoke(largeRequest(), context(h));
    expect(result.problem).toMatchObject({
      code: "malformed_output",
      context: { reason: "unexpected_tool_use" },
    });
  });

  it.each([
    [{ toolPermission: "strict" }],
    [{ permissions: { deny: ["read_file(*)"] } }],
    [{ permissions: { ask: ["read_file(*)"] } }],
  ])(
    "refuses before dispatch when the profile keeps agy from reading the input files (%j)",
    async (settings) => {
      const h = harness(() => ok(frames(init(), success())));
      writeProfileSettings(h.home, JSON.stringify(settings));
      const ctx = context(h);
      const result = await h.adapter.invoke(largeRequest(), ctx);
      expect(result.outcome).toBe("failed");
      expect(result.problem).toMatchObject({
        code: "context_overflow",
        context: {
          reason: "input_files_unreadable",
          failure: { generation: "not_started" },
        },
      });
      expect(ctx.onDispatch).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
      expect(readdirSync(h.scratchRoot)).toEqual([]);
    },
  );
});
