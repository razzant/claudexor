import { runtimeSigningKey } from "./runtime-signing.js";
import {
  REMOTE_RUNTIME_TARGETS,
  remoteRuntimeArchiveName,
  remoteRuntimeArchiveUrl,
  signRemoteRuntimeManifest,
} from "../../../../scripts/lib/remote-runtime-manifest-contract.mjs";

/** A synthetic SSH public key: the wire format names its own type first. */
export function sshKey(seed: number): string {
  const type = "ssh-ed25519";
  const name = Buffer.from(type);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(name.length);
  const body = Buffer.alloc(36, seed);
  body.writeUInt32BE(32);
  return `${type} ${Buffer.concat([head, name, body]).toString("base64")}`;
}

// OpenSSH ssh-keygen -E sha256 -lf - on the synthetic keys from seeds 1 and 2.
export const FINGERPRINT_A = "SHA256:RXm/ruZ0eTzRXKwi1AQEDynB0VgHQ2ac9KPSFdf/YnA";
export const FINGERPRINT_B = "SHA256:baqJQcVDEweKmw1OiZxGooCG2MGxYtwsQQzzOstxmiA";

/** Sign a release with a fresh throwaway key using the release tools.
 * The CLI verifies it with its own implementation. */
export function signedRuntime({
  version,
  buildSha,
  sha256,
}: {
  version: string;
  buildSha: string;
  sha256: string;
}) {
  const { authority, privateKeyPem } = runtimeSigningKey("claudexor-remote-install-test-only");
  const manifest = signRemoteRuntimeManifest(
    {
      version,
      buildSha,
      protocolMajor: 3,
      minAppVersion: version,
      notes: "",
      assets: REMOTE_RUNTIME_TARGETS.map((target) => ({
        target,
        platform: target.split("-")[0] as "linux" | "darwin",
        arch: target.split("-")[1] as "x64" | "arm64",
        nodeVersion: "24.22.3",
        archiveName: remoteRuntimeArchiveName(version, target),
        archiveUrl: remoteRuntimeArchiveUrl(version, target),
        sha256,
      })),
    },
    privateKeyPem,
    authority,
  );
  return { manifest, authority };
}
