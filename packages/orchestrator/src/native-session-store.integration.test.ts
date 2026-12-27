/**
 * #409: a CLI that answers a missing chat with a new, empty one under the requested id. The
 * scripted vendor keeps a chat as Cursor does: one file per working folder, in the store its
 * env names, else under the HOME it is given, else in its account's own folder. `had` is what
 * each process found in its chat, so it says what the conversation still knew; the echoed id
 * never does. Real Orchestrator runs and the daemon's own thread rows; no vendor calls.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
import {
  CONTINUITY_PROFILE_LOCATOR_ENV,
  type EnvMap,
  type ResumeStoreCapability,
} from "@claudexor/core";
import type { Session, SessionCapsule } from "@claudexor/schema";
import {
  ensureThreadWorktree,
  purgeThreadLanes,
  retainedEnvelopeOfRun,
} from "@claudexor/workspace";
import {
  makeSessionRecord,
  resumeMapAutoFrom,
  resumeMapFrom,
} from "../../daemon/src/thread-lane-checkpoints.js";
import {
  threadContinuityContext,
  threadRunResumeInputs,
} from "../../cli/src/thread-continuity-context.js";
import { runInCursorConfigFolder } from "../../harness-cursor/src/context-run.js";
import {
  WORK_ORDER,
  chainFixture,
  continuing,
  crash,
  limitStop,
  runLabelled,
  type ChainFixture,
  type ChainRun,
} from "./continuation-chain.test-support.js";
import type { RunInput } from "./orchestrator.js";
import { readSessionCapsule, sessionCapsulePath, writeSessionCapsule } from "./session-capsule.js";

const CHANGED = "native_session_store_changed";
const UNKNOWN = "native_session_store_unknown";

const chatsOf = (home: string) => join(home, ".vendor", "chats");
const chatFile = (home: string, cwd: string, id: string) =>
  join(chatsOf(home), createHash("md5").update(realpathSync(cwd)).digest("hex"), id, "store.db");

const homeFor = (env: EnvMap, account: string | null | undefined) =>
  String(env["VENDOR_STORE"] ?? env["HOME"] ?? account);

const resumeStore: ResumeStoreCapability = {
  async locate({ nativeSessionId, cwd }, env) {
    const home = homeFor(env, env[CONTINUITY_PROFILE_LOCATOR_ENV]);
    const path = chatFile(home, cwd, nativeSessionId);
    if (!existsSync(path)) return { found: false };
    const file = realpathSync(path);
    return { found: true, file, mtimeMs: statSync(file).mtimeMs, sidecars: [] };
  },
  laneEnv: (lane) => ({ VENDOR_STORE: lane["HOME"]! }),
};

type Ending = "done" | "limit" | "crash" | "only opened" | "chat lost" | "chat away";

/** Each process of a run ends as `endings` says for its label; the last one repeats. A chat
 * that is `away` is back, untouched, once the next process starts. */
function forgetfulVendor(
  endings: Record<string, Ending[]> = {},
  opts: Partial<Parameters<typeof chainFixture>[0]> = {},
) {
  const had: [string, string[]][] = [];
  let away: string | null = null;
  const f = chainFixture({ profiles: ["a"], ...opts }, function* ({ label, nth, resume, ...ctx }) {
    const { spec, emit } = ctx;
    if (away) renameSync(`${away}.away`, away);
    away = null;
    const ways = endings[label] ?? ["done"];
    const ending = ways[Math.min(nth, ways.length) - 1]!;
    const id = resume ?? `chat-${label}${nth}`;
    const home = homeFor(spec.env, spec.credential_profile!.isolation_locator);
    const chat = chatFile(home, spec.cwd, id);
    had.push([label, existsSync(chat) ? readFileSync(chat, "utf8").trim().split("\n") : []]);
    mkdirSync(dirname(chat), { recursive: true });
    appendFileSync(chat, `${label}\n`);
    yield emit({
      type: "started",
      observed_model: ctx.model ?? "m1",
      payload: { native_session_id: id },
    });
    if (ending === "only opened") return yield* limitStop(emit);
    const tool = { name: "shell", kind: "command" as const, use_id: "c1", target: "ls" };
    yield emit({ type: "tool_call", tool });
    yield emit({ type: "tool_result", tool: { ...tool, status: "ok" } });
    if (ending === "done") {
      yield emit({ type: "message", text: `${label} is done`, final: true });
      return yield emit({ type: "completed" });
    }
    if (ending === "chat lost") rmSync(chat);
    if (ending === "chat away") renameSync((away = chat), `${chat}.away`);
    yield* ending === "limit" ? limitStop(emit) : crash(emit);
  });
  // The fixture's account folders sit inside the project; a chat saved there is no change to it.
  writeFileSync(join(f.root, ".git/info/exclude"), "store-*/\n");
  const plain = f.adapter;
  // Plan turns too: they observe their session on a path of their own.
  f.adapter = {
    ...plain,
    continuity: undefined,
    resumeStore,
    async discover() {
      const manifest = await plain.discover();
      return { ...manifest, capabilities: { ...manifest.capabilities, plan: true } };
    },
    async doctor(spec) {
      const report = await plain.doctor(spec);
      return { ...report, enabled_intents: [...report.enabled_intents, "plan"] };
    },
  };
  return { f, had };
}

/** Why this run's saved chat was not resumed, as the run itself disclosed it. */
const refusals = (run: ChainRun) =>
  run.events.flatMap((event) => {
    const code = (event.payload["payload"] as { code?: string } | undefined)?.code;
    return event.type === "harness.event" && code?.startsWith("native_session_store") ? [code] : [];
  });
const receiptEvent = (run: ChainRun) =>
  run.events.find((event) => event.type === "run.continuity")!.payload;
const carriers = (run: ChainRun) => run.receipts.map((r) => [r["carrier"], r["memory"]]);
const resumes = (f: ChainFixture) => f.spawns.map(({ label, resume }) => [label, resume]);
/** How the run last said its turn was given the thread. */
const lastTold = (run: ChainRun) =>
  run.events.findLast((event) => event.type === "session.continuity")!.payload;
const attemptOf = (run: ChainRun) => join(run.result.runDir, "attempts", "a01");
const chatOf = (run: ChainRun) => readSessionCapsule(attemptOf(run))!.file!;

const RETAIN = { continuation: { retain: true } };
const TURNS = {
  agent: { inPlace: true },
  ask: { mode: "ask", access: "readonly" },
  plan: { mode: "plan", access: "readonly" },
} satisfies Record<string, Partial<RunInput>>;

describe("Continue on a CLI that forgets without a word", () => {
  it.each(["live project", "adopted copy"] as const)(
    "the chat is where it was left: it goes on, an in-run retry included (%s)",
    async (where) => {
      const inPlace = where === "live project";
      const { f, had } = forgetfulVendor({ A: ["limit"], B: ["crash", "done"] }, { maxRetries: 1 });
      const a = await runLabelled(f, "A", { inPlace, ...RETAIN });
      const adopt = retainedEnvelopeOfRun(a.result.runDir, a.result.runId);
      expect(adopt === null).toBe(inPlace);
      const b = await runLabelled(f, "B", {
        inPlace,
        continuation: { ...continuing(a, WORK_ORDER), adopt },
      });
      expect(b.result.lifecycle, b.result.summary).toBe("succeeded");
      expect(resumes(f)).toEqual([
        ["A", null],
        ["B", "chat-A1"],
        ["B", "chat-A1"],
      ]);
      expect(had).toEqual([
        ["A", []],
        ["B", ["A"]],
        ["B", ["A", "B"]],
      ]);
      // The id is the one asked for, and the file is in its place: neither shows what was recalled.
      expect(carriers(b)).toEqual([
        ["native", "unknown"],
        ["native", "unknown"],
      ]);
      expect(b.receipts.map((r) => r["identityCheck"])).toEqual([
        "matched_before_effects",
        "matched_before_effects",
      ]);
      expect(refusals(b)).toEqual([]);
    },
  );

  it.each([
    { chat: "went on in it", lost: false, b: ["native", "unknown"], c: ["native", "unknown"] },
    { chat: "was briefed", lost: true, b: ["packet", "partial"], c: ["native", "partial"] },
  ])("the next Continue of a run that $chat keeps what that run recorded", async (row) => {
    const { f, had } = forgetfulVendor({ A: ["limit"], B: ["limit"] });
    const a = await runLabelled(f, "A", { ...TURNS.agent, ...RETAIN });
    if (row.lost) rmSync(chatOf(a));
    const next = (pred: ChainRun, before: ChainRun[] = []) => ({
      ...TURNS.agent,
      continuation: continuing(pred, WORK_ORDER, before),
    });
    const b = await runLabelled(f, "B", next(a));
    const c = await runLabelled(f, "C", next(b, [a]));
    expect(c.result.lifecycle, c.result.summary).toBe("succeeded");
    expect([carriers(b), carriers(c)]).toEqual([[row.b], [row.c]]);
    expect(resumes(f).at(-1)).toEqual(["C", row.lost ? "chat-B1" : "chat-A1"]);
    expect(had.at(-1)).toEqual(["C", row.lost ? ["B"] : ["A", "B"]]);
  });

  interface Lost {
    next: string;
    how?: (root: string) => Partial<RunInput> | Promise<Partial<RunInput>>;
    /** What happened to A's chat, or to its record, before B. */
    since?: (a: ChainRun, chat: string) => void;
    code?: string;
  }
  const lost: Lost[] = [
    {
      next: "an Agent in another folder",
      how: async (root) => ({
        ...TURNS.agent,
        executionRoot: (await ensureThreadWorktree(root, "other")).path,
      }),
    },
    { next: "an Ask in its throwaway home", how: () => TURNS.ask },
    {
      next: "a delegated Agent in its attempt's home",
      how: (root) => ({ ...TURNS.agent, delegated: true, executionRoot: root }),
    },
    { next: "the chat was deleted", since: (_a, chat) => rmSync(chat) },
    {
      next: "the chat was begun again",
      since: (_a, chat) => {
        rmSync(chat);
        writeFileSync(chat, "someone else\n");
      },
    },
    {
      next: "an older copy of the chat was put back",
      since: (_a, chat) => {
        const before = new Date(statSync(chat).mtimeMs - 60_000);
        rmSync(chat);
        writeFileSync(chat, "before A\n");
        utimesSync(chat, before, before);
      },
    },
    {
      next: "nothing recorded where the chat is kept",
      since: (a) =>
        writeSessionCapsule(attemptOf(a), {
          ...readSessionCapsule(attemptOf(a))!,
          file: null,
          mtimeMs: null,
        }),
      code: UNKNOWN,
    },
  ];
  it.each(lost)("$next: a new chat, briefed from the recorded work", async (row) => {
    const { how = () => TURNS.agent, since, code = CHANGED } = row;
    const { f, had } = forgetfulVendor({ A: ["limit"] });
    const a = await runLabelled(f, "A", { ...TURNS.agent, ...RETAIN });
    since?.(a, chatOf(a));
    const b = await runLabelled(f, "B", {
      ...(await how(f.root)),
      prompt: "Also add tests",
      continuation: continuing(a, WORK_ORDER),
    });
    expect(b.result.lifecycle, b.result.summary).toBe("succeeded");
    // Never the saved id: the vendor would echo it over an empty chat, and look healthy.
    expect(resumes(f)).toEqual([
      ["A", null],
      ["B", null],
    ]);
    expect(had.at(-1)).toEqual(["B", []]);
    expect(carriers(b)).toEqual([["packet", "partial"]]);
    expect(receiptEvent(b)).toMatchObject({ move_outcome: "refused", move_code: code });
    expect(refusals(b)).toEqual([code]);
    const { prompt } = f.spawns.at(-1)!;
    for (const told of [WORK_ORDER, "Also add tests", "- shell — ls (completed)"])
      expect(prompt).toContain(told);
    // B's own chat is on record, for whoever continues B.
    expect(readSessionCapsule(attemptOf(b))).toMatchObject({
      nativeSessionId: "chat-B1",
      file: expect.stringContaining("chat-B1"),
    });
  });

  it("a predecessor that only opened its chat: the work order starts afresh, and the receipt says why", async () => {
    const { f, had } = forgetfulVendor({ A: ["only opened"] });
    const a = await runLabelled(f, "A", { ...TURNS.agent, ...RETAIN });
    rmSync(chatOf(a));
    const b = await runLabelled(f, "B", {
      ...TURNS.agent,
      prompt: "Go on",
      continuation: continuing(a, WORK_ORDER),
    });
    expect(b.result.lifecycle, b.result.summary).toBe("succeeded");
    expect(resumes(f).at(-1)).toEqual(["B", null]);
    expect(had.at(-1)).toEqual(["B", []]);
    expect(carriers(b)).toEqual([["fresh", "partial"]]);
    expect(receiptEvent(b)).toMatchObject({ move_code: CHANGED });
    expect(f.spawns.at(-1)!.prompt).toContain(WORK_ORDER);
  });

  it("an in-run retry whose chat is gone is briefed too", async () => {
    const { f, had } = forgetfulVendor({ A: ["chat lost", "done"] }, { maxRetries: 1 });
    const a = await runLabelled(f, "A", TURNS.agent);
    expect(a.result.lifecycle, a.result.summary).toBe("succeeded");
    expect(resumes(f)).toEqual([
      ["A", null],
      ["A", null],
    ]);
    expect(had.at(-1)).toEqual(["A", []]);
    expect(carriers(a)).toEqual([["packet", "partial"]]);
    // It was gone before the first process ended, so nothing was recorded to compare.
    expect(receiptEvent(a)).toMatchObject({ move_code: UNKNOWN });
    expect(f.spawns.at(-1)!.prompt).toContain("- shell — ls (completed)");
  });

  it.each([
    { ending: "limit", offered: ["native", "packet"], taken: "native", codes: [] },
    { ending: "chat lost", offered: ["packet"], taken: "packet", codes: [UNKNOWN] },
  ] as const)("a run that ended by $ending offers what its Continue then does", async (row) => {
    const { f } = forgetfulVendor({ A: [row.ending] });
    const a = await runLabelled(f, "A", { ...TURNS.agent, ...RETAIN });
    // The chat is named either way: its attempt is where Continue finds the work.
    expect(a.resumable).toMatchObject({
      carriers: row.offered,
      session: { nativeSessionId: "chat-A1" },
    });
    const b = await runLabelled(f, "B", {
      ...TURNS.agent,
      continuation: continuing(a, WORK_ORDER),
    });
    expect(b.receipts.map((r) => r["carrier"])).toEqual([row.taken]);
    expect(refusals(b)).toEqual(row.codes);
  });
});

describe("thread turns on a CLI that forgets without a word", () => {
  /** Runs turns of one thread over the rows and resume maps the daemon keeps, one of each per
   * account. An exact retry is a new turn with the prompt of the one it `repeats`; an `unnamed`
   * turn is one the run creates itself when it starts, as for a job sent to the raw socket. */
  function thread(f: ChainFixture, threadId = "th") {
    const turns: { id: string; prompt: string; run_id: string | null; created_at: string }[] = [];
    const sessions = new Map<string | null, Session>();
    const checkpoints = new Map<
      string | null,
      { harness_id: string; profile_id: string | null; turn_id: string }
    >();
    const runs = new Map<string, ChainRun>();
    const threads = {
      getThread: () => ({ run_ids: turns.flatMap((t) => (t.run_id ? [t.run_id] : [])) }),
      turnsFor: () => turns,
      laneCheckpointsForThread: () => [...checkpoints.values()],
      resumeMap: (id: string, profile: string | null) =>
        resumeMapFrom([...sessions.values()], id, profile),
      resumeMapAuto: (id: string) => resumeMapAutoFrom([...sessions.values()], id),
      accountBindings: () => ({}),
    };
    /** As the store records a session: it stands at the turn it answered, else where it stood. */
    const record =
      (answered: string | null): NonNullable<RunInput["onSessionObserved"]> =>
      (harness, session, model, profile = null) => {
        const known = sessions.get(profile);
        sessions.set(profile, makeSessionRecord(known, threadId, harness, session, model, profile));
        if (answered)
          checkpoints.set(profile, { harness_id: harness, profile_id: profile, turn_id: answered });
        else if (known?.native_session_id !== session) checkpoints.delete(profile);
      };
    const take = async (
      label: string,
      input: Partial<RunInput>,
      profileId: string | null = null,
      { repeats, unnamed }: { repeats?: string; unnamed?: true } = {},
    ) => {
      const source = turns.find(({ id }) => id === repeats);
      const turn: (typeof turns)[number] = {
        id: label,
        prompt: source?.prompt ?? `${label}-PROMPT`,
        run_id: null,
        created_at: `2026-12-01T00:00:0${turns.length}Z`,
      };
      turns.push(turn);
      const run = await runLabelled(f, label, {
        prompt: turn.prompt,
        threadId,
        retryOf: source?.run_id ?? null,
        ...(profileId ? { credentialProfileId: profileId } : {}),
        threadContinuity: threadContinuityContext({
          threads,
          threadId,
          turnId: unnamed ? null : label,
          profileId,
          recordedRunDir: (runId) =>
            [...runs.values()].find(({ result }) => result.runId === runId)?.result.runDir,
        }),
        ...threadRunResumeInputs(threads, threadId, profileId),
        onSessionObserved: record(null),
        onSessionAnswered: record(label),
        ...input,
      });
      turn.run_id = run.result.runId;
      runs.set(label, run);
      const { prompt } = f.spawns.at(-1)!;
      const handoff = /context for this thread is at: (.+?) — read it/.exec(prompt)?.[1];
      return {
        ended: run.result.lifecycle,
        refusals: refusals(run),
        receipts: carriers(run),
        kinds: run.events.flatMap((event) =>
          event.type === "session.continuity" ? [event.payload["kind"]] : [],
        ),
        handoff: handoff ? readFileSync(handoff, "utf8") : null,
      };
    };
    return Object.assign(take, { runs });
  }
  const opened = {
    ended: "succeeded",
    refusals: [],
    receipts: [],
    kinds: ["fresh"],
    handoff: null,
  };
  const resumed = { ...opened, kinds: ["native_resume"] };
  const briefed = (codes: string[], ...told: string[]) => ({
    ...opened,
    refusals: codes,
    kinds: ["packet"],
    handoff: expect.stringMatching(new RegExp(told.map((id) => `${id}-PROMPT`).join("[^]*"))),
  });

  it.each([
    { thread: "ordinary", modes: ["agent", "ask", "plan", "agent", "agent"] },
    { thread: "ordinary", modes: ["ask", "plan", "ask", "agent"] },
    { thread: "delegated", modes: ["agent", "ask", "agent"] },
  ] as const)("$thread, $modes: every turn finds the ones before it", async (row) => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    const delegated = row.thread === "delegated";
    const before: string[] = [];
    for (const [at, mode] of row.modes.entries()) {
      const label = `${mode}${at}`;
      const how = { ...TURNS[mode], ...(delegated ? { delegated, executionRoot: f.root } : {}) };
      expect(await turn(label, how)).toEqual(at === 0 ? opened : resumed);
      expect(had.at(-1)).toEqual([label, before]);
      before.push(label);
    }
    // The thread keeps the one chat of all its modes; nothing of it stays with the account.
    expect(existsSync(chatsOf(f.stores["a"]!))).toBe(false);
  });

  it("two threads on one account have a chat each, and a purge takes its own thread's alone", async () => {
    const { f, had } = forgetfulVendor();
    const left = thread(f, "left");
    const right = thread(f, "right");
    await left("l1", TURNS.agent);
    await right("r1", TURNS.agent);
    expect(await left("l2", TURNS.ask)).toEqual(resumed);
    expect(await right("r2", TURNS.ask)).toEqual(resumed);
    const [gone, kept] = [chatOf(left.runs.get("l1")!), chatOf(right.runs.get("r1")!)];
    purgeThreadLanes(f.root, "left");
    expect([existsSync(gone), existsSync(kept)]).toEqual([false, true]);
    expect(await right("r3", TURNS.agent)).toEqual(resumed);
    expect(had).toEqual([
      ["l1", []],
      ["r1", []],
      ["l2", ["l1"]],
      ["r2", ["r1"]],
      ["r3", ["r1", "r2"]],
    ]);
  });

  it("a relinked project: the earlier run's own record says the chat is elsewhere", async () => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    await turn("before", TURNS.agent);
    const repoRoot = join(f.root, "relinked");
    execFileSync("git", ["clone", "-q", f.root, repoRoot]);
    // Recorded in the other project's store, not unrecorded.
    expect(await turn("after", { ...TURNS.agent, repoRoot })).toEqual(briefed([CHANGED], "before"));
    expect(await turn("next", { ...TURNS.agent, repoRoot })).toEqual(resumed);
    expect(had.slice(1)).toEqual([
      ["after", []],
      ["next", ["after"]],
    ]);
  });

  it("a turn the run itself creates goes on in the thread's chat like any other", async () => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    await turn("one", TURNS.ask);
    expect(await turn("two", TURNS.ask, null, { unnamed: true })).toEqual(resumed);
    expect(had.at(-1)).toEqual(["two", ["one"]]);
  });

  it("back on an earlier account: that account's chat goes on, told only what it missed", async () => {
    const { f, had } = forgetfulVendor({}, { profiles: ["a", "b"] });
    const turn = thread(f);
    await turn("one", TURNS.agent, "a");
    expect(await turn("two", TURNS.agent, "b")).toEqual(briefed([], "one"));
    const back = await turn("three", TURNS.agent, "a");
    expect(back).toEqual(briefed([], "two"));
    expect(back.handoff).not.toContain("one-PROMPT");
    expect(resumes(f)).toEqual([
      ["one", null],
      ["two", null],
      ["three", "chat-one1"],
    ]);
    expect(had).toEqual([
      ["one", []],
      ["two", []],
      ["three", ["one"]],
    ]);
  });

  it("an account whose settings cannot be read: the turn ends unsent on it, and the chat waits", async () => {
    const { f, had } = forgetfulVendor({}, { profiles: ["a", "b"], maxRetries: 1 });
    const vendor = f.adapter;
    // Each process starts as a real Cursor one, in the config folder the adapter prepares for it.
    f.adapter = {
      ...vendor,
      resumeStore: {
        ...resumeStore,
        laneEnv: (lane) => ({
          ...resumeStore.laneEnv(lane),
          CURSOR_CONFIG_DIR: join(lane["HOME"]!, ".cursor"),
        }),
      },
      run: (spec) =>
        runInCursorConfigFolder(() => vendor.run(spec), {
          spec,
          env: { CURSOR_CONFIG_DIR: join(spec.credential_profile!.isolation_locator!, ".cursor") },
          bin: "fixture",
          args: [],
          parseEvent: () => null,
        }),
    };
    const turn = thread(f);
    expect(await turn("one", TURNS.agent)).toEqual(opened);
    const rules = join(f.stores["a"]!, ".cursor", "permissions.json");
    mkdirSync(rules, { recursive: true });
    expect((await turn("two", TURNS.agent)).ended).toBe("failed");
    const { events, result } = turn.runs.get("two")!;
    // Neither a retry nor the ready account "b", which has other settings and not this chat.
    expect(f.spawns.map(({ label, profile }) => [label, profile])).toEqual([["one", "a"]]);
    expect(events.map(({ type }) => type)).not.toContain("route.profile.rotated");
    const failure = parse(readFileSync(join(result.runDir, "final", "failure.yaml"), "utf8"));
    expect(failure).toMatchObject({
      category: "config_error",
      safeMessage: expect.stringMatching(/permissions\.json .*nothing was spawned/),
      resetsAt: null,
      poolAttempts: [],
    });
    rmSync(rules, { recursive: true });
    const three = await turn("three", TURNS.agent);
    expect(three).toEqual(briefed([], "two"));
    expect(three.handoff).not.toContain("one-PROMPT");
    expect(resumes(f).at(-1)).toEqual(["three", "chat-one1"]);
    expect(had.at(-1)).toEqual(["three", ["one"]]);
  });

  it("a chat that is gone: the whole thread is handed over once, and the next turns go on", async () => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    await turn("one", TURNS.agent);
    await turn("two", TURNS.agent);
    rmSync(chatOf(turn.runs.get("two")!));
    expect(await turn("three", TURNS.agent)).toEqual(briefed([CHANGED], "one", "two"));
    expect(await turn("four", TURNS.agent)).toEqual(resumed);
    expect(had.slice(2)).toEqual([
      ["three", []],
      ["four", ["three"]],
    ]);
  });

  it.each([
    { left: "without a record", earlier: undefined, code: UNKNOWN },
    { left: "with its account", earlier: { ...resumeStore, laneEnv: () => ({}) }, code: CHANGED },
  ])("a chat an earlier engine left $left is handed over once, then kept", async (row) => {
    const { f, had } = forgetfulVendor();
    const current = f.adapter;
    const turn = thread(f);
    f.adapter = { ...current, resumeStore: row.earlier };
    await turn("old", TURNS.agent);
    f.adapter = current;
    expect(await turn("new", TURNS.agent)).toEqual(briefed([row.code], "old"));
    expect(await turn("next", TURNS.ask)).toEqual(resumed);
    expect(resumes(f).map(([, resume]) => resume)).toEqual([null, null, "chat-new1"]);
    expect(had.at(-1)).toEqual(["next", ["new"]]);
    // The old chat stays where it was, as it was.
    const old = chatFile(f.stores["a"]!, f.root, "chat-old1");
    expect(readFileSync(old, "utf8")).toBe("old\n");
  });

  it("an exact retry goes on in the chat of the turn it repeats, and is told how that one ended", async () => {
    const { f, had } = forgetfulVendor({ first: ["crash"] });
    const turn = thread(f);
    expect((await turn("first", TURNS.agent)).ended).not.toBe("succeeded");
    expect(await turn("again", TURNS.agent, null, { repeats: "first" })).toEqual(
      briefed([], "first"),
    );
    expect(resumes(f).at(-1)).toEqual(["again", "chat-first1"]);
    expect(had).toEqual([
      ["first", []],
      ["again", ["first"]],
    ]);
  });

  it("a retry inside a turn keeps the thread's place, and only a settled process proves the chat", async () => {
    const { f, had } = forgetfulVendor({ two: ["crash", "done"] }, { maxRetries: 1 });
    const turn = thread(f);
    await turn("one", TURNS.agent);
    const whileOpen: unknown[] = [];
    let attempt = "";
    const two = await turn("two", {
      ...TURNS.agent,
      onRunStart: ({ runDir }) => {
        attempt = join(runDir, "attempts", "a01");
      },
      onHarnessEvent: ({ type }) => {
        if (type === "tool_call") whileOpen.push(readSessionCapsule(attempt)?.file);
      },
    });
    expect(two).toEqual({ ...resumed, receipts: [["native", "unknown"]] });
    // Cut off here, neither process would have left a record to resume from.
    expect(whileOpen).toEqual([null, null]);
    expect(await turn("three", TURNS.agent)).toEqual(resumed);
    expect(had.at(-1)).toEqual(["three", ["one", "two", "two"]]);
  });

  const moved = [
    { why: "its chat was out of reach for a moment", two: ["chat away", "done"], pool: ["a"] },
    { why: "the account ran into its limit", two: ["limit", "done"], pool: ["a", "b"] },
  ] satisfies { why: string; two: Ending[]; pool: string[] }[];
  it.each((["agent", "ask"] as const).flatMap((mode) => moved.map((row) => ({ mode, ...row }))))(
    "a turn that began in the lane's chat and ended in another ($mode, $why): the other is told the thread, the first goes on where it stood",
    async ({ mode, two, pool }) => {
      const { f, had } = forgetfulVendor({ two }, { profiles: pool, maxRetries: 1 });
      const turn = thread(f);
      await turn("one", TURNS[mode]);
      const ended = await turn("two", TURNS[mode]);
      expect(ended).toMatchObject({
        ended: "succeeded",
        receipts: [["packet", "partial"]],
        kinds: ["native_resume", "packet"],
        // Only the chat that was left held the first turn.
        handoff: expect.stringMatching(/one-PROMPT[^]*one is done/),
      });
      expect(ended.handoff).not.toContain("two-PROMPT");
      for (const told of ["two-PROMPT", "- shell — ls (completed)"])
        expect(f.spawns.at(-1)!.prompt).toContain(told);
      expect(lastTold(turn.runs.get("two")!)).toMatchObject({ kind: "packet", packet_turns: 1 });
      expect(resumes(f)).toEqual([
        ["one", null],
        ["two", "chat-one1"],
        ["two", null],
      ]);
      expect(existsSync(chatOf(turn.runs.get("one")!))).toBe(true);
      // The other one is in the lane of the account the turn ended on.
      const lane = join("lanes", "th", `fake-${pool.at(-1)}`, "home");
      expect(chatOf(turn.runs.get("two")!)).toContain(lane);
      // The first one's lane is still at the first turn, whose record names it.
      const three = await turn("three", TURNS[mode], "a");
      expect(three).toEqual(briefed([], "two"));
      expect(three.handoff).toContain("two is done");
      expect(three.handoff).not.toContain("one-PROMPT");
      expect(resumes(f).at(-1)).toEqual(["three", "chat-one1"]);
      expect(had.at(-1)).toEqual(["three", ["one", "two"]]);
    },
  );

  /** The person stops the turn while its process is at work. */
  const stopped = (): Partial<RunInput> => {
    const stop = new AbortController();
    const onHarnessEvent: RunInput["onHarnessEvent"] = ({ type }) => {
      if (type === "tool_result") stop.abort();
    };
    return { signal: stop.signal, onHarnessEvent };
  };
  const cutShort = [
    {
      second: "was refused at its first request on a, and b answered",
      two: ["only opened", "done"],
    },
    { second: "ran into a's limit at work, and b took over", two: ["limit", "done"] },
    { second: "was stopped at work on a", two: ["done"], stop: true },
  ] satisfies { second: string; two: Ending[]; stop?: true }[];
  /** Two rules meet on a lane: what its session has seen of the thread, and whether the CLI still
   * has that session. The first says what a return is told, and the second when it is told all. */
  it.each(cutShort.flatMap((row) => [true, false].map((kept) => ({ ...row, kept }))))(
    "the second turn $second; a's chat still there: $kept",
    async ({ two, stop, kept }) => {
      const { f, had } = forgetfulVendor({ two }, { profiles: ["a", "b"], maxRetries: 1 });
      const turn = thread(f);
      expect(await turn("one", TURNS.agent)).toEqual(opened);
      await turn("two", { ...TURNS.agent, ...(stop ? stopped() : {}) });
      expect(f.spawns.filter(({ label }) => label === "two").map(({ profile }) => profile)).toEqual(
        stop ? ["a"] : ["a", "b"],
      );
      if (!kept) rmSync(chatOf(turn.runs.get("one")!));
      const back = await turn("three", TURNS.agent, "a");
      expect(back).toEqual(kept ? briefed([], "two") : briefed([CHANGED], "one", "two"));
      expect(back.handoff!.includes("one-PROMPT")).toBe(!kept);
      if (!stop) expect(back.handoff).toContain("two is done");
      expect(resumes(f).at(-1)).toEqual(["three", kept ? "chat-one1" : null]);
      expect(had.at(-1)).toEqual(["three", kept ? ["one", "two"] : []]);
      expect(await turn("four", TURNS.agent, "a")).toEqual(resumed);
    },
  );

  it.each([true, false])(
    "the thread's first turn was stopped, its chat still there: %s; the next turn is told it",
    async (kept) => {
      const { f, had } = forgetfulVendor();
      const turn = thread(f);
      await turn("one", { ...TURNS.agent, ...stopped() });
      if (!kept) rmSync(chatOf(turn.runs.get("one")!));
      expect(await turn("two", TURNS.agent)).toEqual(briefed(kept ? [] : [CHANGED], "one"));
      expect(resumes(f).at(-1)).toEqual(["two", kept ? "chat-one1" : null]);
      expect(had.at(-1)).toEqual(["two", kept ? ["one"] : []]);
      expect(await turn("three", TURNS.agent)).toEqual(resumed);
    },
  );

  it("a turn that was told the thread at its start is not told it twice by a retry", async () => {
    const { f } = forgetfulVendor(
      { two: ["chat away", "done"] },
      { profiles: ["a", "b"], maxRetries: 1 },
    );
    const turn = thread(f);
    await turn("one", TURNS.agent, "a");
    const stamps: unknown[] = [];
    const onContinuityResolved = (_turn: string, said: unknown) => void stamps.push(said);
    expect(await turn("two", { ...TURNS.agent, onContinuityResolved }, "b")).toMatchObject({
      ended: "succeeded",
      kinds: ["packet", "packet"],
      handoff: expect.stringContaining("one-PROMPT"),
    });
    const { prompt } = f.spawns.at(-1)!;
    expect(prompt.split("context for this thread is at:")).toHaveLength(2);
    expect(prompt).toContain("- shell — ls (completed)");
    // The retry stays on "b", so the turn still says which account it left.
    const from = { harness: "fake", profileId: "a" };
    expect(lastTold(turn.runs.get("two")!)).toMatchObject({
      kind: "packet",
      packet_turns: 1,
      lane_switched_from: from,
    });
    expect(stamps.at(-1)).toMatchObject({
      kind: "packet",
      packetTurns: 1,
      laneSwitchedFrom: from,
    });
  });

  it.each(["agent", "ask"] as const)(
    "back on an earlier account, a retry that loses its chat is told the whole thread in one record (%s)",
    async (mode) => {
      const { f, had } = forgetfulVendor(
        { three: ["chat away", "done"] },
        { profiles: ["a", "b"], maxRetries: 1 },
      );
      const turn = thread(f);
      await turn("one", TURNS[mode], "a");
      await turn("two", TURNS[mode], "b");
      const stamps: unknown[] = [];
      const onContinuityResolved = (_turn: string, said: unknown) => void stamps.push(said);
      // The first try changes the tree, so a second reading of it is not the turn's start.
      const onHarnessEvent = () => writeFileSync(join(f.root, "made.txt"), "by three\n");
      const three = await turn(
        "three",
        { ...TURNS[mode], onContinuityResolved, onHarnessEvent },
        "a",
      );
      expect(three).toMatchObject({
        ended: "succeeded",
        receipts: [["packet", "partial"]],
        kinds: ["packet", "packet"],
        handoff: expect.stringMatching(/one-PROMPT[^]*one is done[^]*two-PROMPT[^]*two is done/),
      });
      expect(resumes(f).slice(2)).toEqual([
        ["three", "chat-one1"],
        ["three", null],
      ]);
      expect(had.at(-1)).toEqual(["three", []]);
      // The retry's prompt is the first one with the other record in its place, then the work.
      const run = turn.runs.get("three")!;
      const [first, retry] = f.spawns.slice(-2).map(({ prompt }) => prompt);
      const withoutPath = (prompt: string) =>
        prompt.replace(/(is at: ).+?( — read it before answering)/, "$1…$2");
      expect(withoutPath(retry!).startsWith(withoutPath(first!))).toBe(true);
      expect(retry!.split("context for this thread is at:")).toHaveLength(2);
      const record = join(attemptOf(run), "continuation", "thread-try1.md");
      for (const told of ["three-PROMPT", record, "- shell — ls (completed)"])
        expect(retry).toContain(told);
      // The workspace is still the one the turn's start found, as its first record said.
      const began = readFileSync(/thread is at: (.+?) — read it/.exec(first!)![1]!, "utf8");
      expect(three.handoff).toContain(/## Workspace anchor\n\nHEAD .+/.exec(began)![0]);
      const from = { harness: "fake", profileId: "b" };
      expect(lastTold(run)).toMatchObject({
        kind: "packet",
        packet_turns: 2,
        lane_switched_from: from,
      });
      expect(stamps).toMatchObject([
        { kind: "packet", packetTurns: 1, laneSwitchedFrom: from },
        { kind: "packet", packetTurns: 2, laneSwitchedFrom: from },
      ]);
    },
  );

  it("an Agent in a copy of its own never had the thread's chat to lose: it is briefed, not refused", async () => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    await turn("one", TURNS.agent);
    rmSync(chatOf(turn.runs.get("one")!));
    expect(await turn("two", { inPlace: false })).toEqual(briefed([], "one"));
    expect(had.at(-1)).toEqual(["two", []]);
  });

  const altered = (change: Partial<SessionCapsule>) => (attempt: string) =>
    writeSessionCapsule(attempt, { ...readSessionCapsule(attempt)!, ...change });
  it.each([
    { left: "no record", edit: (attempt: string) => rmSync(sessionCapsulePath(attempt)) },
    {
      left: "the record of a process cut off at work",
      edit: altered({ file: null, mtimeMs: null }),
    },
    { left: "another chat's record", edit: altered({ nativeSessionId: "chat-other" }) },
    { left: "another account's record", edit: altered({ holderProfileId: "b" }) },
  ])("the lane's last turn left $left: an earlier turn's never stands in", async ({ edit }) => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    await turn("one", TURNS.agent);
    expect(await turn("two", TURNS.agent)).toEqual(resumed);
    edit(attemptOf(turn.runs.get("two")!));
    // The chat itself is where both turns left it.
    expect(existsSync(chatOf(turn.runs.get("one")!))).toBe(true);
    expect(await turn("three", TURNS.agent)).toEqual(briefed([UNKNOWN], "one", "two"));
    expect(had.at(-1)).toEqual(["three", []]);
  });

  it.each(["on the lane", "stopped before any answer"])(
    "a last turn (%s) whose attempts cannot be listed: a new chat is briefed, the turn does not fail",
    async (last) => {
      const { f, had } = forgetfulVendor();
      const turn = thread(f);
      await turn("one", { ...TURNS.agent, ...(last === "on the lane" ? {} : stopped()) });
      const attempts = join(turn.runs.get("one")!.result.runDir, "attempts");
      rmSync(attempts, { recursive: true });
      // Something is there, and the file system refuses to list it.
      writeFileSync(attempts, "");
      expect(await turn("two", TURNS.agent)).toEqual(briefed([UNKNOWN], "one"));
      expect(had.at(-1)).toEqual(["two", []]);
    },
  );

  it("a Deep Scan scout opens a briefed chat of its own and leaves the thread's alone", async () => {
    const { f, had } = forgetfulVendor();
    const turn = thread(f);
    await turn("work", TURNS.agent);
    const scan = await turn("scan", { ...TURNS.ask, deepScan: true, n: 1 });
    expect(scan).toEqual(briefed([], "work"));
    expect(resumes(f).at(-1)).toEqual(["scan", null]);
    expect(await turn("more", TURNS.agent)).toEqual(briefed([], "scan"));
    expect(resumes(f).at(-1)).toEqual(["more", "chat-work1"]);
    expect(had.at(-1)).toEqual(["more", ["work"]]);
  });
});
