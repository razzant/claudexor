import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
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

it("stops at a changed proof, a late reference, a session taken up meanwhile and the pass budget", async () => {
  const f = fixture();
  const file = f.session(1);
  const spill = f.put(`projects/-repo/${id(1)}/tool-results/old.txt`);
  expect((await f.prune({ proof: () => false })).holdReason).toContain("references");

  const named = new Set<string>();
  const late = await f.prune({ named, proof: () => !!named.add(id(1)) });
  expect(late).toMatchObject({ deleted_files: [], kept_referenced: 1, errors: [] });

  // Its transcript or a new file of its folder: both are looked at after the last proof.
  for (const written of [join(dirname(spill), "new.txt"), file]) {
    const touched = await f.prune({
      proof: () => {
        writeFileSync(written, "resumed");
        return true;
      },
    });
    expect(touched).toMatchObject({ deleted_files: [], kept_recent: 1, errors: [] });
    expect([file, spill].every(existsSync)).toBe(true);
    rmSync(written);
    f.session(1);
  }

  const many = fixture();
  for (const n of [1, 2, 3]) many.session(n);
  expect(await many.prune({ max: 2 })).toMatchObject({ truncated: true, budgetExhausted: true });
  expect(readdirSync(join(many.home, "projects/-repo"))).toHaveLength(1);
});

it("follows no link: a linked project directory is passed over, a linked store holds the home", async () => {
  const outside = fixture();
  const files = [outside.session(1), outside.put(`projects/-repo/${id(1)}/tool-results/out.txt`)];
  const f = fixture();
  mkdirSync(join(f.home, "projects"));
  symlinkSync(join(outside.home, "projects/-repo"), join(f.home, "projects/-linked"), "junction");
  expect(await f.prune()).toMatchObject({ deleted_files: [], kept_unknown: 1, errors: [] });

  const shared = fixture();
  symlinkSync(join(outside.home, "projects"), join(shared.home, "projects"), "junction");
  const result = await shared.prune();
  expect(result).toMatchObject({ deleted_files: [], freed_bytes: 0 });
  expect(result.holdReason).toContain("Linked entry inside Claude session store");

  const swapped = fixture();
  const folder = dirname(swapped.session(1));
  const late = await swapped.prune({
    proof: () => {
      rmSync(folder, { recursive: true });
      symlinkSync(join(outside.home, "projects/-repo"), folder, "junction");
      return true;
    },
  });
  expect(late.errors).toEqual([expect.stringContaining("Linked entry")]);
  expect(late.deleted_files).toEqual([]);
  expect(files.every(existsSync)).toBe(true);
});

it("keeps a session whose move between accounts is not settled, or cannot be read", async () => {
  const f = fixture();
  const from = fixture();
  const files = [1, 2, 3].map((n) => f.session(n));
  const store = (home: string) => {
    const { dev, ino } = lstatSync(home);
    return { path: home, dev, ino };
  };
  const moves = join(realpathSync(process.env.CLAUDEXOR_CONFIG_DIR!), "claude-session-moves");
  mkdirSync(moves);
  roots.push(moves);
  const move = (n: number, state: string) =>
    JSON.stringify({
      ...{ version: 1, sid: id(n), nonce: randomUUID(), owner: { pid: 1 }, state },
      ...{ runId: null, marker: null, kind: "transfer" },
      stores: { source: store(from.home), target: store(f.home) },
      source: join(from.home, "projects/-repo", `${id(n)}.jsonl`),
      target: files[n - 1],
    });
  writeFileSync(join(moves, `${id(1)}.json`), move(1, "accepted"));
  writeFileSync(join(moves, `${id(2)}.json`), "{");
  writeFileSync(join(moves, `${id(3)}.json`), move(3, "settled"));
  const result = await f.prune();
  expect(result).toMatchObject({
    deleted_files: [files[2]],
    kept_referenced: 1,
    kept_unknown: 1,
    errors: [expect.stringContaining(id(2))],
  });
  expect(files.map(existsSync)).toEqual([true, true, false]);
});

it("holds the home at a proof it cannot read, and keeps the counts of what went before", async () => {
  const f = fixture();
  const first = f.session(1);
  f.session(2);
  let proofs = 0;
  const held = await f.prune({
    proof: () => {
      if (++proofs > 1) throw new Error("references unreadable");
      return true;
    },
  });
  expect(held).toMatchObject({ deleted_files: [first], freed_bytes: 1000 });
  expect(held.holdReason).toContain("references unreadable");
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "names what it could not remove, counts what it did and cleans the rest of the home",
  async () => {
    const f = fixture();
    const twice = [f.session(1, "-a"), f.session(1, "-b")];
    const spill = f.put(`projects/-c/${id(2)}/tool-results/out.txt`);
    const spilled = f.session(2, "-c");
    const plain = f.session(3, "-d");
    const closed = [dirname(twice[1]!), dirname(spill)];
    for (const dir of closed) chmodSync(dir, 0o500);
    try {
      const result = await f.prune();
      expect(result.deleted_files).toEqual([twice[0], spilled, plain]);
      expect(result.freed_bytes).toBe(3000);
      expect(result.holdReason).toBeUndefined();
      expect(result.errors).toEqual([
        expect.stringMatching(`${id(1)}: .*EACCES.*/-b/`),
        expect.stringMatching(`${id(2)}: .*EACCES.*tool-results`),
      ]);
      expect([twice[1]!, spill].every(existsSync)).toBe(true);
    } finally {
      for (const dir of closed) chmodSync(dir, 0o700);
    }
  },
);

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
