import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { forgetVanished, HISTORY_VIEW_ROLE } from "./history-view-worker.js";
import { forgetVanishedConversations } from "./history-view.js";
import { createCodexAdapter } from "./index.js";

const roots: string[] = [];
const open: DatabaseSync[] = [];
afterEach(() => {
  for (const view of open.splice(0)) view.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const TABLES = ["thread_items", "thread_realtime_items", "thread_turns"];

/** A Codex home whose index holds `indexed` conversations of 300 KB. `files` keep theirs. */
function fixture(indexed: number, files: string[], { vacuum = 2, without = "" } = {}) {
  const path = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", `view-${roots.length}`);
  roots.push(path);
  for (const dir of ["sessions/2026/01/01", "archived_sessions"])
    mkdirSync(join(path, dir), { recursive: true });
  const home = realpathSync(path);
  for (const file of files)
    writeFileSync(
      join(home, file),
      `${JSON.stringify({ type: "session_meta", payload: { id: /[0-9a-f-]{36}(?=\.jsonl)/.exec(file)![0] } })}\n`,
    );
  const view = join(home, "thread_history_1.sqlite");
  const db = new DatabaseSync(view);
  open.push(db);
  db.exec(`PRAGMA auto_vacuum=${vacuum}; PRAGMA journal_mode=WAL;
    CREATE TABLE thread_history_projection_state(thread_id TEXT PRIMARY KEY)`);
  const tables = TABLES.filter((name) => name !== without);
  for (const table of tables)
    db.exec(`CREATE TABLE ${table}(thread_id TEXT, item TEXT, PRIMARY KEY(thread_id, item))`);
  /** One conversation as Codex indexes it: its rows and its checkpoint together. */
  const index = (n: number) => {
    for (const table of tables)
      for (let item = 0; item < 40; item += 1)
        db.prepare(`INSERT INTO ${table} VALUES(?, ? || zeroblob(1300))`).run(id(n), String(item));
    db.prepare("INSERT INTO thread_history_projection_state VALUES(?)").run(id(n));
  };
  db.exec("BEGIN");
  for (let n = 0; n < indexed; n += 1) index(n);
  db.exec("COMMIT");
  /** The ids each table still names. */
  const named = () =>
    ["thread_history_projection_state", ...tables].map((table) =>
      db
        .prepare(`SELECT DISTINCT thread_id AS id FROM ${table} ORDER BY 1`)
        .all()
        .map((row) => Number(String(row["id"]).slice(-12))),
    );
  const lifetime = createCodexAdapter().nativeHomeLifetime!;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const tidy = () => lifetime.tidy!(home);
  return { home, view, db, index, named, tidy };
}
const dated = (n: number) => `sessions/2026/01/01/rollout-2026-01-01T00-00-00-${id(n)}.jsonl`;
const all = (n: number) => Array.from({ length: n }, (_, index) => index);
const four = <T>(value: T) => [value, value, value, value];

it("forgets the conversations without a file, beside an open connection, and shrinks the index", async () => {
  // Alive: a dated file, an archived one, a compressed one.
  const f = fixture(12, [
    dated(1),
    `archived_sessions/rollout-2026-01-01T00-00-00-${id(3)}.jsonl`,
    `${dated(5)}.zst`,
  ]);
  const bytes = lstatSync(f.view).size;
  const { freedBytes, more } = await f.tidy();
  expect(more).toBe(false);
  expect(f.named()).toEqual(four([1, 3, 5]));
  expect(f.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(f.db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
  expect(lstatSync(f.view).size).toBeLessThan(bytes / 2);
  expect(freedBytes).toBeGreaterThan(bytes / 2);
  expect(await f.tidy()).toEqual({ freedBytes: 0, more: false });
});

it("stops between whole conversations when its time is up, and goes on from there", async () => {
  const f = fixture(6, [dated(0)]);
  // A clock that moves with every look at it stops the visit at one place on every machine.
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 1));
  const job = { role: HISTORY_VIEW_ROLE, home: f.home, view: f.view, budgetMs: 8 } as const;
  const more = await forgetVanished(job).finally(() => clock.mockRestore());
  expect(more).toBe(true);
  // What went, went from every table: a file that comes back is indexed anew, without a hole.
  expect(f.named()).toEqual(four([0, 4, 5]));
  expect((await f.tidy()).more).toBe(false);
  expect(f.named()).toEqual(four([0]));
  expect(f.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
});

it("ends at once when it is stopped, whatever its thread is doing", async () => {
  const stopped = { freedBytes: 0, more: true };
  const f = fixture(6, [dated(0)]);
  expect(await forgetVanishedConversations(f.home, AbortSignal.abort())).toEqual(stopped);
  f.db.exec("BEGIN IMMEDIATE"); // the thread waits for this lock
  expect(await forgetVanishedConversations(f.home, AbortSignal.timeout(50))).toEqual(stopped);
  expect(f.db.isTransaction).toBe(true);
  f.db.exec("COMMIT");

  // Here it has failed by the time of the stop, and only then can anybody hear of it.
  const other = fixture(12, [], { without: "thread_turns" });
  const stop = new AbortController();
  const visit = forgetVanishedConversations(other.home, stop.signal);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  stop.abort();
  expect(await visit).toEqual(stopped);
  await pause(50);
});

it("waits for another pass while the index is being written, and never claims what was added", async () => {
  const f = fixture(6, [dated(9)]);
  f.db.exec("BEGIN IMMEDIATE");
  expect(await f.tidy()).toEqual({ freedBytes: 0, more: true });
  expect(f.named()).toEqual(four(all(6)));
  const visit = f.tidy();
  await pause(200);
  f.index(9);
  f.db.exec("COMMIT");
  expect((await visit).freedBytes).toBeGreaterThanOrEqual(0);
  expect(f.named()[0]).toContain(9);
  expect((await f.tidy()).more).toBe(false);
  expect(f.named()).toEqual(four([9]));
});

it("stops cutting while a reader still needs the log", async () => {
  const f = fixture(12, [dated(0)]);
  const bytes = lstatSync(f.view).size;
  const reader = new DatabaseSync(f.view);
  open.push(reader);
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM thread_items").get();
  expect(await f.tidy()).toEqual({ freedBytes: 0, more: true });
  expect(lstatSync(f.view).size).toBe(bytes);
  reader.exec("COMMIT");
  const { freedBytes, more } = await f.tidy();
  expect(more).toBe(false);
  expect(freedBytes).toBeGreaterThan(bytes / 2);
  expect(lstatSync(f.view).size).toBeLessThan(bytes / 2);
});

it("frees the rows, not the file, where Codex made it without the shrinking mode", async () => {
  const f = fixture(6, [dated(0)], { vacuum: 0 });
  expect(await f.tidy()).toEqual({ freedBytes: 0, more: false });
  expect(f.named()).toEqual(four([0]));
});

it("keeps an index it does not know whole, or whose folders it cannot read, and names it", async () => {
  const other = fixture(12, [], { without: "thread_turns" });
  await expect(other.tidy()).rejects.toThrow(other.view);
  expect(other.named()).toEqual([all(12), all(12), all(12)]);

  const f = fixture(6, []);
  rmSync(join(f.home, "archived_sessions"), { recursive: true });
  writeFileSync(join(f.home, "archived_sessions"), "not a folder");
  await expect(f.tidy()).rejects.toThrow(f.view);
  expect(f.named()).toEqual(four(all(6)));
});
