import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trustConfigPath, updateTrustConfig } from "@claudexor/config";
import { listTrustService } from "./trust-services.js";

const listed = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@claudexor/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@claudexor/config")>();
  return {
    ...actual,
    listTrustConfigs: async (...args: Parameters<typeof actual.listTrustConfigs>) => {
      listed.calls += 1;
      return actual.listTrustConfigs(...args);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  listed.calls = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isolated(): string {
  const dir = mkdtempSync(join(tmpdir(), "cx-trust-source-"));
  dirs.push(dir);
  process.env.CLAUDEXOR_CONFIG_DIR = dir;
  return dir;
}

describe("scoped trust says whether the file exists", () => {
  it("returns default for a missing file and does not list every repo", async () => {
    isolated();
    const repo = "/tmp/cx-trust-missing-repo";
    const listedBefore = listed.calls;
    const body = await listTrustService({ repoRoot: repo });
    expect(body.entries).toEqual([
      expect.objectContaining({
        repoRoot: repo,
        allowFullAccess: false,
        source: "default",
      }),
    ]);
    expect(listed.calls).toBe(listedBefore);
  });

  it("returns file when allowFullAccess was explicitly written false", async () => {
    isolated();
    const repo = join("/tmp", "cx-trust-explicit-false");
    updateTrustConfig(repo, (cfg) => ({ ...cfg, allow_full_access: false }));
    const body = await listTrustService({ repoRoot: repo });
    expect(body.entries[0]).toMatchObject({ allowFullAccess: false, source: "file" });
    expect(listed.calls).toBe(0);
  });

  it("returns file for an existing trust file that is empty", async () => {
    isolated();
    const repo = join("/tmp", "cx-trust-empty");
    const path = trustConfigPath(repo);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    const body = await listTrustService({ repoRoot: repo });
    expect(body.entries[0]).toMatchObject({ allowFullAccess: false, source: "file" });
  });

  it("returns file for an explicit refusal the daemon cannot read", async ({ skip }) => {
    isolated();
    const repo = join("/tmp", "cx-trust-unreadable");
    updateTrustConfig(repo, (cfg) => ({ ...cfg, allow_full_access: false }));
    const path = trustConfigPath(repo);
    chmodSync(path, 0o000);
    try {
      const body = await listTrustService({ repoRoot: repo });
      expect(body.entries[0]).toMatchObject({ allowFullAccess: false, source: "file" });
      let error: unknown;
      try {
        readFileSync(path);
      } catch (cause) {
        error = cause;
      }
      if (!error && (process.platform === "win32" || process.getuid?.() === 0))
        skip("This process can read a mode-000 file");
      expect(error).toMatchObject({ code: "EACCES" });
    } finally {
      chmodSync(path, 0o600);
    }
  });

  it("the unscoped list still walks trust files and omits source", async () => {
    isolated();
    const repo = join("/tmp", "cx-trust-listed");
    updateTrustConfig(repo, (cfg) => ({ ...cfg, allow_full_access: true }));
    const body = await listTrustService();
    expect(listed.calls).toBe(1);
    expect(body.entries.map((entry) => entry.source)).toEqual([undefined]);
    expect(body.entries[0]).toMatchObject({ repoRoot: repo, allowFullAccess: true });
  });
});
