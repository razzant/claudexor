/**
 * A Claude session move never overwrites or deletes a file it did not create,
 * and a target that did not accept the session gets its staged copy rolled back.
 */
import { readMove, parkMove } from "./session-move-record.js";
import {
  acceptedClaudeSubscription,
  reconcileClaudeMove,
  settledClaudeMove,
} from "./session-move.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  CONTINUITY_PROFILE_KIND_ENV,
  CONTINUITY_PROFILE_LOCATOR_ENV,
  moveReversalEvidencePath,
} from "@claudexor/core";
import { claudeContinuity, claudeProjectDirName } from "./continuity.js";
import { HarnessRunSpec } from "@claudexor/schema";
import { prepareMovedInvocation } from "./account-switch.js";

const fault = vi.hoisted(() => ({
  beforeLink: undefined as ((from: string, to: string) => void) | undefined,
  afterLink: undefined as ((from: string, to: string) => void) | undefined,
  beforeOpen: undefined as ((path: string) => void) | undefined,
  beforeRename: undefined as ((from: string, to: string) => void) | undefined,
  beforeUnlink: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync(from: string, to: string) {
      fault.beforeLink?.(from, to);
      fs.linkSync(from, to);
      fault.afterLink?.(from, to);
    },
    openSync(path: string, flags: string | number, mode?: number) {
      fault.beforeOpen?.(path);
      return fs.openSync(path, flags, mode);
    },
    renameSync(from: string, to: string) {
      fault.beforeRename?.(from, to);
      fs.renameSync(from, to);
    },
    unlinkSync(path: string) {
      fault.beforeUnlink?.(path);
      fs.unlinkSync(path);
    },
  };
});

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function store(root: string, name: string): string {
  const dir = join(root, "profiles", `claude-${name}`);
  mkdirSync(dir, { recursive: true });
  roots.push(dir);
  return realpathSync(dir);
}

function seed(storeDir: string, cwd: string, sid: string, withSidecar = false): string {
  const projectDir = join(storeDir, "projects", claudeProjectDirName(cwd));
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, `${sid}.jsonl`);
  writeFileSync(file, `{"type":"user","session_id":"${sid}"}\n`);
  if (withSidecar) {
    mkdirSync(join(projectDir, sid, "tool-results"), { recursive: true });
    writeFileSync(join(projectDir, sid, "tool-results", "big.txt"), "spilled output\n");
  }
  return file;
}

function pair(suffix: string) {
  const root = process.env.CLAUDEXOR_CONFIG_DIR!;
  const a = store(root, `own-a-${suffix}`);
  const b = store(root, `own-b-${suffix}`);
  return {
    a,
    b,
    envA: { [CONTINUITY_PROFILE_LOCATOR_ENV]: a },
    envB: { [CONTINUITY_PROFILE_LOCATOR_ENV]: b },
  };
}

describe("Claude move custody", () => {
  it.each(["equal", "prefix", "diverged", "sidecar", "other cwd"])(
    "refuses a pre-existing %s destination without touching it",
    async (kind) => {
      const { a, b, envA, envB } = pair(`collision-${kind.replaceAll(" ", "-")}`);
      const sid = "collision";
      const source = seed(a, "/w", sid, true);
      const original = readFileSync(source, "utf8");
      const dir = join(
        b,
        "projects",
        claudeProjectDirName(kind === "other cwd" ? "/other" : "/target"),
      );
      mkdirSync(dir, { recursive: true });
      const dest = kind === "sidecar" ? join(dir, sid) : join(dir, `${sid}.jsonl`);
      const bytes =
        kind === "prefix"
          ? original.slice(0, -3)
          : kind === "diverged"
            ? "conflicting history"
            : original;
      writeFileSync(dest, bytes);
      const moved = await claudeContinuity.move(
        { file: source, sidecars: [], nativeSessionId: sid },
        envA,
        envB,
        "/target",
      );
      expect(moved).toMatchObject({ ok: false });
      expect(readFileSync(source, "utf8")).toBe(original);
      expect(readFileSync(dest, "utf8")).toBe(bytes);
      expect(readdirSync(dir)).toEqual([kind === "sidecar" ? sid : `${sid}.jsonl`]);
    },
  );

  it("refuses a source with two exact IDs across project directories", async () => {
    const { a, b, envA, envB } = pair("duplicate");
    const first = seed(a, "/w", "dup");
    const second = seed(a, "/other", "dup");
    expect(
      await claudeContinuity.move(
        { file: first, sidecars: [], nativeSessionId: "dup" },
        envA,
        envB,
        "/w",
      ),
    ).toMatchObject({ ok: false });
    expect([first, second].every(existsSync)).toBe(true);
    expect(readdirSync(b)).toEqual([]);
  });

  async function setup(sid: string, shared = false) {
    const { a, envA, envB } = pair(sid);
    const source = seed(a, "/w", sid, true);
    const moved = await claudeContinuity.move(
      { file: source, sidecars: [], nativeSessionId: sid },
      envA,
      shared ? envA : envB,
      "/target",
    );
    if (!moved.ok || !moved.custody) throw new Error(`missing custody: ${JSON.stringify(moved)}`);
    return { ...moved.custody, source, envA, envB, sid };
  }

  it("does not lose a source replacement at the set-aside syscall", async () => {
    const { a, b, envA, envB } = pair("set-aside-race");
    const sid = "set-aside-race";
    const source = seed(a, "/w", sid);
    const replacement = `${source}.replacement`;
    const target = join(b, "projects", claudeProjectDirName("/target"), `${sid}.jsonl`);
    const original = readFileSync(source);
    writeFileSync(replacement, "new writer's bytes\n");
    const interleave = (from: string, to: string) => {
      if (from === source && to.startsWith(`${source}.claudexor-moved-`))
        renameSync(replacement, source);
    };
    fault.afterLink = fault.beforeRename = interleave;
    try {
      const result = await claudeContinuity.move(
        { file: source, sidecars: [], nativeSessionId: sid },
        envA,
        envB,
        "/target",
      );
      expect(result).toMatchObject({ ok: false });
      expect(readFileSync(source, "utf8")).toBe("new writer's bytes\n");
      expect(existsSync(target)).toBe(false);
      expect(readFileSync(`${target}.claudexor-moved-${readMove(sid)!.nonce}.stage`)).toEqual(
        original,
      );
    } finally {
      fault.afterLink = fault.beforeRename = undefined;
    }
  });

  it.each(["unchanged", "extended"])(
    "reports no restoration when A changes while B's %s copy is put aside",
    async (target) => {
      const f = await setup(`late-source-damage-${target}`);
      if (target === "extended") appendFileSync(f.target.file, "B's refused prompt\n");
      const kept = readFileSync(f.target.file);
      const nonce = readMove(f.sid)!.nonce;
      fault.beforeUnlink = (path) => {
        if (path.includes(".unaccepted") && path.endsWith("big.txt"))
          writeFileSync(f.recoveryPaths.sourceBackup, "damaged\n");
      };
      try {
        expect(await f.reverse()).toMatchObject({ restored: false, targetUsable: false });
      } finally {
        fault.beforeUnlink = undefined;
      }
      expect(readFileSync(`${f.target.file}.claudexor-moved-${nonce}.unaccepted`)).toEqual(kept);
      expect(readFileSync(f.recoveryPaths.sourceBackup, "utf8")).toBe("damaged\n");
      expect(readMove(f.sid)?.state).not.toBe("settled");
    },
  );

  it("keeps a transcript that takes B's name at the quarantine syscall", async () => {
    const f = await setup("quarantine-race");
    const original = readFileSync(f.recoveryPaths.sourceBackup);
    const quarantine = `${f.target.file}.claudexor-moved-${readMove(f.sid)!.nonce}.unaccepted`;
    const replacement = `${f.target.file}.replacement`;
    writeFileSync(replacement, "a later B transcript\n");
    let raced = false;
    fault.afterLink = fault.beforeRename = (from, to) => {
      if (raced || from !== f.target.file || to !== quarantine) return;
      raced = true;
      renameSync(replacement, f.target.file);
    };
    try {
      expect(await f.reverse()).toMatchObject({
        restored: true,
        note: expect.stringContaining(`Retained target evidence at ${quarantine}`),
      });
    } finally {
      fault.afterLink = fault.beforeRename = undefined;
    }
    expect(raced).toBe(true);
    expect(readFileSync(quarantine, "utf8")).toBe("a later B transcript\n");
    expect(readFileSync(f.source)).toEqual(original);
  });

  it.each(["replacement", "truncation"])(
    "retains both verified copies after %s at A while fingerprinting B's quarantine",
    async (kind) => {
      const f = await setup(`a-public-${kind}`);
      const original = readFileSync(f.target.file);
      const quarantine = `${f.target.file}.claudexor-moved-${readMove(f.sid)!.nonce}.unaccepted`;
      const replacement = `${f.source}.fixture`;
      writeFileSync(replacement, "another A writer\n");
      let raced = false;
      fault.beforeOpen = (path) => {
        if (path !== quarantine || raced) return;
        raced = true;
        if (kind === "replacement") renameSync(replacement, f.source);
        else writeFileSync(f.source, "");
      };
      let result;
      try {
        result = await f.reverse();
      } finally {
        fault.beforeOpen = undefined;
      }
      expect(raced).toBe(true);
      expect(existsSync(quarantine) && readFileSync(quarantine)).toEqual(original);
      expect(
        existsSync(f.recoveryPaths.sourceBackup) && readFileSync(f.recoveryPaths.sourceBackup),
      ).toEqual(original);
      expect(result).toMatchObject({ restored: false, targetUsable: false, sourceVerified: false });
      expect(result.note).toContain(quarantine);
      expect(result.note).toContain(f.recoveryPaths.sourceBackup);
      expect(readMove(f.sid)?.state).not.toBe("settled");
    },
  );

  it.each(["replacement", "truncation"])(
    "does not report a shared transcript restored after %s",
    async (kind) => {
      const f = await setup(`shared-damage-${kind}`, true);
      const changed = kind === "replacement" ? "unrelated transcript\n" : "";
      if (kind === "replacement") {
        writeFileSync(`${f.source}.fixture`, changed);
        renameSync(`${f.source}.fixture`, f.source);
      } else writeFileSync(f.source, changed);
      expect(await f.reverse()).toMatchObject({
        restored: false,
        sourceVerified: false,
        targetUsable: false,
        note: expect.stringContaining(f.source),
      });
      expect(readFileSync(f.source, "utf8")).toBe(changed);
      expect(readMove(f.sid)?.state).not.toBe("settled");
    },
  );

  it.each(["present", "removed"])(
    "records the reversal with its run, never recreating a %s run directory",
    async (kind) => {
      const f = await setup(`run-directory-${kind}`);
      const runDir = join(dirname(f.envA[CONTINUITY_PROFILE_LOCATOR_ENV]!), `run-${kind}`);
      roots.push(runDir);
      const capsule = {
        harness: "claude",
        nativeSessionId: f.sid,
        requestedModel: null,
        file: f.source,
        mtimeMs: null,
        sidecars: [],
        cwd: "/w",
        holderProfileId: "a",
      };
      f.bind?.({
        attemptId: "a01",
        runDir,
        source: capsule,
        target: { ...capsule, file: f.target.file, holderProfileId: "b" },
        sourceLimit: null,
      });
      f.beforeLaunch?.({}, undefined, "try-b");
      f.observeExit?.();
      if (kind === "present") mkdirSync(runDir);
      expect(await f.reverse()).toMatchObject({ restored: true });
      expect(existsSync(moveReversalEvidencePath(runDir, "a01", "try-b"))).toBe(kind === "present");
      expect(existsSync(runDir)).toBe(kind === "present");
    },
  );

  it("does not trust an old exit-only custody record after restart", async () => {
    const f = await setup("legacy-exit");
    f.beforeLaunch?.({});
    const record = readMove(f.sid)!;
    const { updateMove } = await import("./session-move-record.js");
    updateMove(record, { state: "launched", ...{ terminated: true } });
    parkMove(record);
    expect(await reconcileClaudeMove(f.sid, null)).toContain("unresolved");
    expect(existsSync(f.recoveryPaths.sourceBackup)).toBe(true);
    expect(existsSync(f.target.file)).toBe(true);
  });

  it("recovers across device renumbering at the same canonical path, inode and bytes", async () => {
    const f = await setup("renumbered-device");
    const record = readMove(f.sid)!;
    const { updateMove } = await import("./session-move-record.js");
    const renumber = <T extends { dev: number }>(entry: T): T => ({ ...entry, dev: entry.dev + 1 });
    updateMove(record, {
      stores: { source: renumber(record.stores.source), target: renumber(record.stores.target) },
      original: renumber(record.original),
      staged: renumber(record.staged!),
    });
    parkMove(record);
    expect(await reconcileClaudeMove(f.sid)).toBeNull();
    expect(existsSync(f.source)).toBe(true);
    expect(existsSync(f.target.file)).toBe(false);
  });

  it("accepts aliases of the profile roots, while using physical paths for the move", async () => {
    const { a, b } = pair("root-aliases");
    const alias = `${a}-alias`;
    roots.push(alias);
    symlinkSync(a, alias, process.platform === "win32" ? "junction" : "dir");
    const sid = "root-aliases";
    const file = seed(a, "/w", sid);
    const aliasedFile = file.replace(a, alias);
    const moved = await claudeContinuity.move(
      { file: aliasedFile, nativeSessionId: sid, sidecars: [] },
      { [CONTINUITY_PROFILE_LOCATOR_ENV]: alias },
      { [CONTINUITY_PROFILE_LOCATOR_ENV]: b },
      "/target",
    );
    expect(moved).toMatchObject({ ok: true });
    if (!moved.ok || !moved.custody) throw new Error("move missing");
    expect(readMove(sid)?.source).toBe(file);
    expect(await moved.custody.reverse()).toMatchObject({ restored: true });
    expect(existsSync(aliasedFile)).toBe(true);
  });

  it("commits reversal intent before attempting to remove or restore a transcript", async () => {
    const f = await setup("write-ahead-reversal");
    fault.beforeRename = (from) => {
      if (from === f.target.file) throw new Error("fixture interruption before source restoration");
    };
    try {
      expect(await f.reverse()).toMatchObject({ restored: false });
      expect(readMove(f.sid)).toMatchObject({ outcome: "reversed" });
      expect(existsSync(f.source)).toBe(false);
    } finally {
      fault.beforeRename = undefined;
    }
    expect(await reconcileClaudeMove(f.sid)).toBeNull();
    expect(existsSync(f.source)).toBe(true);
  });

  it.each(["fixed name", "occupied name"])(
    "reconciles an interrupted restoration with %s",
    async (kind) => {
      const f = await setup(kind === "fixed name" ? "restore-fixed" : "restore-occupied");
      const backup = f.recoveryPaths.sourceBackup;
      const original = readFileSync(backup);
      const originalInode = lstatSync(backup).ino;
      const fixed = `${backup}.restore`;
      const capsule = {
        harness: "claude",
        nativeSessionId: f.sid,
        requestedModel: null,
        file: f.source,
        mtimeMs: null,
        sidecars: [],
        cwd: "/w",
        holderProfileId: "a",
      };
      f.bind?.({
        attemptId: "a01",
        source: capsule,
        target: { ...capsule, file: f.target.file, holderProfileId: "b" },
        sourceLimit: null,
      });

      const collision = kind === "occupied name";
      if (collision) {
        fault.beforeRename = (from, to) => {
          if (to.endsWith(`${f.sid}.json`) && JSON.parse(readFileSync(from, "utf8")).restored) {
            expect(readFileSync(fixed)).toEqual(original);
            throw new Error("fixture interruption before recording the restoration proof");
          }
        };
        try {
          expect(await f.reverse()).toMatchObject({ restored: false });
        } finally {
          fault.beforeRename = undefined;
        }
        expect(readMove(f.sid)?.restored).toBeUndefined();
        expect(existsSync(f.source)).toBe(false);
      }
      const orphanInode = collision ? lstatSync(fixed).ino : undefined;

      // Interrupt again, this time after recording the name and proof.
      let staged: string | undefined;
      fault.beforeLink = (from, to) => {
        if (to === f.source) {
          staged = from;
          throw new Error("fixture interruption before publishing A's name");
        }
      };
      try {
        if (collision)
          expect(await reconcileClaudeMove(f.sid)).toContain("before publishing A's name");
        else expect(await f.reverse()).toMatchObject({ restored: false });
      } finally {
        fault.beforeLink = undefined;
      }
      const journal = readMove(f.sid)!;
      expect(staged).toBe(collision ? `${fixed}-${journal.restorationNonce}` : fixed);
      expect(journal.restored?.ino).toBe(lstatSync(staged!).ino);
      expect(journal.restored?.ino).not.toBe(originalInode);
      expect(journal.restored?.ino).not.toBe(orphanInode);

      expect(await reconcileClaudeMove(f.sid)).toBeNull();
      expect(await reconcileClaudeMove(f.sid)).toBeNull();
      expect(readMove(f.sid)).toMatchObject({ state: "settled", outcome: "reversed" });
      expect(readFileSync(f.source)).toEqual(original);
      expect(lstatSync(f.source).ino).toBe(journal.restored?.ino);
      expect(existsSync(backup)).toBe(false);
      expect(existsSync(f.target.file)).toBe(false);
      expect(existsSync(staged!)).toBe(false);
      if (collision) {
        expect(readMove(f.sid)?.note).toContain(fixed);
        expect(readFileSync(fixed)).toEqual(original);
        expect(lstatSync(fixed).ino).toBe(orphanInode);
      }
    },
  );

  it.each(["transcript", "sidecar"])(
    "keeps an unjournaled target %s stage despite matching source bytes",
    async (kind) => {
      const { a, b, envA, envB } = pair(`unproven-stage-${kind}`);
      const sid = `unproven-stage-${kind}`;
      const source = seed(a, "/w", sid, true);
      const target = join(b, "projects", claudeProjectDirName("/target"), `${sid}.jsonl`);
      let stage: string | undefined;
      let inode: number | undefined;
      fault.beforeRename = (from, to) => {
        if (!to.endsWith(`${sid}.json`)) return;
        const next = JSON.parse(readFileSync(from, "utf8"));
        if (!(kind === "transcript" ? next.staged : next.stagedSidecars)) return;
        const suffix = `.claudexor-moved-${next.nonce}.stage`;
        stage = kind === "transcript" ? target + suffix : join(dirname(target), sid + suffix);
        if (kind === "sidecar") stage = join(stage, "tool-results", "big.txt");
        inode = lstatSync(stage).ino;
        throw new Error("fixture interruption before recording the target stage proof");
      };
      try {
        expect(
          await claudeContinuity.move(
            { file: source, sidecars: [], nativeSessionId: sid },
            envA,
            envB,
            "/target",
          ),
        ).toMatchObject({ ok: false });
      } finally {
        fault.beforeRename = undefined;
      }
      expect(existsSync(target)).toBe(false);
      expect(readMove(sid)).toBeNull();
      expect(lstatSync(stage!).ino).toBe(inode);
      expect(readFileSync(stage!)).toEqual(
        readFileSync(
          kind === "transcript" ? source : join(dirname(source), sid, "tool-results", "big.txt"),
        ),
      );
    },
  );

  it("refuses to move an empty history before putting either store in custody", async () => {
    const { a, envA, envB } = pair("empty-history");
    const sid = "empty-history";
    const source = seed(a, "/w", sid);
    writeFileSync(source, "");
    expect(
      await claudeContinuity.move(
        { file: source, sidecars: [], nativeSessionId: sid },
        envA,
        envB,
        "/target",
      ),
    ).toMatchObject({ ok: false });
    expect(existsSync(source)).toBe(true);
    expect(readMove(sid)).toBeNull();
  });

  it("checks exact prefix AND growth; unique source transcript and different sidecars survive retirement", async () => {
    const f = await setup("unique");
    const backup = f.recoveryPaths.sourceBackup;
    expect(existsSync(f.source)).toBe(false);
    expect(f.targetContinued()).toBe(false);
    appendFileSync(f.target.file, "accepted turn\n");
    expect(f.targetContinued()).toBe(true);
    appendFileSync(backup, "one late write at A\n");
    const sourceSpill = join(backup.replace(".jsonl", ""), "tool-results", "big.txt");
    const sourceExtra = join(backup.replace(".jsonl", ""), "tool-results", "same.txt");
    writeFileSync(sourceExtra, "same");
    writeFileSync(join(f.target.sidecars[0]!, "tool-results", "same.txt"), "same");
    writeFileSync(join(f.target.sidecars[0]!, "tool-results", "big.txt"), "changed bytes at B");
    const note = await f.retire();
    expect(note).toContain(backup);
    expect(note).toContain(sourceSpill);
    expect(existsSync(sourceExtra)).toBe(false);
    expect(readFileSync(sourceSpill, "utf8")).toBe("spilled output\n");
    expect(readFileSync(backup, "utf8")).toContain("one late write");
  });

  it.each([
    "changed bytes",
    "sidecar",
    "shared store",
    "shared store that B extended",
    "same-size rewrite",
  ])("restores A and quarantines B's %s evidence", async (kind) => {
    const shared = kind.startsWith("shared store");
    const f = await setup(`reversal-${kind.replaceAll(" ", "-")}`, shared);
    if (shared) {
      expect(readMove(f.sid)?.kind).toBe("same_store");
      expect(f.target.file).toBe(f.source);
      if (kind !== "shared store") appendFileSync(f.source, "B's refused prompt\n");
      const original = readFileSync(f.source, "utf8");
      expect(await f.reverse()).toMatchObject({
        restored: true,
        sourceVerified: kind === "shared store",
      });
      expect(readFileSync(f.source, "utf8")).toBe(original);
      expect(readFileSync(join(f.target.sidecars[0]!, "tool-results", "big.txt"), "utf8")).toBe(
        "spilled output\n",
      );
      expect(readMove(f.sid)).toBeNull();
      return;
    }
    const initial = readFileSync(f.recoveryPaths.sourceBackup, "utf8");
    if (kind === "changed bytes") appendFileSync(f.target.file, "not accepted\n");
    if (kind === "same-size rewrite") {
      writeFileSync(f.target.file, "X".repeat(initial.length));
      expect(f.targetContinued()).toBe(false);
    }
    writeFileSync(join(f.target.sidecars[0]!, "only-at-B"), "B owns these bytes");
    const result = await f.reverse();
    expect(result).toMatchObject({ restored: true, sourceVerified: true });
    expect(result.note).toContain("Quarantined target sidecars");
    expect(readFileSync(f.source, "utf8")).toBe(initial);
    expect(existsSync(f.target.file)).toBe(false);
    expect(readMove(f.sid)).toBeNull();
  });

  it.each(["original copy", "byte-identical replacement"])(
    "reversal discards only its own staged sidecars: %s",
    async (kind) => {
      const f = await setup("sidecar-inode-proof");
      const sidecar = f.target.sidecars[0]!;
      const file = join(sidecar, "tool-results", "big.txt");
      const original = readFileSync(file, "utf8");
      const suffix = `.claudexor-moved-${readMove(f.sid)!.nonce}.unaccepted`;
      if (kind === "byte-identical replacement") {
        // Keep the old inode allocated so the new B file cannot reuse it.
        renameSync(file, join(dirname(sidecar), "outside-the-session-fixture"));
        writeFileSync(file, original);
      }
      expect(await f.reverse()).toMatchObject({
        restored: true,
        sourceVerified: true,
        note: kind === "original copy" ? "" : expect.stringContaining("Quarantined"),
      });
      expect(existsSync(sidecar)).toBe(false);
      const quarantine = join(sidecar + suffix, "tool-results", "big.txt");
      if (kind === "byte-identical replacement")
        expect(readFileSync(quarantine, "utf8")).toBe(original);
      else expect(existsSync(quarantine)).toBe(false);
    },
  );

  it.each(["truncate", "same-size rewrite"])(
    "retains the intact staged transcript when A's inode is damaged: %s",
    async (change) => {
      const f = await setup(`damaged-${change.replaceAll(" ", "-")}`);
      const original = readFileSync(f.target.file, "utf8");
      const damage = change === "truncate" ? "" : "x".repeat(original.length);
      writeFileSync(f.recoveryPaths.sourceBackup, damage);
      expect(await f.reverse()).toMatchObject({
        restored: false,
        note: expect.stringContaining("Source transcript bytes changed"),
      });
      expect(readFileSync(f.target.file, "utf8")).toBe(original);
      expect(readFileSync(f.recoveryPaths.sourceBackup, "utf8")).toBe(damage);
      expect(readMove(f.sid)).not.toBeNull();
    },
  );

  it("withholds restore on an occupied source and can reconcile later", async () => {
    const f = await setup("occupied-A");
    writeFileSync(f.source, "leave me alone");
    expect(await f.reverse()).toMatchObject({ restored: false });
    expect(readFileSync(f.source, "utf8")).toBe("leave me alone");
    expect(existsSync(f.target.file)).toBe(true);
    unlinkSync(f.source);
    await reconcileClaudeMove(f.sid);
    expect(readMove(f.sid)).toBeNull();
    expect(existsSync(f.source)).toBe(true);
    expect(existsSync(f.target.file)).toBe(false);
  });

  it.each([
    "after aside",
    "after publish",
    "launched live",
    "launched unknown",
    "launched empty",
    "accepted",
    "published live",
    "published after exit",
  ])("reconciles only proven custody: %s", async (phase) => {
    const f = await setup(`crash-${phase.replaceAll(" ", "-")}`);
    const marker = `CLAUDEXOR_RUN_SCOPE_${"a".repeat(32)}`;
    if (phase === "after aside")
      renameSync(f.target.file, `${f.target.file}.claudexor-moved-${readMove(f.sid)!.nonce}.stage`);
    if (phase.startsWith("launched")) f.beforeLaunch?.({ [marker]: "1" });
    const published = phase.startsWith("published");
    if (phase === "accepted" || published) {
      if (published) f.beforeLaunch?.({ [marker]: "1" });
      appendFileSync(f.target.file, "accepted turn\n");
      if (phase === "published after exit") f.observeExit?.();
      f.accepted?.(null);
    }
    const record = readMove(f.sid)!;
    if (published) {
      const { updateMove } = await import("./session-move-record.js");
      updateMove(record, { state: "published" });
    }
    parkMove(record);
    const proof = phase.endsWith("live") ? [12345] : [];
    const note = await reconcileClaudeMove(f.sid, {
      async census() {
        return {
          status: "ok",
          unreadable: phase === "launched unknown" ? 1 : 0,
          members: new Map([[marker, proof]]),
        };
      },
      async confirm() {
        return null;
      },
    });
    if (
      ["launched live", "launched unknown", "accepted", "published live"].includes(phase) ||
      (phase === "launched empty" && process.platform !== "linux")
    ) {
      expect(note).toMatch(/unresolved|awaiting thread publication/);
      expect(readMove(f.sid)).not.toBeNull();
      expect(existsSync(f.recoveryPaths.sourceBackup)).toBe(true);
      return;
    }
    expect(readMove(f.sid)).toBeNull();
    expect(existsSync(f.target.file)).toBe(published);
    expect(existsSync(f.source)).toBe(!published);
    expect(existsSync(f.recoveryPaths.sourceBackup)).toBe(false);
  });

  it("a competing same-ID move cannot acquire another live move's custody", async () => {
    const f = await setup("exclusive");
    const second = await claudeContinuity.move(
      { file: f.target.file, sidecars: [], nativeSessionId: f.sid },
      f.envB,
      f.envA,
      "/w",
    );
    expect(second).toMatchObject({ ok: false, reason: expect.stringContaining("unresolved") });
    expect((await f.reverse()).restored).toBe(true);
  });

  it("restores A's transcript and spill when a foreign B appears after A is set aside", async () => {
    const { a, b, envA, envB } = pair("foreign-at-install");
    const sid = "foreign-at-install";
    const source = seed(a, "/w", sid, true);
    const original = readFileSync(source);
    const target = join(b, "projects", claudeProjectDirName("/target"), `${sid}.jsonl`);
    let raced = false;
    fault.beforeLink = (_from, to) => {
      if (to === target) {
        expect(existsSync(source)).toBe(false);
        writeFileSync(target, "foreign session\n", { flag: "wx" });
        raced = true;
      }
    };
    try {
      const result = await claudeContinuity.move(
        { file: source, sidecars: [], nativeSessionId: sid },
        envA,
        envB,
        "/target",
      );
      expect(result).toMatchObject({
        ok: false,
        reason: expect.stringContaining("Kept foreign target"),
      });
      expect(raced).toBe(true);
      expect(readFileSync(source)).toEqual(original);
      expect(readFileSync(join(dirname(source), sid, "tool-results", "big.txt"), "utf8")).toBe(
        "spilled output\n",
      );
      expect(readFileSync(target, "utf8")).toBe("foreign session\n");
      expect(readMove(sid)).toBeNull();
    } finally {
      fault.beforeLink = undefined;
    }
  });

  it.each([
    [true, true, false],
    [true, true, true],
    [false, true, false],
    [true, false, false],
  ])(
    "locates and stages in the exact scoped OAuth/native stores (source:%s, target:%s, shared:%s)",
    async (sourceOAuth, targetOAuth, shared) => {
      const sid = `routes-${sourceOAuth}-${targetOAuth}-${shared}`;
      const { a, b, envA, envB } = pair(sid);
      const oauth = (dir: string) => ({
        CLAUDE_CONFIG_DIR: dir,
        [CONTINUITY_PROFILE_KIND_ENV]: "oauth_token",
      });
      const from = sourceOAuth ? oauth(a) : envA;
      const to = targetOAuth ? oauth(shared ? a : b) : envB;
      const source = seed(a, "/w", sid);
      expect(
        await claudeContinuity.locate({ nativeSessionId: sid, cwd: "/w" }, from),
      ).toMatchObject({ found: true, file: source });
      const move = await claudeContinuity.move(
        { file: source, sidecars: [], nativeSessionId: sid },
        from,
        to,
        "/target",
      );
      expect(move).toMatchObject({
        ok: true,
        custody: { kind: shared ? "same_store" : "transfer" },
      });
      if (!move.ok || !move.custody) throw new Error("custody missing");
      const target = move.custody.target.file;
      expect(target).toBe(
        shared ? source : join(b, "projects", claudeProjectDirName("/target"), `${sid}.jsonl`),
      );
      expect(() => move.custody!.beforeLaunch?.({}, shared ? b : a)).toThrow("different store");
      expect(existsSync(source)).toBe(shared);
      expect(await move.custody.reverse()).toMatchObject({ restored: true, sourceVerified: true });
    },
  );

  it.each(["unique", "duplicate", "unconfirmed writer"] as const)(
    "fix9 consent after recovered scoped progress (%s)",
    async (condition) => {
      const duplicate = condition === "duplicate";
      const writerGone = condition !== "unconfirmed writer";
      const sid = `reconcile-progress-${condition.replaceAll(" ", "-")}`;
      const { a, b, envA, envB } = pair(sid);
      const source = seed(a, "/w", sid);
      const move = await claudeContinuity.move(
        { file: source, sidecars: [], nativeSessionId: sid },
        envA,
        envB,
        "/target",
        "r1",
      );
      if (!move.ok || !move.custody) throw new Error("custody missing");
      const c = move.custody;
      const capsule = {
        harness: "claude",
        nativeSessionId: sid,
        requestedModel: "m",
        file: source,
        mtimeMs: c.target.mtimeMs,
        sidecars: [],
        cwd: "/w",
        holderProfileId: "a",
      };
      c.bind?.({
        attemptId: "a01",
        source: capsule,
        target: { ...capsule, file: c.target.file, holderProfileId: "b" },
        sourceLimit: {
          resetsAt: "2300-01-01T00:00:00Z",
          retryDelayMs: null,
          constraintId: "five_hour",
        },
        subscriptions: [
          { id: "a", binding: "a-binding" },
          { id: "b", binding: "b-binding" },
        ],
      });
      c.beforeLaunch?.({}, b);
      c.observeProgress?.({ threadId: "th1", turnId: "t1" });
      const tmp = `${c.target.file}.fixture-replacement`;
      writeFileSync(tmp, readFileSync(c.target.file, "utf8") + "matched tool progress\n");
      renameSync(tmp, c.target.file);
      expect(c.targetContinued()).toBe(true);
      c.observeExit?.();
      c.retain?.();
      const publish = vi.fn(() => true);
      const refusal = await reconcileClaudeMove(sid);
      expect(refusal).toContain("matching thread publication");
      expect(existsSync(c.recoveryPaths.sourceBackup)).toBe(true);
      expect(await reconcileClaudeMove(sid, undefined, publish)).toBeNull();
      expect(await reconcileClaudeMove(sid, undefined, publish)).toBeNull();
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ threadId: "th1", turnId: "t1", runId: "r1" }),
      );
      expect(existsSync(c.recoveryPaths.sourceBackup)).toBe(false);
      expect(
        await settledClaudeMove({ nativeSessionId: sid, runId: "r1", attemptId: "a01" }),
      ).toMatchObject({
        kind: "verified",
        outcome: "accepted",
        capsule: { holderProfileId: "b", file: c.target.file },
        limit: null,
      });
      expect(
        await settledClaudeMove({ nativeSessionId: sid, runId: "other", attemptId: "a01" }),
      ).toEqual({ kind: "absent" });
      expect(acceptedClaudeSubscription(sid, b)).toEqual({ id: "b", binding: "b-binding" });
      expect(acceptedClaudeSubscription(sid, a)).toBeNull();
      const verified = readFileSync(c.target.file, "utf8");
      appendFileSync(c.target.file, "later legitimate turn\n");
      expect(acceptedClaudeSubscription(sid, b)).toEqual({ id: "b", binding: "b-binding" });
      const cwd = duplicate ? "/later-cwd" : "/target";
      if (duplicate) {
        const other = seed(b, cwd, sid);
        utimesSync(other, 1, 1); // The verified transcript is still the newest file.
      }
      const spec = HarnessRunSpec.parse({
        cwd,
        session_id: "later-resume",
        resume_session_id: sid,
        intent: "implement",
        prompt: "fixture",
      });
      const invocation = await prepareMovedInvocation(
        spec,
        { mayConsentToAccountSwitch: () => true, holderWritersGone: () => writerGone },
        true,
        async () => "passed",
        "fixture-prompt",
      );
      const launch = invocation.launch(["-p", "--resume", sid], b);
      expect(() => launch.beforeSpawn?.()).not.toThrow();
      launch.onLaunched?.();
      expect(launch.args).toEqual([
        "-p",
        "--resume",
        sid,
        ...(!duplicate && writerGone ? ["--allow-account-switch"] : []),
      ]);
      const events = [];
      for await (const ev of invocation.disclose((async function* () {})())) events.push(ev);
      expect(events).toMatchObject(
        duplicate || !writerGone
          ? [
              {
                payload: {
                  account_switch_consent: "omitted",
                  code: duplicate
                    ? "claude_session_transcript_ambiguous"
                    : "claude_move_holder_writer_unconfirmed",
                },
              },
            ]
          : [{ payload: { account_switch_consent: "passed" } }],
      );
      writeFileSync(
        c.target.file,
        verified.replace("matched tool progress", "unrelated contents   "),
      );
      expect(acceptedClaudeSubscription(sid, b)).toBeNull();
    },
  );
});
