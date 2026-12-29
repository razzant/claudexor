import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessRunSpec, type InteractionRequest } from "@claudexor/schema";
import { afterEach, expect, it, vi } from "vitest";
import { CodexApprovals } from "./app-server-approvals.js";

afterEach(() => vi.restoreAllMocks());

const method = "item/fileChange/requestApproval";
const change = { path: "from", kind: { type: "update", move_path: "to" }, diff: "+π" };
function relay(access = "workspace_write", channel = true, cwd = process.cwd()) {
  const spec = HarnessRunSpec.parse({
    session_id: "example",
    intent: "implement",
    prompt: "edit",
    cwd,
    access,
  });
  const ask = vi.fn(async (_request: InteractionRequest) => null);
  if (channel) spec.extra.interactionChannel = { request: ask };
  const io = { write: vi.fn(), end() {}, closed: Promise.resolve() };
  const approvals = new CodexApprovals({
    spec,
    io: () => io,
    threadId: () => "thread",
    turnId: () => "turn",
    live: () => true,
    enqueue() {},
    failed: (error) => {
      throw error;
    },
  });
  const ids = { threadId: "thread", turnId: "turn" };
  const start = (changes: unknown) =>
    approvals.observe({
      method: "item/started",
      params: { ...ids, item: { id: "item", type: "fileChange", changes } },
    });
  const request = (extra = {}) =>
    approvals.observe({
      method,
      id: 1,
      params: { ...ids, itemId: "item", ...extra },
    });
  return { start, request, ask, io, resolve: vi.spyOn(realpathSync, "native") };
}

it.each([
  ["no channel", "full", false, change, {}],
  ["read only", "readonly", true, change, {}],
  ["oversized diff", "full", true, { ...change, diff: "π".repeat(32_001) }, {}],
  ["oversized question", "full", true, change, { reason: "r".repeat(32_001) }],
  ["unavailable decision", "workspace_write", true, change, { availableDecisions: ["decline"] }],
] as const)("does no path resolution for %s", (_name, access, channel, item, extra) => {
  const relayCase = relay(access, channel);
  relayCase.start([item]);
  expect(() => relayCase.request(extra)).toThrow("Codex approval refused");
  expect(relayCase.resolve).not.toHaveBeenCalled();
  expect(relayCase.ask).not.toHaveBeenCalled();
  expect(JSON.parse(relayCase.io.write.mock.calls[0]![0]).result.decision).toBe("decline");
});

it("checks both endpoints only at the eligible request and offers the exact details at the limit", () => {
  const { start, request, ask, resolve } = relay();
  const details = {
    method,
    workspace: process.cwd(),
    environmentId: null,
    reason: "",
    changes: [change],
  };
  details.reason = "r".repeat(32_000 - JSON.stringify(details, null, 2).length);
  start([change]);
  expect(resolve).not.toHaveBeenCalled();
  request({ reason: details.reason });
  expect(resolve).toHaveBeenCalledWith(join(process.cwd(), "from"));
  expect(resolve).toHaveBeenCalledWith(join(process.cwd(), "to"));
  expect(ask.mock.calls[0]![0].questions[0]!.question.split("\n\n").at(-1)).toBe(
    JSON.stringify(details, null, 2),
  );
});

it("refuses a move redirected outside the workspace between item and request", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-review-"));
  try {
    const cwd = join(root, "workspace");
    mkdirSync(cwd);
    const { start, request, ask } = relay("workspace_write", true, cwd);
    start([{ ...change, kind: { type: "update", move_path: "link/destination" } }]);
    symlinkSync(root, join(cwd, "link"), "junction");
    expect(() => request()).toThrow("Codex approval refused");
    expect(ask).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("forgets the old action when an unreviewable item reuses its key", () => {
  const { start, request, ask, resolve } = relay();
  start([change]);
  start([{ ...change, kind: { type: "update", move_path: 1 } }]);
  expect(() => request()).toThrow("Codex approval refused");
  expect(resolve).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});
