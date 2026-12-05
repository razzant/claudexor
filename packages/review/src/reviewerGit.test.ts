import { runCapture } from "@claudexor/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { initializeReviewerWorkspaceGit } from "./reviewerGit.js";

vi.mock("@claudexor/core", () => ({ runCapture: vi.fn() }));

const capture = vi.mocked(runCapture);
const success = { code: 0, signal: null, stdout: "", stderr: "" };
const unknownExit = { ...success, code: null };

describe("reviewer workspace Git diagnostics", () => {
  beforeEach(() => {
    capture.mockReset();
  });

  it.each([
    [unknownExit, "termination reason unknown (no exit code or signal observed)"],
    [
      { ...unknownExit, signal: "SIGKILL" as const, stderr: "git detail" },
      "terminated by signal SIGKILL: git detail",
    ],
    [{ ...success, code: 128 }, "exit 128"],
    [{ ...success, code: 128, stderr: "git detail" }, "exit 128: git detail"],
  ] as const)("reports an unsuccessful add with measured evidence", async (exit, detail) => {
    capture.mockImplementation(async (_cmd, args) => (args.includes("add") ? exit : success));

    await expect(initializeReviewerWorkspaceGit("review-copy")).rejects.toThrow(
      `failed to prepare reviewer workspace (add): ${detail}`,
    );
    expect(capture).toHaveBeenCalledTimes(4);
  });

  it("keeps the failing Git step and redacts a rejected capture", async () => {
    const fixtureSecret = `sk-${"x".repeat(48)}`;
    capture.mockImplementation(async (_cmd, args) => {
      if (args.includes("add")) throw new Error(`spawn git EACCES: ${fixtureSecret}`);
      return success;
    });

    const error: unknown = await initializeReviewerWorkspaceGit("review-copy").catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("failed to prepare reviewer workspace (add): spawn git EACCES");
    expect(message).not.toContain(fixtureSecret);
    expect(capture).toHaveBeenCalledTimes(4);
  });

  it("runs the existing steps once through commit when capture succeeds", async () => {
    capture.mockResolvedValue(success);

    await expect(initializeReviewerWorkspaceGit("review-copy")).resolves.toBeUndefined();
    expect(
      capture.mock.calls.map(([, args]) =>
        args.find((arg) => ["init", "config", "add", "commit"].includes(arg)),
      ),
    ).toEqual(["init", "config", "config", "add", "commit"]);
    expect(
      capture.mock.calls.every(
        ([cmd, , opts]) =>
          cmd === "git" && opts?.cwd === "review-copy" && opts.timeoutMs === 60_000,
      ),
    ).toBe(true);
  });
});
