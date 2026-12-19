import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCliHarness } from "@claudexor/core";
import type { HarnessEvent } from "@claudexor/schema";
import { HarnessEvent as EventSchema, HarnessRunSpec, RunEvent } from "@claudexor/schema";
import { createAgyNativeCompletion } from "./native-completion.js";
import { parseAgyEvent } from "./parse.js";

// Sanitized minimal vendor diagnostic retained from an observed zero-exit
// AGY headless turn. No operator paths, account names, work orders or tool ids.
const diagnostic =
  'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. read_file(<target>)).';
const event = (value: Partial<HarnessEvent>): HarnessEvent => ({
  type: "completed",
  session_id: "test",
  ts: "2026-10-15T00:00:00Z",
  ...value,
});
async function replay(events: HarnessEvent[]) {
  const out = [];
  for await (const e of createAgyNativeCompletion().wrap(
    (async function* () {
      yield* events;
    })(),
  ))
    out.push(EventSchema.parse(e));
  return out;
}
describe("AGY native permission evidence", () => {
  it("replays the native completion from the sanitized historical normalized recording", async () => {
    const rows = readFileSync(
      new URL("./test-support/normalized/headless-permission-denial.jsonl", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => RunEvent.parse(JSON.parse(line)));
    expect(rows.map((row) => row.seq)).toEqual([20, 21, 22, 23]);
    // Historical error prose is evidence of what the old adapter said, not
    // today's classifier. Raw vendor stdout was not retained for this capture.
    expect(rows[0]!.payload["title"]).toContain("commonly a vendor soft-deny");
    const completion = EventSchema.parse(rows[2]!.payload);
    const out = await replay([completion]);
    expect(out[0]).toMatchObject({
      type: "error",
      permission_denial: { permission: "read_file", source: "agy_native_stderr" },
    });
    expect(out.at(-1)).toMatchObject({ type: "completed", payload: { exit_code: 0 } });
    expect(rows[3]!.payload["retry"]).toBe(1); // old behavior, not a current retry expectation
  });
  it.each([false, undefined])(
    "does not promote narration (final=%s) over a native denial",
    async (final) => {
      const out = await replay([
        event({ type: "message", text: "I will read the requested file.", final }),
        event({ payload: { stderr_tail: diagnostic, exit_code: 0 } }),
      ]);
      expect(out[1]).toMatchObject({
        type: "error",
        permission_denial: { permission: "read_file" },
      });
      expect(out.some((e) => e.type === "message" && e.final)).toBe(false);
    },
  );
  it("classifies only the native diagnostic, not empty output or model prose", async () => {
    for (const text of [
      "",
      "no output produced",
      "permission denied",
      "Some tool required permission",
    ]) {
      const out = await replay([event({ payload: { stderr_tail: text, exit_code: 0 } })]);
      expect(out.some((e) => e.permission_denial)).toBe(false);
    }
    const prose = await replay([
      event({ type: "message", text: diagnostic, final: true }),
      event({}),
    ]);
    expect(prose).toMatchObject([
      { type: "message", text: diagnostic, final: true },
      { type: "completed" },
    ]);
    expect(prose.some((e) => e.permission_denial)).toBe(false);
    const out = await replay([event({ payload: { stderr_tail: diagnostic, exit_code: 0 } })]);
    expect(out[0]).toMatchObject({
      type: "error",
      permission_denial: { permission: "read_file", source: "agy_native_stderr" },
    });
    expect(out.at(-1)!.type).toBe("completed");
    expect(out[0]).not.toHaveProperty("tool");
  });
  it("threads the try's voiced vendor failure onto the ONE completed (zero exit included)", async () => {
    const vendor = { code: "ERROR", message: "words", source: "agy_result" };
    const errored = event({ type: "error", error: "words", payload: { vendor_failure: vendor } });
    const out = await replay([
      errored,
      event({ payload: { exit_code: 0, harness_reported_error: true } }),
    ]);
    expect(out.filter((e) => e.type === "completed")).toHaveLength(1);
    expect(out.filter((e) => e.type === "error")).toHaveLength(1);
    expect(out.at(-1)).toMatchObject({
      type: "completed",
      payload: { exit_code: 0, harness_reported_error: true, vendor_failure: vendor },
    });
    for (const completed of [
      event({ aborted: true, payload: { exit_code: 0, harness_reported_error: true } }),
      event({ payload: { exit_signal: "SIGKILL", harness_reported_error: true } }),
      event({ payload: { exit_code: 0 } }),
    ]) {
      const kept = await replay([errored, completed]);
      expect(kept).toMatchObject([{ type: "error", error: "words" }, completed]);
      expect(kept.at(-1)?.payload?.vendor_failure).toBeUndefined();
    }
    // A later typed final supersedes the earlier failure.
    const superseded = await replay([
      errored,
      event({ type: "message", text: "answer", final: true }),
      event({ payload: { exit_code: 0, harness_reported_error: true } }),
    ]);
    expect(superseded).toMatchObject([
      { type: "message", text: "answer", final: true },
      { type: "completed", payload: { exit_code: 0 } },
    ]);
    expect(superseded.at(-1)?.payload?.vendor_failure).toBeUndefined();
    expect(superseded.at(-1)?.payload?.harness_reported_error).toBeUndefined();
  });

  it("a stream without its terminal result is one honest error; aborted or already-failed tries get none", async () => {
    const fragment = event({ type: "message", text: "partial", payload: { delta: true } });
    const out = await replay([fragment, event({ payload: { exit_code: 0 } })]);
    expect(out.map((e) => e.type)).toEqual(["message", "error", "completed"]);
    expect(out[1]!.error).toContain("agy ended without its terminal result");
    expect(out[1]).not.toHaveProperty("permission_denial");
    for (const ended of [
      [fragment, event({ aborted: true })],
      [fragment, event({ payload: { aborted: true } })],
      [fragment, event({ type: "error", error: "exited 1" }), event({ payload: { exit_code: 1 } })],
      [event({ type: "message", text: "final", final: true }), event({})],
    ]) {
      const expected = structuredClone(ended);
      expect(await replay(ended)).toEqual(expected);
    }
  });

  it("a typed final of a turn the native diagnostic says agy ended is evidence, never an answer (#818)", async () => {
    const answer = event({ type: "message", text: "A useful partial answer", final: true });
    const usage = event({ type: "usage", usage: { input_tokens: 1, output_tokens: 1 } });
    const out = await replay([
      answer,
      usage,
      event({ payload: { stderr_tail: diagnostic, exit_code: 0 } }),
    ]);
    // Held until the process ended: the retained text, its usage, ONE refusal.
    expect(out.map((e) => e.type)).toEqual(["message", "usage", "error", "completed"]);
    expect(out[0]).toMatchObject({
      text: "A useful partial answer",
      payload: { buffered: true, non_success_result: true },
    });
    expect(out[0]!.final).toBeUndefined();
    expect(out[2]).toMatchObject({
      type: "error",
      permission_denial: { permission: "read_file", source: "agy_native_stderr" },
      payload: { code: "permission_denied", denied_actions: ["read_file"] },
    });
    // Without the diagnostic the final passes on first, then its usage.
    const clean = await replay([answer, usage, event({ payload: { exit_code: 0 } })]);
    expect(clean.map((e) => [e.type, e.final === true])).toEqual([
      ["message", true],
      ["usage", false],
      ["completed", false],
    ]);
  });

  it("adds no second refusal when the parser typed it from result.denied_actions", async () => {
    const parse = parseAgyEvent(
      {
        event: "result",
        result: {
          status: "SUCCESS",
          response: "",
          denied_actions: [{ action: "command", display_name: "Bash" }],
          usage: { input_tokens: 2, output_tokens: 1 },
        },
      },
      "test",
    )!;
    const commandDiagnostic = diagnostic.replace('"read_file"', '"command"');
    const out = await replay([...parse, event({ payload: { stderr_tail: commandDiagnostic } })]);
    const refusals = out.filter((e) => e.permission_denial);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.permission_denial).toEqual({
      permission: "command",
      source: "agy_result_denied_actions",
    });
  });
  it.each(["view_file", "write_to_file"])(
    "keeps DONE without output unconfirmed for %s",
    (name) => {
      const out = parseAgyEvent(
        {
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "DONE",
            tool_info: { name, parameters: { TargetFile: "/fixture/input.md" } },
          },
        },
        "test",
      )!;
      expect(out).toMatchObject([{ type: "status", payload: { native_tool_state: "DONE" } }]);
      expect(out.some((e) => e.type === "tool_result" || e.type === "file_change")).toBe(false);
    },
  );
  it("keeps DONE with actual read/write output as successful tool evidence", () => {
    for (const name of ["view_file", "write_to_file"]) {
      const out = parseAgyEvent(
        {
          event: "step_update",
          step_update: {
            step_type: "tool",
            state: "DONE",
            tool_info: {
              name,
              parameters: { TargetFile: "/fixture/input.md" },
              output: "actual tool output",
            },
          },
        },
        "test",
      )!.map((e) => EventSchema.parse(e));
      expect(out[0]).toMatchObject({
        type: "tool_result",
        tool: { name, status: "ok", content_summary: "actual tool output" },
      });
      expect(out.filter((e) => e.type === "file_change")).toEqual(
        name === "write_to_file"
          ? [expect.objectContaining({ payload: { path: "/fixture/input.md", tool: name } })]
          : [],
      );
      expect(out.some((e) => e.type === "status" || e.type === "error")).toBe(false);
    }
  });

  it("supersedes empty-success cause-unknown when native stderr reports permission denial", async () => {
    const emptySuccess = parseAgyEvent(
      { event: "result", result: { status: "SUCCESS", response: "" } },
      "test",
    )!;
    const withDenial = await replay([
      ...emptySuccess,
      event({ payload: { stderr_tail: diagnostic, exit_code: 0 } }),
    ]);
    const errors = withDenial.filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      type: "error",
      permission_denial: { permission: "read_file", source: "agy_native_stderr" },
      payload: { code: "permission_denied" },
    });
    expect(errors[0]!.error).not.toContain("cause unknown");

    const withoutDenial = await replay([...emptySuccess, event({ payload: { exit_code: 0 } })]);
    expect(withoutDenial.map((e) => e.type)).toEqual(["error", "completed"]);
    const unknownErrors = withoutDenial.filter((e) => e.type === "error");
    expect(unknownErrors).toHaveLength(1);
    expect(unknownErrors[0]!.error).toContain("cause unknown");
    expect(unknownErrors[0]!.permission_denial).toBeUndefined();

    const afterError = await replay([
      ...emptySuccess,
      event({ type: "error", error: "downstream failure" }),
      event({ payload: { exit_code: 1 } }),
    ]);
    expect(afterError).toMatchObject([
      { type: "error", error: "downstream failure" },
      { type: "completed", payload: { exit_code: 1 } },
    ]);

    const completion = createAgyNativeCompletion();
    completion.observeStderr(diagnostic);
    const liveWithoutCompleted: HarnessEvent[] = [];
    for await (const e of completion.wrap(
      (async function* () {
        yield* emptySuccess;
      })(),
    ))
      liveWithoutCompleted.push(EventSchema.parse(e));
    expect(liveWithoutCompleted.filter((e) => e.type === "error")).toEqual([
      expect.objectContaining({
        permission_denial: { permission: "read_file", source: "agy_native_stderr" },
        payload: { code: "permission_denied", denied_actions: ["read_file"] },
      }),
    ]);
  });
});

describe("AGY explicit not-retryable record (vendor stderr `AGY_ERROR` line)", () => {
  // Neutral synthetic records in the vendor's documented shape; no recorded words or ids.
  const record = (fields: Record<string, unknown>) => `AGY_ERROR: ${JSON.stringify(fields)}`;
  const failed = (stderr_tail: string, extra: Record<string, unknown> = {}) => [
    event({ type: "error", error: "agy terminal status ERROR" }),
    event({ payload: { stderr_tail, exit_code: 3, harness_reported_error: true, ...extra } }),
  ];
  const refusals = (out: HarnessEvent[]) => out.filter((e) => e.request_refusal);

  it("an explicit retryable:false on a failed try is the vendor's typed refusal", async () => {
    const out = await replay(
      failed(
        `warning: earlier line\n${record({ short_error: "fixture refusal words", retryable: false, error_id: "fixture-id-1" })}`,
      ),
    );
    expect(refusals(out)).toEqual([
      expect.objectContaining({
        type: "error",
        error: "agy marked the failed request not retryable: fixture refusal words",
        request_refusal: {
          kind: "vendor_not_retryable",
          source: "agy_stderr",
          error_id: "fixture-id-1",
        },
      }),
    ]);
    expect(out.at(-1)).toMatchObject({ type: "completed", payload: { exit_code: 3 } });
  });

  /** Live stderr lines, then the try's completion with its replayed `tail`. */
  async function live(lines: readonly string[], tail = "") {
    const completion = createAgyNativeCompletion();
    for (const line of lines) completion.observeStderr(line);
    const out = [];
    for await (const e of completion.wrap(
      (async function* () {
        yield* failed(tail);
      })(),
    ))
      out.push(e);
    return refusals(out);
  }
  const no = record({ short_error: "x", retryable: false });
  const yes = record({ short_error: "x", retryable: true });
  const unreadable = 'AGY_ERROR: {"short_error":"x","retryable":false';

  it("the last line with the marker decides, read live or from the replayed tail", async () => {
    expect(await live([no, yes])).toEqual([]);
    expect(await live([yes, no])).toHaveLength(1);
    expect(await replay(failed(`${yes}\n${no}`)).then(refusals)).toHaveLength(1);
    expect(await replay(failed(`${no}\n${yes}`)).then(refusals)).toEqual([]);
  });

  it("a later unreadable record makes the verdict unknown; other lines change nothing", async () => {
    // Live, and in the replayed tail: an earlier `false` does not survive it.
    expect(await live([no, unreadable])).toEqual([]);
    expect(await live([no, "AGY_ERROR: [false]"])).toEqual([]);
    expect(await replay(failed(`${no}\n${unreadable}`)).then(refusals)).toEqual([]);
    // Lines without the marker after it, live or replayed, keep the refusal.
    expect(await live([no, "warning: retrying later", "_ERROR: {}"])).toHaveLength(1);
    expect(await replay(failed(`${no}\nwarning: unrelated line`)).then(refusals)).toHaveLength(1);
    // A replayed tail whose lines lost the marker (cut) or hold no record keeps
    // the live verdict, either way.
    expect(await live([no], "...rror: {}\nwarning")).toHaveLength(1);
    expect(await live([yes], "warning only")).toEqual([]);
    // The same last record seen live and again in the tail counts once.
    expect(await live([no], no)).toHaveLength(1);
  });

  it.each([
    ["retryable true", record({ short_error: "x", retryable: true })],
    ["no retryable field (the minimal form)", record({ short_error: "x" })],
    ["a non-boolean retryable", record({ short_error: "x", retryable: "false" })],
    ["malformed JSON", 'AGY_ERROR: {"short_error":"x","retryable":false'],
    ["a cut tail without the marker", '_ERROR: {"short_error":"x","retryable":false}'],
    ["an array", "AGY_ERROR: [false]"],
    ["text after the marker on another word", `note ${record({ retryable: false })}`],
  ])("%s decides nothing", async (_label, line) => {
    expect(refusals(await replay(failed(line)))).toEqual([]);
  });

  it("is read only from stderr of a try that voiced its failure, never from model text", async () => {
    const line = record({ short_error: "x", retryable: false });
    // Model text carrying the same line is answer material, not a vendor record.
    const answer = await replay([
      event({ type: "message", text: line, final: true }),
      event({ payload: { exit_code: 0 } }),
    ]);
    expect(answer).toMatchObject([
      { type: "message", text: line, final: true },
      { type: "completed" },
    ]);
    expect(refusals(answer)).toEqual([]);
    // A real failure makes the refusal path eligible. A quote in model text still cannot supply it.
    const quoted = await replay([
      event({ type: "message", text: line, payload: { delta: true } }),
      ...failed("unrelated"),
    ]);
    expect(refusals(quoted)).toEqual([]);
    expect(quoted).toMatchObject([
      { type: "message", text: line, payload: { delta: true } },
      { type: "error", error: "agy terminal status ERROR" },
      { type: "completed", payload: { harness_reported_error: true, exit_code: 3 } },
    ]);
    // A warning the session continued past (no voiced error), an abort, a signal kill.
    for (const payload of [
      { stderr_tail: line, exit_code: 0 },
      { stderr_tail: line, exit_code: 3, harness_reported_error: true, aborted: true },
      { stderr_tail: line, harness_reported_error: true, exit_signal: "SIGKILL" },
    ])
      expect(refusals(await replay([event({ payload })]))).toEqual([]);
  });
});

describe("AGY CLI without session settings (#653)", () => {
  // The 1.5.0 shape of an unknown flag (recorded with a made-up flag): the
  // rejection line, then usage text long enough to evict it from the run
  // loop's 1000-character exit detail. Exit 2, no stdout.
  const usage = Array.from(
    { length: 30 },
    (_, i) => `  --flag-${i}    help text ${"·".repeat(60)}`,
  );
  async function exitWith(firstLine: string) {
    const completion = createAgyNativeCompletion();
    const out: HarnessEvent[] = [];
    for await (const e of completion.wrap(
      runCliHarness({
        bin: process.execPath,
        args: [
          "-e",
          `process.stderr.write(${JSON.stringify([firstLine, "Usage of agy:", ...usage].join("\n") + "\n")}); process.exit(2);`,
        ],
        input: "",
        spec: HarnessRunSpec.parse({
          session_id: "s",
          intent: "explain",
          prompt: "x",
          cwd: process.cwd(),
        }),
        label: "agy",
        observeStderr: completion.observeStderr,
        parseStderrFailure: completion.parseStderrFailure,
        parseEvent: () => [],
      }),
    ))
      out.push(e);
    return out;
  }

  it("names the missing session settings instead of the usage tail", async () => {
    const out = await exitWith("flags provided but not defined: -settings");
    const errors = out.filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      payload: { code: "agy_session_settings_unsupported" },
      error: expect.stringContaining("readonly runs need agy 1.4.10 or newer"),
    });
    expect(out.at(-1)?.type).toBe("completed");
  });

  it("leaves any other rejected flag to the run loop's own exit error", async () => {
    const out = await exitWith("flags provided but not defined: -claudexor-unknown-flag");
    const errors = out.filter((e) => e.type === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toMatch(/^agy exited with code 2: /);
    expect(errors[0]!.payload?.["code"]).toBeUndefined();
  });
});

describe("AGY quota refusals on stderr and AGY_ERROR retryable:false suppression (#819)", () => {
  const thirdPartyShort =
    "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h44m33s.";
  const agyErrorLine = (fields: Record<string, unknown>) => `AGY_ERROR: ${JSON.stringify(fields)}`;

  it.each([thirdPartyShort, "generic retry refusal"])(
    "keeps a classified result quota ahead of a retryable:false stderr record (%#)",
    async (short_error) => {
      const resultError = parseAgyEvent(
        {
          event: "result",
          result: {
            status: "ERROR",
            response: "",
            error: "Third-party quota reached. Please switch to Gemini models. Resets in 3h44m33s.",
          },
        },
        "test",
      )!;
      const out = await replay([
        ...resultError,
        event({
          payload: {
            exit_code: 3,
            harness_reported_error: true,
            stderr_tail: agyErrorLine({
              short_error,
              status: "RESOURCE_EXHAUSTED",
              error_code: 429,
              retryable: false,
              error_id: "fixture-429-1",
            }),
          },
        }),
      ]);
      expect(out.filter((e) => e.request_refusal)).toEqual([]);
      const limits = out.filter((e) => e.rate_limit);
      expect(limits).toHaveLength(1);
      expect(limits[0]?.payload?.vendor_failure).toMatchObject({
        source: "agy_result",
        message: "Third-party quota reached. Please switch to Gemini models. Resets in 3h44m33s.",
      });
      expect(limits[0]?.rate_limit).toMatchObject({
        applies_to_model_prefixes: ["claude-", "gpt-"],
        retry_delay_ms: (3 * 3600 + 44 * 60 + 33) * 1000,
      });
    },
  );

  it("classifies quota from AGY_ERROR when result.error was generic and suppresses vendor_not_retryable", async () => {
    const out = await replay([
      event({ type: "error", error: "agy terminal status ERROR" }),
      event({
        payload: {
          exit_code: 3,
          harness_reported_error: true,
          stderr_tail: agyErrorLine({
            short_error: thirdPartyShort,
            status: "RESOURCE_EXHAUSTED",
            error_code: 429,
            retryable: false,
            error_id: "fixture-429-2",
          }),
        },
      }),
    ]);
    expect(out.filter((e) => e.request_refusal)).toEqual([]);
    const limitEv = out.find((e) => e.rate_limit);
    expect(limitEv).toMatchObject({
      type: "error",
      rate_limit: {
        applies_to_model_prefixes: ["claude-", "gpt-"],
        retry_delay_ms: (3 * 3600 + 44 * 60 + 33) * 1000,
      },
      payload: {
        vendor_failure: {
          code: "RESOURCE_EXHAUSTED",
          source: "agy_stderr",
        },
      },
    });
  });

  async function stderrExit(line: string) {
    const completion = createAgyNativeCompletion();
    const out: HarnessEvent[] = [];
    for await (const e of completion.wrap(
      runCliHarness({
        bin: process.execPath,
        args: ["-e", `process.stderr.write(${JSON.stringify(line + "\n")}); process.exit(3);`],
        input: "",
        spec: HarnessRunSpec.parse({
          session_id: "s-stderr-quota",
          intent: "explain",
          prompt: "x",
          cwd: process.cwd(),
        }),
        label: "agy",
        observeStderr: completion.observeStderr,
        parseStderrFailure: completion.parseStderrFailure,
        parseEvent: () => [],
      }),
    ))
      out.push(EventSchema.parse(e));
    return out;
  }

  it.each([
    [
      "AGY_ERROR JSON with retryable:false",
      agyErrorLine({
        short_error: thirdPartyShort,
        status: "RESOURCE_EXHAUSTED",
        error_code: 429,
        retryable: false,
      }),
    ],
    [
      "plain stderr error line",
      "error: Third-party quota reached. Please switch to Gemini models. Resets in 3h44m33s.",
    ],
  ])(
    "classifies stderr-only nonzero exit (%s) without vendor_not_retryable",
    async (_label, line) => {
      const out = await stderrExit(line);
      expect(out.filter((e) => e.request_refusal)).toEqual([]);
      const limits = out.filter((e) => e.rate_limit);
      expect(limits).toHaveLength(1);
      expect(limits[0]?.rate_limit).toMatchObject({
        applies_to_model_prefixes: ["claude-", "gpt-"],
        retry_delay_ms: (3 * 3600 + 44 * 60 + 33) * 1000,
      });
      // Stderr-only classified quota preserves vendor_failure on completed (#819).
      expect(out.at(-1)).toMatchObject({
        type: "completed",
        payload: {
          exit_code: 3,
          harness_reported_error: true,
          vendor_failure: { source: "agy_stderr" },
        },
      });
    },
  );

  it("enriches a durationless result.error with the reset duration from a compatible AGY_ERROR", async () => {
    const briefResult = parseAgyEvent(
      {
        event: "result",
        result: {
          status: "ERROR",
          response: "",
          error: "Third-party quota reached. Please switch to Gemini models.",
        },
      },
      "test",
    )!;
    const out = await replay([
      ...briefResult,
      event({
        payload: {
          exit_code: 3,
          harness_reported_error: true,
          stderr_tail: agyErrorLine({
            short_error:
              "RESOURCE_EXHAUSTED (code 429): Third-party quota reached. Resets in 3h32m4s.",
            status: "RESOURCE_EXHAUSTED",
            error_code: 429,
            retryable: false,
            error_id: "fixture-enrich-1",
          }),
        },
      }),
    ]);
    expect(out.filter((e) => e.request_refusal)).toEqual([]);
    const limits = out.filter((e) => e.rate_limit);
    expect(limits).toHaveLength(1);
    expect(limits[0]?.rate_limit).toMatchObject({
      applies_to_model_prefixes: ["claude-", "gpt-"],
      retry_delay_ms: (3 * 3600 + 32 * 60 + 4) * 1000,
    });
    expect(limits[0]?.payload?.vendor_failure).toEqual({
      source: "agy_result",
      message: "Third-party quota reached. Please switch to Gemini models.",
      code: "ERROR",
    });
    expect(limits[0]?.rate_limit?.resets_at).toBe("2026-10-15T03:32:04.000Z");
    expect(limits[0]?.rate_limit?.reopening).toBeUndefined();
  });

  it("lets a later non-quota terminal failure supersede an earlier quota step and keep vendor_not_retryable", async () => {
    const quotaStep = parseAgyEvent(
      {
        event: "step_update",
        step_update: {
          step_index: 1,
          step_type: "error",
          state: "ERROR",
          error: "Third-party quota reached. Resets in 3h32m4s.",
        },
      },
      "test",
    )!;
    const invalidResult = parseAgyEvent(
      {
        event: "result",
        result: { status: "ERROR", response: "", error: "INVALID_ARGUMENT: bad tool schema" },
      },
      "test",
    )!;
    const invalidAgyError = agyErrorLine({
      short_error: "INVALID_ARGUMENT: bad tool schema",
      status: "INVALID_ARGUMENT",
      retryable: false,
      error_id: "fixture-invalid-arg",
    });

    // Case 1: quota step followed by non-quota result.error + AGY_ERROR retryable:false
    const withResult = await replay([
      ...quotaStep,
      ...invalidResult,
      event({
        payload: {
          exit_code: 3,
          harness_reported_error: true,
          stderr_tail: invalidAgyError,
        },
      }),
    ]);
    expect(withResult.filter((e) => e.rate_limit)).toEqual([]);
    expect(withResult.filter((e) => e.request_refusal)).toEqual([
      expect.objectContaining({
        request_refusal: {
          kind: "vendor_not_retryable",
          source: "agy_stderr",
          error_id: "fixture-invalid-arg",
        },
      }),
    ]);

    // Case 2: quota step with no result frame, superseded by non-quota AGY_ERROR retryable:false
    const withoutResult = await replay([
      ...quotaStep,
      event({
        payload: {
          exit_code: 3,
          harness_reported_error: true,
          stderr_tail: invalidAgyError,
        },
      }),
    ]);
    expect(withoutResult.filter((e) => e.rate_limit)).toEqual([]);
    expect(withoutResult.filter((e) => e.request_refusal)).toHaveLength(1);
  });

  it.each([true, false])(
    "ignores stale stderr quota warnings around a transport error (warning first: %s)",
    async (first) => {
      const warning = "warning: Third-party quota reached. Resets in 3h32m4s.";
      const error = "error: connection reset by peer";
      const staleStderr = (first ? [warning, error] : [error, warning]).join("\n");
      // Voiced result error with stale warning in stderr_tail:
      const voiced = await replay([
        event({ type: "error", error: "connection reset by peer" }),
        event({
          payload: {
            exit_code: 3,
            harness_reported_error: true,
            stderr_tail: staleStderr,
          },
        }),
      ]);
      expect(voiced.filter((e) => e.rate_limit)).toEqual([]);

      expect(voiced[0]).toMatchObject({ type: "error", error: "connection reset by peer" });
      const out = await stderrExit(staleStderr);
      expect(out).toMatchObject([
        { type: "error", error: `agy exited with code 3: ${staleStderr}` },
        { type: "completed", payload: { exit_code: 3, stderr_tail: staleStderr } },
      ]);
      expect(out.filter((e) => e.rate_limit)).toEqual([]);
      expect(out.at(-1)?.payload?.["vendor_failure"]).toBeUndefined();
      expect(out.at(-1)?.payload?.["harness_reported_error"]).toBeUndefined();
    },
  );

  it("downgrades a held typed final to retained evidence when a terminal quota error follows on the same turn", async () => {
    vi.useFakeTimers();
    try {
      const quotaLine = agyErrorLine({
        short_error: thirdPartyShort,
        status: "RESOURCE_EXHAUSTED",
        error_code: 429,
        retryable: false,
        error_id: "fixture-held-final-429",
      });
      const completion = createAgyNativeCompletion();
      const out: HarnessEvent[] = [];
      // Let the loop derive harness_reported_error from a real ERROR frame.
      const stream = runCliHarness({
        bin: "agy",
        args: [],
        input: "",
        label: "agy",
        spec: HarnessRunSpec.parse({
          session_id: "test",
          intent: "explain",
          prompt: "x",
          cwd: process.cwd(),
        }),
        parseEvent: parseAgyEvent,
        observeStderr: completion.observeStderr,
        parseStderrFailure: completion.parseStderrFailure,
        spawn: async function* () {
          vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
          yield {
            type: "stdout",
            line: JSON.stringify({
              event: "result",
              result: {
                status: "SUCCESS",
                response: "Partial final before exit 3.",
                usage: { input_tokens: 10, output_tokens: 5 },
              },
            }),
          };
          yield { type: "stderr", line: quotaLine };
          vi.setSystemTime(new Date("2026-12-09T12:01:00.000Z"));
          yield {
            type: "stdout",
            line: JSON.stringify({
              event: "result",
              result: { status: "ERROR", response: "", error: "" },
            }),
          };
          yield { type: "exit", code: 3, signal: null };
        },
      });
      for await (const e of completion.wrap(stream)) out.push(EventSchema.parse(e));
      expect(out).toMatchObject([
        {
          type: "message",
          text: "Partial final before exit 3.",
          payload: { buffered: true, non_success_result: true },
        },
        { type: "usage", usage: { input_tokens: 10, output_tokens: 5 } },
        { type: "error" },
        { type: "completed", payload: { exit_code: 3, harness_reported_error: true } },
      ]);
      expect(out.some((e) => e.type === "message" && e.final === true)).toBe(false);
      expect(out.filter((e) => e.payload?.["non_success_result"] === true)).toHaveLength(1);
      expect(out.filter((e) => e.request_refusal)).toEqual([]);
      const limits = out.filter((e) => e.rate_limit);
      expect(limits).toHaveLength(1);
      expect(limits[0]?.ts).toBe("2026-12-09T12:00:00.000Z");
      expect(limits[0]?.rate_limit).toMatchObject({
        applies_to_model_prefixes: ["claude-", "gpt-"],
        retry_delay_ms: (3 * 3600 + 44 * 60 + 33) * 1000,
        resets_at: "2026-12-09T15:44:33.000Z",
      });
      expect(out.filter((e) => e.type === "completed")).toHaveLength(1);
      expect(out.at(-1)?.type).toBe("completed");
      expect(out.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
        code: "RESOURCE_EXHAUSTED",
        source: "agy_stderr",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AGY terminal-record arbitration and stderr clock (#819 second review)", () => {
  const agyErrorLine = (fields: Record<string, unknown>) => `AGY_ERROR: ${JSON.stringify(fields)}`;
  const THIRD_PARTY = "Third-party quota reached. Please switch to Gemini models.";
  const step = (error: string) =>
    parseAgyEvent(
      {
        event: "step_update",
        step_update: { step_index: 1, step_type: "error", state: "ERROR", error },
      },
      "test",
    )!;
  const emptySuccess = () =>
    parseAgyEvent({ event: "result", result: { status: "SUCCESS", response: "" } }, "test")!;
  const failedExit = (stderr_tail: string, ts = "2026-10-15T00:00:00Z") =>
    event({ ts, payload: { exit_code: 3, harness_reported_error: true, stderr_tail } });
  const record = (short_error: string) =>
    agyErrorLine({ short_error, status: "RESOURCE_EXHAUSTED", error_code: 429, retryable: false });
  const limitOf = (out: HarnessEvent[]) => {
    const limits = out.filter((e) => e.rate_limit);
    expect(limits).toHaveLength(1);
    return limits[0]!.rate_limit!;
  };
  /** Nothing but `completed` closes the try: no error or limit rides after it. */
  const endsWithCompleted = (out: HarnessEvent[]) => {
    expect(out.filter((e) => e.type === "completed")).toHaveLength(1);
    expect(out.at(-1)!.type).toBe("completed");
  };

  afterEach(() => vi.useRealTimers());

  it("an undated Individual step does not outrank a final dated Third-party AGY_ERROR", async () => {
    const out = await replay([
      ...step("Individual quota reached."),
      failedExit(record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY} Resets in 3h44m33s.`)),
    ]);
    const limit = limitOf(out);
    expect(limit.applies_to_model_prefixes).toEqual(["claude-", "gpt-"]);
    expect(limit.retry_delay_ms).toBe((3 * 3600 + 44 * 60 + 33) * 1000);
    expect(limit.resets_at).not.toBeNull();
    expect(out.filter((e) => e.request_refusal)).toEqual([]);
    endsWithCompleted(out);
  });

  it("a dated Third-party step does not outrank a final Individual AGY_ERROR", async () => {
    const out = await replay([
      ...step(`${THIRD_PARTY} Resets in 3h32m4s.`),
      failedExit(record("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h.")),
    ]);
    const limit = limitOf(out);
    expect(limit.applies_to_models).toBeUndefined();
    expect(limit.applies_to_model_prefixes).toBeUndefined();
    expect(limit.retry_delay_ms).toBe(3600_000);
    endsWithCompleted(out);
  });

  it("a final undated record of the same scope still takes its reset from the earlier step", async () => {
    vi.useFakeTimers().setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    const out = await replay([
      ...step(`${THIRD_PARTY} Resets in 3h32m4s.`),
      failedExit(
        record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY}`),
        "2026-12-09T12:01:00.000Z",
      ),
    ]);
    const limit = limitOf(out);
    expect(out.find((e) => e.rate_limit)).toMatchObject({
      ts: "2026-12-09T12:01:00.000Z",
      payload: { vendor_failure: { source: "agy_stderr" } },
    });
    expect(limit.retry_delay_ms).toBe((3 * 3600 + 32 * 60 + 4) * 1000);
    expect(limit.resets_at).toBe("2026-12-09T15:32:04.000Z");
    expect(limit.reopening).toBeUndefined();
    endsWithCompleted(out);
  });

  it("a final quota record outranks an earlier step error that carries no limit", async () => {
    const out = await replay([
      event({
        type: "error",
        error: "agy reported an error step",
        payload: { vendor_failure: { code: "ERROR", message: null, source: "agy_step" } },
      }),
      failedExit(record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY} Resets in 3h44m33s.`)),
    ]);
    expect(limitOf(out).applies_to_model_prefixes).toEqual(["claude-", "gpt-"]);
    expect(out.filter((e) => e.request_refusal)).toEqual([]);
    endsWithCompleted(out);
  });

  it("a quota step followed by an empty SUCCESS emits one typed error before completed", async () => {
    const out = await replay([
      ...step(`${THIRD_PARTY} Resets in 3h32m4s.`),
      ...emptySuccess(),
      event({ payload: { exit_code: 0 } }),
    ]);
    expect(limitOf(out).resets_at).not.toBeNull();
    expect(out.filter((e) => e.type === "error")).toHaveLength(1);
    expect(out.some((e) => e.error?.includes("cause unknown"))).toBe(false);
    endsWithCompleted(out);
  });

  it("an empty SUCCESS yields to a dated quota AGY_ERROR instead of vendor_not_retryable", async () => {
    const out = await replay([
      ...emptySuccess(),
      failedExit(record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY} Resets in 3h44m33s.`)),
    ]);
    expect(limitOf(out).retry_delay_ms).toBe((3 * 3600 + 44 * 60 + 33) * 1000);
    expect(out.filter((e) => e.request_refusal)).toEqual([]);
    expect(out.some((e) => e.error?.includes("cause unknown"))).toBe(false);
    endsWithCompleted(out);
  });

  it.each([true, false])(
    "dates the reset from live stderr even when repeated in the tail (%s)",
    async (repeated) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
      const line = "error: Third-party quota reached. Resets in 30s.";
      const completion = createAgyNativeCompletion();
      completion.observeStderr(line);
      vi.setSystemTime(new Date("2026-12-09T12:01:00.000Z"));
      const out: HarnessEvent[] = [];
      for await (const e of completion.wrap(
        (async function* () {
          yield event({ type: "error", error: "agy terminal status ERROR" });
          yield failedExit(
            repeated ? `warning: unrelated\n${line}` : "warning: only noise survived in tail",
            "2026-12-09T12:01:00.000Z",
          );
        })(),
      ))
        out.push(EventSchema.parse(e));
      expect(limitOf(out).resets_at).toBe("2026-12-09T12:00:30.000Z");
    },
  );

  it("a stderr line first seen in the replayed tail counts from the completion time", async () => {
    const out = await replay([
      event({ type: "error", error: "agy terminal status ERROR" }),
      failedExit("error: Third-party quota reached. Resets in 30s.", "2026-12-09T12:01:00.000Z"),
    ]);
    expect(limitOf(out).resets_at).toBe("2026-12-09T12:01:30.000Z");
  });

  it("keeps only the last live stderr error's timestamp across earlier error lines and warning noise", async () => {
    vi.useFakeTimers();
    const first = "error: Individual quota reached. Resets in 10s.";
    const last = "error: Third-party quota reached. Resets in 30s.";
    const completion = createAgyNativeCompletion();
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    completion.observeStderr(first);
    vi.setSystemTime(new Date("2026-12-09T12:00:20.000Z"));
    completion.observeStderr(last);
    vi.setSystemTime(new Date("2026-12-09T12:00:40.000Z"));
    completion.observeStderr("warning: unrelated trailing noise");
    vi.setSystemTime(new Date("2026-12-09T12:01:00.000Z"));
    const out: HarnessEvent[] = [];
    for await (const e of completion.wrap(
      (async function* () {
        yield event({ type: "error", error: "agy terminal status ERROR" });
        yield failedExit(
          `${first}\n${last}\nwarning: unrelated trailing noise`,
          "2026-12-09T12:01:00.000Z",
        );
      })(),
    ))
      out.push(EventSchema.parse(e));
    expect(limitOf(out).resets_at).toBe("2026-12-09T12:00:50.000Z");
  });

  it("keeps an unreadable live AGY_ERROR cleared when the tail replays both lines", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    const line = "error: Third-party quota reached. Resets in 30s.";
    const completion = createAgyNativeCompletion();
    completion.observeStderr(line);
    completion.observeStderr("AGY_ERROR: not-valid-json");
    const out: HarnessEvent[] = [];
    for await (const e of completion.wrap(
      (async function* () {
        yield event({ type: "error", error: "agy terminal status ERROR" });
        yield failedExit(`${line}\nAGY_ERROR: not-valid-json`, "2026-12-09T12:01:00.000Z");
      })(),
    ))
      out.push(EventSchema.parse(e));
    expect(out.filter((e) => e.rate_limit)).toEqual([]);
  });

  it("preserves explicit non-quota result.error over an older stderr quota (generic result still adopts stderr quota and its live ts)", async () => {
    vi.useFakeTimers();
    const quotaLine = record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY} Resets in 3h.`);
    // Explicit non-quota result keeps INVALID_ARGUMENT and emits no rate_limit or vendor_not_retryable.
    const explicitResult = parseAgyEvent(
      { event: "result", result: { status: "ERROR", response: "", error: "INVALID_ARGUMENT" } },
      "test",
    )!;
    const explicitOut = await replay([...explicitResult, failedExit(quotaLine)]);
    expect(explicitOut.filter((e) => e.rate_limit)).toEqual([]);
    expect(explicitOut.filter((e) => e.request_refusal)).toEqual([]);
    expect(explicitOut.find((e) => e.type === "error")).toMatchObject({
      error: "INVALID_ARGUMENT",
      payload: {
        vendor_failure: { code: "ERROR", message: "INVALID_ARGUMENT", source: "agy_result" },
      },
    });
    expect(explicitOut.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
      message: "INVALID_ARGUMENT",
      source: "agy_result",
    });

    // Positive control: undecisive empty ERROR result adopts stderr quota and its live observation ts.
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    const completion = createAgyNativeCompletion();
    completion.observeStderr(quotaLine);
    vi.setSystemTime(new Date("2026-12-09T12:00:02.000Z"));
    const genericResult = parseAgyEvent(
      { event: "result", result: { status: "ERROR", response: "", error: "" } },
      "test",
    )!;
    const genericOut: HarnessEvent[] = [];
    for await (const e of completion.wrap(
      (async function* () {
        for (const ev of genericResult) yield ev;
        yield failedExit(quotaLine, "2026-12-09T12:00:02.000Z");
      })(),
    ))
      genericOut.push(EventSchema.parse(e));
    const quotaEv = genericOut.find((e) => e.rate_limit)!;
    expect(quotaEv.ts).toBe("2026-12-09T12:00:00.000Z");
    expect(quotaEv.rate_limit?.resets_at).toBe("2026-12-09T15:00:00.000Z");
  });

  it("lets a later non-quota error step supersede an earlier quota step, and SUCCESS clears both", async () => {
    const quotaStep = step(`${THIRD_PARTY} Resets in 3h.`);
    const connResetStep = step("connection reset by peer");
    const noResultOut = await replay([
      ...quotaStep,
      ...connResetStep,
      event({ payload: { exit_code: 1, harness_reported_error: true } }),
    ]);
    expect(noResultOut.filter((e) => e.rate_limit)).toEqual([]);
    expect(noResultOut.find((e) => e.type === "error")).toMatchObject({
      error: "connection reset by peer",
      payload: { vendor_failure: { message: "connection reset by peer", source: "agy_step" } },
    });

    const successResult = parseAgyEvent(
      { event: "result", result: { status: "SUCCESS", response: "Recovered answer." } },
      "test",
    )!;
    const recoveredOut = await replay([
      ...quotaStep,
      ...connResetStep,
      ...successResult,
      event({ payload: { exit_code: 0, harness_reported_error: true } }),
    ]);
    expect(recoveredOut).toMatchObject([
      { type: "message", text: "Recovered answer.", final: true },
      { type: "completed" },
    ]);
    expect(recoveredOut.filter((e) => e.type === "error")).toEqual([]);
    expect(recoveredOut.filter((e) => e.rate_limit)).toEqual([]);
    expect(recoveredOut.at(-1)?.payload?.["harness_reported_error"]).toBeUndefined();
  });

  it.each([
    ["cancellation", { aborted: true, payload: { exit_code: 0, harness_reported_error: true } }],
    ["SIGKILL", { payload: { exit_signal: "SIGKILL", harness_reported_error: true } }],
  ] as const)(
    "strips actionable rate_limit from a provisional quota step on %s while keeping its diagnostic",
    async (_label, completedOverrides) => {
      const out = await replay([
        ...step(`${THIRD_PARTY} Resets in 3h.`),
        event(completedOverrides),
      ]);
      expect(out.filter((e) => e.rate_limit)).toEqual([]);
      const diag = out.find((e) => e.type === "error");
      expect(diag?.error).toContain("Third-party quota reached");
      expect(diag?.payload?.["vendor_failure"]).toMatchObject({ source: "agy_step" });
    },
  );

  it("a past stderr quota line is not the cause once a later non-quota step ended the try; a genuine later 429 still is", async () => {
    vi.useFakeTimers();
    const quotaLine = record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY} Resets in 3h.`);
    const run = async (
      lineAtSec: number,
      stepAtSec: number | null,
      exit: Partial<HarnessEvent>,
      result?: Record<string, unknown>,
    ) => {
      const at = (sec: number) => new Date(Date.UTC(2026, 11, 9, 12, 0, sec));
      vi.setSystemTime(at(0));
      const completion = createAgyNativeCompletion();
      vi.setSystemTime(at(lineAtSec));
      completion.observeStderr(quotaLine);
      const events: HarnessEvent[] = [];
      if (stepAtSec !== null) {
        vi.setSystemTime(at(stepAtSec));
        events.push(...step("connection reset by peer"));
      }
      if (result !== undefined) {
        vi.setSystemTime(at(20));
        events.push(...parseAgyEvent({ event: "result", result }, "test")!);
      }
      vi.setSystemTime(at(30));
      events.push(event({ ts: at(30).toISOString(), ...exit }));
      const out: HarnessEvent[] = [];
      for await (const e of completion.wrap(
        (async function* () {
          yield* events;
        })(),
      ))
        out.push(EventSchema.parse(e));
      return out;
    };
    const failed = {
      payload: { exit_code: 1, harness_reported_error: true, stderr_tail: quotaLine },
    };
    const genericErrorResult = { status: "ERROR", response: "", error: "" };

    // Quota line first, later non-quota step: the step is the cause, no cooldown,
    // even when a trailing generic/empty result: ERROR follows.
    const overtaken = await run(1, 5, failed);
    expect(overtaken.filter((e) => e.rate_limit)).toEqual([]);
    expect(overtaken.find((e) => e.type === "error")?.error).toBe("connection reset by peer");
    const overtakenWithGenericResult = await run(1, 5, failed, genericErrorResult);
    expect(overtakenWithGenericResult.filter((e) => e.rate_limit)).toEqual([]);
    expect(overtakenWithGenericResult.find((e) => e.type === "error")?.error).toBe(
      "connection reset by peer",
    );
    expect(overtakenWithGenericResult.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
      message: "connection reset by peer",
      source: "agy_step",
    });

    // Positive control: the quota line observed AFTER the step is the genuine late 429.
    const late = await run(9, 5, failed);
    expect(limitOf(late).retry_delay_ms).toBe(3 * 3600_000);
    const lateWithGenericResult = await run(9, 5, failed, genericErrorResult);
    expect(limitOf(lateWithGenericResult).retry_delay_ms).toBe(3 * 3600_000);
    expect(lateWithGenericResult.filter((e) => e.request_refusal)).toEqual([]);

    // Positive control: a successful final clears the earlier step and stderr quota.
    const recovered = await run(
      1,
      5,
      { payload: { exit_code: 0, harness_reported_error: true, stderr_tail: quotaLine } },
      { status: "SUCCESS", response: "Recovered answer." },
    );
    expect(recovered.filter((e) => e.type === "error")).toEqual([]);
    expect(recovered.filter((e) => e.rate_limit)).toEqual([]);
    expect(recovered.find((e) => e.type === "message" && e.final)?.text).toBe("Recovered answer.");
    expect(recovered.at(-1)?.payload?.["harness_reported_error"]).toBeUndefined();

    // Explicit terminal results (non-quota or quota) still supersede the earlier step.
    const explicitNonQuota = await run(1, 5, failed, {
      status: "ERROR",
      response: "",
      error: "INVALID_ARGUMENT",
    });
    expect(explicitNonQuota.filter((e) => e.rate_limit)).toEqual([]);
    expect(explicitNonQuota.find((e) => e.type === "error")?.error).toBe("INVALID_ARGUMENT");
    const explicitQuota = await run(1, 5, failed, {
      status: "ERROR",
      response: "",
      error: `${THIRD_PARTY} Resets in 2h.`,
    });
    expect(limitOf(explicitQuota).retry_delay_ms).toBe(2 * 3600_000);

    // Cancellation and a zero-exit end with no reliable result never read a past line as quota.
    const cancelled = await run(1, null, {
      aborted: true,
      payload: { exit_code: 0, stderr_tail: quotaLine },
    });
    expect(cancelled.filter((e) => e.rate_limit)).toEqual([]);
    const zeroExit = await run(1, null, { payload: { exit_code: 0, stderr_tail: quotaLine } });
    expect(zeroExit.filter((e) => e.rate_limit)).toEqual([]);
  });

  it("preserves live stderr observation timestamp on stderr-only parseStderrFailure", () => {
    vi.useFakeTimers();
    const line = record("RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h.");
    const completion = createAgyNativeCompletion();
    vi.setSystemTime(new Date("2026-12-09T12:00:00.000Z"));
    completion.observeStderr(line);
    vi.setSystemTime(new Date("2026-12-09T12:00:02.000Z"));
    const parsed = completion.parseStderrFailure(line, "test");
    expect(parsed?.ts).toBe("2026-12-09T12:00:00.000Z");
    expect(parsed?.rate_limit?.resets_at).toBe("2026-12-09T13:00:00.000Z");
  });

  it("downgrades held final + usage while preserving explicit non-quota result.error over an older stderr quota (#818 + #819)", async () => {
    const quotaLine = record(`RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY} Resets in 3h.`);
    const explicitResult = parseAgyEvent(
      { event: "result", result: { status: "ERROR", response: "", error: "INVALID_ARGUMENT" } },
      "test",
    )!;
    const out = await replay([
      event({ type: "message", text: "Held final before explicit error.", final: true }),
      event({ type: "usage", usage: { input_tokens: 7, output_tokens: 2 } }),
      ...explicitResult,
      failedExit(quotaLine),
    ]);
    expect(out.some((e) => e.type === "message" && e.final === true)).toBe(false);
    expect(out).toMatchObject([
      {
        type: "message",
        text: "Held final before explicit error.",
        payload: { buffered: true, non_success_result: true },
      },
      { type: "usage", usage: { input_tokens: 7, output_tokens: 2 } },
      { type: "error" },
      { type: "completed" },
    ]);
    expect(out.filter((e) => e.payload?.non_success_result === true)).toHaveLength(1);
    expect(out.filter((e) => e.rate_limit)).toEqual([]);
    expect(out.filter((e) => e.request_refusal)).toEqual([]);
    expect(out.find((e) => e.type === "error")).toMatchObject({
      error: "INVALID_ARGUMENT",
      payload: {
        vendor_failure: { code: "ERROR", message: "INVALID_ARGUMENT", source: "agy_result" },
      },
    });
  });

  it("downgrades held final and strips provisional quota rate_limit on cancellation or stream end without completed (#818 + #819)", async () => {
    const quotaStep = step(`${THIRD_PARTY} Resets in 3h.`);
    const held = [
      event({ type: "message", text: "Held final before provisional step.", final: true }),
      event({ type: "usage", usage: { input_tokens: 4, output_tokens: 1 } }),
    ];
    for (const terminal of [
      [],
      [event({ aborted: true, payload: { exit_code: 0, harness_reported_error: true } })],
    ]) {
      const out = await replay([...held, ...quotaStep, ...terminal]);
      expect(out).toMatchObject([
        {
          type: "message",
          text: "Held final before provisional step.",
          payload: { buffered: true, non_success_result: true },
        },
        { type: "usage", usage: { input_tokens: 4, output_tokens: 1 } },
        { type: "error", payload: { vendor_failure: { source: "agy_step" } } },
        ...(terminal.length ? [{ type: "completed", aborted: true }] : []),
      ]);
      expect(out.some((e) => e.type === "message" && e.final === true)).toBe(false);
      expect(out.filter((e) => e.payload?.non_success_result === true)).toHaveLength(1);
      expect(out.filter((e) => e.rate_limit)).toEqual([]);
    }

    const truncated = await replay([...quotaStep]);
    expect(truncated.filter((e) => e.rate_limit)).toEqual([]);
    expect(truncated.find((e) => e.type === "error")?.payload?.["vendor_failure"]).toMatchObject({
      source: "agy_step",
    });
  });

  it("clears a stale provisional quota step when native stderr permission denial ends an exit-0 turn (#818 + #819)", async () => {
    const out = await replay([
      ...step(`${THIRD_PARTY} Resets in 3h.`),
      event({ payload: { stderr_tail: diagnostic, exit_code: 0, harness_reported_error: true } }),
    ]);
    expect(out.filter((e) => e.rate_limit)).toEqual([]);
    expect(out.filter((e) => e.permission_denial)).toHaveLength(1);
    expect(out.find((e) => e.permission_denial)?.permission_denial).toEqual({
      permission: "read_file",
      source: "agy_native_stderr",
    });
  });
});
