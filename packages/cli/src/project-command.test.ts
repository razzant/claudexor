import { beforeEach, describe, expect, it, vi } from "vitest";
import { ControlProjectRegisterResponse } from "@claudexor/schema";

const mocks = vi.hoisted(() => ({
  ensureDaemon: vi.fn(),
  controlApiFetch: vi.fn(),
}));

// Only the daemon seam is stubbed; parsing, scope checks and rendering are real.
vi.mock("./daemon-run.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureDaemon: mocks.ensureDaemon,
}));
vi.mock("./live.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  controlApiFetch: mocks.controlApiFetch,
}));

import { parseArgs } from "./args.js";
import { projectCommand } from "./project-command.js";
import { captureText } from "./test-support/command-output.js";

const RECEIPT = {
  projectId: "prj-1",
  root: "/repo/a",
  registryRemoved: true,
  journalPartitionArchived: true,
  archivedPartitionPath: "partition:project:prj-1@e1",
  artifactsRetained: true,
  activeRunCheck: "snapshot",
} as const;

const addr = { host: "127.0.0.1", port: 1 };
const purge = "--purge-trashed-threads";
const purgePath = "/projects/prj-1?trashedThreads=purge";
const remove = { method: "DELETE" };
const removed =
  "Removed project prj-1 (/repo/a).\n  Journal partition archived to partition:project:prj-1@e1.\n";
const retained = "  Run artifacts left in place for normal garbage collection.\n";

function run(argv: string[]) {
  return captureText(() =>
    projectCommand(parseArgs(["project", ...argv]), argv.includes("--json")),
  );
}

async function request(
  argv: string[],
  body: unknown,
  path: string,
  init?: RequestInit,
  status = 200,
) {
  mocks.controlApiFetch.mockClear().mockResolvedValueOnce(Response.json(body, { status }));
  const result = await run(argv);
  expect(mocks.controlApiFetch.mock.calls).toEqual([init ? [addr, path, init] : [addr, path]]);
  return result;
}

function post(root: string) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ root }),
  };
}

describe("projectCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureDaemon.mockResolvedValue({ addr });
  });

  const now = "2026-10-25T10:00:00.000Z";
  const base = { schemaVersion: 2, createdAt: now, updatedAt: now };
  const project = {
    ...base,
    id: "pr-a",
    root: "/repo/a",
    nesting: [{ relation: "inside", root: "/repo", projectId: "pr-repo" }],
  };

  // QA-072: the human listing discloses every overlap without refusing it.
  it("prints a 'nested inside' / 'contains' line per relation, never a refusal", async () => {
    const child = {
      ...base,
      id: "pr-child",
      root: "/repo/child",
      nesting: [
        { relation: "inside", root: "/repo", projectId: "pr-parent" },
        { relation: "contains", root: "/repo/child/sub", projectId: "pr-sub" },
      ],
    };
    expect(await request(["list"], { projects: [child] }, "/projects")).toEqual({
      code: 0,
      text: "pr-child  /repo/child\n    nested inside /repo  (pr-parent)\n    contains /repo/child/sub  (pr-sub)\n",
    });
  });

  it("stays quiet for a disjoint project (no nesting lines)", async () => {
    const solo = { ...base, id: "pr-solo", root: "/solo", nesting: [] };
    expect(await request(["list"], { projects: [solo] }, "/projects")).toEqual({
      code: 0,
      text: "pr-solo  /solo\n",
    });
  });

  it("leads with created or existing from the daemon's answer", async () => {
    for (const [created, label] of [
      [true, "created"],
      [false, "existing"],
    ] as const) {
      const result = await request(
        ["register", "/repo/a"],
        { ...project, created },
        "/projects",
        post("/repo/a"),
      );
      expect(result).toEqual({
        code: 0,
        text: `${label}  pr-a  /repo/a\n    nested inside /repo  (pr-repo)\n`,
      });
    }
  });

  it("keeps relink answers without the fact and refuses a registration without it", async () => {
    const result = await request(
      ["relink", "pr-a", "/repo/a"],
      project,
      "/projects/pr-a/relink",
      post("/repo/a"),
    );
    expect(result).toEqual({
      code: 0,
      text: "pr-a  /repo/a\n    nested inside /repo  (pr-repo)\n",
    });
    expect(ControlProjectRegisterResponse.safeParse(project).success).toBe(false);
  });

  it("sends the unchanged default request and prints its unchanged receipt", async () => {
    const argv = ["remove", "prj-1"];
    const { code, text } = await request([...argv, "--json"], RECEIPT, "/projects/prj-1", remove);
    expect(code).toBe(0);
    expect(JSON.parse(text)).toEqual(RECEIPT);
    expect(await request(argv, RECEIPT, "/projects/prj-1", remove)).toEqual({
      code: 0,
      text: removed + retained,
    });
  });

  it("sends the exact opt-in query and reports purged threads with pending cleanup", async () => {
    const argv = ["remove", "prj-1", purge];
    const purgedThreads = [
      { threadId: "th-a", cleanup: "completed", cleanupError: null },
      { threadId: "th-b", cleanup: "pending", cleanupError: "EACCES: lanes" },
    ];
    const result = await request(argv, { ...RECEIPT, purgedThreads }, purgePath, remove);
    expect(result).toEqual({
      code: 0,
      text:
        removed +
        "  Purged 2 trashed thread(s): th-a, th-b.\n" +
        "warning: thread th-b cleanup pending (retried when the daemon next starts): EACCES: lanes\n" +
        retained,
    });
    const empty = await request(argv, { ...RECEIPT, purgedThreads: [] }, purgePath, remove);
    expect(empty).toEqual({
      code: 0,
      text: removed + "  No threads were in the trash.\n" + retained,
    });
  });

  it("refuses the flag on every other project verb before contacting the daemon", async () => {
    for (const argv of [
      [],
      ["list"],
      ["register", "/repo/a"],
      ["relink", "pr-a", "/repo/a"],
      ["outputs", "pr-a"],
    ]) {
      const { code, text } = await run([...argv, purge, "--json"]);
      expect(code, argv.join(" ")).toBe(2);
      expect(JSON.parse(text)).toMatchObject({
        ok: false,
        message: expect.stringContaining("--purge-trashed-threads"),
      });
    }
    expect(mocks.ensureDaemon).not.toHaveBeenCalled();
    expect(mocks.controlApiFetch).not.toHaveBeenCalled();
  });

  it.each([
    {
      argv: ["remove", "prj-1", purge],
      path: purgePath,
      init: remove,
      status: 409,
      exitCode: 1,
      code: "project_has_threads",
      message: "project prj-1 still has 1 thread(s) outside the trash; trash them first",
    },
    {
      argv: ["remove", "pr-x"],
      path: "/projects/pr-x",
      init: remove,
      status: 409,
      exitCode: 1,
      code: "project_remove_fenced",
      message: "cannot remove pr-x: an active run is using it",
    },
    {
      argv: ["register", "relative"],
      path: "/projects",
      init: post("relative"),
      status: 400,
      exitCode: 2,
      code: "invalid_argument",
      message: "root must be absolute",
      fieldErrors: { root: ["must be absolute"] },
    },
  ])(
    "preserves the typed $code refusal and its exit category",
    async ({ argv, path, init, status, exitCode, ...problem }) => {
      const result = await request(
        [...argv, "--json"],
        { ...problem, retryable: false },
        path,
        init,
        status,
      );
      expect(result.code).toBe(exitCode);
      const message = `claudexor project: ${problem.message}`;
      expect(JSON.parse(result.text)).toEqual({
        ...problem,
        ok: false,
        exitCode,
        retryable: false,
        message,
        error: message,
      });
    },
  );
});
