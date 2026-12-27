/**
 * Whether a saved session is still where the next launch will look for it (#409). A CLI with a
 * `resumeStore` answers a missing session with a new, empty one under the requested id, so
 * nothing it reports afterwards can show that the conversation went on. The engine therefore
 * compares the store before the launch with the session's own record: the history file its last
 * settled try used and that file's time then (`SessionCapsule`). The session resumes only from
 * that same file, neither created after the record nor older than it. Everything else, a
 * session without a record included, continues in a new session from the recorded work.
 *
 * A path and two times do not identify a history: another file put there with its times kept
 * passes, and so may one on a file system without creation times. A session resumed from here
 * therefore reports its memory as `unknown` (`continuityReceipt`).
 */
import { statSync } from "node:fs";
import type { ArtifactStore } from "@claudexor/artifact-store";
import type { EnvMap, HarnessAdapter } from "@claudexor/core";
import type { EventLog } from "@claudexor/event-log";
import type {
  CredentialProfile,
  HarnessEvent,
  HarnessRunSpec,
  SessionCapsule,
} from "@claudexor/schema";
import { continuationSource } from "@claudexor/workspace";
import { priorRunDir } from "./continuity-facts.js";
import { laneConfigEnv, threadLaneEnv } from "./delegatedHome.js";
import { emitMoveCustodyStatus } from "./laneStreamEvents.js";
import type { RunInput } from "./orchestrator.js";
import {
  relocateSessionCapsule,
  startedCapsule,
  storeEnvFor,
  writeSessionCapsule,
} from "./session-capsule.js";

type StoreAdapter = Pick<HarnessAdapter, "id" | "resumeStore">;

const CHANGED = "native_session_store_changed";
/** Nothing to compare the store with. */
const UNKNOWN = "native_session_store_unknown";

/** Why a saved session is not resumed. */
export interface StoreMiss {
  miss: string;
  code: typeof CHANGED | typeof UNKNOWN;
}

const storeMiss = (adapter: StoreAdapter, code: StoreMiss["code"], why: string): StoreMiss => ({
  code,
  miss: `${adapter.id} could answer with an empty session under the saved id: ${why}; a new session starts instead`,
});

/** The recorded session as its store holds it now, or why a launch in `cwd` with `env` cannot
 * resume it there. */
export async function heldSession(
  adapter: StoreAdapter,
  record: SessionCapsule | null,
  cwd: string,
  env: EnvMap,
): Promise<SessionCapsule | StoreMiss> {
  const refuse = (code: StoreMiss["code"], why: string) => storeMiss(adapter, code, why);
  if (!record || record.file === null || record.mtimeMs === null)
    return refuse(UNKNOWN, "no settled turn recorded where its history is kept");
  const { nativeSessionId, file, mtimeMs } = record;
  try {
    const found = await adapter.resumeStore?.locate({ nativeSessionId, cwd }, env);
    if (!found?.found) return refuse(CHANGED, "its history is not where this run would look");
    if (found.file !== file) return refuse(CHANGED, "its last turn is kept in another place");
    if (statSync(file).birthtimeMs > mtimeMs || found.mtimeMs < mtimeMs)
      return refuse(CHANGED, "its history was replaced after its last turn");
    return { ...record, mtimeMs: found.mtimeMs, sidecars: found.sidecars };
  } catch {
    return refuse(UNKNOWN, "its history could not be looked up");
  }
}

/**
 * A thread turn's saved session, only while the store its launch reads still holds it. Every
 * turn of a lane reads the lane's store, an ordinary Agent turn through what it takes from the
 * lane (`laneConfigEnv`). On an account without a folder of its own it takes nothing and reads
 * the store its CLI picks, so there a turn after one of the other kind starts a new session. A
 * Deep Scan scout has no lane: always new.
 */
export async function heldThreadSession(
  input: RunInput,
  adapter: StoreAdapter | undefined,
  row: CredentialProfile | null,
  sessionId: string | null,
  store: ArtifactStore,
  log?: Pick<EventLog, "emit">,
): Promise<string | null> {
  if (!sessionId || !adapter?.resumeStore || !input.threadId) return sessionId;
  const ordinaryAgent = (input.mode ?? "agent") === "agent" && !input.delegated;
  const lane = ordinaryAgent
    ? laneConfigEnv(input, adapter, { credential_profile: row })
    : threadLaneEnv(input, adapter.id, row?.profile_id ?? input.credentialProfileId ?? null);
  if (lane === null) return null;
  const saved = {
    harness: adapter.id,
    nativeSessionId: sessionId,
    holderProfileId: row?.profile_id ?? null,
  };
  const record = laneRecord(input.threadContinuity, saved, store);
  const cwd = input.executionRoot ?? input.repoRoot;
  const held =
    record === "unreadable"
      ? storeMiss(adapter, UNKNOWN, "the record of its last turn could not be read")
      : await heldSession(adapter, record, cwd, storeEnvFor(lane, row));
  if (!("miss" in held)) return sessionId;
  if (log)
    emitMoveCustodyStatus((type, data) => log.emit(type, data), adapter.id, held.miss, {
      code: held.code,
    });
  return null;
}

/**
 * The lane's own last record of the session it saved. It is read in the run of the turn that the
 * lane's checkpoint names (an exact retry is a new turn), wherever that run was recorded, and
 * there only from the session that carried its work, by Continue's rule (`continuationSource`).
 * When that run ended in another session or account, or left no record, the saved session missed
 * work its checkpoint counts as seen, whatever earlier turns recorded of it. A session without a
 * checkpoint has seen no turn, because its first one was stopped or failed, and is told them all:
 * for that one the last turn's run is read. A run folder that is there and cannot be listed says
 * nothing of the session: `unreadable`, which is no reason to fail the turn.
 */
function laneRecord(
  thread: RunInput["threadContinuity"],
  saved: Pick<SessionCapsule, "harness" | "nativeSessionId" | "holderProfileId">,
  store: ArtifactStore,
): SessionCapsule | null | "unreadable" {
  const seen = thread?.laneCheckpoints.find(
    (lane) => lane.harness === saved.harness && lane.profileId === saved.holderProfileId,
  );
  const turns = thread?.priorTurns;
  const runId = (seen ? turns?.find(({ id }) => id === seen.turnId) : turns?.at(-1))?.runId;
  let last: SessionCapsule | undefined;
  try {
    if (thread && runId) last = continuationSource(priorRunDir(thread, runId, store)).held?.capsule;
  } catch (error) {
    // Only the file system's own refusal; anything else is a defect to hear of.
    if ((error as NodeJS.ErrnoException).syscall === undefined) throw error;
    return "unreadable";
  }
  return last?.harness === saved.harness &&
    last.nativeSessionId === saved.nativeSessionId &&
    last.holderProfileId === saved.holderProfileId
    ? last
    : null;
}

/** Record where a Plan turn left its session, as the continuation loop does for every other. */
export async function recordPlanSession(
  attemptDir: string,
  adapter: StoreAdapter,
  spec: HarnessRunSpec,
  started: HarnessEvent | null,
): Promise<void> {
  const id = started?.payload?.["native_session_id"];
  if (!adapter.resumeStore || typeof id !== "string" || !id) return;
  const row = spec.credential_profile ?? null;
  const holder = started?.credential_profile_id ?? row?.profile_id ?? null;
  const { capsule } = await relocateSessionCapsule(
    startedCapsule(null, id, holder, { harness: adapter.id }, spec),
    adapter.resumeStore,
    storeEnvFor(spec.env, row),
  );
  writeSessionCapsule(attemptDir, capsule);
}
