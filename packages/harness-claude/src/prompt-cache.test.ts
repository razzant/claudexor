import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type HarnessEvent, type ModelCallOptions } from "@claudexor/schema";
import { composeSpawnEnv, type CliRunLoopOptions } from "@claudexor/core";
import { createClaudeAdapter } from "./index.js";
import {
  CLAUDE_PROMPT_CACHE_TTL_ENV,
  claudePromptCacheObserver,
  claudePromptCacheOverrides,
  modelStepCache,
  SPLIT_PROMPT_ENV,
  withClaudePromptCacheTtl,
} from "./prompt-cache.js";

const [MAIN_ENV, HELPER_ENV] = CLAUDE_PROMPT_CACHE_TTL_ENV;

function spec(over: Partial<HarnessRunSpec> = {}): HarnessRunSpec {
  return HarnessRunSpec.parse({
    session_id: "s1",
    intent: "implement",
    prompt: "do it",
    cwd: "/repo",
    access: "workspace_write",
    // `clean` keeps the daemon's own environment out of the disclosure checks.
    env_inheritance: "clean",
    ...over,
  });
}

const init = (version?: unknown) => ({
  type: "system",
  subtype: "init",
  mcp_servers: [],
  ...(version === undefined ? {} : { claude_code_version: version }),
});
const result = (cacheCreation?: unknown) => ({
  type: "result",
  subtype: "success",
  usage: {
    input_tokens: 3,
    output_tokens: 5,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 10,
    ...(cacheCreation === undefined ? {} : { cache_creation: cacheCreation }),
  },
});
const started = (): HarnessEvent[] => [{ type: "started", session_id: "s1", ts: "t" }];
const usage = (): HarnessEvent[] => [{ type: "usage", session_id: "s1", ts: "t" }];

/** The environment is composed and read by `process.platform`. */
function on<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: platform });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}
afterEach(() => vi.unstubAllEnvs());

describe("Claude prompt-cache lifetime translation", () => {
  it("Default adds and removes nothing", () => {
    const original = spec({ env: { FORCE_PROMPT_CACHING_5M: "1", [MAIN_ENV]: "5m" } });
    const translated = withClaudePromptCacheTtl(original);
    expect(translated.env).toEqual({ FORCE_PROMPT_CACHING_5M: "1", [MAIN_ENV]: "5m" });
  });

  it("an explicit lifetime governs both buckets and keeps every other variable", () => {
    for (const ttl of ["5m", "1h"] as const) {
      const translated = withClaudePromptCacheTtl(
        spec({ prompt_cache_ttl: ttl, env: { FORCE_PROMPT_CACHING_5M: "1", [MAIN_ENV]: "x" } }),
      );
      expect(translated.env).toEqual({
        FORCE_PROMPT_CACHING_5M: "1",
        [MAIN_ENV]: ttl,
        [HELPER_ENV]: ttl,
      });
    }
  });
});

describe("Claude prompt-cache override evidence uses the CLI's own value semantics", () => {
  it("FORCE_PROMPT_CACHING_5M counts only when truthy and only against 1h", () => {
    for (const value of ["1", "true", "YES", " on "]) {
      expect(claudePromptCacheOverrides("1h", null, { FORCE_PROMPT_CACHING_5M: value })).toEqual([
        "FORCE_PROMPT_CACHING_5M is set, which forces 5m for both buckets",
      ]);
      expect(claudePromptCacheOverrides("5m", null, { FORCE_PROMPT_CACHING_5M: value })).toEqual(
        [],
      );
    }
    for (const value of ["0", "false", "off", "", "2"])
      expect(claudePromptCacheOverrides("1h", null, { FORCE_PROMPT_CACHING_5M: value })).toEqual(
        [],
      );
  });

  it("DISABLE_PROMPT_CACHING covers every model; a family variable only its bare alias", () => {
    expect(
      claudePromptCacheOverrides("5m", "claude-opus-5-5", { DISABLE_PROMPT_CACHING: "1" }),
    ).toEqual(["DISABLE_PROMPT_CACHING is set, which disables prompt caching for every model"]);
    expect(
      claudePromptCacheOverrides("1h", "sonnet", { DISABLE_PROMPT_CACHING_SONNET: "true" }),
    ).toEqual([
      "DISABLE_PROMPT_CACHING_SONNET is set, which disables prompt caching for the sonnet alias model",
    ]);
    // Applicability is unknown for a full id, the vendor default model or Fable.
    for (const model of ["claude-sonnet-5-5", null, "opus"])
      expect(
        claudePromptCacheOverrides("1h", model, { DISABLE_PROMPT_CACHING_SONNET: "1" }),
      ).toEqual([]);
    expect(
      claudePromptCacheOverrides("1h", "fable", { DISABLE_PROMPT_CACHING_FABLE: "1" }),
    ).toEqual([]);
    expect(
      claudePromptCacheOverrides("1h", "haiku", { DISABLE_PROMPT_CACHING_HAIKU: "0" }),
    ).toEqual([]);
  });
});

describe("a raw model step's breakpoint under per-family controls", () => {
  const picker = {
    default: "claude-sonnet-5-6",
    sonnet: "claude-sonnet-5-6",
    opus: "claude-opus-5-6",
    fable: "claude-fable-5-2",
    nova: "claude-nova-1",
  };
  const mapped = { opus: "claude-fable-5-2" };
  it.each([
    {
      family: "OPUS",
      rows: picker,
      off: ["opus", "opus[1m]", "claude-opus-5-6[1m]", "claude-3-opus-20240229"],
      on: ["default", "fable", "claude-fable-5-2", "claude-3-5-haiku-20241022"],
    },
    { family: "SONNET", rows: picker, off: ["default", "sonnet"], on: ["opus", "fable"] },
    { family: "FABLE", rows: picker, off: ["fable", "fable[1m]", "best"], on: ["default"] },
    // Any family the CLI may learn, without a list of ours.
    { family: "NOVA", rows: picker, off: ["nova", "claude-nova-1"], on: ["opus"] },
    // An alias pointed at another family's model: under either name 2.1.358
    // places no mark on that model (ANTHROPIC_DEFAULT_OPUS_MODEL).
    { family: "OPUS", rows: mapped, off: ["opus", "claude-fable-5-2"], on: ["claude-sonnet-5-6"] },
    { family: "FABLE", rows: mapped, off: ["opus", "claude-fable-5-2"], on: ["claude-opus-5-6"] },
    // Nothing resolves these names, so any of them may be that family's.
    { family: "FABLE", off: ["default", "opus", "my-gateway"], on: ["claude-opus-5-6"] },
  ])("DISABLE_PROMPT_CACHING_$family, picker $rows", ({ family, rows, off, on }) => {
    const mark = (model: string, value: string) =>
      modelStepCache(
        { cachePrefixMessages: 1 },
        model,
        rows && new Map(Object.entries(rows)),
        { [`DISABLE_PROMPT_CACHING_${family}`]: value },
        "2.1.358",
      ).breakpoint;
    for (const model of off) expect(mark(model, "1"), model).toBeNull();
    for (const model of on) expect(mark(model, "1"), model).toBe("5m");
    for (const model of off) expect(mark(model, "0"), model).toBe("5m");
  });
});

describe("a raw model step under controls the daemon inherited", () => {
  const all = { cachePrefixMessages: 2, cacheSystemMessages: 1, promptCacheTtl: "1h" } as const;
  const step = (env: NodeJS.ProcessEnv, options: ModelCallOptions = all) =>
    modelStepCache(options, "claude-opus-5-6", undefined, env, "2.1.358");
  const full = { breakpoint: "1h", splitSystem: true, env: { [MAIN_ENV]: "1h" } };
  /** Without a mark or a split of the step's own; the lifetime the caller names stays. */
  const off = { ...full, breakpoint: null, splitSystem: false };

  it("reads their names in any case on Windows and exactly elsewhere", () => {
    const five = { ...full, breakpoint: "5m", env: { [MAIN_ENV]: "5m" } };
    for (const [name, value, windows] of [
      ["disable_prompt_caching", "1", off],
      ["Disable_Prompt_Caching_Opus", "1", off],
      ["force_prompt_caching_5m", "1", five],
      ["claude_code_extra_body", '{"cache_control":{"type":"ephemeral"}}', off],
    ] as const) {
      expect(
        on("win32", () => step({ [name]: value })),
        name,
      ).toEqual(windows);
      for (const platform of ["linux", "darwin"] as const)
        expect(
          on(platform, () => step({ [name]: value })),
          name,
        ).toEqual(full);
    }
    // An inherited lifetime too, for a caller that names none.
    const prefix = { cachePrefixMessages: 2 };
    for (const [name, value] of [
      ["claude_code_prompt_cache_ttl", "1h"],
      ["Enable_Prompt_Caching_1h", "1"],
    ] as const) {
      const breakpoint = () => step({ [name]: value }, prefix).breakpoint;
      expect([on("win32", breakpoint), on("linux", breakpoint)], name).toEqual(["1h", "5m"]);
    }
  });

  it("replaces another spelling of the variables it sets on Windows", () => {
    vi.stubEnv("claude_code_disable_experimental_betas", "0");
    vi.stubEnv("Claude_Code_Prompt_Cache_Ttl", "5m");
    const own = { ...SPLIT_PROMPT_ENV, [MAIN_ENV]: "1h" };
    const env = on("win32", () => composeSpawnEnv("mirror_native", own));
    const names = Object.keys(own);
    expect(
      Object.fromEntries(
        Object.entries(env).filter(([name]) => names.includes(name.toUpperCase())),
      ),
    ).toEqual(own);
  });

  it("adds no breakpoint beside an extra body's own, and keeps the lifetime it was named", () => {
    const { promptCacheTtl: _, ...hints } = all;
    const lasting = (ttl: string) => ({ ...off, env: { [MAIN_ENV]: ttl } });
    for (const body of [
      { cache_control: { type: "ephemeral", ttl: "1h" } },
      { system: [{ type: "text", text: "x", cache_control: { type: "ephemeral" } }] },
    ]) {
      const env = { CLAUDE_CODE_EXTRA_BODY: JSON.stringify(body, null, 2) };
      for (const promptCacheTtl of ["5m", "1h"] as const)
        for (const options of [{ promptCacheTtl }, { ...hints, promptCacheTtl }])
          expect(step(env, options)).toEqual(lasting(promptCacheTtl));
      expect(step({ ...env, FORCE_PROMPT_CACHING_5M: "1" })).toEqual(lasting("5m"));
      // Nothing is left of a request for the marks alone.
      expect(step(env, hints)).toEqual({ ...off, env: {} });
    }
    expect(step({ CLAUDE_CODE_EXTRA_BODY: '{"service_tier":"auto"}' })).toEqual(full);
  });

  it("knows that breakpoint by its key, in any spelling JSON allows", () => {
    const own = '"cache\\u005fcontrol":{"type":"ephemeral"}';
    const nested = `{"system":[{"type":"text","text":"x",${own}}]}`;
    for (const body of [`{${own}}`, nested, `\uFEFF{${own}}`])
      expect(step({ CLAUDE_CODE_EXTRA_BODY: body }), body).toEqual(off);
    const word = '{"metadata":{"user_id":"cache_control"}}';
    expect(step({ CLAUDE_CODE_EXTRA_BODY: word })).toEqual(full);
  });

  it("keeps its options beside an extra body the CLI does not take", () => {
    const own = '"cache_control":{"type":"ephemeral"}';
    for (const body of [`{${own}`, `[{${own}}]`, '"cache_control"', "null"])
      expect(step({ CLAUDE_CODE_EXTRA_BODY: body }), body).toEqual(full);
  });
});

describe("Claude prompt-cache receipt", () => {
  it("Default reports the observed split without a request or disclosure", () => {
    const observe = claudePromptCacheObserver(spec());
    const first = observe(init("2.1.305"), started(), "s1")!;
    expect(first).toHaveLength(1);
    expect(first[0]!.prompt_cache_ttl).toEqual({
      requested: null,
      submitted: null,
      reason: null,
      observed: "unknown",
      write_5m_tokens: null,
      write_1h_tokens: null,
    });
    const usageEvent = observe(
      result({ ephemeral_1h_input_tokens: 14560, ephemeral_5m_input_tokens: 0 }),
      usage(),
      "s1",
    )![0]!;
    expect(usageEvent.prompt_cache_ttl).toMatchObject({
      requested: null,
      observed: "1h",
      write_1h_tokens: 14560,
      write_5m_tokens: 0,
    });
  });

  it("discloses a forcing control once, on the first init, as an ignored setting", () => {
    const observe = claudePromptCacheObserver(
      spec({ prompt_cache_ttl: "1h", env: { FORCE_PROMPT_CACHING_5M: "1" } }),
    );
    const events = observe(init("2.1.305"), started(), "s1")!;
    const detail =
      "prompt_cache_ttl=1h (FORCE_PROMPT_CACHING_5M is set, which forces 5m for both buckets)";
    expect(events[1]).toMatchObject({
      type: "status",
      text: `[prompt-cache] ignored: ${detail}`,
      payload: { ignored_settings: [detail] },
    });
    expect(events[0]!.prompt_cache_ttl).toMatchObject({
      requested: "1h",
      submitted: "1h",
      reason: "FORCE_PROMPT_CACHING_5M is set, which forces 5m for both buckets",
    });
    // A later native turn in the same process re-sends init; nothing repeats.
    expect(observe(init("2.1.305"), [], "s1")).toEqual([]);
  });

  it("knows a forcing control in any case on Windows", () => {
    const reason = () => {
      const env = { force_prompt_caching_5m: "1" };
      const observe = claudePromptCacheObserver(spec({ prompt_cache_ttl: "1h", env }));
      return observe(init("2.1.305"), started(), "s1")![0]!.prompt_cache_ttl?.reason;
    };
    expect(on("win32", reason)).toMatch(/^FORCE_PROMPT_CACHING_5M is set/);
    expect(on("linux", reason)).toBeNull();
  });

  it("keeps the disclosure even when the init frame parsed to no events", () => {
    const disclosed = claudePromptCacheObserver(
      spec({ prompt_cache_ttl: "1h", env: { DISABLE_PROMPT_CACHING: "yes" } }),
    )(init("2.1.305"), null, "s1");
    expect(disclosed?.map((event) => event.type)).toEqual(["status"]);
    expect(claudePromptCacheObserver(spec())(init("2.1.305"), null, "s1")).toBeNull();
  });

  it("a forcing 5m control is consistent with a 5m request and stays silent", () => {
    const observe = claudePromptCacheObserver(
      spec({ prompt_cache_ttl: "5m", env: { FORCE_PROMPT_CACHING_5M: "1" } }),
    );
    const events = observe(init("2.1.305"), started(), "s1")!;
    expect(events).toHaveLength(1);
    expect(events[0]!.prompt_cache_ttl?.reason).toBeNull();
  });

  it("a known older CLI is disclosed; an unknown version proves nothing", () => {
    const old = claudePromptCacheObserver(spec({ prompt_cache_ttl: "1h" }));
    const oldEvents = old(init("2.1.200 (Claude Code)"), started(), "s1")!;
    expect(oldEvents[1]?.payload?.["ignored_settings"]).toEqual([
      "prompt_cache_ttl=1h (claude CLI 2.1.200 (Claude Code) predates 2.1.242, the first release that reads CLAUDE_CODE_PROMPT_CACHE_TTL and CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL)",
    ]);
    for (const version of ["2.1.242", "2.2.0", "3.0.1", undefined, "", "dev-build", 42]) {
      const observe = claudePromptCacheObserver(spec({ prompt_cache_ttl: "1h" }));
      const events = observe(init(version), started(), "s1")!;
      expect(events).toHaveLength(1);
      expect(events[0]!.prompt_cache_ttl).toMatchObject({ submitted: "1h", reason: null });
    }
  });

  it("zero writes are none; a missing split is unknown and cannot be revived", () => {
    const observe = claudePromptCacheObserver(spec({ prompt_cache_ttl: "5m" }));
    observe(init("2.1.305"), started(), "s1");
    const none = observe(
      result({ ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 }),
      usage(),
      "s1",
    )![0]!.prompt_cache_ttl;
    expect(none).toMatchObject({ observed: "none", write_5m_tokens: 0, write_1h_tokens: 0 });
    const missing = observe(result(), usage(), "s1")![0]!.prompt_cache_ttl;
    expect(missing).toMatchObject({
      observed: "unknown",
      write_5m_tokens: null,
      write_1h_tokens: null,
    });
    const later = observe(
      result({ ephemeral_1h_input_tokens: 4, ephemeral_5m_input_tokens: 0 }),
      usage(),
      "s1",
    )![0]!.prompt_cache_ttl;
    expect(later?.observed).toBe("unknown");
    const separate = claudePromptCacheObserver(spec({ prompt_cache_ttl: "1h" }));
    expect(
      separate(
        result({ ephemeral_1h_input_tokens: -1, ephemeral_5m_input_tokens: 0 }),
        usage(),
        "s1",
      )?.[0]?.prompt_cache_ttl,
    ).toMatchObject({
      observed: "unknown",
      write_5m_tokens: null,
      write_1h_tokens: null,
    });
    expect(
      observe(result({ ephemeral_1h_input_tokens: -1, ephemeral_5m_input_tokens: 0 }), null, "s1"),
    ).toBeNull();
  });

  it("sums results and reports a mixed split", () => {
    const observe = claudePromptCacheObserver(spec({ prompt_cache_ttl: "1h" }));
    observe(result({ ephemeral_1h_input_tokens: 7, ephemeral_5m_input_tokens: 0 }), usage(), "s1");
    const mixed = observe(
      result({ ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 2 }),
      usage(),
      "s1",
    )![0]!.prompt_cache_ttl;
    expect(mixed).toMatchObject({ observed: "mixed", write_1h_tokens: 10, write_5m_tokens: 2 });
  });
});

describe("Claude adapter declares the translated lifetimes", () => {
  it("on the static profile and the discovered manifest", async () => {
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.305 (Claude Code)",
      probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "ok" }),
      probeEffortLevels: async () => ({ levels: [], live: true }),
      probeAuthStatus: async () => ({
        loggedIn: true,
        authed: true,
        authMethod: "claude.ai",
        probeError: null,
      }),
      anthropicApiKey: () => null,
      claudeOAuthToken: () => null,
    });
    expect(adapter.capabilityProfile?.prompt_cache_ttls).toEqual(["5m", "1h"]);
    expect((await adapter.discover()).capability_profile.prompt_cache_ttls).toEqual(["5m", "1h"]);
  });
});

describe("Claude adapter spawn carries the lifetime on every route", () => {
  const nativeProbe = {
    loggedIn: true,
    authed: true,
    authMethod: "claude.ai",
    probeError: null,
  } as const;

  async function launch(over: Partial<HarnessRunSpec>): Promise<CliRunLoopOptions> {
    let captured: CliRunLoopOptions | undefined;
    const adapter = createClaudeAdapter({
      detectVersion: async () => "2.1.305",
      probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "ok" }),
      probeAuthStatus: async () => nativeProbe,
      anthropicApiKey: () => "sk-ant-test-key",
      claudeOAuthToken: () => null,
      probeEffortLevels: async () => ({ levels: [], live: true }),
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        captured = options;
        yield { type: "completed", session_id: options.spec.session_id, ts: "t" };
      },
    });
    for await (const _event of adapter.run(spec(over))) {
      // drain
    }
    if (!captured) throw new Error("the adapter did not launch the CLI");
    return captured;
  }

  it("native subscription, API-key and readonly spawns set both variables; Default sets none", async () => {
    for (const over of [
      { auth_preference: "subscription" as const },
      { auth_preference: "api_key" as const },
      { auth_preference: "subscription" as const, access: "readonly" as const },
    ]) {
      const explicit = await launch({ ...over, prompt_cache_ttl: "1h" });
      expect(explicit.env?.[MAIN_ENV]).toBe("1h");
      expect(explicit.env?.[HELPER_ENV]).toBe("1h");
      const defaulted = await launch(over);
      expect(defaulted.env).not.toHaveProperty(MAIN_ENV);
      expect(defaulted.env).not.toHaveProperty(HELPER_ENV);
    }
  });

  it("stamps the observed split of a recorded 2.1.283 stream on its usage events", async () => {
    const options = await launch({ auth_preference: "subscription", prompt_cache_ttl: "1h" });
    const frames = readFileSync(
      new URL("../fixtures/stream-json/recorded-live-final-text-2.1.283.jsonl", import.meta.url),
      "utf8",
    )
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as { direction: string; frame: unknown })
      .filter((line) => line.direction === "cli->client")
      .map((line) => line.frame);
    const events = frames.flatMap((frame) => options.parseEvent?.(frame as never, "s1") ?? []);
    const receipts = events
      .filter((event) => event.type === "usage")
      .map((event) => event.prompt_cache_ttl);
    const expected = {
      requested: "1h",
      submitted: "1h",
      reason: null,
      observed: "1h",
      write_5m_tokens: 0,
    };
    expect(receipts).toMatchObject([
      { ...expected, write_1h_tokens: 14_560 },
      { ...expected, write_1h_tokens: 16_830 },
    ]);
    expect(events.find((event) => event.type === "started")?.prompt_cache_ttl).toMatchObject({
      observed: "unknown",
    });
  });
});
