import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { captureText } from "./test-support/command-output.js";
import { parseReplLine, runRepl } from "./repl.js";

describe("parseReplLine", () => {
  it("treats bare text and /best-of as agent (write) turns", () => {
    expect(parseReplLine("fix the bug")).toMatchObject({ mode: "agent", prompt: "fix the bug" });
    expect(parseReplLine("/best-of make it faster")).toMatchObject({
      mode: "agent",
      prompt: "make it faster",
      race: true,
    });
  });

  it("maps read-only commands to their read-only modes", () => {
    expect(parseReplLine("/ask why")).toMatchObject({ mode: "ask" });
    expect(parseReplLine("/plan do x")).toMatchObject({ mode: "plan" });
  });

  it("parses /harness and /profile sticky-preference commands with their id arg", () => {
    expect(parseReplLine("/harness codex")).toEqual({ command: "harness", arg: "codex" });
    expect(parseReplLine("/profile work")).toEqual({ command: "profile", arg: "work" });
    expect(parseReplLine("/profile default")).toEqual({ command: "profile", arg: "default" });
  });

  it("parses a bare /harness or /profile as a clear (empty arg)", () => {
    expect(parseReplLine("/harness")).toEqual({ command: "harness", arg: "" });
    expect(parseReplLine("/profile")).toEqual({ command: "profile", arg: "" });
  });
});

vi.mock("./daemon-run.js", () => ({
  ensureDaemon: async () => ({ addr: { baseUrl: "http://fixture", token: "fixture" } }),
}));
vi.mock("./account-credits-client.js", () => ({ cliCreditApproval: async () => undefined }));

it.each([
  [500, "http_500"],
  [409, "invalid_request"],
  [503, "error"],
] as const)("reports a %s REPL problem with a job ID", async (status, code) => {
  const input = new PassThrough();
  input.write("/ask hello\n/quit\n");
  vi.spyOn(process, "stdin", "get").mockReturnValue(input as unknown as typeof process.stdin);
  const problem = {
    code,
    message: "server diagnostic",
    retryable: false,
    context: { jobId: "job-early", ...(status === 503 && { state: "failed" }) },
  };
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({ id: "thread" }))
      .mockResolvedValueOnce(Response.json(problem, { status })),
  );
  try {
    const { text } = await captureText(() => runRepl("/fixture"));
    expect(text.includes("turn failed")).toBe(status !== 500);
    if (status === 500) expect(text).toContain("claudexor follow job-early");
    else expect(text).not.toContain("claudexor follow");
    if (status === 503) expect(text).toContain("job-early");
    expect(text).not.toContain("claudexor inspect");
    expect(text).toContain("server diagnostic");
    expect(text).not.toContain("accepted work");
  } finally {
    input.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
