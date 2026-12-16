import { describe, expect, it } from "vitest";
import {
  CodexSubagentThreads,
  codexTerminalEvents,
  notificationThreadId,
  ownsNotification,
} from "./app-server-threads.js";

describe("root-thread ownership of app-server notifications", () => {
  it("treats frames without a threadId, or on the root thread, as the root's", () => {
    expect(ownsNotification(null, "thread-root")).toBe(true);
    expect(ownsNotification({ turn: { id: "turn-1" } }, "thread-root")).toBe(true);
    expect(ownsNotification({ threadId: "thread-root" }, "thread-root")).toBe(true);
    expect(ownsNotification({ threadId: "thread-child" }, "thread-root")).toBe(false);
    // Unknown ownership must wait for the start reply, including legacy frames.
    expect(ownsNotification({ threadId: "thread-child" }, null)).toBe(false);
    expect(ownsNotification({ threadId: "thread-root" }, null)).toBe(false);
    expect(ownsNotification(null, null)).toBe(false);
    expect(notificationThreadId({ threadId: 7 })).toBeNull();
    expect(notificationThreadId({ threadId: "thread-child" })).toBe("thread-child");
  });
});

describe("CodexSubagentThreads", () => {
  const params = (extra: Record<string, unknown>) => ({
    threadId: "thread-child",
    turnId: "turn-child",
    ...extra,
  });

  it("recognizes sub-agent lifecycle frames without finality and reports unknown ones as null", () => {
    const threads = new CodexSubagentThreads();
    for (const method of [
      "turn/started",
      "turn/completed",
      "thread/started",
      "thread/status/changed",
      "mcpServer/startupStatus/updated",
    ]) {
      expect(
        threads.events({ method, params: params({ turn: { id: "turn-child" } }) }, "ses"),
      ).toEqual([]);
    }
    expect(
      threads.events({ method: "item/agentMessage/delta", params: params({}) }, "ses"),
    ).toBeNull();
    expect(
      threads.events({ method: "thread/status/changed", params: { threadId: "other" } }, "ses"),
    ).toEqual([]);
    expect(threads.count).toBe(2);
  });
});

describe("codexTerminalEvents", () => {
  it("finalizes the root's last agent message on a completed turn", () => {
    const terminal = codexTerminalEvents({
      pendingTerminal: { id: "turn-root", status: "completed" },
      systemError: false,
      sessionId: "ses",
      parseState: { lastAgentMessage: "root answer" },
    });
    expect(terminal.reportedError).toBeNull();
    expect(terminal.events).toEqual([
      expect.objectContaining({ type: "message", text: "root answer", final: true }),
    ]);
  });

  it("types a failed turn and a durable systemError as reported errors", () => {
    const failed = codexTerminalEvents({
      pendingTerminal: { id: "turn-root", status: "failed", error: { message: "boom" } },
      systemError: false,
      sessionId: "ses",
      parseState: {},
    });
    expect(failed.reportedError).toBe(true);
    expect(failed.events).toEqual([expect.objectContaining({ type: "error", error: "boom" })]);
    const systemError = codexTerminalEvents({
      pendingTerminal: null,
      systemError: true,
      sessionId: "ses",
      parseState: {},
    });
    expect(systemError.reportedError).toBe(true);
    expect(systemError.events[0]).toMatchObject({
      type: "error",
      payload: { code: "codex_app_server_failure" },
    });
    expect(
      codexTerminalEvents({
        pendingTerminal: { id: "t", status: "interrupted" },
        systemError: false,
        sessionId: "ses",
        parseState: {},
      }),
    ).toEqual({ events: [], reportedError: null });
  });
});
