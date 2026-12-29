import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CONTINUITY_PROFILE_LOCATOR_ENV } from "@claudexor/core";
import { agyNativeHomeLifetime } from "./native-home-retention.js";
import type { AgyPrintCommandResult } from "./print-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const old = new Date("2020-01-01");

const completed = (code: number): AgyPrintCommandResult => ({
  ...{ kind: "completed", code, signal: null, stdout: "", stderr: "" },
});

/** A profile HOME with old conversations, and a stand-in for `agy conversations clean`: like the
 * vendor it takes the database and the ones of its sub-agents, leaves `brain/<id>`, passes over a
 * conversation that is open and refuses the whole call for an id it does not find. `fails` ends a
 * call after its first database. */
function fixture(
  options: {
    version?: string | null;
    open?: number[];
    fails?: AgyPrintCommandResult;
    subagents?: Record<number, number>;
  } = {},
) {
  const path = join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", `agy-${roots.length}`);
  const store = join(path, ".gemini", "antigravity-cli");
  mkdirSync(join(store, "conversations"), { recursive: true });
  roots.push(path);
  const home = realpathSync(path);
  const database = (n: number) =>
    join(home, ".gemini/antigravity-cli/conversations", `${id(n)}.db`);
  const brain = (n: number) => join(home, ".gemini/antigravity-cli/brain", id(n));
  const seed = (n: number, date = old) => {
    mkdirSync(brain(n), { recursive: true });
    for (const file of [database(n), join(brain(n), "note.md")]) {
      writeFileSync(file, "x".repeat(1000));
      utimesSync(file, date, date);
    }
  };
  const calls: string[][] = [];
  let onVersion = () => {};
  let onClean = () => {};
  const lifetime = agyNativeHomeLifetime({
    version: async () => {
      onVersion();
      return options.version === undefined ? "1.6.4" : options.version;
    },
    clean: async (cleaned, ids) => {
      expect(cleaned).toBe(home);
      calls.push([...ids]);
      onClean();
      const databases = ids.map((one) =>
        join(home, ".gemini/antigravity-cli/conversations", `${one}.db`),
      );
      if (!databases.every(existsSync)) return completed(1);
      if (options.fails) databases.length = 1;
      for (const [parent, child] of Object.entries(options.subagents ?? {}))
        if (databases.includes(database(Number(parent)))) databases.push(database(child));
      for (const file of databases)
        if (!options.open?.some((n) => database(n) === file)) rmSync(file, { force: true });
      return options.fails ?? completed(0);
    },
  });
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const prune = (input: { named?: number[]; dryRun?: boolean; max?: number; proof?: boolean }) =>
    lifetime.prune({
      home,
      protectedSessionIds: new Set((input.named ?? []).map(id)),
      olderThan: Date.now() - 30 * 86_400_000,
      dryRun: input.dryRun ?? false,
      maxDeletions: input.max ?? 500,
      canPrune: () => input.proof ?? true,
    });
  return {
    ...{ home, lifetime, database, brain, seed, calls, prune },
    beforeClean: (hook: () => void) => (onVersion = hook),
    duringClean: (hook: () => void) => (onClean = hook),
  };
}

it("cleans old conversations nothing names, with their folders, and leaves the rest", async () => {
  const f = fixture({ open: [3] });
  for (const n of [1, 2, 3]) f.seed(n);
  f.seed(4, new Date());
  // A conversation is as young as its last write anywhere in it.
  f.seed(5);
  writeFileSync(join(f.brain(5), "today.md"), "");
  const token = join(f.home, ".gemini/antigravity-cli/antigravity-oauth-token");
  writeFileSync(token, "login");

  const preview = await f.prune({ named: [2], dryRun: true });
  expect(preview).toMatchObject({ deleted_files: [f.database(1), f.database(3)], errors: [] });
  expect(f.calls).toEqual([]);

  const result = await f.prune({ named: [2] });
  expect(f.calls).toEqual([[id(1), id(3)]]);
  expect(result).toMatchObject({
    deleted_files: [f.database(1)],
    freed_bytes: 2000,
    kept_referenced: 1,
    kept_recent: 3,
    errors: [],
  });
  expect([f.database(1), f.brain(1)].some(existsSync)).toBe(false);
  // Named, open in another process, written lately: whole, folder included.
  for (const n of [2, 3, 4, 5])
    expect([f.database(n), f.brain(n)].every(existsSync), String(n)).toBe(true);
  expect(existsSync(token)).toBe(true);
});

it("keeps everything when the installed CLI cannot delete by id, and says so", async () => {
  for (const version of ["1.5.18", null]) {
    const f = fixture({ version });
    f.seed(1);
    const result = await f.prune({});
    expect(f.calls).toEqual([]);
    expect(result.holdReason).toMatch(/^1 old Antigravity conversations kept .* 1\.5\.19 can$/);
    expect(existsSync(f.database(1))).toBe(true);
  }
});

it("stops at a changed proof and at the pass budget, and takes a late reference into account", async () => {
  const unproven = fixture();
  unproven.seed(1);
  expect((await unproven.prune({ proof: false })).holdReason).toContain("references");
  expect(unproven.calls).toEqual([]);

  const capped = fixture();
  for (const n of [1, 2, 3]) capped.seed(n);
  expect(await capped.prune({ max: 2 })).toMatchObject({
    deleted_files: [capped.database(1), capped.database(2)],
    truncated: true,
    budgetExhausted: true,
  });

  const late = fixture();
  for (let n = 1; n <= 51; n += 1) late.seed(n);
  const named = new Set<string>();
  late.duringClean(() => named.add(id(51)));
  const lifetime = late.lifetime;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const result = await lifetime.prune({
    home: late.home,
    protectedSessionIds: named,
    olderThan: Date.now() - 30 * 86_400_000,
    dryRun: false,
    maxDeletions: 500,
    canPrune: () => true,
  });
  expect(late.calls.map((ids) => ids.length)).toEqual([50]);
  expect(result).toMatchObject({ kept_referenced: 1, errors: [] });
  expect([late.database(51), late.brain(51)].every(existsSync)).toBe(true);
});

it("leaves out what was taken up, or went away, between the listing and the call", async () => {
  const f = fixture();
  for (const n of [1, 2, 3]) f.seed(n);
  f.beforeClean(() => {
    writeFileSync(join(f.brain(1), "today.md"), "");
    rmSync(f.database(2)); // the vendor refuses a call that names a missing one
  });
  const result = await f.prune({});
  expect(f.calls).toEqual([[id(3)]]);
  expect(result).toMatchObject({ deleted_files: [f.database(3)], kept_recent: 1, errors: [] });
  expect([f.database(1), f.brain(1), f.brain(2)].every(existsSync)).toBe(true);
});

it("takes the folder of a sub-agent whose database went with an earlier call", async () => {
  const f = fixture({ subagents: { 1: 51 } });
  for (let n = 1; n <= 51; n += 1) f.seed(n);
  const result = await f.prune({});
  expect(f.calls.map((ids) => ids.length)).toEqual([50]);
  expect(result.errors).toEqual([]);
  expect(result.deleted_files).toHaveLength(51);
  expect(existsSync(f.brain(51))).toBe(false);
});

it("removes no folder after a call that did not finish, and counts what is gone", async () => {
  for (const fails of [
    completed(7),
    { ...completed(0), code: null, signal: "SIGKILL" } as const,
    {
      kind: "failed",
      reason: "aborted",
      detail: "it was aborted",
      stdout: "",
      stderr: "",
    } as const,
  ]) {
    const f = fixture({ fails });
    for (const n of [1, 2]) f.seed(n);
    const log = `${f.database(1)}-wal`;
    writeFileSync(log, "x".repeat(500));
    utimesSync(log, old, old);
    const result = await f.prune({});
    // One database went: its log and its folder are still there and are not counted.
    expect(result).toMatchObject({ deleted_files: [f.database(1)], freed_bytes: 1000 });
    expect(result.kept_recent).toBe(0);
    expect(result.holdReason).toMatch(/did not finish cleaning .*(exit 7|SIGKILL|aborted)/);
    expect(result.holdReason).toMatch(new RegExp(`folders left in .*brain: ${id(1)}$`));
    expect([log, f.brain(1), f.database(2), f.brain(2)].every(existsSync)).toBe(true);
  }
});

it("leaves a folder that was written to, or led elsewhere, while the vendor cleaned", async () => {
  const written = fixture();
  written.seed(1);
  written.duringClean(() => writeFileSync(join(written.brain(1), "today.md"), "new"));
  const result = await written.prune({});
  expect(result).toMatchObject({ deleted_files: [written.database(1)], freed_bytes: 1000 });
  expect(result.errors).toEqual([expect.stringContaining("written to meanwhile")]);
  expect(existsSync(join(written.brain(1), "today.md"))).toBe(true);

  const [outside, moved] = [fixture(), fixture()];
  for (const home of [outside, moved]) home.seed(1);
  const brains = [moved, outside].map((f) => join(f.home, ".gemini/antigravity-cli/brain"));
  moved.duringClean(() => {
    rmSync(brains[0]!, { recursive: true });
    symlinkSync(brains[1]!, brains[0]!, "junction");
  });
  expect((await moved.prune({})).errors).toEqual([
    expect.stringContaining("is not a plain directory"),
  ]);
  expect(existsSync(outside.brain(1))).toBe(true);
});

it("leaves the folders of a profile that was moved away while the vendor cleaned", async () => {
  // The profile itself, then the folder that houses all of them; a link stands in its place.
  for (const which of ["profile", "profiles"]) {
    const f = fixture();
    f.seed(1);
    const from = which === "profile" ? f.home : dirname(f.home);
    const to = `${from}-moved`;
    f.duringClean(() => {
      renameSync(from, to);
      symlinkSync(to, from, "junction");
    });
    try {
      const { errors, freed_bytes } = await f.prune({});
      expect(errors, which).toEqual([expect.stringContaining("leads to another place")]);
      expect(freed_bytes, which).toBe(1000);
      expect(existsSync(f.brain(1)), which).toBe(true);
    } finally {
      rmSync(from);
      renameSync(to, from);
    }
  }
});

it("holds a home whose store is reached through a link, and deletes nothing behind it", async () => {
  for (const link of [".gemini", ".gemini/antigravity-cli/brain"]) {
    const outside = fixture();
    const f = fixture();
    for (const home of [outside, f]) home.seed(1);
    rmSync(join(f.home, link), { recursive: true });
    symlinkSync(join(outside.home, link), join(f.home, link), "junction");
    const result = await f.prune({});
    expect(result.holdReason).toContain("is not a plain directory");
    expect(result.deleted_files).toEqual([]);
    expect(f.calls).toEqual([]);
    expect([outside.database(1), outside.brain(1)].every(existsSync), link).toBe(true);
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps what it cannot read, names a folder it cannot remove and goes on with the rest",
  async () => {
    const f = fixture();
    for (const n of [1, 2, 3]) f.seed(n);
    chmodSync(f.brain(1), 0o000);
    chmodSync(f.brain(2), 0o500);
    try {
      const result = await f.prune({});
      expect(f.calls).toEqual([[id(2), id(3)]]);
      expect(result).toMatchObject({
        deleted_files: [f.database(2), f.database(3)],
        freed_bytes: 3000,
        kept_unknown: 1,
      });
      expect(result.holdReason).toBeUndefined();
      expect(result.errors).toEqual([
        expect.stringMatching(`${id(1)} kept: .*EACCES`),
        expect.stringMatching(`${id(2)}: .*EACCES.*brain`),
      ]);
      expect([f.database(1), f.brain(1), f.brain(2)].every(existsSync)).toBe(true);
    } finally {
      for (const n of [1, 2]) chmodSync(f.brain(n), 0o700);
    }
  },
);

it("never owns the person's own Antigravity home", () => {
  const { lifetime, home } = fixture();
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  expect(lifetime.home({})).toBeNull();
  expect(lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: home })).toBe(home);
  expect(() => lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: homedir() })).toThrow(
    "must live under",
  );
});
