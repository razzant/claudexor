import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE, type spawnProcess } from "@claudexor/core";
import {
  AUDIO_FORMAT_MIME,
  audioFormatOfMime,
  HarnessRunSpec,
  type Attachment,
  type HarnessEvent,
} from "@claudexor/schema";
import { afterAll, describe, expect, it, vi } from "vitest";
import { RequestRequirementsResolver } from "../../orchestrator/src/requestRequirements.js";
import { runCodexAppServer } from "./app-server-run.js";
import { codexAppServerInput, codexExecInput } from "./attachments.js";
import {
  codexAttachmentInputs,
  codexOriginalImageDetailAvailable,
  CODEX_TURN_AUDIO_INPUT,
} from "./capability-profile.js";
import { codexExecArgs, createCodexAdapter } from "./index.js";
import type { JsonObject } from "./app-server-protocol.js";
import { CodexRpcError } from "./rpc-error.js";
import { m4a, mp3, ogg, webm } from "./test-support/audio.js";

const cwd = mkdtempSync(join(tmpdir(), "claudexor-inert-codex-audio-"));
afterAll(() => rmSync(cwd, { recursive: true, force: true }), 0);
const model = "gpt-6.3-astra";
const threadId = "synthetic-thread";
let next = 0;
const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function fixture(mime: string, bytes: Buffer): Attachment {
  const path = join(cwd, createHash("sha256").update(bytes).digest("hex")); // daemon-like extensionless blob
  writeFileSync(path, bytes);
  return {
    path,
    resource_id: `resource-${next++}`,
    mime,
    kind: mime.startsWith("image/") ? "image" : "file",
    name: "display name with wrong extension.not-a-wav",
    size_bytes: bytes.length,
    sha256: sha(bytes),
  };
}

function wav(marker: number): Buffer {
  const w = Buffer.alloc(44 + 96);
  w.write("RIFF", 0);
  w.writeUInt32LE(w.length - 8, 4);
  w.write("WAVEfmt ", 8);
  w.writeUInt32LE(16, 16);
  w.writeUInt16LE(1, 20);
  w.writeUInt16LE(1, 22);
  w.writeUInt32LE(48_000, 24);
  w.writeUInt32LE(96_000, 28);
  w.writeUInt16LE(2, 32);
  w.writeUInt16LE(16, 34);
  w.write("data", 36);
  w.writeUInt32LE(w.length - 44, 40);
  w.writeInt16LE(marker, 50);
  return w;
}

function png(marker: number): Buffer {
  const chunk = (id: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length);
    head.write(id, 4);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
    return Buffer.concat([head, data, crc]);
  };
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.from("00000001000000010802000000", "hex")),
    chunk("IDAT", deflateSync(Buffer.from([0, marker, 0, 0]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function spec(attachments: Attachment[], fields: Record<string, unknown> = {}) {
  return HarnessRunSpec.parse({
    session_id: `attempt-${next++}`,
    cwd,
    intent: "explain",
    access: "readonly",
    model_hint: model,
    prompt: "Exact synthetic prompt e\u0301\r\n",
    instructions: "Original developer instructions.",
    env: { HOME: cwd, CODEX_HOME: cwd },
    auth_preference: "subscription",
    attachments,
    ...fields,
  });
}

type PeerSpec = {
  version?: string | null;
  servedModel?: string;
  pages?: JsonObject[];
  turnExit?: boolean;
  insteadOfTurnReply?: (id: number) => Array<JsonObject | Error>;
  beforeCatalog?: () => void;
  rpcError?: { method: string; code: number; before?: JsonObject[] };
  exitOn?: string;
  onStop?: JsonObject[];
  persistent?: boolean;
  windowsCleanup?: boolean;
};

function peer(choices: PeerSpec = {}) {
  const calls: Array<{ method: string; params: JsonObject }> = [];
  const spawnArgs: string[][] = [];
  const submitted: Array<
    Array<{ type: string; sha256?: string; text?: unknown; detail?: unknown; url?: string }>
  > = [];
  const turn = { id: "native-turn", status: "inProgress" };
  const servedModel = choices.servedModel ?? model;
  const spawn: typeof spawnProcess = async function* (_bin, argv, opts) {
    spawnArgs.push(argv);
    const frames: Array<JsonObject | Error> = [];
    let stopped = false;
    let page = 0;
    let wake: (() => void) | undefined;
    let close!: () => void;
    const closed = new Promise<void>((done) => {
      close = done;
    });
    const end = () => {
      if (!stopped) frames.push(...(choices.onStop ?? []));
      stopped = true;
      close();
      wake?.();
    };
    const write = (line: string) => {
      const { id, method, params } = JSON.parse(line) as {
        id?: number;
        method: string;
        params: JsonObject;
      };
      if (typeof method !== "string") return; // A reply to a server request, not a client RPC.
      calls.push({ method, params });
      const reply = (result: JsonObject) => frames.push({ id, result });
      const failure = choices.rpcError?.method === method ? choices.rpcError : null;
      const reject = () =>
        frames.push(...(failure?.before ?? []), {
          id,
          error: { code: failure?.code, message: "Fixture RPC refusal" },
        });
      if (choices.exitOn === method || (failure && method !== "turn/start")) {
        if (failure) reject();
        else frames.push(new Error(`Fixture process exited during ${method}`));
        wake?.();
        return;
      }
      switch (method) {
        case "initialize":
          reply(
            choices.version === null
              ? {}
              : { userAgent: `codex_app_server/${choices.version ?? "0.179.0"}` },
          );
          break;
        case "config/read":
          reply({ config: { model_context_window: 1000 } });
          break;
        case "thread/start":
        case "thread/resume":
          reply({
            thread: { id: threadId },
            model: servedModel,
            ...(choices.persistent ? { reasoningEffort: "persistent" } : {}),
            sandbox: { type: "workspaceWrite", writableRoots: [] },
          });
          break;
        case "model/list":
          choices.beforeCatalog?.();
          reply(
            choices.pages?.[page++] ?? {
              data: [
                {
                  id: "independent-picker-id",
                  model: servedModel,
                  inputModalities: ["text", "image", "audio"],
                  supportedReasoningEfforts: [
                    { reasoningEffort: choices.persistent ? "persistent" : "high" },
                  ],
                },
              ],
              nextCursor: null,
            },
          );
          break;
        case "turn/start": {
          const input = params.input as JsonObject[];
          submitted.push(
            input.map((part) => {
              const type = String(part.type);
              if (type === "localImage")
                return { type, sha256: sha(readFileSync(String(part.path))), detail: part.detail };
              if (type === "audio") {
                expect(part.path).toBeUndefined();
                const [head, data] = String(part.url).split(",");
                return { type, sha256: sha(Buffer.from(data!, "base64")), url: head };
              }
              return { type, text: part.text };
            }),
          );
          if (choices.turnExit) {
            frames.push(new Error("fixture disconnected before turn acknowledgement"));
            break;
          }
          if (choices.insteadOfTurnReply) {
            if (typeof id !== "number") throw new Error("Synthetic turn/start requires an RPC id");
            frames.push(...choices.insteadOfTurnReply(id));
            break;
          }
          if (failure) {
            reject();
            break;
          }
          reply({ turn });
          frames.push(
            { method: "turn/started", params: { threadId, turn } },
            {
              method: "item/completed",
              params: {
                threadId,
                turnId: turn.id,
                item: { id: "answer", type: "agentMessage", text: "Fixture answer" },
              },
            },
            {
              method: "turn/completed",
              params: { threadId, turn: { ...turn, status: "completed" } },
            },
          );
          break;
        }
        case "thread/read":
          reply({ thread: { status: { type: "idle" } } });
          break;
        case "thread/goal/get":
          reply({ goal: null });
          break;
        case "thread/backgroundTerminals/list":
          reply({ data: [], nextCursor: null });
          break;
      }
      wake?.();
    };
    if (!opts?.onSpawn) throw new Error("Codex peer needs the stdin launch callback");
    opts.onSpawn({ write, end, closed });
    while (!stopped || frames.length) {
      const frame = frames.shift();
      if (frame instanceof Error) throw frame;
      if (frame) yield { type: "stdout", line: JSON.stringify(frame) };
      else
        await new Promise<void>((done) => {
          wake = done;
        });
    }
    if (choices.windowsCleanup)
      yield {
        type: "termination_unconfirmed",
        rootPid: 123,
        survivors: [],
        unresolved: [{ pgid: 123, reason: WINDOWS_TREE_DEATH_PROOF_UNAVAILABLE }],
      };
  };
  return { calls, spawn, spawnArgs, submitted };
}

async function collect(stream: AsyncIterable<HarnessEvent>) {
  const result: HarnessEvent[] = [];
  for await (const event of stream) result.push(event);
  return result;
}

function run(input: HarnessRunSpec, p: ReturnType<typeof peer>) {
  return collect(
    runCodexAppServer({
      bin: "fixture-codex",
      args: [],
      env: input.env,
      spec: input,
      spawn: p.spawn,
      managedSubscription: true,
      effort: input.reasoning_mode ?? undefined,
      pollIntervalMs: 1,
      cancelDeadlineMs: 80,
    }),
  );
}

const image = (n: number) => fixture("image/png", png(n));
const audio = (n: number) => fixture("audio/wav", wav(n));

/** What the fixture server records per item: images as files at the detail the serving
 * version supports, recordings as their bytes under the canonical type. */
function verifiedTypes(input: HarnessRunSpec, detail: "original" | null = "original") {
  return input.attachments.map((it) =>
    it.kind === "image"
      ? { type: "localImage", sha256: it.sha256, detail: detail ?? undefined }
      : {
          type: "audio",
          sha256: it.sha256,
          url: `data:${AUDIO_FORMAT_MIME[audioFormatOfMime(it.mime)!]};base64`,
        },
  );
}

describe("Codex native audio turn input", () => {
  it.each(["readonly", "workspace_write"] as const)(
    "transports mixed bytes and preserves %s policy",
    async (access) => {
      const p = peer({
        pages: [
          {
            data: [{ id: model, model: "wrong-model", inputModalities: ["text", "image"] }],
            nextCursor: "next",
          },
          {
            data: [{ id: "picker-name", model, inputModalities: ["text", "audio", "image"] }],
            nextCursor: null,
          },
        ],
      });
      const auxiliary = join(cwd, "aux");
      const input = spec([image(1), audio(100), image(2), audio(200)], {
        intent: access === "readonly" ? "explain" : "implement",
        access,
        output_schema: { type: "object" },
        ...(access === "workspace_write" ? { auxiliary_writable_roots: [auxiliary] } : {}),
      });
      const events = await run(input, p);
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.some((event) => event.final && event.text === "Fixture answer")).toBe(true);
      expect(p.spawnArgs).toEqual([["app-server", "--stdio"]]);
      expect(
        p.calls.filter(({ method }) => method === "model/list").map(({ params }) => params),
      ).toEqual([{}, { cursor: "next" }]);
      const thread = p.calls.find(({ method }) => method === "thread/start")?.params;
      const turn = p.calls.find(({ method }) => method === "turn/start")?.params;
      expect(thread).toMatchObject({
        cwd,
        model,
        developerInstructions: input.instructions,
        sandbox: access === "readonly" ? "read-only" : "workspace-write",
        approvalPolicy: access === "readonly" ? "never" : "on-request",
        approvalsReviewer: "auto_review",
      });
      expect(turn).toMatchObject({
        outputSchema: input.output_schema,
        threadId,
        approvalPolicy: thread?.approvalPolicy,
      });
      if (access !== "readonly")
        expect(turn).toMatchObject({ sandboxPolicy: { writableRoots: [auxiliary] } });
      expect(p.submitted).toEqual([
        [{ type: "text", text: input.prompt }, ...verifiedTypes(input)],
      ]);
    },
  );

  it("resumes exactly the native thread, sending only the new recording in this turn", async () => {
    const p = peer();
    const input = spec([audio(731)], { resume_session_id: threadId, model_hint: null });
    await run(input, p);
    expect(p.calls.find(({ method }) => method === "thread/resume")?.params).toMatchObject({
      threadId,
      model: null,
    });
    expect(p.submitted).toEqual([[{ type: "text", text: input.prompt }, ...verifiedTypes(input)]]);
  });

  it.each([
    ["older CLI", { version: "0.144.0" }, "version"],
    ["unknown CLI", { version: null }, "version"],
    ["model substituted", { servedModel: "gpt-other" }, "model"],
    [
      "model listing did not include audio",
      { pages: [{ data: [{ model, inputModalities: ["text", "image"] }], nextCursor: null }] },
      "model",
    ],
    [
      "model listing did not include images",
      { pages: [{ data: [{ model, inputModalities: ["audio"] }], nextCursor: null }] },
      "model",
    ],
    [
      "preset id is not a model",
      {
        pages: [
          {
            data: [{ id: model, model: "different", inputModalities: ["audio", "image"] }],
            nextCursor: null,
          },
        ],
      },
      "catalog",
    ],
    [
      "incomplete listing",
      { pages: [{ data: [{ model, inputModalities: ["audio", "image"] }] }] },
      "catalog",
    ],
  ] as const)("refuses %s before the first turn write", async (_case, opts, reason) => {
    const p = peer(structuredClone(opts) as PeerSpec);
    const events = await run(spec([image(10), audio(410)]), p);
    expect(events.find(({ type }) => type === "error")?.request_refusal).toEqual({
      kind: "native_attachment_unavailable",
      source: "codex_app_server",
      reason,
    });
    expect(p.calls.some(({ method }) => method === "turn/start")).toBe(false);
    expect(p.submitted).toEqual([]);
  });

  it("checks finalized bytes after catalog admission and never forwards a corrupt sibling", async () => {
    const changed = audio(579);
    const p = peer({ beforeCatalog: () => writeFileSync(changed.path, wav(580)) });
    const events = await run(spec([audio(581), changed]), p);
    expect(events.find(({ type }) => type === "error")?.request_refusal).toMatchObject({
      kind: "native_attachment_unavailable",
      reason: "integrity",
    });
    expect(p.submitted).toEqual([]);
  });

  it("does not serialize a text file mislabelled as WAV or a claimed over-budget turn", () => {
    const sound = audio(522);
    expect(() =>
      codexAppServerInput(spec([fixture("audio/wav", Buffer.from("not wave data"))])),
    ).toThrow(/valid PCM16 WAV/);
    expect(() =>
      codexAppServerInput(
        spec([sound, { ...sound, size_bytes: CODEX_TURN_AUDIO_INPUT.max_bytes }]),
      ),
    ).toThrow(/total bytes/);
  });

  it("seals a disconnected send as unknown without trying another turn", async () => {
    const p = peer({ turnExit: true });
    const events = await run(spec([audio(153)]), p);
    expect(p.submitted).toHaveLength(1);
    expect(events.filter((event) => event.type === "error")).toEqual([
      expect.objectContaining({
        request_refusal: {
          kind: "delivery_unknown",
          source: "codex_app_server",
          reason: "network",
        },
      }),
    ]);
    expect(events.some((event) => event.transient !== undefined)).toBe(false);
  });

  it.each([
    {
      name: "a refused server approval reusing the client's numeric id",
      insteadOfTurnReply: (id: number) => [
        { id, method: "item/commandExecution/requestApproval", params: { threadId } },
      ],
      code: "codex_approval_required",
      detail: "Codex approval refused (item/commandExecution/requestApproval)",
    },
    {
      name: "a different operation's typed RPC error passed to rejectAll",
      insteadOfTurnReply: () => [new CodexRpcError(-32603, "Fixture other RPC failed")],
      code: "codex_app_server_failure",
      detail: "Fixture other RPC failed",
    },
  ])("keeps the first audio send unknown after $name", async (scenario) => {
    const p = peer({ insteadOfTurnReply: scenario.insteadOfTurnReply });
    const input = spec([audio(337)]);
    const events = await run(input, p);
    expect(p.submitted).toEqual([[{ type: "text", text: input.prompt }, ...verifiedTypes(input)]]);
    expect(events.filter(({ type }) => type === "error")).toEqual([
      expect.objectContaining({
        error: expect.stringContaining(scenario.detail),
        payload: expect.objectContaining({ code: scenario.code }),
        request_refusal: {
          kind: "delivery_unknown",
          source: "codex_app_server",
          reason: "network",
        },
      }),
    ]);
    expect(events.some((event) => event.final || event.transient !== undefined)).toBe(false);
  });

  it("reports Stop and unknown delivery when a first audio send has no reply yet", async () => {
    const abort = new AbortController();
    const p = peer({
      insteadOfTurnReply: () => {
        abort.abort();
        return [];
      },
    });
    const events = await run(spec([audio(338)], { extra: { abortSignal: abort.signal } }), p);
    expect(p.submitted).toHaveLength(1);
    expect(events.find(({ type }) => type === "error")?.request_refusal).toEqual({
      kind: "delivery_unknown",
      source: "codex_app_server",
      reason: "aborted",
    });
    expect(events.at(-1)).toMatchObject({
      type: "completed",
      aborted: true,
      payload: { code: "user_cancelled" },
    });
  });

  it.each(["initialize", "model/list"])(
    "keeps app-server exit during %s separate from audio rejection",
    async (method) => {
      const p = peer({ exitOn: method });
      const events = await run(spec([audio(333)]), p);
      const failure = events.find((event) => event.type === "error");
      expect(failure).toMatchObject({
        error: `Fixture process exited during ${method}`,
        payload: { code: "codex_app_server_failure" },
      });
      expect(failure?.request_refusal).toBeUndefined();
      expect(p.submitted).toEqual([]);
    },
  );

  it.each([
    ["thread/start", -32601, "codex_capability_unsupported"],
    ["model/list", -32603, "codex_app_server_failure"],
  ] as const)("preserves a non-media %s RPC refusal", async (method, code, expected) => {
    const p = peer({ rpcError: { method, code } });
    const events = await run(spec([audio(334)]), p);
    const failure = events.find((event) => event.type === "error");
    expect(failure?.payload?.["code"]).toBe(expected);
    expect(failure?.request_refusal).toBeUndefined();
    expect(p.submitted).toEqual([]);
  });

  it("keeps a strict reasoning mode's no-send remedy on an audio run", async () => {
    const p = peer();
    const events = await run(spec([audio(335)], { reasoning_mode: "persistent" }), p);
    expect(
      events.some(
        (event) =>
          event.payload?.["code"] === "codex_reasoning_mode_unconfirmed" &&
          event.effort_resolution?.resolution === "rejected",
      ),
    ).toBe(true);
    expect(events.some((event) => event.request_refusal)).toBe(false);
    expect(p.submitted).toEqual([]);
  });

  it.each([false, true])(
    "settles a definite RPC refusal using root turn evidence (started=%s)",
    async (started) => {
      const p = peer({
        rpcError: {
          method: "turn/start",
          code: -32602,
          before: started
            ? [{ method: "turn/started", params: { threadId, turn: { id: "sent" } } }]
            : [],
        },
      });
      const events = await run(spec([audio(336)]), p);
      expect(p.submitted).toHaveLength(1);
      expect(events.some((event) => event.request_refusal?.kind === "delivery_unknown")).toBe(
        started,
      );
      expect(events.find((event) => event.type === "error")?.error).toContain(
        "Fixture RPC refusal",
      );
      expect(events.some((event) => event.final)).toBe(false);
    },
  );

  it("keeps a correlated method-not-found refusal distinct from a server approval refusal", async () => {
    const p = peer({ rpcError: { method: "turn/start", code: -32601 } });
    const events = await run(spec([audio(336)]), p);
    expect(p.submitted).toHaveLength(1);
    const failure = events.find(({ type }) => type === "error");
    expect(failure?.payload?.["code"]).toBe("codex_capability_unsupported");
    expect(failure?.request_refusal).toBeUndefined();
  });

  it("keeps an unsent WAV refusal beside the Windows cleanup disclosure", async () => {
    const p = peer({ windowsCleanup: true });
    const events = await run(spec([fixture("audio/wav", Buffer.from("fixture is not PCM"))]), p);
    expect(p.calls.map(({ method }) => method)).not.toContain("thread/goal/get");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        text: expect.stringContaining("No turn was sent. Windows"),
      }),
    );
    expect(events.find((event) => event.type === "error")?.request_refusal).toMatchObject({
      kind: "native_attachment_unavailable",
      reason: "invalid_input",
    });
    expect(events.at(-1)).toMatchObject({ type: "completed" });
    expect(events.at(-1)?.aborted).not.toBe(true);
  });

  it("retains late native quota and uncertain delivery if teardown discards an audio answer", async () => {
    const p = peer({
      persistent: true,
      onStop: [
        { method: "thread/status/changed", params: { threadId, status: { type: "systemError" } } },
        {
          method: "error",
          params: {
            threadId,
            turnId: "native-turn",
            willRetry: false,
            error: { message: "Fixture quota", codexErrorInfo: "usageLimitExceeded" },
          },
        },
      ],
    });
    const events = await run(spec([audio(339)], { reasoning_mode: "persistent" }), p);
    expect(p.submitted).toHaveLength(1);
    expect(events.some((event) => event.final)).toBe(false);
    expect(events.find((event) => event.type === "error")).toMatchObject({
      rate_limit: { reopening: "unknown" },
      request_refusal: { kind: "delivery_unknown", reason: "provider_error" },
    });
    expect(events.at(-1)?.payload?.["vendor_failure"]).toMatchObject({
      code: "usageLimitExceeded",
    });
  });

  it("does not even prepare the available API key for Auto audio without native login", async () => {
    const key = vi.fn(() => "fixture-api-key");
    const runAppServer = vi.fn(async function* () {});
    const make = (method: "logged_out" | "chatgpt") =>
      createCodexAdapter({
        codexApiKey: key,
        runAppServer,
        detectVersion: async () => "codex 0.179.0",
        probeEfforts: async () => null,
        probeLogin: async () => ({ method, authed: method === "chatgpt", probeError: null }),
      });
    const tempHomes = () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith("claudexor-codex-auth-"));
    const before = tempHomes();
    const events = await collect(
      make("logged_out").run(spec([audio(340)], { auth_preference: "auto" })),
    );
    expect(events.find((event) => event.type === "error")?.error).toMatch(
      /native audio under Auto.*choose API-key auth explicitly/,
    );
    expect(key).not.toHaveBeenCalled();
    expect(runAppServer).not.toHaveBeenCalled();
    expect(tempHomes()).toEqual(before);
    // A ready native route and an explicit API choice are still admitted.
    await collect(make("chatgpt").run(spec([audio(341)], { auth_preference: "auto" })));
    expect(runAppServer).toHaveBeenLastCalledWith(
      expect.objectContaining({ managedSubscription: true }),
    );
    expect(key).not.toHaveBeenCalled();
    await collect(make("logged_out").run(spec([audio(342)], { auth_preference: "api_key" })));
    expect(runAppServer).toHaveBeenLastCalledWith(
      expect.objectContaining({ managedSubscription: false }),
    );
    expect(runAppServer).toHaveBeenCalledTimes(2);
    expect(key).toHaveBeenCalledOnce();
  });

  it("keeps an explicit key and a bound key profile out of the Auto fallback rule", async () => {
    const defaultKey = vi.fn(() => "fixture-api-key");
    const profileKey = vi.fn(() => "fixture-profile-key");
    const runAppServer = vi.fn(async function* () {});
    const adapter = createCodexAdapter({
      codexApiKey: defaultKey,
      resolveProfileSecret: profileKey,
      runAppServer,
      detectVersion: async () => "codex 0.179.0",
      probeEfforts: async () => null,
      probeLogin: async () => ({ method: "logged_out", authed: false, probeError: null }),
    });
    await collect(
      adapter.review!(
        spec([], {
          intent: "review",
          auth_preference: "api_key",
          processing_allow_paid: false,
        }),
      ),
    );
    await collect(
      adapter.review!(
        spec([], {
          intent: "review",
          auth_preference: "auto",
          processing_allow_paid: false,
          credential_profile: {
            profile_id: "fixture-review",
            harness_id: "codex",
            display_name: "Fixture review",
            credential_kind: "api_key",
            isolation_locator: null,
            secret_ref: "openai:fixture-review",
            enabled: true,
            created_at: null,
          },
        }),
      ),
    );
    expect(defaultKey).toHaveBeenCalledOnce();
    expect(profileKey).toHaveBeenCalledExactlyOnceWith("openai:fixture-review");
    expect(runAppServer).toHaveBeenCalledTimes(2);
    expect(runAppServer.mock.calls).toEqual([
      [expect.objectContaining({ managedSubscription: false })],
      [expect.objectContaining({ managedSubscription: false })],
    ]);
  });

  it.each([false, true])(
    "legacy exec refuses before authorizing or spawning (resume=%s)",
    async (resume) => {
      const input = spec([audio(1616)], { ...(resume ? { resume_session_id: threadId } : {}) });
      const auth = vi.fn(() => {
        throw new Error("unexpected legacy auth");
      });
      const cli = vi.fn(async function* () {});
      const events = await collect(
        createCodexAdapter({ probeLogin: auth, runCliHarness: cli }).run(input),
      );
      expect(events[0]?.request_refusal).toEqual({
        kind: "native_attachment_unavailable",
        source: "codex_exec",
        reason: "transport",
      });
      expect(auth).not.toHaveBeenCalled();
      expect(cli).not.toHaveBeenCalled();
      expect(() => codexExecArgs(input)).toThrow(/exec cannot attach/);
      expect(() => codexExecInput(input)).toThrow(/exec cannot attach/);
    },
  );

  it("admits a compatible Auto subset but refuses an incompatible explicit pool", () => {
    const input = [audio(69), image(54)];
    const lanes = ["0.179.0", "0.144.0"].map((version) => ({
      harnessId: version,
      available: true,
      declarations: codexAttachmentInputs(version),
    }));
    const requirements = new RequestRequirementsResolver();
    expect(requirements.resolveAttachmentPool("explicit", input, lanes)).toMatchObject({
      outcome: "refused",
      rejected: [{ harnessId: "0.144.0", reason: "unsupported_input" }],
    });
    expect(requirements.resolveAttachmentPool("auto", input, lanes)).toMatchObject({
      outcome: "degraded",
      admittedHarnessIds: ["0.179.0"],
    });
  });

  it("admits every spelling the app-server canonicalizes, and no other audio type", () => {
    const lanes = ["0.179.0", "0.144.0"].map((version) => ({
      harnessId: version,
      available: true,
      declarations: codexAttachmentInputs(version),
    }));
    const requirements = new RequestRequirementsResolver();
    for (const mime of CODEX_TURN_AUDIO_INPUT.mime_types)
      expect(
        requirements.resolveAttachmentPool("auto", [fixture(mime, Buffer.from(mime))], lanes),
      ).toMatchObject({ outcome: "degraded", admittedHarnessIds: ["0.179.0"] });
    for (const mime of ["audio/flac", "audio/aac", "audio/ogg; codecs=opus", "AUDIO/OGG"])
      expect(
        requirements.resolveAttachmentPool("explicit", [fixture(mime, Buffer.from(mime))], lanes),
      ).toMatchObject({ outcome: "refused" });
  });

  it("sends each proven container in caller order under its canonical type", async () => {
    const p = peer();
    const input = spec([
      fixture("audio/mp4", m4a(11)),
      fixture("audio/ogg", ogg(12)),
      fixture("audio/webm", webm(13)),
      fixture("audio/mpeg", mp3(14)),
      image(15),
      fixture("audio/x-wav", wav(16)),
      fixture("audio/vnd.wave", wav(17)),
      fixture("audio/x-m4a", m4a(18)),
      fixture("audio/m4a", m4a(19)),
      fixture("audio/mp3", mp3(20, { id3: true })),
    ]);
    const events = await run(input, p);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(p.submitted).toEqual([[{ type: "text", text: input.prompt }, ...verifiedTypes(input)]]);
    expect(p.submitted[0]!.flatMap(({ url }) => (url ? [url] : []))).toEqual([
      "data:audio/mp4;base64",
      "data:audio/ogg;base64",
      "data:audio/webm;base64",
      "data:audio/mpeg;base64",
      "data:audio/wav;base64",
      "data:audio/wav;base64",
      "data:audio/mp4;base64",
      "data:audio/mp4;base64",
      "data:audio/mpeg;base64",
    ]);
  });

  it("refuses a recording whose bytes are not its declared container before the turn write", async () => {
    for (const [mime, bytes, format] of [
      ["audio/mpeg", wav(30), "mp3"],
      ["audio/x-m4a", ogg(31), "m4a"],
      ["audio/webm", m4a(32), "webm"],
      ["audio/ogg", Buffer.from("not an ogg page"), "ogg"],
    ] as const)
      expect(() => codexAppServerInput(spec([fixture(mime, bytes)]))).toThrow(
        `Codex native audio declared as ${mime} does not begin with a valid ${format} container; no audio turn was sent`,
      );
    const p = peer();
    const events = await run(spec([image(33), fixture("audio/mpeg", wav(34))]), p);
    expect(events.find(({ type }) => type === "error")?.request_refusal).toEqual({
      kind: "native_attachment_unavailable",
      source: "codex_app_server",
      reason: "invalid_input",
    });
    expect(p.calls.some(({ method }) => method === "turn/start")).toBe(false);
  });

  it("reads original image detail support from the release number alone", () => {
    for (const [version, expected] of [
      ["0.155.0", true],
      ["codex-cli 0.162.1", true],
      ["0.179.0+build.7", true],
      ["1.0.0", true],
      ["0.154.9", false],
      ["0.145.0", false],
      ["0.155.0-alpha.1", false],
      ["", false],
      [undefined, false],
    ] as const)
      expect([version, codexOriginalImageDetailAvailable(version)]).toEqual([version, expected]);
  });

  it.each([
    ["0.154.0", null],
    ["0.155.0", "original"],
    ["0.179.0", "original"],
  ] as const)("asks app-server %s for image detail %s", async (version, detail) => {
    const p = peer({ version });
    const input = spec([image(40), audio(41), image(42)]);
    await run(input, p);
    expect(p.submitted).toEqual([
      [{ type: "text", text: input.prompt }, ...verifiedTypes(input, detail)],
    ]);
    const sent = p.calls.find(({ method }) => method === "turn/start")!.params
      .input as JsonObject[];
    expect(
      sent.filter(({ type }) => type === "localImage").map((part) => Object.keys(part).sort()),
    ).toEqual(Array(2).fill(detail ? ["detail", "path", "type"] : ["path", "type"]));
  });
});
