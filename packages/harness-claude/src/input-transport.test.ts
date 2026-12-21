import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { runCliHarness } from "@claudexor/core";
import { claudeArgsForSpec, createClaudeAdapter } from "./index.js";

function spec(over: Partial<HarnessRunSpec> = {}): HarnessRunSpec {
  return HarnessRunSpec.parse({
    session_id: "claude-input",
    intent: "implement",
    prompt: "do it",
    cwd: process.cwd(),
    access: "full",
    auth_preference: "subscription",
    ...over,
  });
}
function adapter(run: typeof runCliHarness) {
  return createClaudeAdapter({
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
}
async function collect(stream: AsyncIterable<HarnessEvent>): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}
function instructionsPath(args: string[], instructions: string): string {
  expect(args).not.toContain("--append-system-prompt");
  expect(args).not.toContain(instructions);
  expect(args.filter((arg) => arg === "--append-system-prompt-file")).toHaveLength(1);
  return args[args.indexOf("--append-system-prompt-file") + 1]!;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

describe("Claude exact input transport and file lifecycle", () => {
  it("omits the flag when there are no instructions", () => {
    for (const instructions of [undefined, "  "])
      expect(
        claudeArgsForSpec(
          spec({ instructions, access: "workspace_write", auth_preference: "auto" }),
        ),
      ).not.toContain("--append-system-prompt-file");
  });
  it("cannot silently omit instructions when its owned file is missing", () => {
    const request = spec({
      instructions: "be terse",
      access: "workspace_write",
      auth_preference: "auto",
    });
    expect(() => claudeArgsForSpec(request)).toThrow("require an owned file");
    for (const interactive of [false, true]) {
      const path = "/private-input/instructions.txt";
      const args = claudeArgsForSpec(request, interactive, false, undefined, path);
      expect(instructionsPath(args, "be terse")).toBe(path);
    }
  });
  it.each(["short", "large"])(
    "delivers %s prompt and instructions byte-exact through the child",
    async (size) => {
      const unit = '  Русский 🙂 "quoted"\nline\t end  ';
      const prompt = size === "large" ? unit.repeat(90_000) : unit;
      const instructions = `system-role\n${prompt}\n `;
      let ownedPath = "";
      const child = `
      const fs = require('node:fs'); const crypto = require('node:crypto');
      const hash = value => crypto.createHash('sha256').update(value).digest('hex');
      const args = JSON.parse(process.argv[1]);
      const file = args[args.indexOf('--append-system-prompt-file') + 1];
      const input = fs.readFileSync(0); const system = fs.readFileSync(file);
      console.log(JSON.stringify({type:'result', subtype:'success', result:JSON.stringify({
        input:hash(input), system:hash(system), inputBytes:input.length, systemBytes:system.length
      })}));
    `;
      const events = await collect(
        adapter((options) => {
          ownedPath = instructionsPath(options.args, instructions);
          expect(options.args).not.toContain(prompt);
          expect(options.args[options.args.indexOf("--input-format") + 1]).toBe("text");
          expect(options.session).toBeUndefined();
          expect(options.input).toBe(prompt);
          expect(ownedPath.startsWith(options.spec.cwd)).toBe(false);
          if (process.platform !== "win32") {
            expect(statSync(ownedPath).mode & 0o777).toBe(0o600);
            expect(statSync(dirname(ownedPath)).mode & 0o777).toBe(0o700);
          }
          return runCliHarness({
            ...options,
            bin: process.execPath,
            args: ["-e", child, JSON.stringify(options.args)],
          });
        }).run(spec({ prompt, instructions })),
      );
      const final = events.find((event) => event.type === "message" && event.final);
      expect(final?.text).toBeDefined();
      expect(JSON.parse(final!.text!)).toEqual({
        input: digest(prompt),
        system: digest(instructions),
        inputBytes: Buffer.byteLength(prompt),
        systemBytes: Buffer.byteLength(instructions),
      });
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(existsSync(dirname(ownedPath))).toBe(false);
    },
  );

  it("keeps interactive stdin, native resume and exact system append separate", async () => {
    let ownedPath = "";
    const prompt = " user text \n🙂 ";
    const instructions = " system text \n🙂 ";
    await collect(
      adapter(async function* (options) {
        ownedPath = instructionsPath(options.args, instructions);
        expect(readFileSync(ownedPath, "utf8")).toBe(instructions);
        expect(options.input).toBeUndefined();
        const frames = options
          .session!.initialStdin!.trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(frames[0].request.subtype).toBe("initialize");
        expect(frames[1].message.content).toEqual([{ type: "text", text: prompt }]);
        expect(options.args[options.args.indexOf("--resume") + 1]).toBe("native-turn");
        expect(options.args).toContain("--replay-user-messages");
        yield {
          type: "completed",
          session_id: options.spec.session_id,
          ts: new Date().toISOString(),
        };
      }).run(
        spec({
          prompt,
          instructions,
          resume_session_id: "native-turn",
          extra: { interactionChannel: { request: async () => null } },
        }),
      ),
    );
    expect(existsSync(dirname(ownedPath))).toBe(false);
  });

  it("cleans the file after a real spawn failure", async () => {
    let ownedPath = "";
    const events = await collect(
      adapter((options) => {
        ownedPath = instructionsPath(options.args, "system");
        expect(readFileSync(ownedPath, "utf8")).toBe("system");
        return runCliHarness({ ...options, bin: "/missing-claude-input-fixture/claude" });
      }).run(spec({ instructions: "system" })),
    );
    expect(events.find((event) => event.type === "error")?.error).toContain("failed to start");
    expect(events.at(-1)).toMatchObject({ type: "completed", payload: { spawn_failed: true } });
    expect(existsSync(dirname(ownedPath))).toBe(false);
  });

  it.each([
    ["image", "image.png", "image/png", "describe", Buffer.from("iVBORw0KGgo=", "base64")],
    ["file", "note.txt", "text/plain", "read it", Buffer.from("generic sentinel")],
  ] as const)(
    "sends a verified %s over stream-json without an interaction channel",
    async (kind, name, mime, prompt, bytes) => {
      const root = mkdtempSync(join(tmpdir(), "claude-input-"));
      const path = join(root, name);
      const sha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      writeFileSync(path, bytes);
      const request = spec({
        prompt,
        instructions: "system",
        attachments: [
          {
            resource_id: `${kind}-fixture`,
            kind,
            mime,
            name,
            path,
            sha256,
            size_bytes: bytes.length,
          },
        ],
      });
      let ownedPath = "";
      try {
        await collect(
          adapter(async function* (options) {
            ownedPath = instructionsPath(options.args, "system");
            expect(options.input).toBeUndefined();
            expect(options.args[options.args.indexOf("--input-format") + 1]).toBe("stream-json");
            const frames = options
              .session!.initialStdin!.trimEnd()
              .split("\n")
              .map((line) => JSON.parse(line));
            expect(frames[1].message.content).toEqual([
              { type: "text", text: prompt },
              kind === "image"
                ? {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: "image/png",
                      data: bytes.toString("base64"),
                    },
                  }
                : {
                    type: "text",
                    text: `Attached file note.txt (text/plain, ${sha256}):\ngeneric sentinel`,
                  },
            ]);
            expect(readFileSync(ownedPath, "utf8")).toBe("system");
            yield {
              type: "completed",
              session_id: options.spec.session_id,
              ts: new Date().toISOString(),
            };
          }).run(request),
        );
        expect(existsSync(dirname(ownedPath))).toBe(false);
        writeFileSync(path, Buffer.alloc(bytes.length));
        const untouched = adapter(async function* () {
          throw new Error("changed bytes reached the transport");
        });
        await expect(collect(untouched.run(request))).rejects.toMatchObject({
          code: "attachment_digest_mismatch",
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps the file until a cancelled child is reaped, then removes it", async () => {
    const controller = new AbortController();
    let ownedPath = "";
    let atCompletion: string | undefined;
    const stream = adapter(async function* (options) {
      ownedPath = instructionsPath(options.args, "system");
      for await (const event of runCliHarness({
        ...options,
        bin: process.execPath,
        args: [
          "-e",
          `
        console.log(JSON.stringify({type:'assistant', message:{content:[{type:'text',text:'ready'}]}}));
        setInterval(() => {}, 1000);
      `,
        ],
      })) {
        if (event.type === "completed" && event.aborted && existsSync(ownedPath))
          atCompletion = readFileSync(ownedPath, "utf8");
        yield event;
      }
    }).run(spec({ instructions: "system", extra: { abortSignal: controller.signal } }));
    let sawReady = false;
    for await (const event of stream) {
      if (event.type === "message" && event.text === "ready") {
        sawReady = true;
        expect(existsSync(ownedPath)).toBe(true);
        controller.abort();
      }
    }
    expect(sawReady).toBe(true);
    expect(atCompletion).toBe("system");
    expect(existsSync(dirname(ownedPath))).toBe(false);
  });

  it("cleans the file when the delegated run iterator throws", async () => {
    let ownedPath = "";
    await expect(
      collect(
        adapter(async function* (options) {
          ownedPath = instructionsPath(options.args, "system");
          throw new Error("fixture failure before spawn");
        }).run(spec({ instructions: "system" })),
      ),
    ).rejects.toThrow("fixture failure before spawn");
    expect(existsSync(dirname(ownedPath))).toBe(false);
  });
});
