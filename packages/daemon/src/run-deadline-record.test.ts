/** The durable record's write policy: nothing is confirmed before the
 * directory entry of the replaced record is flushed. */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const flush = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; recordVisible: boolean; completed: boolean }>,
  before: null as null | ((dir: string) => Promise<void>),
  watch: null as string | null,
}));
vi.mock("@claudexor/util", async (original) => {
  const actual = await original<typeof import("@claudexor/util")>();
  return {
    ...actual,
    fsyncDirectoryAsync: async (path: string, platform?: NodeJS.Platform) => {
      const call = {
        path,
        recordVisible: flush.watch !== null && existsSync(flush.watch),
        completed: false,
      };
      flush.calls.push(call);
      await flush.before?.(path);
      await actual.fsyncDirectoryAsync(path, platform);
      call.completed = true;
    },
  };
});

const { RunDeadlines } = await import("./run-deadlines.js");
const { priorPath, readRecord, writeRecord } = await import("./run-deadline-record.js");

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0);
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "d-rdr-"));
  dirs.push(dir);
  return dir;
};

describe("run-deadline record durability", () => {
  it("flushes the directory after the rename, before the write resolves", async () => {
    const dir = temp();
    const path = join(dir, "job.json");
    flush.calls.length = 0;
    flush.watch = path;
    const deadlines = new RunDeadlines({ dir, spawnWarden: async () => ({ pid: 1 }) });
    await deadlines.stage("job", {
      own: deadlines.toPoint(new Date(Date.now() + 60_000).toISOString()),
      successorOf: null,
      parentJobId: null,
    });
    const flushed = { path: dir, recordVisible: true, completed: true };
    expect(flush.calls).toEqual([flushed]);
    const record = readRecord(path);
    if (!record || record === "unreadable") throw new Error("Missing staged record");
    await writeRecord(path, record);
    expect(flush.calls).toEqual([flushed, flushed]);
    await deadlines.dispose();
  });

  it("a set is confirmed only once its directory flush completed", async () => {
    const dir = temp();
    const deadlines = new RunDeadlines({ dir, spawnWarden: async () => ({ pid: 1 }) });
    await deadlines.stage("job", {
      own: deadlines.toPoint(new Date(Date.now() + 60_000).toISOString()),
      successorOf: null,
      parentJobId: null,
    });
    deadlines.admit("job");
    const path = join(dir, "job.json");
    flush.watch = path;
    let release!: () => void;
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const committed = new Promise<void>((resolve) => (entered = resolve));
    flush.before = async (directory) => {
      const current = readRecord(path);
      if (
        directory === dir &&
        current &&
        current !== "unreadable" &&
        current.revision === 1 &&
        !existsSync(priorPath(path))
      ) {
        entered();
        await pending;
      }
    };
    let confirmed = false;
    const set = deadlines
      .set(
        "job",
        { at: new Date(Date.now() + 90_000).toISOString(), expectedRevision: 0 },
        { delegated: false },
      )
      .then((snapshot) => {
        confirmed = true;
        return snapshot;
      });
    try {
      expect(await Promise.race([committed.then(() => "flush"), set.then(() => "set")])).toBe(
        "flush",
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(confirmed).toBe(false);
    } finally {
      flush.before = null;
      release();
    }
    expect((await set).revision).toBe(1);
    expect(flush.calls.at(-1)).toEqual({ path: dir, recordVisible: true, completed: true });
    await deadlines.dispose();
  });
});
