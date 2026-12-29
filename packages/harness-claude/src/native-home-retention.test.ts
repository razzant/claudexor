import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CONTINUITY_PROFILE_LOCATOR_ENV } from "@claudexor/core";
import { createClaudeAdapter } from "./index.js";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const old = new Date("2020-01-01");

function fixture() {
  const path = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", `claude-${roots.length}`);
  mkdirSync(path, { recursive: true });
  roots.push(path);
  const home = realpathSync(path);
  const lifetime = createClaudeAdapter().nativeHomeLifetime!;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const put = (relative: string, date = old, text = "x".repeat(1000)) => {
    const file = join(home, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    utimesSync(file, date, date);
    return file;
  };
  const session = (n: number, folder = "-repo", date = old) =>
    put(`projects/${folder}/${id(n)}.jsonl`, date);
  const prune = (
    input: { named?: Set<string>; dryRun?: boolean; max?: number; proof?: () => boolean } = {},
  ) =>
    lifetime.prune({
      home,
      protectedSessionIds: input.named ?? new Set(),
      olderThan: Date.now() - 30 * 86_400_000,
      dryRun: input.dryRun ?? false,
      maxDeletions: input.max ?? 500,
      canPrune: input.proof ?? (() => true),
    });
  return { home, lifetime, put, session, prune };
}

it("deletes old sessions nothing names, folder included, and nothing else of the account", async () => {
  const f = fixture();
  const gone = [f.session(1), f.session(1, "-repo-moved")];
  const folder = dirname(f.put(`projects/-repo/${id(1)}/tool-results/out.txt`));
  const named = f.session(2);
  const recent = f.session(3, "-repo", new Date());
  // As young as its last write: here a sub-agent's file.
  const working = f.session(4);
  f.put(`projects/-repo/${id(4)}/subagents/agent-1.jsonl`, new Date());
  const kept = [
    f.put(".claude.json"),
    f.put(".credentials.json"),
    f.put("settings.json"),
    f.put("history.jsonl"),
    f.put("projects/-repo/memory/MEMORY.md"),
    f.put("projects/-repo/notes.jsonl"),
    f.put(`file-history/${id(1)}/a`),
    // Its transcript is gone already: the CLI's own leftovers.
    f.put(`projects/-repo/${id(9)}/tool-results/out.txt`),
  ];

  const preview = await f.prune({ named: new Set([id(2)]), dryRun: true });
  expect(preview.deleted_files.sort()).toEqual([...gone].sort());
  expect(gone.every(existsSync)).toBe(true);

  const result = await f.prune({ named: new Set([id(2)]) });
  expect(result).toMatchObject({
    freed_bytes: 3000,
    kept_referenced: 1,
    kept_recent: 2,
    errors: [],
    truncated: false,
  });
  expect(result.deleted_files.sort()).toEqual([...gone].sort());
  expect([...gone, dirname(folder)].some(existsSync)).toBe(false);
  for (const file of [named, recent, working, ...kept]) expect(existsSync(file), file).toBe(true);
});

it("stops at a changed proof, a late reference, a session written meanwhile and the pass budget", async () => {
  const f = fixture();
  const file = f.session(1);
  expect((await f.prune({ proof: () => false })).holdReason).toContain("references");

  const named = new Set<string>();
  const late = await f.prune({ named, proof: () => !!named.add(id(1)) });
  expect(late).toMatchObject({ deleted_files: [], kept_referenced: 1, errors: [] });

  const touched = await f.prune({
    proof: () => {
      writeFileSync(file, "resumed");
      return true;
    },
  });
  expect(touched.holdReason).toContain("changed during the pass");
  expect(existsSync(file)).toBe(true);

  const many = fixture();
  for (const n of [1, 2, 3]) many.session(n);
  expect(await many.prune({ max: 2 })).toMatchObject({ truncated: true, budgetExhausted: true });
  expect(readdirSync(join(many.home, "projects/-repo"))).toHaveLength(1);
});

it("does not follow a linked project directory", async () => {
  const f = fixture();
  const outside = fixture();
  const file = outside.session(1);
  mkdirSync(join(f.home, "projects"));
  symlinkSync(join(outside.home, "projects/-repo"), join(f.home, "projects/-linked"), "dir");
  expect(await f.prune()).toMatchObject({ deleted_files: [], kept_unknown: 1, errors: [] });
  expect(existsSync(file)).toBe(true);
});

it("owns the engine's default home and its profiles, and no other", () => {
  const { lifetime, home } = fixture();
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const owned = realpathSync(process.env.CLAUDEXOR_CONFIG_DIR!);
  expect(lifetime.home({})?.startsWith(owned)).toBe(true);
  expect(lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: home })).toBe(home);
  expect(() =>
    lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: "/outside-owned-root" }),
  ).toThrow();
});
