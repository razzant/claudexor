/** The daemon's run-scope index over the folders its runs work in (#888). Fakes only: no
 * process of this machine is listed, read or signalled. */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createAsyncProcessIdentityReader } from "@claudexor/core";
import { DaemonRunScopeIndex, type DaemonRunScopeIndexOptions } from "./run-scope-index.js";
import { RunScopeIndexPublisher } from "./run-scope-index-file.js";
import { keepingProven, type RunScopeEntry } from "./run-scope-index-rows.js";
import type { UnclearedRun } from "./run-scope-recheck.js";
import {
  BIRTH,
  FOLDER,
  known,
  LATER,
  machine,
  outcome,
  row,
} from "./test-support/scope-recheck-fakes.js";

/** The made up folders of these tests are directories; the temporary ones are what they are. */
const disk = vi.hoisted(() => ({
  hangs: false,
  asked: 0,
  held: [] as Array<() => void>,
  madeUp: [] as string[],
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const madeUp = (path: string) => /^\/(work|runtime)\//.test(path);
  const realpath = (path: string) => {
    disk.asked += 1;
    if (!disk.hangs) return madeUp(path) ? Promise.resolve(path) : real.realpath(path);
    return new Promise<string>((resolve) => disk.held.push(() => resolve(path)));
  };
  const stat = async (path: string, options: { bigint: true }) => {
    if (!madeUp(path)) return real.stat(path, options);
    if (!disk.madeUp.includes(path)) disk.madeUp.push(path);
    return { dev: 1n, ino: BigInt(disk.madeUp.indexOf(path) + 1), isDirectory: () => true };
  };
  return { ...real, realpath, stat };
});

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);
afterEach(async () => {
  disk.hangs = false;
  for (const answer of disk.held.splice(0)) answer();
  await new Promise((resolve) => setTimeout(resolve, 5)); // until then the question keeps its place
  vi.restoreAllMocks();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "claudexor-folders-"));
  dirs.push(dir);
  return dir;
}

describe.skipIf(process.platform === "win32")(
  "the run-scope index and reused folders (#888)",
  () => {
    /** One daemon life over the index file of `root`. */
    function life(root: string, over: Partial<DaemonRunScopeIndexOptions> = {}) {
      return new DaemonRunScopeIndex({
        path: join(root, "run-scopes.json"),
        owner: async () => known(process.pid, "me"),
        identity: { read: async (pid) => ({ status: "missing", pid, platform: "linux" }) },
        table: machine().table,
        reap: async () => outcome(),
        roots: () => [],
        ...over,
      });
    }
    const file = (root: string) =>
      JSON.parse(readFileSync(join(root, "run-scopes.json"), "utf8")) as {
        schema_version: number;
        entries: RunScopeEntry[];
      };
    const seed = (root: string, entries: RunScopeEntry[]) =>
      writeFileSync(join(root, "run-scopes.json"), JSON.stringify({ schema_version: 1, entries }));
    const going = () => new AbortController().signal;
    /** The earlier runs a start in `folder` could not clear. */
    const uncleared = (index: DaemonRunScopeIndex, folder = FOLDER) =>
      index.recheckFolder(folder, going());

    it("records a folder by the name the disk tells, for the next life to find the run by", async () => {
      const root = tempDir();
      const project = join(tempDir(), "project");
      const alias = join(root, "alias");
      mkdirSync(project);
      symlinkSync(project, alias);
      const first = life(root);
      const { marker } = await first.open("run-a");
      await first.recordFolder(marker, alias);
      await first.recordFolder(marker, `${alias}/`);
      const names = [realpathSync(project)];
      await vi.waitFor(() => expect(file(root).entries[0]!.folders).toEqual(names));
      expect(file(root).schema_version).toBe(1);
      // The life that opened the row never looks at it, the next one does.
      const reap = vi.fn(async () => outcome({ settled: false, incomplete: true }));
      expect(await uncleared(life(root, { reap }), project)).toEqual([
        { runId: "run-a", pids: [] },
      ]);
      expect(await uncleared(first, project)).toEqual([]);
    });

    it("waits for no disk in a start with nothing earlier on record", async () => {
      const root = tempDir();
      const index = life(root);
      [disk.hangs, disk.asked] = [true, 0];
      expect(await uncleared(index)).toEqual([]);
      expect(disk.asked).toBe(0);
      const { marker } = await index.open("run-a");
      await index.recordFolder(marker, FOLDER);
      expect(file(root).entries[0]!.folders).toEqual([FOLDER]);
    });

    it("records no folder on a host whose processes it cannot look through", async () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const root = tempDir();
      const index = life(root);
      expect(index.checksFolders).toBe(false);
      const { marker } = await index.open("run-a");
      expect(index.recordFolder(marker, FOLDER)).toBeUndefined();
      expect(file(root).entries[0]!.folders).toBeUndefined();
    });

    it("keeps a row whose folders it cannot read, and acts on none of it", async () => {
      const root = tempDir();
      const odd = [
        { ...row("run-odd"), folders: FOLDER },
        { ...row("run-odder"), copies_unread: "no" },
      ];
      seed(root, [...(odd as never[]), row("run-a")]);
      const reap = vi.fn(async () => outcome());
      expect(await uncleared(life(root, { reap }))).toEqual([]);
      expect(reap).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(file(root).entries).toEqual(odd));
    });

    it("asks in the next life too for the files of an older engine's run it could not read", async () => {
      const root = tempDir();
      seed(root, [row("run-a", { folders: undefined })]);
      const [copy, elsewhere] = ["/runtime/workspaces/task-1/a01/tree", "/work/other"];
      const told = (more: () => Promise<string[]>) => () =>
        new Map([["run-a", { folders: [FOLDER], more }]]);
      const torn = told(() => Promise.reject(new Error("torn")));
      expect(await life(root).recheckFolder(elsewhere, going(), torn)).toEqual([]);
      expect(file(root).entries).toMatchObject([{ folders: [FOLDER], copies_unread: true }]);
      const reap = vi.fn(async () => outcome());
      await life(root, { reap }).recheckFolder(
        copy,
        going(),
        told(async () => [copy]),
      );
      expect(reap).toHaveBeenCalledTimes(1);
    });

    it("never checks a run of its own life, also one opened without a measured owner", async () => {
      const reap = vi.fn(async () => outcome());
      const index = life(tempDir(), { owner: async () => null, reap });
      const { marker } = await index.open("run-a");
      await index.recordFolder(marker, FOLDER);
      expect(await uncleared(index)).toEqual([]);
      expect(reap).not.toHaveBeenCalled();
    });

    describe("and the daemon that opened a row", () => {
      const daemon = known(77);
      /** The Linux reader, and what the kernel says of that daemon: the state of its main
       * thread, the threads left, its group and birth. Nothing when it cannot be read. */
      const linux = (told: () => string | Promise<string>) => {
        const readTextFile = vi.fn(async (path: string) => {
          const [state, threads, group, birth] = (await told()).split(" ");
          expect(path).toBe("/proc/77/stat");
          return `77 (node) ${state} 1 ${group} 77 0 -1 0 0 0 0 0 0 0 0 0 20 0 ${threads} 0 ${birth} 0`;
        });
        const identity = createAsyncProcessIdentityReader({ platform: "linux", readTextFile });
        return { identity, readTextFile };
      };
      const lives = "S 12 77 1";

      it.each<[string, string, UnclearedRun[], number]>([
        ["runs, moved to another process group", "S 12 5 1", [], 0],
        ["runs, though its main thread ended", "Z 11 77 1", [], 0],
        ["cannot be read", "", [{ runId: "run-a", pids: [] }], 0],
        ["ended, and its number was given on", "S 12 77 2", [], 1],
        ["ended, and nobody collected it (a zombie)", "Z 1 77 1", [], 1],
      ])("ends what a run left only if that is gone: it %s", async (_how, told, left, reaps) => {
        const root = tempDir();
        seed(root, [row("run-a", { owner: daemon })]);
        const reap = vi.fn(async () => outcome());
        const { identity } = linux(() => told);
        expect(await uncleared(life(root, { reap, identity }))).toEqual(left);
        expect(reap).toHaveBeenCalledTimes(reaps);
      });

      it("asks once for all its rows, and nothing more after a stop", async () => {
        const root = tempDir();
        seed(root, [row("run-a", { owner: daemon }), row("run-b", { owner: daemon })]);
        const reap = vi.fn(async () => outcome());
        const live = linux(() => lives);
        expect(await uncleared(life(root, { reap, identity: live.identity }))).toEqual([]);
        expect(live.readTextFile).toHaveBeenCalledTimes(1);

        let answer!: (told: string) => void;
        const slow = linux(() => new Promise((resolve) => (answer = resolve)));
        const stop = new AbortController();
        const index = life(root, { reap, identity: slow.identity });
        const stopped = index.recheckFolder(FOLDER, stop.signal);
        await vi.waitFor(() => expect(slow.readTextFile).toHaveBeenCalled());
        stop.abort(new Error("stopped"));
        await stopped;
        answer(lives);
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(slow.readTextFile).toHaveBeenCalledTimes(1);
        expect(reap).not.toHaveBeenCalled();
      });
    });

    describe.each(["group", "marker"] as const)("and a process found only by its %s", (by) => {
      const kept = [{ pid: 301, pgid: -1, birth: BIRTH }];
      const uncertain = [{ runId: "run-a", pids: [301] }];
      /** No capture saw 301: its marker shows, or the group of its ended root tells whose it is.
       * Its first signal makes it drop both. The second ends it, or none does. */
      function leftover({ ends = false, signalled = () => {} } = {}) {
        const root = tempDir();
        const group = { pgid: 300, leader_pid: 300, leader_birth: BIRTH };
        const root_groups = by === "group" ? [group] : [];
        const left = row("run-a", { scope_start: BIRTH, root_groups });
        seed(root, [left]);
        const pc = machine({ 302: { group: 301 } }); // a stranger of its later group
        /** What each signal found on disk: all the next daemon knows if this one ends there. */
        const onDisk: unknown[] = [];
        const on = () => {
          onDisk.push(file(root).entries[0]!.captured);
          if (ends && onDisk.length > 1) pc.alive.delete(301);
          else pc.alive.set(301, { group: 301, on });
          signalled();
        };
        pc.alive.set(301, { group: 300, on, ...(by === "marker" ? { marker: left.marker } : {}) });
        // Each look for one that never ends takes its whole time, the first with some to write.
        let looks = 0;
        const time = () => (looks++ === 0 ? 1_000 : 100);
        const next = () =>
          life(root, {
            table: pc.table,
            reap: (opts) =>
              pc.reap({ ...opts, census: pc.census, deadlineMs: ends ? opts.deadlineMs : time() }),
          });
        return { root, pc, onDisk, next };
      }

      it.each<[string, (index: DaemonRunScopeIndex, signal: AbortSignal) => Promise<unknown>]>([
        ["a start in the folder", (index) => uncleared(index)],
        ["a start stopped then", (index, signal) => index.recheckFolder(FOLDER, signal)],
        ["the daemon's start", (index) => index.settleDeadOwners()],
      ])("is on record before %s signals it, and ever after", async (who, attempt) => {
        const stop = new AbortController();
        const { root, pc, onDisk, next } = leftover({
          signalled: () => who.includes("stopped") && stop.abort(new Error("stopped")),
        });
        const first = next();
        await attempt(first, stop.signal);
        for (const index of [first, next()]) expect(await uncleared(index)).toEqual(uncertain);
        expect(onDisk).not.toEqual([]);
        expect(onDisk).toEqual(onDisk.map(() => kept));
        expect(file(root).entries[0]!.captured).toEqual(kept);
        // The group it went to is nobody's proof.
        expect(pc.signals.filter((sent) => !sent.startsWith("301:"))).toEqual([]);
      });

      it("is on record before it is signalled for two starts at once", async () => {
        const { onDisk, next } = leftover({ ends: true });
        const index = next();
        expect(await Promise.all([uncleared(index), uncleared(index)])).toEqual([[], []]);
        expect(onDisk).toEqual([kept, kept]);
      });

      it("is left alone while it cannot be written down, and ended once it can", async () => {
        const { pc, onDisk, next } = leftover({ ends: true });
        const index = next();
        const publish = vi
          .spyOn(RunScopeIndexPublisher.prototype, "publish")
          .mockRejectedValue(new Error("no space left"));
        expect(await uncleared(index)).toEqual(uncertain);
        expect(pc.signals).toEqual([]);
        publish.mockRestore();
        expect(await uncleared(index)).toEqual([]);
        expect(onDisk).toEqual([kept, kept]);
      });

      it.each([
        ["ended", undefined],
        ["ended, and its number was given on", { birth: LATER }],
      ])("is over once it %s", async (_how, successor) => {
        const { root, pc, next } = leftover();
        const index = next();
        expect(await uncleared(index)).toEqual(uncertain);
        pc.alive.delete(301);
        if (successor) pc.alive.set(301, successor);
        pc.signals.length = 0;
        expect(await uncleared(index)).toEqual([]);
        expect(pc.signals).toEqual([]);
        await vi.waitFor(() => expect(file(root).entries).toEqual([]));
      });
    });

    it("retires a settled row once, however many starts checked it", async () => {
      const root = tempDir();
      seed(root, [row("run-a"), row("run-other", { folders: ["/work/other"] })]);
      const index = life(root);
      const retired: string[] = [];
      index.onRetired((entry) => retired.push(entry.run_id));
      const publish = vi.spyOn(RunScopeIndexPublisher.prototype, "publish");
      expect(await Promise.all([uncleared(index), uncleared(index)])).toEqual([[], []]);
      expect(retired).toEqual(["run-a"]);
      expect(publish).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(file(root).entries.map((entry) => entry.run_id)).toEqual(["run-other"]),
      );
    });

    it("refuses both of two starts at once for whom one of them knows, and the next", async () => {
      const root = tempDir();
      const left = row("run-a");
      seed(root, [left]);
      const pc = machine({ 300: { marker: left.marker, on: "stays" } });
      vi.spyOn(RunScopeIndexPublisher.prototype, "publish").mockResolvedValue();
      let looks = 0;
      const index = life(root, {
        table: pc.table,
        // A look that ran beside the first one would find nobody and retire the row.
        reap: async (opts) =>
          ++looks === 2 ? outcome() : pc.reap({ ...opts, census: pc.census, deadlineMs: 200 }),
      });
      const refused = [{ runId: "run-a", pids: [300] }];
      expect(await Promise.all([uncleared(index), uncleared(index)])).toEqual([refused, refused]);
      expect(looks).toBe(1);
      expect(pc.signals).toEqual(["300:SIGTERM", "300:SIGKILL"]);
      expect(index.list()).toMatchObject([{ run_id: "run-a", captured: [{ pid: 300 }] }]);
    });

    it("signals nobody for a row that left the index, before or while it is written down", async () => {
      for (const writing of [false, true]) {
        const left = row("run-a");
        const pc = machine({ 300: { marker: left.marker } });
        const rows = [left];
        const publish = vi.fn(async () => {
          rows.length = 0;
          return true;
        });
        if (!writing) rows.length = 0;
        const reap = keepingProven(pc.reap, () => rows, publish);
        const { table, census } = pc;
        const seen = await reap({ marker: left.marker, table, census, deadlineMs: 200 });
        expect(seen).toMatchObject({ settled: false, unreadable: [{ pid: 300, confirmed: true }] });
        expect(publish).toHaveBeenCalledTimes(writing ? 1 : 0);
        expect(pc.signals).toEqual([]);
      }
    });

    it("keeps an unsettled row with its first settlement time", async () => {
      const root = tempDir();
      const settledAt = "2026-10-12T14:30:00.000Z";
      seed(root, [row("run-a", { settled_at: settledAt })]);
      const survivor = { pid: 300, startToken: "linux:1" };
      const index = life(root, {
        reap: async () => outcome({ settled: false, survivors: [survivor] }),
      });
      expect(await uncleared(index)).toEqual([{ runId: "run-a", pids: [300] }]);
      await vi.waitFor(() =>
        expect(file(root).entries).toMatchObject([
          { run_id: "run-a", settled_at: settledAt, outcome: { survivors: [300] } },
        ]),
      );
    });
  },
);
