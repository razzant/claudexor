import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnswerAssembly, runCliHarness } from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec, type Attachment } from "@claudexor/schema";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_PDF_INPUT } from "./capability-profile.js";
import { createClaudeAdapter } from "./index.js";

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
          expect(
            events.find((event) => event.request_refusal?.kind === "delivery_unknown")
              ?.request_refusal,
          ).toMatchObject({
            kind: "delivery_unknown",
            source: "claude_stream_json",
            ...(mode === "oauth"
              ? { reason: "http_status", http_status: 401 }
              : { reason: "unreadable_response" }),
          });
          expect(events.at(-1)?.payload?.["exit_code"]).toBe(mode === "foreign" ? 0 : 1);
        }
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
