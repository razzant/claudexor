import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HarnessEvent as EventSchema, HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { runCliHarness } from "@claudexor/core";
import { createClaudeAdapter } from "./index.js";
import { createClaudeParser } from "./parse.js";
import { withClaudeApiFailureParser, withClaudeVendorFailure } from "./vendor-failure.js";

const binaryPath = "/fixture/install/claude";
function signal(name: string): Record<string, any>[] {
  return readFileSync(new URL(`../fixtures/signals/${name}.jsonl`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}
const recording = (version: string) => signal(`vendor-cli-too-old-${version}`);
function parseRecording(version: string) {
  const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
  return recording(version).flatMap((frame) => parse(frame, "fixture") ?? []);
}

async function replayFailure(records: Record<string, unknown>[]) {
  const adapter = createClaudeAdapter({
    probeAuthStatus: async () => ({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
    }),
    anthropicApiKey: () => null,
    claudeOAuthToken: () => null,
    probeEffortLevels: async () => ({ levels: [], live: true }),
    runCliHarness: (options) =>
      runCliHarness({
        ...options,
        bin: process.execPath,
        args: [
          "-e",
          `process.stdout.write(${JSON.stringify(records.map((row) => JSON.stringify(row)).join("\n") + "\n")},()=>{process.exitCode=1})`,
        ],
      }),
  });
  const events: HarnessEvent[] = [];
  for await (const event of adapter.run(
    HarnessRunSpec.parse({
      session_id: "replay",
      intent: "implement",
      prompt: "fixture",
      cwd: process.cwd(),
      access: "full",
      auth_preference: "subscription",
    }),
  ))
    events.push(event);
  expect(events.at(-1)?.type).toBe("completed");
  return events;
}

describe("Claude native API failure evidence", () => {
  it.each(["2.1.288", "2.1.165"])(
    "retains %s stdout failure without inventing a machine cause",
    (version) => {
      const events = parseRecording(version);
      for (const event of events) EventSchema.parse(event);
      const error = events.find((event) => event.type === "error")!;
      expect(error.error).toBe(recording(version).at(-1)!.result);
      expect(error.payload?.["vendor_failure"]).toEqual({
        code: version === "2.1.288" ? "claude_code_version_too_old" : null,
        message: error.error,
        source: "claude_stdout",
      });
      expect(error.request_refusal).toEqual(
        version === "2.1.288"
          ? {
              kind: "vendor_cli_too_old",
              native_code: "claude_code_version_too_old",
              source: "claude_stdout",
              binary_path: binaryPath,
              installed_version: version,
            }
          : undefined,
      );
      expect(events.some((event) => event.final)).toBe(false);
    },
  );

  it.each([
    { type: "result", subtype: "success", result: "claude_code_version_too_old" },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      api_error_status: 400,
      api_error_code: "claude_code_version_too_old",
      result: "quoted error",
    },
    {
      type: "assistant",
      is_api_error_message: false,
      message: { content: [{ type: "text", text: JSON.stringify(recording("2.1.288").at(-1)) }] },
    },
  ])("ordinary answer remains ordinary: $type", (frame) => {
    const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    const events = parse(frame, "fixture")!;
    expect(events.some((event) => event.type === "message")).toBe(true);
    expect(events.some((event) => event.type === "error" || event.request_refusal)).toBe(false);
  });

  it.each(["prompt_too_long", "rapid_refill_breaker"])(
    "preserves %s context semantics",
    (terminal_reason) => {
      const frame = { ...recording("2.1.288").at(-1), terminal_reason };
      const parsed = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(frame, "fixture");
      const existing = createClaudeParser()(frame, "fixture");
      expect(parsed?.map((event) => ({ ...event, ts: undefined }))).toEqual(
        existing?.map((event) => ({ ...event, ts: undefined })),
      );
    },
  );

  it("preserves error_max_structured_output_retries control semantics", () => {
    const frame = {
      ...recording("2.1.288").at(-1),
      subtype: "error_max_structured_output_retries",
    };
    const parsed = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(frame, "fixture")!;
    expect(parsed.some((event) => event.type === "thinking")).toBe(true);
    expect(parsed.some((event) => event.request_refusal || event.type === "error")).toBe(false);
  });

  it("keeps error_max_turns its own typed stop, never an API failure or a version refusal (#299)", () => {
    // The recorded frame carries api_error_status and claude_code_version_too_old.
    const frame = { ...recording("2.1.288").at(-1), subtype: "error_max_turns" };
    const parsed = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(frame, "fixture")!;
    const errors = parsed.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.turn_limit?.native_code).toBe("error_max_turns");
    expect(parsed.some((e) => e.request_refusal || e.payload?.["vendor_failure"])).toBe(false);
  });

  it.each([401, 429, 500])("HTTP %s alone is never the version stop", (status) => {
    const frame = { ...recording("2.1.165").at(-1), api_error_status: status };
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(frame, "fixture")!;
    expect(events.find((event) => event.type === "error")?.request_refusal).toBeUndefined();
    expect(events.find((event) => event.type === "error")?.payload?.["api_error_status"]).toBe(
      status,
    );
  });

  // #318: the terminal structural status is the evidence. Every sentence here is
  // the same and names a 401, so no case can pass by its words.
  const WORDS = "API Error: 401 authentication_error (fixture sentence)";
  const typedBy = (over: Record<string, unknown>) =>
    withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      { ...recording("2.1.165").at(-1), result: WORDS, ...over },
      "fixture",
    )!
      .filter((event) => event.status?.error_category)
      .map((event) => [event.type, event.status?.error_category]);

  it("types a final HTTP 401 on its own error as the refused login, never as a retry notice (#318)", () => {
    expect(typedBy({ api_error_status: 401 })).toEqual([["error", "authentication_failed"]]);
    const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    const error = parse(
      { ...recording("2.1.165").at(-1), api_error_status: 401, result: "fixture" },
      "fixture",
    )!.find((event) => event.type === "error")!;
    EventSchema.parse(error);
    expect(error).toMatchObject({ error: "fixture", payload: { api_error_status: 401 } });
    expect(error.payload?.["api_retry"]).toBeUndefined();
    expect(error.transient ?? error.rate_limit).toBeUndefined();
  });

  it("reports HTTP 402 only as a billing refusal even when the text says 401 (#318)", () => {
    expect(typedBy({ api_error_status: 402 })).toEqual([["status", "billing_error"]]);
  });

  it.each([400, 403, 404, 429, 500, 529])(
    "a final HTTP %s is no refused login, whatever its words say (#318)",
    (api_error_status) => expect(typedBy({ api_error_status })).toEqual([]),
  );

  it("a cause already typed more exactly is not typed again by its HTTP 401 (#318)", () => {
    const api_error_status = 401;
    expect(typedBy({ api_error_status, api_error_code: "verification_required" })).toEqual([
      ["status", "verification_required"],
    ]);
    expect(
      typedBy({ api_error_status, api_error_code: "oauth_not_allowed_for_organization" }),
    ).toEqual([["status", "oauth_org_not_allowed"]]);
    expect(
      typedBy({
        api_error_status,
        result: "Your organization has disabled Claude subscription access for Claude Code",
      }),
    ).toEqual([["status", "oauth_org_not_allowed"]]);
    expect(typedBy({ api_error_status, api_error_code: "claude_code_version_too_old" })).toEqual(
      [],
    );
  });

  it("the real adapter/run loop carries an overload, the synthetic message and the final 401 apart (#318)", async () => {
    const events = await replayFailure(signal("scripted-overload-then-401"));
    for (const event of events) EventSchema.parse(event);
    expect(
      events
        .filter((event) => event.status?.error_category)
        .map((event) => [event.type, event.status?.error_category, event.payload?.["api_retry"]]),
    ).toEqual([
      ["status", "overloaded", true],
      ["error", "authentication_failed", undefined],
    ]);
    expect(events.at(-1)?.payload).toMatchObject({ exit_code: 1, harness_reported_error: true });
  });

  it("masks the parser's status copy of API-failure prose and keeps event order (INV-146)", () => {
    const secret = ["sk-ant-api03", "Cl4udeStatusCopy7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2"].join("-");
    const frame = { ...recording("2.1.165").at(-1), result: `API Error: 401 key ${secret}` };
    const plain = createClaudeParser()(frame, "fixture")!;
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(frame, "fixture")!;
    expect(events.map((event) => event.type)).toEqual([
      ...plain.filter((event) => event.type !== "error").map((event) => event.type),
      "error",
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(events.find((event) => event.payload?.["non_success_result"])?.text).toBe(
      "API Error: 401 key [redacted]",
    );
    // A structured-output status is the model's own JSON, not the failure prose.
    const so = { answer: `exact ${secret}` };
    const structured = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      { ...frame, structured_output: so },
      "fixture",
    )!;
    expect(structured.find((event) => event.payload?.["structured_output"])?.text).toBe(
      JSON.stringify(so),
    );
  });

  it.each(["2.1.288", "2.1.165"])(
    "marks and masks the CLI's synthetic API-error turn (%s) but never a model's message",
    (version) => {
      const secret = ["sk-ant-api03", "Cl4udeSyntheticTurn7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0"].join("-");
      const synthetic = structuredClone(recording(version)[1]!);
      expect(synthetic.message.model).toBe("<synthetic>");
      synthetic.message.content[0].text = `API Error: 401 key ${secret}`;
      const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
      // Typed: the words of a refusal are not an answer (a moved session's B reads it).
      expect(parse(synthetic, "fixture")!.find((event) => event.type === "message")).toMatchObject({
        text: "API Error: 401 key [redacted]",
        payload: { api_error_message: true },
      });
      const model = {
        type: "assistant",
        message: {
          model: "claude-fable-5-1",
          content: [{ type: "text", text: `const key = "${secret}";` }],
        },
      };
      const message = parse(model, "fixture")!.find((event) => event.type === "message");
      expect(message?.text).toBe(`const key = "${secret}";`);
      expect(message?.payload?.["api_error_message"]).toBeUndefined();
    },
  );

  it("a context-terminal API failure keeps its context owner and masks both prose copies", () => {
    const secret = ["sk-ant-api03", "Cl4udeContextTerminal7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5"].join("-");
    const frames = signal("terminal-prompt-too-long");
    const prose = `Prompt is too long; request authorized by ${secret}`;
    frames[1]!.message.content[0].text = prose;
    frames[2]!.result = prose;
    expect(frames[2]).toMatchObject({ is_error: true, api_error_status: 400 });
    const plain = frames.flatMap((frame) => createClaudeParser()(frame, "fixture") ?? []);
    const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    const events = frames.flatMap((frame) => parse(frame, "fixture") ?? []);
    expect(JSON.stringify(events)).not.toContain(secret);
    // Same events as the context owner emits: no added error, context kept.
    expect(events.map((event) => event.type)).toEqual(plain.map((event) => event.type));
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.find((event) => event.type === "context")?.context).toMatchObject({
      kind: "capacity_exhausted",
      cause: "prompt_too_long",
    });
    const masked = "Prompt is too long; request authorized by [redacted]";
    expect(events.find((event) => event.payload?.["non_success_result"])?.text).toBe(masked);
    expect(events.find((event) => event.type === "message")?.text).toBe(masked);
  });

  it("an API failure with an error subtype keeps the native cause, not the subtype label", () => {
    const frame = { ...recording("2.1.288").at(-1), subtype: "error_during_execution" };
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(frame, "fixture")!;
    expect(events.filter((event) => event.type === "error").map((event) => event.error)).toEqual([
      recording("2.1.288").at(-1)!.result,
    ]);
    expect(events.find((event) => event.type === "error")?.request_refusal?.kind).toBe(
      "vendor_cli_too_old",
    );
  });

  it("the real adapter/run loop retains the native sentence and terminal vendor evidence", async () => {
    const records = recording("2.1.165");
    const events = await replayFailure(records);
    expect(events.filter((event) => event.type === "error").map((event) => event.error)).toEqual([
      records.at(-1)!.result,
    ]);
    expect(events.at(-1)?.payload).toMatchObject({
      exit_code: 1,
      harness_reported_error: true,
      vendor_failure: { code: null, message: records.at(-1)!.result, source: "claude_stdout" },
    });
  });

  it.each(["cancel", "signal", "later-error"])(
    "does not attribute old vendor evidence to %s",
    async (ending) => {
      async function* events() {
        yield parseRecording("2.1.288").find((event) => event.type === "error")!;
        if (ending === "later-error")
          yield {
            type: "error" as const,
            session_id: "fixture",
            ts: new Date().toISOString(),
            error: "unrelated failure",
          };
        yield {
          type: "completed" as const,
          session_id: "fixture",
          ts: new Date().toISOString(),
          ...(ending === "cancel" ? { aborted: true } : {}),
          payload: {
            harness_reported_error: true,
            exit_code: 1,
            ...(ending === "signal" ? { exit_signal: "SIGKILL" } : {}),
          },
        };
      }
      const out = [];
      for await (const event of withClaudeVendorFailure(events())) out.push(event);
      expect(out[0]).toMatchObject({
        type: "error",
        payload: {
          vendor_failure: { code: "claude_code_version_too_old", source: "claude_stdout" },
        },
      });
      if (ending === "later-error")
        expect(out[1]).toMatchObject({ type: "error", error: "unrelated failure" });
      const completed = out.at(-1);
      expect(completed).toMatchObject({
        type: "completed",
        payload: { exit_code: 1, harness_reported_error: true },
      });
      expect(completed?.aborted).toBe(ending === "cancel" ? true : undefined);
      expect(completed?.payload?.["exit_signal"]).toBe(ending === "signal" ? "SIGKILL" : undefined);
      expect(completed?.payload?.["vendor_failure"]).toBeUndefined();
    },
  );
});

/** #318: the stdout result for a Claude subscription its organization does not
 * allow this client to use. The exact API error code is the evidence; the words
 * (neutral synthetic remedy text) only explain it. */
const DENIED_CODE = "oauth_not_allowed_for_organization";
const DENIED_WORDS =
  "Claude Code can't use your Claude subscription, usually because a payment is past due · fixture remedy";
const denied = (extra: Record<string, unknown> = {}) => ({
  ...recording("2.1.288").at(-1),
  api_error_status: 403,
  api_error_code: DENIED_CODE,
  result: DENIED_WORDS,
  ...extra,
});
const typedDenials = (events: HarnessEvent[]) =>
  events.filter((event) => event.status?.error_category === "oauth_org_not_allowed");

describe("Claude's exact subscription-denied API code (#318)", () => {
  it("is the existing typed subscription denial beside the vendor's own record, never transport", () => {
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      denied(),
      "fixture",
    )!;
    for (const event of events) EventSchema.parse(event);
    const [denial, ...more] = typedDenials(events);
    expect(more).toEqual([]);
    expect(denial).toMatchObject({
      type: "status",
      text: `entitlement: ${DENIED_WORDS}`,
      status: { kind: "api_retry", error_category: "oauth_org_not_allowed" },
      payload: { entitlement_denied: true },
    });
    const errors = events.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toBe(DENIED_WORDS);
    expect(errors[0]!.request_refusal).toBeUndefined();
    expect(errors[0]!.payload).toEqual({
      api_error_status: 403,
      vendor_failure: { code: DENIED_CODE, message: DENIED_WORDS, source: "claude_stdout" },
    });
    expect(events.indexOf(denial!)).toBeLessThan(events.indexOf(errors[0]!));
    expect(events.some((event) => event.final || event.transient || event.rate_limit)).toBe(false);
  });

  it("with the org-disabled words as well, is still one denial", () => {
    const words =
      "Your organization has disabled Claude subscription access for Claude Code · fixture remedy";
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      denied({ result: words }),
      "fixture",
    )!;
    expect(typedDenials(events)).toHaveLength(1);
    expect(events.find((event) => event.type === "error")?.payload?.["vendor_failure"]).toEqual({
      code: DENIED_CODE,
      message: words,
      source: "claude_stdout",
    });
  });

  it("masks a secret in the denial's copy of the words (INV-146)", () => {
    const secret = ["sk-ant-api03", "Cl4udeDeniedCopy7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Yc2"].join("-");
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      denied({ result: `${DENIED_WORDS} ${secret}` }),
      "fixture",
    )!;
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(typedDenials(events)[0]?.text).toBe(`entitlement: ${DENIED_WORDS} [redacted]`);
  });

  it("the real adapter/run loop carries the denial and the terminal vendor evidence", async () => {
    const [init, synthetic] = recording("2.1.288");
    const turn = structuredClone(synthetic!);
    turn.message.content[0].text = DENIED_WORDS;
    const records = [init!, turn, denied()];
    const events = await replayFailure(records);
    expect(typedDenials(events)).toMatchObject([{ payload: { entitlement_denied: true } }]);
    expect(events.at(-1)?.payload).toMatchObject({
      exit_code: 1,
      harness_reported_error: true,
      vendor_failure: { code: DENIED_CODE, message: DENIED_WORDS, source: "claude_stdout" },
    });
  });
});

/** The stdout result for an account whose replies the vendor holds until a
 * verification step: the shape of the 15 Nov 2026 incident (HTTP 403, exact
 * code `verification_required`, a portal link in the words). The code is the
 * evidence; the words (synthetic, with a fixture portal) are the diagnostic. */
const HELD_CODE = "verification_required";
const HELD_WORDS =
  "API Error: Your account can't receive replies from Claude right now. You can find the next step in the Anthropic Verification Portal: https://portal.example.test/verify?org=fixture";
const held = (extra: Record<string, unknown> = {}) => ({
  ...recording("2.1.288").at(-1),
  api_error_status: 403,
  api_error_code: HELD_CODE,
  result: HELD_WORDS,
  ...extra,
});
const typedHolds = (events: HarnessEvent[]) =>
  events.filter((event) => event.status?.error_category === HELD_CODE);

describe("Claude's exact verification-required API code", () => {
  it("is a typed account-wide denial under its own code, the vendor's words kept, never transport", () => {
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(held(), "fixture")!;
    for (const event of events) EventSchema.parse(event);
    expect(typedDenials(events)).toEqual([]);
    const [hold, ...more] = typedHolds(events);
    expect(more).toEqual([]);
    expect(hold).toMatchObject({
      type: "status",
      text: `verification: ${HELD_WORDS}`,
      status: { kind: "api_retry", error_category: HELD_CODE },
      payload: { entitlement_denied: true },
    });
    const errors = events.filter((event) => event.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toBe(HELD_WORDS);
    expect(errors[0]!.request_refusal).toBeUndefined();
    expect(errors[0]!.payload).toEqual({
      api_error_status: 403,
      vendor_failure: { code: HELD_CODE, message: HELD_WORDS, source: "claude_stdout" },
    });
    expect(events.indexOf(hold!)).toBeLessThan(events.indexOf(errors[0]!));
    expect(events.some((event) => event.final || event.transient || event.rate_limit)).toBe(false);
  });

  it("a retry frame naming the code, which the CLI may recover from, is no denial", () => {
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, error: HELD_CODE },
      "fixture",
    )!;
    expect(events).toHaveLength(1);
    expect(events[0]!.status?.error_category).toBe("unknown");
    expect(events[0]!.payload?.["entitlement_denied"]).toBeUndefined();
  });

  it("the real adapter/run loop carries the denial and the terminal vendor evidence", async () => {
    const [init] = recording("2.1.288");
    const records = [init!, held()];
    const events = await replayFailure(records);
    expect(typedHolds(events)).toMatchObject([{ payload: { entitlement_denied: true } }]);
    expect(events.at(-1)?.payload).toMatchObject({
      exit_code: 1,
      harness_reported_error: true,
      vendor_failure: { code: HELD_CODE, message: HELD_WORDS, source: "claude_stdout" },
    });
  });
});

describe.each([
  { reason: "subscription denial", frame: denied, words: DENIED_WORDS },
  { reason: "verification hold", frame: held, words: HELD_WORDS },
])("Claude requires a typed failure for a $reason", ({ frame, words }) => {
  it.each([
    { name: "no code", extra: { api_error_code: undefined }, code: null },
    {
      name: "another code",
      extra: { api_error_code: "permission_error" },
      code: "permission_error",
    },
    { name: "the code on an ordinary answer", extra: { is_error: false }, code: undefined },
  ])("ignores the same words with $name", ({ extra, code }) => {
    const events = withClaudeApiFailureParser(createClaudeParser(), binaryPath)(
      frame(extra),
      "fixture",
    )!;
    expect(typedHolds(events)).toEqual([]);
    expect(typedDenials(events)).toEqual([]);
    expect(events.some((event) => event.payload?.["entitlement_denied"] === true)).toBe(false);
    const errors = events.filter((event) => event.type === "error");
    const finals = events.filter((event) => event.final);
    if (code === undefined) {
      expect(errors).toEqual([]);
      expect(finals).toMatchObject([{ type: "message", text: words }]);
    } else {
      expect(finals).toEqual([]);
      expect(errors).toMatchObject([
        {
          error: words,
          payload: {
            api_error_status: 403,
            vendor_failure: { code, message: words, source: "claude_stdout" },
          },
        },
      ]);
    }
  });
});

describe("Claude delegated run content refusal handling", () => {
  it("observes mid-run refusal_retry without failing a recovered run, and hides synthetic refusal prose", () => {
    const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    const initEvents = parse(
      { type: "system", subtype: "init", claude_code_version: "2.1.358", model: "claude-opus-5-6" },
      "s1",
    )!;
    expect(initEvents[0]?.type).toBe("started");
    const retryEvents = parse(
      {
        type: "user",
        isSynthetic: true,
        refusal_retry: true,
        refused_message_id: "msg_mid_1",
        message: { role: "user", content: [{ type: "text", text: "Stopped by classifier" }] },
      },
      "s1",
    )!;
    expect(retryEvents).toMatchObject([
      {
        type: "status",
        payload: { code: "claude_refusal_retry", refused_message_id: "msg_mid_1" },
      },
    ]);
    const syntheticEvents = parse(
      {
        type: "assistant",
        message: {
          model: "<synthetic>",
          stop_reason: "refusal",
          stop_details: { type: "refusal", category: "frontier_llm" },
          content: [{ type: "text", text: "Refusal text that must not become author message" }],
        },
      },
      "s1",
    )!;
    expect(syntheticEvents.some((e) => e.type === "message")).toBe(false);
    expect(syntheticEvents).toMatchObject([
      {
        type: "status",
        payload: { code: "claude_synthetic_refusal", refusal_category: "frontier_llm" },
      },
    ]);
    const recoveredResult = parse(
      {
        type: "result",
        subtype: "success",
        is_error: false,
        stop_reason: "end_turn",
        result: "Completed after retry.",
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
      "s1",
    )!;
    expect(recoveredResult.some((e) => e.type === "error")).toBe(false);
    expect(recoveredResult.find((e) => e.final)).toMatchObject({
      type: "message",
      text: "Completed after retry.",
    });
  });

  it("emits typed provider_refused request_refusal on terminal stop_reason=refusal with null api_error_status", () => {
    const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    parse({ type: "system", subtype: "init", claude_code_version: "2.1.358" }, "s2");
    parse(
      {
        type: "user",
        isSynthetic: true,
        refusal_retry: true,
        refused_message_id: "msg_term_1",
        message: { role: "user", content: [{ type: "text", text: "Stopped." }] },
      },
      "s2",
    );
    const sysEvents = parse(
      {
        type: "system",
        subtype: "model_refusal_no_fallback",
        original_model: "claude-opus-5-6",
        api_refusal_category: "reasoning_extraction",
      },
      "s2",
    )!;
    expect(sysEvents).toMatchObject([
      {
        type: "status",
        payload: { code: "model_refusal_no_fallback", refusal_category: "reasoning_extraction" },
      },
    ]);
    const termEvents = parse(
      {
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: null,
        stop_reason: "refusal",
        result: "Unable to comply.",
        usage: {
          input_tokens: 50,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
      "s2",
    )!;
    for (const event of termEvents) EventSchema.parse(event);
    expect(termEvents.some((e) => e.type === "usage")).toBe(true);
    expect(termEvents.some((e) => e.final)).toBe(false);
    const error = termEvents.find((e) => e.type === "error")!;
    expect(error).toMatchObject({
      request_refusal: {
        kind: "provider_refused",
        source: "claude_stdout",
        cause: "content_filter",
      },
      payload: {
        stop_reason: "refusal",
        refusal_category: "reasoning_extraction",
        refusal_retries: 1,
      },
    });
  });

  it("does not emit org-entitlement denial from refusal prose and redacts secret-shaped refusal diagnostics", () => {
    const parse = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    parse({ type: "system", subtype: "init", claude_code_version: "2.1.358" }, "s3");
    const secret = "sk-ant-api03-topsecretpayload9999999999";
    const sysEvents = parse(
      {
        type: "system",
        subtype: "model_refusal_no_fallback",
        original_model: `claude-${secret}`,
        api_refusal_category: secret,
      },
      "s3",
    )!;
    expect(JSON.stringify(sysEvents)).not.toContain("topsecretpayload");
    const termEvents = parse(
      {
        type: "result",
        subtype: "success",
        is_error: false,
        api_error_status: null,
        stop_reason: "refusal",
        result: "Your organization has disabled Claude subscription access for Claude Code.",
        usage: {
          input_tokens: 10,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
      "s3",
    )!;
    expect(
      termEvents.some(
        (e) =>
          e.status?.error_category === "oauth_org_not_allowed" ||
          e.payload?.["code"] === "oauth_org_not_allowed",
      ),
    ).toBe(false);
    expect(JSON.stringify(termEvents)).not.toContain("topsecretpayload");
    expect(termEvents.find((e) => e.type === "error")?.request_refusal).toMatchObject({
      kind: "provider_refused",
      source: "claude_stdout",
      cause: "content_filter",
    });
  });

  it("replays recorded stock Claude Code 2.1.358 refusal-retry fixtures (recovered and terminal)", () => {
    const readFixture = (name: string) =>
      readFileSync(new URL(`../fixtures/signals/${name}`, import.meta.url), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));

    // 1. Mid-run refusal_retry that recovered on Response #2: status observed, zero error, final message kept.
    const parseRec = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    const recEvents = readFixture("refusal-retry-recovered-2.1.358.jsonl").flatMap(
      (frame) => parseRec(frame, "fix-rec") ?? [],
    );
    for (const ev of recEvents) EventSchema.parse(ev);
    expect(recEvents.some((e) => e.payload?.["code"] === "claude_refusal_retry")).toBe(true);
    expect(recEvents.some((e) => e.type === "error")).toBe(false);
    expect(recEvents.find((e) => e.final)).toMatchObject({
      type: "message",
      text: "Recovered after refusal retry.",
    });

    // 2. Terminal double refusal: synthetic refusal demoted to status, one typed provider_refused error, no final message.
    const parseTerm = withClaudeApiFailureParser(createClaudeParser(), binaryPath);
    const termEvents = readFixture("refusal-retry-terminal-2.1.358.jsonl").flatMap(
      (frame) => parseTerm(frame, "fix-term") ?? [],
    );
    for (const ev of termEvents) EventSchema.parse(ev);
    expect(termEvents.some((e) => e.payload?.["code"] === "claude_refusal_retry")).toBe(true);
    expect(termEvents.some((e) => e.payload?.["code"] === "model_refusal_no_fallback")).toBe(true);
    expect(termEvents.some((e) => e.payload?.["code"] === "claude_synthetic_refusal")).toBe(true);
    expect(termEvents.some((e) => e.type === "message")).toBe(false);
    expect(termEvents.filter((e) => e.type === "error")).toMatchObject([
      {
        request_refusal: {
          kind: "provider_refused",
          source: "claude_stdout",
          cause: "content_filter",
        },
        payload: { stop_reason: "refusal", refusal_retries: 1 },
      },
    ]);
  });
});
