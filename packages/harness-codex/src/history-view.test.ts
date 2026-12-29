import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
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
  for (const table of TABLES.filter((name) => name !== without)) {
    db.exec(`CREATE TABLE ${table}(thread_id TEXT, item TEXT, PRIMARY KEY(thread_id, item))`);
    const row = db.prepare(`INSERT INTO ${table} VALUES(?, ? || zeroblob(1300))`);
    db.exec("BEGIN");
    for (let n = 0; n < indexed; n += 1)
      for (let item = 0; item < 40; item += 1) row.run(id(n), String(item));
    db.exec("COMMIT");
  }
  for (let n = 0; n < indexed; n += 1)
    db.prepare("INSERT INTO thread_history_projection_state VALUES(?)").run(id(n));
  /** The ids each table still names. */
  const named = () =>
    ["thread_history_projection_state", ...TABLES.filter((name) => name !== without)].map((table) =>
      db
        .prepare(`SELECT DISTINCT thread_id AS id FROM ${table} ORDER BY 1`)
        .all()
        .map((row) => Number(String(row["id"]).slice(-12))),
    );
  const lifetime = createCodexAdapter().nativeHomeLifetime!;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const prune = (dryRun = false) =>
    lifetime.prune({
      home,
      protectedSessionIds: new Set<string>(),
      olderThan: Date.now() - 30 * 86_400_000,
      dryRun,
      maxDeletions: 500,
      canPrune: () => true,
    });
  return { home, view, db, named, prune };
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
  expect(await f.prune(true)).toMatchObject({ deleted_files: [], freed_bytes: 0, errors: [] });
  expect(f.named()).toEqual(four(all(12)));

  const result = await f.prune();
  expect(result).toMatchObject({ deleted_files: [], errors: [], truncated: false });
  expect(f.named()).toEqual(four([1, 3, 5]));
  expect(f.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(f.db.prepare("PRAGMA freelist_count").get()).toEqual({ freelist_count: 0 });
  open.pop()!.close(); // the last connection writes the log back
  const left = lstatSync(f.view).size;
  expect(left).toBeLessThan(bytes / 2);
  expect(result.freed_bytes).toBeGreaterThan(bytes / 2);

  expect(await f.prune()).toMatchObject({ freed_bytes: 0, errors: [], truncated: false });
});

it("stops with its time or its signal, and the next visit goes on from there", async () => {
  const f = fixture(6, [dated(0)]);
  expect(await forgetVanishedConversations(f.home, undefined, 0)).toMatchObject({ more: true });
  expect(await forgetVanishedConversations(f.home, AbortSignal.timeout(1))).toMatchObject({
    more: true,
  });
  expect(f.db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  expect(f.named()[0]).toContain(0);
  expect((await f.prune()).truncated).toBe(false);
  expect(f.named()).toEqual(four([0]));
});

it("waits for another pass while the index is being written", async () => {
  const f = fixture(6, []);
  f.db.exec("BEGIN IMMEDIATE");
  expect(await f.prune()).toMatchObject({ freed_bytes: 0, errors: [], truncated: true });
  f.db.exec("COMMIT");
  expect(await f.prune()).toMatchObject({ errors: [], truncated: false });
  expect(f.named()).toEqual(four([]));
});

it("frees the rows, not the file, where Codex made it without the shrinking mode", async () => {
  const f = fixture(6, [dated(0)], { vacuum: 0 });
  expect(await f.prune()).toMatchObject({ freed_bytes: 0, errors: [], truncated: false });
  expect(f.named()).toEqual(four([0]));
});

it("keeps an index it does not know whole, or whose folders it cannot read, and names it", async () => {
  const other = fixture(12, [], { without: "thread_turns" });
  expect((await other.prune()).errors).toEqual([expect.stringContaining(other.view)]);
  expect(other.named()[0]).toEqual(all(12));

  const f = fixture(6, []);
  rmSync(join(f.home, "archived_sessions"), { recursive: true });
  writeFileSync(join(f.home, "archived_sessions"), "not a folder");
  expect((await f.prune()).errors).toEqual([expect.stringContaining(f.view)]);
  expect(f.named()).toEqual(four(all(6)));
  expect(existsSync(f.view)).toBe(true);
});
