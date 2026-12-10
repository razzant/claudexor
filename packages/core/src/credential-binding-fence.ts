import type { HarnessRunSpec } from "@claudexor/schema";

/** Internal (not re-exported by index.ts): the observed execution's own
 * binding check, carried on its spec only while that execution is observed. */
const FENCE_KEY = "credentialBindingCurrent";

type Fence = () => boolean;

/** Installs the observer's check on the observed spec; returns the remover,
 * which removes only this fence (a later observation's stays). */
export function installCredentialBindingFence(spec: HarnessRunSpec, current: Fence): () => void {
  const fence: Fence = () => current();
  spec.extra[FENCE_KEY] = fence;
  return () => {
    if (spec.extra[FENCE_KEY] === fence) delete spec.extra[FENCE_KEY];
  };
}

/** A send made INSIDE an observed execution (an adapter's in-call continuation
 * process) must still ride the credential binding that execution was observed
 * under. Initial dispatches carry no fence: they are admitted before their
 * observation starts. A fence that cannot answer proves nothing and refuses. */
export function assertCredentialBindingFence(spec: HarnessRunSpec): void {
  const fence = spec.extra[FENCE_KEY];
  if (typeof fence !== "function") return;
  let current = false;
  try {
    current = (fence as Fence)() === true;
  } catch {
    current = false;
  }
  if (current) return;
  const profile = spec.credential_profile?.profile_id;
  throw Object.assign(
    new Error(
      `${profile ? `credential profile "${profile}"` : "the default credentials"} changed binding ` +
        "(login or profile replacement) after this execution was dispatched; " +
        "no further native process is sent on it",
    ),
    { code: "credential_binding_changed" },
  );
}
