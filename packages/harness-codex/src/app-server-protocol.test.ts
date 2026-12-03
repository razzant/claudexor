import { describe, expect, it } from "vitest";
import { codexAppServerReply } from "./app-server-protocol.js";

/** A Codex app-server that answers one request with a JSON-RPC error. */
function errorFrame(code: number, message: string) {
  return { id: 1, error: { code, message } };
}

const program = {
  bin: "/engine/old npm/bin/codex",
  evidence: () => ({ version: "0.42.1" }),
} as unknown as Parameters<typeof codexAppServerReply>[2];

function messageOf(reply: ReturnType<typeof codexAppServerReply>): string {
  const error = (reply as { error?: Error }).error;
  return error ? String(error.message) : "";
}

/**
 * A CONFIRMED method miss is the compatibility signal: the vendor answered
 * "method not found" for a method the run cannot do without. It must name
 * that operation, the known path and version, and an applicable action.
 */
describe("a confirmed Codex app-server capability miss", () => {
  it.each([
    "initialize",
    "thread/start",
    "thread/resume",
    "turn/start",
    // The ordinary END of a real run reads these too.
    "thread/read",
    "thread/goal/get",
    "thread/backgroundTerminals/list",
  ])("names %s with the known path, version and remedy", (method) => {
    const reply = codexAppServerReply(
      errorFrame(-32601, "Unsupported server request"),
      method,
      program,
    );
    expect(reply.kind).toBe("rpc_error");
    const message = messageOf(reply);
    expect(message).toContain(method);
    expect(message).toContain("/engine/old npm/bin/codex");
    expect(message).toContain("0.42.1");
    expect(message).toContain("claudexor harness inspect codex --latest");
  });

  it("does not call a different RPC error on a required method an incompatibility", () => {
    for (const method of ["thread/read", "turn/start"]) {
      const reply = codexAppServerReply(errorFrame(-32600, "Internal error"), method, program);
      expect(reply.kind).toBe("rpc_error");
      expect(messageOf(reply)).not.toContain("claudexor harness inspect codex");
    }
  });

  it("does not call an optional method's absence an incompatible run", () => {
    const reply = codexAppServerReply(
      errorFrame(-32601, "Optional method missing"),
      "turn/steer",
      program,
    );
    expect(reply.kind).toBe("rpc_error");
    expect(messageOf(reply)).toBe("Optional method missing");
  });
});
