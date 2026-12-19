import { generateKeyPairSync } from "node:crypto";

/** A fresh signing key for a test. Only its public authority goes on disk. */
export function runtimeSigningKey(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    privateKeyPem: privateKey,
    authority: { keyId, algorithm: "Ed25519" as const, publicKeyPem: publicKey },
  };
}
