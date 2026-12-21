/** Writer evidence for Claude transfers and renewed consent on the holder. */
import { join, resolve } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { readRunEvents, terminalTypeOf } from "@claudexor/event-log";
import {
  CLAUDE_NATIVE_RESUME_OPEN as WRITER_OPEN,
  CLAUDE_NATIVE_WRITER_REAPED as WRITER_REAPED,
  RunContinuityReceipt,
  RunProcessScopeLater,
  RunProcessScopeOutcome,
  type HarnessEvent,
  type HarnessRunSpec,
  type RunEvent,
  type SessionCapsule,
} from "@claudexor/schema";
import type { AppendPacing } from "@claudexor/util";
import { awaitOpening } from "./claude-resume-opening.js";
import { readContinuationSources } from "@claudexor/workspace";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { emitClaudeWriterEvidence } from "./laneStreamEvents.js";
import { observedWriterExit, unconfirmedMoveExit } from "./moved-session.js";

/** A resume in any mode records its writer without granting move consent.
 * These are journal facts, not progress updates. */
export function claudeWriterHooks(
  emit: InRunContinuityDeps["emit"],
  attemptId: string,
  sessionId: string,
  nativeSessionId: string | null,
  holderProfileId: string | null,
  land: InRunContinuityDeps["landWriterOpening"],
  pacing?: AppendPacing,
) {
  const identity = {
    attempt_id: attemptId,
    session_id: sessionId,
    credential_profile_id: holderProfileId,
  };
  const evidence = (code: typeof WRITER_OPEN | typeof WRITER_REAPED) => ({
    code,
    native_session_id: nativeSessionId,
  });
  return {
    beforeClaudeResume: async (signal?: AbortSignal) => {
      if (pacing) {
        pacing.waiting = true;
        pacing.version++;
      }
      try {
        await awaitOpening(
          () => emitClaudeWriterEvidence(land, identity, evidence(WRITER_OPEN)),
          signal,
        );
      } finally {
        if (pacing) {
          pacing.waiting = false;
          pacing.version++;
        }
      }
    },
    movedResumeWriterGone: () => emitClaudeWriterEvidence(emit, identity, evidence(WRITER_REAPED)),
  };
}

type Writer = {
  bound: boolean;
  possible: boolean;
  exited: boolean;
  unconfirmed: boolean;
  reaped: boolean;
};

export type SettledWriter = { runDir: string; attemptId: string; launchId: string };

/** Resolve only the addressed lineage we already carry into this attempt. */
export function claudeSourceWritersGone(
  deps: InRunContinuityDeps,
  capsule: SessionCapsule,
  predecessor?: { runDir: string; runDirs: string[]; settledWriter?: SettledWriter },
): boolean {
  return checkWriters(deps, capsule.nativeSessionId, capsule.holderProfileId, {
    runDirs: predecessor?.runDirs,
    settledWriter: predecessor?.settledWriter,
    freshOrigin: predecessor?.runDir ?? deps.runDir,
  });
}

export function claudeHolderWritersGone(deps: InRunContinuityDeps, spec: HarnessRunSpec): boolean {
  return (
    !!spec.resume_session_id &&
    checkWriters(deps, spec.resume_session_id, spec.credential_profile?.profile_id ?? null, {
      opening: { runDir: deps.runDir, attemptId: deps.attemptId, launchId: spec.session_id },
    })
  );
}

function checkWriters(
  deps: InRunContinuityDeps,
  nativeSessionId: string,
  holderProfileId: string | null,
  opts: {
    runDirs?: string[];
    settledWriter?: SettledWriter;
    opening?: SettledWriter;
    freshOrigin?: string;
  },
): boolean {
  try {
    return recordedClaudeWritersGone({
      ...opts,
      runDirs: [
        deps.runDir,
        ...(opts.runDirs ?? deps.seed?.evidenceSources?.map(({ runDir }) => runDir) ?? []),
        ...(deps.priorClaudeWriterRuns?.() ?? []),
      ],
      nativeSessionId,
      holderProfileId,
    });
  } catch {
    return false; // An unreadable source cannot establish quiescence.
  }
}

const blankWriter = (): Writer => ({
  bound: false,
  possible: false,
  exited: false,
  unconfirmed: false,
  reaped: false,
});

/** Old Plan announced a native lane before harness.started but could omit the
 * requested SID and the physical launch id until later frames. Use that one
 * attempt's own profile and exit, never the preceding Ask's. */
function legacyPlanWriters(
  events: readonly RunEvent[],
  sid: string,
  holder: string | null,
  writers: Map<string, Writer>,
) {
  if (!events.some(({ type, payload }) => type === "run.created" && payload["mode"] === "plan"))
    return;
  let pending = false;
  const attempts = new Map<string, { profile?: unknown; launch?: string }>();
  for (const { type, payload } of events) {
    if (payload["harness_id"] !== "claude") continue;
    if (type === "session.continuity" && payload["kind"] === "native_resume") {
      const resume = payload["resume_session_id"];
      pending ||= typeof resume !== "string" || resume === sid;
    } else if (type === "harness.started" && pending && typeof payload["attempt_id"] === "string") {
      pending = false;
      // New Plan announces its physical id; the opening record owns its proof.
      if (typeof payload["session_id"] !== "string")
        attempts.set(payload["attempt_id"], { profile: payload["credential_profile_id"] });
    } else if (type === "harness.event" && typeof payload["attempt_id"] === "string") {
      const attempt = attempts.get(payload["attempt_id"]);
      if (attempt && typeof payload["session_id"] === "string") {
        attempt.launch ??= payload["session_id"];
        if (attempt.launch === payload["session_id"])
          attempt.profile ??= payload["credential_profile_id"];
      }
    }
  }
  for (const [attempt, { profile, launch }] of attempts) {
    if (profile != null && profile !== holder) continue;
    const key = JSON.stringify([attempt, launch ?? null]);
    const writer = writers.get(key) ?? blankWriter();
    writer.possible = true;
    writers.set(key, writer);
  }
  if (pending) writers.set("unmatched legacy Plan resume", { ...blankWriter(), possible: true });
}

/** Each physical launch is a separate obligation, even without a vendor init. */
function journalWriters(events: readonly RunEvent[], sid: string, holder: string | null) {
  const writers = new Map<string, Writer>();
  const latestNative = new Map<string, string>();
  let createdHere: boolean | undefined;
  for (const { type, payload, run_id: runId } of events) {
    if (payload["harness_id"] !== "claude") continue;
    if (type !== "harness.event" && type !== "harness.started" && type !== "run.continuity")
      continue;
    const session = payload["session_id"];
    const attempt = payload["attempt_id"];
    if (typeof session !== "string" || !session || typeof attempt !== "string") continue;
    const key = JSON.stringify([attempt, session]);
    let writer = writers.get(key);
    if (!writer) {
      writer = blankWriter();
      writers.set(key, writer);
    }
    if (payload["resume_session_id"] === sid) createdHere ??= false;
    if (type === "run.continuity") {
      const receipt = RunContinuityReceipt.safeParse(payload["receipt"]).data;
      if (
        receipt?.to.profileId !== holder ||
        (receipt.carrier !== "native" && receipt.carrier !== "native_moved")
      )
        continue;
      const resumeId = payload["resume_session_id"];
      if (typeof resumeId === "string") writer.bound ||= resumeId === sid;
      else {
        // Legacy receipts name the physical try and the carrier but omit the
        // requested SID. Within one attempt the preceding init can identify it;
        // an absent or ancestral binding cannot rule a matching writer out.
        const latest = latestNative.get(attempt);
        writer.possible ||=
          receipt.from.runId !== runId ||
          receipt.identityCheck.startsWith("mismatch") ||
          latest === undefined ||
          latest === sid;
      }
      continue;
    }
    const kind = payload["type"];
    const frame = payload["payload"] as HarnessEvent["payload"];
    const profile = payload["credential_profile_id"];
    const native = frame?.["native_session_id"];
    if (
      native === sid &&
      (kind === "started" || (kind === "status" && frame?.["code"] === WRITER_OPEN))
    )
      createdHere ??= kind === "started" && payload["resume_session_id"] === null;
    if (profile === undefined || profile === holder) {
      if (kind === "started" && typeof native === "string" && native)
        latestNative.set(attempt, native);
      writer.bound ||=
        ((kind === "started" || (kind === "status" && frame?.["code"] === WRITER_OPEN)) &&
          native === sid) ||
        payload["resume_session_id"] === sid ||
        frame?.["resume_session_id"] === sid;
    }
    if (kind === "status" && frame?.["code"] === WRITER_REAPED) writer.reaped = true;
    if (kind === "completed") {
      writer.exited ||= observedWriterExit({ type: "completed", payload: frame });
      writer.unconfirmed ||= unconfirmedMoveExit({ type: "completed", payload: frame });
    }
  }
  legacyPlanWriters(events, sid, holder, writers);
  return { writers, createdHere };
}

/** Walk retained predecessor addresses as well as current command lineage. A
 * deleted command row cannot turn the surviving tail into the whole chain. */
export function recordedClaudeWritersGone(input: {
  runDirs: readonly string[];
  nativeSessionId: string;
  holderProfileId: string | null;
  settledWriter?: SettledWriter;
  opening?: SettledWriter;
  freshOrigin?: string;
}): boolean {
  const { nativeSessionId, holderProfileId, settledWriter, opening } = input;
  const freshOrigin = input.freshOrigin && resolve(input.freshOrigin);
  let bound = false;
  let fresh = false;
  let earlierBinding = false;
  let lineageMissing = false;
  const pending = new Set(input.runDirs.map((dir) => resolve(dir)));
  const seen = new Map<string, string>();
  const linked = new Map<string, string>();
  const required = new Set<string>();
  const inspected = new Set<string>();
  for (const runDir of pending) {
    const { events, malformed } = readRunEvents(join(runDir, "events.jsonl"));
    const runId = events[0]?.run_id;
    if (malformed || !runId || events.some((event) => event.run_id !== runId)) {
      if (runDir === resolve(input.runDirs[0]!)) return false;
      lineageMissing = true;
      continue;
    }
    seen.set(runDir, runId);
    inspected.add(runId);
    try {
      for (const ref of readContinuationSources(runDir, { strict: true })) {
        const dir = resolve(ref.runDir);
        if (linked.has(dir) && linked.get(dir) !== ref.runId) return false;
        linked.set(dir, ref.runId);
        pending.add(dir);
      }
    } catch {
      lineageMissing = true;
    }
    for (const { type, payload } of events) {
      if (type === "run.created" && Array.isArray(payload["unresolved_continuation_ancestors"])) {
        for (const id of payload["unresolved_continuation_ancestors"])
          if (typeof id === "string") required.add(id);
      } else if (type === "run.continuity") {
        const receipt = RunContinuityReceipt.safeParse(payload["receipt"]).data;
        if (receipt) required.add(receipt.from.runId);
      }
    }
    const { writers, createdHere } = journalWriters(events, nativeSessionId, holderProfileId);
    // The current opening belongs to the invocation doing the check, before it spawns.
    if (opening && resolve(opening.runDir) === runDir)
      writers.delete(JSON.stringify([opening.attemptId, opening.launchId]));
    if (settledWriter && resolve(settledWriter.runDir) === runDir) {
      const key = JSON.stringify([settledWriter.attemptId, settledWriter.launchId]);
      const writer = writers.get(key);
      if (writer) writer.reaped = true;
    }
    const localBound = [...writers.values()].some((writer) => writer.bound);
    bound ||= localBound;
    if (runDir === freshOrigin) fresh = createdHere === true;
    else earlierBinding ||= createdHere !== undefined || localBound;
    if (
      [...writers.values()].some(
        (w) => (w.bound || w.possible) && !w.reaped && (!w.exited || w.unconfirmed),
      ) &&
      // No completed run-scope proof can close an opening in a torn-off run.
      (!events.some((event) => terminalTypeOf(event.type)) || !completeScope(runDir))
    )
      return false;
  }
  if ([...linked].some(([dir, id]) => seen.has(dir) && seen.get(dir) !== id)) return false;
  // Still check every readable launch. A recorded fresh init can only rule
  // out writers in gaps if no earlier journal binds this native conversation.
  return (
    bound &&
    ((fresh && !earlierBinding) ||
      (!lineageMissing && [...required].every((id) => inspected.has(id))))
  );
}

function completeScope(runDir: string): boolean {
  const store = new ArtifactStore(runDir, { claudexorDir: runDir });
  const primary = RunProcessScopeOutcome.safeParse(
    store.readYaml(join(runDir, "final", "process_scope.yaml")),
  ).data;
  const later = RunProcessScopeLater.safeParse(
    store.readYaml(join(runDir, "final", "process_scope_later.yaml")),
  ).data;
  return [primary, later?.outcome].some(
    (scope) => scope?.settled && !scope.incomplete && scope.completeness === "complete",
  );
}
