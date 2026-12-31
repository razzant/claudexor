import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireRootAuthority } from "./root-authority.js";
import { daemonDir } from "./token.js";
import {
  acquireDaemonWriterLease,
  inspectDaemonWriterLease,
  writerLeaseAnchorPath,
  writerLeaseTombstonePath,
} from "./writer-lease.js";

const roots: string[] = [];
function profile() {
  const dir = mkdtempSync(join(tmpdir(), "writer-test-"));
  roots.push(dir);
  const root = join(dir, "canonical");
  const custom = join(dir, "custom");
  const take = (socketPath = root) =>
    acquireRootAuthority({ version: "6.12.0", canonicalSocketPath: root, socketPath });
  return { root, custom, take, file: join(dir, "root-writer-lock.sqlite") };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);
const busy = expect.objectContaining({ code: "daemon_writer_busy", status: 409 });

describe.runIf(process.platform === "win32")("Windows daemon directory lock", () => {
  it("refuses a second endpoint even after losing the whole active slot; different roots remain independent", () => {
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
  it("protects even a false stale PID and recovers missing metadata using the original generation fence", () => {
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
  it("rejects a conflicting key even when the recorded birth fails validation", () => {
    const { take } = profile();
    const grant = take();
    const file = join(grant.lease.path, "owner.json");
    const other = JSON.stringify({ ...grant.lease.owner, pid: process.pid + 1, identity: null });
    writeFileSync(file, other);
    grant.release();
    expect(() => take().release()).toThrow(busy);
    expect(readFileSync(file, "utf8")).toBe(other);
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
  it("treats a case alias as one claim and fences a direct nested claimant both ways", () => {
    const { root, take } = profile();
    const grant = take(root.toUpperCase());
    try {
      expect(grant.advanceFloor().floor).toBe("6.12.0");
    } finally {
      grant.release();
    }
    const direct = acquireDaemonWriterLease(root);
    try {
      renameSync(direct.path, `${direct.path}.away`);
      expect(take).toThrow(busy);
    } finally {
      direct.release();
    }
    take().release();
  });
  it("does not fall back to PID authority when the lock file is unsafe", () => {
    const { root, file, take } = profile();
    writeFileSync(file, "");
    linkSync(file, `${file}.link`);
    expect(() => take()).toThrow(/unsafe daemon lock/);
    expect(existsSync(writerLeaseAnchorPath(root))).toBe(false);
    expect(inspectDaemonWriterLease(root).status).toBe("unknown");
  });
  it("uses the canonical guard for a directly claimed custom Windows pipe", () => {
    const config = mkdtempSync(join(tmpdir(), "writer-pipe-"));
    roots.push(config);
    const saved = process.env.CLAUDEXOR_CONFIG_DIR;
    process.env.CLAUDEXOR_CONFIG_DIR = config;
    try {
      mkdirSync(daemonDir());
      const socketPath = String.raw`\\.\pipe\custom`;
      const grant = acquireRootAuthority({ version: "6.12.0", socketPath });
      const path = grant.lease.path;
      const file = join(path, "owner.json");
      const wrong = JSON.stringify({ pid: 2147483646, token: "wrong" });
      try {
        writeFileSync(file, wrong);
      } finally {
        grant.release();
      }
      expect(() => acquireDaemonWriterLease(socketPath)).toThrow(busy);
      expect(readFileSync(file, "utf8")).toBe(wrong);
      rmSync(file);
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
