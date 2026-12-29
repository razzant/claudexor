import { existsSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

/** A profile HOME with old conversations, and a stand-in for `agy conversations clean`: like the
 * vendor it takes the database, leaves `brain/<id>` and passes over a conversation that is open. */
function fixture(options: { version?: string | null; open?: number[]; code?: number } = {}) {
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
  let onClean = () => {};
  const lifetime = agyNativeHomeLifetime({
    version: async () => (options.version === undefined ? "1.6.4" : options.version),
    clean: async (cleaned, ids): Promise<AgyPrintCommandResult> => {
      expect(cleaned).toBe(home);
      calls.push([...ids]);
      onClean();
      for (const one of ids)
        if (!options.open?.some((n) => id(n) === one))
          rmSync(join(home, ".gemini/antigravity-cli/conversations", `${one}.db`));
      return {
        kind: "completed",
        code: options.code ?? 0,
        signal: null,
        stdout: "",
        stderr: "",
      };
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

it("reports a vendor failure and counts only what went", async () => {
  const f = fixture({ code: 1, open: [2] });
  for (const n of [1, 2]) f.seed(n);
  const result = await f.prune({});
  expect(result.deleted_files).toEqual([f.database(1)]);
  expect(result.holdReason).toContain("did not finish cleaning");
  expect(existsSync(f.brain(2))).toBe(true);
});

it("never owns the person's own Antigravity home", () => {
  const { lifetime, home } = fixture();
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  expect(lifetime.home({})).toBeNull();
  expect(lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: home })).toBe(home);
  expect(() => lifetime.home({ [CONTINUITY_PROFILE_LOCATOR_ENV]: homedir() })).toThrow(
    "must live under",
  );
});
