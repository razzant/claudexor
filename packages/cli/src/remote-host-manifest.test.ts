import { describe, expect, it } from "vitest";
import { RUNTIME_UPDATE_AUTHORITY } from "@claudexor/util";
import {
  REMOTE_RUNTIME_TARGETS as MJS_TARGETS,
  remoteRuntimeManifestSigningBytes as mjsSigningBytes,
} from "../../../scripts/lib/remote-runtime-manifest-contract.mjs";
import {
  REMOTE_RUNTIME_TARGETS,
  remoteRuntimeManifestSigningBytes,
  remoteRuntimeManifestUrl,
  verifyRemoteRuntimeManifest,
} from "./remote-host-manifest.js";
import { signedRuntime } from "./test-support/remote-runtime.js";

function signed() {
  return signedRuntime({ version: "9.0.1", buildSha: "ab".repeat(20), sha256: "c".repeat(64) });
}

describe("remote runtime manifest in the npm CLI", () => {
  it("signs the same bytes as the release tooling and verifies its signature", () => {
    const { manifest, authority } = signed();
    expect(REMOTE_RUNTIME_TARGETS).toEqual(MJS_TARGETS);
    expect(
      remoteRuntimeManifestSigningBytes({ ...manifest }).equals(mjsSigningBytes(manifest)),
    ).toBe(true);
    const verdict = verifyRemoteRuntimeManifest(manifest, authority, { expectVersion: "9.0.1" });
    expect(verdict.ok).toBe(true);
    expect(remoteRuntimeManifestUrl("9.0.1")).toBe(
      "https://github.com/razzant/claudexor/releases/download/v9.0.1/remote-runtime-manifest.json",
    );
  });

  it("refuses a foreign key, a changed field, an extra field and another version", () => {
    const { manifest, authority } = signed();
    const pinned = verifyRemoteRuntimeManifest(manifest);
    expect(pinned.ok).toBe(false);
    expect(RUNTIME_UPDATE_AUTHORITY.keyId).not.toBe(authority.keyId);
    // A matching key ID alone cannot authenticate a different signing key.
    expect(verifyRemoteRuntimeManifest(manifest, signed().authority)).toEqual({
      ok: false,
      reasons: ["signature is invalid for the pinned key"],
    });
    const { assets } = manifest;
    const tampered = {
      ...manifest,
      assets: assets.map((asset, index) =>
        index === 0 ? { ...asset, sha256: "d".repeat(64) } : asset,
      ),
    };
    expect(verifyRemoteRuntimeManifest(tampered, authority)).toEqual({
      ok: false,
      reasons: ["signature is invalid for the pinned key"],
    });
    const extra = verifyRemoteRuntimeManifest({ ...manifest, mirror: "https://x" }, authority);
    expect(extra.ok).toBe(false);
    const extraAsset = verifyRemoteRuntimeManifest(
      { ...manifest, assets: assets.map((asset) => ({ ...asset, size: 1 })) },
      authority,
    );
    expect(extraAsset.ok).toBe(false);
    const otherVersion = verifyRemoteRuntimeManifest(manifest, authority, {
      expectVersion: "9.0.2",
    });
    expect(otherVersion.ok).toBe(false);
    expect(verifyRemoteRuntimeManifest("not a manifest", authority).ok).toBe(false);
  });
});
