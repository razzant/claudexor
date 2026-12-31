/**
 * CLI machine output after the daemon accepted a run (#163): when a later read
 * fails, the failure envelope still names the run, its accepted job and the
 * store (or task group) its receipt named. The real CLI run path, enqueue,
 * run-detail reader and failure projector run in process; only the daemon
 * connection and the HTTP transport are faked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPERATION_CATALOG } from "@claudexor/control-api";
import {
  CONTROL_STORE_IDENTITY_HEADER,
  RunOutcomeFacts,
  SCHEMA_VERSION,
  requiredActionsFor,
  validateRunFactsInvariants,
  TERMINAL_LIFECYCLES,
} from "@claudexor/schema";
import { CLAUDEXOR_VERSION } from "@claudexor/util";
import { DaemonTransportError } from "@claudexor/daemon";

// Keep the same error classes as the retained daemon-run mock across CLI reloads.
vi.mock("./cli-problem.js", async (original) => original());
const live = await vi.importActual<typeof import("./live.js")>("./live.js");

const mocks = vi.hoisted(() => ({
  ensureDaemon: vi.fn(),
  controlApiFetch: vi.fn(),
  followRun: vi.fn(),
  exit: vi.fn(),
  question: vi.fn(),
}));

vi.mock("node:readline/promises", async (original) => ({
  ...(await original<typeof import("node:readline/promises")>()),
  createInterface: () => ({ question: mocks.question, close() {} }),
}));

vi.mock("./daemon-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./daemon-run.js")>()),
  ensureDaemon: mocks.ensureDaemon,
  connectDaemonIfRunning: mocks.ensureDaemon,
}));

vi.mock("./live.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./live.js")>()),
  controlApiFetch: mocks.controlApiFetch,
  followRun: mocks.followRun,
}));

// A test worker's event loop never empties, so the exit code is read here.
vi.mock("./cli-io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cli-io.js")>()),
  exitAfterOutputFlush: mocks.exit,
}));

// Each case imports and runs the CLI module graph.
vi.setConfig({ testTimeout: 120_000 });

const STORE = "22222222-2222-4222-8222-222222222222";
const GROUP = "11111111-1111-4111-8111-111111111111";
const addr = { baseUrl: "http://127.0.0.1:1", token: "fixture-only" };
const bound = { jobId: "job-r", runId: "run-r", runDir: "/fixture/run-r" };

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const mock of Object.values(mocks)) mock.mockReset();
});

/** The run detail answers 200, then its body stops partway, as when the connection drops. */
function cutOffDetail(): Response {
  let sent = false;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new TypeError("terminated"));
          return;
        }
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"summary":{"runId":"run-r","state":'));
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function cli(argv: string[]) {
  const priorArgv = process.argv;
  let stdout = "";
  let stderr = "";
  const capture =
    (append: (chunk: string) => void) =>
    (...args: unknown[]) => {
      append(String(args[0] ?? ""));
      (args.find((arg) => typeof arg === "function") as (() => void) | undefined)?.();
      return true;
    };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(
    capture((chunk) => {
      stdout += chunk;
    }) as never,
  );
  const err = vi.spyOn(process.stderr, "write").mockImplementation(
    capture((chunk) => {
      stderr += chunk;
    }) as never,
  );
  process.argv = [process.execPath, "claudexor", ...argv];
  try {
    await import("./cli.js");
    await vi.waitFor(() => expect(mocks.exit).toHaveBeenCalled(), { timeout: 60_000 });
  } finally {
    process.argv = priorArgv;
    out.mockRestore();
    err.mockRestore();
  }
  return { code: mocks.exit.mock.calls[0]?.[0], stdout, stderr };
}

const CASES: Array<{
  name: string;
  output: "--json" | "--json-stream";
  flags: string[];
  receipt: Record<string, string>;
}> = [
  { name: "its store", output: "--json", flags: [], receipt: { storeId: STORE } },
  { name: "its store", output: "--json-stream", flags: [], receipt: { storeId: STORE } },
  {
    name: "its group and store",
    output: "--json",
    flags: ["--task-group-id", GROUP],
    receipt: { taskGroupId: GROUP, storeId: STORE },
  },
  // A daemon that names no store: nothing is claimed for it.
  { name: "no store", output: "--json", flags: [], receipt: {} },
];

const data = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
const queued = () => Response.json({ jobId: bound.jobId, storeId: STORE }, { status: 202 });
async function streamCli(
  output: string,
  status: ReturnType<typeof vi.fn>,
  event = "",
  {
    jobId = bound.jobId,
    admission,
    detail,
  }: { jobId?: string; admission?: Response; detail?: unknown } = {},
) {
  mocks.ensureDaemon.mockImplementation(async () => ({
    client: { status },
    addr,
    engine: await live.handshakeControlApi(addr),
  }));
  mocks.followRun.mockImplementation(live.followRun);
  mocks.controlApiFetch.mockImplementation(live.controlApiFetch);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method ?? "GET"} ${path}`);
    if (path === "/v2/handshake")
      return Response.json({
        protocolMajor: 3,
        compatible: true,
        operationsPath: "/v2/operations",
        engine: { version: CLAUDEXOR_VERSION, sha: "unknown", entry: "fixture" },
      });
    if (path === "/v2/operations")
      return Response.json({
        ...OPERATION_CATALOG,
        operations: OPERATION_CATALOG.operations.filter((op) => op.path !== "/v2/account-credits"),
      });
    if (path === "/v2/projects") return Response.json({});
    if (path === "/v2/runs")
      return admission ?? Response.json({ ...bound, jobId, storeId: STORE }, { status: 202 });
    if (path === "/v2/runs/run-r/events") return new Response(event + "event: end\ndata: {}\n\n");
    if (path === "/v2/runs/other/events") return new Response("event: end\ndata: {}\n\n");
    if (path === "/v2/runs/run-r")
      return detail ? Response.json(detail) : new Response(null, { status: 404 });
    throw new Error(`Unexpected request to ${path}`);
  });
  const result = await cli(
    output === "follow"
      ? ["follow", bound.runId, "--json"]
      : ["ask", "Say hello.", ...(output === "human" ? [] : [output])],
  );
  return { result, requests };
}

describe("CLI machine output after the daemon accepted a run", () => {
  const applyEligibility = { eligible: true, state: "ok", reason: null, requiredAction: null };
  const question = { id: "color", kind: "text", prompt: "Color?", options: [] };

  // Count admissions and detail reads independently, including follow-up plan turns.
  function mockTurns(detail: (turn: number, repeated: boolean) => unknown, interrupt = false) {
    vi.spyOn(process, "stdin", "get").mockReturnValue({ isTTY: true } as typeof process.stdin);
    mocks.question.mockResolvedValue("Blue");
    const calls = { posts: 0, reads: [] as string[] };
    const status = async (id: string) => ({
      id,
      state: calls.posts === 2 && interrupt ? "interrupted" : "succeeded",
    });
    mocks.ensureDaemon.mockResolvedValue({ client: { status }, addr });
    mocks.followRun.mockResolvedValue({ status: "succeeded" });
    mocks.controlApiFetch.mockImplementation(async (_, path, init) => {
      if (path === "/operations") return Response.json({ protocolMajor: 3, operations: [] });
      if (path === "/projects") return Response.json({});
      if (init?.method === "POST" && (path === "/runs" || path === "/threads/t/turns")) {
        const n = ++calls.posts;
        return Response.json({ jobId: `j-${n}`, runId: `r-${n}`, runDir: "/fixture" });
      }
      if (path !== `/runs/r-${calls.posts}`) throw Error(path);
      const body = detail(calls.posts, calls.reads.includes(path));
      calls.reads.push(path);
      return body ? Response.json(body) : new Response(null, { status: 404 });
    });
    return calls;
  }

  it.each(["ready", "missing", "council", "follow-up", "failed follow-up"])(
    "uses one checked plan snapshot per turn (%s)",
    async (scenario) => {
      const turns = scenario.endsWith("follow-up") ? 2 : 1;
      const conflict = scenario === "failed follow-up";
      const calls = mockTurns((n, changed) => {
        if (!changed && scenario === "missing") return null;
        const state = conflict && n === 2 ? "failed" : "succeeded";
        const open = n < turns || (n === turns && (changed || conflict));
        const outcomeFacts = { lifecycle: state, ...(changed && { unknownField: true }) };
        return {
          summary: { jobId: `j-${n}`, runId: `r-${n}`, state, outcomeFacts },
          runFacts: null,
          planReadiness: { state: open ? "needs_answers" : "ready", questionCount: open ? 1 : 0 },
          planQuestions: open
            ? [{ ...question, prompt: changed ? "Later?" : question.prompt }]
            : [],
        };
      });
      const flags = scenario === "council" ? ["--council"] : [];
      const result = await cli(["plan", "Choose", "--thread", "t", ...flags]);
      expect.soft(result.code).toBe(conflict ? 1 : 0);
      expect.soft(calls.posts).toBe(turns);
      expect.soft(mocks.question).toHaveBeenCalledTimes(turns - 1);
      expect.soft(calls.reads).toEqual(turns === 1 ? ["/runs/r-1"] : ["/runs/r-1", "/runs/r-2"]);
      expect(result.stdout).not.toContain("Later?");
      if (conflict) expect(result.stderr).toContain("claudexor follow r-2");
    },
  );

  const formats = ["human", "--json", "--json-stream"];
  const terminals = [...TERMINAL_LIFECYCLES];
  const states = [...terminals, "running", "queued"];
  it.each(
    formats.flatMap((output) =>
      terminals.flatMap((socket) => states.map((state) => ({ output, socket, state }))),
    ),
  )(
    "projects terminals in $output (socket $socket, detail $state)",
    async ({ output, socket, state }) => {
      const active = state === "running" || state === "queued";
      const code = (active ? socket : state) === "succeeded" ? 0 : 1;
      const status = async () => ({ ...bound, id: bound.jobId, state: socket });
      mocks.ensureDaemon.mockResolvedValue({ client: { status }, addr });
      mocks.followRun.mockResolvedValue({ status: socket });
      mocks.controlApiFetch.mockImplementation(async (_, path) => {
        if (path === "/operations") return Response.json({ protocolMajor: 3, operations: [] });
        if (path === "/projects") return Response.json({});
        if (path === "/runs") return Response.json({ ...bound, storeId: STORE });
        if (path !== "/runs/run-r") throw Error(path);
        return Response.json({
          summary: { ...bound, state, outcomeFacts: active ? null : { lifecycle: state } },
          outcomeBanner: state === "failed" ? "Failed" : "Done",
          runFacts: null,
          applyEligibility,
        });
      });
      const result = await cli(["agent", "Edit", ...(output === "human" ? [] : [output])]);
      expect(result.code).toBe(code);
      const conflict = socket !== state;
      if (conflict) expect(result.stdout).not.toContain("apply with");
      if (output === "human") {
        expect(result.stdout).toContain(`run run-r [${socket}]`);
        if (active) expect(result.stdout).toContain(`artifacts: ${bound.runDir}`);
        if (socket === "succeeded" && conflict && !active)
          expect(result.stderr).toContain("claudexor follow run-r");
        if (!conflict && !code)
          expect(result.stdout).toContain("apply with: claudexor apply run-r");
      } else {
        const text = output === "--json" ? result.stdout : result.stdout.trim().split("\n").at(-1)!;
        const final = JSON.parse(text);
        expect(final).toMatchObject({
          jobId: bound.jobId,
          runId: bound.runId,
          storeId: STORE,
          status: socket,
          ...(output === "--json-stream" && { frame: "run.terminal" }),
        });
        if (conflict) {
          expect(final).not.toHaveProperty("applyEligibility");
          expect(final).not.toHaveProperty("outcomeBanner");
          if (active) expect(final).not.toHaveProperty("code");
          else if (socket === "succeeded")
            expect(final).toMatchObject({ ok: false, retryable: false });
        } else if (!code) expect(final.applyEligibility.eligible).toBe(true);
      }
    },
  );

  it.each([
    ["succeeded", "run-r", "failed", 1],
    ["succeeded", "other", "failed", 1],
    ["cancelled", "run-r", "succeeded", 0],
    ["failed", "other", "succeeded", 1],
  ] as const)(
    "checks detail after socket loss (stream %s, detail %s %s, exit %i)",
    async (lifecycle, runId, state, code) => {
      const status = vi.fn().mockResolvedValueOnce({ ...bound, id: bound.jobId, state: "running" });
      status.mockRejectedValue(new DaemonTransportError("status", "timeout"));
      const event = { type: "run.completed", run_id: bound.runId, payload: { lifecycle } };
      const summary = { jobId: bound.jobId, runId, state, outcomeFacts: { lifecycle: state } };
      const detail = { summary, runFacts: null };
      const { result } = await streamCli("--json-stream", status, data(event), { detail });
      expect(result.code).toBe(code);
      const final = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect(final).toMatchObject({ runId: bound.runId, jobId: bound.jobId, status: lifecycle });
      if (runId !== bound.runId || (lifecycle === "succeeded" && code))
        expect(final).toMatchObject({ ok: false, code: "invalid_service_response" });
    },
  );

  const conflicts = ["failed", "succeeded", "foreign run", "foreign task", "active"];
  it.each(formats.flatMap((output) => conflicts.map((conflict) => ({ output, conflict }))))(
    "rejects a contradictory terminal receipt in $output ($conflict)",
    async ({ output, conflict }) => {
      const facts = RunOutcomeFacts.parse(
        conflict === "failed"
          ? { lifecycle: "failed", reason: "harness_failed" }
          : { lifecycle: "succeeded" },
      );
      const runFacts = validateRunFactsInvariants({
        schema_version: SCHEMA_VERSION,
        run_id: conflict === "foreign run" ? "other" : bound.runId,
        task_id: conflict === "foreign task" ? "other" : "task-r",
        mode: "ask",
        outcome: facts,
        deliverable: { present: false, kind: null, path: null },
        participants: { planners: 0 },
        gates: {
          configured: false,
          required: 0,
          total: 0,
          executed: false,
          state: "not_configured",
        },
        review: { state: "not_run", blockers: 0 },
        apply: {},
        required_actions: requiredActionsFor(facts, false),
        generated_at: "2026-07-26T12:00:00.000Z",
      });
      const status = vi.fn().mockResolvedValue({
        ...bound,
        id: bound.jobId,
        state: conflict === "succeeded" ? "failed" : "succeeded",
      });
      const summary =
        conflict === "active"
          ? { state: "queued", outcomeFacts: null }
          : { state: facts.lifecycle, outcomeFacts: facts };
      const detail = {
        summary: { ...bound, taskId: "task-r", ...summary },
        runFacts,
        applyEligibility,
      };
      const { result } = await streamCli(output, status, "", { detail });
      expect(result.code).toBe(1);
      expect(result.stdout + result.stderr).toContain("claudexor follow run-r");
      expect(result.stdout).not.toMatch(/apply with|applyEligibility/);
    },
  );

  it.each(["needs_input", "incomplete"])(
    "keeps the HTTP %s veto across a status conflict",
    async (state) => {
      const status = vi.fn().mockResolvedValue({ ...bound, id: bound.jobId, state: "failed" });
      const outcomeFacts = { lifecycle: "succeeded", work_state: { state, source: "validated" } };
      const detail = {
        summary: { ...bound, state: "succeeded", outcomeFacts },
        applyEligibility,
      };
      const { result } = await streamCli("--json", status, "", { detail });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout)).not.toHaveProperty("applyEligibility");
    },
  );

  it.each([
    ["runId", 1],
    ["jobId", 1],
    ["foreign active", 1],
    ["outcomeFacts", 1],
    ["foreign answer", 2],
    ["interrupted", 2],
    ["reverse conflict", 2],
    ["active answer", 2],
  ] as const)("stops the plan before acting on %s", async (scenario, turn) => {
    const interrupted = scenario === "interrupted" || scenario === "reverse conflict";
    const calls = mockTurns((n) => {
      const suspect = n === turn;
      const active = suspect && (scenario === "active answer" || scenario === "foreign active");
      const state = suspect && scenario === "interrupted" ? "interrupted" : "succeeded";
      const lifecycle = scenario === "outcomeFacts" ? "failed" : state;
      const foreign = scenario === "runId" || scenario.startsWith("foreign");
      return {
        summary: {
          runId: suspect && foreign ? "other" : `r-${n}`,
          jobId: suspect && scenario === "jobId" ? "other" : `j-${n}`,
          state: active ? "running" : state,
          outcomeFacts: active ? null : { lifecycle },
        },
        ...(suspect && {
          council: { requested: 2, drafted: 2, mergedBy: "untrusted" },
          applyEligibility,
        }),
        planReadiness: { state: "needs_answers", questionCount: 1 },
        planQuestions:
          n <= turn ? [{ ...question, prompt: suspect ? "Untrusted?" : question.prompt }] : [],
      };
    }, interrupted);
    const result = await cli(["plan", "Choose", "--thread", "t", "--council"]);
    expect.soft(calls.posts).toBe(turn);
    expect.soft(mocks.question).toHaveBeenCalledTimes(turn - 1);
    expect.soft(result.stdout).not.toMatch(/untrusted|apply with/i);
    const success = scenario === "reverse conflict" || scenario === "active answer";
    expect.soft(result.code).toBe(success ? 0 : 1);
    if (!interrupted && !success) expect(result.stderr).toContain(`claudexor follow r-${turn}`);
  });

  it("prints the run ID before opening the text stream", async () => {
    mockTurns(() => null);
    mocks.followRun.mockImplementation(async () => {
      process.stdout.write("first event\n");
      return { status: "succeeded" };
    });
    const result = await cli(["ask", "Say hello."]);
    expect(result.stdout.split("first event")[0]).toContain("r-1");
    expect(result.stdout).toContain("first event");
  });

  it.each([
    ["agent", 1],
    ["plan", 1],
    ["plan", 2],
    ["plan", 0],
  ] as const)("checks %s detail before acting (invalid turn %i)", async (mode, invalid) => {
    const calls = mockTurns((n) => {
      const open = mode === "plan" && n <= (invalid || 1);
      const state = n === invalid ? "future" : open ? "needs_input" : "completed";
      const outcomeFacts = { lifecycle: "succeeded", work_state: { state, source: "validated" } };
      return {
        summary: { jobId: `j-${n}`, runId: `r-${n}`, state: "succeeded", outcomeFacts },
        ...(mode === "agent" && { applyEligibility }),
        ...(open && {
          planReadiness: { state: "needs_answers", questionCount: 1 },
          planQuestions: [question],
        }),
      };
    });
    const result = await cli([
      mode,
      "Choose a color",
      ...(mode === "plan" ? ["--thread", "t"] : []),
    ]);
    expect.soft(result.code).toBe(invalid ? 1 : 0);
    expect.soft(calls.posts).toBe(invalid || 2);
    expect.soft(mocks.question).toHaveBeenCalledTimes((invalid || 2) - 1);
    expect.soft(result.stdout).not.toContain("apply with");
    if (invalid) {
      expect.soft(result.stderr).toContain("run detail endpoint returned an invalid response");
      expect(result.stderr).toContain(`claudexor follow r-${invalid}`);
    } else expect(result.stdout).toContain("run r-2 [succeeded]");
  });

  it.each([{ review: "blocked" }, { checks: "failed" }])(
    "keeps detail decision %j with the socket work state",
    async (decision) => {
      const lifecycle = "succeeded";
      const work_state = { state: "completed", source: "validated" };
      const status = vi.fn().mockResolvedValue({
        ...bound,
        id: bound.jobId,
        state: lifecycle,
        result: { facts: { lifecycle, work_state } },
      });
      const summary = { ...bound, state: lifecycle, outcomeFacts: { lifecycle, ...decision } };
      const { result } = await streamCli("--json", status, "", { detail: { summary } });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        outcomeFacts: { ...decision, work_state },
        summary: expect.stringContaining("claudexor decision run-r"),
      });
    },
  );

  it("rejects a running follow payload with extended success facts", async () => {
    const payload = { lifecycle: "running", facts: { lifecycle: "succeeded", newer: true } };
    const event = { run_id: bound.runId, type: "run.completed", payload };
    const { result, requests } = await streamCli(
      "follow",
      vi.fn(),
      data({ type: "run.created" }) + data(event),
    );
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("damaged event frame");
    expect(JSON.parse(result.stdout)).toEqual({ type: "run.created" });
    expect(requests.filter((r) => r.endsWith("/events"))).toHaveLength(1);
  });

  it.each([
    ["--json-stream", "needs_input", "timeout"],
    ["--json-stream", "needs_input", "repeat"],
    ["--json-stream", "incomplete", "final only"],
    ["human", "incomplete", "timeout"],
    ["--json", "needs_input", "single"],
    ["--json-stream", "needs_input", "binding"],
  ])("keeps terminal status facts in %s (%s, %s)", async (output, state, read) => {
    const facts = { lifecycle: "succeeded", work_state: { state, source: "validated" } };
    const terminal = {
      ...bound,
      id: bound.jobId,
      state: facts.lifecycle,
      result: {
        runId: bound.runId,
        lifecycle: facts.lifecycle,
        facts,
      },
    };
    const status = vi
      .fn()
      .mockResolvedValueOnce(read === "final only" ? { state: "running" } : terminal);
    if (read === "timeout" || read === "binding")
      status.mockRejectedValue(new DaemonTransportError("status", "timeout"));
    else status.mockResolvedValue(terminal);
    const admission =
      read === "binding" ? Response.json({ jobId: bound.jobId }, { status: 202 }) : undefined;
    const { result } = await streamCli(output, status, "", { admission });
    expect.soft(result.code).toBe(1);
    if (output === "human") expect(result.stderr).toContain("output may be incomplete");
    else {
      const streamed = output === "--json-stream";
      const final = JSON.parse(streamed ? result.stdout.trim().split("\n").at(-1)! : result.stdout);
      expect(final).toMatchObject({
        status: "succeeded",
        outcomeFacts: facts,
        summary: state === "needs_input" ? "Needs input" : "Incomplete",
        runFacts: null,
        ...(streamed && { frame: "run.terminal", streamIncomplete: true }),
      });
    }
  });

  it.each([
    ["--json-stream", "binding", "needs_input"],
    ["--json-stream", "final", "incomplete"],
    ["--json-stream", "stream", "needs_input"],
    ["--json", "final", "incomplete"],
    ["human", "binding", "needs_input"],
  ])("keeps work state across partial facts (%s, %s, %s)", async (output, source, state) => {
    const partial = { lifecycle: "succeeded" };
    const full = { ...partial, work_state: { state, source: "validated" } };
    const record = (from: string) => ({
      ...bound,
      id: bound.jobId,
      state: "succeeded",
      result: { runId: bound.runId, facts: from === source ? full : partial },
    });
    const status = vi.fn().mockResolvedValue(record("final"));
    if (output !== "--json") status.mockResolvedValueOnce(record("binding"));
    const payload = { ...partial, facts: source === "stream" ? full : partial };
    const event = { run_id: bound.runId, type: "run.completed", payload };
    const summary = { ...bound, state: "succeeded", outcomeFacts: partial };
    const detail = source === "stream" || output === "--json" ? { summary } : undefined;
    const { result, requests } = await streamCli(output, status, data(event), { detail });
    expect(result.code).toBe(1);
    expect(requests.filter((r) => r === "POST /v2/runs")).toHaveLength(1);
    if (output !== "human") {
      const text = output === "--json" ? result.stdout : result.stdout.trim().split("\n").at(-1)!;
      expect(JSON.parse(text)).toMatchObject({ outcomeFacts: full });
    }
  });

  it.each(["follow", "--json-stream"])(
    "keeps bound events line-delimited when facts fail validation (%s)",
    async (output) => {
      const lifecycle = "succeeded";
      const payload = { lifecycle, facts: { lifecycle, work_state: { state: "future" } } };
      const event = { run_id: bound.runId, type: "run.completed", payload };
      const created = { type: "run.created", seq: 1 };
      const status = vi.fn().mockResolvedValue({ ...bound, id: bound.jobId, state: lifecycle });
      const { result, requests } = await streamCli(output, status, data(created) + data(event));
      expect(result.code).toBe(0);
      expect(requests.filter((r) => r.endsWith("/events"))).toHaveLength(1);
      const frames = result.stdout
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      if (output === "follow") return expect(frames).toEqual([created, event]);
      expect(frames).toEqual([
        expect.objectContaining({ frame: "run.started" }),
        created,
        event,
        expect.objectContaining({ frame: "run.terminal", status: lifecycle, ...bound }),
      ]);
      expect(frames.at(-1)).not.toHaveProperty("outcomeFacts");
    },
  );

  it.each(["binding", "stream", "detail"])("only trusts strict facts from %s", async (source) => {
    const lifecycle = "succeeded";
    const facts = {
      lifecycle,
      newer: true,
      work_state: { state: "needs_input", source: "validated" },
    };
    const status = vi.fn().mockResolvedValue({
      ...bound,
      id: bound.jobId,
      state: lifecycle,
      result: source === "binding" ? { facts } : {},
    });
    const event = { run_id: bound.runId, type: "run.completed", payload: { lifecycle, facts } };
    const stream = source === "stream";
    const output = stream ? "--json-stream" : "--json";
    const detail =
      source === "detail"
        ? { summary: { ...bound, state: lifecycle, outcomeFacts: facts } }
        : undefined;
    const { result, requests } = await streamCli(output, status, stream ? data(event) : "", {
      admission: queued(),
      detail,
    });
    expect(requests.filter((r) => r === "POST /v2/runs")).toHaveLength(1);
    const final = JSON.parse(stream ? result.stdout.trim().split("\n").at(-1)! : result.stdout);
    expect(final).not.toHaveProperty("outcomeFacts");
    expect(final).toMatchObject({
      status: lifecycle,
      jobId: bound.jobId,
      runId: bound.runId,
      storeId: STORE,
    });
    if (source === "detail") {
      expect(result.code).toBe(1);
      expect(final).toMatchObject({
        ok: false,
        code: "invalid_service_response",
        retryable: false,
        context: { jobId: bound.jobId, runId: bound.runId, storeId: STORE },
      });
    } else {
      expect(result.code).toBe(0);
      expect(final.ok).not.toBe(false);
    }
  });

  it("still rejects a malformed immutable receipt beside valid outcome facts", async () => {
    const summary = {
      ...bound,
      state: "succeeded",
      outcomeFacts: { lifecycle: "succeeded" },
    };
    const status = vi.fn().mockResolvedValue({ ...bound, id: bound.jobId, state: summary.state });
    const detail = { summary, runFacts: { bad: true } };
    const { result } = await streamCli("--json", status, "", { detail });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      code: "invalid_service_response",
    });
  });

  it.each(["running", "succeeded"])("rejects a foreign job before binding (%s)", async (state) => {
    const status = vi
      .fn()
      .mockResolvedValue({ id: "foreign", runId: "other", runDir: "/other", state });
    const { result, requests } = await streamCli("--json-stream", status, "", {
      admission: queued(),
    });
    expect(requests).not.toContain("GET /v2/runs/other/events");
    expect(result.stdout).not.toContain("other");
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      retryable: false,
      context: { jobId: bound.jobId, storeId: STORE },
    });
    expect(requests.filter((r) => r === "POST /v2/runs")).toHaveLength(1);
    expect(status).toHaveBeenCalledOnce();
  });

  it.each(["job", "run", "result", "lifecycle", "invalid"])(
    "discards mismatched status facts (%s)",
    async (wrong) => {
      const status = vi.fn().mockResolvedValue({
        ...bound,
        id: wrong === "job" ? "other" : bound.jobId,
        runId: wrong === "run" ? "other" : bound.runId,
        state: "succeeded",
        result: {
          runId: wrong === "result" ? "other" : bound.runId,
          lifecycle: "succeeded",
          facts: {
            lifecycle: wrong === "lifecycle" ? "failed" : "succeeded",
            work_state: {
              state: wrong === "invalid" ? "invalid" : "needs_input",
              source: "validated",
            },
          },
        },
      });
      const { result } = await streamCli("--json", status);
      expect(result.code).toBe(wrong === "job" || wrong === "run" ? 1 : 0);
      if (wrong === "invalid")
        expect(JSON.parse(result.stdout)).toMatchObject({
          jobId: bound.jobId,
          runId: bound.runId,
          status: "succeeded",
        });
      expect(JSON.parse(result.stdout)).not.toHaveProperty("outcomeFacts");
    },
  );

  it.each(["queued", "refused"])(
    "names a terminal job without a run directory (%s)",
    async (mode) => {
      const jobId = "job-early";
      const status = vi.fn().mockResolvedValue({ id: jobId, state: "failed", error: "bad input" });
      const response =
        mode === "queued"
          ? Response.json({ jobId }, { status: 202 })
          : Response.json(
              {
                code: "invalid_request",
                message: "bad input",
                requiredActions: ["Check the project."],
                retryable: false,
                context: { jobId, state: "failed" },
              },
              { status: 422 },
            );
      const { result } = await streamCli("human", status, "", { jobId, admission: response });
      expect(result.code).not.toBe(0);
      const text = result.stdout + result.stderr;
      expect(text).toContain(jobId);
      expect(text).toContain("bad input");
      expect(text).not.toMatch(/claudexor (inspect|follow)/);
      if (mode === "refused") expect(result.stderr).toContain("Check the project.");
    },
  );

  it.each(["malformed", "parse", "gap"])(
    "marks incomplete stream output only for damaged frames (%s)",
    async (kind) => {
      const event =
        'data: {"seq":1,"type":"run.created"}\n\n' +
        (kind === "malformed"
          ? "event: malformed\ndata: {}\n\n"
          : kind === "parse"
            ? "data: {\n\n"
            : "") +
        'data: {"seq":4,"run_id":"run-r","type":"run.completed","payload":{"lifecycle":"succeeded"}}\n\n';
      const { result } = await streamCli(
        "--json-stream",
        vi.fn().mockResolvedValue({ state: "running" }),
        event,
      );
      expect(result.code).toBe(0);
      const final = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect(final.status).toBe("succeeded");
      expect(final.streamIncomplete).toBe(kind === "gap" ? undefined : true);
    },
  );

  it.each(["human", "--json-stream"])(
    "keeps the accepted handle after losing observation (%s)",
    async (output) => {
      const status = vi
        .fn()
        .mockResolvedValueOnce({ state: "running" })
        .mockRejectedValue(new DaemonTransportError("status", "timeout"));
      const { result, requests } = await streamCli(output, status);
      expect(result.code).toBe(1);
      expect(requests).toEqual([
        "POST /v2/handshake",
        "GET /v2/operations",
        "POST /v2/projects",
        "POST /v2/runs",
        "GET /v2/runs/run-r/events",
      ]);
      expect(status.mock.calls, JSON.stringify(result)).toEqual([["job-r"], ["job-r"]]);
      const hint = "claudexor follow run-r";
      if (output === "human") {
        expect(result.stderr).toContain(hint);
        expect(result.stderr).not.toContain("rerun");
      } else {
        const lines = result.stdout
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        expect(lines).toEqual([
          expect.objectContaining({ frame: "run.started", ...bound }),
          expect.objectContaining({
            ok: false,
            code: "daemon_busy",
            retryable: false,
            jobId: "job-r",
            runId: "run-r",
            storeId: STORE,
            message: expect.stringContaining(hint),
          }),
        ]);
      }
    },
  );
  it.each([
    ["human", "timeout"],
    ["--json-stream", "timeout"],
    ["--json-stream", "running"],
    ["--json-stream", "no-job"],
    ["--json-stream", "needs_input"],
    ["human", "incomplete"],
    ["--json-stream", "failed"],
    ["human", "lost"],
    ["--json-stream", "lost"],
  ])("keeps the confirmed terminal for %s with %s", async (output, scenario) => {
    const status = vi.fn().mockResolvedValueOnce({ state: "running" });
    const lost = scenario === "lost";
    if (lost || scenario === "running")
      status.mockResolvedValue({ state: lost ? "succeeded" : "running" });
    else status.mockRejectedValue(new DaemonTransportError("status", "timeout"));
    const lifecycle = scenario === "failed" ? "failed" : "succeeded";
    const facts =
      scenario === "needs_input" || scenario === "incomplete"
        ? { lifecycle, work_state: { state: scenario, source: "validated" } }
        : undefined;
    const type = lifecycle === "failed" ? "run.failed" : "run.completed";
    const event = { seq: 1, run_id: bound.runId, type, payload: { lifecycle, facts } };
    const { result, requests } = await streamCli(
      output,
      status,
      lost ? "" : `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`,
      { jobId: scenario === "no-job" ? "" : bound.jobId },
    );
    expect(requests.filter((r) => r === "POST /v2/runs")).toHaveLength(1);
    expect(result.code).toBe(facts || scenario === "failed" ? 1 : 0);
    if (output === "human") {
      expect(result.stdout).toContain("run run-r [succeeded]");
      if (lost) expect(result.stderr).toContain("output may be incomplete");
      else expect(result.stderr).toBe("");
    } else {
      const frames = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(frames.filter((f) => f.frame === "run.terminal")).toEqual([
        expect.objectContaining({ status: lifecycle, runId: bound.runId }),
      ]);
      expect(frames.at(-1).frame).toBe("run.terminal");
      expect(frames.at(-1).streamIncomplete).toBe(lost ? true : undefined);
      if (facts) expect(frames.at(-1).outcomeFacts).toMatchObject(facts);
    }
    if (scenario === "no-job") expect(status).not.toHaveBeenCalled();
  });
  it.each([
    ["other", "foreign", "failed", "failed", true],
    ["run-r", "conflict", "failed", "failed", false],
    ["run-r", "binding", "failed", "failed", false],
    ["run-r", "stale", "running", "succeeded", false],
    ["run-r", "wrong job", "failed", "succeeded", false],
    ["run-r", "inconsistent facts", "failed", "failed", true],
    [undefined, "missing id", "failed", "failed", true],
  ] as const)(
    "checks streamed completion against the accepted job (%s, %s)",
    async (run_id, kind, state, expected, damaged) => {
      const record = { ...bound, id: kind === "wrong job" ? "different" : bound.jobId, state };
      const status = vi.fn();
      if (kind === "binding")
        status.mockResolvedValueOnce(record).mockRejectedValue(new Error("gone"));
      else status.mockResolvedValueOnce({ state: "running" }).mockResolvedValue(record);
      const payload = {
        lifecycle: "succeeded",
        ...(kind === "inconsistent facts" && { facts: { lifecycle: "failed" } }),
      };
      const event = { run_id, type: "run.completed", payload };
      const { result } = await streamCli("--json-stream", status, data(event));
      const final = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect.soft(result.code).toBe(expected === "failed" ? 1 : 0);
      expect.soft(final.status).toBe(expected);
      expect(!!final.streamIncomplete).toBe(damaged);
    },
  );

  it("ignores a foreign success before the real terminal even if the socket is gone", async () => {
    const status = vi
      .fn()
      .mockResolvedValueOnce({ state: "running" })
      .mockRejectedValue(new Error("gone"));
    const { result } = await streamCli(
      "human",
      status,
      'data: {"run_id":"other","type":"run.completed","payload":{"lifecycle":"succeeded"}}\n\n' +
        'data: {"run_id":"run-r","type":"run.failed","payload":{"lifecycle":"failed"}}\n\n',
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("run run-r [failed]");
    expect(result.stderr).toContain("output may be incomplete");
  });
  it.each(CASES)(
    "$output keeps the accepted job and $name when the run detail body is cut off",
    async ({ output, flags, receipt }) => {
      vi.stubEnv("CLAUDEXOR_DAEMON_OWNER", "standalone");
      const requests: string[] = [];
      let storeHeader: string | null = null;
      const facts = {
        lifecycle: "succeeded",
        work_state: { state: "needs_input", source: "validated" },
      };
      mocks.ensureDaemon.mockResolvedValue({
        client: {
          status: vi.fn(async () => ({
            id: "job-r",
            ...bound,
            state: "succeeded",
            result: { facts },
          })),
        },
        addr,
      });
      mocks.followRun.mockResolvedValue({ status: "succeeded" });
      mocks.controlApiFetch.mockImplementation(
        async (_addr: unknown, path: string, init: RequestInit = {}) => {
          const method = init.method ?? "GET";
          requests.push(`${method} ${path}`);
          if (method === "GET" && path === "/operations") {
            return Response.json({
              ...OPERATION_CATALOG,
              operations: OPERATION_CATALOG.operations.filter(
                (op) => op.path !== "/v2/account-credits",
              ),
            });
          }
          if (method === "POST" && path === "/projects") return Response.json({});
          if (method === "POST" && path === "/runs") {
            expect(JSON.parse(String(init.body))).not.toHaveProperty("creditApproval");
            storeHeader = new Headers(init.headers).get(CONTROL_STORE_IDENTITY_HEADER);
            return Response.json({ ...bound, ...receipt });
          }
          if (method === "GET" && path === "/runs/run-r") return cutOffDetail();
          throw new Error(`unexpected control request: ${method} ${path}`);
        },
      );

      const result = await cli(["ask", "Say hello.", output, ...flags]);

      const check = "Check the accepted work with `claudexor follow run-r`. Do not start it again.";
      const message = `claudexor: ${check} run detail endpoint returned malformed JSON`;
      expect(result.stdout.endsWith("\n")).toBe(true);
      const lines = result.stdout.slice(0, -1).split("\n");
      const envelope: unknown = JSON.parse(
        output === "--json" ? result.stdout : lines[lines.length - 1]!,
      );
      expect(envelope).toEqual({
        runId: "run-r",
        jobId: "job-r",
        ...receipt,
        ok: false,
        exitCode: 1,
        code: "invalid_service_response",
        message,
        error: message,
        retryable: false,
        requiredActions: [check],
        context: { runId: "run-r", jobId: "job-r", ...receipt },
        status: "succeeded",
        outcomeFacts: RunOutcomeFacts.parse(facts),
        ...(output === "--json-stream" && { frame: "run.terminal" }),
      });
      if (output === "--json-stream") {
        expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
          {
            frame: "run.started",
            ...receipt,
            runId: "run-r",
            runDir: "/fixture/run-r",
            jobId: "job-r",
            mode: "ask",
          },
          envelope,
        ]);
      }
      expect(result).toMatchObject({ code: 1, stderr: "" });
      expect(storeHeader).toBe("1");
      // After discovery, one admission and one detail read; no consent read on the older API.
      expect(requests).toEqual([
        "GET /operations",
        "POST /projects",
        "POST /runs",
        "GET /runs/run-r",
      ]);
    },
  );
});
