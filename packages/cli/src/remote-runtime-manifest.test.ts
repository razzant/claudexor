import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REMOTE_RUNTIME_MANIFEST_KIND,
  REMOTE_RUNTIME_TARGETS,
  remoteRuntimeArchiveName,
  remoteRuntimeArchiveUrl,
  remoteRuntimeManifestSigningBytes,
  signRemoteRuntimeManifest,
  validateRemoteRuntimeManifestShape,
  verifyRemoteRuntimeManifest,
} from "../../../scripts/lib/remote-runtime-manifest-contract.mjs";
import { runtimeSigningKey } from "./test-support/runtime-signing.js";

const key = runtimeSigningKey("claudexor-runtime-update-TESTVECTOR-ed25519");
const TEST_AUTHORITY = { schemaVersion: 1, ...key.authority };

function unsignedManifest() {
  const version = "3.2.0";
  return {
    version,
    buildSha: "1".repeat(40),
    protocolMajor: 3 as const,
    minAppVersion: "3.2.0",
    notes: "test",
    assets: REMOTE_RUNTIME_TARGETS.map((target) => {
      return {
        target,
        platform: target.startsWith("linux") ? ("linux" as const) : ("darwin" as const),
        arch: target.endsWith("x64") ? ("x64" as const) : ("arm64" as const),
        nodeVersion: "24.16.0",
        archiveName: remoteRuntimeArchiveName(version, target),
        archiveUrl: remoteRuntimeArchiveUrl(version, target),
        sha256: target.startsWith("linux") ? "a".repeat(64) : "b".repeat(64),
      };
    }),
  };
}

const vectorDir = resolve(
  import.meta.dirname,
  "../../../apps/macos/ClaudexorKit/Tests/ClaudexorKitTests/Fixtures/remote-runtime-update",
);
const vector = JSON.parse(
  readFileSync(resolve(vectorDir, "canonical-signing-manifest.json"), "utf8"),
);

function sign(input = unsignedManifest()) {
  return signRemoteRuntimeManifest(input, key.privateKeyPem, TEST_AUTHORITY);
}

describe("remote runtime manifest", () => {
  it.each(["forward", "reversed"])(
    "signs and verifies all four targets in canonical order from %s input",
    (order) => {
      const input = unsignedManifest();
      if (order === "reversed") input.assets.reverse();
      const signed = sign(input);
      expect(signed.kind).toBe(vector.kind);
      expect(signed.assets.map((asset) => asset.target)).toEqual(
        vector.assets.map((asset: { target: string }) => asset.target),
      );
      expect(verifyRemoteRuntimeManifest(signed, TEST_AUTHORITY)).toEqual({
        ok: true,
        reasons: [],
      });
      expect(JSON.parse(remoteRuntimeManifestSigningBytes(signed).toString("utf8")).assets).toEqual(
        signed.assets,
      );
    },
  );

  it("refuses missing targets, redirected assets and tampering", () => {
    const missing = unsignedManifest();
    missing.assets.pop();
    expect(
      validateRemoteRuntimeManifestShape({
        ...missing,
        schemaVersion: 1,
        kind: REMOTE_RUNTIME_MANIFEST_KIND,
        keyId: TEST_AUTHORITY.keyId,
        algorithm: "Ed25519",
      }),
    ).toEqual({ ok: false, reasons: ["missing asset target darwin-arm64"] });

    const signed = sign();
    const redirected = structuredClone(signed);
    redirected.assets[0].archiveUrl = "https://evil.example/runtime.tar.gz";
    for (const [invalid, reason] of [
      [redirected, "linux-x64 archiveUrl must be"],
      [{ ...signed, protocolMajor: 4 }, "protocolMajor must be 3"],
      [{ ...signed, notes: "changed after signing" }, "signature is invalid for the pinned key"],
    ] as const) {
      expect(verifyRemoteRuntimeManifest(invalid, TEST_AUTHORITY)).toEqual({
        ok: false,
        reasons: [expect.stringContaining(reason)],
      });
    }
  });

  // The Swift verifier signs a hard-coded seven-field asset projection; the
  // JS side signs the same explicit projection and REFUSES unknown asset
  // fields, so a new field can never be signed here and dropped there.
  it.each(["asset", "manifest"])(
    "refuses an unknown %s field on signing and verification",
    (level) => {
      const widen = (input: ReturnType<typeof unsignedManifest>) => {
        if (level === "asset")
          Object.assign(input.assets[0], { mirrorUrl: "https://evil.example/alt.tar.gz" });
        else Object.assign(input, { mirrorUrl: "https://evil.example/manifest.json" });
      };
      const input = unsignedManifest();
      widen(input);
      expect(() => sign(input)).toThrow(/unknown field.*mirrorUrl/);
      const signed = sign();
      widen(signed);
      const verdict = verifyRemoteRuntimeManifest(signed, TEST_AUTHORITY);
      expect(verdict.ok).toBe(false);
      expect(verdict.reasons.join("; ")).toMatch(/unknown field.*mirrorUrl/);
    },
  );

  // Byte-for-byte lock against the Swift mirror (RemoteRuntime.signingBytes).
  // The shared fixture scrambles key order and stresses raw multibyte UTF-8, a
  // char present both raw and \u-escaped, every shorthand escape,
  // U+0000/U+0007/U+001F, raw DEL, and raw U+2028/U+2029. The recorded .bin
  // vector is asserted by BOTH this test and the ClaudexorKit test
  // canonicalSigningBytesMatchTheRecordedCrossLanguageVector, so either
  // canonicalizer drifting breaks its suite.
  it("produces the recorded cross-language canonical signing bytes", () => {
    const expected = readFileSync(resolve(vectorDir, "canonical-signing-bytes.bin"));
    const produced = remoteRuntimeManifestSigningBytes(vector);
    expect(produced.toString("utf8")).toBe(expected.toString("utf8"));
    expect(produced.equals(expected)).toBe(true);
  });
});
