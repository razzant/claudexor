import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { expect, onTestFinished, vi } from "vitest";
import { serveClaudexorMcp, type McpTool } from "../src/index.js";

/** JSON-RPC over the served stdio transport. The caller chooses the first message and protocol era. */
export function wire(tools: McpTool[], { version = "0.0.0-test" } = {}) {
  const read = new PassThrough();
  const write = new PassThrough();
  const handle = serveClaudexorMcp({ version, tools, transport: { read, write } });
  const replies = new Map<number | string, Record<string, any>>();
  const lines = createInterface({ input: write });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (!message.method) replies.set(message.id, message);
  });
  const send = (message: unknown) => {
    read.write(JSON.stringify(message) + "\n");
  };
  const receive = async (id: number | string) => {
    await vi.waitFor(() => expect(replies.has(id), `missing RPC response ${id}`).toBe(true), {
      interval: 5,
      timeout: 2000,
    });
    return replies.get(id)!;
  };
  const request = async (message: { id: number | string; method: string; params?: unknown }) => {
    send({ jsonrpc: "2.0", ...message });
    return receive(message.id);
  };
  const initialize = async (protocolVersion = "2025-06-18") => {
    const reply = await request({
      id: "init",
      method: "initialize",
      params: {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "test-host", version: "1.0" },
      },
    });
    expect(reply.result?.protocolVersion).toBe(protocolVersion);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return reply.result;
  };
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= handle.close().finally(() => {
      lines.close();
      read.destroy();
      write.destroy();
    }));
  onTestFinished(close);
  return { send, request, receive, initialize, replies, close };
}

export async function wireCall(
  tools: McpTool[],
  args: Record<string, unknown>,
  name = "claudexor_run_result",
  protocolVersion = "2025-06-18",
) {
  const w = wire(tools);
  try {
    await w.initialize(protocolVersion);
    return await w.request({ id: 1, method: "tools/call", params: { name, arguments: args } });
  } finally {
    await w.close();
  }
}
