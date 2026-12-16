import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// The mjs contract mirror (a test may import scripts/lib).
import {
  runtimeArchiveName,
  runtimeArchiveUrl,
  signRuntimeManifest,
} from "../../../scripts/lib/runtime-manifest-contract.mjs";
import { runtimeSigningKey } from "./test-support/runtime-signing.js";

// A-5 exact-artifact-promotion: publish accepts an owner-signed manifest ONLY
// when it verifies against the pinned key AND byte-matches the PROMOTED closure.
// These exercise scripts/verify-signed-runtime-manifest.mjs (the publish gate)
// for the mockable cases: valid / digest-mismatch / retargeting / unsigned /
// unknown-key. wrong-run and expired-artifact are CI download-artifact failures
// (structurally enforced in release.yml + release-workflow-check).

const script = resolve(import.meta.dirname, "../../../scripts/verify-signed-runtime-manifest.mjs");

const key = runtimeSigningKey("claudexor-runtime-update-TESTVECTOR-ed25519");
const authority = { schemaVersion: 1, ...key.authority };
const buildSha = "1".repeat(40);
const VERSION = "3.4.0";
let work: string;

function buildFixture(signedBuildSha = buildSha) {
  const tarball = join(work, runtimeArchiveName(VERSION));
  const bytes = Buffer.from("PROMOTED-CANDIDATE-CLOSURE-BYTES");
  writeFileSync(tarball, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const unsignedManifest = {
    schemaVersion: 1,
    version: VERSION,
    sha256: sha,
    minAppVersion: "2.1.0",
    archiveName: runtimeArchiveName(VERSION),
    archiveUrl: runtimeArchiveUrl(VERSION),
    buildSha,
    notes: "promotion test",
  };
  const unsigned = join(work, "runtime-manifest.json");
  writeFileSync(unsigned, JSON.stringify(unsignedManifest, null, 2));
  const signed = signRuntimeManifest(
    { ...unsignedManifest, buildSha: signedBuildSha },
    key.privateKeyPem,
    authority,
  );
  return { tarball, unsigned, signed, sha };
}

function run(
  fixture: ReturnType<typeof buildFixture>,
  { pinned = authority, tag }: { pinned?: typeof authority; tag?: string } = {},
) {
  const signedPath = join(work, "signed.json");
  const authorityPath = join(work, "authority.json");
  writeFileSync(signedPath, JSON.stringify(fixture.signed));
  writeFileSync(authorityPath, JSON.stringify(pinned));
  return spawnSync(
    process.execPath,
    [
      script,
      "--signed",
      signedPath,
      "--unsigned",
      fixture.unsigned,
      "--tarball",
      fixture.tarball,
      "--version",
      VERSION,
      "--authority",
      authorityPath,
      ...(tag === undefined ? [] : ["--expected-build-sha", tag]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "promotion-"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

describe("verify-signed-runtime-manifest (A-5 publish gate)", () => {
  it("verifies the promoted bytes and binds a supplied tag commit", () => {
    const fixture = buildFixture();
    for (const result of [run(fixture), run(fixture, { tag: buildSha })]) {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`v${VERSION} sha256=${fixture.sha} keyId=${authority.keyId}`);
    }
    const empty = run(fixture, { tag: "" });
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("--expected-build-sha must be a full 40-char commit SHA");
    const stale = run(fixture, { tag: "3".repeat(40) });
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("is not the published tag's commit");
  });

  it("REFUSES a digest mismatch (signed sha != promoted tarball bytes)", () => {
    const fixture = buildFixture();
    writeFileSync(fixture.tarball, "TAMPERED-BYTES");
    const result = run(fixture);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not match the shipped tarball digest");
  });

  it.each([
    [
      "archiveName",
      "claudexor-runtime-9.9.9.tar.gz",
      "archiveName must be claudexor-runtime-3.4.0.tar.gz",
    ],
    [
      "archiveUrl",
      "https://evil.example/claudexor-runtime-3.4.0.tar.gz",
      "archiveUrl must be https://github.com/razzant/claudexor/releases/download/v3.4.0/claudexor-runtime-3.4.0.tar.gz",
    ],
    ["notes", "altered after signing", "signature is invalid for the pinned key"],
  ] as const)("refuses a change to the signed %s", (field, value, reason) => {
    const fixture = buildFixture();
    fixture.signed[field] = value;
    const result = run(fixture);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(reason);
  });

  it("REFUSES an unsigned manifest (no signature)", () => {
    const fixture = buildFixture();
    delete (fixture.signed as { signature?: string }).signature;
    const result = run(fixture);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("signature is missing or not base64");
  });

  it("REFUSES a manifest signed by an unknown key (keyId not pinned)", () => {
    const other = runtimeSigningKey("claudexor-runtime-update-OTHER-ed25519");
    const result = run(buildFixture(), { pinned: { schemaVersion: 1, ...other.authority } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("keyId is not the pinned runtime-update authority");
  });

  it("REFUSES a field mismatch between the signed manifest and the candidate's unsigned manifest", () => {
    const result = run(buildFixture("2".repeat(40)));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/signed manifest buildSha .* does not match the built closure/);
  });
});
