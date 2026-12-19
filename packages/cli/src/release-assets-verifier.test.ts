import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyReleaseAssetNames } from "../../../scripts/verify-release-assets.mjs";

const fixtures = resolve(import.meta.dirname, "fixtures/release-assets");
const expected = ["Claudexor-2.0.0.dmg", "Claudexor-2.0.0.zip", "SHA256SUMS"];
const names = (fixture: string) =>
  readFileSync(resolve(fixtures, fixture), "utf8").trim().split("\n");

describe("release asset verifier", () => {
  it("requires an exact set after upload and allows only a subset before it", () => {
    expect(verifyReleaseAssetNames(expected, names("remote-subset.txt"), "before")).toEqual({
      ok: true,
      reasons: [],
    });
    expect(verifyReleaseAssetNames(expected, names("remote-exact.txt"), "after")).toEqual({
      ok: true,
      reasons: [],
    });
    expect(verifyReleaseAssetNames(expected, names("remote-subset.txt"), "after").ok).toBe(false);
    expect(verifyReleaseAssetNames(expected, names("remote-extra.txt"), "before")).toEqual({
      ok: false,
      reasons: ["unexpected remote release asset: old-unsigned-build.zip"],
    });
  });

  it("runs as an executable fail-closed verifier", () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-release-assets-"));
    try {
      const expectedDir = join(root, "expected");
      mkdirSync(expectedDir);
      for (const name of expected) writeFileSync(join(expectedDir, name), name);
      const verify = (phase: string, fixture: string) =>
        spawnSync(
          process.execPath,
          [
            resolve("scripts/verify-release-assets.mjs"),
            "--phase",
            phase,
            "--expected-dir",
            expectedDir,
            "--remote-manifest",
            resolve(fixtures, fixture),
          ],
          { encoding: "utf8" },
        );

      expect(verify("after", "remote-exact.txt").status).toBe(0);
      expect(verify("before", "remote-subset.txt").status).toBe(0);
      const missing = verify("after", "remote-subset.txt");
      expect(missing.status).toBe(1);
      expect(missing.stderr.trim()).toBe(
        "Release asset verification failed: missing remote release asset: Claudexor-2.0.0.zip",
      );
      const extra = verify("before", "remote-extra.txt");
      expect(extra.status).toBe(1);
      expect(extra.stderr.trim()).toBe(
        "Release asset verification failed: unexpected remote release asset: old-unsigned-build.zip",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
