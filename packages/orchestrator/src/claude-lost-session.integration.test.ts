/**
 * A Claude login's saved conversation is gone from its store: Claude Code deletes one that nobody
 * went on with for 30 days. What the next messages of that thread do (INV-137).
 *
 * Real: the orchestrator, the Claude adapter with its parser and run loop, and the daemon's thread
 * store. Stand-ins: the login, the model list and the CLI process. That process keeps transcripts
 * under the CLAUDE_CONFIG_DIR it is given and finds one as Claude Code documents: in this folder's
 * project, else in the only other project that holds it. Any other id it refuses before a request,
 * with the frame, the stderr line and the exit code recorded from Claude Code 2.1.358.
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { runCliHarness, type spawnProcess } from "@claudexor/core";
import { createFakeHarness } from "@claudexor/harness-fake";
import { HarnessModel, RunFailure } from "@claudexor/schema";
import {
  threadContinuityContext,
  threadRunResumeInputs,
  turnContinuityRecord,
} from "../../cli/src/thread-continuity-context.js";
import { BlobFiles } from "../../daemon/src/store/blob-files.js";
import { setGlobalGenerationInTx } from "../../daemon/src/store/generations.js";
import { Obligations } from "../../daemon/src/store/obligations.js";
import { createPartition } from "../../daemon/src/store/partitions.js";
import { EngineStore } from "../../daemon/src/store/store.js";
import { SqlThreadStore } from "../../daemon/src/store/threads.js";
import { claudeProjectDirName } from "../../harness-claude/src/continuity.js";
import { createClaudeAdapter } from "../../harness-claude/src/index.js";
import { run } from "./inrun-continuity.test-support.js";
import type { RunInput } from "./orchestrator.js";

type Message = Omit<Partial<Parameters<typeof run>[0]>, "input"> & { input?: Partial<RunInput> };
type Frame = Record<string, unknown>;

const [ONE, TWO, THREE] = ["first question", "second question", "third question"];
const MODELS = ["m1", "m2"];
const REMEDY =
  "The saved local chat is missing. No message was sent. Send a new message in this thread to continue from its recorded turns.";
const NOTHING_USED = {
  input_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
  output_tokens: 0,
};
/** The vendor's whole stdout when it finds no conversation for the id of `--resume`. */
const NO_CONVERSATION = readFileSync(
  new URL(
    "../../harness-claude/fixtures/signals/resume-target-not-found-2.1.358.jsonl",
    import.meta.url,
  ),
  "utf8",
).trim();
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
const refusedRequest = (status: number): Frame => ({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: status,
  num_turns: 1,
  result: `API Error: ${status} fixture words`,
  total_cost_usd: 0,
  usage: NOTHING_USED,
});
const WINDOW_SPENT: Frame[] = [
  {
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "seven_day" },
  },
  refusedRequest(429),
];
const OVERLOADED: Frame[] = [
  {
    type: "system",
    subtype: "api_retry",
    attempt: 1,
    retry_delay_ms: 1,
    error_status: 529,
    error: "overloaded",
  },
  refusedRequest(529),
];

/** One CLI process: whose login, the id it was to resume, the earlier questions it was told, and
 * how it ended. */
interface Launch {
  who: string;
  resumed: string | null;
  told: string[];
  end: "no conversation" | "refused" | "answered";
}

afterEach(() => {
  vi.unstubAllEnvs();
});

/** The transcripts of one id in an account's store. */
function transcripts(store: string, id: string): string[] {
  const projects = join(store, "projects");
  return (existsSync(projects) ? readdirSync(projects) : [])
    .map((project) => join(projects, project, `${id}.jsonl`))
    .filter((file) => existsSync(file));
}

/** The Claude Code process. `refusing`: what the API answers the first request of an account. */
function claudeCode(launches: Launch[], refusing: Map<string, Frame[]>): typeof spawnProcess {
  return async function* (_bin, args, options = {}) {
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : null);
    const store = String(options.env!["CLAUDE_CONFIG_DIR"]);
    const who = store.slice(-1);
    const resumed = flag("--resume");
    let stdin = options.input ?? "";
    options.onLaunched?.();
    options.onSpawn?.({
      write: (text) => void (stdin += text),
      end: () => {},
      closed: new Promise(() => {}),
    });
    const chat = flag("--input-format") === "stream-json";
    const prompt = chat
      ? (JSON.parse(stdin.trim().split("\n").at(-1)!) as { message: { content: Frame[] } }).message
          .content[0]!["text"]
      : stdin;
    const packet = /context for this thread is at: (.+) — read/.exec(String(prompt))?.[1];
    const record = packet ? readFileSync(packet, "utf8") : "";
    const told = [ONE, TWO, THREE].filter((question) => record.includes(question));
    const exit = (end: Launch["end"], code: number) => {
      launches.push({ who, resumed, told, end });
      options.onTerminationConfirmed?.();
      return { type: "exit", code, signal: null } as const;
    };
    const id = resumed ?? randomUUID();
    const own = join(store, "projects", claudeProjectDirName(options.cwd!), `${id}.jsonl`);
    const kept = transcripts(store, id);
    const file = !resumed || kept.includes(own) ? own : kept.length === 1 ? kept[0]! : null;
    const frame = (value: Frame) =>
      ({ type: "stdout", line: JSON.stringify({ session_id: id, ...value }) }) as const;
    if (!file) {
      yield { type: "stdout", line: NO_CONVERSATION.replaceAll(RECORDED_ID, id) };
      yield { type: "stderr", line: `No conversation found with session ID: ${id}` };
      return void (yield exit("no conversation", 1));
    }
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ type: "user", session_id: id })}\n`);
    yield frame({ type: "system", subtype: "init", model: "m1", tools: [], mcp_servers: [] });
    const refusal = refusing.get(who);
    if (refusal) {
      refusing.delete(who);
      for (const each of refusal) yield frame(each);
      return void (yield exit("refused", 1));
    }
    const content = [{ type: "text", text: "fixture answer" }];
    yield frame({ type: "assistant", message: { role: "assistant", content } });
    yield frame({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      result: "fixture answer",
      ...(flag("--json-schema")
        ? { structured_output: { work_report: { state: "completed", required_inputs: [] } } }
        : {}),
      total_cost_usd: 0,
      usage: NOTHING_USED,
    });
    yield exit("answered", 0);
  };
}

/** A thread that these logins can answer, wired to the daemon's store as its runner wires it. */
function conversation(threads: SqlThreadStore, storeRoot: string, accounts: string[]) {
  const { id } = threads.createThread({ repoRoot: storeRoot });
  const launches: Launch[] = [];
  const refusing = new Map<string, Frame[]>();
  const claude = createClaudeAdapter({
    detectVersion: async () => "2.1.358",
    installation: () => ({ path: null, advisory: null }),
    probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "fixture" }),
    probeEffortLevels: async () => ({ levels: ["high"], live: false }),
    probeModels: async () => MODELS.map((id) => HarnessModel.parse({ id })),
    probeAccountSwitch: async () => "omitted",
    probeAuthStatus: async () => ({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
    }),
    anthropicApiKey: () => null,
    claudeOAuthToken: () => null,
    runCliHarness: (options) =>
      runCliHarness({ ...options, spawn: claudeCode(launches, refusing) }),
  });
  let project: string | undefined; // every message works in the folder of the first one
  const bound = () => threadRunResumeInputs(threads, id, null).resumeSessions?.["claude"];

  async function send(question: string, message: Message = {}) {
    const { input, ...scenario } = message;
    const profileId = message.pinned ?? null;
    const turn: { turnId: string | null } = { turnId: null };
    const before = launches.length;
    const o = await run({
      mode: "ask",
      harnessId: "claude",
      profiles: accounts,
      storeRoot,
      root: project,
      capabilities: { plan: true, interactive: true, known_models: MODELS },
      models: async () =>
        MODELS.map((model) => ({ id: model, label: null, context_window: null, routes: null })),
      continuity: claude.continuity,
      scriptedLaunch: true, // the adapter itself opens and closes its writer
      script: async function* ({ spec, hooks }) {
        yield* claude.runWithContext!(spec, hooks);
      },
      ...scenario,
      input: (root) => ({
        ...input,
        repoRoot: (project = root),
        prompt: question,
        threadId: id,
        ...threadRunResumeInputs(threads, id, profileId),
        threadContinuity: threadContinuityContext({
          threads,
          threadId: id,
          turnId: null,
          profileId,
        }),
        threadTurnBinding: turn,
        onRunStart: ({ runId }) => {
          turn.turnId = threads.createTurn(id, question).id;
          threads.bindTurnRun(turn.turnId, runId);
        },
        onSessionObserved: (harness, session, model, account, cwd) =>
          threads.recordSession(id, harness, session, model, account, null, cwd),
        onSessionAnswered: (harness, session, model, account, cwd) =>
          threads.recordSession(id, harness, session, model, account, turn.turnId, cwd),
        onSessionRejected: (harness, account, session) =>
          threads.rejectSession(id, harness, account, session),
        onContinuityResolved: (turnId, disclosure) =>
          threads.setTurnContinuity(turnId, turnContinuityRecord(disclosure)),
      }),
    });
    const stamp = threads.turnsFor(id).find((row) => row.id === turn.turnId)!.continuity;
    return { ...o, launches: launches.slice(before), stamp, bound: bound() };
  }

  /** The first message, answered by account a: its session, the transcript and every store. */
  async function opened() {
    const first = await send(ONE);
    expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
    const { sessionId, profileId } = first.bound!;
    expect(profileId).toBe("a");
    const [transcript] = transcripts(first.stores["a"]!, sessionId);
    return { sid: sessionId, transcript: transcript!, stores: first.stores };
  }
  return { send, opened, refusing };
}

async function inThread(
  accounts: string[],
  body: (thread: ReturnType<typeof conversation>) => Promise<void>,
): Promise<void> {
  // Account stores must live under Claudexor's own root, here the suite's temporary one.
  const storeRoot = mkdtempSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "stores-"));
  vi.stubEnv("CLAUDEXOR_CLAUDE_BIN", join(storeRoot, "absent-claude"));
  const engine = await EngineStore.open({
    daemonDir: join(storeRoot, "engine"),
    workerEntry: resolve(import.meta.dirname, "../../daemon/dist/store/flusher-worker.js"),
  });
  const obligations = new Obligations(engine);
  try {
    const generation = engine.transaction(() => {
      const created = createPartition(engine, "global");
      setGlobalGenerationInTx(engine, created.pid);
      return created;
    });
    const threads = new SqlThreadStore(engine, new BlobFiles(engine), generation, obligations);
    await body(conversation(threads, storeRoot, accounts));
  } finally {
    obligations.close();
    await engine.close();
  }
}

const lost = (sid: string): Launch => ({
  who: "a",
  resumed: sid,
  told: [],
  end: "no conversation",
});

it.each<[string, string[], Message]>([
  ["Ask on the only login", ["a"], { pinned: "a" }],
  ["Ask, with the transcript in another login's store,", ["a", "b"], {}],
  ["Agent in an interactive chat", ["a"], { mode: "agent", input: { onInteraction: vi.fn() } }],
])("%s goes on at once in a new session on the same account, told the thread", (_, logins, how) =>
  inThread(logins, async ({ send, opened }) => {
    const { sid, transcript, stores } = await opened();
    const taken = stores["b"] && join(stores["b"], "projects", "-project", `${sid}.jsonl`);
    if (taken) {
      mkdirSync(dirname(taken), { recursive: true });
      renameSync(transcript, taken);
    } else rmSync(transcript);
    const second = await send(TWO, how);
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
    expect(second.launches).toEqual([
      lost(sid),
      { who: "a", resumed: null, told: [ONE], end: "answered" },
    ]);
    expect(second.rotated).toEqual([]);
    expect(second.stamp).toMatchObject({ kind: "packet", packet_turns: 1 });
    expect(second.stamp!.lane_switched_from).toBeNull();
    const fresh = second.bound!.sessionId;
    expect(fresh).not.toBe(sid);
    const third = await send(THREE);
    expect(third.launches).toEqual([{ who: "a", resumed: fresh, told: [], end: "answered" }]);
    if (taken) expect(existsSync(taken)).toBe(true);
  }),
);

it("Plan says that nothing was sent, and the next message is told the whole thread", () =>
  inThread(["a", "b"], async ({ send, opened }) => {
    const { sid, transcript } = await opened();
    rmSync(transcript);
    const plan = await send(TWO, { mode: "plan" });
    expect(plan.launches).toEqual([lost(sid)]);
    expect(plan.result.lifecycle).toBe("failed");
    expect(plan.result.summary).toContain(REMEDY);
    const failure = RunFailure.parse(
      new ArtifactStore(plan.root).readYaml(join(plan.result.runDir, "final", "failure.yaml")),
    );
    expect(failure).toMatchObject({ category: "harness_error", nextActions: [REMEDY] });
    const next = await send(THREE);
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
    expect(next.launches).toEqual([{ who: "a", resumed: null, told: [ONE, TWO], end: "answered" }]);
  }));

it("Plan goes on with the next planner of its pool, and Claude is told the whole thread later", () =>
  inThread(["a"], async ({ send, opened }) => {
    const { sid, transcript } = await opened();
    rmSync(transcript);
    const other = createFakeHarness("fake-same-model-fallback");
    const plan = await send(TWO, {
      mode: "plan",
      others: [other],
      input: { primaryHarness: "claude", harnesses: ["claude", other.id], authPreference: "auto" },
    });
    expect(plan.launches).toEqual([lost(sid)]);
    expect(plan.result.lifecycle, plan.result.summary).toBe("succeeded");
    expect(existsSync(join(plan.result.runDir, "final", "plan.md"))).toBe(true);
    const next = await send(THREE);
    expect(next.launches).toEqual([{ who: "a", resumed: null, told: [ONE, TWO], end: "answered" }]);
  }));

it.each([
  {
    then: "goes to the next account when its usage window is spent",
    logins: ["a", "b"],
    refusal: WINDOW_SPENT,
    answer: { profile: "b", model: "m1" },
  },
  {
    then: "is asked again when the API was overloaded",
    logins: ["a"],
    refusal: OVERLOADED,
    answer: { profile: "a", model: "m1" },
  },
  {
    then: "leaves the question to Ask's fallback model when the API failed",
    logins: ["a"],
    refusal: [refusedRequest(500)],
    answer: { profile: "a", model: "m2" },
  },
])("the new session keeps the rules of any first try: it $then", ({ logins, refusal, answer }) =>
  inThread(logins, async ({ send, opened, refusing }) => {
    const { sid, transcript } = await opened();
    rmSync(transcript);
    refusing.set("a", refusal);
    const second = await send(TWO, { harnessSettings: { fallback_model: "m2" } });
    expect(second.result.lifecycle, second.result.summary).toBe("succeeded");
    expect(second.launches).toEqual([
      lost(sid),
      { who: "a", resumed: null, told: [ONE], end: "refused" },
      { who: answer.profile, resumed: null, told: [ONE], end: "answered" },
    ]);
    expect(second.spawns.at(-1)).toMatchObject(answer);
  }),
);

it("a conversation that is still in the store is never given up", () =>
  inThread(["a"], async ({ send, opened }) => {
    const { sid, transcript } = await opened();
    // The project's folder has moved: Claude Code finds the only transcript of the id elsewhere.
    const projects = dirname(dirname(transcript));
    const [elsewhere, copy] = ["-former-folder", "-copy"].map((project) => {
      mkdirSync(join(projects, project));
      return join(projects, project, `${sid}.jsonl`);
    }) as [string, string];
    renameSync(transcript, elsewhere);
    const resumed = { who: "a", resumed: sid, told: [], end: "answered" };
    const second = await send(TWO);
    expect(second.launches).toEqual([resumed]);
    // Stored twice, it is opened by no resume, with the words of a missing one.
    copyFileSync(elsewhere, copy);
    const third = await send(THREE);
    expect(third.result.lifecycle).toBe("failed");
    expect(third.launches).toEqual([lost(sid)]);
    expect(third.result.summary).not.toContain("No message was sent");
    expect(third.bound).toMatchObject({ sessionId: sid, profileId: "a" });
    rmSync(copy);
    const fourth = await send("fourth question");
    expect(fourth.launches).toEqual([{ ...resumed, told: [THREE] }]);
  }));
