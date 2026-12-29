import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { createCodexAdapter } from "./index.js";

const roots: string[] = [];
const open: DatabaseSync[] = [];
afterEach(() => {
  for (const view of open.splice(0)) view.close();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

/** A Codex home whose history view knows `indexed` conversations, `alive` of them with a rollout. */
function fixture(indexed: number, alive: number, options: { mode?: string; table?: string } = {}) {
  const path = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", `view-${roots.length}`);
  mkdirSync(join(path, "sessions", "2026", "01", "01"), { recursive: true });
  roots.push(path);
  const home = realpathSync(path);
  const rollouts = Array.from({ length: alive }, (_, n) => {
    const file = join(home, "sessions/2026/01/01", `rollout-2026-01-01T00-00-00-${id(n)}.jsonl`);
    writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { id: id(n) } })}\n`);
    return file;
  });
  const view = join(home, "thread_history_1.sqlite");
  const db = new DatabaseSync(view);
  const table = options.table ?? "thread_history_projection_state";
  db.exec(`PRAGMA journal_mode=${options.mode ?? "WAL"};
    CREATE TABLE ${table}(thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER NOT NULL);
    CREATE TABLE thread_items(thread_id TEXT, item_json TEXT NOT NULL);
    INSERT INTO thread_items VALUES('${id(0)}', zeroblob(${17 * 1024 * 1024}))`);
  const insert = db.prepare(`INSERT INTO ${table} VALUES(?, 0)`);
  for (let n = 0; n < indexed; n += 1) insert.run(id(n));
  db.close();
  for (const name of ["auth.json", "config.toml", "state_5.sqlite", "logs_2.sqlite"])
    writeFileSync(join(home, name), `unchanged ${name}`);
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
  return { home, view, rollouts, prune };
}

it("drops the history view once most of its conversations are gone, and nothing else", async () => {
  const f = fixture(5, 2);
  const bytes = lstatSync(f.view).size;
  const preview = await f.prune(true);
  expect(preview).toMatchObject({ deleted_files: [f.view], freed_bytes: bytes, errors: [] });
  expect(existsSync(f.view)).toBe(true);

  expect(await f.prune()).toMatchObject({
    deleted_files: [f.view],
    freed_bytes: bytes,
    errors: [],
  });

  for (const suffix of ["", "-wal", "-shm"]) expect(existsSync(f.view + suffix)).toBe(false);
  for (const file of f.rollouts) expect(existsSync(file)).toBe(true);
  for (const name of ["auth.json", "config.toml", "state_5.sqlite", "logs_2.sqlite"])
    expect(readFileSync(join(f.home, name), "utf8")).toBe(`unchanged ${name}`);
  expect(await f.prune()).toMatchObject({ deleted_files: [], freed_bytes: 0 });
});

it("keeps a view that is mostly alive, or open in a process, and takes it when that one ends", async () => {
  const alive = fixture(4, 2);
  expect((await alive.prune()).deleted_files).toEqual([]);
  expect(existsSync(alive.view)).toBe(true);

  const f = fixture(5, 1);
  const codex = new DatabaseSync(f.view);
  open.push(codex);
  const rows = codex.prepare("SELECT count(*) AS n FROM thread_history_projection_state");
  expect(rows.get()).toEqual({ n: 5 });
  expect(await f.prune()).toMatchObject({ deleted_files: [], errors: [] });
  expect(rows.get()).toEqual({ n: 5 });
  open.pop()!.close();
  expect((await f.prune()).deleted_files).toEqual([f.view]);
});

it("keeps a view it cannot prove closed, and names one it cannot read", async () => {
  const rollback = fixture(5, 0, { mode: "DELETE" });
  expect(await rollback.prune()).toMatchObject({ deleted_files: [], errors: [] });
  expect(existsSync(rollback.view)).toBe(true);

  const other = fixture(5, 0, { table: "another_schema" });
  const result = await other.prune();
  expect(result.deleted_files).toEqual([]);
  expect(result.errors).toEqual([expect.stringContaining(other.view)]);
  expect(existsSync(other.view)).toBe(true);
});
