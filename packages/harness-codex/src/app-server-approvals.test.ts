import {
  InteractionChannelError,
  observeCredentialExecution,
  type CredentialExecutionObserverFactory,
  type InteractionChannel,
  type spawnProcess,
} from "@claudexor/core";
import type { HarnessEvent, InteractionAnswerSet, InteractionRequest } from "@claudexor/schema";
import { HarnessRunSpec } from "@claudexor/schema";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCodexAppServer } from "./app-server-run.js";

type Frame = Record<string, unknown>;
type RetryWire = {
  duringAuthorization?: Frame[];
  beforeReply?: Frame[];
  afterReply?: Frame[];
  onFirstRetryRead?: Frame[];
  closing?: Frame[];
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("app-server test peer timed out")), 1_000);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function approvalPeer(
  method: string,
  approvalId: number | string,
  itemDetails: Frame,
  requestDetails: Frame = {},
  peerOptions: {
    grant?: { root: string; sandbox: Frame };
    order?: "before-dispatch" | "reply-after-approval";
    beforeThreadReply?: Frame;
    handback?: RetryWire;
  } = {},
) {
  const writes: Frame[] = [];
  const frames: string[] = [];
  const wroteApproval = deferred<Frame>();
  let wake: (() => void) | undefined;
  let stopped = false;
  let turnCount = 0;
  let retryRead = false;
  let close!: () => void;
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  const push = (frame: Frame) => {
    frames.push(JSON.stringify(frame));
    wake?.();
    wake = undefined;
  };
  let pendingTurnReply: Frame | undefined;
  const requestApproval = () => {
    push({
      method: "turn/started",
      params: { threadId: "thread-approval", turn: { id: "turn-approval" } },
    });
    push({
      method: "item/started",
      params: {
        threadId: "thread-approval",
        turnId: "turn-approval",
        item: {
          id: "item-approval",
          type: method === "item/fileChange/requestApproval" ? "fileChange" : "commandExecution",
          ...itemDetails,
        },
      },
    });
    // A numeric server id may collide with an outstanding client RPC id.
    push({
      id: approvalId,
      method,
      params: {
        threadId: "thread-approval",
        turnId: "turn-approval",
        itemId: "item-approval",
        ...requestDetails,
      },
    });
  };
  const spawn: typeof spawnProcess = async function* (_bin, _args, options = {}) {
    const safety = setTimeout(() => {
      stopped = true;
      close();
      wake?.();
    }, 1_500);
    options.onSpawn?.({
      write(line) {
        const frame = JSON.parse(line) as Frame;
        writes.push(frame);
        if (frame["method"] === "initialize") push({ id: frame["id"], result: {} });
        if (frame["method"] === "model/list")
          push({
            id: frame["id"],
            result: {
              data: [
                {
                  id: "model-a",
                  model: "model-a",
                  supportedReasoningEfforts: [{ reasoningEffort: "persistent" }],
                },
              ],
              nextCursor: null,
            },
          });
        if (frame["method"] === "thread/start" || frame["method"] === "thread/resume") {
          if (peerOptions.order === "before-dispatch") requestApproval();
          else {
            if (peerOptions.beforeThreadReply) push(peerOptions.beforeThreadReply);
            push({
              id: frame["id"],
              result: {
                thread: { id: "thread-approval" },
                sandbox: peerOptions.grant?.sandbox,
                model: "model-a",
                reasoningEffort: "persistent",
              },
            });
          }
        }
        if (frame["method"] === "turn/start") {
          turnCount += 1;
          if (method === "item/autoApprovalReview/completed") {
            const turnId = `turn-approval-${turnCount}`;
            if (turnCount === 2 && peerOptions.handback) {
              for (const next of peerOptions.handback.beforeReply ?? []) push(next);
              push({ id: frame["id"], result: { turn: { id: turnId } } });
              for (const next of peerOptions.handback.afterReply ?? []) push(next);
              return;
            }
            push({
              method: "turn/started",
              params: { threadId: "thread-approval", turn: { id: turnId } },
            });
            push({ id: frame["id"], result: { turn: { id: turnId } } });
            if (turnCount === 1 && itemDetails["type"] === "mcpToolCall")
              push({
                method: "item/started",
                params: {
                  threadId: "thread-approval",
                  turnId,
                  item: { id: "item-approval", ...itemDetails },
                },
              });
            if (turnCount === 1)
              push({
                method,
                params: {
                  threadId: "thread-approval",
                  turnId,
                  reviewId: "review-1",
                  targetItemId: "item-approval",
                  action: {
                    type: "command",
                    source: "shell",
                    command: "node --test",
                    cwd: process.cwd(),
                  },
                  review: { status: "denied", rationale: "Needs permission" },
                  startedAtMs: 100,
                  completedAtMs: 200,
                  decisionSource: "agent",
                  ...requestDetails,
                },
              });
            push({
              method: "item/completed",
              params: {
                threadId: "thread-approval",
                turnId,
                item: {
                  id: "msg-final",
                  type: "agentMessage",
                  text: turnCount === 1 ? "Blocked by policy" : "Verified after retry",
                },
              },
            });
            push({
              method: "turn/completed",
              params: {
                threadId: "thread-approval",
                turn: { id: turnId, status: "completed", items: [] },
              },
            });
            return;
          }
          requestApproval();
          const started = { id: frame["id"], result: { turn: { id: "turn-approval" } } };
          if (peerOptions.order === "reply-after-approval") pendingTurnReply = started;
          else push(started);
        }
        if (frame["method"] === "thread/approveGuardianDeniedAction") {
          wroteApproval.resolve(frame);
          for (const next of peerOptions.handback?.duringAuthorization ?? []) push(next);
          push({ id: frame["id"], result: {} });
        }
        if (frame["id"] === approvalId && frame["method"] === undefined) {
          wroteApproval.resolve(frame);
          if (pendingTurnReply) {
            push(pendingTurnReply);
            pendingTurnReply = undefined;
          }
          push({
            method: "item/completed",
            params: {
              threadId: "thread-approval",
              turnId: "turn-approval",
              item: { id: "msg-final", type: "agentMessage", text: "Done" },
            },
          });
          push({
            method: "turn/completed",
            params: {
              threadId: "thread-approval",
              turn: { id: "turn-approval", status: "completed", items: [] },
            },
          });
        }
        if (frame["method"] === "thread/read") {
          const firstRetryRead =
            turnCount === 2 && !retryRead && peerOptions.handback?.onFirstRetryRead;
          if (firstRetryRead) {
            retryRead = true;
            for (const next of firstRetryRead) push(next);
          }
          const type = firstRetryRead ? "active" : "idle";
          push({ id: frame["id"], result: { thread: { status: { type } } } });
        }
        if (frame["method"] === "thread/goal/get")
          push({ id: frame["id"], result: { goal: { status: "complete" } } });
        if (frame["method"] === "thread/backgroundTerminals/list")
          push({ id: frame["id"], result: { data: [] } });
        if (frame["method"] === "turn/interrupt") push({ id: frame["id"], result: {} });
      },
      end() {
        if (!stopped) for (const next of peerOptions.handback?.closing ?? []) push(next);
        stopped = true;
        close();
        wake?.();
      },
      closed,
    });
    try {
      while (!stopped || frames.length) {
        if (frames.length) yield { type: "stdout", line: frames.shift()! };
        else await new Promise<void>((resolve) => (wake = resolve));
      }
      yield { type: "exit", code: 0, signal: null, durationMs: 0 };
    } finally {
      clearTimeout(safety);
    }
  };
  const disconnect = () => {
    stopped = true;
    close();
    wake?.();
  };
  return {
    spawn,
    writes,
    wroteApproval: wroteApproval.promise,
    push,
    disconnect,
    root: peerOptions.grant?.root,
  };
}

function startApprovalRun(
  peer: ReturnType<typeof approvalPeer>,
  signal?: AbortSignal,
  access: "readonly" | "workspace_write" | "full" = "full",
  channelFailure?: unknown,
  {
    exact,
    admission,
  }: {
    exact?: "fresh" | "resume";
    admission?: { extra: Record<string, unknown>; observer: CredentialExecutionObserverFactory };
  } = {},
) {
  const asked = deferred<InteractionRequest>();
  const requests: InteractionRequest[] = [];
  const reply = deferred<InteractionAnswerSet | null>();
  const channel: InteractionChannel = {
    request(request) {
      requests.push(request);
      asked.resolve(request);
      return channelFailure === undefined ? reply.promise : Promise.reject(channelFailure);
    },
  };
  const events: HarnessEvent[] = [];
  const spec = HarnessRunSpec.parse({
    session_id: "session-approval",
    intent: "implement",
    prompt: "Make a safe change",
    cwd: process.cwd(),
    access,
    auxiliary_writable_roots: peer.root ? [peer.root] : [],
    ...(exact ? { model_hint: "model-a", reasoning_mode: "persistent" } : {}),
    ...(exact === "resume" ? { resume_session_id: "thread-approval" } : {}),
  });
  spec.extra["interactionChannel"] = channel;
  if (admission) Object.assign(spec.extra, admission.extra);
  if (signal) spec.extra["abortSignal"] = signal;
  const done = (async () => {
    const source = runCodexAppServer({
      bin: "codex",
      args: [],
      spec,
      managedSubscription: exact !== undefined || admission !== undefined,
      env: {},
      spawn: peer.spawn,
      ...(exact ? { effort: "persistent" } : {}),
    });
    for await (const event of admission
      ? observeCredentialExecution("codex", spec, source, admission.observer)
      : source)
      events.push(event);
    return events;
  })();
  return { asked: asked.promise, reply: reply.resolve, done, events, requests };
}

function retryActions(writes: Frame[], policy?: Frame) {
  const approve = "thread/approveGuardianDeniedAction";
  const sequence = writes.filter(
    (frame) => frame.method === "turn/start" || frame.method === approve,
  );
  expect(sequence.map((frame) => frame.method)).toEqual(["turn/start", approve, "turn/start"]);
  for (const frame of [sequence[0]!, sequence[2]!]) {
    expect(frame.params).toMatchObject({
      threadId: "thread-approval",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });
    expect((frame.params as Frame).sandboxPolicy).toEqual(policy);
  }
  const { input } = sequence[2]!.params as { input: Array<{ text: string }> };
  return JSON.parse(input[0]!.text.split("\n").at(-1)!);
}

function reviewDetails(request: InteractionRequest) {
  return JSON.parse(request.questions[0]!.question.split("\n\n").at(-1)!);
}

async function observedRequest(run: ReturnType<typeof startApprovalRun>) {
  const request = await bounded(Promise.race([run.asked, run.done.then(() => null)]));
  expect(request).not.toBeNull();
  return request!;
}

function answer(
  request: InteractionRequest,
  selectedLabels: string[],
  freeText: string | null = null,
) {
  return {
    interaction_id: request.interaction_id,
    answers: [
      {
        question_id: request.questions[0]!.id,
        selected_labels: selectedLabels,
        free_text: freeText,
      },
    ],
  };
}

describe("Codex app-server approval relay", () => {
  it("fails closed on an elicitation that reuses a pending command RPC id", async () => {
    const peer = approvalPeer("item/commandExecution/requestApproval", 7, {
      command: "pwd",
      cwd: process.cwd(),
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    peer.push({
      id: 7,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-approval",
        turnId: "turn-approval",
        serverName: "wiki",
        mode: "form",
        message: "Allow?",
        requestedSchema: { type: "object", properties: {} },
      },
    });
    const events = await bounded(run.done);
    run.reply(answer(request, ["Approve once"]));
    expect(
      peer.writes.filter((frame) => frame["id"] === 7 && frame["method"] === undefined),
    ).toEqual([]);
    expect(events.some((event) => event.type === "error")).toBe(true);
  });
  it.each([
    ["Accept request", "accept"],
    ["Decline", "decline"],
  ])("answers a simple untrusted MCP server request with %s", async (choice, action) => {
    const peer = approvalPeer(
      "mcpServer/elicitation/request",
      "mcp-request",
      {},
      {
        serverName: "wiki",
        mode: "form",
        message: "Allow lookup?",
        requestedSchema: { type: "object", properties: {} },
        _meta: { tool_params: { slug: "support" } },
      },
    );
    const run = startApprovalRun(peer, undefined, "workspace_write");
    const request = await observedRequest(run);
    expect(request.source_tool).toBe("mcpServer/elicitation/request");
    expect(request).not.toHaveProperty("clarification");
    expect(request.questions[0]!.question).toContain('"slug": "support"');
    expect(request.questions[0]!.question).toContain("not verified as a native tool-call approval");
    run.reply(answer(request, [choice]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "mcp-request",
      result: { action, content: action === "accept" ? {} : null, _meta: null },
    });
    await bounded(run.done);
  });

  it.each(["readonly", "full"] as const)(
    "declines an MCP server request under %s without asking",
    async (access) => {
      const peer = approvalPeer(
        "mcpServer/elicitation/request",
        "mcp-request",
        {},
        {
          serverName: "wiki",
          mode: "form",
          message: "Allow?",
          requestedSchema: { type: "object", properties: {} },
        },
      );
      const run = startApprovalRun(peer, undefined, access);
      run.reply(null);
      expect(await bounded(peer.wroteApproval)).toEqual({
        id: "mcp-request",
        result: { action: "decline", content: null, _meta: null },
      });
      await bounded(run.done);
      expect(run.requests).toEqual([]);
      expect(run.events.some((event) => event.type === "interaction_requested")).toBe(false);
    },
  );

  it.each([
    ["foreign thread", { threadId: "foreign" }],
    ["missing turn", { turnId: null }],
    ["missing server", { serverName: "" }],
    ["URL", { mode: "url", url: "https://example.test/verify" }],
    ["oversize message", { message: "x".repeat(33_000) }],
    [
      "nonempty form",
      {
        message: "Type a value",
        requestedSchema: { type: "object", properties: { value: { type: "string" } } },
      },
    ],
  ] as const)(
    "declines unsupported or uncorrelated MCP requests (%s)",
    async (_case, overrides) => {
      const peer = approvalPeer(
        "mcpServer/elicitation/request",
        "mcp-request",
        {},
        {
          serverName: "wiki",
          mode: "form",
          message: "Allow?",
          requestedSchema: { type: "object", properties: {} },
          ...overrides,
        },
      );
      const run = startApprovalRun(peer, undefined, "workspace_write");
      run.reply(null);
      expect(await bounded(peer.wroteApproval)).toEqual({
        id: "mcp-request",
        result: { action: "decline", content: null, _meta: null },
      });
      const events = await bounded(run.done);
      expect(run.requests).toEqual([]);
      expect(
        events.some(
          (event) =>
            event.type === "status" &&
            event.payload?.["code"] === "codex_mcp_elicitation_not_offered",
        ),
      ).toBe(true);
    },
  );
  it.each([false, true])(
    "retries a denied MCP call with its original arguments (auxiliary root %s)",
    async (granted) => {
      const sandbox = { type: "workspaceWrite", writableRoots: [], networkAccess: false };
      const peer = approvalPeer(
        "item/autoApprovalReview/completed",
        "unused",
        { type: "mcpToolCall", server: "wiki", tool: "read", arguments: { slug: "support" } },
        {
          action: {
            type: "mcpToolCall",
            server: "wiki",
            toolName: "read",
            connectorId: null,
            connectorName: null,
            toolTitle: null,
          },
        },
        granted ? { grant: { root: "/workspace/allowed", sandbox } } : undefined,
      );
      const run = startApprovalRun(peer, undefined, "workspace_write");
      const request = await observedRequest(run);
      expect(request.questions[0]!.question).toContain('"slug": "support"');
      expect(request.questions[0]!.question).toMatch(/not bound to these arguments/);
      run.reply(answer(request, ["Authorize one retry"]));
      const events = await bounded(run.done);
      const authorization = peer.writes.find(
        (frame) => frame["method"] === "thread/approveGuardianDeniedAction",
      );
      expect(authorization?.["params"]).toMatchObject({
        event: { action: { type: "mcp_tool_call", server: "wiki", tool_name: "read" } },
      });
      const actions = retryActions(
        peer.writes,
        granted ? { ...sandbox, writableRoots: ["/workspace/allowed"] } : undefined,
      );
      expect(actions).toMatchObject([
        {
          action: { type: "mcp_tool_call", server: "wiki", tool_name: "read" },
          original_call: { server: "wiki", tool: "read" },
        },
      ]);
      expect(actions[0].original_call.arguments).toEqual({ slug: "support" });
      expect(events.at(-1)).toMatchObject({
        type: "completed",
        payload: { native_turn_id: "turn-approval-2" },
      });
    },
  );
  it.each([false, true])(
    "re-reviews one explicitly authorized command retry (auxiliary root %s)",
    async (granted) => {
      const root = join(process.env.CLAUDEXOR_CONFIG_DIR!, "approval-cache");
      const sandbox = {
        type: "workspaceWrite",
        writableRoots: ["/native/default"],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: false,
      };
      const command = granted ? "uv sync" : "node --test";
      const cwd = granted ? root : process.cwd();
      const peer = approvalPeer(
        "item/autoApprovalReview/completed",
        "unused",
        {},
        { action: { type: "command", source: "shell", command, cwd } },
        granted ? { grant: { root, sandbox } } : undefined,
      );
      const run = startApprovalRun(peer, undefined, "workspace_write");
      const request = await observedRequest(run);
      expect(request.questions[0]!.question).toContain("Blocked by policy");
      expect(peer.writes.filter((frame) => frame["method"] === "turn/start")).toHaveLength(1);
      expect(
        peer.writes.some((frame) => frame["method"] === "thread/approveGuardianDeniedAction"),
      ).toBe(false);
      run.reply(answer(request, ["Authorize one retry"]));
      const events = await bounded(run.done);
      const actions = retryActions(
        peer.writes,
        granted ? { ...sandbox, writableRoots: ["/native/default", root] } : undefined,
      );
      expect(actions).toMatchObject([{ type: "command", command, cwd }]);
      const native = peer.writes.find(
        (frame) => frame["method"] === "thread/approveGuardianDeniedAction",
      );
      expect(native?.["params"]).toMatchObject({
        threadId: "thread-approval",
        event: {
          id: "review-1",
          turn_id: "turn-approval-1",
          status: "denied",
          action: { command, cwd },
        },
      });
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.at(-1)).toMatchObject({
        type: "completed",
        payload: { native_turn_id: "turn-approval-2" },
      });
      expect(events.at(-1)?.payload?.["harness_reported_error"]).not.toBe(true);
      expect(events.filter((event) => event.final).at(-1)?.text).toBe("Verified after retry");
    },
  );

  const prior = "turn-approval-1";
  const retry = "turn-approval-2";
  const failedQuotaTurn = (turnId: string): Frame => ({
    method: "turn/completed",
    params: {
      threadId: "thread-approval",
      turn: {
        id: turnId,
        status: "failed",
        error: { message: "fixture rejected the turn", codexErrorInfo: "usageLimitExceeded" },
        items: [],
      },
    },
  });
  const statusError: Frame = {
    method: "thread/status/changed",
    params: { threadId: "thread-approval", status: { type: "systemError" } },
  };
  const answerItem = (turnId: string, text: string): Frame => ({
    method: "item/completed",
    params: {
      threadId: "thread-approval",
      turnId,
      item: { id: "handoff-answer", type: "agentMessage", text },
    },
  });
  const completedRetry: Frame = {
    method: "turn/completed",
    params: { threadId: "thread-approval", turn: { id: retry, status: "completed", items: [] } },
  };
  const authorizedHandback = async (handback: RetryWire, exact?: "fresh") => {
    const peer = approvalPeer("item/autoApprovalReview/completed", "unused", {}, {}, { handback });
    const run = startApprovalRun(
      peer,
      undefined,
      "workspace_write",
      undefined,
      exact ? { exact } : {},
    );
    run.reply(answer(await observedRequest(run), ["Authorize one retry"]));
    const events = await bounded(run.done);
    expect(peer.writes.filter((frame) => frame["method"] === "turn/start").length).toBe(2);
    return events;
  };

  it("D1b wire: retires a prior refusal as soon as the authorized retry is sent", async () => {
    const events = await authorizedHandback({ beforeReply: [failedQuotaTurn(prior)] });
    expect(events.filter((event) => event.rate_limit).length).toBe(0);
    expect(events.at(-1)?.payload?.["native_turn_id"]).toBeNull();
    expect(events.at(-1)?.payload?.["vendor_failure"]).toBeUndefined();
    expect(events.filter((event) => event.final).length).toBe(1);
    expect(events.find((event) => event.type === "error")?.error).toBe(
      "Codex app-server settled without an attributable retry completion",
    );
  });

  it("D1b wire: retires failure frames queued before the authorized retry write", async () => {
    const events = await authorizedHandback({ duringAuthorization: [failedQuotaTurn(prior)] });
    expect(events.find((event) => event.type === "error")?.error).toBe(
      "Codex app-server settled without an attributable retry completion",
    );
    expect(events.filter((event) => event.rate_limit).length).toBe(0);
    expect(events.at(-1)?.payload?.["vendor_failure"]).toBeUndefined();
  });

  it("D1b wire: an unconfirmed retry start cannot offer an MCP approval", async () => {
    const unbound = "uncorrelated-turn";
    const peer = approvalPeer(
      "item/autoApprovalReview/completed",
      "unused",
      {},
      {},
      {
        handback: {
          beforeReply: [
            {
              method: "turn/started",
              params: { threadId: "thread-approval", turn: { id: unbound } },
            },
            {
              id: "unbound-approval",
              method: "mcpServer/elicitation/request",
              params: {
                threadId: "thread-approval",
                turnId: unbound,
                serverName: "fixture",
                mode: "form",
                message: "Confirm fixture",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          ],
          afterReply: [answerItem(retry, "new answer"), completedRetry],
        },
      },
    );
    const run = startApprovalRun(peer, undefined, "workspace_write");
    run.reply(answer(await observedRequest(run), ["Authorize one retry"]));
    const events = await bounded(run.done);
    const response = peer.writes.find((frame) => frame["id"] === "unbound-approval");
    expect((response?.["result"] as Frame | undefined)?.["action"]).toBe("decline");
    expect(events.filter((event) => event.type === "interaction_requested").length).toBe(1);
    expect(events.filter((event) => event.final).at(-1)?.text).toBe("new answer");
  });

  it("D1b wire: keeps a confirmed retry refusal before its start notification", async () => {
    const events = await authorizedHandback({
      beforeReply: [failedQuotaTurn(prior), statusError, failedQuotaTurn(retry)],
    });
    expect(events.at(-1)?.payload?.["native_turn_id"]).toBe(retry);
    const limits = events.filter((event) => event.rate_limit);
    expect(limits.length).toBe(1);
    expect(limits[0]?.rate_limit?.reopening).toBe("unknown");
  });

  it("D1b wire: keeps a confirmed retry refusal written during teardown", async () => {
    const events = await authorizedHandback({
      afterReply: [failedQuotaTurn(prior)],
      closing: [failedQuotaTurn(retry)],
    });
    expect(events.at(-1)?.payload?.["native_turn_id"]).toBe(retry);
    const limits = events.filter((event) => event.rate_limit);
    expect(limits.length).toBe(1);
    expect(limits[0]?.rate_limit?.reopening).toBe("unknown");
  });

  it("S3 wire: keeps early file details for a request after the retry reply", async () => {
    const item = {
      type: "fileChange",
      id: "retry-file",
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    };
    const root = { threadId: "thread-approval", turnId: retry };
    const events = await authorizedHandback({
      beforeReply: [{ method: "item/started", params: { ...root, item } }],
      afterReply: [
        {
          id: "file-after-reply",
          method: "item/fileChange/requestApproval",
          params: { ...root, itemId: item.id },
        },
        answerItem(retry, "done"),
        completedRetry,
      ],
    });
    const requests = events.filter((e) => e.type === "interaction_requested");
    expect(requests.length).toBe(2);
    expect(requests[1]?.interaction?.questions[0]?.question).toContain("smoke.txt");
  });

  const standaloneRefusal = (turnId: string): Frame => ({
    method: "error",
    params: {
      threadId: "thread-approval",
      turnId,
      willRetry: false,
      error: { message: "fixture rejected the turn", codexErrorInfo: "usageLimitExceeded" },
    },
  });

  it.each([
    {
      name: "before reply",
      wire: { beforeReply: [failedQuotaTurn(prior), statusError, standaloneRefusal(retry)] },
    },
    {
      name: "after reply",
      wire: { afterReply: [failedQuotaTurn(prior), standaloneRefusal(retry), statusError] },
    },
    {
      name: "during shutdown",
      wire: {
        afterReply: [failedQuotaTurn(prior)],
        closing: [standaloneRefusal(retry), statusError],
      },
    },
    {
      name: "after successful completion",
      wire: {
        afterReply: [answerItem(retry, "voided answer"), completedRetry],
        closing: [statusError, standaloneRefusal(retry)],
      },
    },
  ])(
    "S3 wire: a confirmed retry's standalone refusal $name does not need a failed turn completion",
    async ({ wire }) => {
      for (const exact of [undefined, "fresh"] as const) {
        const events = await authorizedHandback(wire, exact);
        expect(events.find((event) => event.type === "error")?.error).toBe(
          "Codex app-server thread settled in systemError",
        );
        const limits = events.filter((event) => event.rate_limit);
        expect(limits.length).toBe(1);
        expect(limits[0]?.rate_limit?.reopening).toBe("unknown");
        const payload = events.at(-1)?.payload;
        expect(payload?.["native_turn_id"]).toBe(retry);
        expect((payload?.["vendor_failure"] as Frame | undefined)?.["code"]).toBe(
          "usageLimitExceeded",
        );
      }
    },
  );

  it.each([
    {
      name: "prior turn's typed error",
      wire: { afterReply: [failedQuotaTurn(prior), standaloneRefusal(prior), statusError] },
    },
    {
      name: "unrelated error before retry identity",
      wire: {
        beforeReply: [failedQuotaTurn(prior), statusError, standaloneRefusal("not-the-retry")],
      },
    },
  ])("S3 wire: $name cannot authorize acting on a retry refusal", async ({ wire }) => {
    const events = await authorizedHandback(wire);
    expect(events.find((event) => event.type === "error")?.error).toBe(
      "Codex app-server thread settled in systemError",
    );
    expect(events.filter((event) => event.rate_limit).length).toBe(0);
    expect(events.at(-1)?.payload?.["vendor_failure"]).toBeUndefined();
  });

  it.each([undefined, "fresh"] as const)(
    "S3 wire: an idle notification after stale completion settles the confirmed retry (exact: %s)",
    async (exact) => {
      const events = await authorizedHandback(
        {
          afterReply: [failedQuotaTurn(prior)],
          onFirstRetryRead: [
            {
              method: "thread/status/changed",
              params: { threadId: "thread-approval", status: { type: "idle" } },
            },
          ],
        },
        exact,
      );
      expect(events.find((event) => event.type === "error")?.error).toBe(
        "Codex app-server settled without an attributable retry completion",
      );
      expect(events.filter((event) => event.rate_limit).length).toBe(0);
      expect(events.at(-1)?.payload?.["native_turn_id"]).toBeNull();
    },
  );

  it.each([undefined, "fresh"] as const)(
    "C4 wire: an unrelated warning cannot stall idle retry settlement (exact: %s)",
    async (exact) => {
      const message = "fixture nonterminal warning";
      const events = await authorizedHandback(
        {
          afterReply: [failedQuotaTurn(prior)],
          onFirstRetryRead: [
            {
              method: "thread/status/changed",
              params: { threadId: "thread-approval", status: { type: "idle" } },
            },
            { method: "warning", params: { threadId: "thread-approval", message } },
          ],
        },
        exact,
      );
      expect(events.filter((event) => event.text === message)).toHaveLength(1);
      expect(events.find((event) => event.type === "error")?.error).toBe(
        "Codex app-server settled without an attributable retry completion",
      );
      expect(events.filter((event) => event.rate_limit)).toHaveLength(0);
      expect(events.at(-1)?.payload?.["native_turn_id"]).toBeNull();
    },
  );

  it.each([undefined, "fresh"] as const)(
    "C5 wire: a stale completion wakes settlement despite an already queued warning (exact: %s)",
    async (exact) => {
      const message = "fixture warning before the retry reply";
      const events = await authorizedHandback(
        {
          beforeReply: [
            failedQuotaTurn(prior),
            { method: "warning", params: { threadId: "thread-approval", message } },
          ],
        },
        exact,
      );
      expect(events.filter((event) => event.text === message)).toHaveLength(1);
      expect(events.filter((event) => event.final).map((event) => event.text)).toEqual([
        "Blocked by policy",
      ]);
      expect(events.find((event) => event.type === "error")?.error).toBe(
        "Codex app-server settled without an attributable retry completion",
      );
      expect(events.filter((event) => event.rate_limit)).toHaveLength(0);
      expect(events.at(-1)?.payload?.["native_turn_id"]).toBeNull();
      expect(events.at(-1)?.payload?.["vendor_failure"]).toBeUndefined();
    },
  );

  const delayedRetry = async (order: "beforeReply" | "afterReply", exact?: "fresh") => {
    const successor = "turn-approval-3";
    const start = (id: string): Frame => ({
      method: "turn/started",
      params: { threadId: "thread-approval", turn: { id } },
    });
    const events = await authorizedHandback(
      {
        [order]: [
          answerItem(retry, "retry answer"),
          completedRetry,
          start(successor),
          start(retry),
          answerItem(successor, "successor answer"),
          {
            method: "turn/completed",
            params: {
              threadId: "thread-approval",
              turn: { id: successor, status: "completed", items: [] },
            },
          },
        ],
      },
      exact,
    );
    expect(events.filter((event) => event.final).at(-1)?.text).toBe("successor answer");
    expect(events.at(-1)?.payload?.["native_turn_id"]).toBe(successor);
    expect(events.filter((event) => event.type === "error" || event.rate_limit).length).toBe(0);
  };
  it.each([undefined, "fresh"] as const)(
    "S3 wire: a delayed start of the reply-proven retry cannot reclaim its successor (exact: %s)",
    (exact) => delayedRetry("afterReply", exact),
  );
  it.each([undefined, "fresh"] as const)(
    "C4 wire: a buffered retry start cannot reclaim its successor (exact: %s)",
    (exact) => delayedRetry("beforeReply", exact),
  );

  it("D1b wire: keeps the retry answer without reviving old narration or a delayed start", async () => {
    const events = await authorizedHandback({
      beforeReply: [answerItem(prior, "stale answer"), answerItem(retry, "new answer")],
      afterReply: [
        { method: "turn/started", params: { threadId: "thread-approval", turn: { id: retry } } },
        completedRetry,
      ],
      closing: [failedQuotaTurn(prior)],
    });
    expect(events.filter((event) => event.final).at(-1)?.text).toBe("new answer");
    expect(events.some((event) => event.text === "stale answer")).toBe(false);
    expect(events.at(-1)?.payload?.["native_turn_id"]).toBe(retry);
    expect(events.filter((event) => event.type === "error" || event.rate_limit).length).toBe(0);
  });

  it.each([
    { name: "included window spent", used: 100 },
    { name: "credits depleted", balance: "0" },
    { name: "credits explicitly unavailable without an amount", balance: null },
    { name: "included headroom remains", used: 17, allowed: true },
  ])(
    "checks quota received during tool authorization before follow-up: $name",
    async ({ used, balance, allowed }) => {
      const peer = approvalPeer("item/autoApprovalReview/completed", "unused", {});
      const refusal = new Error("Fixture funding no longer admitted; follow-up not sent");
      const observed: HarnessEvent[] = [];
      const checked: boolean[] = [];
      const check = () => {
        const blocked = observed.some(
          (event) =>
            event.quota?.constraints.some((c) => c.used_ratio === 1) ||
            event.payload?.["codex_credits_depleted"] === true,
        );
        checked.push(blocked);
        if (blocked) throw refusal;
      };
      const run = startApprovalRun(peer, undefined, "workspace_write", undefined, {
        admission: {
          extra:
            used === undefined
              ? { beforeAccountCreditSend: check }
              : { assertNativeSendQuota: check },
          observer: () => ({
            observe: (event) => {
              if (event.quota || event.payload?.["codex_credits_depleted"] === true)
                observed.push(event);
            },
            finish() {},
          }),
        },
      });
      const request = await observedRequest(run);
      expect(checked).toEqual([false]);
      peer.push({
        method: "account/rateLimits/updated",
        params: {
          rateLimits: {
            limitId: "codex",
            ...(used === undefined
              ? { credits: { hasCredits: false, unlimited: false, balance } }
              : {
                  primary: {
                    usedPercent: used,
                    windowDurationMins: 300,
                    resetsAt: Math.floor(Date.now() / 1000) + 3_600,
                  },
                }),
          },
        },
      });
      // The retry's lifecycle replies are queued behind the vendor update, so
      // its write cannot race a frame still waiting to be read by the adapter.
      run.reply(answer(request, ["Authorize one retry"]));
      if (allowed) {
        const events = await bounded(run.done);
        expect(events.filter((event) => event.quota)).toHaveLength(1);
        expect(events.filter((event) => event.final).at(-1)?.text).toBe("Verified after retry");
      } else {
        await expect(bounded(run.done)).rejects.toBe(refusal);
        expect(run.events.filter((event) => event.final).at(-1)?.text).toBe("Blocked by policy");
      }
      expect(checked).toEqual([false, !allowed]);
      expect(observed).toHaveLength(1);
      expect(peer.writes.filter((frame) => frame["method"] === "turn/start")).toHaveLength(
        allowed ? 2 : 1,
      );
    },
  );

  it.each(["cancel", "disconnect"])(
    "revokes a native denial handback on %s before any authorization RPC",
    async (mode) => {
      const peer = approvalPeer("item/autoApprovalReview/completed", "unused", {});
      const abort = new AbortController();
      const run = startApprovalRun(peer, abort.signal, "workspace_write");
      const request = await observedRequest(run);
      if (mode === "cancel") abort.abort();
      else peer.disconnect();
      const events = await bounded(run.done);
      run.reply(answer(request, ["Authorize one retry"]));
      expect(
        peer.writes.some((frame) => frame["method"] === "thread/approveGuardianDeniedAction"),
      ).toBe(false);
      expect(peer.writes.filter((frame) => frame["method"] === "turn/start")).toHaveLength(1);
      if (mode === "cancel") expect(events.at(-1)?.aborted).toBe(true);
      else expect(events.some((event) => event.type === "error")).toBe(true);
    },
  );

  it.each([
    [
      0,
      "item/fileChange/requestApproval",
      { changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      {},
    ],
    [
      3,
      "item/commandExecution/requestApproval",
      { command: "pwd", cwd: process.cwd() },
      { command: "pwd", cwd: process.cwd() },
    ],
    [
      "approval-1",
      "item/fileChange/requestApproval",
      { changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      {},
    ],
  ] as const)(
    "waits for explicit approval before accepting native request %s",
    async (id, method, itemDetails, requestDetails) => {
      const peer = approvalPeer(method, id, itemDetails, requestDetails);
      const run = startApprovalRun(
        peer,
        undefined,
        method === "item/fileChange/requestApproval" ? "workspace_write" : "full",
      );
      const request = await observedRequest(run);
      expect(request.source_tool).toBe(method);
      expect(request).not.toHaveProperty("clarification");
      expect(request.questions).toHaveLength(1);
      expect(request.questions[0]!.options.map((option) => option.label)).toEqual([
        "Approve once",
        "Decline",
      ]);
      expect(
        peer.writes.filter((frame) => frame["id"] === id && frame["method"] === undefined),
      ).toEqual([]);
      run.reply(answer(request, ["Approve once"]));
      expect(await bounded(peer.wroteApproval)).toEqual({ id, result: { decision: "accept" } });
      expect(
        (await bounded(run.done)).some((event) => event.type === "interaction_requested"),
      ).toBe(true);
    },
  );

  const fixtureChange = {
    changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
  };
  it("keeps a funding refusal distinct after confirming exact Persistent mode", async () => {
    const peer = approvalPeer(
      "item/fileChange/requestApproval",
      4,
      fixtureChange,
      {},
      {
        order: "reply-after-approval",
        beforeThreadReply: {
          method: "account/rateLimits/updated",
          params: {
            rateLimits: {
              limitId: "codex",
              credits: { hasCredits: false, unlimited: false, balance: "0" },
            },
          },
        },
      },
    );
    const refusal = new Error("Fixture credit depleted before the first turn");
    let depleted = false;
    const checkedModels: (string | null)[] = [];
    const run = startApprovalRun(peer, undefined, "workspace_write", undefined, {
      exact: "fresh",
      admission: {
        extra: {
          beforeAccountCreditSend: (_fingerprint: string | null, model: string | null) => {
            checkedModels.push(model);
            if (depleted) throw refusal;
          },
        },
        observer: () => ({
          observe(event) {
            if (event.payload?.["codex_credits_depleted"] === true) depleted = true;
          },
          finish() {},
        }),
      },
    });
    await expect(bounded(run.done)).rejects.toBe(refusal);
    expect(checkedModels).toEqual(["model-a"]);
    const methods = peer.writes.map((frame) => frame["method"]);
    expect(methods).toContain("model/list");
    expect(methods).toContain("thread/start");
    expect(methods).not.toContain("turn/start");
    expect(run.events.some((event) => event.effort_resolution || event.interaction)).toBe(false);
  });

  it("relays the fresh exact turn's file request before the start RPC can answer", async () => {
    const peer = approvalPeer(
      "item/fileChange/requestApproval",
      4,
      fixtureChange,
      {},
      {
        order: "reply-after-approval",
      },
    );
    const run = startApprovalRun(peer, undefined, "workspace_write", undefined, { exact: "fresh" });
    const request = await observedRequest(run);
    expect(request.questions[0]?.question).toContain("smoke.txt");
    expect(run.events).toEqual([]); // No receipt before the scripted peer replies to turn/start.
    expect(peer.writes.some((frame) => frame["id"] === 4 && frame["method"] === undefined)).toBe(
      false,
    );
    run.reply(answer(request, ["Approve once"]));
    expect(await bounded(peer.wroteApproval)).toEqual({ id: 4, result: { decision: "accept" } });
    const events = await bounded(run.done);
    expect(events.filter((event) => event.effort_resolution)).toEqual([
      expect.objectContaining({
        type: "started",
        effort_resolution: expect.objectContaining({ resolution: "exact" }),
      }),
    ]);
    expect(events.some((event) => event.type === "interaction_requested")).toBe(true);
    expect(events.some((event) => event.final && event.text === "Done")).toBe(true);
  });

  it.each([
    ["fresh", "before-dispatch", {}],
    ["resume", "reply-after-approval", {}],
    ["fresh", "reply-after-approval", { threadId: "thread-child" }],
  ] as const)(
    "keeps an unowned file request declined (%s, %s, %j)",
    async (exact, order, details) => {
      const id = "early-approval";
      const peer = approvalPeer("item/fileChange/requestApproval", id, fixtureChange, details, {
        order,
      });
      const run = startApprovalRun(peer, undefined, "workspace_write", undefined, { exact });
      const first = await bounded(
        Promise.race([peer.wroteApproval.then(() => "native"), run.asked.then(() => "question")]),
      );
      if (first === "question") run.reply(null);
      expect(await bounded(peer.wroteApproval)).toEqual({ id, result: { decision: "decline" } });
      const events = await bounded(run.done);
      expect(first).toBe("native");
      expect(events.some((event) => event.type === "interaction_requested")).toBe(false);
      expect(peer.writes.some((frame) => frame["method"] === "turn/start")).toBe(
        order !== "before-dispatch",
      );
    },
  );

  it("declines a file-change approval on a readonly run without offering approval", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-readonly-file", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer, undefined, "readonly");
    const first = await bounded(
      Promise.race([
        peer.wroteApproval.then((frame) => ({ kind: "native" as const, frame })),
        run.asked.then((request) => ({ kind: "question" as const, request })),
      ]),
    );
    if (first.kind === "question") run.reply(null);
    const response = await bounded(peer.wroteApproval);
    await bounded(run.done);
    expect(first.kind).toBe("native");
    expect(response).toEqual({
      id: "approval-readonly-file",
      result: { decision: "decline" },
    });
    expect(run.events.some((event) => event.type === "interaction_requested")).toBe(false);
  });

  it.each([
    ["readonly", "pwd"],
    ["readonly", "printf probe > readonly-probe.txt"],
    ["workspace_write", "pwd"],
    ["workspace_write", "printf probe > ../outside-workspace-probe.txt"],
  ] as const)(
    "declines %s native command approval without offering an escape: %s",
    async (access, command) => {
      const peer = approvalPeer(
        "item/commandExecution/requestApproval",
        "approval-readonly-command",
        { command, cwd: process.cwd() },
        { command, cwd: process.cwd(), availableDecisions: ["accept", "decline"] },
      );
      const run = startApprovalRun(peer, undefined, access);
      const first = await bounded(
        Promise.race([peer.wroteApproval.then(() => "native"), run.asked.then(() => "question")]),
      );
      if (first === "question") run.reply(null);
      expect(await bounded(peer.wroteApproval)).toEqual({
        id: "approval-readonly-command",
        result: { decision: "decline" },
      });
      await bounded(run.done);
      expect(first).toBe("native");
      expect(run.events.some((event) => event.type === "interaction_requested")).toBe(false);
      expect(run.events.find((event) => event.type === "error")?.error).toContain(access);
    },
  );

  it("uses the cached command item when native request command and cwd are null", async () => {
    const cwd = join(process.cwd(), "packages");
    const peer = approvalPeer(
      "item/commandExecution/requestApproval",
      "approval-command-fallback",
      { command: "pwd", cwd },
      { command: null, cwd: null },
    );
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    expect(reviewDetails(request)).toMatchObject({ command: "pwd", cwd, workspace: process.cwd() });
    run.reply(answer(request, ["Approve once"]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-command-fallback",
      result: { decision: "accept" },
    });
    await bounded(run.done);
  });

  it("reviews a named execution environment but grants only the one native command", async () => {
    const peer = approvalPeer(
      "item/commandExecution/requestApproval",
      "approval-environment",
      { command: "cat smoke.txt", cwd: process.cwd() },
      {
        command: "cat smoke.txt",
        cwd: process.cwd(),
        kind: "command",
        environmentId: "environment-synthetic",
        availableDecisions: [
          "accept",
          { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["cat", "smoke.txt"] } },
          "cancel",
        ],
      },
    );
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    expect(request.questions[0]!.question).toContain("environment-synthetic");
    expect(request.questions[0]!.question).toContain("cat smoke.txt");
    run.reply(answer(request, ["Approve once"]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-environment",
      result: { decision: "accept" },
    });
    await bounded(run.done);
  });

  it("declines the native action and records why when the answer channel fails (#622 class)", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-unavailable", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const failure = new InteractionChannelError(new Error("interaction store unavailable"));
    const run = startApprovalRun(peer, undefined, "workspace_write", failure);
    const request = await observedRequest(run);
    // Fail closed: nobody approved, so the action is declined natively...
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-unavailable",
      result: { decision: "decline" },
    });
    const events = await bounded(run.done);
    // ...and the run says the channel failed, not that a person declined.
    expect(
      events.filter((event) => event.payload?.["code"] === "interaction_answer_unavailable"),
    ).toEqual([
      expect.objectContaining({
        type: "status",
        text: `item/fileChange/requestApproval ${request.interaction_id} could not be answered: the answer channel failed (interaction store unavailable)`,
        payload: {
          code: "interaction_answer_unavailable",
          reason: "answer_channel_failed",
          interaction_id: request.interaction_id,
          error: "interaction store unavailable",
        },
      }),
    ]);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.at(-1)?.payload?.["harness_reported_error"]).not.toBe(true);
  });

  it("keeps a native denial without a retry and records why when the answer channel fails", async () => {
    const peer = approvalPeer("item/autoApprovalReview/completed", "unused", {});
    const failure = new InteractionChannelError("bridge lost");
    const run = startApprovalRun(peer, undefined, "workspace_write", failure);
    const request = await observedRequest(run);
    const events = await bounded(run.done);
    expect(peer.writes.filter((frame) => frame["method"] === "turn/start")).toHaveLength(1);
    expect(
      peer.writes.some((frame) => frame["method"] === "thread/approveGuardianDeniedAction"),
    ).toBe(false);
    expect(
      events.filter((event) => event.payload?.["code"] === "interaction_answer_unavailable"),
    ).toEqual([
      expect.objectContaining({
        payload: {
          code: "interaction_answer_unavailable",
          reason: "answer_channel_failed",
          interaction_id: request.interaction_id,
          error: "bridge lost",
        },
      }),
    ]);
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.filter((event) => event.final).at(-1)?.text).toBe("Blocked by policy");
  });

  it.each([{ turnId: "earlier-turn" }, { threadId: "other-thread" }])(
    "does not offer an early guardian denial from an unowned root (%j)",
    async (foreign) => {
      const peer = approvalPeer("item/autoApprovalReview/completed", "unused", {}, foreign);
      const run = startApprovalRun(peer, undefined, "workspace_write", undefined, {
        exact: "fresh",
      });
      expect(await bounded(Promise.race([run.asked, run.done.then(() => null)]))).toBeNull();
      const events = await bounded(run.done);
      expect(events.filter((event) => event.final).at(-1)?.text).toBe("Blocked by policy");
      expect(peer.writes.filter((frame) => frame["method"] === "turn/start")).toHaveLength(1);
    },
  );

  it("maps Decline to native cancel when cancel is offered without decline", async () => {
    const peer = approvalPeer(
      "item/commandExecution/requestApproval",
      "approval-cancel-only",
      { command: "cat smoke.txt", cwd: process.cwd() },
      {
        command: "cat smoke.txt",
        cwd: process.cwd(),
        availableDecisions: ["accept", "cancel"],
      },
    );
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    run.reply(answer(request, ["Decline"]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-cancel-only",
      result: { decision: "cancel" },
    });
    await bounded(run.done);
  });

  it("omits unrelated native metadata from the surfaced approval question", async () => {
    const peer = approvalPeer(
      "item/commandExecution/requestApproval",
      "approval-projection",
      { command: "pwd", cwd: process.cwd() },
      { command: "pwd", cwd: process.cwd(), unrelatedDiagnostic: "CUSTOMER_CANARY_NOT_FOR_REVIEW" },
    );
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    run.reply(answer(request, ["Decline"]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-projection",
      result: { decision: "decline" },
    });
    await bounded(run.done);
    expect(request.questions[0]!.question).toContain("pwd");
    expect(request.questions[0]!.question).not.toContain("CUSTOMER_CANARY_NOT_FOR_REVIEW");
  });

  it.each([
    ["free text", (request: InteractionRequest) => answer(request, ["Approve once"], "yes")],
    [
      "wrong question",
      (request: InteractionRequest) => ({
        ...answer(request, ["Approve once"]),
        answers: [{ question_id: "other", selected_labels: ["Approve once"], free_text: null }],
      }),
    ],
    [
      "wrong interaction",
      (request: InteractionRequest) => ({
        ...answer(request, ["Approve once"]),
        interaction_id: "other",
      }),
    ],
    ["unknown label", (request: InteractionRequest) => answer(request, ["Always approve"])],
    [
      "multiple labels",
      (request: InteractionRequest) => answer(request, ["Approve once", "Decline"]),
    ],
    ["decline", (request: InteractionRequest) => answer(request, ["Decline"])],
  ] as const)("never grants native approval for %s", async (_case, makeAnswer) => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-invalid", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    run.reply(makeAnswer(request));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-invalid",
      result: { decision: "decline" },
    });
    await bounded(run.done);
  });

  it.each([
    ["missing file changes", "item/fileChange/requestApproval", {}, {}],
    [
      "missing command cwd",
      "item/commandExecution/requestApproval",
      { command: "pwd" },
      { command: "pwd" },
    ],
    [
      "absolute file outside workspace",
      "item/fileChange/requestApproval",
      { changes: [{ path: "/outside/smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      {},
    ],
    [
      "traversal file outside workspace",
      "item/fileChange/requestApproval",
      { changes: [{ path: "../outside/smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      {},
    ],
    [
      "move target outside workspace",
      "item/fileChange/requestApproval",
      {
        changes: [
          {
            path: "smoke.txt",
            kind: { type: "update", move_path: "../outside/smoke.txt" },
            diff: "+safe\n",
          },
        ],
      },
      {},
    ],
    [
      "command cwd outside workspace",
      "item/commandExecution/requestApproval",
      { command: "pwd", cwd: "/outside" },
      { command: "pwd", cwd: "/outside" },
    ],
    [
      "additional network permission",
      "item/commandExecution/requestApproval",
      { command: "pwd", cwd: process.cwd() },
      { command: "pwd", cwd: process.cwd(), additionalPermissions: { network: { enabled: true } } },
    ],
    [
      "proposed network policy amendment",
      "item/commandExecution/requestApproval",
      { command: "pwd", cwd: process.cwd() },
      {
        command: "pwd",
        cwd: process.cwd(),
        proposedNetworkPolicyAmendments: [{ host: "example.test", action: "allow" }],
      },
    ],
    [
      "oversized change metadata",
      "item/fileChange/requestApproval",
      {
        changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+" + "x".repeat(1_100_000) }],
      },
      {},
    ],
    [
      "unavailable accept decision",
      "item/fileChange/requestApproval",
      { changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      { availableDecisions: ["decline"] },
    ],
    [
      "non-null grant root",
      "item/fileChange/requestApproval",
      { changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      { grantRoot: "/workspace" },
    ],
    [
      "foreign thread",
      "item/fileChange/requestApproval",
      { changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      {
        threadId: "thread-foreign",
      },
    ],
    [
      "foreign turn",
      "item/fileChange/requestApproval",
      { changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }] },
      {
        turnId: "turn-foreign",
      },
    ],
  ] as const)(
    "declines %s without presenting an approvable question",
    async (_case, method, itemDetails, requestDetails) => {
      const peer = approvalPeer(method, "approval-unowned", itemDetails, requestDetails);
      const run = startApprovalRun(peer);
      const first = await bounded(
        Promise.race([
          peer.wroteApproval.then((frame) => ({ kind: "native" as const, frame })),
          run.asked.then((request) => ({ kind: "question" as const, request })),
        ]),
      );
      if (first.kind === "question") run.reply(null);
      const response = await bounded(peer.wroteApproval);
      await bounded(run.done);
      expect(first.kind).toBe("native");
      expect(response).toEqual({
        id: "approval-unowned",
        result: { decision: "decline" },
      });
      expect(run.events.some((event) => event.type === "interaction_requested")).toBe(false);
    },
  );

  /** Run one native approval request to its refusal; the declined reply and the run's error text. */
  async function refusal(
    method: string,
    itemDetails: Frame,
    requestDetails: Frame,
    access: "readonly" | "workspace_write" | "full",
  ) {
    const peer = approvalPeer(method, "approval-refused", itemDetails, requestDetails);
    const run = startApprovalRun(peer, undefined, access);
    const first = await bounded(
      Promise.race([peer.wroteApproval.then(() => "native"), run.asked.then(() => "question")]),
    );
    if (first === "question") run.reply(null);
    const reply = await bounded(peer.wroteApproval);
    await bounded(run.done);
    expect(first).toBe("native");
    expect(run.events.some((event) => event.type === "interaction_requested")).toBe(false);
    return { reply, error: run.events.find((event) => event.type === "error")?.error ?? "" };
  }

  const bigChange = { path: "smoke.txt", kind: { type: "add" }, diff: "+" + "x".repeat(40_000) };
  const bigCommand = `printf ${"x".repeat(40_000)}`;

  it("names the measured size when an approval exceeds the review limit (#651)", async () => {
    const file = await refusal(
      "item/fileChange/requestApproval",
      { changes: [bigChange] },
      {},
      "full",
    );
    expect(file.reply).toEqual({ id: "approval-refused", result: { decision: "decline" } });
    const fileChars = JSON.stringify({ changes: [bigChange] }, null, 2).length;
    expect(file.error).toContain(
      `the action's review details (${fileChars} characters) exceed the 32000-character review limit`,
    );
    expect(file.error).not.toContain("cannot grant native approval");
    const command = await refusal(
      "item/commandExecution/requestApproval",
      { command: "pwd", cwd: process.cwd() },
      { command: bigCommand, cwd: process.cwd() },
      "full",
    );
    expect(command.reply).toEqual({ id: "approval-refused", result: { decision: "decline" } });
    const commandChars = JSON.stringify(
      {
        method: "item/commandExecution/requestApproval",
        workspace: process.cwd(),
        environmentId: null,
        reason: null,
        command: bigCommand,
        cwd: process.cwd(),
      },
      null,
      2,
    ).length;
    expect(command.error).toContain(`review details (${commandChars} characters)`);
  });

  it("keeps the access refusals ahead of an oversized approval (#651)", async () => {
    const readonly = await refusal(
      "item/fileChange/requestApproval",
      { changes: [bigChange] },
      {},
      "readonly",
    );
    expect(readonly.error).toContain("readonly access forbids sandbox escalation");
    expect(readonly.error).not.toContain("review limit");
    const sandboxed = await refusal(
      "item/commandExecution/requestApproval",
      { command: "pwd", cwd: process.cwd() },
      { command: bigCommand, cwd: process.cwd() },
      "workspace_write",
    );
    expect(sandboxed.error).toContain("workspace_write access cannot grant an unsandboxed command");
    expect(sandboxed.error).not.toContain("review limit");
  });

  it.each([
    ["a credential-named path", { path: ".env", kind: { type: "add" }, diff: "+safe\n" }],
    [
      "credential-shaped content",
      { path: "smoke.txt", kind: { type: "add" }, diff: "+sk-proj-" + "x".repeat(40) },
    ],
  ] as const)("presents %s inside the workspace for approval (INV-146)", async (_case, change) => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-exact", {
      changes: [change],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    expect(reviewDetails(request).changes).toEqual([change]);
    run.reply(answer(request, ["Approve once"]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-exact",
      result: { decision: "accept" },
    });
    await bounded(run.done);
  });

  it("does not accept a late answer after cancellation", async () => {
    const peer = approvalPeer(
      "item/commandExecution/requestApproval",
      "approval-cancel",
      {
        command: "pwd",
        cwd: process.cwd(),
      },
      { command: "pwd", cwd: process.cwd() },
    );
    const abort = new AbortController();
    const run = startApprovalRun(peer, abort.signal);
    const request = await observedRequest(run);
    abort.abort();
    await bounded(run.done);
    run.reply(answer(request, ["Approve once"]));
    await Promise.resolve();
    expect(peer.writes).not.toContainEqual({
      id: "approval-cancel",
      result: { decision: "accept" },
    });
  });

  it("does not accept a late answer after the native turn completes", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-finished", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    peer.push({
      method: "turn/completed",
      params: {
        threadId: "thread-approval",
        turn: { id: "turn-approval", status: "completed", items: [] },
      },
    });
    await bounded(run.done);
    run.reply(answer(request, ["Approve once"]));
    await Promise.resolve();
    expect(peer.writes).not.toContainEqual({
      id: "approval-finished",
      result: { decision: "accept" },
    });
  });

  it("does not accept a late answer after a new root turn replaces the pending turn", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-replaced", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    peer.push({
      method: "turn/started",
      params: { threadId: "thread-approval", turn: { id: "turn-replacement" } },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    run.reply(answer(request, ["Approve once"]));
    peer.push({
      method: "turn/completed",
      params: {
        threadId: "thread-approval",
        turn: { id: "turn-replacement", status: "completed", items: [] },
      },
    });
    await bounded(run.done);
    expect(peer.writes).not.toContainEqual({
      id: "approval-replaced",
      result: { decision: "accept" },
    });
  });

  it("does not accept a late answer after native transport closes", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-disconnected", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    peer.disconnect();
    await bounded(run.done);
    run.reply(answer(request, ["Approve once"]));
    await Promise.resolve();
    expect(peer.writes).not.toContainEqual({
      id: "approval-disconnected",
      result: { decision: "accept" },
    });
  });

  it("does not accept a late answer after matching serverRequest/resolved", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-resolved", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    peer.push({
      method: "serverRequest/resolved",
      params: { requestId: "approval-resolved", threadId: "thread-approval" },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    run.reply(answer(request, ["Approve once"]));
    peer.push({
      method: "turn/completed",
      params: {
        threadId: "thread-approval",
        turn: { id: "turn-approval", status: "completed", items: [] },
      },
    });
    await bounded(run.done);
    expect(peer.writes).not.toContainEqual({
      id: "approval-resolved",
      result: { decision: "accept" },
    });
  });

  it("keeps an approval live when serverRequest/resolved belongs to another thread", async () => {
    const peer = approvalPeer("item/fileChange/requestApproval", "approval-live", {
      changes: [{ path: "smoke.txt", kind: { type: "add" }, diff: "+safe\n" }],
    });
    const run = startApprovalRun(peer);
    const request = await observedRequest(run);
    peer.push({
      method: "serverRequest/resolved",
      params: { requestId: "approval-live", threadId: "thread-foreign" },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    run.reply(answer(request, ["Approve once"]));
    expect(await bounded(peer.wroteApproval)).toEqual({
      id: "approval-live",
      result: { decision: "accept" },
    });
    await bounded(run.done);
  });
});
