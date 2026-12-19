import { buildNewThread, mergeThreadPatch } from "../../daemon/src/thread-store-support.js";
import { projectThread } from "../../control-api/src/thread-projection.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "./args.js";
import { runModeFlagScopeError } from "./command-scope.js";
import { cliRunScope, resumeThreadId, startAskThread, threadContinueLine } from "./run-scope.js";
import { taskGroupOptions } from "./run-options.js";

afterEach(() => vi.unstubAllGlobals());

const scopeOf = (argv: string[], mode: Parameters<typeof cliRunScope>[1] = "ask") =>
  cliRunScope(parseArgs(argv), mode);

describe("the scope a CLI launch names (INV-071)", () => {
  it("keeps the invoking directory as the project unless Ask passes --no-project", () => {
    const project = { kind: "project", root: process.cwd() };
    expect(scopeOf(["ask", "what is this"])).toEqual(project);
    expect(scopeOf(["ask", "--no-project=false", "what is this"])).toEqual(project);
    expect(scopeOf(["agent", "fix it"], "agent")).toEqual(project);
  });

  it("selects the engine's no-project scope for an Ask that asks for it", () => {
    expect(scopeOf(["ask", "--no-project", "what plays at the cut?"])).toEqual({ kind: "none" });
    // A boolean flag never swallows the prompt that follows it.
    expect(parseArgs(["ask", "--no-project", "what plays?"])._).toEqual(["ask", "what plays?"]);
  });

  it("refuses --no-project outside Ask instead of dropping a project-aware run's scope", () => {
    for (const mode of ["agent", "plan"] as const)
      expect(() => scopeOf(["agent", "--no-project", "x"], mode)).toThrow(
        `--no-project is an Ask scope (got mode '${mode}')`,
      );
    expect(runModeFlagScopeError("plan", ["no-project"])).toContain("--no-project");
    expect(runModeFlagScopeError("ask", ["no-project"])).toBeNull();
  });

  it("refuses --no-project beside a thread, whose turns keep their thread's scope", () => {
    for (const argv of [
      ["ask", "--no-project", "--thread", "th-1", "x"],
      ["ask", "--no-project", "--resume", "x"],
    ])
      expect(() => scopeOf(argv)).toThrow("omit --thread/--resume");
  });
});

describe("ask --new-thread: the explicit CLI start of a conversation", () => {
  const addr = { baseUrl: "http://127.0.0.1:1", token: "fixture" };

  it("is an Ask option that starts a conversation, never beside --thread/--resume", () => {
    expect(scopeOf(["ask", "--new-thread", "--no-project", "x"])).toEqual({ kind: "none" });
    expect(scopeOf(["ask", "--new-thread", "x"])).toEqual({ kind: "project", root: process.cwd() });
    expect(() => scopeOf(["agent", "--new-thread", "x"], "agent")).toThrow(
      "--new-thread starts an Ask conversation (got mode 'agent')",
    );
    for (const argv of [
      ["ask", "--new-thread", "--thread", "th-1", "x"],
      ["ask", "--new-thread", "--resume", "x"],
    ])
      expect(() => scopeOf(argv)).toThrow("omit --thread/--resume");
    expect(runModeFlagScopeError("plan", ["new-thread"])).toContain("--new-thread");
  });

  it("creates the thread in the Ask's own scope and returns its id", async () => {
    const posts: Array<{ url: string; key: string | null; body: unknown }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        posts.push({
          url,
          key: new Headers(init.headers).get("Idempotency-Key"),
          body: JSON.parse(String(init.body)),
        });
        return Response.json({ id: "thr-new", scope: { kind: "none" } });
      }),
    );
    await expect(startAskThread(addr, { scope: { kind: "none" } })).resolves.toBe("thr-new");
    const scope = { kind: "project", root: process.cwd() } as const;
    await expect(
      startAskThread(addr, {
        scope,
        resolvedHarnesses: ["openrouter"],
        resolvedPrimaryHarness: "openrouter",
        credentialProfileId: "media-profile",
      }),
    ).resolves.toBe("thr-new");
    expect(posts).toEqual([
      {
        url: `${addr.baseUrl}/v2/threads`,
        key: expect.any(String),
        body: { scope: { kind: "none" }, mode: "ask" },
      },
      {
        url: `${addr.baseUrl}/v2/threads`,
        key: expect.any(String),
        body: {
          scope,
          mode: "ask",
          eligibleHarnesses: ["openrouter"],
          primaryHarness: "openrouter",
          credentialProfileId: "media-profile",
        },
      },
    ]);
  });

  it("keeps the engine's typed refusal when the thread cannot be created", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { code: "project_root_missing", message: "the project root is gone", retryable: false },
          { status: 409 },
        ),
      ),
    );
    await expect(
      startAskThread(addr, { scope: { kind: "project", root: "/gone" } }),
    ).rejects.toMatchObject({
      message: "the project root is gone",
      code: "project_root_missing",
      retryable: false,
      category: "operational",
    });
  });

  it("preserves explicit per-turn selection in the printed continuation without pinning defaults", () => {
    expect(
      threadContinueLine("ask", "thr-auto", {
        resolvedHarnesses: ["codex", "openrouter"],
        resolvedPrimaryHarness: "openrouter",
        credentialProfileId: "media-profile",
        resolvedModel: "google/gemini",
      }),
    ).toBe(
      '  thread: thr-auto (continue: claudexor ask --thread thr-auto --harness "codex" --harness "openrouter" --primary-harness "openrouter" --profile "media-profile" --model "google/gemini" "...")',
    );
    expect(threadContinueLine("ask", "thr-auto", {})).toBe(
      '  thread: thr-auto (continue: claudexor ask --thread thr-auto "...")',
    );
  });

  it("rejects a task group before a new Ask conversation is admitted", () => {
    const id = "d89d6b5e-aadc-4c06-822c-5798568a12cb";
    expect(() =>
      taskGroupOptions(parseArgs(["ask", "--new-thread", "--task-group-id", id, "x"])),
    ).toThrow("--task-group-id is not supported with --new-thread");
    expect(taskGroupOptions(parseArgs(["ask", "--task-group-id", id, "x"]))).toEqual({
      taskGroupId: id,
    });
  });
});

describe("--resume: the newest thread of this project (D28)", () => {
  const addr = { baseUrl: "http://127.0.0.1:1", token: "fixture" };
  const thread = (id: string, updatedAt: string, repoRoot: string | null, state = "active") => ({
    id,
    title: id,
    repoRoot,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt,
    state,
  });
  const listing = (threads: unknown[]) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ threads })),
    );

  it("continues this project's most recently updated thread, never another project's", async () => {
    listing([
      thread("here-old", "2026-07-16T09:00:00.000Z", process.cwd()),
      thread("elsewhere", "2026-07-16T12:00:00.000Z", "/another/project"),
      thread("here-new", "2026-07-16T10:00:00.000Z", process.cwd()),
      thread("here-mid", "2026-07-16T09:30:00.000Z", process.cwd()),
      thread("trash", "2026-07-16T13:00:00.000Z", process.cwd(), "trashed"),
      thread("archived", "2026-07-16T14:00:00.000Z", process.cwd(), "closed"),
    ]);
    await expect(resumeThreadId(addr)).resolves.toBe("here-new");
  });

  it("filing an older thread into a folder does not make it the --resume target", async () => {
    vi.useFakeTimers({ now: new Date("2026-10-03T08:00:00.000Z"), toFake: ["Date"] });
    try {
      const older = buildNewThread({ repoRoot: process.cwd() });
      vi.setSystemTime(new Date("2026-10-03T09:00:00.000Z"));
      const newer = buildNewThread({ repoRoot: process.cwd() });
      vi.setSystemTime(new Date("2026-10-03T10:00:00.000Z"));
      const filed = projectThread(mergeThreadPatch(older, { folder: "Research" }), false);
      expect(filed).toMatchObject({ folder: "Research", updatedAt: "2026-10-03T08:00:00.000Z" });
      listing([filed, projectThread(newer, false)]);
      await expect(resumeThreadId(addr)).resolves.toBe(newer.id);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names an empty project and a failed listing as two distinct refusals", async () => {
    for (const rows of [
      [],
      [thread("trash", "2026-07-16T09:00:00.000Z", process.cwd(), "trashed")],
      [thread("elsewhere", "2026-07-16T12:00:00.000Z", "/another/project")],
      [thread("unbound", "2026-07-16T23:00:00.000Z", null)],
    ]) {
      listing(rows);
      await expect(resumeThreadId(addr)).rejects.toThrow(
        "--resume found no threads to continue in this project",
      );
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    await expect(resumeThreadId(addr)).rejects.toThrow(
      "--resume could not list threads: GET /threads failed: 503",
    );
    listing([{ id: "malformed" }]);
    await expect(resumeThreadId(addr)).rejects.toThrow(/^--resume could not list threads: /);
  });
});
