import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { noProjectRepoRoot } from "@claudexor/util";
import { describe, expect, it, vi } from "vitest";
import { AcpEvents } from "../../harness-acp/src/events.js";
import { ACP_PROTOCOL_VERSION, AcpServer, type RunnerFn } from "./index.js";
import { requestInteractionAnswers } from "./interaction-answers.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function project(): string {
  return reapMk(join(tmpdir(), "claudexor-acp-project-"));
}

function agentMessages(updates: acp.SessionNotification[]) {
  return updates.flatMap(({ update }) =>
    update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
      ? [update.content.text]
      : [],
  );
}

async function withClient<T>(
  runner: RunnerFn,
  op: (agent: acp.ClientContext, updates: acp.SessionNotification[]) => Promise<T>,
  /** `initialize: false` leaves the handshake to `op`: the SDK rejects every
   * other request until the first successful `initialize`. */
  options: Pick<ConstructorParameters<typeof AcpServer>[0], "terminalAuthMethods"> & {
    initialize?: boolean;
  } = {},
  /** Which permission option the editor picks (the first one by default);
   * `null` dismisses the prompt. Sees the whole permission request. */
  choose: (
    options: Array<{ optionId: string }>,
    request: acp.RequestPermissionRequest,
  ) => string | null = (options) => options[0]?.optionId ?? "",
): Promise<T> {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const { initialize = true, ...serverOptions } = options;
  const server = new AcpServer({
    runner,
    transport: { read: clientToAgent, write: agentToClient },
    version: "2.0.0-test",
    ...serverOptions,
  });
  const serving = server.serve();
  const updates: acp.SessionNotification[] = [];
  const client = acp
    .client({ name: "claudexor-test-client" })
    .onNotification(acp.methods.client.session.update, ({ params }) => {
      updates.push(params);
    })
    .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
      const optionId = choose(params.options, params);
      return {
        outcome:
          optionId === null
            ? { outcome: "cancelled" as const }
            : { outcome: "selected" as const, optionId },
      };
    });
  const stream = acp.ndJsonStream(
    Writable.toWeb(clientToAgent) as globalThis.WritableStream<Uint8Array>,
    Readable.toWeb(agentToClient) as globalThis.ReadableStream<Uint8Array>,
  );
  try {
    return await client.connectWith(stream, async (agent) => {
      if (initialize) {
        await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
        });
      }
      return op(agent, updates);
    });
  } finally {
    clientToAgent.end();
    await serving;
  }
}

/** Bypass the SDK client encoder so malformed inputs reach the real server's
 * NDJSON boundary. Each exchange reads one response; these session fixtures
 * emit no notifications. No dependency-private parser or validator is called. */
async function withRawClient(
  runner: RunnerFn,
  op: (
    exchange: (frame: unknown) => Promise<{
      jsonrpc: string;
      id: number | null;
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    }>,
  ) => Promise<void>,
): Promise<void> {
  const read = new PassThrough();
  const write = new PassThrough();
  const lines = createInterface({ input: write });
  const frames = lines[Symbol.asyncIterator]();
  const serving = new AcpServer({ runner, transport: { read, write } }).serve();
  try {
    await op(async (frame) => {
      // Bound a missing reply too, so a broken connection fails here and still
      // reaches teardown instead of leaving a pending reader after test timeout.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const next = frames.next();
        read.write(JSON.stringify(frame) + "\n");
        const response = await Promise.race([
          next,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("ACP wire response not received")), 10_000);
          }),
        ]);
        expect(response.done).toBe(false);
        return JSON.parse(response.value!);
      } finally {
        clearTimeout(timer);
      }
    });
  } finally {
    read.end();
    try {
      await serving;
    } finally {
      lines.close();
      read.destroy();
      write.destroy();
    }
  }
}

describe("AcpServer official SDK projection", () => {
  describe.each([
    ["NEW", "session/new", "__acp_session_new"],
    ["LOAD", "session/load", "__acp_session_load"],
    ["RESUME", "session/resume", "__acp_session_resume"],
  ] as const)("A10-ACP-%s raw parameter admission", (_caseId, method, mode) => {
    it.each([
      ["MCP-CONTAINER", "mcpServers", {}],
      ["MCP-ENTRY", "mcpServers", [{ name: "missing-transport" }]],
      ["DIRECTORIES-CONTAINER", "additionalDirectories", {}],
      ["DIRECTORIES-ENTRY", "additionalDirectories", [42]],
    ] as const)(
      "%s refuses malformed input, then accepts its ordinary neighbor",
      async (_id, field, bad) => {
        const cwd = project();
        const calls: unknown[] = [];
        await withRawClient(
          async (params) => {
            calls.push(params);
            return { sessionId: "thread-raw", cwd, turns: [] };
          },
          async (exchange) => {
            const initialized = await exchange({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: 1, clientCapabilities: {} },
            });
            expect(initialized).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
            const params = {
              cwd,
              mcpServers: [],
              additionalDirectories: [cwd],
              ...(method === "session/new" ? {} : { sessionId: "thread-raw" }),
            };
            const refused = await exchange({
              jsonrpc: "2.0",
              id: 2,
              method,
              params: { ...params, [field]: bad },
            });
            expect(refused).toMatchObject({ jsonrpc: "2.0", id: 2, error: { code: -32602 } });
            expect(refused).not.toHaveProperty("result");
            expect(calls).toEqual([]);
            const accepted = await exchange({ jsonrpc: "2.0", id: 3, method, params });
            expect(accepted).toMatchObject({ jsonrpc: "2.0", id: 3 });
            expect(accepted).not.toHaveProperty("error");
            expect(accepted.result).toEqual(
              method === "session/new" ? { sessionId: "thread-raw" } : {},
            );
            expect(calls).toEqual([
              {
                mode,
                sessionId: method === "session/new" ? undefined : "thread-raw",
                repoPath: cwd,
                additionalDirectories: [cwd],
              },
            ]);
          },
        );
      },
    );
  });

  it("A10-ACP-BATCH refuses a batch without dispatching it or closing the connection", async () => {
    const cwd = project();
    const calls: unknown[] = [];
    await withRawClient(
      async (params) => {
        calls.push(params);
        return { sessionId: "thread-after-batch", cwd };
      },
      async (exchange) => {
        expect(
          await exchange({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: 1, clientCapabilities: {} },
          }),
        ).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
        const request = {
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: { cwd, mcpServers: [] },
        };
        expect(await exchange([request, { ...request, id: 3 }])).toMatchObject({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600 },
        });
        expect(calls).toEqual([]);
        const accepted = await exchange({ ...request, id: 4 });
        expect(accepted).toEqual({
          jsonrpc: "2.0",
          id: 4,
          result: { sessionId: "thread-after-batch" },
        });
        expect(calls).toEqual([
          {
            mode: "__acp_session_new",
            sessionId: undefined,
            repoPath: cwd,
            additionalDirectories: [],
          },
        ]);
      },
    );
  });

  it("A10-ACP-REINITIALIZE answers both handshakes and then accepts a session", async () => {
    const cwd = project();
    const modes: string[] = [];
    await withRawClient(
      async (params) => {
        modes.push(params.mode);
        return { sessionId: "thread-reinitialized", cwd };
      },
      async (exchange) => {
        for (const id of [1, 2]) {
          const response = await exchange({
            jsonrpc: "2.0",
            id,
            method: "initialize",
            params: { protocolVersion: 1, clientCapabilities: {} },
          });
          expect(response).toMatchObject({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } });
          expect(response).not.toHaveProperty("error");
          expect(modes).toEqual([]);
        }
        expect(
          await exchange({
            jsonrpc: "2.0",
            id: 3,
            method: "session/new",
            params: { cwd, mcpServers: [] },
          }),
        ).toEqual({ jsonrpc: "2.0", id: 3, result: { sessionId: "thread-reinitialized" } });
        expect(modes).toEqual(["__acp_session_new"]);
      },
    );
  });

  it("forwards explicit soft timer controls and presents the reached warning without cancelling", async () => {
    await withClient(
      async (params, hooks) => {
        expect(params).toMatchObject({ maxSeconds: 60, timeLimitMode: "soft" });
        hooks?.onEvent?.({
          type: "control.applied",
          payload: {
            control: { kind: "time_limit", action: "reached" },
            timeLimit: { mode: "soft" },
          },
        });
        return { summary: "completed normally", status: "succeeded" };
      },
      async (agent, updates) => {
        const result = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: "timer-session",
          prompt: [{ type: "text", text: "work" }],
          _meta: { claudexor: { maxSeconds: 60, timeLimitMode: "soft" } },
        });
        expect(result.stopReason).toBe("end_turn");
        expect(JSON.stringify(updates)).toContain("Soft time limit reached; work continues");
      },
    );
  });
  it("emits experimental terminal auth methods only after client opt-in", async () => {
    const method: acp.AuthMethodTerminal & { type: "terminal" } = {
      type: "terminal",
      id: "codex",
      name: "Sign in to Codex",
      args: ["auth", "login", "codex"],
    };
    await withClient(
      async () => ({}),
      async (agent) => {
        const unsupported = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        expect(unsupported.authMethods).toEqual([]);
      },
      { terminalAuthMethods: [method], initialize: false },
    );
    await withClient(
      async () => ({}),
      async (agent) => {
        const supported = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { auth: { terminal: true } },
        });
        expect(supported.authMethods).toEqual([method]);
      },
      { terminalAuthMethods: [method], initialize: false },
    );
    await withClient(
      async () => ({}),
      async (agent) => {
        const registryCompatible = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { _meta: { "terminal-auth": true } },
        });
        expect(registryCompatible.authMethods).toEqual([method]);
      },
      { terminalAuthMethods: [method], initialize: false },
    );
  });

  it("negotiates stable ACP and projects new/list/load/resume/close to daemon sessions", async () => {
    const cwd = project();
    const calls: any[] = [];
    const runner: RunnerFn = async (params) => {
      calls.push(params);
      switch (params.mode) {
        case "__acp_session_new":
          return { sessionId: "thread-1", cwd };
        case "__acp_session_list":
          return {
            sessions: [
              {
                sessionId: "thread-1",
                cwd,
                title: "ACP session",
                updatedAt: "2026-07-15T00:00:00Z",
              },
            ],
          };
        case "__acp_session_load":
          return {
            sessionId: "thread-1",
            cwd,
            turns: [
              { prompt: "the question", output: { kind: "answer", text: "restored answer" } },
            ],
          };
        case "__acp_session_resume":
        case "__acp_session_close":
          return { sessionId: "thread-1", cwd };
        default:
          throw new Error(`unexpected ${params.mode}`);
      }
    };
    await withClient(
      runner,
      async (agent, updates) => {
        // The stable ACP protocol version this server negotiates is pinned to the
        // literal 1 (docs/INTEGRATIONS.md). An SDK bump that moves the stable wire
        // version must fail here rather than silently renegotiate.
        expect(ACP_PROTOCOL_VERSION).toBe(1);
        const initialized = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        expect(initialized.protocolVersion).toBe(1);
        expect(initialized.agentCapabilities).toMatchObject({
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {}, close: {} },
        });
        const created = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        expect(created.sessionId).toBe("thread-1");
        const listed = await agent.request(acp.methods.agent.session.list, { cwd });
        expect(listed.sessions).toEqual([
          expect.objectContaining({ sessionId: "thread-1", cwd, title: "ACP session" }),
        ]);
        await agent.request(acp.methods.agent.session.load, {
          sessionId: "thread-1",
          cwd,
          mcpServers: [],
        });
        expect(updates.some((item) => JSON.stringify(item).includes("restored answer"))).toBe(true);
        await agent.request(acp.methods.agent.session.resume, {
          sessionId: "thread-1",
          cwd,
          mcpServers: [],
        });
        await agent.request(acp.methods.agent.session.close, { sessionId: "thread-1" });
      },
      { initialize: false },
    );
    expect(calls.map((call) => call.mode)).toEqual([
      "__acp_session_new",
      "__acp_session_list",
      "__acp_session_load",
      "__acp_session_resume",
      "__acp_session_close",
    ]);
  });

  it("rejects a session request sent before initialize without reaching the daemon", async () => {
    // SDK 2.x gates every request but `initialize` until the first successful
    // handshake (JSON-RPC -32600). The gate sits in front of our handlers, so the
    // daemon never sees the early request, and the same request then succeeds.
    const cwd = project();
    const modes: string[] = [];
    await withClient(
      async (params) => {
        modes.push(params.mode);
        return { sessionId: "thread-gated", cwd };
      },
      async (agent) => {
        const early = await agent
          .request(acp.methods.agent.session.new, { cwd, mcpServers: [] })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        expect(early).toBeInstanceOf(acp.RequestError);
        expect(early).toMatchObject({ code: -32600 });
        expect(modes).toEqual([]);
        await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        const created = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        expect(created.sessionId).toBe("thread-gated");
        expect(modes).toEqual(["__acp_session_new"]);
      },
      { initialize: false },
    );
  });

  it("accepts a symlinked session cwd without rewriting the client spelling", async () => {
    const target = project();
    const parent = reapMk(join(tmpdir(), "claudexor-acp-symlink-"));
    const cwd = join(parent, "project-link");
    symlinkSync(target, cwd, "dir");
    let received: unknown;

    await withClient(
      async (params) => {
        received = params.repoPath;
        return { sessionId: "thread-symlink", cwd };
      },
      async (agent) => {
        const created = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        expect(created.sessionId).toBe("thread-symlink");
      },
    );
    expect(received).toBe(cwd);
  });

  it("session/load replays the full history as ordered user/agent pairs before responding (QA-020)", async () => {
    const cwd = project();
    const runner: RunnerFn = async (params) => {
      if (params.mode !== "__acp_session_load") throw new Error(`unexpected ${params.mode}`);
      return {
        sessionId: "thread-h",
        cwd,
        turns: [
          {
            prompt: "  create counter lab\n\n",
            attachments: [
              { kind: "file", mime: "application/pdf", name: "counter.pdf", sizeBytes: 18 },
            ],
            output: { kind: "answer", text: "created 7 files" },
          },
          { prompt: "what is the project name?", output: { kind: "answer", text: "Counter Lab" } },
        ],
      };
    };
    await withClient(runner, async (agent, updates) => {
      // The load request resolves ONLY after the entire conversation has been
      // streamed, so by here `updates` holds every replay notification in order.
      await agent.request(acp.methods.agent.session.load, {
        sessionId: "thread-h",
        cwd,
        mcpServers: [],
      });
      const replay = updates.map((u) => [
        u.update.sessionUpdate,
        (u.update as { content?: { text?: string } }).content?.text,
      ]);
      expect(replay).toEqual([
        ["user_message_chunk", "  create counter lab\n\n"],
        ["user_message_chunk", '\n\nAttached to this turn: "counter.pdf" (application/pdf, 18 B)'],
        ["agent_message_chunk", "created 7 files"],
        ["user_message_chunk", "what is the project name?"],
        ["agent_message_chunk", "Counter Lab"],
      ]);
    });
  });

  it("round-trips a no-project session: list emits the absolute synthetic cwd and load accepts it (QA-068)", async () => {
    // The daemon owns and materializes this canonical no-project execution root
    // at startup; ensure it here so the server's load cwd validation passes.
    const noProjectCwd = noProjectRepoRoot();
    mkdirSync(noProjectCwd, { recursive: true });
    const daemon = await import("../../cli/src/daemon-run.js");
    const live = await import("../../cli/src/live.js");
    const { acpSessionQuery } = await import("../../cli/src/acp-surface-runner.js");
    const { mcpSurfaceRunner } = await import("../../cli/src/mcp-runner.js");
    const query = mcpSurfaceRunner({ acpSessionQuery });
    const active = { id: "np-1", repoRoot: null, state: "active", title: "2+2?" };
    const threads = [
      active,
      { id: "th-closed", repoRoot: project(), state: "closed" },
      { id: "th-trash", repoRoot: project(), state: "trashed" },
    ];
    const ensure = vi.spyOn(daemon, "ensureDaemon").mockResolvedValue({
      client: {},
      addr: { baseUrl: "http://127.0.0.1:1", token: "fixture" },
    } as never);
    const http = vi
      .spyOn(live, "controlApiFetch")
      .mockResolvedValueOnce(Response.json({ threads }))
      .mockResolvedValueOnce(Response.json({ thread: active, turns: [] }))
      .mockResolvedValue(new Response(null, { status: 404 }));
    const runner = vi.fn<RunnerFn>((params, hooks) => query(params, hooks));
    try {
      await withClient(runner, async (agent) => {
        const listed = await agent.request(acp.methods.agent.session.list, {});
        expect(listed.sessions.map((row) => row.sessionId)).toEqual(["np-1", "th-closed"]);
        const row = listed.sessions[0]!;
        expect(isAbsolute(row.cwd)).toBe(true);
        expect(row.cwd).toBe(noProjectCwd);
        await agent.request(acp.methods.agent.session.load, {
          sessionId: row.sessionId,
          cwd: row.cwd,
          mcpServers: [],
        });
      });
      expect(runner.mock.calls.map(([params]) => params.mode)).toEqual([
        "__acp_session_list",
        "__acp_session_load",
      ]);
      expect(runner.mock.calls[1]![0]).toMatchObject({ sessionId: "np-1", repoPath: noProjectCwd });
      expect(http.mock.calls.map(([, path]) => path)).toEqual(["/threads", "/threads/np-1"]);
    } finally {
      http.mockRestore();
      ensure.mockRestore();
    }
  });

  it("uses the daemon thread id for prompts and exposes run/status/apply truth in response metadata", async () => {
    const cwd = project();
    const prompt = `review: sk-${"a".repeat(32)} and Authorization: Bearer ${"b".repeat(32)}`;
    const runFacts = {
      run_id: "run-2",
      outcome: { lifecycle: "succeeded" },
      receiptMarker: "exact-runner-object",
    };
    let promptCall: any;
    await withClient(
      async (params) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-2", cwd };
        promptCall = params;
        return {
          runId: "run-2",
          status: "succeeded",
          summary: "completed through daemon",
          applyEligibility: { eligible: true, state: "verified" },
          runFacts,
        };
      },
      async (agent, updates) => {
        const session = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        const response = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: prompt }],
          _meta: { claudexor: { mode: "agent", access: "workspace_write" } },
        });
        expect(response.stopReason).toBe("end_turn");
        expect(response._meta?.["claudexor"]).toMatchObject({
          runId: "run-2",
          status: "succeeded",
          applyEligibility: { eligible: true },
          runFacts,
        });
        expect(agentMessages(updates)).toContain("completed through daemon");
      },
    );
    expect(promptCall).toMatchObject({
      mode: "__acp_session_prompt",
      sessionId: "thread-2",
      prompt,
      access: "workspace_write",
    });
  });

  it("refuses malformed final-message metadata on the wire before calling the runner", async () => {
    const cwd = project();
    const calls: unknown[] = [];
    await withRawClient(
      async (params) => {
        calls.push(params);
        return {
          sessionId: "notes",
          cwd,
          turns: [{ run: { runId: "run-note", finalMessages: null } }],
        };
      },
      async (exchange) => {
        let id = 1;
        const handshake = await exchange({
          jsonrpc: "2.0",
          id,
          method: "initialize",
          params: { protocolVersion: 1, clientCapabilities: {} },
        });
        expect(handshake).toMatchObject({ id, result: { protocolVersion: 1 } });
        const namespaceError = "_meta.claudexor must be an object";
        const optionError = "includeFinalMessages must be a boolean";
        for (const method of ["session/load", "session/prompt"]) {
          const params =
            method === "session/load"
              ? { cwd, mcpServers: [] }
              : { prompt: [{ type: "text", text: "Read the note." }] };
          for (const [_meta, message] of [
            [{ claudexor: null }, namespaceError],
            [{ claudexor: [] }, namespaceError],
            [{ claudexor: { includeFinalMessages: "true" } }, optionError],
            [{ claudexor: { includeFinalMessages: null } }, optionError],
          ] as const) {
            const reply = await exchange({
              jsonrpc: "2.0",
              id: ++id,
              method,
              params: { ...params, sessionId: "notes", _meta },
            });
            expect(reply, `${method}: ${JSON.stringify(_meta)}`).toMatchObject({
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: `Invalid params: ${message}` },
            });
            expect(reply).not.toHaveProperty("result");
          }
        }
        expect(calls).toEqual([]);
        // The SDK normalizes a non-record outer envelope to absent metadata.
        // Neither that normalization nor an explicit false can opt into addresses.
        for (const _meta of [
          undefined,
          null,
          "notes",
          [],
          { claudexor: { includeFinalMessages: false } },
        ]) {
          const previousCalls = calls.length;
          const ordinary = await exchange({
            jsonrpc: "2.0",
            id: ++id,
            method: "session/load",
            params: { cwd, sessionId: "notes", mcpServers: [], _meta },
          });
          expect(ordinary, `_meta = ${JSON.stringify(_meta)}`).toEqual({
            jsonrpc: "2.0",
            id,
            result: {},
          });
          expect(calls).toHaveLength(previousCalls + 1);
          expect(calls.at(-1)).not.toHaveProperty("includeFinalMessages");
        }
      },
    );
  });

  it("returns final-message addresses only on a requested prompt or replay", async () => {
    const cwd = project();
    const sessionId = "notes";
    const gap = { state: "unavailable", reason: "source_unreadable" };
    const calls: Record<string, unknown>[] = [];
    await withClient(
      async (params) => {
        calls.push(params);
        if (params.mode === "__acp_session_load")
          return {
            sessionId,
            cwd,
            turns: [
              {
                prompt: "Read the note.",
                output: { text: "Note read." },
                run: { runId: "run-1", finalMessages: gap, summary: "Internal note." },
              },
              { prompt: "Earlier note.", run: { runId: "run-2", finalMessages: null } },
              { prompt: "Draft note." },
            ],
          };
        return { summary: "Note read.", status: "succeeded", runId: "run-1", finalMessages: gap };
      },
      async (agent, updates) => {
        const load: acp.LoadSessionRequest = { cwd, sessionId, mcpServers: [] };
        const prompt: acp.PromptRequest = {
          sessionId,
          prompt: [{ type: "text", text: "Read the note." }],
        };
        const editor = { "example.test/editor": { includeFinalMessages: true } };
        for (const [option, meta] of [
          [undefined, {}],
          [undefined, { _meta: editor }],
          [false, { _meta: { ...editor, claudexor: { includeFinalMessages: false } } }],
          [true, { _meta: { ...editor, claudexor: { includeFinalMessages: true } } }],
        ] as const) {
          const replay = await agent.request(acp.methods.agent.session.load, { ...load, ...meta });
          const turn = await agent.request(acp.methods.agent.session.prompt, {
            ...prompt,
            ...meta,
          });
          if (option) {
            expect(replay._meta?.["claudexor"]).toEqual({
              turns: [
                { runId: "run-1", finalMessages: gap },
                { runId: "run-2", finalMessages: null },
              ],
            });
            expect(turn._meta?.["claudexor"]).toMatchObject({ runId: "run-1", finalMessages: gap });
            for (const call of calls.slice(-2)) expect(call["includeFinalMessages"]).toBe(true);
          } else {
            expect(replay).toEqual({});
            expect(turn._meta?.["claudexor"]).not.toHaveProperty("finalMessages");
            for (const call of calls.slice(-2))
              expect(call).not.toHaveProperty("includeFinalMessages");
          }
          expect(turn.stopReason).toBe("end_turn");
          expect(JSON.stringify(updates)).not.toContain("finalMessages");
          for (const call of calls.slice(-2)) {
            expect(call).not.toHaveProperty("_meta");
            expect(call).not.toHaveProperty(["example.test/editor"]);
          }
        }
      },
    );
  });

  const database = {
    id: "db",
    kind: "single",
    prompt: "Which database?",
    options: [
      { id: "pg", label: "Postgres" },
      { id: "sqlite", label: "SQLite" },
    ],
  };
  const features = {
    id: "features",
    kind: "multi",
    prompt: "Which features?",
    options: [
      { id: "auth", label: "Auth" },
      { id: "billing", label: "Billing" },
    ],
  };
  const databaseLines = ["1. Which database? (choose one)", "   a) Postgres", "   b) SQLite"];
  it.each([
    {
      questions: [
        { ...database, allow_text: false },
        { id: "notes", kind: "text", prompt: "Any constraints?", options: [], allow_text: true },
      ],
      heading: "2 open questions. Answer them",
      lines: [...databaseLines, "2. Any constraints? (free text)"],
    },
    {
      questions: [
        database,
        features,
        { id: "notes", kind: "text", prompt: "Constraints?", allow_text: true },
      ],
      heading: "3 open questions. Answer them",
      lines: [
        ...databaseLines,
        "2. Which features? (choose one or more)",
        "   a) Auth",
        "   b) Billing",
        "3. Constraints? (free text)",
      ],
    },
    {
      questions: [{ id: "q", kind: "text", prompt: "Why?" }],
      heading: "1 open question. Answer it",
      lines: ["1. Why? (free text)"],
    },
    { questions: [], heading: "", lines: [] },
  ])(
    "delivers open plan questions as turn text (count $questions.length)",
    async ({ questions, heading, lines }) => {
      const cwd = project();
      await withClient(
        async (params) => {
          if (params.mode === "__acp_session_new") return { sessionId: "thread-plan", cwd };
          return {
            runId: "plan-run-1",
            status: "succeeded",
            summary: "Drafted a plan.",
            applyEligibility: null,
            planReadiness: { state: "needs_answers", questionCount: questions.length },
            planQuestions: questions,
          };
        },
        async (agent, updates) => {
          const session = await agent.request(acp.methods.agent.session.new, {
            cwd,
            mcpServers: [],
          });
          const response = await agent.request(acp.methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "plan the migration" }],
            _meta: { claudexor: { mode: "plan" } },
          });
          // A plan turn that needs answers still ENDS the turn normally; the user's
          // next prompt is an ordinary follow-up plan turn.
          expect(response.stopReason).toBe("end_turn");
          const block = [
            `This plan has ${heading} in your next message and I'll revise the plan:`,
            "",
            ...lines,
          ].join("\n");
          expect(agentMessages(updates)).toEqual([
            "Drafted a plan.",
            ...(lines.length ? [block] : []),
          ]);
        },
      );
    },
  );

  it("does NOT render a question block for a ready plan turn", async () => {
    const cwd = project();
    await withClient(
      async (params) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-ready", cwd };
        return {
          runId: "plan-run-2",
          status: "succeeded",
          summary: "Plan ready.",
          applyEligibility: null,
          planReadiness: { state: "ready", questionCount: 0 },
          planQuestions: [],
        };
      },
      async (agent, updates) => {
        const session = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        const response = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "plan it" }],
          _meta: { claudexor: { mode: "plan" } },
        });
        expect(response._meta?.["claudexor"]).toMatchObject({ runFacts: null });
        expect(JSON.stringify(updates)).not.toContain("open question");
      },
    );
  });

  it("presents an option-less (free-text) mid-run question as turn text, NEVER silently skipping it (D14/B5)", async () => {
    const cwd = project();
    const header = `Ticket context ${"detail ".repeat(40)}END`;
    let captured: unknown = "unset";
    await withClient(
      async (params, hooks) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-ft", cwd };
        // The engine raises a free-text question mid-run (no options).
        captured = await hooks!.onInteraction!({
          run_id: "run-ft-1",
          request: {
            interaction_id: "int-1",
            questions: [{ id: "q1", header, question: "What ticket does this fix?", options: [] }],
          },
        });
        return { runId: "run-ft-1", status: "succeeded", summary: "done", applyEligibility: null };
      },
      async (agent, updates) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "go" }],
          _meta: { claudexor: { mode: "agent" } },
        });
        // No synthesized answer for a question ACP cannot answer.
        expect(captured).toBeNull();
        // The question is disclosed as turn text naming the documented remedy.
        const text = agentMessages(updates).join("\n");
        expect(text).toContain("What ticket does this fix?");
        expect(text).toContain(header);
        expect(text).toContain("claudexor follow run-ft-1");
      },
    );
  });

  /** Runs one ACP prompt whose run raises `request`; returns the hook's answer,
   * the turn text and its tool-call rows as [update, call, status]. */
  async function answerThroughAcp(
    request: Record<string, unknown>,
    choose: Parameters<typeof withClient>[3],
    extra: Record<string, unknown> = {},
  ) {
    const cwd = project();
    let captured: unknown = "unset";
    let text = "";
    let calls: Array<[string, string, unknown]> = [];
    await withClient(
      async (params, hooks) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-q", cwd };
        captured = await hooks!.onInteraction!({ run_id: "run-q-1", request, ...extra });
        return { runId: "run-q-1", status: "succeeded", summary: "done", applyEligibility: null };
      },
      async (agent, updates) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "go" }],
          _meta: { claudexor: { mode: "agent" } },
        });
        text = agentMessages(updates).join("\n");
        calls = updates
          .map((note) => note.update)
          .flatMap((update): Array<[string, string, unknown]> =>
            update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
              ? [[update.sessionUpdate, update.toolCallId, update.status]]
              : [],
          );
      },
      {},
      choose,
    );
    return { captured, text, calls };
  }

  const skipEveryInclude: Parameters<typeof withClient>[3] = (options) =>
    options.find((option) => option.optionId === "skip")?.optionId ?? options[0]!.optionId;

  it("proposes the answered questions as a partial answer and names the skipped one it would close", async () => {
    const { captured, text } = await answerThroughAcp(
      {
        interaction_id: "int-skip",
        questions: [
          {
            id: "q1",
            question: "Which platforms?",
            multi_select: true,
            options: [{ label: "macOS" }, { label: "linux" }],
          },
          { id: "q2", question: "Which shell?", options: [{ label: "zsh" }] },
        ],
      },
      skipEveryInclude,
    );
    // No row for the skipped question: an empty row would be refused before it
    // could consume the pending interaction, so the answered one goes alone.
    // The message precedes the submission, so it states the closing effect only
    // conditionally: the answer may still fail or be refused.
    expect(captured).toEqual({
      interaction_id: "int-skip",
      answers: [{ question_id: "q2", selected_labels: ["zsh"], free_text: null }],
    });
    expect(text).toContain("The chosen answers will now be submitted as a partial answer.");
    expect(text).toContain("Once it is accepted, it closes this question set");
    expect(text).toContain("1. Which platforms? (every option skipped)");
    expect(text).toContain("can no longer be answered in this run");
    expect(text).toContain(
      "Until then the set stays pending and can be answered with `claudexor follow run-q-1`",
    );
    expect(text).not.toContain("were sent");
    expect(text).not.toContain("No answer was sent");
  });

  it("sends nothing when nothing is chosen and says the run stays paused, with its expiry", async () => {
    const { captured, text } = await answerThroughAcp(
      {
        interaction_id: "int-none",
        questions: [
          {
            id: "q1",
            question: "Which platforms?",
            multi_select: true,
            options: [{ label: "macOS" }, { label: "linux" }],
          },
          { id: "q2", question: "Which shell?", options: [{ label: "zsh" }] },
        ],
      },
      // Skip every include round and dismiss the single choice.
      (options) => (options.some((option) => option.optionId === "skip") ? "skip" : null),
      { timeoutAt: "2026-11-02T12:00:00.000Z" },
    );
    expect(captured).toBeNull();
    expect(text).toContain("No answer was sent, so this run stays paused");
    expect(text).toContain("1. Which platforms? (every option skipped)");
    expect(text).toContain("2. Which shell? (dismissed without a choice)");
    expect(text).toContain("`claudexor follow run-q-1`");
    expect(text).toContain(
      "If nobody answers by 2026-11-02T12:00:00.000Z, it is declined automatically",
    );
  });

  it("shows each question's header and option descriptions as permission prompt content", async () => {
    const prompts: acp.RequestPermissionRequest[] = [];
    const { captured } = await answerThroughAcp(
      {
        interaction_id: "int-content",
        questions: [
          {
            id: "q1",
            header: "Rollout",
            question: "Which rollout should I use?",
            options: [
              { label: "Canary", description: "Gradual traffic shift" },
              { label: "Blue-green", description: "Switch all traffic at once" },
            ],
          },
          {
            id: "q2",
            header: "Targets",
            question: "Which platforms?",
            multi_select: true,
            options: [{ label: "macOS", description: "Apple silicon only" }],
          },
        ],
      },
      (options, request) => {
        prompts.push(request);
        return options[0]!.optionId;
      },
    );
    const texts = prompts.map((request) =>
      (request.toolCall.content ?? []).map((item) =>
        item.type === "content" && item.content.type === "text" ? item.content.text : "",
      ),
    );
    expect(texts).toEqual([
      [
        "Rollout\n\nWhich rollout should I use?\n\n- Canary: Gradual traffic shift\n- Blue-green: Switch all traffic at once",
      ],
      ["Targets\n\nWhich platforms?\n\n- macOS: Apple silicon only"],
    ]);
    expect(prompts.map((request) => request.toolCall.title)).toEqual([
      "Which rollout should I use?",
      'Which platforms? — include "macOS"?',
    ]);
    expect(captured).toEqual({
      interaction_id: "int-content",
      answers: [
        { question_id: "q1", selected_labels: ["Canary"], free_text: null },
        { question_id: "q2", selected_labels: ["macOS"], free_text: null },
      ],
    });
  });

  it("shows every option of a multi-select question in each include/skip round (#651)", async () => {
    const prompts: acp.RequestPermissionRequest[] = [];
    const options = [
      { label: "macOS", description: "Apple silicon only" },
      { label: "Linux", description: "glibc 2.39 or newer" },
      { label: "Windows", description: "x64 only" },
    ];
    const { captured } = await answerThroughAcp(
      {
        interaction_id: "int-multi",
        questions: [
          {
            id: "q1",
            header: "Targets",
            question: "Which platforms?",
            multi_select: true,
            options,
          },
        ],
      },
      (choices, request) => {
        prompts.push(request);
        return choices[0]!.optionId;
      },
    );
    const whole =
      "Targets\n\nWhich platforms?\n\n- macOS: Apple silicon only\n- Linux: glibc 2.39 or newer\n- Windows: x64 only";
    expect(
      prompts.map((request) =>
        (request.toolCall.content ?? []).map((item) =>
          item.type === "content" && item.content.type === "text" ? item.content.text : "",
        ),
      ),
    ).toEqual([[whole], [whole], [whole]]);
    expect(prompts.map((request) => request.toolCall.title)).toEqual(
      options.map(({ label }) => `Which platforms? — include "${label}"?`),
    );
    expect(captured).toEqual({
      interaction_id: "int-multi",
      answers: [
        { question_id: "q1", selected_labels: ["macOS", "Linux", "Windows"], free_text: null },
      ],
    });
  });

  it("closes an async question's prompt as failed when the editor's permission request fails, without an answer", async () => {
    const cwd = project();
    let outcome: unknown = "unset";
    const updates = await withClient(
      async (params, hooks) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-fail", cwd };
        outcome = await hooks!.onInteraction!({
          run_id: "run-fail-1",
          request: {
            interaction_id: "int-fail",
            delivery: "async",
            questions: [
              {
                id: "q1",
                question: "Which shell?",
                options: [{ label: "zsh" }, { label: "bash" }],
              },
            ],
          },
        }).then(
          (value: unknown) => ({ resolved: value }),
          (error: unknown) => ({ rejected: error }),
        );
        return {
          runId: "run-fail-1",
          status: "succeeded",
          summary: "done",
          applyEligibility: null,
        };
      },
      async (agent, updates) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "go" }],
          _meta: { claudexor: { mode: "agent" } },
        });
        return updates.map((note) => note.update);
      },
      {},
      () => {
        throw new Error("permission prompts are unavailable here");
      },
    );
    // The call opened for the question is closed, never left pending.
    const call = updates.filter(
      (update) =>
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
        update.toolCallId === "int-fail:q1",
    ) as Array<{ sessionUpdate: string; status?: string; content?: unknown[] }>;
    expect(call.map((update) => [update.sessionUpdate, update.status])).toEqual([
      ["tool_call", "pending"],
      ["tool_call_update", "failed"],
    ]);
    // It keeps the question and says it was not answered here and stays open.
    const closing = JSON.stringify(call[1]?.content ?? []);
    expect(closing).toContain("Which shell?");
    expect(closing).toContain("could not be asked here");
    expect(closing).toContain("`claudexor follow run-fail-1`");
    // The hook fails: neither an answer nor a decline is made up.
    expect(outcome).toMatchObject({ rejected: expect.any(Error) });
  });

  it("fails with both errors when the failed prompt's close cannot be sent either", async () => {
    const requestFailure = new Error("permission request failed");
    const closeFailure = new Error("connection closed");
    const sent: unknown[] = [];
    const client = {
      notify: async (_method: string, params: { update: { sessionUpdate: string } }) => {
        if (params.update.sessionUpdate === "tool_call_update") throw closeFailure;
        sent.push(params.update);
      },
      request: async () => {
        throw requestFailure;
      },
    };
    const outcome = await requestInteractionAnswers(
      client as never,
      "session-1",
      {
        run_id: "run-1",
        request: {
          interaction_id: "int-1",
          delivery: "async",
          questions: [{ id: "q1", question: "Which shell?", options: [{ label: "zsh" }] }],
        },
      },
      async () => undefined,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(AggregateError);
    expect((outcome as AggregateError).errors).toEqual([requestFailure, closeFailure]);
    expect(sent).toEqual([
      expect.objectContaining({ sessionUpdate: "tool_call", status: "pending" }),
    ]);
  });

  /** A multi-select question of three options, then a single choice. */
  const roundRequest = (interactionId: string) => ({
    interaction_id: interactionId,
    delivery: "async",
    questions: [
      {
        id: "q1",
        question: "Which platforms?",
        multi_select: true,
        options: [{ label: "macOS" }, { label: "linux" }, { label: "windows" }],
      },
      { id: "q2", question: "Which shell?", options: [{ label: "zsh" }] },
    ],
  });

  it.each([
    ["reports the cancellation", null],
    ["answers before it sees the cancellation", "include"],
  ] as const)(
    "ends a multi-select round whose signal aborts during its first option when the editor %s",
    async (_case, reply) => {
      const controller = new AbortController();
      const asked: string[] = [];
      const { captured, text, calls } = await answerThroughAcp(
        roundRequest("int-abort"),
        (_options, request) => {
          asked.push(request.toolCall.toolCallId);
          controller.abort({ kind: "interaction_resolved" });
          return reply;
        },
        { signal: controller.signal },
      );
      // The open call is closed, and it cannot claim an answer the round dropped.
      expect(calls).toEqual([
        ["tool_call", "int-abort:q1:opt-1", "pending"],
        ["tool_call_update", "int-abort:q1:opt-1", "failed"],
      ]);
      expect(asked).toEqual(["int-abort:q1:opt-1"]);
      expect(captured).toBeNull();
      expect(text).not.toContain("Which platforms?");
      expect(text).not.toContain("partial answer");
      expect(text).not.toContain("No answer was sent");
    },
  );

  it("opens no prompt for a round whose signal is already aborted", async () => {
    const asked: string[] = [];
    const { captured, text, calls } = await answerThroughAcp(
      roundRequest("int-closed"),
      (options, request) => {
        asked.push(request.toolCall.toolCallId);
        return options[0]!.optionId;
      },
      { signal: AbortSignal.abort({ kind: "bridge_closed" }) },
    );
    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(captured).toBeNull();
    expect(text).not.toContain("Which platforms?");
  });

  it("answers every option of a multi-select round while its signal stays live", async () => {
    const { captured, calls } = await answerThroughAcp(
      roundRequest("int-live"),
      (options) => options[0]!.optionId,
      { signal: new AbortController().signal },
    );
    expect(captured).toEqual({
      interaction_id: "int-live",
      answers: [
        { question_id: "q1", selected_labels: ["macOS", "linux", "windows"], free_text: null },
        { question_id: "q2", selected_labels: ["zsh"], free_text: null },
      ],
    });
    expect(calls.filter(([update]) => update === "tool_call_update")).toEqual([
      ["tool_call_update", "int-live:q1:opt-1", "completed"],
      ["tool_call_update", "int-live:q1:opt-2", "completed"],
      ["tool_call_update", "int-live:q1:opt-3", "completed"],
      ["tool_call_update", "int-live:q2", "completed"],
    ]);
  });

  it("still names skipped options and dismissed choices while its signal stays live", async () => {
    const { captured, text, calls } = await answerThroughAcp(
      roundRequest("int-skipped"),
      (options) => (options.some((option) => option.optionId === "skip") ? "skip" : null),
      { signal: new AbortController().signal },
    );
    expect(captured).toBeNull();
    expect(text).toContain("No answer was sent. The agent keeps working");
    expect(text).toContain("1. Which platforms? (every option skipped)");
    expect(text).toContain("2. Which shell? (dismissed without a choice)");
    // Skipping is an answer to the round's own prompt; dismissing is not.
    expect(calls.filter(([update]) => update === "tool_call_update")).toEqual([
      ["tool_call_update", "int-skipped:q1:opt-1", "completed"],
      ["tool_call_update", "int-skipped:q1:opt-2", "completed"],
      ["tool_call_update", "int-skipped:q1:opt-3", "completed"],
      ["tool_call_update", "int-skipped:q2", "failed"],
    ]);
  });

  /** A free-text question, an answered choice, then a multi-select round the
   * signal closes at `step` of its first option. */
  async function closeRoundAt(step: "opening" | "rejecting" | "picking" | "closing") {
    const controller = new AbortController();
    const first = "int-step:q3:opt-1";
    const calls: Array<[string, string, unknown]> = [];
    const requested: string[] = [];
    const said: string[] = [];
    const client = {
      notify: async (_method: string, params: { update: Record<string, unknown> }) => {
        const { sessionUpdate, toolCallId, status } = params.update;
        calls.push([String(sessionUpdate), String(toolCallId), status]);
        await Promise.resolve();
        if (
          toolCallId === first &&
          step === (sessionUpdate === "tool_call" ? "opening" : "closing")
        )
          controller.abort({ kind: "interaction_resolved" });
      },
      request: async (_method: string, params: { toolCall: { toolCallId: string } }) => {
        const id = params.toolCall.toolCallId;
        requested.push(id);
        if (id === first && (step === "rejecting" || step === "picking"))
          controller.abort({ kind: "interaction_resolved" });
        if (id === first && step === "rejecting") throw new Error("request cancelled");
        return {
          outcome: { outcome: "selected", optionId: id === "int-step:q2" ? "opt-1" : "include" },
        };
      },
    };
    const outcome = await requestInteractionAnswers(
      client as never,
      "session-1",
      {
        run_id: "run-1",
        signal: controller.signal,
        request: {
          interaction_id: "int-step",
          delivery: "async",
          questions: [
            { id: "q1", question: "Why?", options: [] },
            { id: "q2", question: "Which shell?", options: [{ label: "zsh" }] },
            {
              id: "q3",
              question: "Which platforms?",
              multi_select: true,
              options: [{ label: "macOS" }, { label: "linux" }],
            },
          ],
        },
      },
      async (text) => {
        said.push(text);
      },
    );
    return { outcome, said, requested, calls, first };
  }

  it.each([
    ["while its prompt is being opened", "opening", "failed", false],
    ["while its request fails", "rejecting", "failed", true],
    ["while the editor's pick comes back", "picking", "failed", true],
    ["while its answered option is being closed", "closing", "completed", true],
  ] as const)(
    "ends the round without a later option, partial answer or message when closed %s",
    async (_case, step, lastStatus, requestSent) => {
      const { outcome, said, requested, calls, first } = await closeRoundAt(step);
      expect(outcome).toBeNull();
      expect(said).toEqual([]);
      expect(requested).toEqual(requestSent ? ["int-step:q2", first] : ["int-step:q2"]);
      expect(calls).toEqual([
        ["tool_call", "int-step:q2", "pending"],
        ["tool_call_update", "int-step:q2", "completed"],
        ["tool_call", first, "pending"],
        ["tool_call_update", first, lastStatus],
      ]);
    },
  );

  it("does not report a single choice whose pick arrives after the round closed", async () => {
    const controller = new AbortController();
    const calls: Array<[string, string, unknown]> = [];
    const said: string[] = [];
    const outcome = await requestInteractionAnswers(
      {
        notify: async (_method: string, params: { update: Record<string, unknown> }) => {
          const { sessionUpdate, toolCallId, status } = params.update;
          calls.push([String(sessionUpdate), String(toolCallId), status]);
        },
        request: async () => {
          controller.abort({ kind: "interaction_resolved" });
          return { outcome: { outcome: "selected", optionId: "opt-1" } };
        },
      } as never,
      "session-1",
      {
        run_id: "run-1",
        signal: controller.signal,
        request: {
          interaction_id: "int-one",
          delivery: "async",
          questions: [
            { id: "q1", question: "Which shell?", options: [{ label: "zsh" }] },
            { id: "q2", question: "Which editor?", options: [{ label: "vim" }] },
          ],
        },
      },
      async (text) => {
        said.push(text);
      },
    );
    expect(outcome).toBeNull();
    expect(said).toEqual([]);
    expect(calls).toEqual([
      ["tool_call", "int-one:q1", "pending"],
      ["tool_call_update", "int-one:q1", "failed"],
    ]);
  });

  it("still fails the round when a permission request fails while its signal is live", async () => {
    const failure = new Error("permission request failed");
    const requested: string[] = [];
    const calls: Array<[string, unknown]> = [];
    const outcome = await requestInteractionAnswers(
      {
        notify: async (_method: string, params: { update: Record<string, unknown> }) => {
          calls.push([String(params.update.sessionUpdate), params.update.status]);
        },
        request: async (_method: string, params: { toolCall: { toolCallId: string } }) => {
          requested.push(params.toolCall.toolCallId);
          throw failure;
        },
      } as never,
      "session-1",
      {
        run_id: "run-1",
        signal: new AbortController().signal,
        request: roundRequest("int-failed"),
      },
      async () => undefined,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(outcome).toBe(failure);
    expect(requested).toEqual(["int-failed:q1:opt-1"]);
    expect(calls).toEqual([
      ["tool_call", "pending"],
      ["tool_call_update", "failed"],
    ]);
  });

  it("maps a FAILED daemon lifecycle to refusal instead of a false normal end_turn", async () => {
    // D8: a needs-review run has a SUCCEEDED lifecycle and ends end_turn (the
    // process completed); only failed/interrupted lifecycles are a refusal.
    const cwd = project();
    const failure = {
      phase: "execute",
      category: "auth",
      code: null,
      harnessId: "claude",
      attemptId: "a01",
      safeMessage: "Authentication expired",
      rawDetailRef: "attempts/a01/failure.json",
      logRefs: ["attempts/a01/stderr.log"],
      eventRefs: ["events.jsonl#42"],
      runDir: "/tmp/run-failed",
      nextActions: ["Log in again"],
    };
    await withClient(
      async (params) =>
        params.mode === "__acp_session_new"
          ? { sessionId: "thread-blocked", cwd }
          : {
              runId: "run-failed",
              status: "failed",
              summary: "harness failed",
              failure,
              applyEligibility: { eligible: false, requiredAction: "accept_risk" },
            },
      async (agent) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        const response = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "go" }],
        });
        expect(response.stopReason).toBe("refusal");
        expect(response._meta?.["claudexor"]).toMatchObject({
          status: "failed",
          failure,
        });
      },
    );
  });

  it("maps a daemon hard deadline to refusal without requiring a local abort", async () => {
    const cwd = project();
    await withClient(
      async (params) =>
        params.mode === "__acp_session_new"
          ? { sessionId: "thread-daemon-cancelled", cwd }
          : {
              runId: "run-daemon-cancelled",
              status: "cancelled",
              summary: "Time limit reached",
              outcomeFacts: {
                lifecycle: "cancelled",
                noChanges: false,
                checks: "not_configured",
                review: "not_run",
                reason: "wall_clock_exceeded",
              },
              outcomeBanner: "Time limit reached",
              applyEligibility: null,
            },
      async (agent) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        const response = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "go" }],
        });
        expect(response.stopReason).toBe("refusal");
        expect(response._meta?.["claudexor"]).toMatchObject({
          status: "cancelled",
          outcomeFacts: { reason: "wall_clock_exceeded" },
          outcomeBanner: "Time limit reached",
        });
      },
    );
  });

  it("does not publish malformed legacy outcome facts as typed ACP metadata", async () => {
    const cwd = project();
    await withClient(
      async (params) =>
        params.mode === "__acp_session_new"
          ? { sessionId: "thread-malformed-facts", cwd }
          : {
              runId: "run-malformed-facts",
              status: "cancelled",
              summary: "cancelled",
              outcomeFacts: { reason: "wall_clock_exceeded" },
            },
      async (agent) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        const response = await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "go" }],
        });

        expect(response.stopReason).toBe("cancelled");
        expect(response._meta?.["claudexor"]).toMatchObject({
          status: "cancelled",
          outcomeFacts: null,
        });
      },
    );
  });

  it("advertises ACP media and preserves block references and attachment order on one turn", async () => {
    const cwd = project();
    const calls: Record<string, unknown>[] = [];
    // The bytes stay opaque at this surface. Format checks belong to the lane.
    const wav = "UklGRiYAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQIAAAAAAA==";
    await withClient(
      async (params) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-files", cwd };
        calls.push(params);
        return { runId: "run-files", status: "succeeded", summary: "ok" };
      },
      async (agent) => {
        const initialized = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        expect(initialized.agentCapabilities?.promptCapabilities).toEqual({
          image: true,
          audio: true,
          embeddedContext: true,
        });
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        expect(
          await agent.request(acp.methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [
              { type: "text", text: "First image" },
              { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
              { type: "text", text: "Then sound" },
              { type: "audio", mimeType: "audio/wav", data: wav },
              {
                type: "resource",
                resource: { uri: "memory://note", mimeType: "text/plain", text: "α\n```\n " },
              },
              {
                type: "resource",
                resource: {
                  uri: "file:///editor/report.pdf",
                  mimeType: "application/pdf",
                  blob: "JVBERg==",
                },
              },
              { type: "resource_link", uri: "file:///editor/reference", name: "reference" },
              {
                type: "resource",
                resource: { uri: "memory://image", mimeType: "image/png", blob: "AAEC" },
              },
              {
                type: "resource",
                resource: {
                  uri: "file:///editor/clip.mp4",
                  mimeType: "video/mp4",
                  blob: "AAAAHGZ0eXA=",
                },
              },
            ],
            _meta: { claudexor: { mode: "plan" } },
          }),
        ).toMatchObject({ stopReason: "end_turn" });
        await agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "Do they agree?" }],
        });
      },
      { initialize: false },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]?.attachments).toEqual([
      { kind: "image", mime: "image/png", name: "acp-image-2", data: "aGVsbG8=" },
      { kind: "file", mime: "audio/wav", name: "acp-audio-4", data: wav },
      {
        kind: "file",
        mime: "text/plain",
        name: "acp-resource-5",
        data: Buffer.from("α\n```\n ", "utf8").toString("base64"),
      },
      { kind: "file", mime: "application/pdf", name: "acp-resource-6", data: "JVBERg==" },
      { kind: "image", mime: "image/png", name: "acp-resource-8", data: "AAEC" },
      { kind: "file", mime: "video/mp4", name: "acp-resource-9", data: "AAAAHGZ0eXA=" },
    ]);
    expect(calls[0]).toMatchObject({
      sessionId: "thread-files",
      runMode: "plan",
      prompt: [
        "First image",
        "Attachment: acp-image-2 (image/png)",
        "Then sound",
        "Attachment: acp-audio-4 (audio/wav)",
        "Attachment: acp-resource-5 (text/plain)\nContext from memory://note:\n````\nα\n```\n \n````",
        "Attachment: acp-resource-6 (application/pdf)",
        "Referenced resource: file:///editor/reference (reference)",
        "Attachment: acp-resource-8 (image/png)",
        "Attachment: acp-resource-9 (video/mp4)",
      ].join("\n\n"),
    });
    expect(calls[1]).toMatchObject({
      sessionId: "thread-files",
      prompt: "Do they agree?",
      attachments: [],
    });
  });

  it("rejects malformed media as invalid ACP params before an earlier valid block can upload", async () => {
    const cwd = project();
    const runner = vi.fn<RunnerFn>().mockResolvedValue({ sessionId: "thread-invalid-media", cwd });
    await withClient(runner, async (agent) => {
      const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
      for (const data of ["a", "UklG?RiY=", "UklG\nRiY=", "Zh==", "Zg===", ""]) {
        await expect(
          agent.request(acp.methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [
              { type: "image", mimeType: "image/png", data: "aGVsbG8=" },
              { type: "audio", mimeType: "audio/wav", data },
            ],
          }),
        ).rejects.toMatchObject({ code: -32602, data: { blockIndex: 1, blockType: "audio" } });
      }
    });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("returns the daemon's attachment admission refusal and leaves the next prompt usable", async () => {
    const cwd = project();
    const calls: Record<string, unknown>[] = [];
    const failure = {
      code: "attachment_pool_unsupported",
      retryable: false,
      requiredActions: ["Choose a harness that supports audio/wav."],
      fieldErrors: { attachments: ["The selected harness does not accept audio/wav."] },
    };
    await withClient(
      async (params) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-audio-refused", cwd };
        calls.push(params);
        if (calls.length === 1) {
          // controlProblemError carries these daemon fields on the bridge Error.
          throw Object.assign(new Error("Audio unsupported on the selected route."), failure);
        }
        return { runId: "run-text-only", status: "succeeded", summary: "ok" };
      },
      async (agent) => {
        const { sessionId } = await agent.request(acp.methods.agent.session.new, {
          cwd,
          mcpServers: [],
        });
        await expect(
          agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "audio", mimeType: "audio/wav", data: "AAEC" }],
          }),
        ).rejects.toMatchObject({
          code: -32000,
          message: "Audio unsupported on the selected route.",
          data: { claudexor: failure },
        });
        expect(
          await agent.request(acp.methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: "Text instead" }],
          }),
        ).toMatchObject({ stopReason: "end_turn" });
      },
    );
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ prompt: "Attachment: acp-audio-1 (audio/wav)" });
    expect(calls[1]).toMatchObject({ prompt: "Text instead", attachments: [] });
  });

  it("propagates session/cancel to the active daemon prompt", async () => {
    const cwd = project();
    let aborted = false;
    let abortReason: unknown;
    await withClient(
      async (params, hooks) => {
        if (params.mode === "__acp_session_new") return { sessionId: "thread-cancel", cwd };
        await new Promise<void>((resolve) => {
          hooks?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              abortReason = hooks?.signal?.reason;
              resolve();
            },
            { once: true },
          );
        });
        return { runId: "run-cancel", status: "cancelled", summary: "cancelled" };
      },
      async (agent) => {
        const session = await agent.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
        const prompt = agent.request(acp.methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "long" }],
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        await agent.notify(acp.methods.agent.session.cancel, { sessionId: session.sessionId });
        expect((await prompt).stopReason).toBe("cancelled");
      },
    );
    expect(aborted).toBe(true);
    expect(abortReason).toBe("user_cancelled");
  });

  // #450: ACP v1 has two terminal tool statuses, completed ("completed
  // successfully") and failed. A command handed to a background shell, timed
  // out, or in an unknown state must not read as completed, and must still get
  // a terminal update: no later frame for that call is guaranteed to arrive.
  it("closes unconfirmed command results as failed with their typed state, never completed", async () => {
    const shell = (useId: string, extra: Record<string, unknown>) => ({
      type: "harness.event",
      payload: {
        type: "tool_result",
        tool: { name: "shell", kind: "command", use_id: useId, target: "run", ...extra },
      },
    });
    const handoff = {
      state: "backgrounded",
      background_reason: "timeout",
      timeout_ms: 30000,
      shell_id: "3",
      pid: 4242,
    };
    const updates = await withClient(
      async (_params, hooks) => {
        for (const id of ["bg", "timeout", "unknown", "exit0", "legacy", "failed"]) {
          hooks?.onEvent?.({
            type: "harness.event",
            payload: { type: "tool_call", tool: { name: "shell", kind: "command", use_id: id } },
          });
        }
        hooks?.onEvent?.(shell("bg", { status: "ok", command_outcome: handoff }));
        hooks?.onEvent?.(
          shell("timeout", {
            status: "ok",
            command_outcome: { state: "timed_out", timeout_ms: 30000 },
          }),
        );
        hooks?.onEvent?.(shell("unknown", { status: "ok", command_outcome: { state: "unknown" } }));
        hooks?.onEvent?.(
          shell("exit0", { status: "ok", exit_code: 0, command_outcome: { state: "exited" } }),
        );
        hooks?.onEvent?.(shell("legacy", { status: "ok" }));
        hooks?.onEvent?.(shell("failed", { status: "error", exit_code: 1 }));
        return { summary: "done", status: "succeeded" };
      },
      async (agent, received) => {
        await agent.request(acp.methods.agent.session.prompt, {
          sessionId: "tool-session",
          prompt: [{ type: "text", text: "work" }],
        });
        return received;
      },
    );
    const closed = updates
      .map((note) => note.update)
      .filter((update) => update.sessionUpdate === "tool_call_update");
    expect(closed.map((update) => update.toolCallId).sort()).toEqual([
      "bg",
      "exit0",
      "failed",
      "legacy",
      "timeout",
      "unknown",
    ]);
    const results = new Map(closed.map((update) => [update.toolCallId, update] as const));
    expect(results.get("bg")?.status).toBe("failed");
    expect(JSON.stringify(results.get("bg")?.content)).toContain(
      "Handed off to background after its 30s timeout; completion not observed · shell 3 · pid 4242",
    );
    expect(results.get("bg")?._meta).toEqual({ claudexor: { commandOutcome: handoff } });
    expect(results.get("timeout")?.status).toBe("failed");
    expect(JSON.stringify(results.get("timeout")?.content)).toContain(
      "Timed out after 30s · exit status unknown",
    );
    expect(results.get("unknown")?.status).toBe("failed");
    expect(JSON.stringify(results.get("unknown")?.content)).toContain(
      "Command outcome not reported",
    );
    expect(results.get("exit0")).toMatchObject({ status: "completed" });
    expect(results.get("exit0")?.content).toBeUndefined();
    expect(results.get("legacy")?.status).toBe("completed");
    expect(results.get("failed")?.status).toBe("failed");
    expect(results.get("failed")?.content).toBeUndefined();
  });

  // #546: a later `command_outcome_refined` status (the vendor reported the
  // end of a background command, without an exit code) updates the SAME closed
  // call. ACP: "All fields except the tool call ID are optional - only changed
  // fields need to be included", and `content` is "Replace the content
  // collection". `status` is omitted, so `failed` stands: never reopened, never
  // `completed`, and never a second result.
  describe("a background completion reported after the call closed", () => {
    const tool = { name: "shell", kind: "command", use_id: "bg", target: "sleep 45" };
    const handoff = { state: "backgrounded", background_reason: "requested", shell_id: "3" };
    const reported = (completion_status: string) => ({
      ...handoff,
      state: "completion_reported",
      completion_status,
    });
    const call = (useId = "bg") => ({
      type: "harness.event",
      payload: { type: "tool_call", tool: { ...tool, use_id: useId } },
    });
    const result = (extra: Record<string, unknown>, useId = "bg") => ({
      type: "harness.event",
      payload: { type: "tool_result", tool: { ...tool, use_id: useId, status: "ok", ...extra } },
    });
    const refinement = (
      commandOutcome: unknown,
      useId = "bg",
      code = "command_outcome_refined",
    ) => ({
      type: "harness.event",
      payload: {
        type: "status",
        text: "engine text",
        tool: { ...tool, use_id: useId, command_outcome: commandOutcome },
        payload: { code },
      },
    });
    const replay = async (events: unknown[]) =>
      withClient(
        async (_params, hooks) => {
          for (const event of events) hooks?.onEvent?.(event);
          return { summary: "done", status: "succeeded" };
        },
        async (agent, received) => {
          await agent.request(acp.methods.agent.session.prompt, {
            sessionId: "refined-session",
            prompt: [{ type: "text", text: "work" }],
          });
          return received;
        },
      );
    const forCall = (updates: acp.SessionNotification[], id = "bg") =>
      updates
        .map((note) => note.update)
        .filter((update) => "toolCallId" in update && update.toolCallId === id) as Array<
        Record<string, unknown>
      >;

    it.each([
      ["success", ""],
      ["error", " (error)"],
      ["aborted", " (aborted)"],
    ])("replaces its content and _meta for a %s report and keeps failed", async (status, word) => {
      const updates = await replay([
        call(),
        result({ command_outcome: handoff }),
        refinement(reported(status)),
      ]);
      const [opened, closed, refined, ...rest] = forCall(updates);
      expect(rest).toEqual([]);
      expect(opened).toMatchObject({ sessionUpdate: "tool_call", status: "in_progress" });
      expect(closed).toMatchObject({ sessionUpdate: "tool_call_update", status: "failed" });
      expect(JSON.stringify(closed?.["content"])).toContain(
        "Handed off to background; completion not observed · shell 3",
      );
      expect(refined).toEqual({
        sessionUpdate: "tool_call_update",
        toolCallId: "bg",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: `Completion reported${word}; exit code unknown · handed off to background · shell 3`,
            },
          },
        ],
        _meta: { claudexor: { commandOutcome: reported(status) } },
      });
      expect(refined).not.toHaveProperty("status");
      // What a client that applies partial updates ends up holding.
      const held = Object.assign({}, closed, refined);
      expect(held["status"]).toBe("failed");
      expect(JSON.stringify(held["content"])).not.toContain("completion not observed");
      const client = new AcpEvents("client-session");
      const events = forCall(updates).flatMap((update) => client.update(update));
      expect(events.map((event) => event.type)).toEqual(["tool_call", "tool_result"]);
      expect(events[1]?.tool?.status).toBe("error");
    });

    it("sends nothing for a report that names no handoff of this session", async () => {
      const updates = await replay([
        call("open"),
        refinement(reported("success"), "open"),
        call("exit"),
        result({ exit_code: 0, command_outcome: { state: "exited" } }, "exit"),
        refinement(reported("success"), "exit"),
        call("slow"),
        result({ command_outcome: { state: "timed_out", timeout_ms: 30000 } }, "slow"),
        refinement(reported("success"), "slow"),
        refinement(reported("success"), "never-announced"),
      ]);
      expect(forCall(updates, "open").map((u) => u["sessionUpdate"])).toEqual(["tool_call"]);
      expect(forCall(updates, "exit")).toHaveLength(2);
      expect(forCall(updates, "exit")[1]?.["status"]).toBe("completed");
      expect(forCall(updates, "slow")).toHaveLength(2);
      expect(forCall(updates, "never-announced")).toEqual([]);
    });

    it("sends one update for a duplicate and none for an exit claim or an unknown status", async () => {
      const once = await replay([
        call(),
        result({ command_outcome: handoff }),
        refinement(reported("success")),
        refinement(reported("error")),
      ]);
      expect(forCall(once)).toHaveLength(3);
      expect(JSON.stringify(forCall(once)[2]?.["_meta"])).toContain(
        '"completion_status":"success"',
      );

      const refused = await replay([
        call(),
        result({ command_outcome: handoff }),
        refinement({ state: "exited" }),
        refinement(reported("paused")),
        refinement(reported("success"), "bg", "live_input_delivered"),
      ]);
      expect(forCall(refused)).toHaveLength(2);
      expect(JSON.stringify(refused)).toContain("completion not observed");
      expect(JSON.stringify(refused)).not.toContain("Completion reported");
    });

    it.each([false, true])("keeps each ACP session's calls apart (overlap %s)", async (overlap) => {
      let opened!: () => void;
      let finish!: () => void;
      const ready = new Promise<void>((resolve) => {
        opened = resolve;
      });
      const release = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const updates = await withClient(
        async (params, hooks) => {
          if (params.sessionId === "one") {
            hooks?.onEvent?.(call());
            hooks?.onEvent?.(result({ command_outcome: handoff }));
            opened();
            if (overlap) {
              await release;
              hooks?.onEvent?.(refinement(reported("error")));
            }
          } else hooks?.onEvent?.(refinement(reported("success")));
          return { summary: "done", status: "succeeded" };
        },
        async (agent, received) => {
          const prompt = (sessionId: string) =>
            agent.request(acp.methods.agent.session.prompt, {
              sessionId,
              prompt: [{ type: "text", text: "work" }],
            });
          const one = prompt("one");
          try {
            if (overlap) await ready;
            else await one;
            await prompt("two");
          } finally {
            finish();
            await one;
          }
          return received;
        },
      );
      expect(forCall(updates.filter((note) => note.sessionId === "two"))).toEqual([]);
      const own = forCall(updates.filter((note) => note.sessionId === "one"));
      if (overlap) {
        expect(own).toHaveLength(3);
        expect(own[2]?._meta).toEqual({ claudexor: { commandOutcome: reported("error") } });
      } else {
        expect(own).toHaveLength(2);
        expect(JSON.stringify(updates)).not.toContain("Completion reported");
      }
    });

    // X2: a native id is unique only within the try that issued it, while ACP
    // needs a call id unique in its session. A stored run event names its run
    // and try, so its ACP call does too, from open through close to refinement.
    const tried = (
      attempt: string,
      session: string,
      event: { payload: Record<string, unknown> },
      run = "run-1",
    ) => ({
      ...event,
      run_id: run,
      payload: { ...event.payload, attempt_id: attempt, harness_id: "cursor", session_id: session },
    });
    const callIds = (updates: acp.SessionNotification[]) => [
      ...new Set(
        updates
          .map((note) => note.update)
          .flatMap((update) => ("toolCallId" in update ? [update.toolCallId] : [])),
      ),
    ];

    it("keeps two tries that reuse a native id apart, and a report reaches only its own try", async () => {
      const first = (event: { payload: Record<string, unknown> }) => tried("a01", "ses-1", event);
      const second = (event: { payload: Record<string, unknown> }) => tried("a02", "ses-2", event);
      const updates = await replay([
        first(call()),
        second(call()),
        first(result({ command_outcome: handoff })),
        second(result({ command_outcome: { ...handoff, shell_id: "4" } })),
        // A third try that handed nothing off: its report reaches no call.
        tried("a03", "ses-3", refinement(reported("error"))),
        second(refinement({ ...reported("aborted"), shell_id: "4" })),
        first(refinement(reported("success"))),
      ]);
      expect(callIds(updates)).toEqual(["run-1/a01/ses-1/bg", "run-1/a02/ses-2/bg"]);
      const steps = (id: string) => forCall(updates, id).map((update) => update["sessionUpdate"]);
      expect(steps("run-1/a01/ses-1/bg")).toEqual([
        "tool_call",
        "tool_call_update",
        "tool_call_update",
      ]);
      expect(steps("run-1/a02/ses-2/bg")).toEqual([
        "tool_call",
        "tool_call_update",
        "tool_call_update",
      ]);
      expect(JSON.stringify(forCall(updates, "run-1/a01/ses-1/bg")[2]?.["content"])).toContain(
        "Completion reported; exit code unknown · handed off to background · shell 3",
      );
      expect(JSON.stringify(forCall(updates, "run-1/a02/ses-2/bg")[2]?.["content"])).toContain(
        "Completion reported (aborted); exit code unknown · handed off to background · shell 4",
      );
      expect(JSON.stringify(updates)).not.toContain("(error)");
    });

    it("gives each turn its own call ids and forgets a turn's handoffs when it ends", async () => {
      const turns = [
        [
          tried("a01", "ses-1", call(), "run-1"),
          tried("a01", "ses-1", result({ command_outcome: handoff }), "run-1"),
        ],
        [
          // The first turn's report, arriving after that turn ended: no call.
          tried("a01", "ses-1", refinement(reported("success")), "run-1"),
          tried("a01", "ses-2", call(), "run-2"),
          tried("a01", "ses-2", result({ command_outcome: handoff }), "run-2"),
          tried("a01", "ses-2", refinement(reported("success")), "run-2"),
        ],
      ];
      let turn = 0;
      const updates = await withClient(
        async (_params, hooks) => {
          for (const event of turns[turn++] ?? []) hooks?.onEvent?.(event);
          return { summary: "done", status: "succeeded" };
        },
        async (agent, received) => {
          for (const _turn of turns)
            await agent.request(acp.methods.agent.session.prompt, {
              sessionId: "two-turns",
              prompt: [{ type: "text", text: "work" }],
            });
          return received;
        },
      );
      expect(callIds(updates)).toEqual(["run-1/a01/ses-1/bg", "run-2/a01/ses-2/bg"]);
      const steps = (id: string) => forCall(updates, id).map((update) => update["sessionUpdate"]);
      expect(steps("run-1/a01/ses-1/bg")).toEqual(["tool_call", "tool_call_update"]);
      expect(steps("run-2/a01/ses-2/bg")).toEqual([
        "tool_call",
        "tool_call_update",
        "tool_call_update",
      ]);
    });
  });
});
