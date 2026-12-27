/**
 * #839: a CLI that binds a conversation to the folder it was created in. The scripted
 * vendor does what Antigravity 1.6.1 does: a resumed conversation keeps running commands
 * in that folder, whichever folder its new process starts in, even after it is deleted.
 * Where a process is comes from the system (`folderOf`), never from the code under test.
 * A second CLI, `plain`, resumes a conversation in any folder, as the others do.
 * Real Orchestrator runs and the daemon's own thread rows; no vendor calls.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
import type { HarnessAdapter } from "@claudexor/core";
import type { HarnessRunSpec, RawContextPacket, Session } from "@claudexor/schema";
import { sha256 } from "@claudexor/util";
import { ensureThreadWorktree, retainedEnvelopeOfRun } from "@claudexor/workspace";
import {
  makeSessionRecord,
  resumeMapAutoFrom,
  resumeMapFrom,
} from "../../daemon/src/thread-lane-checkpoints.js";
import {
  threadContinuityContext,
  threadRunResumeInputs,
} from "../../cli/src/thread-continuity-context.js";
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
import {
  resumeRootRefusal,
  samePath,
  sessionOriginCwd,
  workedElsewhere,
} from "./native-session-root.js";
import type { RunInput } from "./orchestrator.js";
import { readSessionCapsule, startedCapsule } from "./session-capsule.js";

const roots: string[] = [];
afterEach(
  () => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })),
  0,
); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

function scratch(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-session-root-")));
  roots.push(root);
  return root;
}

/** The folder a process started in `cwd` really is in, as the system answers. */
const folderOf = (cwd: string): string =>
  execFileSync("/bin/pwd", ["-P"], { cwd, encoding: "utf8" }).trim();

/** "never starts" and "refused" end before a session exists: a crash, a usage limit. */
type Ending = "done" | "limit" | "crash" | "never starts" | "refused";

/** What a process that reads no path answers an implementation with: a patch over the text
 * it was sent. */
function readmePatch({ packet_hash, base_tree_sha, readable_files }: RawContextPacket) {
  const patch = [
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1 +1 @@",
    "-fixture",
    "+answered",
    "",
  ].join("\n");
  const { path, blob_oid } = readable_files.find((file) => file.path === "README.md")!;
  return {
    schema_version: 1 as const,
    context_packet_hash: packet_hash,
    base_tree_sha,
    patch,
    patch_hash: sha256(patch),
    touched_paths: [{ path, expected_blob_oid: blob_oid }],
  };
}

/** Each process of a run ends as `endings` says for its label; the last one repeats.
 * `shell` is where every started process's commands really ran. */
function boundVendor(
  endings: Record<string, Ending[]> = {},
  opts: Partial<Parameters<typeof chainFixture>[0]> = {},
) {
  const homes = new Map<string, string>();
  const shell: { label: string; folder: string; ran: boolean }[] = [];
  const f = chainFixture({ profiles: ["a"], ...opts }, function* ({ label, nth, resume, ...ctx }) {
    const { harness, spec, emit } = ctx;
    const ways = endings[label] ?? ["done"];
    const ending = ways[Math.min(nth, ways.length) - 1]!;
    if (ending === "never starts") return yield* crash(emit);
    if (ending === "refused") return yield* limitStop(emit);
    const conversation = resume ?? `conv-${label}${nth}`;
    const kept = harness === "fake" ? homes.get(conversation) : undefined;
    const folder = kept ?? folderOf(spec.cwd);
    homes.set(conversation, folder);
    const ran = existsSync(folder);
    shell.push({ label, folder, ran });
    if (ran && spec.access !== "readonly")
      writeFileSync(join(folder, `from-${label}${nth}.txt`), `${label}\n`);
    yield emit({
      type: "started",
      observed_model: ctx.model ?? "m1",
      payload: { native_session_id: conversation },
    });
    const command = { name: "run_command", kind: "command" as const };
    const pwd = { ...command, use_id: "c1", target: "pwd -P" };
    yield emit({ type: "tool_call", tool: pwd });
    yield emit({ type: "tool_result", tool: { ...pwd, status: ran ? "ok" : "error" } });
    if (ending === "done") {
      const sent = spec.raw_context_packet;
      if (sent) yield emit({ type: "patch_produced", patch_envelope: readmePatch(sent) });
      yield emit({ type: "message", text: `${label} is done`, final: true });
      return yield emit({ type: "completed" });
    }
    // What the stop cut off: a command whose effect nobody saw.
    yield emit({ type: "tool_call", tool: { ...command, use_id: "c2", target: "npm test" } });
    yield* ending === "limit" ? limitStop(emit) : crash(emit);
  });
  // Plan turns too: they observe their session on a path of their own.
  const planning = (cli: HarnessAdapter): HarnessAdapter => ({
    ...cli,
    continuity: undefined,
    async discover() {
      const manifest = await cli.discover();
      return { ...manifest, capabilities: { ...manifest.capabilities, plan: true } };
    },
    async doctor(spec) {
      const report = await cli.doctor(spec);
      return { ...report, enabled_intents: [...report.enabled_intents, "plan"] };
    },
  });
  f.adapter = { ...planning(f.adapter), resumeKeepsCreationCwd: true };
  f.others = f.others.map(planning);
  /** The same CLI under an engine that recorded no folder and resumed anywhere. */
  const earlier = { ...f.adapter, resumeKeepsCreationCwd: undefined };
  return { f, shell, root: realpathSync(f.root), earlier };
}

/** Why this run's saved conversation was not resumed, as the run itself disclosed it. */
const refusals = (run: ChainRun) =>
  run.events.flatMap((event) => {
    const code = (event.payload["payload"] as { code?: string } | undefined)?.code;
    return event.type === "harness.event" && code?.startsWith("native_session_root") ? [code] : [];
  });
const carriers = (run: ChainRun) => run.receipts.map((r) => [r["carrier"], r["workspace"]]);
const resumes = (f: ChainFixture) => f.spawns.map(({ label, resume }) => [label, resume]);
const capsuleOf = (run: ChainRun) =>
  readSessionCapsule(join(run.result.runDir, "attempts", "a01"))!;
const RETAIN = { continuation: { retain: true } };

/** How the folder note begins: which of the recorded work may be elsewhere. */
const LEAD = {
  tree: "This process runs in a different working tree than the previous one",
  session: "The previous process may have worked in another folder",
  earlier: "The previous process ran in this folder, but earlier recorded work was",
};
const FOLDER_LINE = "Recorded work may have been done in another folder";
/** The saved patch a prompt points at, read as the process would read it. */
const namedPatch = (prompt: string): string | null => {
  const file = /saved patch.* is at: (.+)/.exec(prompt)?.[1];
  return file ? readFileSync(file, "utf8") : null;
};
/** The thread record a process was given, read now: the file its prompt names, or the text its
 * prompt leads with. */
const threadRecord = (prompt: string): string | null => {
  const file = /context for this thread is at: (.+?) — read it/.exec(prompt)?.[1];
  if (file) return readFileSync(file, "utf8");
  const [lead, question] = prompt.split("## The question to answer now");
  return question === undefined ? null : lead!;
};
/** Work trees of one project, each at its real path. */
const workTrees = async (f: ChainFixture, ...ids: string[]) => {
  const trees: string[] = [];
  for (const id of ids) trees.push(realpathSync((await ensureThreadWorktree(f.root, id)).path));
  return trees;
};
const ask = { mode: "ask", access: "readonly" } as const;

describe("Continue and the folder a saved conversation is bound to", () => {
  it.each(["kept", "deleted"] as const)(
    "another folder: a new conversation there, briefed from the recorded work (old folder %s)",
    async (old) => {
      const { f, shell, root } = boundVendor({ A: ["limit"] });
      const a = await runLabelled(f, "A", RETAIN);
      const treeA = shell[0]!.folder;
      expect(capsuleOf(a)).toMatchObject({ nativeSessionId: "conv-A1", originCwd: treeA });
      if (old === "deleted") rmSync(treeA, { recursive: true, force: true });
      const b = await runLabelled(f, "B", {
        inPlace: true,
        prompt: "Also add tests",
        continuation: continuing(a, WORK_ORDER),
      });
      expect(b.result.lifecycle, b.result.summary).toBe("succeeded");
      expect(shell.at(-1)).toEqual({ label: "B", folder: root, ran: true });
      expect(existsSync(join(treeA, "from-B1.txt"))).toBe(false);
      // Same account and model; only the conversation is new, bound to this folder.
      const spawn = f.spawns.at(-1)!;
      expect(spawn).toMatchObject({ resume: null, profile: "a", model: "m1", cwd: f.root });
      expect(capsuleOf(b)).toMatchObject({ nativeSessionId: "conv-B1", originCwd: root });
      expect(carriers(b)).toEqual([["packet", "different_root"]]);
      expect(refusals(b)).toEqual(["native_session_root_changed"]);
      const receipt = b.events.find((event) => event.type === "run.continuity")!;
      expect(receipt.payload["move_note"]).toContain(`(${treeA}), and this run works in ${f.root}`);
      for (const told of [
        WORK_ORDER,
        "Also add tests",
        "- run_command — pwd -P (completed)",
        "- run_command — npm test (unresolved: no result recorded)",
        LEAD.tree,
        `Work in ${f.root}:`,
        FOLDER_LINE,
      ])
        expect(spawn.prompt).toContain(told);
      expect(namedPatch(spawn.prompt)).toContain("from-A1.txt");
      expect(spawn.prompt).not.toContain("as it was left");
    },
  );

  it.each(["live project", "adopted copy"] as const)(
    "the same folder: the conversation continues, an in-run retry included (%s)",
    async (where) => {
      const inPlace = where === "live project";
      const { f, shell } = boundVendor({ A: ["limit"], B: ["crash", "done"] }, { maxRetries: 1 });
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
        ["B", "conv-A1"],
        ["B", "conv-A1"],
      ]);
      expect(new Set(shell.map(({ folder }) => folder)).size).toBe(1);
      expect(carriers(b)).toEqual([
        ["native", "same_root"],
        ["native", "same_root"],
      ]);
      expect(refusals(b)).toEqual([]);
      expect(f.spawns.at(-1)!.prompt).toContain("The workspace is as it was left.");
    },
  );

  it("a folder nobody recorded is unknown, wherever the conversation last started; the next one is known", async () => {
    const { f, shell, root, earlier } = boundVendor({ A: ["limit"], B: ["limit"], C: ["limit"] });
    const bound = f.adapter;
    f.adapter = earlier;
    const a = await runLabelled(f, "A", RETAIN);
    const treeA = shell[0]!.folder;
    const b = await runLabelled(f, "B", { inPlace: true, continuation: continuing(a, WORK_ORDER) });
    // B asked for the project folder and its record says so; its commands ran in A's.
    expect(shell[1]).toEqual({ label: "B", folder: treeA, ran: true });
    expect(capsuleOf(b)).toMatchObject({ nativeSessionId: "conv-A1", cwd: f.root });
    expect(capsuleOf(b)).not.toHaveProperty("originCwd");
    rmSync(treeA, { recursive: true, force: true });

    f.adapter = bound;
    const c = await runLabelled(f, "C", {
      inPlace: true,
      continuation: continuing(b, WORK_ORDER, [a]),
    });
    expect(refusals(c)).toEqual(["native_session_root_unknown"]);
    expect(carriers(c)).toEqual([["packet", "same_root"]]);
    expect(shell.at(-1)).toEqual({ label: "C", folder: root, ran: true });
    const { prompt } = f.spawns.at(-1)!;
    expect(prompt).toContain(LEAD.session);
    expect(prompt).toContain(`Work in ${f.root}:`);
    expect(prompt).not.toContain("as it was left");

    const d = await runLabelled(f, "D", {
      inPlace: true,
      continuation: continuing(c, WORK_ORDER, [b, a]),
    });
    expect(refusals(d)).toEqual([]);
    expect(resumes(f).at(-1)).toEqual(["D", "conv-C1"]);
    // The resumed conversation was told of A and B when it began.
    expect(f.spawns.at(-1)!.prompt).toContain("The workspace is as it was left.");
  });

  it("a kept copy is where the work is, which does not put a later conversation there", async () => {
    const { f, shell, root } = boundVendor({ A: ["limit"] });
    const a = await runLabelled(f, "A", RETAIN);
    const b = await runLabelled(f, "B", {
      ...ask,
      prompt: "Explain what is left",
      continuation: continuing(a, WORK_ORDER),
    });
    const c = await runLabelled(f, "C", {
      prompt: "Finish it",
      continuation: {
        ...continuing(b, WORK_ORDER, [a]),
        adopt: retainedEnvelopeOfRun(a.result.runDir, a.result.runId),
      },
    });
    expect(c.result.lifecycle, c.result.summary).toBe("succeeded");
    const treeA = shell[0]!.folder;
    expect(shell.map(({ folder }) => folder)).toEqual([treeA, root, treeA]);
    // The receipt is about the work's tree: C is in it, B's conversation was not.
    expect(carriers(c)).toEqual([["packet", "same_root"]]);
    expect(refusals(c)).toEqual(["native_session_root_changed"]);
    const { prompt, cwd } = f.spawns.at(-1)!;
    expect(prompt).toContain(LEAD.session);
    expect(prompt).toContain(`Work in ${cwd}:`);
    // Nothing to fetch: what A left is in this very tree.
    expect(namedPatch(prompt)).toBeNull();
    const patch = readFileSync(join(c.result.runDir, "final", "patch.diff"), "utf8");
    expect(patch).toContain("from-A1.txt");
    expect(patch).toContain("from-C1.txt");
  });

  it.each([false, true])(
    "a link put in the kept copy's place is another folder (an Ask in between: %s)",
    async (asked) => {
      const { f, shell } = boundVendor({ A: ["limit"] }, { others: ["plain"] });
      const a = await runLabelled(f, "A", RETAIN);
      let continuation = continuing(a, WORK_ORDER);
      if (asked) {
        const q = await runLabelled(f, "Q", { ...ask, continuation });
        continuation = continuing(q, WORK_ORDER, [a]);
      }
      const treeA = shell[0]!.folder;
      const there = (await workTrees(f, "there"))[0]!;
      rmSync(treeA, { recursive: true, force: true });
      symlinkSync(there, treeA);
      // A still holds its copy by a path that now leads to the folder B works in.
      const held = retainedEnvelopeOfRun(a.result.runDir, a.result.runId)!;
      expect(realpathSync(held.envelope.worktree_path)).toBe(there);
      const b = await runLabelled(f, "B", {
        inPlace: true,
        executionRoot: there,
        harnesses: ["plain"],
        continuation,
      });
      expect(b.result.lifecycle, b.result.summary).toBe("succeeded");
      expect(shell.at(-1)).toEqual({ label: "B", folder: there, ran: true });
      expect(carriers(b)).toEqual([["packet", "different_root"]]);
      const { prompt } = f.spawns.at(-1)!;
      for (const told of [LEAD.tree, `Work in ${there}:`, FOLDER_LINE])
        expect(prompt).toContain(told);
      expect(namedPatch(prompt)).toContain("from-A1.txt");
      expect(prompt).not.toContain("as it was left");
    },
  );

  // Another CLI resumes nothing here, yet the recorded work is in the first folder all the same.
  it.each([
    { moved: "the link", next: "fake", refused: ["native_session_root_changed"] },
    { moved: "the link", next: "plain", refused: [] },
    { moved: "the folder behind it", next: "fake", refused: ["native_session_root_changed"] },
    { moved: "the folder behind it", next: "plain", refused: [] },
  ])(
    "a caller's link names its folder at launch: once $moved leads elsewhere, the same path is another folder ($next)",
    async ({ moved, next, refused }) => {
      const { f, shell } = boundVendor({ A: ["limit"], B: ["limit"] }, { others: ["plain"] });
      const trees = await workTrees(f, "one", "two");
      const link = join(scratch(), "current");
      symlinkSync(trees[0]!, link);
      const here = { inPlace: true, executionRoot: link };
      const a = await runLabelled(f, "A", { ...here, ...RETAIN });
      const b = await runLabelled(f, "B", { ...here, continuation: continuing(a, WORK_ORDER) });
      const replaced = moved === "the link" ? link : trees[0]!;
      rmSync(replaced, { recursive: true, force: true });
      symlinkSync(trees[1]!, replaced);
      const c = await runLabelled(f, "C", {
        ...here,
        harnesses: [next],
        continuation: continuing(b, WORK_ORDER, [a]),
      });
      expect(c.result.lifecycle, c.result.summary).toBe("succeeded");
      expect(f.spawns.map(({ cwd }) => cwd)).toEqual([link, link, link]);
      expect(resumes(f)).toEqual([
        ["A", null],
        ["B", "conv-A1"],
        ["C", null],
      ]);
      expect(shell.map(({ folder }) => folder)).toEqual([trees[0], trees[0], trees[1]]);
      expect([refusals(b), refusals(c)]).toEqual([[], refused]);
      expect(carriers(c)).toEqual([["packet", "different_root"]]);
      const { prompt } = f.spawns.at(-1)!;
      for (const told of [LEAD.tree, `Work in ${link}:`, FOLDER_LINE])
        expect(prompt).toContain(told);
      expect(namedPatch(prompt)).toContain("from-B1.txt");
      expect(prompt).not.toContain("as it was left");
    },
  );

  it("`link/..` is the folder a process starts in there, not the one its name suggests", async () => {
    const { f, shell } = boundVendor({ A: ["limit"], B: ["limit"] });
    const [one, two] = (await workTrees(f, "one", "two")) as [string, string];
    mkdirSync(join(two, "child"));
    symlinkSync(join(two, "child"), join(one, "link"));
    // Spelled by hand: `join` would drop `link/..` from the name.
    const spelled = `${one}/link/..`;
    expect(folderOf(spelled)).toBe(two);
    const a = await runLabelled(f, "A", { ...ask, executionRoot: spelled, ...RETAIN });
    expect(f.spawns[0]!.cwd).toBe(spelled);
    expect(capsuleOf(a)).toMatchObject({ originCwd: two });
    const b = await runLabelled(f, "B", {
      ...ask,
      executionRoot: two,
      continuation: continuing(a, WORK_ORDER),
    });
    const c = await runLabelled(f, "C", {
      ...ask,
      executionRoot: one,
      continuation: continuing(b, WORK_ORDER, [a]),
    });
    expect(c.result.lifecycle, c.result.summary).toBe("succeeded");
    expect(resumes(f)).toEqual([
      ["A", null],
      ["B", "conv-A1"],
      ["C", null],
    ]);
    expect(shell.map(({ folder }) => folder)).toEqual([two, two, one]);
    expect([refusals(b), refusals(c)]).toEqual([[], ["native_session_root_changed"]]);
  });

  const accounts = { profiles: ["a", "b"] };
  const later = [
    {
      next: "an Ask's fallback model",
      opts: { fallbackModel: "m2" },
      how: ask,
      first: "never starts",
      lead: LEAD.tree,
    },
    {
      next: "another account when the first is refused before it starts",
      opts: accounts,
      how: { inPlace: true },
      first: "refused",
      lead: LEAD.tree,
    },
    {
      next: "another account after the first worked here",
      opts: accounts,
      how: { inPlace: true },
      first: "limit",
      lead: LEAD.earlier,
    },
  ] as const;
  it.each(later)(
    "the folder note reaches $next, in the same run",
    async ({ opts, how, first, lead }) => {
      const { f, shell, root } = boundVendor({ A: ["limit"], B: [first, "done"] }, { ...opts });
      const a = await runLabelled(f, "A", { credentialProfileId: "a", ...RETAIN });
      const b = await runLabelled(f, "B", { ...how, continuation: continuing(a, WORK_ORDER) });
      expect(b.result.lifecycle, b.result.summary).toBe("succeeded");
      expect(resumes(f)).toEqual([
        ["A", null],
        ["B", null],
        ["B", null],
      ]);
      expect(shell.at(-1)).toEqual({ label: "B", folder: root, ran: true });
      const { prompt, cwd } = f.spawns.at(-1)!;
      for (const told of [lead, `Work in ${cwd}:`, FOLDER_LINE]) expect(prompt).toContain(told);
      expect(namedPatch(prompt)).toContain("from-A1.txt");
      expect(prompt).not.toContain("as it was left");
    },
  );

  it.each([
    { where: "a third folder", tree: 2, account: "a", lead: LEAD.tree, patch: "B" },
    { where: "the first folder again", tree: 0, account: "a", lead: LEAD.tree, patch: "B" },
    {
      where: "the second on another account",
      tree: 1,
      account: "b",
      lead: LEAD.earlier,
      patch: "A",
    },
  ])(
    "a chain through two folders, then $where: whose work is elsewhere, and its newest patch",
    async ({ tree, account, lead, patch }) => {
      const { f, shell } = boundVendor({ A: ["limit"], B: ["limit"] }, accounts);
      const trees = await workTrees(f, "one", "two", "three");
      const at = (index: number, credentialProfileId: string) => ({
        inPlace: true,
        executionRoot: trees[index]!,
        credentialProfileId,
      });
      const a = await runLabelled(f, "A", { ...at(0, "a"), ...RETAIN });
      const b = await runLabelled(f, "B", {
        ...at(1, "a"),
        continuation: continuing(a, WORK_ORDER),
      });
      const c = await runLabelled(f, "C", {
        ...at(tree, account),
        continuation: continuing(b, WORK_ORDER, [a]),
      });
      expect(c.result.lifecycle, c.result.summary).toBe("succeeded");
      expect(resumes(f).at(-1)).toEqual(["C", null]);
      expect(shell.map(({ folder }) => folder)).toEqual([trees[0], trees[1], trees[tree]]);
      const { prompt } = f.spawns.at(-1)!;
      for (const told of [lead, `Work in ${trees[tree]}:`, FOLDER_LINE])
        expect(prompt).toContain(told);
      expect(namedPatch(prompt)).toContain(`from-${patch}1.txt`);
      expect(prompt).not.toContain("as it was left");
    },
  );
});

describe("thread turns and the folder a saved conversation is bound to", () => {
  /** Runs turns of one thread over the rows and resume maps the daemon keeps. */
  function thread(f: ChainFixture) {
    type Checkpoint = { harness_id: string; profile_id: string | null; turn_id: string };
    const turns: { id: string; prompt: string; run_id: string | null; created_at: string }[] = [];
    // One account per harness in these threads, so one row and one checkpoint each.
    const sessions = new Map<string, Session>();
    const checkpoints = new Map<string, Checkpoint>();
    const runDirs = new Map<string, string>();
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
      (harness, session, model, profile = null, originCwd) => {
        const row = sessions.get(harness);
        sessions.set(
          harness,
          makeSessionRecord(row, "th", harness, session, model, profile, originCwd),
        );
        if (answered)
          checkpoints.set(harness, { harness_id: harness, profile_id: profile, turn_id: answered });
        else if (row?.native_session_id !== session) checkpoints.delete(harness);
      };
    return async (label: string, input: Partial<RunInput>) => {
      const created_at = `2026-12-01T00:00:0${turns.length}Z`;
      const turn = { id: label, prompt: `${label}-PROMPT`, run_id: null as string | null };
      turns.push({ ...turn, created_at });
      let stamp: [kind: string, turns: number] | undefined;
      const run = await runLabelled(f, label, {
        prompt: turn.prompt,
        threadId: "th",
        threadContinuity: threadContinuityContext({
          threads,
          threadId: "th",
          turnId: label,
          profileId: null,
          recordedRunDir: (runId) => runDirs.get(runId),
        }),
        ...threadRunResumeInputs(threads, "th", null),
        onSessionObserved: record(null),
        onSessionAnswered: record(label),
        onContinuityResolved: (_turnId, { kind, packetTurns }) => {
          stamp = [kind, packetTurns];
        },
        ...input,
      });
      turns.at(-1)!.run_id = run.result.runId;
      runDirs.set(run.result.runId, run.result.runDir);
      expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
      const told = run.events.filter(({ type }) => type === "session.continuity");
      return {
        refusals: refusals(run),
        /** What each attempt was given of the thread, by its own event. */
        told: told
          .map(({ payload: p }) => [p["attempt_id"], p["kind"], p["packet_turns"]])
          .sort(([a], [b]) => String(a).localeCompare(String(b))),
        /** Why a process got no record it needed, when it could not be given one. */
        failed: told.flatMap(({ payload }) => (payload["degraded"] ? [payload["reason"]] : [])),
        /** What the turn itself says; the daemon keeps the last one it is given. */
        stamp,
        /** The record files of this run. */
        packets: readdirSync(join(run.result.runDir, "context"))
          .filter((name) => name.startsWith("THREAD"))
          .sort(),
        handoff: threadRecord(f.spawns.at(-1)!.prompt),
      };
    };
  }
  const native = {
    refusals: [],
    told: [["a01", "native_resume", 0]],
    failed: [],
    stamp: ["native_resume", 0],
    packets: [],
    handoff: null,
  };
  /** What each process of a turn resumed and was told, read once the turn is over: the thread's
   * turns its record names and whether it warns that their work may be in another folder. */
  const participants = (f: ChainFixture, turn: string, thread: readonly string[]) =>
    f.spawns
      .filter(({ label }) => label === turn)
      .map(({ harness, resume, prompt }) => {
        const record = threadRecord(prompt) ?? "";
        const turns = thread.filter((id) => record.includes(`${id}-PROMPT`));
        return { harness, resume, turns, warned: record.includes(FOLDER_LINE) };
      })
      .sort((a, b) => `${a.harness} ${a.resume}`.localeCompare(`${b.harness} ${b.resume}`));

  it.each(["ask", "plan"] as const)(
    "%s in the project, then Agent in the thread's own copy: the history is handed over there, once",
    async (mode) => {
      const { f, shell, root } = boundVendor();
      const turn = thread(f);
      const copy = (await ensureThreadWorktree(f.root, "th")).path;
      await turn("first", { mode, access: "readonly" });
      const moved = await turn("agent", { inPlace: true, executionRoot: copy });
      expect(moved).toMatchObject({
        refusals: ["native_session_root_changed"],
        told: [["a01", "packet", 1]],
        handoff: expect.stringContaining("first-PROMPT"),
      });
      expect(moved.handoff).toContain(FOLDER_LINE);
      expect(await turn("again", { inPlace: true, executionRoot: copy })).toEqual(native);
      expect(resumes(f)).toEqual([
        ["first", null],
        ["agent", null],
        ["again", "conv-agent1"],
      ]);
      const inCopy = realpathSync(copy);
      expect(shell.map(({ folder }) => folder)).toEqual([root, inCopy, inCopy]);
    },
  );

  it("a relinked project: the next turn starts there and is told what the last one answered", async () => {
    const { f, shell } = boundVendor();
    const turn = thread(f);
    await turn("before", ask);
    const project = join(scratch(), "project");
    mkdirSync(project);
    execFileSync("git", ["clone", "-q", f.root, project]);
    const moved = await turn("after", { ...ask, repoRoot: project });
    expect(moved).toMatchObject({
      refusals: ["native_session_root_changed"],
      told: [["a01", "packet", 1]],
    });
    for (const told of ["before-PROMPT", "before is done", FOLDER_LINE])
      expect(moved.handoff).toContain(told);
    expect(resumes(f).at(-1)).toEqual(["after", null]);
    expect(shell.at(-1)!.folder).toBe(project);
  });

  /** The same CLI as a process that reads no path: its prompt carries the record itself. */
  const readsNoPath = (cli: HarnessAdapter): HarnessAdapter => ({
    ...cli,
    async discover() {
      const manifest = await cli.discover();
      const implementation_transport = "git_patch_envelope" as const;
      return { ...manifest, capabilities: { ...manifest.capabilities, implementation_transport } };
    },
  });

  it.each(["a file", "its prompt"])(
    "Council in another folder: each draft has the record its own lane lacks (the second in %s)",
    async (route) => {
      const { f } = boundVendor({}, { others: ["plain"] });
      // Both scripted logins have verified included service. The named fake account's
      // usual local-store probe alone leaves billing unknown and drops it from this pool.
      const probe = f.adapter.probeCredentialProfile!;
      const calls: { harness: string; spec: HarnessRunSpec }[] = [];
      const watch = (cli: HarnessAdapter): HarnessAdapter => ({
        ...cli,
        run(spec) {
          if (f.label.current === "council") calls.push({ harness: cli.id, spec });
          return cli.run(spec);
        },
      });
      f.adapter = watch({
        ...f.adapter,
        async probeCredentialProfile(...args) {
          return { ...(await probe(...args)), verification_source: "vendor" };
        },
      });
      f.others = f.others.map((cli) => watch(route === "its prompt" ? readsNoPath(cli) : cli));
      const turn = thread(f);
      const there = { ...ask, executionRoot: (await ensureThreadWorktree(f.root, "th")).path };
      const plain = { harnesses: ["plain"], models: { plain: "m2" } };
      await turn("first", ask);
      await turn("second", { ...ask, ...plain });
      await turn("third", ask);
      const council = { mode: "plan", council: true, n: 2, primaryHarness: "fake" } as const;
      expect(
        await turn("council", {
          ...there,
          ...council,
          harnesses: ["fake", "plain"],
          models: { fake: "m1", plain: "m2" },
        }),
      ).toMatchObject({
        refusals: Array(2).fill("native_session_root_changed"),
        told: [
          ["p01", "packet", 3],
          ["p02", "packet", 1],
          ["p03", "packet", 3],
        ],
        failed: [],
        stamp: ["packet", 3],
        packets: ["THREAD-p02.md", "THREAD-p03.md", "THREAD.md"],
      });
      const seat = ({ harness, spec }: (typeof calls)[number]) => [
        harness,
        spec.intent,
        spec.model_hint,
      ];
      expect(calls.slice(0, 2).map(seat).sort()).toEqual([
        ["fake", "plan", "m1"],
        ["plain", "plan", "m2"],
      ]);
      expect(calls.slice(2).map(seat)).toEqual([["fake", "synthesize", "m1"]]);
      const draft = calls.find(({ harness }) => harness === "plain")!.spec.prompt;
      if (route === "its prompt") {
        expect(draft).toContain("## The question to answer now");
        expect(draft).not.toContain("context for this thread is at:");
      } else {
        expect(draft).toContain("THREAD-p02.md — read it before answering.");
        expect(draft).not.toContain("third-PROMPT");
      }
      const asked = ["first", "second", "third", "council", "after"];
      // The primary drafts and merges, both times in a new conversation.
      const primary = { harness: "fake", resume: null, turns: asked.slice(0, 3), warned: true };
      const other = { harness: "plain", resume: "conv-second1", turns: ["third"], warned: false };
      expect(participants(f, "council", asked)).toEqual([primary, primary, other]);
      // Each lane goes on in its own session. The merge gave the answer, so the draft's lane stays
      // at the second turn and is told everything since.
      expect(await turn("after", there)).toEqual(native);
      expect(resumes(f).at(-1)).toEqual(["after", "conv-council3"]);
      await turn("last", { ...there, ...plain });
      expect(participants(f, "last", asked)).toEqual([{ ...other, turns: asked.slice(2) }]);
    },
  );

  const scan = { ...ask, deepScan: true } as const;
  it.each([
    { lane: "up to date", missed: [] },
    { lane: "behind", missed: ["second"] },
  ])(
    "Deep Scan in the thread's folder, its lane $lane: every explorer starts new with the record",
    async ({ missed }) => {
      const { f } = boundVendor({}, { others: ["plain"] });
      const turn = thread(f);
      await turn("first", ask);
      for (const label of missed) await turn(label, { ...ask, harnesses: ["plain"] });
      const asked = ["first", ...missed, "scan"];
      const all = asked.slice(0, -1);
      const { refusals, told, stamp } = await turn("scan", { ...scan, n: 3 });
      expect({ refusals, stamp }).toEqual({ refusals: [], stamp: ["packet", all.length] });
      expect(told.map(([, ...given]) => given)).toEqual(Array(3).fill(["packet", all.length]));
      const explorer = { harness: "fake", resume: null, turns: all, warned: false };
      expect(participants(f, "scan", asked)).toEqual(Array(3).fill(explorer));
      // The scan published nothing: the lane is where it was, and the scan is new to it too.
      await turn("after", ask);
      const goesOn = { ...explorer, resume: "conv-first1", turns: [...missed, "scan"] };
      expect(participants(f, "after", asked)).toEqual([goesOn]);
    },
  );

  it.each([1, 3])(
    "Deep Scan in another folder: all %i explorers start new with the record and publish nothing",
    async (n) => {
      const { f } = boundVendor();
      const turn = thread(f);
      const copy = (await ensureThreadWorktree(f.root, "th")).path;
      await turn("first", ask);
      expect(await turn("scan", { ...scan, n, executionRoot: copy })).toMatchObject({
        refusals: [],
        told: ["a01", "a02", "a03"].slice(0, n).map((id) => [id, "packet", 1]),
        stamp: ["packet", 1],
      });
      const explorer = { harness: "fake", resume: null, turns: ["first"], warned: true };
      expect(participants(f, "scan", ["first"])).toEqual(Array(n).fill(explorer));
      // The thread's conversation is still the first turn's: only the scan is new to it.
      const after = await turn("after", ask);
      expect(resumes(f).at(-1)).toEqual(["after", "conv-first1"]);
      expect(after).toMatchObject({ refusals: [], told: [["a01", "packet", 1]] });
      expect(after.handoff).toContain("scan-PROMPT");
      expect(after.handoff).not.toContain("first-PROMPT");
    },
  );

  it("a conversation an earlier engine recorded is handed over once, then kept", async () => {
    const { f, earlier } = boundVendor();
    const bound = f.adapter;
    const turn = thread(f);
    f.adapter = earlier;
    await turn("old", ask);
    f.adapter = bound;
    expect(await turn("new", ask)).toMatchObject({
      refusals: ["native_session_root_unknown"],
      told: [["a01", "packet", 1]],
      handoff: expect.stringContaining("old-PROMPT"),
    });
    expect(await turn("next", ask)).toEqual(native);
    expect(resumes(f).map(([, resume]) => resume)).toEqual([null, null, "conv-new1"]);
  });
});

describe("the recorded folder", () => {
  const bound = { id: "fake", resumeKeepsCreationCwd: true } as const;

  it("is the real folder, and nothing when it cannot be read or the CLI is not bound", () => {
    const root = scratch();
    const link = join(root, "link");
    mkdirSync(join(root, "tree"));
    symlinkSync(join(root, "tree"), link);
    expect(sessionOriginCwd(bound, link)).toBe(join(root, "tree"));
    expect(sessionOriginCwd({ id: "other" }, link)).toBeUndefined();
    expect(sessionOriginCwd(bound, join(root, "absent"))).toBeUndefined();
  });

  it("is the one a process starts in when a link comes before `..` in its name", () => {
    const root = scratch();
    const [here, there] = [join(root, "here"), join(root, "there")];
    mkdirSync(here);
    mkdirSync(join(there, "child"), { recursive: true });
    symlinkSync(join(there, "child"), join(here, "link"));
    const spelled = `${here}/link/..`;
    expect(folderOf(spelled)).toBe(there);
    expect(sessionOriginCwd(bound, spelled)).toBe(there);
    expect([samePath(spelled, there), samePath(spelled, here)]).toEqual([true, false]);
    expect(resumeRootRefusal(bound, there, spelled)).toBeNull();
    expect(resumeRootRefusal(bound, here, spelled)?.code).toBe("native_session_root_changed");
  });

  it("stays that folder when a link takes its place, whichever CLI continues the work", () => {
    const root = scratch();
    const [first, second] = [join(root, "first"), join(root, "second")];
    mkdirSync(first);
    mkdirSync(second);
    const capsule = { harness: "fake", originCwd: sessionOriginCwd(bound, first) };
    const elsewhere = (work: Parameters<typeof workedElsewhere>[1]) =>
      [bound, { id: "plain" }].map((cli) => workedElsewhere(cli, work, first));
    expect(elsewhere({ capsule, root: first })).toEqual([false, false]);
    rmSync(first, { recursive: true });
    symlinkSync(second, first);
    expect(elsewhere({ capsule, root: first })).toEqual([true, true]);
    // Work without the record is known by its root's name alone, which is this path still.
    expect(elsewhere({ capsule: null, root: first })).toEqual([false, false]);
  });

  it.each([undefined, ""])("recorded as %j is unknown, not another folder", (originCwd) => {
    const refusal = resumeRootRefusal(bound, originCwd, scratch());
    expect(refusal?.code).toBe("native_session_root_unknown");
  });

  it("belongs to one conversation: a later start neither changes it nor fills it in", () => {
    const spec = { cwd: "/b", model_hint: "m1" } as HarnessRunSpec;
    const at = (originCwd?: string) => ({ harness: "fake", originCwd });
    const known = startedCapsule(null, "s1", "a", at("/a"), spec);
    expect(startedCapsule(known, "s1", "a", at("/b"), spec)).toMatchObject({ originCwd: "/a" });
    const unknown = startedCapsule(null, "s1", "a", at(), spec);
    expect(startedCapsule(unknown, "s1", "a", at("/b"), spec)).not.toHaveProperty("originCwd");
    expect(startedCapsule(unknown, "s2", "a", at("/b"), spec)).toMatchObject({ originCwd: "/b" });
  });
});
