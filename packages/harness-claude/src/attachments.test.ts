import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AnswerAssembly,
  CONTINUITY_IDENTITY_MISMATCH_CODE,
  RESUME_SESSION_MISSING,
  runCliHarness,
} from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec, type Attachment } from "@claudexor/schema";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_PDF_INPUT } from "./capability-profile.js";
import { createClaudeAdapter, defaultNativeClaudeConfigDir } from "./index.js";

async function collect(events: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const out: HarnessEvent[] = [];
  for await (const event of events) out.push(HarnessEvent.parse(event));
  return out;
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function fixture(
  run: (state: { attachments: Attachment[]; cwd: string; digests: string[] }) => Promise<void>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "claude-pdf-"));
  try {
    const png = Buffer.from("iVBORw0KGgo=", "base64");
    const pdf = Buffer.concat([
      Buffer.from("%PDF-1.7\nsynthetic-wire-fixture\n"),
      Buffer.from([0, 255, 254]),
    ]);
    const entries = [
      ["image", "image/png", png],
      ["file", "application/pdf", pdf],
      ["image", "image/jpeg", Buffer.from([255, 216, 255, 217])],
      ["file", "application/pdf", Buffer.concat([pdf, Buffer.from("distinct")])],
    ] as const;
    const attachments = entries.map(([kind, mime, bytes], i): Attachment => {
      const path = join(cwd, `resource-${i}`); // A store path has no filename extension.
      writeFileSync(path, bytes);
      return {
        resource_id: `sample-${i}`,
        kind,
        mime,
        path,
        name: `input-${i}`,
        sha256: `sha256:${sha256(bytes)}`,
        size_bytes: bytes.length,
      };
    });
    await run({ attachments, cwd, digests: entries.map(([, , bytes]) => sha256(bytes)) });
  } finally {
    rmSync(cwd, { recursive: true });
  }
}

const spec = (cwd: string, attachments: Attachment[], resume = false) =>
  HarnessRunSpec.parse({
    session_id: "claude-pdf",
    cwd,
    attachments,
    intent: "explain",
    prompt: "Describe these pages and images",
    access: "readonly",
    auth_preference: "subscription",
    ...(resume ? { resume_session_id: "previous-turn" } : {}),
  });

const adapter = (run: typeof runCliHarness, version: string | null = "2.1.353 (Claude Code)") =>
  createClaudeAdapter({
    detectVersion: async () => version,
    probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "fixture" }),
    probeAuthStatus: async () => ({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
    }),
    anthropicApiKey: () => null,
    claudeOAuthToken: () => null,
    probeEffortLevels: async () => ({ levels: [], live: true }),
    runCliHarness: run,
  });

// A real child process exercises the CLI runner's stdin, parsing and exit seams.
// The child describes the bytes it received, then emits a fixture terminal.
const peer = String.raw`
const readline = require('node:readline');
const crypto = require('node:crypto');
const mode = process.argv[1];
const lines = readline.createInterface({input:process.stdin});
lines.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type !== 'user') return;
  const blocks = frame.message.content.map(block => block.type === 'text'
    ? [block.type, block.text]
    : [block.type, block.source.type, block.source.media_type,
      crypto.createHash('sha256').update(Buffer.from(block.source.data,'base64')).digest('hex')]);
  const result = {type:'result', subtype:'success', is_error: mode === 'oauth',
    user_message_uuids: [mode === 'foreign' ? 'another-turn' : frame.uuid],
    result: mode === 'oauth' ? 'OAuth fixture refusal' : JSON.stringify(blocks)};
  if (mode === 'oauth') result.api_error_status = 401;
  if (mode !== 'lost') console.log(JSON.stringify(result));
  lines.close(); process.stdin.unref();
  process.exitCode = ['exit1','oauth','lost'].includes(mode) ? 1 : 0;
});`;

describe("Claude native PDF attachment turns", () => {
  it.each([
    ["2.1.352 (Claude Code)", false],
    ["2.1.353 (Claude Code)", true],
    ["unparseable", false],
  ])("advertises PDF only on a qualified installed CLI (%s)", async (version, offered) => {
    const inputs = (await adapter(runCliHarness, version).discover()).capability_profile
      .attachment_inputs;
    const mimes = inputs.flatMap((input) => input.mime_types);
    expect(mimes).toEqual(expect.arrayContaining(["image/png", "text/plain"]));
    expect(mimes.includes("application/pdf")).toBe(offered);
  });

  it("keeps the old attachment-free runtime shape", async () => {
    const { attachments: _attachments, ...old } = spec(process.cwd(), []);
    const invoke = vi.fn(async function* (options: Parameters<typeof runCliHarness>[0]) {
      expect(options.input).toBe(old.prompt);
      yield {
        type: "completed" as const,
        session_id: old.session_id,
        ts: new Date().toISOString(),
      };
    });
    await collect(adapter(invoke).run(old as HarnessRunSpec));
    expect(invoke).toHaveBeenCalledOnce();
  });

  it.each(["before probe", "during probe"])("keeps Stop %s warning-free", async (when) =>
    fixture(async ({ cwd, attachments }) => {
      const abort = new AbortController();
      if (when === "before probe") abort.abort();
      const detectVersion = vi.fn(async () => {
        abort.abort();
        return null;
      });
      const invoke = vi.fn(runCliHarness);
      const a = createClaudeAdapter({ detectVersion, runCliHarness: invoke });
      const request = spec(cwd, attachments);
      request.extra["abortSignal"] = abort.signal;
      expect(await collect(a.run(request))).toMatchObject([{ type: "completed", aborted: true }]);
      expect(detectVersion).toHaveBeenCalledTimes(when === "before probe" ? 0 : 1);
      expect(invoke).not.toHaveBeenCalled();
    }),
  );

  it.each([
    "no PID",
    "launched",
    "typed refusal",
    "two answers",
    "exit after two",
    "unbound first",
  ])("settles a PDF stream with %s without borrowing another result's UUID", async (scenario) =>
    fixture(async ({ cwd, attachments }) => {
      const a = adapter(async function* (options) {
        const session = options.session!;
        const id = options.spec.session_id;
        const ts = new Date().toISOString();
        const prompt = JSON.parse(session.initialStdin!.trim().split("\n").at(-1)!).uuid;
        if (scenario !== "no PID") options.onLaunched?.();
        session.onIo?.({ write() {}, end() {}, closed: Promise.resolve() }, id);
        const result = (uuid: string, text: string, failure?: object) =>
          options.parseEvent(
            {
              type: "result",
              subtype: "success",
              is_error: false,
              result: text,
              user_message_uuids: [uuid],
              ...failure,
            },
            id,
          ) ?? [];
        if (scenario === "typed refusal")
          yield* result(prompt, "Upgrade the vendor CLI", {
            is_error: true,
            api_error_status: 400,
            api_error_code: "claude_code_version_too_old",
          });
        else if (["two answers", "exit after two", "unbound first"].includes(scenario)) {
          const receipt = a.message!(id, { messageId: "second", text: "A follow-up" });
          yield* (
            options.parseEvent(
              { type: "command_lifecycle", command_uuid: "second", state: "queued" },
              id,
            ) ?? []
          );
          expect((await receipt).outcome).toBe("accepted");
          yield* result(scenario === "unbound first" ? "unrelated" : prompt, "First");
          yield* result("another-thread", "Foreign");
          yield* result("second", "Second");
        } else yield { type: "error", session_id: id, ts, error: "Fixture transport failure" };
        session.onIo?.(null, id);
        yield {
          type: "completed",
          session_id: id,
          ts,
          payload: {
            exit_code: ["two answers", "unbound first"].includes(scenario) ? 0 : 1,
          },
        };
      });
      const events = await collect(a.run(spec(cwd, attachments)));
      const finals = events.filter((event) => event.final);
      const requestRefusals = events.flatMap((event) =>
        event.request_refusal ? [event.request_refusal.kind] : [],
      );
      if (scenario === "two answers") {
        expect(finals.map((event) => event.text)).toEqual(["First", "Second"]);
        expect(finals.map((event) => event.payload?.["user_message_uuids"])).toEqual([
          [expect.any(String)],
          ["second"],
        ]);
        const answer = new AnswerAssembly();
        events.forEach((event) => answer.observe(event));
        expect(answer.text()).toBe("Second");
      } else expect(finals).toEqual([]);
      if (scenario === "exit after two")
        expect(
          events
            .filter((event) => event.payload?.["non_success_result"])
            .map((event) => event.text),
        ).toEqual(["First", "Second"]);
      expect(requestRefusals).toEqual(
        scenario === "typed refusal"
          ? ["vendor_cli_too_old"]
          : ["no PID", "two answers"].includes(scenario)
            ? []
            : ["delivery_unknown"],
      );
    }),
  );

  it.each(["fresh", "resumed", "oauth", "exit1", "lost", "foreign"])(
    "passes mixed ordered bytes to the CLI peer and settles %s accurately",
    async (mode) =>
      fixture(async ({ cwd, attachments, digests }) => {
        const request = spec(cwd, attachments, mode === "resumed");
        const invoke = vi.fn((options: Parameters<typeof runCliHarness>[0]) => {
          const args = options.args;
          expect(args[args.indexOf("--input-format") + 1]).toBe("stream-json");
          expect(args).toContain("--disallowedTools");
          expect(args).not.toContain(request.prompt);
          if (mode === "resumed") expect(args[args.indexOf("--resume") + 1]).toBe("previous-turn");
          expect(options.input).toBeUndefined();
          return runCliHarness({ ...options, bin: process.execPath, args: ["-e", peer, mode] });
        });
        const events = await collect(adapter(invoke).run(request));
        const final = events.find((event) => event.type === "message" && event.final);
        expect(invoke).toHaveBeenCalledTimes(1);
        if (mode === "fresh" || mode === "resumed") {
          expect(JSON.parse(final!.text!)).toEqual([
            ["text", request.prompt],
            ["image", "base64", "image/png", digests[0]],
            ["document", "base64", "application/pdf", digests[1]],
            ["image", "base64", "image/jpeg", digests[2]],
            ["document", "base64", "application/pdf", digests[3]],
          ]);
          expect(events.filter((event) => event.type === "error")).toEqual([]);
          expect(events.at(-1)?.payload?.["exit_code"]).toBe(0);
        } else {
          expect(final).toBeUndefined();
          const refusals = events.flatMap((event) => event.request_refusal ?? []);
          // The API refused the login before any model work: an ordinary account failure.
          if (mode === "oauth") {
            expect(refusals).toEqual([]);
            expect(events.find((event) => event.type === "error")?.payload).toMatchObject({
              api_error_status: 401,
            });
          } else
            expect(refusals).toMatchObject([
              {
                kind: "delivery_unknown",
                source: "claude_stream_json",
                reason: "unreadable_response",
              },
            ]);
          expect(events.at(-1)?.payload?.["exit_code"]).toBe(mode === "foreign" ? 0 : 1);
        }
      }),
  );

  type Frame = Record<string, unknown>;
  /** Plays native frames through the adapter; core's own exit error follows a silent failure. */
  const play = async (
    { cwd, attachments }: { cwd: string; attachments: Attachment[] },
    frames: (prompt: string) => Frame[],
    exit_code: number,
    resume = false,
    completed: Record<string, unknown> = {},
  ) => {
    const a = adapter(async function* (options) {
      const session = options.session!;
      const id = options.spec.session_id;
      const ts = new Date().toISOString();
      options.onLaunched?.();
      session.onIo?.({ write() {}, end() {}, closed: Promise.resolve() }, id);
      let failed = false;
      const prompt = JSON.parse(session.initialStdin!.trim().split("\n").at(-1)!).uuid;
      for (const frame of frames(prompt))
        for (const event of options.parseEvent(frame, id) ?? []) {
          failed ||= event.type === "error";
          yield event;
        }
      session.onIo?.(null, id);
      if (exit_code !== 0 && !failed)
        yield { type: "error", session_id: id, ts, error: `claude exited with code ${exit_code}` };
      yield { type: "completed", session_id: id, ts, payload: { exit_code, ...completed } };
    });
    return collect(a.run(spec(cwd, attachments, resume)));
  };
  const refusalsOf = (events: HarnessEvent[]) =>
    events.flatMap((event) => event.request_refusal ?? []);
  const refused = (status: number, prompt: string): Frame => ({
    type: "result",
    subtype: "success",
    is_error: true,
    api_error_status: status,
    result: `API Error: ${status}`,
    user_message_uuids: [prompt],
  });
  const assistant = (model: string, content: object[]): Frame => ({
    type: "assistant",
    message: { id: "m1", model, role: "assistant", content },
  });
  const notice = {
    ...assistant("<synthetic>", [{ type: "text", text: "API Error" }]),
    error: "rate_limit",
  };
  const text = assistant("claude-opus-5-6", [{ type: "text", text: "Reading the pages" }]);
  const tool = assistant("claude-opus-5-6", [
    { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.txt" } },
  ]);
  const retry = (error_status: number | null): Frame => ({
    type: "system",
    subtype: "api_retry",
    attempt: 1,
    error_status,
    error: error_status === 429 ? "rate_limit" : "unknown",
  });

  const system = (subtype: string, extra: Frame): Frame => ({ type: "system", subtype, ...extra });
  const user = (content: unknown, extra: Frame = {}): Frame => ({
    type: "user",
    message: { role: "user", content },
    ...extra,
  });
  const counted = (counts: Frame): Frame => ({
    usage: {
      input_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
      ...counts,
    },
  });
  const written = (five: number, hour: number): Frame => ({
    cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour },
  });
  /** The session's totals by model. The CLI repeats them beside a resumed turn that was
   * refused at once (seen on 2.1.358). A turn that opens its session has none to repeat. */
  const sessionTotals = {
    ...counted(written(0, 0)),
    modelUsage: {
      "claude-opus-5-6": {
        inputTokens: 900,
        outputTokens: 70,
        cacheReadInputTokens: 40,
        cacheCreationInputTokens: 3,
        cacheCreationEphemeral1hInputTokens: 3,
        contextWindow: 1_000_000,
        maxOutputTokens: 128_000,
      },
    },
  };
  const resumeAfterCut = user(
    "Your response above was cut off mid-stream. Resume directly from where it stops \u2014 no apology, no recap. If none of it survived, answer the request from the start.",
    { isSynthetic: true },
  );

  it.each<[string, number, Frame[], boolean, Frame?]>([
    ["a spent limit, with the CLI's own notice", 429, [notice], false],
    ["a spent limit after a refused retry", 429, [retry(429), notice], false],
    ["an unreadable document", 400, [], false],
    ["a timeout", 408, [], true],
    ["a misdirected request", 421, [], true],
    ["a server error", 503, [], true],
    ["a limit after the model wrote", 429, [text], true],
    ["a limit after a tool call", 429, [tool], true],
    ["a limit after a request of unknown outcome", 429, [retry(null)], true],
    [
      "a limit after some thinking",
      429,
      [system("thinking_tokens", { estimated_tokens: 50 })],
      true,
    ],
    [
      "a limit with no thinking yet",
      429,
      [system("thinking_tokens", { estimated_tokens: 0 })],
      false,
    ],
    ["a limit after a compaction", 429, [system("compact_boundary", {})], true],
    ["a limit after a compaction began", 429, [system("status", { status: "compacting" })], true],
    [
      "a limit after a failed compaction",
      429,
      [system("status", { compact_result: "failed" })],
      true,
    ],
    ["a limit after any other status", 429, [system("status", { status: null })], false],
    ["a limit after a cut reply was resumed", 429, [resumeAfterCut], true],
    [
      "a limit after a tool's result",
      429,
      [user([{ type: "tool_result", tool_use_id: "t1", content: "ok" }])],
      true,
    ],
    ["a limit after the prompt's own echo", 429, [user([{ type: "text", text: "Read" }])], false],
    ["a limit beside output tokens", 429, [], true, { usage: { output_tokens: 3 } }],
    ["a limit beside no output tokens", 429, [], false, { usage: { output_tokens: 0 } }],
    ["a limit beside counted input", 429, [], true, counted({ input_tokens: 9 })],
    ["a limit beside cached input", 429, [], true, counted({ cache_read_input_tokens: 9 })],
    [
      "a limit beside newly cached input",
      429,
      [],
      true,
      counted({ cache_creation_input_tokens: 9 }),
    ],
    ["a limit beside five-minute writes alone", 429, [], true, { usage: written(9, 0) }],
    ["a limit beside one-hour writes alone", 429, [], true, counted(written(0, 9))],
    ["a limit beside zero counts", 429, [], false, counted(written(0, 0))],
  ])(
    "reads %s (HTTP %i) by whether the model could have the PDF",
    async (_case, status, lead, open, extra = {}) =>
      fixture(async (state) => {
        const resetsAt = Math.floor(Date.now() / 1000) + 3600;
        const limit = {
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt },
        };
        const events = await play(
          state,
          (prompt) => [
            ...(status === 429 ? [limit] : []),
            ...lead,
            { ...refused(status, prompt), ...extra },
          ],
          1,
        );
        expect(refusalsOf(events)).toMatchObject(
          open ? [{ kind: "delivery_unknown", reason: "http_status", http_status: status }] : [],
        );
        expect(events.find((event) => event.payload?.["api_error_status"] === status)?.type).toBe(
          "error",
        );
        // The reset the next account choice reads arrives as it does without a PDF.
        if (status === 429)
          expect(events.flatMap((event) => event.rate_limit?.resets_at ?? [])).toContain(
            new Date(resetsAt * 1000).toISOString(),
          );
      }),
  );

  // A resumed CLI first reports how the session's earlier turn ended, with that turn's usage.
  const earlier = (extra: Frame): Frame => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    user_message_uuids: ["earlier-turn"],
    ...counted({ input_tokens: 900, cache_read_input_tokens: 40, output_tokens: 70 }),
    ...extra,
  });
  it.each<[string, Frame[], boolean, Frame?]>([
    ["nothing else", [], false],
    ["nothing else, beside the session's totals", [], false, sessionTotals],
    ["an earlier turn's result without text", [earlier({})], false],
    ["an earlier turn's answer", [earlier({ result: "The earlier answer" })], false],
    [
      "an earlier turn's failure",
      [earlier({ subtype: "error_during_execution", is_error: true })],
      false,
    ],
    ["an earlier turn's result, then this turn's text", [earlier({}), text], true],
    [
      "an earlier turn's result, then input counted for this turn",
      [earlier({})],
      true,
      counted({ input_tokens: 9 }),
    ],
  ])("reads a resumed turn's spent limit after %s", async (_case, lead, open, extra = {}) =>
    fixture(async (state) => {
      const init = {
        type: "system",
        subtype: "init",
        session_id: "previous-turn",
        model: "claude-opus-5-6",
      };
      const events = await play(
        state,
        (prompt) => [init, ...lead, notice, { ...refused(429, prompt), ...extra }],
        1,
        true,
      );
      expect(refusalsOf(events)).toMatchObject(
        open ? [{ kind: "delivery_unknown", reason: "http_status", http_status: 429 }] : [],
      );
      expect(events.find((event) => event.payload?.["api_error_status"] === 429)?.type).toBe(
        "error",
      );
    }),
  );

  // A line that was lost or unreadable may have held the model's own output.
  it.each<[string, Frame, string[]]>([
    ["read to its end", {}, []],
    ["cut short", { output_drain: "truncated" }, ["delivery_unknown"]],
    ["partly unreadable", { dropped_unparsed_lines: 1 }, ["delivery_unknown"]],
  ])("reads a spent limit in output that was %s", async (_case, completed, kinds) =>
    fixture(async (state) => {
      const events = await play(
        state,
        (prompt) => [notice, refused(429, prompt)],
        1,
        false,
        completed,
      );
      expect(refusalsOf(events).map(({ kind }) => kind)).toEqual(kinds);
    }),
  );

  const result = (subtype: string, prompt: string, extra: Frame = {}): Frame => ({
    type: "result",
    subtype,
    is_error: subtype !== "success",
    result: "",
    user_message_uuids: [prompt],
    ...extra,
  });
  it.each<[string, (prompt: string) => Frame, number, string[]]>([
    ["an empty final text", (p) => result("success", p), 0, []],
    [
      "exhausted structured-output retries",
      (p) => result("error_max_structured_output_retries", p),
      0,
      [],
    ],
    [
      "exhausted retries and a failed exit",
      (p) => result("error_max_structured_output_retries", p),
      1,
      ["delivery_unknown"],
    ],
    ["the turn limit", (p) => result("error_max_turns", p, { num_turns: 2 }), 1, []],
    ["another message's empty result", () => result("success", "other"), 0, ["delivery_unknown"]],
  ])("settles a worked PDF turn that ends with %s", async (ending, last, exit, kinds) =>
    fixture(async (state) => {
      const events = await play(state, (prompt) => [tool, last(prompt)], exit);
      expect(refusalsOf(events).map(({ kind }) => kind)).toEqual(kinds);
      expect(events.some((event) => event.type === "error")).toBe(exit !== 0 || kinds.length > 0);
      expect(events.some((event) => event.turn_limit)).toBe(ending === "the turn limit");
    }),
  );

  it.each(["previous-turn", "another-conversation"])(
    "opens a resumed PDF turn in conversation %s",
    async (session_id) =>
      fixture(async (state) => {
        const init = { type: "system", subtype: "init", session_id, model: "claude-opus-5-6" };
        const events = await play(state, (prompt) => [init, result("success", prompt)], 0, true);
        const started = events.filter((event) => event.type === "started");
        const mismatch = events.filter(
          (event) => event.payload?.["code"] === CONTINUITY_IDENTITY_MISMATCH_CODE,
        );
        expect(started).toHaveLength(session_id === "previous-turn" ? 1 : 0);
        // One error carries both facts, so a consumer that stops here keeps the no-replay one.
        expect(mismatch).toMatchObject(
          session_id === "previous-turn"
            ? []
            : [
                {
                  type: "error",
                  request_refusal: {
                    kind: "delivery_unknown",
                    source: "claude_stream_json",
                    reason: "unreadable_response",
                  },
                },
              ],
        );
        expect(refusalsOf(events)).toHaveLength(mismatch.length);
      }),
  );

  it.each([true, false])(
    "a PDF for a conversation Claude Code cannot find is surely unsent only if none is stored (%s)",
    async (stored) =>
      fixture(async (state) => {
        const project = join(defaultNativeClaudeConfigDir(), "projects", "former-folder");
        mkdirSync(project, { recursive: true });
        const transcript = join(project, "previous-turn.jsonl");
        if (stored) writeFileSync(transcript, "{}\n");
        const recorded = "../fixtures/signals/resume-target-not-found-2.1.358.jsonl";
        const lost = JSON.parse(readFileSync(new URL(recorded, import.meta.url), "utf8")) as Frame;
        const events = await play(state, () => [lost], 1, true, {
          stderr_tail: "No conversation found with session ID: previous-turn",
        });
        rmSync(transcript, { force: true });
        const code = events.at(-1)?.payload?.["code"];
        expect(code).toBe(stored ? undefined : RESUME_SESSION_MISSING);
        expect(refusalsOf(events)).toMatchObject(stored ? [{ kind: "delivery_unknown" }] : []);
      }),
  );

  it.each([
    "bytes",
    "aggregate",
    "count",
    "mime",
    "digest",
    "missing",
    "version",
    "unknown version",
  ])("rejects %s before starting the vendor execution", async (fault) =>
    fixture(async ({ cwd, attachments }) => {
      const pdf = attachments[1]!;
      let input = attachments;
      if (fault === "bytes") pdf.size_bytes = CLAUDE_PDF_INPUT.max_bytes + 1;
      if (fault === "aggregate") pdf.size_bytes = CLAUDE_PDF_INPUT.max_bytes;
      if (fault === "count")
        input = Array.from({ length: CLAUDE_PDF_INPUT.max_count + 1 }, (_, i) => ({
          ...pdf,
          resource_id: `pdf-${i}`,
        }));
      if (fault === "mime") attachments[0]!.mime = "image/tiff";
      if (fault === "digest") writeFileSync(pdf.path, Buffer.alloc(pdf.size_bytes, 1));
      if (fault === "missing") pdf.path = join(cwd, "missing");
      const version =
        fault === "version"
          ? "2.1.352 (Claude Code)"
          : fault === "unknown version"
            ? null
            : undefined;
      const invoke = vi.fn(runCliHarness);
      const events = await collect(adapter(invoke, version).run(spec(cwd, input)));
      expect(invoke).not.toHaveBeenCalled();
      const reason = fault.endsWith("version")
        ? "version"
        : ["digest", "missing"].includes(fault)
          ? "integrity"
          : "invalid_input";
      expect(events).toMatchObject([
        {
          type: "error",
          request_refusal: {
            kind: "native_attachment_unavailable",
            source: "claude_stream_json",
            reason,
          },
        },
        { type: "completed" },
      ]);
    }),
  );
});
