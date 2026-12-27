/**
 * The check before a folder is given to another agent (#888). Every process here is a
 * fake: nothing on this machine is listed, read or signalled.
 */
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  mintRunScopeMarker,
  type KnownProcessIdentity,
  type ScopeCensusReader,
  type ScopeReapOutcome,
} from "@claudexor/core";
import type { RunScopeEntry } from "./run-scope-index-rows.js";
import { recheckRows, type FolderRecheckDeps, type PlacedRun } from "./run-scope-recheck.js";
import {
  BIRTH,
  FOLDER,
  known,
  LATER,
  machine,
  outcome,
  row,
} from "./test-support/scope-recheck-fakes.js";

/** What the disk was asked, and what answers instead of it while set. Unset, the temporary folders
 * of a test are what they are, and every other path is a directory of its own. */
const disk = vi.hoisted(() => ({
  asked: [] as string[],
  answer: undefined as ((path: string) => Promise<string>) | undefined,
  /** Device and number of its directories, null for what is none: while set, it cannot tell of any
   * other path. */
  directories: undefined as Record<string, readonly [bigint, bigint] | null> | undefined,
  numbers: [] as string[],
  held: [] as Array<() => void>,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const made = (path: string) => !disk.answer && path.includes("claudexor-recheck-");
  const realpath = async (path: string) => {
    disk.asked.push(path);
    return made(path) ? real.realpath(path) : (disk.answer?.(path) ?? path);
  };
  const stat = async (path: string, options: { bigint: true }) => {
    if (made(path)) return real.stat(path, options);
    if (!disk.numbers.includes(path)) disk.numbers.push(path);
    const own = [1n, BigInt(disk.numbers.indexOf(path) + 1)] as const;
    const at = disk.directories ? disk.directories[path] : own;
    if (at === undefined) throw Object.assign(new Error(`EIO: ${path}`), { code: "EIO" });
    return { dev: at?.[0] ?? 1n, ino: at?.[1] ?? 1n, isDirectory: () => at !== null };
  };
  return { ...real, realpath, stat };
});

/** Where the engine makes copies. */
const COPY = "/runtime/workspaces/task-1/a01/tree";
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);
afterEach(async () => {
  disk.answer = disk.directories = undefined;
  back();
  await soon(); // what the disk leaves open keeps its place for the whole file
  disk.asked = [];
});
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "claudexor-recheck-")));
  dirs.push(dir);
  return dir;
}

const never = <T>() => new Promise<T>(() => {});
const soon = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Not answered until the disk is `back`. */
const held = <T>(answer: T) => new Promise<T>((resolve) => disk.held.push(() => resolve(answer)));
/** The disk stays silent about every name but these, until it is `back`. */
function away(told: Record<string, string> = {}): void {
  disk.answer = (path) => (path in told ? Promise.resolve(told[path]!) : held(path));
}
function back(): void {
  for (const answer of disk.held.splice(0)) answer();
}

function check(earlier: RunScopeEntry[], over: Partial<FolderRecheckDeps> = {}) {
  const records: Array<[string, ScopeReapOutcome]> = [];
  const logs: string[] = [];
  const at = machine();
  const publish = vi.fn(async () => true);
  const run = (folder = FOLDER) =>
    recheckRows(earlier, folder, {
      signal: new AbortController().signal,
      deadlineMs: 5_000,
      ownerLive: async () => false,
      entries: () => earlier,
      reap: at.reap,
      table: at.table,
      census: at.census,
      record: (entry, result) => records.push([entry.run_id, result]),
      publish,
      log: (message) => logs.push(message),
      ...over,
    });
  return { run, records, logs, at, publish };
}

it("checks nothing on a host that cannot list processes (#888)", async () => {
  const ownerLive = vi.fn(async () => false);
  expect(await check([row("run-a")], { table: null, ownerLive }).run()).toEqual([]);
  expect(await check([row("run-a")], { census: null, ownerLive }).run()).toEqual([]);
  expect(ownerLive).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === "win32")("the check of a reused folder (#888)", () => {
  it("reads no process when no earlier run worked in the folder", async () => {
    const ownerLive = vi.fn(async () => false);
    const elsewhere = check([row("run-a", { folders: ["/work/other"] })], { ownerLive });
    expect(await elsewhere.run()).toEqual([]);
    disk.asked = [];
    expect(await check([], { ownerLive }).run()).toEqual([]);
    expect(disk.asked).toEqual([]);
    expect(ownerLive).not.toHaveBeenCalled();
    expect(elsewhere.at.reads).toEqual({ census: 0, snapshot: 0, confirm: 0, identity: 0 });
  });

  it("ends what an earlier run left there, by its marker and by its recorded processes", async () => {
    const left = row("run-a", {
      captured: [
        { pid: 301, pgid: 301, birth: BIRTH },
        { pid: 302, pgid: 302, birth: BIRTH },
      ],
    });
    const at = machine({
      300: { marker: left.marker },
      301: {},
      302: { birth: LATER }, // after a reboot: another process under the recorded number
      999: { marker: mintRunScopeMarker() },
    });
    const { run, records } = check([left], at);
    expect(await run()).toEqual([]);
    expect(at.signals.sort()).toEqual(["300:SIGTERM", "301:SIGTERM"]);
    expect([...at.alive.keys()]).toEqual([302, 999]);
    expect(records).toMatchObject([["run-a", { settled: true }]]);
  });

  it("names the processes it found and could not confirm stopped, also when time ran out", async () => {
    const [stays, refused, slow] = [row("run-stays"), row("run-refused"), row("run-slow")];
    const at = machine({
      300: { marker: stays.marker, on: "stays" },
      301: { marker: refused.marker, on: "EPERM" },
    });
    expect(await check([stays, refused], { ...at, deadlineMs: 150 }).run()).toEqual([
      { runId: "run-stays", pids: [300] },
      { runId: "run-refused", pids: [301] },
    ]);
    const cut = outcome({
      settled: false,
      incomplete: true,
      survivors: [{ pid: 400, startToken: "linux:1" }],
      unreadable: [
        { pid: 401, reason: "birth_unreadable", confirmed: true },
        { pid: 402, reason: "membership_unreadable" },
      ],
    });
    expect(await check([slow], { reap: async () => cut }).run()).toEqual([
      { runId: "run-slow", pids: [400, 401] },
    ]);
  });

  it.each([
    ["the census failed", { census: "failed" as const, censusFailure: "ps exceeded 10000ms" }],
    ["it ran out of time", { incomplete: true }],
    [
      "a process was only seen",
      { unreadable: [{ pid: 402, reason: "group_membership_unproven" }] },
    ],
  ])("says only that a run is not confirmed when %s", async (_what, over) => {
    const { run, records } = check([row("run-a")], {
      reap: async () => outcome({ settled: false, ...over }),
    });
    expect(await run()).toEqual([{ runId: "run-a", pids: [] }]);
    expect(records).toHaveLength(1);
  });

  it("keeps a row whose check broke, and says so in the log", async () => {
    const { run, records, logs } = check([row("run-a")], {
      reap: async () => {
        throw new Error("no such reader");
      },
    });
    expect(await run()).toEqual([{ runId: "run-a", pids: [] }]);
    expect(records).toEqual([]);
    expect(logs).toEqual([expect.stringContaining("run-a failed (Error: no such reader); kept")]);
  });

  it("publishes a withdrawal even if the check throws before reporting its outcome", async () => {
    const old = row("run-a", {
      root_groups: [{ pgid: 300, leader_pid: 300, leader_birth: BIRTH }],
    });
    const writes: number[][] = [];
    const { run, records } = check([old], {
      reap: async ({ evidence }) => {
        evidence!.replaced.set(300, LATER);
        throw new Error("next read failed");
      },
      publish: async () => {
        writes.push(old.root_groups.map(({ pgid }) => pgid));
        return true;
      },
    });
    expect(await run()).toEqual([{ runId: "run-a", pids: [] }]);
    expect(records).toEqual([]);
    expect(writes).toEqual([[]]);
  });

  it("ends nothing of a run whose own daemon still runs, or may", async () => {
    const reaped: string[] = [];
    const reap = async ({ marker }: { marker: string }) => {
      reaped.push(marker);
      return outcome();
    };
    const [live, unread] = [known(77), known(78)];
    const ownerLive = async (asked: KnownProcessIdentity | null) =>
      asked === live ? true : asked === unread ? null : false;
    const gone = row("run-gone");
    const { run } = check(
      [row("run-live", { owner: live }), row("run-unread", { owner: unread }), gone],
      { reap, ownerLive },
    );
    expect(await run()).toEqual([{ runId: "run-unread", pids: [] }]);
    expect(reaped).toEqual([gone.marker]);
  });

  it("never reaps a marker this daemon carries itself", async () => {
    const inherited = row("run-a");
    const reap = vi.fn(async () => outcome());
    vi.stubEnv(inherited.marker, "1");
    try {
      expect(await check([inherited], { reap }).run()).toEqual([{ runId: "run-a", pids: [] }]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(reap).not.toHaveBeenCalled();
  });

  it("answers for many rows with one look at the processes", async () => {
    const rows = Array.from({ length: 20 }, (_, n) => row(`run-${n}`));
    const at = machine({ 300: { marker: rows[19]!.marker } });
    const { run, records } = check(rows, at);
    expect(await run()).toEqual([]);
    expect(records.filter(([, result]) => result.settled)).toHaveLength(20);
    expect(at.signals).toEqual(["300:SIGTERM"]);
    // The shared look, and the last row's own ones after it ended somebody.
    expect(at.reads.census).toBeLessThanOrEqual(3);
    expect(at.reads.snapshot).toBeLessThanOrEqual(3);
  });

  describe("its one deadline", () => {
    it("covers the question whether a row's daemon still runs", async () => {
      const reap = vi.fn(async () => outcome());
      const started = Date.now();
      const { run } = check([row("run-a")], { reap, ownerLive: () => never(), deadlineMs: 40 });
      expect(await run()).toEqual([{ runId: "run-a", pids: [] }]);
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(reap).not.toHaveBeenCalled();
    });

    it("starts nothing for the rows it did not reach", async () => {
      const rows = Array.from({ length: 20 }, (_, n) => row(`run-${n}`));
      const ownerLive = vi.fn(async () => false);
      const at = machine();
      const census: ScopeCensusReader = { ...at.census, census: () => never() };
      const { run } = check(rows, { ...at, census, ownerLive, deadlineMs: 40 });
      expect(await run()).toHaveLength(20);
      expect(ownerLive).toHaveBeenCalledTimes(8);
      expect(at.reads).toEqual({ census: 0, snapshot: 0, confirm: 0, identity: 0 });
    });
  });

  it("does nothing more once the start is stopped", async () => {
    const [first, ...rest] = Array.from({ length: 12 }, (_, n) => row(`run-${n}`));
    const at = machine({ 300: { marker: first!.marker } });
    const stop = new AbortController();
    const ownerLive = vi.fn(async () => false);
    const census: ScopeCensusReader = {
      ...at.census,
      census: async (markers) => {
        stop.abort(new Error("stopped"));
        return at.census.census(markers);
      },
    };
    const stopped = check([first!, ...rest], { ...at, census, ownerLive, signal: stop.signal });
    await stopped.run();
    expect(ownerLive).toHaveBeenCalledTimes(8);
    expect(at.reads).toEqual({ census: 1, snapshot: 0, confirm: 0, identity: 0 });
    expect(at.signals).toEqual([]);
    expect([...at.alive.keys()]).toEqual([300]);
    // What a cut look could not tell never replaces what the rows say.
    expect(stopped.records).toEqual([]);
  });

  it("sends no second signal once the start is stopped after the first", async () => {
    const left = row("run-a");
    const stop = new AbortController();
    const at = machine({
      300: { marker: left.marker, on: () => stop.abort(new Error("stopped")) },
    });
    await check([left], { ...at, signal: stop.signal }).run();
    expect(at.signals).toEqual(["300:SIGTERM"]);
    expect([...at.alive.keys()]).toEqual([300]);
  });

  it("records an end that was proven as the start was stopped", async () => {
    const stop = new AbortController();
    const reap = async () => {
      stop.abort(new Error("stopped"));
      return outcome();
    };
    const { run, records } = check([row("run-a")], { reap, signal: stop.signal });
    await run();
    expect(records).toMatchObject([["run-a", { settled: true }]]);
  });

  describe("at once with the check of another start", () => {
    /** A run whose process 300 outlives what a look does, until it `ends` with a signal. */
    function shared(on: "stays" | "ends" = "stays") {
      const left = row("run-a");
      const pc = machine({ 300: { marker: left.marker, on } });
      const reap = vi.fn(pc.reap);
      const start = (over: Partial<FolderRecheckDeps> = {}) =>
        check([left], { ...pc, reap, deadlineMs: 150, ...over });
      return { left, pc, reap, start };
    }
    const refused = [{ runId: "run-a", pids: [300] }];

    it("goes by one look, whatever that comes to", async () => {
      const { pc, reap, start } = shared();
      const [one, two] = [start(), start()];
      expect(await Promise.all([one.run(), two.run()])).toEqual([refused, refused]);
      expect(reap).toHaveBeenCalledTimes(1);
      expect(pc.signals).toEqual(["300:SIGTERM", "300:SIGKILL"]);
      expect([...one.records, ...two.records]).toHaveLength(1);
      // A later start looks again.
      pc.alive.get(300)!.on = "ends";
      expect(await start().run()).toEqual([]);
      expect(reap).toHaveBeenCalledTimes(2);
    });

    it("looks itself once the other start is stopped, which signals nobody any more", async () => {
      const { pc, reap, start } = shared();
      const stop = new AbortController();
      const stopped = start({ signal: stop.signal, deadlineMs: 5_000 });
      const goesOn = [start({ deadlineMs: 5_000 }), start({ deadlineMs: 5_000 })];
      pc.alive.get(300)!.on = () => {
        stop.abort(new Error("stopped"));
        pc.alive.get(300)!.on = "ends";
      };
      const [, ...others] = await Promise.all([stopped, ...goesOn].map(({ run }) => run()));
      expect(others).toEqual([[], []]);
      expect(reap).toHaveBeenCalledTimes(2);
      expect(pc.signals).toEqual(["300:SIGTERM", "300:SIGTERM"]);
      expect(stopped.records).toEqual([]);
      expect(goesOn.flatMap(({ records }) => records)).toMatchObject([
        ["run-a", { settled: true }],
      ]);
    });

    it("keeps what a stopped start knew when no time is left for a look of its own", async () => {
      const { pc, start } = shared();
      const stop = new AbortController();
      pc.alive.get(300)!.on = () => stop.abort(new Error("stopped"));
      const stopped = start({ signal: stop.signal, deadlineMs: 5_000 }).run();
      const table = { ...pc.table, snapshot: () => never<null>() };
      const census = { ...pc.census, census: () => never<never>() };
      expect(await start({ table, census }).run()).toEqual(refused);
      await stopped;
      expect(pc.signals).toEqual(["300:SIGTERM"]);
    });

    it.each(["throws", "failed", "incomplete", "unreadable"] as const)(
      "keeps a stopped peer's known survivors when the follow-up is %s",
      async (how) => {
        const { start } = shared();
        const stop = new AbortController();
        const first = start({
          signal: stop.signal,
          reap: async () => {
            stop.abort();
            return outcome({
              settled: false,
              unreadable: [
                { pid: 300, reason: "birth_unreadable", confirmed: true },
                { pid: 301, reason: "membership_unreadable" },
              ],
            });
          },
        });
        const follow = start({
          reap: async () => {
            if (how === "throws") throw new Error("read failed");
            return outcome({
              settled: false,
              census: how === "failed" ? "failed" : "ok",
              incomplete: how === "incomplete",
              unreadable:
                how === "unreadable" ? [{ pid: 300, reason: "membership_unreadable" }] : [],
            });
          },
        });
        const [, answer] = await Promise.all([first.run(), follow.run()]);
        expect(answer).toEqual(refused);
      },
    );

    it.each(["sighting", "confirmed", "no ps", "ended"] as const)(
      "answers a shorter waiter from current proof only (%s)",
      async (state) => {
        const { pc, start } = shared(state === "ended" ? "ends" : "stays");
        const stop = new AbortController();
        let ready!: () => void;
        const pending = new Promise<void>((resolve) => (ready = resolve));
        const unreadable = async () => "unreadable" as const;
        let snapshots = 0;
        const first = start({
          signal: stop.signal,
          deadlineMs: 5_000,
          reap: (opts) => pc.reap({ ...opts, excludePids: [1, 999] }),
          census: {
            ...pc.census,
            confirm: async () => (state === "sighting" ? null : true),
          },
          table: {
            row: state === "ended" ? pc.table.row : unreadable,
            missing: () => state === "no ps",
            snapshot: async () => {
              if (state === "ended" && snapshots++ === 0) return [];
              ready();
              return never<null>();
            },
          },
        }).run();
        try {
          await pending;
          const holds = state === "confirmed" || state === "no ps";
          const expected = holds ? refused : [{ runId: "run-a", pids: [] }];
          expect(await start({ deadlineMs: 40 }).run()).toEqual(expected);
        } finally {
          stop.abort();
          await first;
        }
        expect(pc.signals).toEqual(state === "no ps" || state === "ended" ? ["300:SIGTERM"] : []);
      },
    );

    it("waits no longer than its own start may", async () => {
      const { reap, start } = shared();
      const looks = start({ deadlineMs: 400 }).run();
      const stop = new AbortController();
      const stopped = start({ signal: stop.signal, deadlineMs: 5_000 }).run();
      // Out of time, it goes by whom the look has proven so far.
      const started = Date.now();
      expect(await start({ deadlineMs: 60 }).run()).toEqual(refused);
      stop.abort(new Error("stopped"));
      await stopped;
      expect(Date.now() - started).toBeLessThan(350);
      expect(await looks).toEqual(refused);
      expect(reap).toHaveBeenCalledTimes(1);
    });

    it("waits for what the look has to say when both run out of time together", async () => {
      const { start } = shared();
      // It read the marker of 300, and no identity: nothing told so before its end.
      const seen = [{ pid: 300, reason: "identity_unread_in_time", confirmed: true as const }];
      const reap: FolderRecheckDeps["reap"] = async ({ deadlineTimer, deadlineMs }) => {
        await deadlineTimer!(deadlineMs!);
        await soon(); // the pause between two of its probes ends a little later
        return outcome({ settled: false, incomplete: true, unreadable: seen });
      };
      const both = [start({ reap, deadlineMs: 40 }), start({ reap, deadlineMs: 40 })];
      expect(await Promise.all(both.map(({ run }) => run()))).toEqual([refused, refused]);
    });

    it("lets a look that found nobody in its time be followed by another", async () => {
      const { pc, start } = shared("ends");
      const silent = { ...pc.census, census: () => never<never>() };
      const [first, second] = [start({ census: silent, deadlineMs: 40 }), start()];
      expect(await Promise.all([first.run(), second.run()])).toEqual([
        [{ runId: "run-a", pids: [] }],
        [],
      ]);
      expect(pc.signals).toEqual(["300:SIGTERM"]);
    });

    it.each(["looked for", "in doubt"])(
      "leaves alone a row retired before it is %s by another name",
      async (then) => {
        const { left, pc, reap, start } = shared("ends");
        const rows = [left];
        const entries = () => rows;
        const record = () => void rows.splice(0);
        disk.answer = (path) => (path === FOLDER ? Promise.resolve(path) : held(FOLDER));
        const alias = start({ entries, record, deadlineMs: then === "in doubt" ? 80 : 5_000 });
        const late = alias.run("/links/project");
        expect(await start({ entries, record }).run()).toEqual([]);
        expect(rows).toEqual([]);
        if (then === "looked for") back();
        expect(await late).toEqual([]);
        expect(reap).toHaveBeenCalledTimes(1);
        expect(pc.signals).toEqual(["300:SIGTERM"]);
      },
    );
  });

  describe("the rows of the folder", () => {
    it.each(["the row", "the start"])("are found when %s names it by a link", async (by) => {
      const real = tempDir();
      const alias = join(tempDir(), "alias");
      symlinkSync(real, alias);
      const [recorded, asked] = by === "the row" ? [alias, real] : [real, alias];
      const left = row("run-a", { folders: [recorded] });
      const { run, records } = check([left]);
      await run(asked);
      await run(`${asked}/`);
      expect(records.map(([runId]) => runId)).toEqual(["run-a", "run-a"]);
      expect(left.folders).toEqual([real]);
    });

    it("are those of the folder a path leads to, whatever its text reads as", async () => {
      // `link/..` is the parent of what the link points at, not the folder with the link.
      const [led, named] = [tempDir(), tempDir()];
      mkdirSync(join(led, "inner"));
      symlinkSync(join(led, "inner"), join(named, "link"));
      const through = `${named}/link/..`;
      const older = row("run-older", { folders: undefined });
      const { run, records } = check(
        [row("run-led", { folders: [led] }), row("run-named", { folders: [named] }), older],
        { place: () => new Map([["run-older", { folders: [through] }]]) },
      );
      await run(named);
      expect(records.splice(0).map(([runId]) => runId)).toEqual(["run-named"]);
      await run(through);
      expect(records.map(([runId]) => runId).sort()).toEqual(["run-led", "run-older"]);
      expect(older.folders).toEqual([led]);
    });

    it("keep a name whose link leads nowhere now, and are in doubt until it leads again", async () => {
      const [led, named] = [tempDir(), tempDir()];
      const repo = join(named, "repo"); // where the text alone would lead
      mkdirSync(repo);
      symlinkSync(join(led, "inner"), join(named, "link"));
      const through = `${named}/link/../repo`;
      const left = row("run-a", { folders: [through] });
      const byText = check([row("run-b", { folders: [repo] })]);
      expect(await byText.run(through)).toEqual([{ runId: "run-b", pids: [] }]);
      const { run, records } = check([left]);
      expect(await run(repo)).toEqual([{ runId: "run-a", pids: [] }]);
      expect(left.folders).toEqual([through]);
      mkdirSync(join(led, "inner"));
      mkdirSync(join(led, "repo"));
      expect(await run(repo)).toEqual([]);
      expect(left.folders).toEqual([join(led, "repo")]);
      expect([...byText.records, ...records]).toEqual([]);
    });

    it("are in doubt when their folder is gone: it may be the one the start gets, moved", async () => {
      const at = tempDir();
      const [before, after, made] = ["before", "after", "not-made-yet"].map((it) => join(at, it));
      mkdirSync(before!);
      const left = row("run-a", { folders: [before!] });
      const pc = machine({ 300: { marker: left.marker } });
      const { run } = check([left], pc);
      expect(await run(made)).toEqual([]); // it is there, and the start's folder is not
      renameSync(before!, after!);
      const doubt = [{ runId: "run-a", pids: [] }];
      expect(await run(after)).toEqual(doubt);
      expect(await run(made)).toEqual(doubt);
      expect([left.folders, pc.signals]).toEqual([[before], []]);
      // By its own name it still is the folder of the run, also through a link above it.
      symlinkSync(at, join(at, "link"));
      expect(await run(join(at, "link", "before"))).toEqual([]);
      expect(pc.signals).toEqual(["300:SIGTERM"]);
    });

    it("are not in doubt when a copy the engine made of its own is gone", async () => {
      const at = tempDir();
      const [copy, moved, project] = [
        "a/workspaces/t/a01/tree",
        "b/workspaces/t/a01/tree",
        "p",
      ].map((it) => join(at, it));
      mkdirSync(project!);
      mkdirSync(moved!, { recursive: true });
      const { run } = check([row("run-a", { folders: [copy!] })]);
      expect(await run(project)).toEqual([]);
      expect(await run(join(at, "threads", "tree"))).toEqual([]);
      // The engine's data as a whole may have been moved.
      expect(await run(moved)).toEqual([{ runId: "run-a", pids: [] }]);
    });

    it("are cleared by a known name while the disk is silent about another folder", async () => {
      away({ [FOLDER]: FOLDER });
      const other = row("run-other", { folders: ["/away/project"] });
      const [here, elsewhere] = [row("run-here"), row("run-elsewhere", { folders: ["/work/b"] })];
      const at = machine({ 300: { marker: here.marker }, 301: { marker: other.marker } });
      const { run, logs } = check([other, here, elsewhere], { ...at, deadlineMs: 60 });
      // Whether the others worked here is not known: the start says so and goes on.
      expect(await run()).toEqual([
        { runId: "run-other", pids: [] },
        { runId: "run-elsewhere", pids: [] },
      ]);
      expect(at.signals).toEqual(["300:SIGTERM"]);
      expect(logs).toEqual([
        expect.stringMatching(
          /^run-scope index: 2 folder name.*worked in \/work\/project is unknown$/,
        ),
      ]);
      // The silent volume holds up no further start, and is asked again once it answered.
      const started = Date.now();
      disk.asked = [];
      const next = await check([other], { ...at, deadlineMs: 5_000 }).run();
      expect(Date.now() - started).toBeLessThan(2_000);
      expect([next, disk.asked]).toEqual([[{ runId: "run-other", pids: [] }], []]);
      back();
      disk.answer = async () => FOLDER;
      await soon();
      expect(await check([other], at).run()).toEqual([]);
      expect(at.signals).toEqual(["300:SIGTERM", "301:SIGTERM"]);
      expect(other.folders).toEqual([FOLDER]);
    });

    it("are looked for no further on a disk that answers too late", async () => {
      let miss!: (error: Error) => void;
      disk.answer = () => new Promise((_, reject) => (miss = reject));
      const { run, logs } = check([row("run-a", { folders: ["/gone/project"] })], {
        deadlineMs: 30,
      });
      expect(await run("/gone/project/")).toEqual([]);
      expect(logs).toEqual([
        expect.stringContaining("1 folder name(s) could not be resolved (first /gone/project)"),
      ]);
      miss(Object.assign(new Error("no such folder"), { code: "ENOENT" }));
      await soon();
      expect(disk.asked).toEqual(["/gone/project"]);
    });

    it("known by name are cleared though two questions of other starts hold the disk", async () => {
      away();
      const rows = Array.from({ length: 6 }, (_, n) =>
        row(`run-${n}`, { folders: [`/away/${n}`] }),
      );
      const unread = row("run-unread", { folders: undefined });
      const at = machine(
        Object.fromEntries(rows.map(({ marker }, n) => [300 + n, { marker }] as const)),
      );
      const place = () => new Map([["run-unread", { folders: [], more: () => held([]) }]]);
      const { run } = check([...rows, unread], { ...at, place, deadlineMs: 400 });
      const starts = rows.map(({ folders }) => run(folders![0]));
      await soon();
      expect(disk.held).toHaveLength(2);
      const uncleared = await Promise.all(starts);
      expect(at.signals.sort()).toEqual(rows.map((_, n) => `${300 + n}:SIGTERM`));
      expect(disk.held).toHaveLength(2);
      // What could not be asked is a doubt, in every one of them.
      for (const [n, runs] of uncleared.entries())
        expect(runs).toEqual(
          [...rows, unread]
            .filter((one) => one !== rows[n])
            .map(({ run_id }) => ({ runId: run_id, pids: [] })),
        );
    });

    it("are asked about in turn on a disk that is only slow", async () => {
      away({ [FOLDER]: FOLDER });
      const names = ["/slow/1", "/slow/2", "/slow/3", "/slow/4"];
      const [one, two, three, four] = names.map((name, n) => row(`run-${n}`, { folders: [name] }));
      const starts = Promise.all([check([one!, two!]).run(), check([three!, four!]).run()]);
      await soon();
      expect(disk.held).toHaveLength(2);
      disk.answer = async (path) => path;
      back();
      expect(await starts).toEqual([[], []]);
      expect(disk.asked.filter((path) => path !== FOLDER).sort()).toEqual(names);
    });

    it("are not touched by a name that is told after the start is stopped", async () => {
      away();
      const stop = new AbortController();
      const ownerLive = vi.fn(async () => false);
      const { run, logs, at } = check([row("run-a", { folders: ["/link/project"] })], {
        ownerLive,
        signal: stop.signal,
      });
      const stopped = run();
      await soon();
      stop.abort(new Error("stopped"));
      await stopped;
      disk.held.splice(0).forEach((answer) => answer());
      await soon();
      expect(ownerLive).not.toHaveBeenCalled();
      expect(at.reads).toEqual({ census: 0, snapshot: 0, confirm: 0, identity: 0 });
      expect(logs).toEqual([]);
    });

    it("include an older engine's rows placed there, which then record it", async () => {
      const ids = ["run-here", "run-copy", "run-lost", "run-handed-on"];
      const rows = ids.map((id) => row(id, { folders: undefined }));
      const [here, copy] = rows;
      const place = vi.fn(
        () =>
          new Map<string, PlacedRun>([
            ["run-here", { folders: ["/work/live"], more: async () => [`${FOLDER}/`] }],
            ["run-copy", { folders: [] }],
            ["run-handed-on", { folders: [], more: async () => null }],
          ]),
      );
      const { run, records, logs } = check(rows, { place });
      await run();
      expect(place).toHaveBeenCalledWith(ids, expect.any(Function));
      expect([here!.folders, copy!.folders]).toEqual([["/work/live", FOLDER], []]);
      expect(records.map(([runId]) => runId)).toEqual(["run-here"]);
      // The runs no record tells about are said once, whatever is started afterwards.
      await run("/work/live");
      expect(await run(COPY)).toEqual([]);
      expect(place).toHaveBeenCalledTimes(1);
      expect(logs).toEqual([
        expect.stringContaining("2 earlier run(s) worked in (first run-lost)"),
      ]);
      expect(records.map(([runId]) => runId)).toEqual(["run-here", "run-here"]);
    });

    it("go by what a request told until the run's own files can be read too", async () => {
      const older = row("run-older", { folders: undefined });
      const at = machine({ 300: { marker: older.marker, on: "stays" } });
      const told: PlacedRun = { folders: ["/work/live"], more: () => held([]) };
      const place = () => new Map([["run-older", told]]);
      const { run, logs } = check([older], { ...at, place, deadlineMs: 150 });
      expect(await run("/work/live")).toEqual([{ runId: "run-older", pids: [300] }]);
      // Only a folder that may be one of its copies is in doubt then, whatever its thread tells now.
      back();
      await soon();
      told.folders = ["/work/other"];
      told.more = () => Promise.reject(new Error("torn"));
      expect(await run("/work/other")).toEqual([]);
      expect(await run(COPY)).toEqual([{ runId: "run-older", pids: [] }]);
      expect(older).toMatchObject({ folders: ["/work/live"], copies_unread: true });
      expect(logs).toContainEqual(expect.stringContaining("unread (run-older: Error: torn)"));
      told.more = async () => [COPY];
      expect(await run(COPY)).toEqual([{ runId: "run-older", pids: [300] }]);
      expect(older.folders).toEqual(["/work/live", COPY]);
      expect(older).not.toHaveProperty("copies_unread");
    });

    it.each<[string, string, boolean, Partial<PlacedRun>?]>([
      ["one of its copies", COPY, true],
      ["a link to one", "/links/copy", true],
      ["a folder the disk does not tell", "/away/other", true],
      ["the folder where it may have read", "/work/live", true, { mayHaveRead: "/work/live/" }],
      ["a link to that", "/links/live", true, { mayHaveRead: "/work/live" }],
      ["another folder", "/work/other", false, { mayHaveRead: "/work/live" }],
    ])("whose files are unread may be of %s", async (_which, folder, doubted, over = {}) => {
      const links = new Map([
        ["/links/copy", COPY],
        ["/links/live", "/work/live"],
      ]);
      disk.answer = (path) =>
        path.startsWith("/away/") ? held(path) : Promise.resolve(links.get(path) ?? path);
      const told: PlacedRun = {
        folders: [],
        more: () => Promise.reject(new Error("torn")),
        ...over,
      };
      const place = () => new Map([["run-older", told]]);
      const { run, records } = check([row("run-older", { folders: undefined })], {
        place,
        deadlineMs: folder.startsWith("/away/") ? 60 : 5_000,
      });
      expect(await run(folder)).toEqual(doubted ? [{ runId: "run-older", pids: [] }] : []);
      told.more = async () => [];
      expect(await run(folder)).toEqual([]);
      expect(records).toEqual([]);
    });

    it("have their files read once for two starts at once, and are said to be lost once", async () => {
      const files = {
        "run-older": vi.fn(async () => [COPY]),
        "run-lost": vi.fn(async () => null),
      };
      const place = () =>
        new Map<string, PlacedRun>(
          Object.entries(files).map(([id, more]) => [id, { folders: [], more }]),
        );
      const rows = Object.keys(files).map((id) => row(id, { folders: undefined }));
      const { run, records, logs } = check(rows, { place });
      expect(await Promise.all([run(COPY), run(COPY)])).toEqual([[], []]);
      expect(files["run-older"]).toHaveBeenCalledTimes(1);
      expect(records.map(([runId]) => runId)).toEqual(["run-older"]);
      expect(logs).toEqual([
        expect.stringContaining("1 earlier run(s) worked in (first run-lost)"),
      ]);
    });

    it.each<[string, readonly [bigint, bigint] | null | undefined, string[], string[]]>([
      ["is the same directory, as by a macOS firmlink", [1n, 42n], ["run-a"], []],
      ["has the same number on another device", [2n, 42n], [], []],
      ["has no number", [1n, 0n], [], ["run-a"]],
      ["is no directory", null, [], ["run-a"]],
      ["cannot be read", undefined, [], ["run-a"]],
    ])(
      "may have another path without a link: one that %s",
      async (_which, at, cleared, doubted) => {
        disk.answer = async (path) => path;
        const other = "/data/work/project";
        disk.directories = { [FOLDER]: [1n, 42n], ...(at === undefined ? {} : { [other]: at }) };
        const { run, records } = check([row("run-a", { folders: [other] })]);
        expect(await run()).toEqual(doubted.map((runId) => ({ runId, pids: [] })));
        expect(records.map(([runId]) => runId)).toEqual(cleared);
      },
    );

    it("keep where an older engine's run worked, whatever its thread tells afterwards", async () => {
      const older = row("run-older", { folders: undefined });
      const told = new Map([["run-older", { folders: ["/trees/first"] }]]);
      const { run, records, publish } = check([older], { place: () => told });
      await run("/trees/second");
      expect([older.folders, records]).toEqual([["/trees/first"], []]);
      // Recorded before the start goes on, and once.
      expect(publish).toHaveBeenCalledTimes(1);
      told.set("run-older", { folders: ["/trees/second"] });
      await run("/trees/second");
      expect(records).toEqual([]);
      await run("/trees/first");
      expect(records.map(([runId]) => runId)).toEqual(["run-older"]);
      expect(publish).toHaveBeenCalledTimes(1);

      const unwritten = check([row("run-older", { folders: undefined })], {
        place: () => new Map([["run-older", { folders: ["/trees/first"] }]]),
        publish: () => never(),
        deadlineMs: 30,
      });
      expect(await unwritten.run("/trees/second")).toEqual([]);
    });

    it("get their folder's canonical name later when the disk did not tell it in time", async () => {
      const older = row("run-older", { folders: undefined });
      const place = () => new Map([["run-older", { folders: ["/link/project"] }]]);
      away();
      await check([older], { place, deadlineMs: 30 }).run("/link/project");
      expect(older.folders).toEqual(["/link/project"]);
      back();
      disk.answer = async () => "/disk/project";
      await soon();
      const { run, records } = check([older], { place });
      await run("/link/project");
      expect(older.folders).toEqual(["/disk/project"]);
      await run("/disk/project");
      expect(records.map(([runId]) => runId)).toEqual(["run-older", "run-older"]);
    });

    it("are in doubt, and not called unknown, when there was no time to look them up", async () => {
      const { run, logs } = check([row("run-a", { folders: undefined })], {
        deadlineMs: 20,
        place: (_runIds, going) => {
          while (going()); // the records took all the time there was
          return new Map();
        },
      });
      expect(await run()).toEqual([{ runId: "run-a", pids: [] }]);
      expect(logs).toEqual([expect.stringContaining("could not be resolved")]);
      expect(disk.asked).toEqual([]);
    });

    it("do not stop a start whose older rows cannot be looked up", async () => {
      const [none, some] = [undefined, ["/work/live"]].map((folders, n) =>
        row(`run-${n}`, { folders, ...(folders ? { copies_unread: true } : {}) }),
      );
      const { run, records, logs } = check([none!, some!, row("run-here")], {
        place: () => {
          throw new Error("store is closed");
        },
      });
      expect(await run()).toEqual([
        { runId: "run-0", pids: [] },
        { runId: "run-1", pids: [] },
      ]);
      expect(records.map(([runId]) => runId)).toEqual(["run-here"]);
      expect(logs).toEqual([
        expect.stringContaining("2 earlier run(s) are unknown (Error: store is closed)"),
      ]);
    });
  });
});
