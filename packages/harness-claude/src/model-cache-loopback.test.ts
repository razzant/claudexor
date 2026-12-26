import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  HarnessModel,
  ModelCallOptions,
  ModelCallResult,
  ModelCatalogEntry,
} from "@claudexor/schema";
import { CredentialProfile, ModelCallRequest } from "@claudexor/schema";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createClaudeModelAdapter } from "./model.js";
import { spawnClaude } from "./model-launch.js";

/**
 * What the stock CLI makes of the caller's breakpoint, read from the requests
 * it sends to a loopback Messages API, and what the adapter makes of the limits
 * it states: a dummy subscription token, empty HOME and config dirs, no real
 * login and no inference. CI has no Claude Code, so the case runs only when
 * `CLAUDEXOR_TEST_CLAUDE_CLI` names a binary. Without it nothing here runs: no
 * directory, server or environment change. Repeat it on a new release: which
 * model an alias stands for and which numbers a row carries come from that CLI.
 */
const cli = process.env.CLAUDEXOR_TEST_CLAUDE_CLI;

interface Mark {
  type: string;
  ttl?: string;
}
interface Block {
  type: string;
  text?: string;
  cache_control?: Mark;
}
interface Body {
  model: string;
  system: Block[];
  tools: { name: string }[];
  messages: { role: string; content: string | Block[] }[];
}
interface Launch {
  /** Every Messages request of the launch, in order. */
  bodies: Body[];
  result: ModelCallResult;
  /** The terminal frame's own rows, before the adapter reads them. */
  modelUsage: Record<
    string,
    { contextWindow?: number; maxOutputTokens?: number; costBasis?: string }
  >;
  /** With a picker: its rows as the login's next catalog read shows them. */
  models: ModelCatalogEntry[];
}

interface MockRefusal {
  category: string;
  explanation?: string;
  thinking?: string;
}

interface Step {
  tools: unknown[];
  /** Structured replies (or `{ __refusal }` classifier stops) before the valid default one. */
  replies: unknown[];
  model: string;
  /** The rows of the catalog read the step selects, by the model each resolves to. */
  picker?: Record<string, string>;
  /** Set false when the test expects a typed non-completed outcome (e.g. content refusal). */
  expectCompleted?: boolean;
  onContentRefusal?: () => void;
}

const LOGGED_IN = { loggedIn: true, authed: true, authMethod: "claude.ai", probeError: null };
/** The input the provider counts for every response, a corrected one included. */
const INPUT = { input_tokens: 7, cache_read_input_tokens: 40, cache_creation_input_tokens: 3 };
/** How far back from its own mark a step finds the previous one (INTEGRATIONS). */
const LOOKBACK = 19;

const events = (body: Body, reply: unknown, id: number) => {
  const tool = body.tools.length > 0;
  const usage = { ...INPUT, output_tokens: 1 };
  // The provider answers under the id it was asked for.
  const start = { id: `msg_${id}`, type: "message", role: "assistant", model: body.model };
  const refusal =
    reply !== null && typeof reply === "object" && "__refusal" in reply
      ? (reply as { __refusal: MockRefusal }).__refusal
      : null;
  if (refusal) {
    return [
      {
        type: "message_start",
        message: {
          ...start,
          content: [],
          stop_reason: null,
          usage: { ...INPUT, output_tokens: 0 },
        },
      },
      ...(refusal.thinking
        ? [
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "thinking", thinking: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "thinking_delta", thinking: refusal.thinking },
            },
            { type: "content_block_stop", index: 0 },
          ]
        : []),
      {
        type: "message_delta",
        delta: {
          stop_reason: "refusal",
          stop_sequence: null,
          stop_details: {
            type: "refusal",
            category: refusal.category,
            explanation: refusal.explanation ?? null,
          },
        },
        usage: { output_tokens: refusal.thinking ? 1 : 0 },
      },
      { type: "message_stop" },
    ];
  }
  return [
    { type: "message_start", message: { ...start, content: [], stop_reason: null, usage } },
    {
      type: "content_block_start",
      index: 0,
      content_block: tool
        ? { type: "tool_use", id: `toolu_${id}`, name: "StructuredOutput", input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(reply) }
        : { type: "text_delta", text: "ok" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];
};

const blocks = (content: string | Block[]): Block[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : content;
/** The caller's records: the first user message, whatever the CLI adds after it. */
const caller = (body: Body) => blocks(body.messages[0]!.content);
const marked = (list: Block[]) =>
  list.flatMap((block, index) => (block.cache_control ? [index] : []));
/** The lifetime of every mark at any depth of the request, tools included. The
 * CLI writes five minutes by naming none, which is the provider's default. */
const lifetimes = (value: unknown): string[] =>
  value === null || typeof value !== "object"
    ? []
    : Object.entries(value).flatMap(([key, item]) =>
        key === "cache_control" ? [(item as Mark).ttl ?? "5m"] : lifetimes(item),
      );
/** `cache_control` places a mark and is not content. */
const unmarked = (value: unknown) =>
  JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item));
/** The bytes a breakpoint covers: `launch` proves that a request is exactly the
 * JSON of its parsed body. Block 0 of the system prompt is the CLI's own
 * billing line. */
const through = (body: Body, end: number) =>
  unmarked([body.tools, body.system.slice(1), caller(body).slice(0, end + 1)]);
/** All that the model reads. The CLI may write a lone text block as a string. */
const reads = (body: Body) =>
  unmarked([
    body.tools,
    body.system,
    body.messages.map(({ role, content }) => [role, blocks(content)]),
  ]);

describe.runIf(cli)("the stock CLI sends the caller's cache breakpoint", () => {
  let root = "";
  let base = "";
  let server: Server;
  let profile: CredentialProfile;
  /** Per launch, by its number in the URL: its raw requests, and the structured
   * replies it still gets before the valid default one. */
  const launches: { raw: string[]; replies: unknown[] }[] = [];
  /** Requests for anything but the loopback Messages API; each is refused. */
  const strays: string[] = [];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "cx-claude-cache-")));
    // A managed config dir must lie in the Claudexor-owned root of the test setup.
    const locator = join(process.env.CLAUDEXOR_CONFIG_DIR as string, "cache-loopback");
    mkdirSync(locator, { recursive: true });
    profile = CredentialProfile.parse({
      profile_id: "claude-a",
      harness_id: "claude",
      display_name: "Claude A",
      credential_kind: "config_dir_login",
      isolation_locator: locator,
      secret_ref: null,
    });
    // On macOS the CLI asks `security` for a login at every start. This one comes
    // first on its PATH and finds nothing, so the real Keychain is never asked.
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "security"), "#!/bin/sh\nexit 44\n", { mode: 0o755 });
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const id = /^\/(\d+)\/v1\/messages(?:\?|$)/.exec(request.url ?? "")?.[1];
        const launch = id === undefined ? undefined : launches[Number(id)];
        if (!launch) {
          strays.push(`${request.method} ${request.url}`);
          return void response.writeHead(404).end();
        }
        const text = Buffer.concat(chunks).toString("utf8");
        const reply = launch.replies.shift() ?? { content: "ok", tool_calls: [] };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of events(JSON.parse(text) as Body, reply, launch.raw.push(text)))
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        response.end();
      });
    });
    // Its HTTPS proxy too: whatever it opens past ANTHROPIC_BASE_URL ends here.
    server.on("connect", (request, socket) => {
      strays.push(`CONNECT ${request.url}`);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    // Native cache controls a developer's shell may carry.
    for (const name of Object.keys(process.env))
      if (/PROMPT_CACH/.test(name)) vi.stubEnv(name, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    expect(strays.splice(0)).toEqual([]);
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  // Synchronous, so a deadline could only fail a removal that finished late (vitest.setup.ts).
  afterAll(() => rmSync(root, { recursive: true, force: true }), 0);

  /** One model step, from the adapter through the stock CLI. */
  const launch = async (
    messages: unknown[],
    options: ModelCallOptions = {},
    {
      tools = [],
      replies = [],
      model = "opus",
      picker,
      expectCompleted = true,
      onContentRefusal,
    }: Partial<Step> = {},
  ): Promise<Launch> => {
    const id = launches.push({ raw: [], replies: [...replies] }) - 1;
    const own = (name: string) => {
      const dir = join(root, String(id), name);
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    let stdout = "";
    const adapter = createClaudeModelAdapter({
      resolveBin: () => cli!,
      probeAuthStatus: async () => LOGGED_IN,
      probeEffortLevels: async () => ({ levels: ["low", "medium", "high"], live: true }),
      scratchRoot: () => join(root, "scratch"),
      probeModels: async () => ({
        observedAtMs: Date.now(),
        rows: Object.entries(picker ?? {}).map(([id, resolved]): HarnessModel => ({
          id,
          label: null,
          origin: "live",
          context_window: null,
          routes: [],
          resolved_model: resolved,
        })),
      }),
      // The adapter's own argv, stdin and environment; only the login and where
      // it calls differ.
      spawn: async (sent) => {
        const exit = await spawnClaude({
          ...sent,
          env: {
            ...sent.env,
            PATH: [join(root, "bin"), process.env.PATH].join(delimiter),
            HOME: own("home"),
            CLAUDE_CONFIG_DIR: own("config"),
            ANTHROPIC_BASE_URL: `${base}/${id}`,
            HTTPS_PROXY: base,
            NO_PROXY: "127.0.0.1",
            CLAUDE_CODE_OAUTH_TOKEN: "dummy",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
          },
        });
        stdout = exit.stdout.toString("utf8");
        return exit;
      },
    });
    try {
      const account = { mode: "pin", profileId: "claude-a" };
      const signal = new AbortController().signal;
      const read = () => adapter.catalog({ profile, signal, credentialGeneration: 1 });
      const catalog = picker && (await read());
      const result = await adapter.invoke(
        ModelCallRequest.parse({ source: "claude", model, account, messages, tools, options }),
        {
          profile,
          signal,
          onDispatch: async () => {},
          ...(onContentRefusal && { onContentRefusal }),
          ...(catalog && { catalog, catalogRead: catalog }),
        },
      );
      if (expectCompleted) expect(result).toMatchObject({ outcome: "completed", problem: null });
      const frames = stdout.split("\n").flatMap((line) => (line ? [JSON.parse(line)] : []));
      const { modelUsage } = frames.find((frame) => frame.type === "result") as Launch;
      const bodies = launches[id]!.raw.map((text) => {
        const body = JSON.parse(text) as Body;
        expect(JSON.stringify(body)).toBe(text);
        return body;
      });
      return { bodies, result, modelUsage, models: picker ? (await read()).models : [] };
    } finally {
      adapter.close?.();
    }
  };
  /** A step the CLI answers with one request. */
  const step = async (...args: Parameters<typeof launch>): Promise<Body> => {
    const { bodies } = await launch(...args);
    expect(bodies).toHaveLength(1);
    return bodies[0]!;
  };

  const tool = {
    type: "function",
    function: { name: "read", parameters: { type: "object", properties: {} } },
  };
  const system = { role: "system", content: "Be brief." };
  const first = [
    { role: "user", content: "Read \u2028 both files." },
    { role: "assistant", content: "One done.\nTwo next." },
  ];
  const clock = (time: string) => ({ role: "user", content: time });
  const history = [system, ...first, clock("12:01")];

  it.each([
    { step: "text", ttl: "5m", tools: [], grown: 1 },
    { step: "text", ttl: "1h", tools: [], grown: LOOKBACK },
    { step: "function", ttl: "5m", tools: [tool], grown: LOOKBACK },
    { step: "function", ttl: "1h", tools: [tool], grown: 1 },
  ] as const)(
    "shares the marked prefix byte for byte: $step step, $ttl, $grown more records",
    async ({ ttl, tools, grown }) => {
      const more = Array.from({ length: grown }, (_, n) => clock(`Go on ${n}.`));
      const [one, two] = await Promise.all([
        step(history, { cachePrefixMessages: 3, promptCacheTtl: ttl }, { tools: [...tools] }),
        step(
          [system, ...first, ...more, clock("12:02")],
          { cachePrefixMessages: 3 + grown, promptCacheTtl: ttl },
          { tools: [...tools] },
        ),
      ]);
      // Each mark ends the last record the caller repeats; the second finds the first.
      expect(marked(caller(one))).toEqual([1]);
      expect(marked(caller(two))).toEqual([1 + grown]);
      // Step two still holds, unchanged, everything step one's breakpoint covers.
      expect(through(two, 1)).toBe(through(one, 1));
      // And the two do differ right after it.
      expect(caller(one)[2]!.text).toBe('{"role":"user","content":"12:01"}\n');
      expect(caller(two)[2]!.text).toBe('{"role":"user","content":"Go on 0."}\n');
      expect(caller(two).at(-1)!.text).toBe('{"role":"user","content":"12:02"}\n');
      expect(one.tools.map(({ name }) => name).includes("StructuredOutput")).toBe(tools.length > 0);
      // The provider takes four breakpoints and no one-hour entry after a five-minute one.
      for (const body of [one, two]) expect(lifetimes(body)).toEqual([ttl, ttl, ttl, ttl]);
    },
  );

  it("changes nothing but the marks, and follows the native controls", async () => {
    const both = { cachePrefixMessages: 3, promptCacheTtl: "1h" } as const;
    const [plain, asked, alone] = await Promise.all([
      step(history),
      step(history, both),
      step(history, { cachePrefixMessages: 3 }),
    ]);
    // The CLI's own three, none on the history: an hour is its subscription default.
    expect(marked(caller(plain))).toEqual([]);
    expect(lifetimes(plain)).toEqual(["1h", "1h", "1h"]);
    expect(lifetimes(asked)).toEqual(["1h", "1h", "1h", "1h"]);
    expect(lifetimes(alone)).toEqual(["5m", "5m", "5m", "5m"]);
    const controlled: [string, string[]][] = [
      ["FORCE_PROMPT_CACHING_5M", ["5m", "5m", "5m", "5m"]],
      ["DISABLE_PROMPT_CACHING", []],
      ["DISABLE_PROMPT_CACHING_OPUS", []],
    ];
    for (const [name, expected] of controlled) {
      vi.stubEnv(name, "1");
      const body = await step(history, both);
      vi.stubEnv(name, undefined);
      expect(lifetimes(body), name).toEqual(expected);
      expect(reads(body), name).toBe(reads(plain));
    }
    for (const body of [asked, alone]) expect(reads(body)).toBe(reads(plain));
  });

  it("places no mark on a model whose family's caching the environment turns off", async () => {
    const both = { cachePrefixMessages: 3, promptCacheTtl: "1h" } as const;
    const names = ["opus", "fable"];
    const plain = await Promise.all(names.map((model) => step(history, {}, { model })));
    const [opus, fable] = plain.map((body) => body.model) as [string, string];
    expect(fable).not.toBe(opus);
    const picker = { opus, fable };
    vi.stubEnv("DISABLE_PROMPT_CACHING_FABLE", "1");
    const selectors = ["fable", fable, `${fable}[1m]`, "opus", opus];
    const sent = await Promise.all(
      selectors.map((model) => step(history, both, { model, picker })),
    );
    // The CLI's own marks and the caller's one go together, for either model.
    for (const [index, body] of sent.entries())
      expect(lifetimes(body), selectors[index]).toEqual(
        body.model === fable ? [] : ["1h", "1h", "1h", "1h"],
      );
    expect(sent.map((body) => body.model)).toEqual([fable, fable, fable, opus, opus]);
    expect(reads(sent[0]!)).toBe(reads(plain[1]!));
  });

  it("keeps the breakpoint and its lifetime when the CLI corrects a structured reply", async () => {
    const corrected = await Promise.all(
      (["5m", "1h"] as const).map((ttl) =>
        launch(
          history,
          { cachePrefixMessages: 3, promptCacheTtl: ttl },
          { tools: [tool], replies: [{ content: 5 }, { content: "fixed", tool_calls: [] }] },
        ),
      ),
    );
    for (const [index, ttl] of ["5m", "1h"].entries()) {
      const { bodies, result, modelUsage } = corrected[index]!;
      expect(result.message).toEqual({ role: "assistant", content: "fixed" });
      expect(bodies).toHaveLength(2);
      // The launch read both prompts; the first alone is what this request became.
      expect(result.usage.input_tokens).toBe(100);
      expect(result.modelLimits).toMatchObject({ firstInputTokens: 50 });
      expect(Object.keys(modelUsage)).toEqual([result.modelLimits!.model]);
      const [refused, repeated] = bodies as [Body, Body];
      // The second request appends the refused reply and the CLI's own verdict on it.
      expect(repeated.messages.length).toBe(refused.messages.length + 2);
      expect(blocks(repeated.messages.at(-1)!.content)[0]).toMatchObject({
        type: "tool_result",
        is_error: true,
      });
      expect(marked(caller(repeated))).toEqual([1]);
      expect(through(repeated, 2)).toBe(through(refused, 2));
      for (const body of bodies) expect(lifetimes(body)).toEqual([ttl, ttl, ttl, ttl]);
    }
  });

  it("returns the limits the CLI states for the context window it was asked for", async () => {
    // Sonnet 4.6 has two windows on 2.1.358, which names its row with the selector;
    // it drops the selector for a model that has one. A CLI may do either.
    const pair = ["opus", "claude-sonnet-4-6"];
    const answers = await Promise.all(pair.map((model) => launch(history, {}, { model })));
    const [opus, two] = answers.map(({ bodies }) => bodies[0]!.model) as [string, string];
    const picker = Object.fromEntries(
      [["opus", opus] as const, [opus, opus] as const, [two, two] as const].flatMap(
        ([name, exact]) => [
          [name, exact],
          [`${name}[1m]`, `${exact}[1m]`],
        ],
      ),
    );
    const selectors = Object.keys(picker);
    const asked = await Promise.all(
      selectors.map((model) => launch(history, {}, { model, picker })),
    );
    for (const [index, { bodies, result, modelUsage, models }] of asked.entries()) {
      const name = selectors[index]!;
      const exact = picker[name]!;
      // The selector never reaches the provider as part of the model.
      expect(
        bodies.map((body) => body.model),
        name,
      ).toEqual([exact.replace("[1m]", "")]);
      const [[row, stated] = [], ...others] = Object.entries(modelUsage);
      expect(others, name).toEqual([]);
      expect([bodies[0]!.model, exact], name).toContain(row);
      const { contextWindow, maxOutputTokens, costBasis } = stated!;
      // A later CLI may no longer price the older model; it must know its own.
      if (bodies[0]!.model === opus) expect(costBasis, name).toBe("list");
      const limits = costBasis === "list" ? { contextWindow, maxOutputTokens } : undefined;
      expect(result.modelLimits, name).toEqual(
        limits && { model: row, ...limits, firstInputTokens: 50 },
      );
      // The next catalog repeats them for this selection only, never for the
      // same model under the other one.
      expect(
        models.filter((entry) => entry.limitsObservation).map(({ id }) => id),
        name,
      ).toEqual(limits ? selectors.filter((id) => picker[id] === exact) : []);
      for (const entry of models)
        expect(entry, `${name}: ${entry.id}`).toMatchObject(
          limits && picker[entry.id] === exact
            ? limits
            : { contextWindow: null, maxOutputTokens: null },
        );
    }
  });

  it("carries the breakpoint past an image and shares the bytes before it", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
    const seen = {
      role: "user",
      content: [
        { type: "text", text: "Look." },
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ],
    };
    const kept = [seen, { role: "assistant", content: "A dot." }];
    const [one, two] = await Promise.all([
      step([...kept, clock("12:01")], { cachePrefixMessages: 2 }),
      step([...kept, clock("And?"), clock("12:02")], { cachePrefixMessages: 3 }),
    ]);
    // An image adds two blocks to its record's one.
    expect(caller(one).map((block) => block.type)).toEqual([
      "text",
      "image",
      "text",
      "text",
      "text",
    ]);
    expect(marked(caller(one))).toEqual([3]);
    expect(marked(caller(two))).toEqual([4]);
    expect(through(two, 3)).toBe(through(one, 3));
  });

  it("shares nothing of the history once an early record changed", async () => {
    const answer = { role: "assistant", content: "Done." };
    const [one, two] = await Promise.all([
      step([clock("first"), answer, clock("12:01")], { cachePrefixMessages: 2 }),
      step([clock("first, edited"), answer, clock("12:01")], { cachePrefixMessages: 2 }),
    ]);
    expect(marked(caller(two))).toEqual([1]);
    expect(through(two, 0)).not.toBe(through(one, 0));
  });

  it.each([
    { shape: "zero-token", thinking: undefined },
    { shape: "with-thinking", thinking: "Evaluating request." },
  ] as const)(
    "withholds a hidden refusal_retry StructuredOutput as failed content_refusal ($shape)",
    async ({ thinking }) => {
      const finishTask = {
        type: "function",
        function: {
          name: "finish_task",
          parameters: {
            type: "object",
            properties: { action: { type: "string" } },
            required: ["action"],
          },
        },
      };
      const onContentRefusal = vi.fn();
      const { bodies, result } = await launch(
        history,
        {},
        {
          tools: [finishTask],
          expectCompleted: false,
          onContentRefusal,
          replies: [
            {
              __refusal: {
                category: "frontier_llm",
                explanation: "Mock classifier stop for loopback test.",
                ...(thinking ? { thinking } : {}),
              },
            },
            {
              content: "Safety filter stopped my answer.",
              tool_calls: [{ name: "finish_task", arguments: { action: "stop" } }],
            },
          ],
        },
      );
      // Stock Claude Code sends Response #2 internally after Response #1 refuses.
      expect(bodies).toHaveLength(2);
      expect(onContentRefusal).toHaveBeenCalledTimes(1);
      expect(result.outcome).toBe("failed");
      expect(result.message).toBeNull();
      expect(result.problem).toMatchObject({
        code: "provider_refused",
        retryable: false,
        context: {
          stopReason: "refusal",
          midLaunchRefusal: true,
          refusalRetries: 1,
          failure: { cause: "content_refusal", scope: "request", generation: "started" },
        },
      });
      expect(result.usage.input_tokens).toBe(100);
    },
  );
});
