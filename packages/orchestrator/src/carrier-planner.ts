/**
 * Carrier planner (the "continue from the break point" ladder) — the ONE seam
 * both the in-run continuation loop (later tries of an attempt) and the
 * `continueFrom` run chain (first try of a successor run) call.
 *
 * Two functions, deliberately separate: `decideCarrier` is PURE over explicit
 * facts and yields the ordered ladder of carriers to try; `prepareCarrier`
 * does the I/O for that ladder — it locates the session, moves it into the
 * target account's store, or builds the evidence index — and returns the
 * first rung that works. Harness-specific mechanics stay behind the adapter's
 * `continuity` capability; the planner never reads vendor prose (INV-049).
 *
 * The ladder (owner answers 1B + 2A):
 *   hop (target account ≠ source):  native_moved → (acted ? packet : fresh)
 *   same account:                   native       → (acted ? packet : fresh)
 *   packet preference (re-brief):   acted ? packet : fresh
 * A native rung needs a capsule that no typed fact has rejected (identity
 * mismatch, adapter rejection of carried state, a session bound to another or an
 * unrecorded folder); `native_moved` also needs the adapter's `continuity`, and an
 * adapter with a `resumeStore` resumes only a session that store still holds.
 * `fresh` never follows `acted`: a partially acted attempt never replays its
 * original prompt (INV-046 as amended).
 */
import type {
  ContinuityMoveResult,
  EnvMap,
  HarnessAdapter,
  ReversibleSessionMove,
  SessionMoveSourceProof,
} from "@claudexor/core";
import type { ContinuityCarrier, ResumableCause, SessionCapsule } from "@claudexor/schema";
import { heldSession, type StoreMiss } from "./native-session-store.js";
import {
  buildEvidenceIndex,
  type EvidenceIndex,
  type EvidenceIndexSources,
} from "./continuation-evidence.js";
import {
  collectEvidenceIndexInput,
  keepCompleteRetainedOutput,
} from "./continuation-evidence-io.js";

export type CarrierPreference = "auto" | "packet";

/** Where a session lives now (source) or will run next (target). */
export interface CarrierProfileRef {
  profileId: string | null;
  /** The env the child sees on that account (the spec env) PLUS the store
   * locator key (`storeEnvFor`), so the adapter can resolve the store. */
  env: EnvMap;
  /** The registry row's `isolation_locator`; null = the harness default store. */
  storeLocator: string | null;
}

export interface CarrierFacts {
  /** This attempt's capsule (in-run) or the predecessor's (`continueFrom`); null = no native session known. */
  capsule: SessionCapsule | null;
  /** Sticky per attempt: the predecessor did work (accepted answer text, agent
   * progress, a file change or a workspace diff in ANY try). Never recomputed
   * from the last try alone. */
  acted: boolean;
  cause: ResumableCause;
  sourceProfile: CarrierProfileRef;
  targetProfile: CarrierProfileRef;
  /** The attested model to keep (a null `model_hint` must not re-resolve to another default). */
  effectiveModel: string | null;
  preference: CarrierPreference;
  adapter: Pick<HarnessAdapter, "id" | "continuity" | "resumeStore">;
  /** A TYPED fact already proved the native carrier unusable on this session
   * (identity mismatch at the handshake, the adapter's typed rejection of carried
   * state, a recorded start on another credential without a row, or a session its CLI
   * keeps in another or an unrecorded folder): the native rungs are skipped. */
  nativeRejected: boolean;
}

export interface CarrierDecision {
  /** Ordered rungs; `prepareCarrier` returns the first that works. Never
   * contains `fresh` after `acted` (a partially-acted attempt never replays). */
  ladder: ContinuityCarrier[];
  /** True when the target account differs from the source (a hop). */
  hop: boolean;
  effectiveModel: string | null;
  /** Machine-stable reason for the ladder shape (disclosure, not governance). */
  reason: string;
}

export interface CarrierIo {
  facts: CarrierFacts;
  /** Sources of the evidence index (the run dir, the work order, admitted steering). */
  evidence: EvidenceIndexSources;
  targetCwd: string;
  disposableRoot?: string;
  runId?: string;
  /** Recheck this exact handover version, never use a new preimage in its place. */
  expectedMoveSource?: SessionMoveSourceProof;
  /** In-memory facts the loop already holds (the collector reads the rest from the run dir);
   * a reader is called only when the ladder reaches the packet rung. */
  retainedOutput?: string | (() => string);
  /** Where the packet keeps the complete retained output its bounded section cuts. */
  retainedOutputFile?: string;
  diffStat?: string | null;
  completed?: boolean;
}

export type CarrierPrepared =
  | {
      carrier: "native" | "native_moved";
      resumeRef: { nativeSessionId: string; path?: string };
      /** The capsule after location/move: the current holder. */
      capsule: SessionCapsule;
      /** Invoke only AFTER persisting the capsule naming the new holder. */
      retire?: () => void | Promise<void>;
      move?: { source: SessionCapsule; custody: ReversibleSessionMove };
    }
  /** `moveNote`: why the native carrier was abandoned, when the ladder went on. */
  | ({ carrier: "packet"; packet: EvidenceIndex } & MoveDisposition)
  | ({ carrier: "fresh" } & MoveDisposition);

export interface MoveDisposition {
  moveNote?: string;
  moveCode?: Extract<ContinuityMoveResult, { ok: false }>["code"] | StoreMiss["code"];
}

/** Pure: the ordered ladder of carriers for these facts. */
export function decideCarrier(facts: CarrierFacts): CarrierDecision {
  const hop = (facts.sourceProfile.profileId ?? null) !== (facts.targetProfile.profileId ?? null);
  const floor: ContinuityCarrier = facts.acted ? "packet" : "fresh";
  const base = { hop, effectiveModel: facts.effectiveModel };
  if (facts.preference === "packet") {
    return { ...base, ladder: [floor], reason: "packet_preference" };
  }
  const nativeUsable = facts.capsule !== null && !facts.nativeRejected;
  if (!nativeUsable) {
    return {
      ...base,
      ladder: [floor],
      reason: facts.capsule === null ? "no_session" : "native_rejected",
    };
  }
  if (hop) {
    return facts.adapter.continuity
      ? { ...base, ladder: ["native_moved", floor], reason: "hop_with_session" }
      : { ...base, ladder: [floor], reason: "hop_move_unsupported" };
  }
  return { ...base, ladder: ["native", floor], reason: "same_account_session" };
}

/** I/O: walk the ladder — locate, move, or build the evidence index — and return the first rung that works. */
export async function prepareCarrier(
  decision: CarrierDecision,
  io: CarrierIo,
): Promise<CarrierPrepared> {
  const { facts } = io;
  const continuity = facts.adapter.continuity;
  let moveNote: string | undefined;
  let moveCode: MoveDisposition["moveCode"];
  for (const rung of decision.ladder) {
    if (rung === "native" && facts.capsule) {
      const located = facts.adapter.resumeStore
        ? await heldSession(facts.adapter, facts.capsule, io.targetCwd, facts.targetProfile.env)
        : await locateSafe(continuity, facts.capsule, facts.sourceProfile.env);
      if (typeof located === "object" && "miss" in located) {
        moveNote = located.miss;
        moveCode = located.code;
        continue;
      }
      const capsule = located === "unverified" ? facts.capsule : located;
      if (facts.adapter.id === "claude" && located !== "unverified") {
        const target = await locateSafe(continuity, capsule, facts.targetProfile.env);
        if (target === "unverified" || "miss" in target || target.file !== capsule.file) {
          moveNote =
            typeof target === "object" && "miss" in target
              ? target.miss
              : "Claude resume resolved to a different store";
          continue;
        }
      }
      return {
        carrier: "native",
        resumeRef: {
          nativeSessionId: capsule.nativeSessionId,
          ...(capsule.file ? { path: capsule.file } : {}),
        },
        capsule,
      };
    }
    if (rung === "native_moved" && facts.capsule && continuity) {
      const source = await locateSafe(continuity, facts.capsule, facts.sourceProfile.env);
      if (source === "unverified") continue;
      if ("miss" in source) {
        moveNote = source.miss;
        continue;
      }
      const moved = await moveSafe(continuity, source, io);
      if (!moved) {
        moveNote = "move_failed";
        continue;
      }
      if (!moved.ok) {
        moveNote = moved.reason;
        moveCode = moved.code;
        continue;
      }
      const holder = {
        ...source,
        holderProfileId: facts.targetProfile.profileId,
        cwd: io.targetCwd,
      };
      // The reversible adapter already verified the exact pathname it installed.
      // Legacy adapters keep their previous locate/retire behavior.
      const located = moved.custody
        ? {
            ...holder,
            file: moved.custody.target.file,
            mtimeMs: moved.custody.target.mtimeMs,
            sidecars: moved.custody.target.sidecars,
          }
        : await locateSafe(continuity, holder, facts.targetProfile.env);
      const target = typeof located === "string" || "miss" in located ? holder : located;
      return {
        carrier: "native_moved",
        retire: moved.retire,
        ...(moved.custody ? { move: { source, custody: moved.custody } } : {}),
        resumeRef: {
          nativeSessionId: moved.resumeRef.nativeSessionId,
          ...(target.file ? { path: target.file } : {}),
        },
        capsule: target,
      };
    }
    if (rung === "packet") return { ...preparePacket(io), moveNote, moveCode };
    if (rung === "fresh") return { carrier: "fresh", moveNote, moveCode };
  }
  return {
    ...(facts.acted ? preparePacket(io) : { carrier: "fresh" as const }),
    moveNote,
    moveCode,
  };
}

function preparePacket(io: CarrierIo): {
  carrier: "packet";
  packet: EvidenceIndex;
  moveNote?: string;
} {
  const input = collectEvidenceIndexInput(io.evidence, {
    cause: io.facts.cause,
    retainedOutput:
      typeof io.retainedOutput === "function" ? io.retainedOutput() : (io.retainedOutput ?? ""),
    diffStat: io.diffStat ?? null,
    completed: io.completed,
  });
  return {
    carrier: "packet",
    packet: buildEvidenceIndex(keepCompleteRetainedOutput(input, io.retainedOutputFile)),
  };
}

/** Locate through the adapter: the refreshed capsule, "miss", or "unverified"
 * when the adapter has no `continuity` (resume by id, on the CLI's own answer). */
async function locateSafe(
  continuity: HarnessAdapter["continuity"],
  capsule: SessionCapsule,
  env: EnvMap,
): Promise<SessionCapsule | { miss: string; code?: undefined } | "unverified"> {
  if (!continuity) return "unverified";
  try {
    const found = await continuity.locate(
      { nativeSessionId: capsule.nativeSessionId, cwd: capsule.cwd },
      env,
    );
    if (!found.found) return { miss: "native session not found in its holder store" };
    return { ...capsule, file: found.file, mtimeMs: found.mtimeMs, sidecars: found.sidecars };
  } catch (e) {
    return { miss: e instanceof Error ? e.message : String(e) };
  }
}

/** The adapter's move result, or null when the adapter threw. */
async function moveSafe(
  continuity: NonNullable<HarnessAdapter["continuity"]>,
  source: SessionCapsule,
  { facts, targetCwd, runId, disposableRoot, expectedMoveSource }: CarrierIo,
): Promise<ContinuityMoveResult | null> {
  if (!source.file) return null;
  try {
    const moved = await continuity.move(
      {
        file: source.file,
        sidecars: source.sidecars,
        nativeSessionId: source.nativeSessionId,
        expectedSource: expectedMoveSource,
      },
      facts.sourceProfile.env,
      facts.targetProfile.env,
      targetCwd,
      runId,
      disposableRoot,
    );
    return moved;
  } catch {
    return null;
  }
}
