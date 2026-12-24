/**
 * Session capsule (A5): ONE durable record per attempt of the native vendor
 * session — `attempts/<attemptId>/session-capsule.json` under the run dir.
 *
 * Written by the orchestrator when `started` reports a native session id (every
 * try, every envelope kind, standalone runs included — the daemon's thread
 * callback is not standalone persistence), re-located after the try settles
 * (the vendor may write the history file after `started`) and refreshed after
 * a move. The holder is the concrete file the adapter's `locate` found; a
 * session has one holder at a time. Readers: the in-run continuation loop,
 * the `continueFrom` run chain and the thread store's projection.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionCapsule, type CredentialProfile, type HarnessRunSpec } from "@claudexor/schema";
import {
  CONTINUITY_PROFILE_LOCATOR_ENV,
  CONTINUITY_PROFILE_KIND_ENV,
  CONTINUITY_HELD_FILE_ENV,
  type EnvMap,
  type HarnessContinuityCapability,
} from "@claudexor/core";
import { SESSION_ORIGIN_FILE, writeAtomic, type LocatedCapsule } from "@claudexor/workspace";
import type { LaneStorePreference } from "./auth-route-classification.js";
import type { SessionLaunch } from "./native-session-root.js";

export const SESSION_CAPSULE_FILE = "session-capsule.json";

export function sessionCapsulePath(attemptDir: string): string {
  return join(attemptDir, SESSION_CAPSULE_FILE);
}

/** Atomic write (temp + rename in the same directory): a process that dies
 * mid-write leaves the previous capsule in place, never a torn file that
 * reads as "no capsule" while the session itself is intact. A known creation folder is
 * written first, beside it and under the same session id. */
export function writeSessionCapsule(
  attemptDir: string,
  { originCwd, ...capsule }: LocatedCapsule,
): void {
  const path = sessionCapsulePath(attemptDir);
  mkdirSync(dirname(path), { recursive: true });
  const { harness, nativeSessionId } = capsule;
  if (originCwd !== undefined)
    writeAtomic(join(attemptDir, SESSION_ORIGIN_FILE), { harness, nativeSessionId, originCwd });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(SessionCapsule.parse(capsule), null, 2) + "\n");
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

export { readSessionCapsule } from "@claudexor/workspace";

/** A handshake identifies native state; only relocation can locate its bytes. A session
 * already on record keeps its recorded folder, an unknown one included. */
export function startedCapsule(
  previous: LocatedCapsule | null,
  nativeSessionId: string,
  holderProfileId: string | null,
  launch: SessionLaunch,
  spec: HarnessRunSpec,
): LocatedCapsule {
  const located = previous?.nativeSessionId === nativeSessionId ? previous : null;
  const { originCwd } = located ?? launch;
  return {
    harness: launch.harness,
    nativeSessionId,
    holderProfileId,
    file: located?.file ?? null,
    mtimeMs: located?.mtimeMs ?? null,
    sidecars: located?.sidecars ?? [],
    cwd: spec.cwd,
    ...(originCwd === undefined ? {} : { originCwd }),
    requestedModel: spec.model_hint ?? null,
  };
}

/**
 * The EnvMap the adapter's `locate`/`move` resolve a store from: the child's
 * spec env plus the registry locator of the profile that holds the session.
 * The engine names the row's `isolation_locator` under ONE neutral key; the
 * adapter maps it onto its vendor variable (INV-135, no vendor paths here).
 * A locator-less secret-backed row needs its kind to avoid the native default;
 * an account without a row gets it from the admitted token or key route. A login's
 * kind is never named, because a named kind means a store scoped to the lane.
 */
export function storeEnvFor(
  specEnv: Record<string, string> | undefined,
  profile:
    | (Pick<CredentialProfile, "isolation_locator"> &
        Partial<Pick<CredentialProfile, "credential_kind">>)
    | null
    | undefined,
  heldFile?: string | null,
  storePreference?: LaneStorePreference,
): EnvMap {
  const locator = profile?.isolation_locator ?? null;
  const kind = profile ? profile.credential_kind : storePreference;
  const secretBacked = kind === "oauth_token" || kind === "api_key";
  return {
    ...(specEnv ?? {}),
    ...(locator ? { [CONTINUITY_PROFILE_LOCATOR_ENV]: locator } : {}),
    ...(!locator && secretBacked ? { [CONTINUITY_PROFILE_KIND_ENV]: kind } : {}),
    ...(heldFile ? { [CONTINUITY_HELD_FILE_ENV]: heldFile } : {}),
  };
}

/** History belongs to a harness/profile pair, even when its holder is disabled. */
export function registryProfile(
  registry: readonly CredentialProfile[],
  profileId: string | null,
  harnessId: string,
): CredentialProfile | null {
  if (profileId === null) return null;
  return (
    registry.find((row) => row.profile_id === profileId && row.harness_id === harnessId) ?? null
  );
}

/**
 * Re-locate the capsule's holder file through the adapter (best-effort I/O).
 * A located file refreshes `file`/`mtimeMs`/`sidecars`; a miss leaves the
 * capsule as it was (a resume by id; only adapters with `continuity` have the
 * engine compare the resumed session id). Never throws.
 */
export async function relocateSessionCapsule(
  capsule: LocatedCapsule,
  continuity: HarnessContinuityCapability | undefined,
  env: EnvMap,
): Promise<{ capsule: LocatedCapsule; located: boolean | null }> {
  if (!continuity) return { capsule, located: null };
  try {
    const found = await continuity.locate(
      { nativeSessionId: capsule.nativeSessionId, cwd: capsule.cwd },
      env,
    );
    if (!found.found) return { capsule, located: false };
    return {
      capsule: {
        ...capsule,
        file: found.file,
        mtimeMs: found.mtimeMs,
        sidecars: found.sidecars,
      },
      located: true,
    };
  } catch {
    return { capsule, located: false };
  }
}
