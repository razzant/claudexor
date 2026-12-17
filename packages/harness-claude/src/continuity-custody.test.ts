/**
 * A Claude session move never overwrites or deletes a file it did not create,
 * and a target that did not accept the session gets its staged copy rolled back.
 */
import { readMove, parkMove } from "./session-move-record.js";
import { reconcileClaudeMove } from "./session-move.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CONTINUITY_PROFILE_LOCATOR_ENV } from "@claudexor/core";
import { claudeContinuity, claudeProjectDirName } from "./continuity.js";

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

  it.each(["changed bytes", "sidecar", "shared store", "same-size rewrite"])(
    "restores A and quarantines B's %s evidence",
    async (kind) => {
      const f = await setup(`reversal-${kind.replaceAll(" ", "-")}`, kind === "shared store");
      const initial = readFileSync(f.recoveryPaths.sourceBackup, "utf8");
      if (kind === "changed bytes" || kind === "shared store")
        appendFileSync(f.target.file, "not accepted\n");
      if (kind === "same-size rewrite") {
        writeFileSync(f.target.file, "X".repeat(initial.length));
        expect(f.targetContinued()).toBe(false);
      }
      writeFileSync(join(f.target.sidecars[0]!, "only-at-B"), "B owns these bytes");
      const result = await f.reverse();
      expect(result).toMatchObject({ restored: true });
      expect(result.note).toContain("Quarantined target sidecars");
      expect(readFileSync(f.source, "utf8")).toBe(initial);
      if (kind !== "shared store") expect(existsSync(f.target.file)).toBe(false);
      expect(readMove(f.sid)).toBeNull();
    },
  );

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
        cleanTarget: kind === "original copy",
      });
      expect(existsSync(sidecar)).toBe(false);
      const quarantine = join(sidecar + suffix, "tool-results", "big.txt");
      if (kind === "byte-identical replacement")
        expect(readFileSync(quarantine, "utf8")).toBe(original);
      else expect(existsSync(quarantine)).toBe(false);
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
    "published",
  ])("reconciles only proven custody: %s", async (phase) => {
    const f = await setup(`crash-${phase.replaceAll(" ", "-")}`);
    const marker = `CLAUDEXOR_RUN_SCOPE_${"a".repeat(32)}`;
    if (phase === "after aside")
      renameSync(f.target.file, `${f.target.file}.claudexor-moved-${readMove(f.sid)!.nonce}.stage`);
    if (phase.startsWith("launched")) f.beforeLaunch?.({ [marker]: "1" });
    if (phase === "accepted" || phase === "published") {
      appendFileSync(f.target.file, "accepted turn\n");
      f.accepted?.();
    }
    const record = readMove(f.sid)!;
    if (phase === "published") {
      const { updateMove } = await import("./session-move-record.js");
      updateMove(record, { state: "published" });
    }
    parkMove(record);
    const proof = phase === "launched live" ? [12345] : [];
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
    if (["launched live", "launched unknown", "accepted"].includes(phase)) {
      expect(note).toMatch(/unresolved|awaiting thread publication/);
      expect(readMove(f.sid)).not.toBeNull();
      expect(existsSync(f.recoveryPaths.sourceBackup)).toBe(true);
      return;
    }
    expect(readMove(f.sid)).toBeNull();
    expect(existsSync(f.target.file)).toBe(phase === "published");
    expect(existsSync(f.source)).toBe(phase !== "published");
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
});
