import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  executeWin32ProcessTimes,
  ProcessIdentityService,
  type KnownProcessIdentity,
  type ProcessIdentityReader,
} from "@claudexor/core";
import { acquireRootAuthority, readRootAuthority, ROOT_AUTHORITY_EPOCH } from "./root-authority.js";
import { canonicalDefaultSocketPath, daemonDir } from "./token.js";
import { recoverableWindowsWriterLease } from "./windows-writer-recovery.js";
import {
  acquireDaemonWriterLease,
  inspectDaemonWriterLease,
  ROOT_AUTHORITY_MARKER_FILE,
  writerLeaseAnchorPath,
  writerLeasePath,
  writerLeaseTombstonePath,
  type DaemonLeaseOwner,
} from "./writer-lease.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const legacyV6Root = resolve(import.meta.dirname, "test-support/fixtures/legacy-v6.12.1");
const legacyV6Holder = join(legacyV6Root, "holder.ts");
const legacyV6Provenance = join(legacyV6Root, "provenance.json");

const roots: string[] = [];
const children: ChildProcess[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function profile(version = "6.12.0") {
  const dir = tempDir("writer-test-");
  const root = join(dir, "canonical");
  const custom = join(dir, "custom");
  const take = (socketPath = root, candidateVersion = version) =>
    acquireRootAuthority({ version: candidateVersion, canonicalSocketPath: root, socketPath });
  return { dir, root, custom, take, file: join(dir, "root-writer-lock.sqlite") };
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      await once(child, "close").catch(() => undefined);
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const busy = expect.objectContaining({ code: "daemon_writer_busy", status: 409 });
const unreadableBarrier = expect.objectContaining({
  code: "root_authority_unreadable",
  status: 409,
});

function gitBlobSha1(bytes: Buffer): string {
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

function nextChildMessage<T>(child: ChildProcess, timeoutMs = 30_000): Promise<T> {
  return new Promise<T>((done, fail) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      fail(new Error(`IPC child already exited (${child.exitCode}/${child.signalCode})`));
      return;
    }
    const settle = (fn: () => void) => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      child.off("error", onError);
      fn();
    };
    const onMessage = (msg: unknown) => settle(() => done(msg as T));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      settle(() => fail(new Error(`IPC child exited before message (${code}/${signal})`)));
    const onError = (error: Error) => settle(() => fail(error));
    const timer = setTimeout(
      () => settle(() => fail(new Error(`IPC message timed out after ${timeoutMs}ms`))),
      timeoutMs,
    );
    child.on("message", onMessage);
    child.on("exit", onExit);
    child.on("error", onError);
  });
}

function startWitness() {
  const child = spawn(
    process.execPath,
    ["-e", "process.on('message', (m) => process.send(m)); setInterval(() => {}, 1000);"],
    { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true },
  );
  children.push(child);
  const answers = () =>
    new Promise<void>((done, fail) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        fail(new Error(`witness exited (${child.exitCode}/${child.signalCode})`));
        return;
      }
      const nonce = randomUUID();
      const settle = (error?: Error | null) => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        if (error) fail(error);
        else done();
      };
      const timer = setTimeout(() => settle(new Error("witness stopped answering")), 15_000);
      const onMessage = (msg: unknown) => {
        if (msg === nonce) settle();
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        settle(new Error(`witness exited (${code}/${signal})`));
      child.on("message", onMessage);
      child.on("exit", onExit);
      child.send(nonce, (error) => {
        if (error) settle(error);
      });
    });
  return { child, pid: child.pid!, answers };
}

describe("exact-v6.12.1 writer-lease and root-authority fixture provenance", () => {
  it("matches sealed 6.12.1 Git blob digests and commit objects when present", () => {
    const provenance = JSON.parse(readFileSync(legacyV6Provenance, "utf8")) as {
      release: string;
      commit: string;
      files: Array<{ sourcePath: string; fixtureFile: string; gitBlobSha1: string }>;
    };
    expect(provenance.release).toBe("6.12.1");
    expect(provenance.commit).toBe("c8abfe906bd671a663d373f8d34806b39d7b6d75");
    expect(provenance.files).toHaveLength(2);

    let commitPresent = false;
    try {
      execFileSync("git", ["--no-lazy-fetch", "cat-file", "-e", `${provenance.commit}^{commit}`], {
        cwd: repoRoot,
        stdio: "ignore",
      });
      commitPresent = true;
    } catch {
      /* shallow CI checkout without full history; blob SHA-1 still seals every byte */
    }

    for (const entry of provenance.files) {
      const bytes = readFileSync(join(legacyV6Root, entry.fixtureFile));
      expect(gitBlobSha1(bytes), entry.fixtureFile).toBe(entry.gitBlobSha1);
      if (commitPresent) {
        const rev = execFileSync(
          "git",
          ["--no-lazy-fetch", "rev-parse", `${provenance.commit}:${entry.sourcePath}`],
          { cwd: repoRoot, encoding: "utf8" },
        ).trim();
        expect(rev).toBe(entry.gitBlobSha1);
        const committed = execFileSync(
          "git",
          ["--no-lazy-fetch", "cat-file", "blob", `${provenance.commit}:${entry.sourcePath}`],
          { cwd: repoRoot },
        );
        expect(bytes.equals(committed), entry.sourcePath).toBe(true);
      }
    }
  });
});

describe.runIf(process.platform === "win32")("Windows daemon directory lock", () => {
  it("refuses a second endpoint after losing the active slot while keeping roots separate", () => {
    const { root, custom, take, file } = profile();
    const grant = take();
    const id = statSync(file, { bigint: true }).ino;
    try {
      renameSync(grant.lease.path, `${grant.lease.path}.away`);
      expect(existsSync(`${file}-journal`)).toBe(false);
      expect(inspectDaemonWriterLease(root).status).toBe("unknown");
      expect(() => take(custom)).toThrow(busy);
      expect(() => acquireDaemonWriterLease(root)).toThrow(busy);
      profile().take().release();
    } finally {
      grant.release();
    }
    const next = take(custom);
    try {
      grant.release();
      expect(() => take()).toThrow(busy);
    } finally {
      next.release();
    }
    expect(statSync(file, { bigint: true }).ino).toBe(id);
    expect(statSync(file).size).toBe(0);
  });

  it("protects a false stale PID and recovers missing metadata under the generation fence", () => {
    const { root, take } = profile();
    const grant = take();
    const path = grant.lease.path;
    const file = join(path, "owner.json");
    try {
      writeFileSync(file, JSON.stringify({ pid: 2147483646, token: "stale" }));
      expect(inspectDaemonWriterLease(root).status).toBe("unknown");
      expect(() => take()).toThrow(busy);
      rmSync(file);
    } finally {
      grant.release();
    }
    const next = take();
    try {
      expect(existsSync(writerLeaseTombstonePath(path, grant.lease.owner))).toBe(true);
    } finally {
      next.release();
    }
  });

  it("requires an already existing lock file before recovering a damaged tagged slot", () => {
    // 1. Canonical damaged tagged slot without lock file: neither first nor repeated
    // attempts (canonical, custom, or direct) may create root-writer-lock.sqlite.
    const { root, custom, file, take } = profile();
    const grant = take();
    const path = grant.lease.path;
    const ownerFile = join(path, "owner.json");
    writeFileSync(ownerFile, Buffer.alloc(64));
    grant.release();
    rmSync(file);
    expect(recoverableWindowsWriterLease(root, root)).toBe(false);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => take()).toThrow(busy);
      expect(existsSync(file)).toBe(false);
      expect(() => take(custom)).toThrow(busy);
      expect(existsSync(file)).toBe(false);
      expect(() => acquireDaemonWriterLease(root)).toThrow(busy);
      expect(existsSync(file)).toBe(false);
    }
    expect(readFileSync(ownerFile)).toEqual(Buffer.alloc(64));
    expect(existsSync(writerLeaseTombstonePath(path, grant.lease.owner))).toBe(false);

    // 2. Custom damaged tagged slot without lock file stays refused on retry too.
    const customCase = profile();
    const customGrant = customCase.take(customCase.custom);
    const customSlot = customGrant.lease.path;
    rmSync(join(customSlot, "owner.json"));
    customGrant.release();
    rmSync(customCase.file);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(() => customCase.take(customCase.custom)).toThrow(busy);
      expect(existsSync(customCase.file)).toBe(false);
      expect(() => customCase.take()).toThrow(busy);
      expect(existsSync(customCase.file)).toBe(false);
    }
    expect(existsSync(writerLeaseTombstonePath(customSlot, customGrant.lease.owner))).toBe(false);

    // 3. Direct custom Windows pipe damaged tagged slot without lock file stays refused on retry.
    const pipeConfig = tempDir("writer-missing-lock-pipe-");
    const saved = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = pipeConfig;
    try {
      mkdirSync(daemonDir());
      const pipe = String.raw`\\.\pipe\custom-no-lock`;
      const pipeGrant = acquireRootAuthority({ version: "6.12.0", socketPath: pipe });
      writeFileSync(join(pipeGrant.lease.path, "owner.json"), Buffer.alloc(32));
      pipeGrant.release();
      const pipeLock = join(daemonDir(), "root-writer-lock.sqlite");
      rmSync(pipeLock);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(() => acquireDaemonWriterLease(pipe)).toThrow(busy);
        expect(existsSync(pipeLock)).toBe(false);
        expect(() => acquireRootAuthority({ version: "6.12.0", socketPath: pipe })).toThrow(busy);
        expect(existsSync(pipeLock)).toBe(false);
      }
    } finally {
      if (saved === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = saved;
    }

    // 4. First launch over an untagged proven-stale 6.x layout (no lock file) still upgrades.
    const legacyCase = profile();
    const legacyAnchor = writerLeaseAnchorPath(legacyCase.root);
    mkdirSync(legacyAnchor, { recursive: true });
    const legacyBarrier = {
      schemaVersion: 2,
      epoch: ROOT_AUTHORITY_EPOCH,
      state: "served",
      floor: "6.12.0",
    };
    writeFileSync(
      join(legacyAnchor, ROOT_AUTHORITY_MARKER_FILE),
      `${JSON.stringify(legacyBarrier)}\n`,
    );
    const legacySlot = join(legacyAnchor, "active.writer");
    mkdirSync(legacySlot);
    const legacyDead: DaemonLeaseOwner = { pid: 2147483646, token: "legacy-6x-dead" };
    writeFileSync(join(legacySlot, "owner.json"), `${JSON.stringify(legacyDead)}\n`);
    expect(existsSync(legacyCase.file)).toBe(false);
    const upgraded = legacyCase.take();
    try {
      expect(existsSync(legacyCase.file)).toBe(true);
      expect(existsSync(writerLeaseTombstonePath(legacySlot, legacyDead))).toBe(true);
    } finally {
      upgraded.release();
    }
  });

  it("unwinds the canonical claim and lock when a custom legacy claim is unreadable", () => {
    const { root, custom, take } = profile();
    const path = writerLeaseAnchorPath(custom);
    mkdirSync(path);
    const file = join(path, "owner.json");
    writeFileSync(file, "broken");
    expect(() => take(custom)).toThrow(busy);
    expect(inspectDaemonWriterLease(root).status).toBe("absent");
    take().release();
    expect(readFileSync(file, "utf8")).toBe("broken");
  });

  it("rejects competing fence keys and never moves the generation", () => {
    const { take } = profile();
    const grant = take();
    const file = join(grant.lease.path, "owner.json");
    const other = JSON.stringify({ pid: 2147483646, token: "other" });
    writeFileSync(file, other);
    grant.release();
    expect(take).toThrow(busy);
    expect(readFileSync(file, "utf8")).toBe(other);
  });

  it("rejects conflicting keys even when birth fails or only one key survived", () => {
    const { root, take } = profile();
    const grant = take();
    const slotPath = grant.lease.path;
    const file = join(slotPath, "owner.json");
    const baseOwner = grant.lease.owner;
    writeFileSync(file, "damaged-before-release");
    grant.release();

    const conflictingPayloads = [
      JSON.stringify({ ...baseOwner, pid: process.pid + 1, identity: null }),
      JSON.stringify({ pid: baseOwner.pid + 1 }),
      JSON.stringify({ token: "conflicting-single-token" }),
      JSON.stringify({ identity: { pid: baseOwner.pid + 1 } }),
      JSON.stringify({ rootAuthority: "migrating" }),
    ];
    for (const payload of conflictingPayloads) {
      writeFileSync(file, payload);
      expect(inspectDaemonWriterLease(root)).toMatchObject({
        status: "unknown",
        reason: "lease_unstable",
      });
      expect(recoverableWindowsWriterLease(root, root)).toBe(false);
      expect(() => take().release()).toThrow(busy);
      expect(readFileSync(file, "utf8")).toBe(payload);
      expect(existsSync(writerLeaseTombstonePath(slotPath, baseOwner))).toBe(false);
    }

    // A partial surviving key that agrees with the tag remains recoverable under the existing lock.
    writeFileSync(file, JSON.stringify({ pid: baseOwner.pid }));
    expect(recoverableWindowsWriterLease(root, root)).toBe(true);
    const recovered = take();
    try {
      expect(
        readFileSync(join(writerLeaseTombstonePath(slotPath, baseOwner), "owner.json"), "utf8"),
      ).toBe(JSON.stringify({ pid: baseOwner.pid }));
    } finally {
      recovered.release();
    }
  });

  it("protects a live matching PID, untagged slots, and ambiguous tags", async () => {
    const witness = startWitness();
    await witness.answers();
    const reader = new ProcessIdentityService({ runWin32Reader: executeWin32ProcessTimes });
    const birth = reader.read(witness.pid);
    if (birth.status !== "known") {
      throw new Error(`missing witness birth: ${JSON.stringify(birth)}`);
    }

    // 1. Even with a free existing lock and a matching tag, a live identity_match process blocks.
    const matchCase = profile();
    matchCase.take().release();
    const matchSlot = writerLeasePath(matchCase.root);
    const matchToken = randomUUID();
    const matchOwner: DaemonLeaseOwner = { pid: witness.pid, token: matchToken, identity: birth };
    mkdirSync(matchSlot);
    writeFileSync(join(matchSlot, "owner.json"), `${JSON.stringify(matchOwner)}\n`);
    writeFileSync(join(matchSlot, `win32-lock-v1.${witness.pid}.${matchToken}`), "");
    expect(recoverableWindowsWriterLease(matchCase.root, matchCase.root)).toBe(false);
    expect(() => matchCase.take()).toThrow(busy);
    expect(existsSync(writerLeaseTombstonePath(matchSlot, matchOwner))).toBe(false);
    await witness.answers();

    // 2. Old untagged slot (PID-only live owner or damaged owner) blocks even with an existing free lock.
    const untaggedCase = profile();
    untaggedCase.take().release();
    const untaggedSlot = writerLeasePath(untaggedCase.root);
    mkdirSync(untaggedSlot);
    const pidOnlyBytes = JSON.stringify({ pid: witness.pid, token: "legacy-untagged" });
    writeFileSync(join(untaggedSlot, "owner.json"), pidOnlyBytes);
    expect(recoverableWindowsWriterLease(untaggedCase.root, untaggedCase.root)).toBe(false);
    expect(() => untaggedCase.take()).toThrow(busy);
    expect(readFileSync(join(untaggedSlot, "owner.json"), "utf8")).toBe(pidOnlyBytes);
    writeFileSync(join(untaggedSlot, "owner.json"), Buffer.alloc(32));
    expect(recoverableWindowsWriterLease(untaggedCase.root, untaggedCase.root)).toBe(false);
    expect(() => untaggedCase.take()).toThrow(busy);
    await witness.answers();

    // 3. Ambiguous tags (duplicate, malformed name, non-empty, or hardlinked) block takeover.
    for (const badTag of ["duplicate", "malformed_name", "non_empty", "hardlinked"] as const) {
      const amb = profile();
      const grant = amb.take();
      const slot = grant.lease.path;
      const tagName = readdirSync(slot).find((name) => name.startsWith("win32-lock-v1."))!;
      rmSync(join(slot, "owner.json"));
      grant.release();
      if (badTag === "duplicate") {
        writeFileSync(join(slot, `win32-lock-v1.${witness.pid}.${randomUUID()}`), "");
      } else if (badTag === "malformed_name") {
        rmSync(join(slot, tagName));
        writeFileSync(join(slot, "win32-lock-v1.not-a-valid-tag"), "");
      } else if (badTag === "non_empty") {
        writeFileSync(join(slot, tagName), "x");
      } else {
        linkSync(join(slot, tagName), join(amb.dir, "linked-tag"));
      }
      expect(inspectDaemonWriterLease(amb.root)).toMatchObject({
        status: "unknown",
        reason: "lease_unstable",
      });
      expect(recoverableWindowsWriterLease(amb.root, amb.root)).toBe(false);
      expect(() => amb.take()).toThrow(busy);
    }
    await witness.answers();
  });

  it("refuses damaged barriers and NTFS junctions at lock, barrier, or slot", () => {
    // 1. Damaged barrier: corrupt JSON, inconsistent floor, or missing marker over active.writer.
    for (const state of [
      "corrupt",
      "served_no_floor",
      "vacant_with_floor",
      "missing_marker",
    ] as const) {
      const p = profile();
      const grant = p.take();
      const anchor = grant.anchorPath;
      const slot = grant.lease.path;
      const markerPath = join(anchor, ROOT_AUTHORITY_MARKER_FILE);
      rmSync(join(slot, "owner.json"));
      grant.release();
      if (state === "corrupt") {
        writeFileSync(markerPath, "{corrupt\n");
      } else if (state === "served_no_floor") {
        const record = { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "served" };
        writeFileSync(markerPath, `${JSON.stringify(record)}\n`);
      } else if (state === "vacant_with_floor") {
        const record = {
          schemaVersion: 2,
          epoch: ROOT_AUTHORITY_EPOCH,
          state: "vacant",
          floor: "6.12.0",
        };
        writeFileSync(markerPath, `${JSON.stringify(record)}\n`);
      } else {
        rmSync(markerPath);
      }
      expect(recoverableWindowsWriterLease(p.root, p.root)).toBe(false);
      expect(() => p.take()).toThrow(unreadableBarrier);
      expect(() => acquireDaemonWriterLease(p.root)).toThrow(busy);
      expect(existsSync(slot)).toBe(true);
    }

    // 2. NTFS junction at the barrier directory (.writer).
    const jBarrier = profile();
    const realTarget = profile();
    const targetGrant = realTarget.take();
    rmSync(join(targetGrant.lease.path, "owner.json"));
    targetGrant.release();
    jBarrier.take().release();
    const barrierAnchor = writerLeaseAnchorPath(jBarrier.root);
    rmSync(barrierAnchor, { recursive: true, force: true });
    symlinkSync(writerLeaseAnchorPath(realTarget.root), barrierAnchor, "junction");
    expect(readRootAuthority(barrierAnchor)).toMatchObject({ status: "invalid" });
    expect(writerLeasePath(jBarrier.root)).toBe(barrierAnchor);
    expect(recoverableWindowsWriterLease(jBarrier.root, jBarrier.root)).toBe(false);
    expect(() => jBarrier.take()).toThrow(unreadableBarrier);
    expect(() => acquireDaemonWriterLease(jBarrier.root)).toThrow(busy);
    expect(lstatSync(barrierAnchor).isSymbolicLink()).toBe(true);
    expect(existsSync(targetGrant.lease.path)).toBe(true);

    // 3. NTFS junction at the nested active.writer slot.
    const jSlot = profile();
    jSlot.take().release();
    const slotTarget = join(jSlot.dir, "junction-slot-target");
    mkdirSync(slotTarget);
    writeFileSync(join(slotTarget, `win32-lock-v1.${process.pid}.${randomUUID()}`), "");
    const nestedSlot = writerLeasePath(jSlot.root);
    symlinkSync(slotTarget, nestedSlot, "junction");
    expect(inspectDaemonWriterLease(jSlot.root)).toMatchObject({
      status: "unknown",
      reason: "invalid_lease_path",
    });
    expect(recoverableWindowsWriterLease(jSlot.root, jSlot.root)).toBe(false);
    expect(() => jSlot.take()).toThrow(busy);
    expect(lstatSync(nestedSlot).isSymbolicLink()).toBe(true);

    // 4. NTFS junction at the daemon lock parent directory.
    const outer = tempDir("writer-jdir-");
    const realDir = join(outer, "real-daemon");
    mkdirSync(realDir);
    const junctionDir = join(outer, "junction-daemon");
    symlinkSync(realDir, junctionDir, "junction");
    const jSocket = join(junctionDir, "canonical");
    expect(recoverableWindowsWriterLease(jSocket, jSocket)).toBe(false);
    expect(() =>
      acquireRootAuthority({
        version: "6.12.0",
        canonicalSocketPath: jSocket,
        socketPath: jSocket,
      }),
    ).toThrow(/unsafe daemon lock directory/);
  });

  it("reports stale replacement failure on an occupied tombstone and unwinds", () => {
    for (const tombstoneState of ["intact", "damaged_tagged"] as const) {
      const { take } = profile();
      const grant = take();
      const slot = grant.lease.path;
      const owner = grant.lease.owner;
      const tombstone = writerLeaseTombstonePath(slot, owner);
      rmSync(join(slot, "owner.json"));
      grant.release();

      mkdirSync(tombstone);
      if (tombstoneState === "intact") {
        writeFileSync(join(tombstone, "owner.json"), `${JSON.stringify(owner)}\n`);
      }
      writeFileSync(join(tombstone, `win32-lock-v1.${owner.pid}.${owner.token}`), "");

      expect(() => take()).toThrow(`could not replace stale daemon writer lease ${slot}`);
      expect(existsSync(slot)).toBe(true);
      expect(existsSync(tombstone)).toBe(true);

      // The failed attempt released root-writer-lock.sqlite; once the collision is cleared, recovery works.
      rmSync(tombstone, { recursive: true, force: true });
      const recovered = take();
      try {
        expect(existsSync(tombstone)).toBe(true);
      } finally {
        recovered.release();
      }
    }

    // An injected EPERM/EACCES on a foreign directory occupying the tombstone propagates and unwinds.
    for (const code of ["EPERM", "EACCES"] as const) {
      const foreign = profile();
      const fGrant = foreign.take();
      const fSlot = fGrant.lease.path;
      const fTombstone = writerLeaseTombstonePath(fSlot, fGrant.lease.owner);
      rmSync(join(fSlot, "owner.json"));
      fGrant.release();
      mkdirSync(fTombstone);
      writeFileSync(
        join(fTombstone, "owner.json"),
        JSON.stringify({ pid: 99999, token: "foreign" }),
      );
      expect(() =>
        acquireRootAuthority({
          version: "6.12.0",
          canonicalSocketPath: foreign.root,
          socketPath: foreign.root,
          deps: {
            filesystem: {
              rename: (from, to) => {
                if (to === fTombstone) throw Object.assign(new Error(code), { code });
                renameSync(from, to);
              },
            },
          },
        }),
      ).toThrow(expect.objectContaining({ code }));
      rmSync(fTombstone, { recursive: true, force: true });
      foreign.take().release();
    }
  });

  it("keeps a legacy claimant out at the canonical and custom addresses", () => {
    const { root, custom, take } = profile();
    const grant = take(custom);
    try {
      const fixture = join(
        import.meta.dirname,
        "../../cli/src/fixtures/legacy-v3.3.7/writer-claimant.cjs",
      );
      for (const socket of [root, custom]) {
        const result = spawnSync(process.execPath, [fixture], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 10000,
          env: { ...process.env, CLAUDEXOR_DAEMON_SOCK: socket },
        });
        expect(result.status, result.stderr).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          ok: false,
          code: "daemon_writer_busy",
          stage: "writer_claim",
        });
      }
      expect(JSON.parse(readFileSync(join(grant.lease.path, "owner.json"), "utf8"))).toEqual(
        grant.lease.owner,
      );
    } finally {
      grant.release();
    }
  });

  it("transitions between real 6.12.1 and the SQLite-locked protocol in both directions", async () => {
    const { root, take, file } = profile("6.12.1");
    const envFor = (extra: Record<string, string> = {}) => ({
      ...process.env,
      CX_LEGACY_CANONICAL_SOCK: root,
      CLAUDEXOR_DAEMON_SOCK: root,
      CX_LEGACY_VERSION: "6.12.1",
      ...extra,
    });
    const runV6Claim = (extra: Record<string, string> = {}) =>
      spawnSync(process.execPath, ["--import", "tsx", legacyV6Holder, "claim"], {
        cwd: repoRoot,
        encoding: "utf8",
        windowsHide: true,
        timeout: 30_000,
        env: envFor(extra),
      });
    const spawnV6Hold = async () => {
      const child = spawn(process.execPath, ["--import", "tsx", legacyV6Holder, "hold"], {
        cwd: repoRoot,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: envFor({ CX_LEGACY_ADVANCE_FLOOR: "1" }),
      });
      children.push(child);
      const msg = await nextChildMessage<{
        ok: boolean;
        event: string;
        pid: number;
        path: string;
        owner: DaemonLeaseOwner;
      }>(child);
      expect(msg).toMatchObject({ ok: true, event: "acquired" });
      return { child, acquired: msg };
    };

    // Direction 1: live 6.12.1 -> current refused; clean release -> current acquires.
    const liveV6 = await spawnV6Hold();
    expect(existsSync(file)).toBe(false);
    expect(() => take(root, "6.12.1")).toThrow(busy);
    expect(() => acquireDaemonWriterLease(root)).toThrow(busy);
    liveV6.child.send("ping");
    expect(await nextChildMessage(liveV6.child)).toMatchObject({
      ok: true,
      event: "pong",
      pid: liveV6.acquired.pid,
    });
    liveV6.child.send("release");
    expect(await nextChildMessage(liveV6.child)).toMatchObject({
      ok: true,
      event: "released",
    });
    await once(liveV6.child, "close");

    // Direction 2: current live -> 6.12.1 refused; clean release -> 6.12.1 admitted, 6.12.0 refused.
    const current = take(root, "6.12.1");
    expect(existsSync(file)).toBe(true);
    current.advanceFloor();
    const refusedWhileLive = runV6Claim();
    expect(refusedWhileLive.status, refusedWhileLive.stderr).toBe(1);
    expect(JSON.parse(refusedWhileLive.stdout)).toMatchObject({
      ok: false,
      code: "daemon_writer_busy",
    });
    current.release();

    const regressed = runV6Claim({ CX_LEGACY_VERSION: "6.12.0" });
    expect(regressed.status, regressed.stderr).toBe(1);
    expect(JSON.parse(regressed.stdout)).toMatchObject({
      ok: false,
      code: "root_authority_floor_regression",
    });

    const admittedV6 = runV6Claim();
    expect(admittedV6.status, admittedV6.stderr).toBe(0);
    expect(JSON.parse(admittedV6.stdout)).toMatchObject({ ok: true });

    // Crash 6.12.1 (SIGKILL) -> current recovers untagged stale slot and installs tagged slot.
    const crashedV6 = await spawnV6Hold();
    crashedV6.child.kill("SIGKILL");
    await once(crashedV6.child, "close");
    const afterV6Crash = take(root, "6.12.1");
    const v6Tombstone = writerLeaseTombstonePath(crashedV6.acquired.path, crashedV6.acquired.owner);
    expect(existsSync(v6Tombstone)).toBe(true);

    // Crashed current with intact dead owner -> 6.12.1 quarantines to same tombstone;
    // crashed current with damaged owner -> 6.12.1 fails closed and current recovers it.
    const activeSlot = afterV6Crash.lease.path;
    const deadCurrentOwner: DaemonLeaseOwner = { pid: 2147483646, token: randomUUID() };
    writeFileSync(join(activeSlot, "owner.json"), `${JSON.stringify(deadCurrentOwner)}\n`);
    const oldTag = readdirSync(activeSlot).find((n) => n.startsWith("win32-lock-v1."))!;
    rmSync(join(activeSlot, oldTag));
    writeFileSync(
      join(activeSlot, `win32-lock-v1.${deadCurrentOwner.pid}.${deadCurrentOwner.token}`),
      "",
    );
    afterV6Crash.release();

    const v6RecoveredIntact = runV6Claim();
    expect(v6RecoveredIntact.status, v6RecoveredIntact.stderr).toBe(0);
    expect(existsSync(writerLeaseTombstonePath(activeSlot, deadCurrentOwner))).toBe(true);

    const damagedCurrent = take(root, "6.12.1");
    const damagedOwner = damagedCurrent.lease.owner;
    writeFileSync(join(activeSlot, "owner.json"), Buffer.alloc(48));
    damagedCurrent.release();

    const v6FailsClosedOnDamaged = runV6Claim();
    expect(v6FailsClosedOnDamaged.status, v6FailsClosedOnDamaged.stderr).toBe(1);
    expect(JSON.parse(v6FailsClosedOnDamaged.stdout)).toMatchObject({
      ok: false,
      code: "daemon_writer_busy",
    });

    const finalCurrent = take(root, "6.12.1");
    try {
      expect(
        readFileSync(join(writerLeaseTombstonePath(activeSlot, damagedOwner), "owner.json")),
      ).toEqual(Buffer.alloc(48));
    } finally {
      finalCurrent.release();
    }
  }, 120_000);

  it("publishes and retires a long custom endpoint without extending its component", () => {
    const { custom, take } = profile();
    const socket = custom + "x".repeat(204);
    const grant = take(socket);
    const path = grant.lease.path;
    grant.release();
    expect(existsSync(path)).toBe(false);
    const damaged = take(socket);
    rmSync(join(path, "owner.json"));
    damaged.release();
    take(socket).release();
    expect(existsSync(writerLeaseTombstonePath(path, damaged.lease.owner))).toBe(true);
  });

  it("treats a case alias as one claim and fences concurrent claimants", () => {
    const { root, custom, take } = profile();
    const grant = take(root.toUpperCase());
    try {
      expect(() => take(root)).toThrow(busy);
      expect(() => take(root.toUpperCase())).toThrow(busy);
      expect(() => take(custom)).toThrow(busy);
      expect(() => acquireDaemonWriterLease(root)).toThrow(busy);
      expect(() => acquireDaemonWriterLease(root.toUpperCase())).toThrow(busy);
      expect(grant.advanceFloor().floor).toBe("6.12.0");
    } finally {
      grant.release();
    }

    const customGrant = take(custom.toUpperCase());
    try {
      expect(() => take(custom)).toThrow(busy);
      expect(() => take(custom.toUpperCase())).toThrow(busy);
      expect(() => take(root)).toThrow(busy);
      expect(() => acquireDaemonWriterLease(custom)).toThrow(busy);
      expect(() => acquireDaemonWriterLease(root)).toThrow(busy);
    } finally {
      customGrant.release();
    }

    const direct = acquireDaemonWriterLease(root.toUpperCase());
    try {
      expect(() => acquireDaemonWriterLease(root)).toThrow(busy);
      expect(() => acquireDaemonWriterLease(root.toUpperCase())).toThrow(busy);
      expect(() => take(root)).toThrow(busy);
      expect(() => take(root.toUpperCase())).toThrow(busy);
      renameSync(direct.path, `${direct.path}.away`);
      expect(take).toThrow(busy);
    } finally {
      direct.release();
    }
    take().release();
  });

  it("does not fall back to PID authority when the lock file is unsafe or non-empty", () => {
    const { root, file, take } = profile();
    writeFileSync(file, "");
    linkSync(file, `${file}.link`);
    expect(() => take()).toThrow(/unsafe daemon lock/);
    expect(existsSync(writerLeaseAnchorPath(root))).toBe(false);
    expect(inspectDaemonWriterLease(root).status).toBe("unknown");

    const nonEmpty = profile();
    writeFileSync(nonEmpty.file, "non-empty");
    expect(() => nonEmpty.take()).toThrow(/unsafe daemon lock/);
    expect(inspectDaemonWriterLease(nonEmpty.root).status).toBe("unknown");
  });

  it("waits briefly for a passive SQLite lock probe without deleting the lock", async () => {
    const { take, file } = profile();
    take().release();
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
         const db = new DatabaseSync(process.argv[1], { readOnly: true });
         db.exec("BEGIN; SELECT count(*) FROM sqlite_master");
         process.send("locked");
         setTimeout(() => { db.close(); process.exit(0); }, 40);`,
        file,
      ],
      { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true },
    );
    children.push(holder);
    const holderClosed = once(holder, "close");
    expect(await nextChildMessage(holder)).toBe("locked");
    const grant = take();
    try {
      expect(() => take()).toThrow(busy);
    } finally {
      grant.release();
    }
    expect(existsSync(file)).toBe(true);
    await holderClosed;
  });

  it("guards and checks the canonical barrier for direct custom pipes", () => {
    const config = tempDir("writer-pipe-");
    const saved = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = config;
    try {
      mkdirSync(daemonDir());
      // 1. Fresh standalone direct pipe (before any root-authority barrier exists) works cleanly,
      // blocks concurrent case-aliased and canonical contenders, and refuses unbarriered tag recovery.
      const standalonePipe = String.raw`\\.\pipe\StandaloneCustom`;
      const standaloneAlias = String.raw`\\.\pipe\standalonecustom`;
      const standalone = acquireDaemonWriterLease(standalonePipe);
      try {
        expect(() => acquireDaemonWriterLease(standaloneAlias)).toThrow(busy);
        expect(() =>
          acquireRootAuthority({ version: "6.12.0", socketPath: standalonePipe }),
        ).toThrow(busy);
      } finally {
        standalone.release();
      }
      const crashedStandalone = acquireDaemonWriterLease(standalonePipe);
      rmSync(join(crashedStandalone.path, "owner.json"));
      crashedStandalone.release();
      expect(() => acquireDaemonWriterLease(standalonePipe)).toThrow(busy);
      rmSync(crashedStandalone.path, { recursive: true, force: true });

      // 2. Under a valid canonical barrier, conflicting keys block, damaged canonical barriers
      // refuse tag-based recovery under the taken lock, and a valid canonical barrier allows recovery.
      const socketPath = String.raw`\\.\pipe\custom`;
      const grant = acquireRootAuthority({ version: "6.12.0", socketPath });
      const path = grant.lease.path;
      const file = join(path, "owner.json");
      const wrong = JSON.stringify({ pid: 2147483646, token: "wrong" });
      try {
        expect(() => acquireDaemonWriterLease(String.raw`\\.\pipe\CUSTOM`)).toThrow(busy);
        writeFileSync(file, wrong);
      } finally {
        grant.release();
      }
      expect(() => acquireDaemonWriterLease(socketPath)).toThrow(busy);
      expect(readFileSync(file, "utf8")).toBe(wrong);
      rmSync(file);

      const canonicalAnchor = writerLeaseAnchorPath(canonicalDefaultSocketPath());
      const canonicalMarker = join(canonicalAnchor, ROOT_AUTHORITY_MARKER_FILE);
      const validMarkerBytes = readFileSync(canonicalMarker, "utf8");
      const badServed = { schemaVersion: 2, epoch: ROOT_AUTHORITY_EPOCH, state: "served" };
      const badVacant = {
        schemaVersion: 2,
        epoch: ROOT_AUTHORITY_EPOCH,
        state: "vacant",
        floor: "6.12.0",
      };
      const badEpoch = { schemaVersion: 2, epoch: 99, state: "vacant" };
      for (const badBarrier of [
        "{corrupt\n",
        `${JSON.stringify(badServed)}\n`,
        `${JSON.stringify(badVacant)}\n`,
        `${JSON.stringify(badEpoch)}\n`,
      ]) {
        writeFileSync(canonicalMarker, badBarrier);
        expect(() => acquireDaemonWriterLease(socketPath)).toThrow(busy);
        expect(existsSync(writerLeaseTombstonePath(path, grant.lease.owner))).toBe(false);
      }
      writeFileSync(canonicalMarker, validMarkerBytes);

      const fresh = acquireDaemonWriterLease(socketPath);
      try {
        expect(existsSync(writerLeaseTombstonePath(path, grant.lease.owner))).toBe(true);
        expect(() => acquireRootAuthority({ version: "6.12.0", socketPath })).toThrow(busy);
      } finally {
        fresh.release();
      }
    } finally {
      if (saved === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = saved;
    }
  });
});

describe("Windows writer-lock edge invariants (cross-platform)", () => {
  const winBirth: KnownProcessIdentity = {
    status: "known",
    pid: process.pid,
    platform: "win32",
    source: "win32_process_times",
    startToken: "win32:133000000000000777",
    processGroupId: process.pid,
  };
  const knownReader: ProcessIdentityReader = {
    self: () => winBirth,
    read: (pid) => ({ ...winBirth, pid, processGroupId: pid }),
  };
  const unknownWin32 = (pid: number) => ({
    status: "unknown" as const,
    pid,
    platform: "win32",
    reason: "permission_denied" as const,
  });

  function withWin32Platform(fn: () => void): void {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    if (process.platform !== "win32") {
      Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
    }
    try {
      fn();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  }

  it("advances the floor only for the same Windows owner without stale evidence", () => {
    withWin32Platform(() => {
      const { root } = profile();
      const laterBirth = { ...winBirth, startToken: "win32:133000000000000778" };
      let observed = laterBirth;
      const input = { socketPath: root, canonicalSocketPath: root, version: "6.12.0" };
      const grant = acquireRootAuthority({
        ...input,
        identity: { self: () => winBirth, read: () => observed },
      });
      const ownerPath = join(grant.lease.path, "owner.json");
      const markerPath = join(grant.anchorPath, ROOT_AUTHORITY_MARKER_FILE);
      const originalOwner = readFileSync(ownerPath);
      const originalMarker = readFileSync(markerPath);
      const stale = expect.objectContaining({ code: "root_authority_grant_stale" });
      try {
        expect(() => grant.advanceFloor()).toThrow(stale); // same record, now a stale birth
        writeFileSync(ownerPath, JSON.stringify({ ...grant.lease.owner, identity: laterBirth }));
        expect(() => grant.advanceFloor()).toThrow(stale); // matching birth, changed record
        expect(readFileSync(markerPath)).toEqual(originalMarker);
        writeFileSync(ownerPath, originalOwner);
        observed = winBirth;
        expect(grant.advanceFloor().floor).toBe(input.version);
      } finally {
        grant.release();
      }

      const pidOnly = acquireRootAuthority({
        ...input,
        identity: { self: () => unknownWin32(process.pid), read: knownReader.read },
      });
      try {
        expect(pidOnly.lease.owner.identity).toBeUndefined();
        expect(pidOnly.advanceFloor().floor).toBe(input.version);
      } finally {
        pidOnly.release();
      }
    });
  });

  it("refuses non-file owner.json, bad tags, and missing locks over tagged slots", () => {
    withWin32Platform(() => {
      // 1. Junction or directory at owner.json inside a tagged slot is invalid_lease_path, never owner_malformed.
      for (const nonFile of ["junction", "directory"] as const) {
        const p = profile();
        const grant = acquireRootAuthority({
          version: "6.12.0",
          canonicalSocketPath: p.root,
          socketPath: p.root,
          identity: knownReader,
        });
        const slot = grant.lease.path;
        const ownerRecord = grant.lease.owner;
        const ownerPath = join(slot, "owner.json");
        rmSync(ownerPath);
        if (nonFile === "junction") {
          const target = join(p.dir, "owner-junction-target");
          mkdirSync(target);
          symlinkSync(target, ownerPath, "junction");
        } else {
          mkdirSync(ownerPath);
        }
        grant.release();

        expect(inspectDaemonWriterLease(p.root, { identity: knownReader })).toMatchObject({
          status: "unknown",
          reason: "invalid_lease_path",
        });
        expect(recoverableWindowsWriterLease(p.root, p.root)).toBe(false);
        expect(() =>
          acquireRootAuthority({
            version: "6.12.0",
            canonicalSocketPath: p.root,
            socketPath: p.root,
            identity: knownReader,
          }),
        ).toThrow(busy);
        expect(() => acquireDaemonWriterLease(p.root, { identity: knownReader })).toThrow(busy);
        expect(existsSync(writerLeaseTombstonePath(slot, ownerRecord))).toBe(false);
        expect(existsSync(p.file)).toBe(true);

        rmSync(p.file);
        expect(() =>
          acquireRootAuthority({
            version: "6.12.0",
            canonicalSocketPath: p.root,
            socketPath: p.root,
            identity: knownReader,
          }),
        ).toThrow(busy);
        expect(existsSync(p.file)).toBe(false);
      }

      // 2. Non-canonical case tags, mixed-case duplicates, and intact tagged slots refuse
      // before creating root-writer-lock.sqlite when the lock file is missing.
      for (const tagCase of [
        "upper_prefix",
        "mixed_prefix",
        "upper_uuid",
        "mixed_case_duplicate",
        "intact_tagged_owner",
      ] as const) {
        const p = profile();
        const grant = acquireRootAuthority({
          version: "6.12.0",
          canonicalSocketPath: p.root,
          socketPath: p.root,
          identity: knownReader,
        });
        const slot = grant.lease.path;
        const ownerRecord = grant.lease.owner;
        const tagName = readdirSync(slot).find((n) => n.startsWith("win32-lock-v1."))!;
        if (tagCase === "intact_tagged_owner") {
          grant.release();
          mkdirSync(slot);
          writeFileSync(join(slot, "owner.json"), `${JSON.stringify(ownerRecord)}\n`);
          writeFileSync(join(slot, tagName), "");
        } else {
          rmSync(join(slot, "owner.json"));
          if (tagCase === "mixed_case_duplicate") {
            writeFileSync(
              join(slot, `WIN32-LOCK-V1.${ownerRecord.pid}.00000000-0000-4000-8000-000000000000`),
              "",
            );
          } else {
            rmSync(join(slot, tagName));
            const badName =
              tagCase === "upper_prefix"
                ? `WIN32-LOCK-V1.${ownerRecord.pid}.${ownerRecord.token}`
                : tagCase === "mixed_prefix"
                  ? `Win32-Lock-v1.${ownerRecord.pid}.${ownerRecord.token}`
                  : `win32-lock-v1.${ownerRecord.pid}.ABCDEF00-0000-4000-8000-000000000000`;
            writeFileSync(join(slot, badName), "");
          }
          grant.release();

          expect(inspectDaemonWriterLease(p.root, { identity: knownReader })).toMatchObject({
            status: "unknown",
            reason: "lease_unstable",
          });
          expect(recoverableWindowsWriterLease(p.root, p.root)).toBe(false);
          expect(() =>
            acquireRootAuthority({
              version: "6.12.0",
              canonicalSocketPath: p.root,
              socketPath: p.root,
              identity: knownReader,
            }),
          ).toThrow(busy);
        }

        rmSync(p.file);
        const reader: ProcessIdentityReader =
          tagCase === "intact_tagged_owner"
            ? { self: () => winBirth, read: unknownWin32 }
            : knownReader;
        for (let retry = 0; retry < 2; retry += 1) {
          expect(() =>
            acquireRootAuthority({
              version: "6.12.0",
              canonicalSocketPath: p.root,
              socketPath: p.root,
              identity: reader,
            }),
          ).toThrow(busy);
          expect(existsSync(p.file), tagCase).toBe(false);
        }
      }
    });
  });

  it("rechecks owner and tag after slow classification and checks pipe barriers", () => {
    withWin32Platform(() => {
      for (const pathKind of [
        "identity_unavailable",
        "presence_unknown",
        "legacy_process_present",
      ] as const) {
        const okCase = profile();
        const initial = acquireRootAuthority({
          version: "6.12.0",
          canonicalSocketPath: okCase.root,
          socketPath: okCase.root,
          identity: knownReader,
        });
        const okSlot = initial.lease.path;
        const okOwner = initial.lease.owner;
        initial.release();
        mkdirSync(okSlot);
        const seeded =
          pathKind === "legacy_process_present"
            ? { pid: okOwner.pid, token: okOwner.token }
            : okOwner;
        writeFileSync(join(okSlot, "owner.json"), `${JSON.stringify(seeded)}\n`);
        writeFileSync(join(okSlot, `win32-lock-v1.${okOwner.pid}.${okOwner.token}`), "");

        const recovered = acquireRootAuthority({
          version: "6.12.0",
          canonicalSocketPath: okCase.root,
          socketPath: okCase.root,
          identity: { self: () => winBirth, read: unknownWin32 },
          deps:
            pathKind === "presence_unknown"
              ? {
                  probeProcess: () => {
                    throw Object.assign(new Error("einval"), { code: "EINVAL" });
                  },
                }
              : { probeProcess: () => undefined },
        });
        expect(existsSync(writerLeaseTombstonePath(okSlot, okOwner))).toBe(true);
        recovered.release();

        for (const mutation of [
          "became_tagged",
          "untagged_replacement",
          "different_tagged_owner",
          "changed_identity",
          "conflicting_key",
          "junction_owner",
        ] as const) {
          if (pathKind === "legacy_process_present" && mutation === "changed_identity") continue;
          const raceCase = profile();
          const base = acquireRootAuthority({
            version: "6.12.0",
            canonicalSocketPath: raceCase.root,
            socketPath: raceCase.root,
            identity: knownReader,
          });
          const slot = base.lease.path;
          const baseOwner = base.lease.owner;
          const tagFile = join(slot, `win32-lock-v1.${baseOwner.pid}.${baseOwner.token}`);
          const ownerFile = join(slot, "owner.json");
          base.release();

          mkdirSync(slot);
          writeFileSync(ownerFile, `${JSON.stringify(initialOwnerFor(pathKind, baseOwner))}\n`);
          if (mutation !== "became_tagged") writeFileSync(tagFile, "");

          let mutated = false;
          const applyMutation = () => {
            if (mutated) return;
            mutated = true;
            if (mutation === "became_tagged") {
              writeFileSync(tagFile, "");
            } else if (mutation === "untagged_replacement") {
              rmSync(tagFile);
              writeFileSync(
                ownerFile,
                `${JSON.stringify({ pid: baseOwner.pid, token: "legacy-6x-live" })}\n`,
              );
            } else if (mutation === "different_tagged_owner") {
              const replacementToken = randomUUID();
              rmSync(tagFile);
              writeFileSync(
                ownerFile,
                `${JSON.stringify({ pid: baseOwner.pid + 1, token: replacementToken })}\n`,
              );
              writeFileSync(
                join(slot, `win32-lock-v1.${baseOwner.pid + 1}.${replacementToken}`),
                "",
              );
            } else if (mutation === "changed_identity") {
              writeFileSync(
                ownerFile,
                `${JSON.stringify({
                  ...baseOwner,
                  identity: { ...winBirth, startToken: "win32:133000000000009999" },
                })}\n`,
              );
            } else if (mutation === "conflicting_key") {
              writeFileSync(ownerFile, JSON.stringify({ pid: baseOwner.pid + 1 }));
            } else {
              rmSync(ownerFile);
              const target = join(raceCase.dir, "race-junction-target");
              mkdirSync(target);
              symlinkSync(target, ownerFile, "junction");
            }
          };

          expect(() =>
            acquireRootAuthority({
              version: "6.12.0",
              canonicalSocketPath: raceCase.root,
              socketPath: raceCase.root,
              identity: {
                self: () => winBirth,
                read: (pid) => {
                  applyMutation();
                  return unknownWin32(pid);
                },
              },
              deps: {
                probeProcess: () => {
                  applyMutation();
                  if (pathKind === "presence_unknown") {
                    throw Object.assign(new Error("einval"), { code: "EINVAL" });
                  }
                },
              },
            }),
          ).toThrow(busy);
          expect(mutated).toBe(true);
          expect(existsSync(writerLeaseTombstonePath(slot, baseOwner))).toBe(false);
        }
      }

      const config = tempDir("writer-pipe-sim-");
      const saved = process.env.CLAUDEXOR_CONFIG_DIR;
      process.env.CLAUDEXOR_CONFIG_DIR = config;
      try {
        mkdirSync(daemonDir());
        const pipe = String.raw`\\.\pipe\sim-direct`;
        const standalone = acquireDaemonWriterLease(pipe, { identity: knownReader });
        expect(() => acquireDaemonWriterLease(pipe, { identity: knownReader })).toThrow(busy);
        standalone.release();

        const grant = acquireRootAuthority({
          version: "6.12.0",
          socketPath: pipe,
          identity: knownReader,
        });
        const slot = grant.lease.path;
        const ownerRecord = grant.lease.owner;
        rmSync(join(slot, "owner.json"));
        grant.release();

        const canonicalAnchor = writerLeaseAnchorPath(canonicalDefaultSocketPath());
        const markerPath = join(canonicalAnchor, ROOT_AUTHORITY_MARKER_FILE);
        const goodBytes = readFileSync(markerPath, "utf8");

        writeFileSync(markerPath, "{damaged\n");
        expect(() => acquireDaemonWriterLease(pipe, { identity: knownReader })).toThrow(busy);
        expect(existsSync(writerLeaseTombstonePath(slot, ownerRecord))).toBe(false);

        writeFileSync(markerPath, goodBytes);
        const recovered = acquireDaemonWriterLease(pipe, { identity: knownReader });
        expect(existsSync(writerLeaseTombstonePath(slot, ownerRecord))).toBe(true);
        recovered.release();
      } finally {
        if (saved === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
        else process.env.CLAUDEXOR_CONFIG_DIR = saved;
      }
    });
  });
});

function initialOwnerFor(
  pathKind: "identity_unavailable" | "presence_unknown" | "legacy_process_present",
  baseOwner: DaemonLeaseOwner,
): DaemonLeaseOwner {
  return pathKind === "legacy_process_present"
    ? { pid: baseOwner.pid, token: baseOwner.token }
    : baseOwner;
}
