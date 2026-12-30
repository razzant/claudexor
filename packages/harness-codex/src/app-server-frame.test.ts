import { realpathSync } from "node:fs";
import { join } from "node:path";
import { HarnessRunSpec } from "@claudexor/schema";
import { processTiming } from "@claudexor/util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodexApprovals } from "./app-server-approvals.js";
import { codexFrameReader, mapQueuedCodexEvents } from "./app-server-frame.js";
import { codexAppServerQuota } from "./app-server-protocol.js";
import { CodexRpcRequests } from "./app-server-rpc.js";

beforeEach(() => processTiming.roll(null, null));
afterEach(() => vi.restoreAllMocks());

function closeWindow() {
  processTiming.roll(10_000, "fixture");
  return processTiming.windowSections();
}

function receiver(step = 1) {
  let ms = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (ms += step));
  const rpc = new CodexRpcRequests(() => ({ kind: "result", result: {} }));
  const spec = HarnessRunSpec.parse({
    session_id: "private",
    intent: "implement",
    prompt: "edit",
    cwd: join(import.meta.dirname, "../.."),
    access: "workspace_write",
  });
  const ask = vi.fn(async () => null);
  spec.extra.interactionChannel = { request: ask };
  const io = { write: vi.fn(), end() {}, closed: Promise.resolve() };
  const handlers = {
    autoReview: () => ({ observe() {} }),
    approvals: new CodexApprovals({
      spec,
      io: () => io,
      threadId: () => "t",
      turnId: () => "u",
      live: () => true,
      enqueue() {},
      failed: (error) => {
        throw error;
      },
    }),
    rpc,
    reportError() {},
    quota: codexAppServerQuota({ spec, managedSubscription: true }),
    observeOwnNotification() {},
    steer() {},
    enqueue() {},
  };
  return {
    receive: codexFrameReader(handlers),
    rpc,
    io,
    ask,
    advance: (delta: number) => (ms += delta),
  };
}

it.each([
  ["harness-codex", "util", 3, true],
  ["harness-codex", "..", 2, false],
  ["..", "util", 1, false],
] as const)(
  "counts file checks from %s to %s through the first refusal",
  (path, move_path, count, offered) => {
    const { receive, ask, io, advance } = receiver();
    const native = realpathSync.native;
    const lookup = vi.spyOn(realpathSync, "native").mockImplementation((file) => {
      advance(10);
      return native(file);
    });
    const ids = { threadId: "t", turnId: "u" };
    const changes = [
      { path, kind: { type: "update", move_path }, diff: "π" },
      { path: "core", kind: { type: "add" }, diff: "private" },
    ];
    const item = { type: "fileChange", id: "private", changes };
    receive(JSON.stringify({ method: "item/started", params: { ...ids, item } }));
    expect(lookup).not.toHaveBeenCalled();
    const method = "item/fileChange/requestApproval";
    const line = JSON.stringify({
      method,
      id: 7,
      params: { ...ids, itemId: item.id, reason: "π" },
    });
    if (offered) receive(line);
    else {
      expect(() => receive(line)).toThrow("Codex approval refused");
      expect(JSON.parse(io.write.mock.calls[0]![0]).result.decision).toBe("decline");
    }
    expect(ask).toHaveBeenCalledTimes(offered ? 1 : 0);
    expect(lookup).toHaveBeenCalledTimes(count * 2); // root + existing target
    const sample = closeWindow().longestCodexMessage;
    expect(sample).toEqual({
      method,
      itemType: null,
      fileChanges: null,
      checkedFilePaths: count,
      quotaWindows: null,
      durationMs: 3 + 20 * count,
      bytes: Buffer.byteLength(line),
      phasesMs: { parse: 1, autoReview: 1, approvals: 1 + 20 * count },
    });
    expect(closeWindow().longestCodexMessage).toBeNull();
  },
);

it("distinguishes a refused file request with zero checks from a notification", () => {
  const { receive, ask } = receiver();
  const method = "item/fileChange/requestApproval";
  const params = { threadId: "t", turnId: "u", itemId: "unknown" };
  expect(() => receive(JSON.stringify({ id: 1, method, params }))).toThrow(
    "Codex approval refused",
  );
  expect(ask).not.toHaveBeenCalled();
  expect(closeWindow().longestCodexMessage?.checkedFilePaths).toBe(0);
});

it("keeps queued event mapping independent of arrival and omits private fields", () => {
  const { receive, advance } = receiver();
  const item = { id: "private", type: "fileChange", changes: [{ path: "private" }] };
  const frame = { method: "item/completed", params: { item } };
  receive(JSON.stringify(frame));
  advance(200); // time waiting in the queue
  const events = mapQueuedCodexEvents(frame, "private", {
    envelopeActive: false,
    startedEmitted: true,
  });
  expect(events?.[0]?.type).toBe("file_change");
  const labels = { method: "item/completed", itemType: "fileChange", fileChanges: 1 };
  const facts = closeWindow();
  expect(facts.longestCodexMessage).toMatchObject({
    ...labels,
    durationMs: 5,
    checkedFilePaths: null,
  });
  expect(facts.longestCodexMapping).toEqual({ ...labels, durationMs: 1 });
  expect(JSON.stringify(facts)).not.toContain("private");
  expect(closeWindow().longestCodexMapping).toBeNull();
  expect(processTiming.facts()).not.toHaveProperty("longestCodexMessage");
});

it("counts short conversions as stream work even when none reaches the detail floor", () => {
  receiver(0.5);
  const state = { envelopeActive: false, startedEmitted: true };
  const frame = { method: "item/commandExecution/outputDelta", params: { delta: "a" } };
  for (let i = 0; i < 4_000; i++) mapQueuedCodexEvents(frame, "private", state);
  processTiming.roll(10_000, "fixture");
  const facts = processTiming.windowSections(1);
  expect(facts.longestCodexMapping).toBeNull();
  expect(facts.work["run.stream:codex"]).toEqual({ count: 4_000, totalMs: 2_000, maxMs: 0.5 });
});

it("does no CPU reads and keeps no detail below the unrounded 1 ms floor", () => {
  const { receive } = receiver(0.19999);
  const cpu = vi.spyOn(process, "threadCpuUsage");
  receive('{"method":"item/started"}');
  expect(cpu).not.toHaveBeenCalled();
  expect(closeWindow().longestCodexMessage).toBeNull();
});

it("uses fixed labels, distinguishes missing item types and times malformed frames", () => {
  const { receive } = receiver();
  receive('{"method":"private","params":{"item":{"type":"private"}}}');
  expect(closeWindow().longestCodexMessage).toMatchObject({ method: "other", itemType: "other" });
  receive('{"method":"item/started","params":{"item":{}}}');
  expect(closeWindow().longestCodexMessage?.itemType).toBeNull();
  expect(() => receive("{")).toThrow(SyntaxError);
  expect(closeWindow().longestCodexMessage).toMatchObject({
    method: "other",
    itemType: null,
    phasesMs: { parse: 1 },
  });
});

it("names a correlated response without logging its id or guessing from the result", async () => {
  const { rpc, io, receive } = receiver();
  const reply = rpc.request(io, "thread/resume", {}, true);
  receive('{"id":1,"result":{"method":"private"}}');
  await reply;
  expect(closeWindow().longestCodexMessage).toMatchObject({
    method: "thread/resume",
    phasesMs: { rpc: 1 },
  });
  receive('{"id":1,"result":{}}');
  expect(closeWindow().longestCodexMessage?.method).toBe("other");
});

it("counts mapped quota windows, distinguishing credits only from a skipped update", () => {
  const { receive } = receiver();
  const send = (params: unknown) => {
    receive(JSON.stringify({ method: "account/rateLimits/updated", params }));
    return closeWindow().longestCodexMessage?.quotaWindows;
  };
  const bucket = {
    primary: { usedPercent: 50 },
    secondary: null,
    individualLimit: { resetsAt: 1 },
  };
  expect(
    send({
      rateLimits: bucket,
      rateLimitsByLimitId: { codex: bucket, private: { extra: { resetsAt: 1 } } },
    }),
  ).toBe(2);
  expect(
    send({ rateLimits: { credits: { hasCredits: false, unlimited: false, balance: "0" } } }),
  ).toBe(0);
  expect(send({ rateLimits: bucket, threadId: "t" })).toBeNull();
});
