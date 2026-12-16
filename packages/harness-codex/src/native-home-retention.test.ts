import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { CONTINUITY_PROFILE_LOCATOR_ENV } from "@claudexor/core";
import { createCodexAdapter } from "./index.js";
const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
const old = new Date("2020-01-01");
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
/** A synthetic session header for an independent rollout; retention reads its first line. */
const header = (n: number) =>
  `${JSON.stringify({ type: "session_meta", payload: { id: id(n) } })}\n`;
function fixture() {
  const path = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", `retention-${roots.length}`);
  mkdirSync(path, { recursive: true });
  roots.push(path);
  const home = realpathSync(path);
  const adapter = createCodexAdapter();
  const lifetime = adapter.nativeHomeLifetime!;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const seed = (n: number, ext = ".jsonl", date = old) => {
    const day = join(home, "sessions", "2020", "01", "01");
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2020-01-01T00-00-00-${id(n)}${ext}`);
    const text = header(n);
    writeFileSync(file, ext.endsWith(".zst") ? zstdCompressSync(Buffer.from(text)) : text);
    utimesSync(file, date, date);
    return file;
  };
  const prune = (protectedIds: string[] = [], dryRun = false, maxDeletions = 500) =>
    lifetime.prune({
      home,
      protectedSessionIds: new Set(protectedIds),
      olderThan: Date.now() - 30 * 86400000,
      dryRun,
      maxDeletions,
      canPrune: () => true,
    });
  return { home, adapter, lifetime, seed, prune };
}
it("deletes old unreferenced parts and preserves resume, recent groups, credentials, config and SQLite", async () => {
  const f = fixture();
  const discard = f.seed(1);
  const compressed = f.seed(1, ".jsonl.zst");
  const held = f.seed(2);
  const recentSibling = f.seed(3);
  const recent = f.seed(3, ".jsonl.zst", new Date());
  const protectedPaths = [
    "auth.json",
    "config.toml",
    "logs_1.sqlite",
    "state_5.sqlite",
    "archived_sessions/old.jsonl",
    "sessions/2020/01/01/unknown.jsonl",
  ];
  for (const name of protectedPaths) {
    const p = join(f.home, name);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, `unchanged ${name}`);
  }
  const preview = await f.prune([id(2)], true);
  expect(preview.deleted_files.sort()).toEqual([discard, compressed].sort());
  expect([discard, compressed, held, recentSibling, recent].every(existsSync)).toBe(true);
  const discardedBytes = statSync(discard).size + statSync(compressed).size;
  const result = await f.prune([id(2)]);
  expect(result.deleted_files.sort()).toEqual(preview.deleted_files);
  expect(result.freed_bytes).toBe(discardedBytes);
  expect([discard, compressed].map(existsSync)).toEqual([false, false]);
  expect([held, recentSibling, recent].every(existsSync)).toBe(true);
  expect(result.kept_referenced).toBe(1);
  expect(result.kept_recent).toBe(2);
  for (const name of protectedPaths)
    expect(readFileSync(join(f.home, name), "utf8")).toBe(`unchanged ${name}`);
  expect(
    await f.adapter.continuity!.locate(
      { nativeSessionId: id(2), cwd: "/scratch" },
      { [CONTINUITY_PROFILE_LOCATOR_ENV]: f.home },
    ),
  ).toMatchObject({ found: true, file: held });
});
it("fails closed on unrecognized references, then prunes when proof is valid", async () => {
  const f = fixture();
  const file = f.seed(1);
  await expect(f.prune(["unknown-reference-format"])).rejects.toThrow("unrecognized");
  expect(existsSync(file)).toBe(true);
  expect((await f.prune()).deleted_files).toEqual([file]);
});
it("rejects linked session stores and homes outside the managed root", async () => {
  const f = fixture();
  const outside = fixture();
  const target = outside.seed(4);
  symlinkSync(join(outside.home, "sessions"), join(f.home, "sessions"), "dir");
  await expect(f.prune()).rejects.toThrow("plain directory");
  expect(existsSync(target)).toBe(true);
  expect(() =>
    f.lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: "/outside-owned-root" }),
  ).toThrow();
});
it("continues a bounded cold-store pass", async () => {
  const f = fixture();
  const files = [0, 1, 2].map((n) => f.seed(n));
  const first = await f.prune([], false, 2);
  expect(first).toMatchObject({ truncated: true, budgetExhausted: true, errors: [] });
  expect(first.deleted_files).toHaveLength(2);
  expect(first.deleted_files.slice().sort()).toEqual(
    files.filter((path) => !existsSync(path)).sort(),
  );
  const remaining = files.filter(existsSync);
  expect(remaining).toHaveLength(1);
  const next = await f.prune([], false, 2);
  expect(next).toMatchObject({ truncated: false, errors: [] });
  expect(next.deleted_files).toEqual(remaining);
  expect(files.some(existsSync)).toBe(false);
});

it.each(["changed", "unreadable"])(
  "preserves its partial receipt when the proof is %s between unlink actions",
  async (kind) => {
    const f = fixture();
    const files = [f.seed(1), f.seed(2)];
    const result = await f.lifetime.prune({
      home: f.home,
      protectedSessionIds: new Set(),
      olderThan: Date.now() - 30 * 86400000,
      dryRun: false,
      maxDeletions: 500,
      canPrune: () => {
        const current = files.every((file) => existsSync(file));
        if (!current && kind === "unreadable") throw new Error("unreadable SQL reference");
        return current;
      },
    });
    expect(result.deleted_files).toHaveLength(1);
    expect(result.freed_bytes).toBe(Buffer.byteLength(header(1)));
    expect(result.errors.join()).toContain(kind);
    expect(files.filter((file) => existsSync(file))).toHaveLength(1);
    const resumed = await f.prune();
    expect(resumed.deleted_files).toHaveLength(1);
    expect(resumed.errors).toEqual([]);
    expect(files.some((file) => existsSync(file))).toBe(false);
  },
);

it("returns a partial resumable receipt when cancelled between native files", async () => {
  const f = fixture();
  const files = [f.seed(1), f.seed(2), f.seed(3)];
  const cancel = new AbortController();
  const result = await f.lifetime.prune({
    home: f.home,
    protectedSessionIds: new Set(),
    olderThan: Date.now() - 30 * 86400000,
    dryRun: false,
    maxDeletions: 500,
    signal: cancel.signal,
    canPrune: () => {
      cancel.abort();
      return true;
    },
  });
  expect(result.deleted_files).toHaveLength(1);
  expect(result.truncated).toBe(true);
  expect(result.errors.join()).toContain("cancelled");
  const next = await f.prune();
  expect(next.deleted_files).toHaveLength(2);
  expect(next.errors).toEqual([]);
  expect(files.some((file) => existsSync(file))).toBe(false);
});
