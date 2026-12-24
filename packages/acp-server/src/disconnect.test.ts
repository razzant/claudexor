import { createInterface } from "node:readline";
import type {
  ControlResource,
  ControlStartLookupResponse,
  ControlUploadStatus,
} from "@claudexor/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveWithScriptedDaemon } from "../test-support/scripted-daemon.js";

/**
 * A client that goes away has cancelled nothing, and what it cancelled before still stops (#822).
 *
 * The client is raw JSON-RPC lines, so one write can carry a cancel and the end of the pipe.
 */
const THREAD = "thread-1";
const RUN = "run-1";
const PROMPT_ID = 2;
const READ_THREAD = `GET /threads/${THREAD}`;
const SEND_TURN = `POST /threads/${THREAD}/turns`;
const LOOKUP = `${SEND_TURN}/lookup`;
const CONTROL = `POST /runs/${RUN}/control`;
const CONTROL_JOB = "POST /runs/job-1/control";
const STATUS = "status job-1";
const CREATE_UPLOAD = "POST /uploads";
const sendBytes = (n: number) => `PUT /uploads/upload-${n}/bytes`;
const finalize = (n: number) => `POST /uploads/upload-${n}/finalize`;
const remove = (n: number) => `DELETE /uploads/upload-${n}`;
const WAIT = { timeout: 10_000, interval: 10 };

const CANCEL = { method: "session/cancel", params: { sessionId: THREAD } };
const CLOSE = { id: 3, method: "session/close", params: { sessionId: THREAD } };
const CANCEL_REQUEST = { method: "$/cancel_request", params: { requestId: PROMPT_ID } };
const EXPLICIT_CANCELS = [
  { last: CANCEL, reason: "user_cancelled" },
  { last: CLOSE, reason: "host_cancelled" },
  { last: CANCEL_REQUEST, reason: "host_cancelled" },
];

/** The whole message, so that nothing the daemon said can be part of it. */
const PROMPT_FAILED = {
  message:
    "The client cancelled a prompt and left, then the prompt failed. The daemon may not have taken the cancel, so a run that has started may continue.",
};

/** What the daemon knows of a turn whose receipt is still out. */
const NOT_FOUND: ControlStartLookupResponse = { status: "not_found", storeId: "store-1" };
const TURN_ONLY: ControlStartLookupResponse = {
  status: "turn_only",
  storeId: "store-1",
  threadId: THREAD,
  turnId: "turn-1",
  runId: null,
  enqueueError: null,
};
const FOUND: ControlStartLookupResponse = {
  status: "found",
  storeId: "store-1",
  handle: { jobId: "job-1", runId: null, state: "queued" },
};
/** It has the job, but gives no id to stop it by. */
const NAMELESS: ControlStartLookupResponse = {
  status: "found",
  storeId: "store-1",
  handle: { jobId: "", runId: null, state: "queued" },
};

/** An async question never holds the runner, so the runner's own end stays visible. */
const QUESTION = {
  interactionId: "question-1",
  delivery: "async",
  timeoutAt: null,
  questions: [
    {
      id: "q1",
      header: null,
      question: "Ship it?",
      options: [
        { label: "Yes", description: null },
        { label: "No", description: null },
      ],
      multi_select: false,
    },
  ],
};

const line = (message: Record<string, unknown>) =>
  `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;

const toolCall = (use_id: string) => ({
  type: "harness.event",
  run_id: RUN,
  payload: { type: "tool_call", attempt_id: "a01", tool: { name: "shell", use_id } },
});

const prompt = (id: number, sessionId: string, images = 0) => ({
  id,
  method: "session/prompt",
  params: {
    sessionId,
    prompt: [
      { type: "text", text: "work" },
      ...Array.from({ length: images }, () => ({
        type: "image",
        mimeType: "image/png",
        data: "YQ==",
      })),
    ],
  },
});

function deferred<T = void>() {
  let resolve!: (value: T | Promise<T>) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

/** One answer that waits. Like fetch it gives way to an abort, unless it has `arrived` by then. */
type Hold = { request: string; nth?: number; arrived?: boolean; until: Promise<Response | void> };

const held = ({ until, arrived }: Hold, signal?: AbortSignal | null) =>
  new Promise<Response | void>((resolve, reject) => {
    void until.then(resolve, reject);
    if (!arrived) signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

/** Time for whatever would follow at once. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A handshake and one prompt on `acp serve`; the job runs until a test ends it. */
async function promptInFlight({
  job = { state: "running", runId: RUN },
  pendingInteractions = [],
  images = 0,
  hold,
  lookups = [],
  refusals = 0,
}: {
  job?: { state: string; runId?: string };
  pendingInteractions?: unknown[];
  images?: number;
  hold?: Hold;
  /** The lookup's answers in order, the last one for good; an engine without the route has none. */
  lookups?: ControlStartLookupResponse[];
  /** How many cancels the daemon refuses before it takes one. */
  refusals?: number;
} = {}) {
  const status = vi.fn(async (jobId: string) => {
    if (hold?.request === STATUS) await held(hold);
    if (!jobId) throw new Error("no such job: ");
    return job;
  });
  const cancels: Array<{ path: string; reason: string }> = [];
  const turns: Array<{ key: string | null; body: string }> = [];
  let uploads = 0;
  let feed: AbortSignal | undefined;
  let events!: ReadableStreamDefaultController<Uint8Array>;
  /** All the daemon was asked so far: its Control API first, then the states of its jobs. */
  const history = () => [...requests, ...status.mock.calls.map(([jobId]) => `status ${jobId}`)];
  const times = (request: string) => history().filter((one) => one === request).length;

  async function answer(request: string, init: RequestInit): Promise<Response> {
    if (request.startsWith(SEND_TURN))
      turns.push({
        key: new Headers(init.headers).get("idempotency-key"),
        body: String(init.body),
      });
    if (hold && request === hold.request && times(request) === (hold.nth ?? 1)) {
      const given = await held(hold, init.signal);
      if (given) return given;
    }
    if (request.endsWith("/control")) {
      if (refusals > 0) {
        refusals -= 1;
        return Response.json({}, { status: 503 });
      }
      const { control } = JSON.parse(String(init.body));
      cancels.push({ path: request.slice("POST ".length), reason: control.reason_code });
      return Response.json({ ok: true });
    }
    if (request.endsWith("/events")) {
      feed = init.signal ?? undefined;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            events = controller;
          },
        }),
      );
    }
    if (request === LOOKUP) {
      const found = lookups.length > 1 ? lookups.shift() : lookups[0];
      return found ? Response.json(found) : Response.json({}, { status: 404 });
    }
    if (request.endsWith("/turns"))
      return Response.json({ jobId: request === SEND_TURN ? "job-1" : "job-2" });
    if (request === CREATE_UPLOAD) {
      uploads += 1;
      return Response.json({
        uploadId: `upload-${uploads}`,
        state: "open",
        receivedBytes: 0,
        expectedBytes: 1,
      } satisfies ControlUploadStatus);
    }
    if (request.endsWith("/finalize"))
      return Response.json({
        resourceId: `resource-${uploads}`,
        kind: "image",
        mime: "image/png",
        name: `acp-image-${uploads + 1}`,
        sha256: JSON.parse(String(init.body)).expectedSha256,
        sizeBytes: 1,
        createdAt: "2026-12-22T00:00:00.000Z",
        deduplicated: false,
      } satisfies ControlResource);
    if (request.includes("/uploads/")) return Response.json({});
    if (request === `GET /runs/${RUN}`) return Response.json({ pendingInteractions });
    // The thread itself, read for the prompt or patched by session/close.
    return Response.json({ thread: { id: THREAD, repoRoot: "/repo" } });
  }

  const { requests, resultRead, clientToAgent, agentToClient, open, serving } =
    serveWithScriptedDaemon({ status, answer });
  const received: any[] = [];
  createInterface({ input: agentToClient }).on("line", (text) => received.push(JSON.parse(text)));
  const send = (message: Record<string, unknown>) => clientToAgent.write(line(message));
  send({ id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  await vi.waitFor(() => expect(received).toHaveLength(1), WAIT);
  send(prompt(PROMPT_ID, THREAD, images));

  return {
    job,
    status,
    requests,
    resultRead,
    history,
    turns,
    cancels,
    received,
    send,
    open,
    emit: (event: { type: string }) =>
      events.enqueue(
        new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
      ),
    /** The client's last message, if any, and the end of its pipe in one write. */
    async leave(last?: Record<string, unknown>) {
      clientToAgent.end(last && line(last));
      await serving;
    },
    asked: (request: string, nth = 1) =>
      vi.waitFor(() => expect(times(request)).toBeGreaterThanOrEqual(nth), WAIT),
    /** The next read of the job's state has begun and stays out until `end`. */
    async heldStatus() {
      const begun = deferred();
      const ended = deferred<Error | void>();
      status.mockImplementationOnce(async () => {
        begun.resolve();
        const failure = await ended.promise;
        if (failure) throw failure;
        return job;
      });
      await begun.promise;
      return { end: ended.resolve };
    },
    answeredCancelled: () =>
      vi.waitFor(
        () =>
          expect(received.at(-1)).toMatchObject({
            id: PROMPT_ID,
            result: { stopReason: "cancelled" },
          }),
        WAIT,
      ),
    /** The runner opens the run's event feed when it starts observing and aborts it when it stops. */
    observing: () => vi.waitFor(() => expect(feed?.aborted).toBe(false), WAIT),
    observerEnded: () => vi.waitFor(() => expect(feed?.aborted).toBe(true), WAIT),
  };
}

describe("claudexor acp serve: the client disconnects during a prompt", () => {
  it("leaves the run and its question alone and takes a late event quietly", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const acp = await promptInFlight({ pendingInteractions: [QUESTION] });
      await acp.observing();
      acp.emit(toolCall("call-1"));
      await vi.waitFor(() => {
        const wire = JSON.stringify(acp.received);
        expect(wire).toContain("call-1");
        expect(wire).toContain("session/request_permission");
      }, WAIT);

      // A held poll keeps the feed open, so the late event does reach the closed connection.
      const poll = await acp.heldStatus();
      await acp.leave();
      acp.emit(toolCall("call-2"));
      await settled();
      await acp.observing();
      poll.end();
      await acp.observerEnded();

      expect(acp.requests.filter((request) => !request.startsWith("GET "))).toEqual([SEND_TURN]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it.each(EXPLICIT_CANCELS)(
    "still delivers $last.method sent right before it as $reason",
    async ({ last, reason }) => {
      const acp = await promptInFlight();
      await acp.observing();
      await acp.leave(last);
      await acp.observerEnded();
      expect(acp.cancels).toEqual([{ path: `/runs/${RUN}/control`, reason }]);
    },
  );

  it("delivers that cancel by job id while no run is bound", async () => {
    const acp = await promptInFlight({ job: { state: "queued" } });
    await vi.waitFor(() => expect(acp.status).toHaveBeenCalled(), WAIT);
    await acp.leave(CANCEL);
    await vi.waitFor(() => expect(acp.cancels).toHaveLength(1), WAIT);
    expect(acp.cancels).toEqual([{ path: "/runs/job-1/control", reason: "user_cancelled" }]);
  });

  it.each([
    { job: { state: "running", runId: RUN }, path: `/runs/${RUN}/control` },
    { job: { state: "queued" }, path: "/runs/job-1/control" },
  ])("asks again when the daemon refuses that cancel at $path", async ({ job, path }) => {
    const acp = await promptInFlight({ job, refusals: 1 });
    await vi.waitFor(() => expect(acp.status).toHaveBeenCalled(), WAIT);
    await acp.leave(CANCEL);
    const writes = acp.requests.filter((request) => !request.startsWith("GET "));
    expect(writes).toEqual([SEND_TURN, `POST ${path}`, `POST ${path}`]);
    expect(acp.cancels).toEqual([{ path, reason: "user_cancelled" }]);
  });

  it("asks no more once the run is over", async () => {
    const acp = await promptInFlight({ refusals: Infinity });
    await acp.observing();
    const left = acp.leave(CANCEL);
    await acp.asked(CONTROL, 2);
    acp.emit({ type: "end" });
    acp.job.state = "cancelled";
    await left;
    expect(acp.cancels).toEqual([]);
    expect(acp.resultRead).not.toHaveBeenCalled();
  });

  it("ends with an error when that prompt fails before the daemon takes the cancel", async () => {
    const acp = await promptInFlight({ refusals: Infinity });
    await acp.observing();
    const left = acp.leave(CANCEL);
    await acp.asked(CONTROL);
    acp.status.mockRejectedValue(new Error("daemon unreachable"));
    await expect(left).rejects.toMatchObject(PROMPT_FAILED);
    expect(acp.cancels).toEqual([]);
  });

  it("delivers a cancel that comes while the job's state is being read", async () => {
    const acp = await promptInFlight();
    await acp.observing();
    const poll = await acp.heldStatus();
    const left = acp.leave(CANCEL);
    await settled();
    expect(acp.cancels).toEqual([]);
    poll.end();
    await left;
    expect(acp.cancels).toEqual([{ path: `/runs/${RUN}/control`, reason: "user_cancelled" }]);
  });

  it("ends with that error when the read fails instead", async () => {
    const acp = await promptInFlight();
    await acp.observing();
    const poll = await acp.heldStatus();
    const left = acp.leave(CANCEL);
    await settled();
    poll.end(new Error("daemon RPC timeout (claudexor.status)"));
    await expect(left).rejects.toMatchObject(PROMPT_FAILED);
    expect(acp.cancels).toEqual([]);
  });

  it.each([
    { held: READ_THREAD, requests: [READ_THREAD] },
    { held: SEND_TURN, requests: [READ_THREAD, SEND_TURN] },
  ])("goes no further than $held", async ({ held, requests }) => {
    const answer = deferred();
    const acp = await promptInFlight({ hold: { request: held, until: answer.promise } });
    await vi.waitFor(() => expect(acp.requests).toEqual(requests), WAIT);
    await acp.leave();
    answer.resolve();
    await settled();
    expect(acp.requests).toEqual(requests);
    expect(acp.status).not.toHaveBeenCalled();
  });

  it("does stop the run for a cancelled prompt request of a client that stays", async () => {
    const acp = await promptInFlight();
    await acp.observing();
    acp.send(CANCEL_REQUEST);
    await vi.waitFor(
      () =>
        expect(acp.cancels).toEqual([{ path: `/runs/${RUN}/control`, reason: "host_cancelled" }]),
      WAIT,
    );
    acp.emit({ type: "end" });
    acp.job.state = "cancelled";
    await acp.answeredCancelled();
    await acp.leave();
  });
});

/** How the answer to an accepted turn can fail to tell its job, by what the client does meanwhile. */
const LOST_ANSWERS = ["leaves", "stays"].flatMap((client) => [
  { client, lost: "never comes", answer: () => Promise.reject(new TypeError("fetch failed")) },
  { client, lost: "breaks off", answer: () => new Response('{"jobId":"job-', { status: 202 }) },
  { client, lost: "names no job", answer: () => Response.json({ jobId: "" }) },
]);

/** The daemon answers a turn when its run starts, up to 30 seconds later. */
describe("claudexor acp serve: a cancel while the turn's receipt is out", () => {
  it.each(EXPLICIT_CANCELS)(
    "delivers $last.method and the end of the pipe before the bridge ends",
    async ({ last, reason }) => {
      const acp = await promptInFlight({
        hold: { request: SEND_TURN, until: deferred().promise },
        lookups: [NOT_FOUND, TURN_ONLY, FOUND],
      });
      await acp.asked(SEND_TURN);
      await acp.leave(last);
      expect(acp.cancels).toEqual([{ path: "/runs/job-1/control", reason }]);
      const [turn, ...lookups] = acp.turns;
      expect(turn?.key).toBeTruthy();
      expect(lookups).toEqual([turn, turn, turn]);
    },
  );

  it("stops the turn of a client that stays, and its late receipt changes nothing", async () => {
    const receipt = deferred<Response>();
    const acp = await promptInFlight({
      job: { state: "queued" },
      hold: { request: SEND_TURN, until: receipt.promise },
      lookups: [FOUND],
    });
    await acp.asked(SEND_TURN);
    acp.send(CANCEL);
    await vi.waitFor(() => expect(acp.cancels).toHaveLength(1), WAIT);
    acp.job.state = "cancelled";
    await acp.answeredCancelled();
    expect(acp.cancels).toEqual([{ path: "/runs/job-1/control", reason: "user_cancelled" }]);
    // Its job never had a run, and a job id is none.
    expect(acp.received.at(-1).result._meta.claudexor).toEqual({
      runId: null,
      status: "cancelled",
      runFacts: null,
      outcomeFacts: null,
      outcomeBanner: null,
      failure: null,
      applyEligibility: null,
      detailProblem: null,
    });
    // The daemon refuses the receipt of a job cancelled before its run. Vitest fails on an
    // unhandled rejection.
    receipt.resolve(Response.json({ code: "run_start_failed" }, { status: 500 }));
    await settled();
    await acp.leave();
  });

  it("ends with an error when the turn is refused after it, and sends no second turn", async () => {
    const receipt = deferred<Response>();
    const acp = await promptInFlight({
      hold: { request: SEND_TURN, until: receipt.promise },
      lookups: [NOT_FOUND],
    });
    await acp.asked(SEND_TURN);
    const left = acp.leave(CANCEL);
    await acp.asked(LOOKUP);
    await settled();
    receipt.resolve(Response.json({ error: "store.sqlite is locked" }, { status: 503 }));
    await expect(left).rejects.toMatchObject(PROMPT_FAILED);
    const requests = [...acp.requests];
    expect(requests.filter((request) => request === SEND_TURN)).toHaveLength(1);
    // Longer than the pause between two lookups.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(acp.requests).toEqual(requests);
    expect(acp.cancels).toEqual([]);
  });

  it.each(LOST_ANSWERS)(
    "stops the job of a turn whose answer $lost, for a client that $client",
    async ({ client, answer }) => {
      const receipt = deferred<Response>();
      const acp = await promptInFlight({
        job: { state: "queued" },
        hold: { request: SEND_TURN, until: receipt.promise },
        lookups: [NOT_FOUND, FOUND],
      });
      await acp.asked(SEND_TURN);
      const left = client === "leaves" ? acp.leave(CANCEL) : acp.send(CANCEL);
      await acp.asked(LOOKUP);
      receipt.resolve(answer());
      await left;
      if (client === "stays") {
        await acp.asked(CONTROL_JOB);
        acp.job.state = "cancelled";
        await acp.answeredCancelled();
        await acp.leave();
      }
      expect(acp.cancels).toEqual([{ path: "/runs/job-1/control", reason: "user_cancelled" }]);
      expect(acp.requests.filter((request) => request === SEND_TURN)).toHaveLength(1);
      const [turn, ...lookups] = acp.turns;
      for (const lookup of lookups) expect(lookup).toEqual(turn);
    },
  );

  it.each(LOST_ANSWERS)(
    "without one, ends the prompt at once when the answer $lost, for a client that $client",
    async ({ client, answer }) => {
      const receipt = deferred<Response>();
      const acp = await promptInFlight({
        hold: { request: SEND_TURN, until: receipt.promise },
        lookups: [FOUND],
      });
      await acp.asked(SEND_TURN);
      if (client === "leaves") await acp.leave();
      receipt.resolve(answer());
      if (client === "stays") {
        await vi.waitFor(
          () => expect(acp.received.at(-1)).toMatchObject({ id: PROMPT_ID, error: {} }),
          WAIT,
        );
        await acp.leave();
      }
      await vi.waitFor(() => expect(acp.open()).toBe(0), WAIT);
      expect(acp.history()).toEqual([READ_THREAD, SEND_TURN]);
    },
  );

  it("sets no timer until it comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const acp = await promptInFlight({ hold: { request: SEND_TURN, until: deferred().promise } });
    await acp.asked(SEND_TURN);
    expect(vi.getTimerCount()).toBe(0);
    await acp.leave();
  });

  it.each([
    { when: "the engine has no lookup", lookups: [], answer: { jobId: "job-1" }, id: "job-1" },
    { when: "a lookup gives no id", lookups: [NAMELESS], answer: { jobId: "job-1" }, id: "job-1" },
    { when: "it names the run alone", lookups: [], answer: { runId: RUN }, id: RUN },
  ])("follows the receipt when $when", async ({ lookups, answer, id }) => {
    const receipt = deferred<Response>();
    const acp = await promptInFlight({
      hold: { request: SEND_TURN, until: receipt.promise },
      lookups,
    });
    await acp.asked(SEND_TURN);
    const left = acp.leave(CANCEL);
    await acp.asked(LOOKUP, 2);
    expect(acp.cancels).toEqual([]);
    receipt.resolve(Response.json(answer));
    await left;
    expect(acp.cancels).toEqual([{ path: `/runs/${id}/control`, reason: "user_cancelled" }]);
  });

  it.each([
    { cancelled: THREAD, path: "/runs/job-1/control" },
    { cancelled: "thread-2", path: "/runs/job-2/control" },
  ])("waits for the turn of $cancelled alone when two are open", async ({ cancelled, path }) => {
    const receipt = deferred();
    const acp = await promptInFlight({
      job: { state: "queued" },
      hold: { request: SEND_TURN, until: receipt.promise },
      lookups: [FOUND],
    });
    await acp.asked(SEND_TURN);
    acp.send(prompt(4, "thread-2"));
    await vi.waitFor(() => expect(acp.status).toHaveBeenCalledWith("job-2"), WAIT);
    await acp.leave({ method: "session/cancel", params: { sessionId: cancelled } });
    expect(acp.cancels).toEqual([{ path, reason: "user_cancelled" }]);
    expect(acp.requests.includes(LOOKUP)).toBe(cancelled === THREAD);
    receipt.resolve();
  });

  it.each([
    { answer: "names no job", daemon: {}, asks: LOOKUP },
    {
      answer: "refuses every cancel",
      daemon: { job: { state: "queued" }, lookups: [FOUND], refusals: Infinity },
      asks: CONTROL_JOB,
    },
  ])("ends with an error when the daemon $answer within 35 seconds", async ({ daemon, asks }) => {
    const acp = await promptInFlight({
      hold: { request: SEND_TURN, until: deferred().promise },
      ...daemon,
    });
    await acp.asked(SEND_TURN);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const failed = vi.fn();
    const left = acp.leave(CANCEL).catch((error) => failed(error, acp.history()));
    await acp.asked(asks, 2);
    await vi.advanceTimersByTimeAsync(34_000);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    await left;
    const message = expect.stringContaining("did not take the cancel within 35 seconds");
    // More than a second later nothing else was asked, and the prompt has ended.
    expect(failed.mock.calls).toMatchObject([[{ message }, acp.history()]]);
    expect(acp.open()).toBe(0);
    expect(acp.cancels).toEqual([]);
    expect(acp.requests.filter((request) => request === SEND_TURN)).toHaveLength(1);
  });

  it.each([
    { says: "refuses the cancel", out: CONTROL_JOB, refusals: Infinity, taken: 0 },
    { says: "takes the cancel", out: CONTROL_JOB, refusals: 0, taken: 1 },
    { says: "names a run", out: STATUS, refusals: Infinity, taken: 0 },
  ])(
    "asks nothing more when an answer after those 35 seconds $says",
    async ({ out, refusals, taken }) => {
      const answer = deferred();
      const acp = await promptInFlight({
        job: { state: "queued" },
        hold: { request: out, until: answer.promise },
        refusals,
      });
      await acp.asked(SEND_TURN);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const left = expect(acp.leave(CANCEL)).rejects.toThrow("within 35 seconds");
      await acp.asked(out);
      // The one timer left is the server's own, so its 35 seconds have begun.
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1), WAIT);
      await vi.advanceTimersByTimeAsync(36_000);
      await left;
      const history = acp.history();
      Object.assign(acp.job, { state: "running", runId: RUN });
      answer.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(acp.history()).toEqual(history);
      // An answer on its way is let through: a cancel the daemon takes stays taken.
      expect(acp.cancels).toHaveLength(taken);
      expect(acp.open()).toBe(0);
    },
  );
});

const FIRST_UPLOADED = [READ_THREAD, CREATE_UPLOAD, sendBytes(1), finalize(1)];

/** Nothing new begins, and a known upload is deleted once unless it was finalized. */
describe.each([
  { how: "leaves", last: undefined, stays: false },
  { how: "cancels and leaves", last: CANCEL, stays: false },
  { how: "cancels", last: CANCEL, stays: true },
])("claudexor acp serve: a client with two images $how before its turn", ({ last, stays }) => {
  it.each([
    { hold: { request: READ_THREAD }, stage: "its thread is read", asked: [READ_THREAD] },
    {
      hold: { request: CREATE_UPLOAD },
      stage: "the first upload is created",
      asked: [READ_THREAD, CREATE_UPLOAD, remove(1)],
    },
    {
      hold: { request: sendBytes(1) },
      stage: "its bytes are on the way",
      asked: [READ_THREAD, CREATE_UPLOAD, sendBytes(1), remove(1)],
    },
    {
      hold: { request: sendBytes(1), arrived: true },
      stage: "its bytes have arrived",
      asked: [READ_THREAD, CREATE_UPLOAD, sendBytes(1), remove(1)],
    },
    { hold: { request: finalize(1) }, stage: "it is finalized", asked: FIRST_UPLOADED },
    {
      hold: { request: CREATE_UPLOAD, nth: 2 },
      stage: "the second upload is created",
      asked: [...FIRST_UPLOADED, CREATE_UPLOAD, remove(2)],
    },
  ])("while $stage", async ({ hold, asked }) => {
    const answer = deferred();
    const acp = await promptInFlight({ images: 2, hold: { ...hold, until: answer.promise } });
    await acp.asked(hold.request, hold.nth);
    const left = stays ? acp.send(CANCEL) : acp.leave(last);
    await settled();
    answer.resolve();
    await left;
    if (stays) await acp.answeredCancelled();
    // A cancelled prompt ends, and the bridge with it, only after its upload is cleaned up.
    if (last) expect(acp.requests).toEqual(asked);
    await settled();
    expect(acp.requests).toEqual(asked);
    if (stays) await acp.leave();
  });
});

describe("claudexor acp serve: a client with two images that stays", () => {
  it("gets both into its turn", async () => {
    const acp = await promptInFlight({ images: 2 });
    await acp.observing();
    expect(acp.requests.slice(0, 8)).toEqual([
      ...FIRST_UPLOADED,
      CREATE_UPLOAD,
      sendBytes(2),
      finalize(2),
      SEND_TURN,
    ]);
    expect(JSON.parse(acp.turns[0]!.body).attachments).toEqual([
      { resourceId: "resource-1" },
      { resourceId: "resource-2" },
    ]);
    await acp.leave();
  });
});
