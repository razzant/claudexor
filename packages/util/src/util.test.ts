import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A directory handle whose path carries REFUSAL_MARKER answers a flush the way
 * win32 does: FlushFileBuffers rejects a read handle. Scoped to the marker so
 * every other fsync in this file stays real.
 */
const flush = vi.hoisted(() => ({
  marker: "claudexor-flush-refusal-",
  refusing: new Set<number>(),
  closed: [] as number[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: ((path: string, flags: number, mode?: number) => {
      const fd = actual.openSync(path, flags, mode);
      if (String(path).includes(flush.marker)) flush.refusing.add(fd);
      return fd;
    }) as typeof actual.openSync,
    fsyncSync: (fd: number) => {
      if (flush.refusing.has(fd)) {
        throw Object.assign(new Error("EACCES: FlushFileBuffers refused a read handle"), {
          code: "EACCES",
        });
      }
      actual.fsyncSync(fd);
    },
    fchmodSync: (fd: number, mode: number) => {
      if (flush.refusing.has(fd)) {
        throw Object.assign(new Error("EPERM: operation not permitted, fchmod"), {
          code: "EPERM",
        });
      }
      actual.fchmodSync(fd, mode);
    },
    closeSync: (fd: number) => {
      if (flush.refusing.delete(fd)) flush.closed.push(fd);
      actual.closeSync(fd);
    },
  };
});

import {
  ensureCanonicalPrivateDirectory,
  fsyncDirectory,
  hashJson,
  newId,
  redactSecrets,
  sensitiveResourcePolicy,
  sha256,
  stableStringify,
  userConfigDir,
} from "./index.js";

describe("util", () => {
  it("hashes JSON stably regardless of key order", () => {
    expect(hashJson({ a: 1, b: 2 })).toBe(hashJson({ b: 2, a: 1 }));
    expect(stableStringify({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(sha256("x")).toBe(
      "sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
    );
    expect(hashJson({ b: 2, a: 1 })).toBe(
      "sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777",
    );
  });

  it("newId is unique and prefixed", () => {
    const a = newId("run");
    const b = newId("run");
    expect(a).not.toBe(b);
    expect(a.startsWith("run-")).toBe(true);
  });

  /** Whether the diagnostic-masking rules match (the primitive `redactSecrets` uses). */
  const detects = (text: string) =>
    sensitiveResourcePolicy.inspectContent(text).containsSensitiveContent;

  it("redacts obvious secret tokens", () => {
    const redacted = redactSecrets("token ghp_" + "a".repeat(36) + " end");
    expect(redacted).toBe("token [redacted] end");
    expect(detects("token ghp_" + "a".repeat(36))).toBe(true);
    expect(detects("ordinary prompt")).toBe(false);
  });

  it("redacts Cursor keys, OpenRouter keys, Bearer tokens and JWTs (v0.9 hygiene)", () => {
    const cursor = "key_" + "b".repeat(40);
    const openrouter = "sk-or-v1-" + "c".repeat(40);
    const jwt = "eyJ" + "a".repeat(20) + "." + "b".repeat(20) + "." + "c".repeat(20);
    expect(redactSecrets(cursor)).toBe("[redacted]");
    expect(redactSecrets(openrouter)).toBe("[redacted]");
    expect(redactSecrets(jwt)).toBe("[redacted]");
    expect(redactSecrets("Authorization: Bearer " + "d".repeat(40))).toBe(
      "Authorization: [redacted]",
    );
    expect(detects(cursor)).toBe(true);
    expect(detects(jwt)).toBe(true);
    // Length-gated: ordinary prose must not be redacted.
    expect(detects("Bearer of good news")).toBe(false);
    expect(detects("the key_ to success")).toBe(false);
  });

  it("redacts PEM blocks, Google ya29 tokens, npm tokens, and xoxe/xoxc Slack classes", () => {
    // Assembled at runtime so the raw source never contains a contiguous
    // PEM header (the CI secret scan greps tracked files for that literal).
    const dashes = "-----";
    const pem = `${dashes}BEGIN OPENSSH PRIVATE KEY${dashes}\nabc\ndef\n${dashes}END OPENSSH PRIVATE KEY${dashes}`;
    expect(redactSecrets(`before ${pem} after`)).toBe("before [redacted] after");
    expect(redactSecrets("ya29." + "e".repeat(30))).toBe("[redacted]");
    expect(redactSecrets("npm_" + "f".repeat(30))).toBe("[redacted]");
    expect(redactSecrets("xoxe-" + "g1-".repeat(8))).toMatch(/^\[redacted\]-?$/);
    expect(redactSecrets("xoxc-" + "h".repeat(20))).toBe("[redacted]");
    // Prose stays untouched.
    expect(detects("the npm_ prefix and ya29 are token families")).toBe(false);
  });

  it("rejects unsafe CLAUDEXOR_CONFIG_DIR overrides", () => {
    const prev = process.env.CLAUDEXOR_CONFIG_DIR;
    try {
      process.env.CLAUDEXOR_CONFIG_DIR = "/";
      expect(() => userConfigDir()).toThrow(/safe absolute path/);
      process.env.CLAUDEXOR_CONFIG_DIR = "relative";
      expect(() => userConfigDir()).toThrow(/safe absolute path/);
    } finally {
      if (prev === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
      else process.env.CLAUDEXOR_CONFIG_DIR = prev;
    }
  });

  it("uses an empty v3 namespace without probing the legacy roots", () => {
    const home = mkdtempSync(join(tmpdir(), "cx-config-path-"));
    const legacy = join(home, ".claudexor");
    const current = join(legacy, "v3");
    try {
      fs.mkdirSync(join(legacy, "v2"), { recursive: true });
      vi.stubEnv("HOME", home);
      vi.stubEnv("CLAUDEXOR_CONFIG_DIR", undefined);
      const operations = [
        "existsSync",
        "lstatSync",
        "statSync",
        "readdirSync",
        "openSync",
        "readFileSync",
      ] as const;
      const probes = operations.map((name) => vi.spyOn(fs, name));
      const config = userConfigDir();
      const reads = probes.flatMap((spy) => spy.mock.calls.map(([path]) => String(path)));
      expect(config).toBe(current);
      expect(
        reads.filter(
          (path) =>
            path === legacy ||
            (path.startsWith(legacy + sep) && path !== current && !path.startsWith(current + sep)),
        ),
      ).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("fsyncDirectory win32 tolerance", () => {
  const roots: string[] = [];
  function refusingDir(): string {
    const dir = mkdtempSync(join(tmpdir(), flush.marker));
    roots.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    flush.closed.length = 0;
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  function checkFlush(path: string, platform: NodeJS.Platform, refuses = false) {
    const opened = vi.spyOn(fs, "openSync");
    const synced = vi.spyOn(fs, "fsyncSync");
    const closed = vi.spyOn(fs, "closeSync");
    try {
      const run = () => fsyncDirectory(path, platform);
      if (refuses) expect(run).toThrow(/EACCES/);
      else expect(run).not.toThrow();
      const fd = opened.mock.results[0]?.value;
      expect(opened.mock.calls.map(([name]) => name)).toEqual([path]);
      expect(synced.mock.calls).toEqual([[fd]]);
      expect(closed.mock.calls).toEqual([[fd]]);
    } finally {
      opened.mockRestore();
      synced.mockRestore();
      closed.mockRestore();
    }
  }
  it("tolerates the refused flush on win32 and still closes the handle", () => {
    const dir = refusingDir();
    checkFlush(dir, "win32");
    // The tolerance must not leak the descriptor it swallowed the error on.
    expect(flush.closed).toHaveLength(1);
  });

  it("propagates the refused flush on every platform that has the mechanism", () => {
    for (const platform of ["darwin", "linux", "freebsd"] as const) {
      const dir = refusingDir();
      checkFlush(dir, platform, true);
    }
    expect(flush.closed).toHaveLength(3);
  });

  it("flushes for real when the platform does not refuse", () => {
    const dir = mkdtempSync(join(tmpdir(), "claudexor-flush-ok-"));
    roots.push(dir);
    checkFlush(dir, "win32");
    checkFlush(dir, "linux");
    expect(flush.closed).toHaveLength(0);
  });

  it("keeps one serving directory-flush owner beside the sealed legacy oracle", () => {
    runDirectoryFlushOwnershipCheck();
  });
});

describe("ensureCanonicalPrivateDirectory win32 chmod tolerance", () => {
  // The refusal-marker tmpdir mock above makes BOTH descriptor mutations
  // refuse the way win32 does: fchmod with EPERM (no POSIX mode bits on
  // directory handles) and fsync with EACCES. tmpdir() itself is a symlink
  // spelling on macOS, so the canonical realpath is the only parent this
  // helper accepts.
  const canonicalTmp = realpathSync.native(tmpdir());
  const roots: string[] = [];
  function ownedDir(prefix: string): string {
    const dir = mkdtempSync(join(canonicalTmp, prefix));
    roots.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    flush.closed.length = 0;
  }, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

  it("tolerates the refused directory chmod on win32 and still closes the handle", () => {
    const dir = ownedDir(flush.marker);
    expect(ensureCanonicalPrivateDirectory(dir, "win32")).toBe(dir);
    // The tolerance must not leak the descriptor it swallowed the errors on.
    expect(flush.closed).toHaveLength(1);
  });

  it("propagates the refused chmod on every platform that has POSIX directory modes", () => {
    for (const platform of ["darwin", "linux", "freebsd"] as const) {
      const dir = ownedDir(flush.marker);
      expect(() => ensureCanonicalPrivateDirectory(dir, platform)).toThrow(/EPERM/);
    }
    expect(flush.closed).toHaveLength(3);
  });

  it("still tightens the mode to 0o700 when the platform does not refuse", () => {
    const dir = ownedDir("claudexor-owned-chmod-");
    chmodSync(dir, 0o755);
    expect(ensureCanonicalPrivateDirectory(dir)).toBe(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    // Attempt-first tolerance, same shape as the flush: the win32 parameter
    // only forgives a refusal, it never skips the attempt.
    chmodSync(dir, 0o755);
    expect(ensureCanonicalPrivateDirectory(dir, "win32")).toBe(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});

function runDirectoryFlushOwnershipCheck(): void {
  // The 3.3.7 defect was one-place-only tolerance: token.ts got the win32
  // carve-out while six sibling copies kept the unguarded form, so the
  // daemon still died on Windows. Duplicating the open+fsync pair anywhere
  // else reintroduces exactly that split.
  const packages = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const owners: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist") continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (
        entry.endsWith(".ts") &&
        !entry.endsWith(".test.ts") &&
        readFileSync(path, "utf8").includes("O_DIRECTORY")
      ) {
        owners.push(path.slice(packages.length + 1));
      }
    }
  };
  walk(packages);
  // The immutable legacy oracle is test-only; every other copy is still a defect.
  expect(owners.sort()).toEqual([
    "daemon/src/store/test-support/fixtures/legacy/util/index.ts",
    "util/src/index.ts",
  ]);
}
