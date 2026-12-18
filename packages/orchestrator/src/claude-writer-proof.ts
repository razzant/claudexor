/** Writer evidence for a Claude transfer, read only when selecting native_moved. */
import { join, resolve } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { readRunEvents, terminalTypeOf } from "@claudexor/event-log";
import {
  RunContinuityReceipt,
  RunProcessScopeLater,
  RunProcessScopeOutcome,
  type HarnessEvent,
  type RunEvent,
  type SessionCapsule,
} from "@claudexor/schema";
import { readContinuationSources } from "@claudexor/workspace";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { observedWriterExit, unconfirmedMoveExit } from "./moved-session.js";

const WRITER_OPEN = "claude_native_resume_open";
const WRITER_REAPED = "claude_native_writer_reaped";

/** A resume in any mode records its writer without granting move consent.
 * These are journal facts, not progress updates. */
export function claudeWriterHooks(
  emit: InRunContinuityDeps["emit"],
  attemptId: string,
  sessionId: string,
  nativeSessionId: string | null,
  holderProfileId: string | null,
  land: InRunContinuityDeps["landWriterOpening"],
) {
  const evidence = (code: string) => ({
    harness_id: "claude",
    attempt_id: attemptId,
    session_id: sessionId,
    credential_profile_id: holderProfileId,
    type: "status",
    payload: { code, native_session_id: nativeSessionId },
  });
  return {
    beforeClaudeResume: async () => {
      if (!land) throw new Error("Claude native resume has no run journal to record its writer");
      await land("harness.event", evidence(WRITER_OPEN), false);
    },
    movedResumeWriterGone: () => emit("harness.event", evidence(WRITER_REAPED), false),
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
  predecessor?: { runDirs: string[]; settledWriter?: SettledWriter; expired?: readonly string[] },
): boolean {
  if (deps.seed?.expiredWriterSources || predecessor?.expired?.length) return false;
  try {
    return recordedClaudeWritersGone({
      runDirs: [
        deps.runDir,
        ...(predecessor?.runDirs ?? deps.seed?.evidenceSources?.map(({ runDir }) => runDir) ?? []),
        ...(deps.priorClaudeWriterRuns?.() ?? []),
      ],
      nativeSessionId: capsule.nativeSessionId,
      holderProfileId: capsule.holderProfileId,
      settledWriter: predecessor?.settledWriter,
    });
  } catch {
    return false; // An unreadable source cannot establish quiescence.
  }
}

/** Each physical launch is a separate obligation, even without a vendor init. */
function journalWriters(
  events: readonly RunEvent[],
  sid: string,
  holder: string | null,
): Map<string, Writer> {
  const writers = new Map<string, Writer>();
  const latestNative = new Map<string, string>();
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
      writer = { bound: false, possible: false, exited: false, unconfirmed: false, reaped: false };
      writers.set(key, writer);
    }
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
    if (profile === undefined || profile === holder) {
      const native = frame?.["native_session_id"];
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
  return writers;
}

/** Walk retained predecessor addresses as well as current command lineage. A
 * deleted command row cannot turn the surviving tail into the whole chain. */
export function recordedClaudeWritersGone(input: {
  runDirs: readonly string[];
  nativeSessionId: string;
  holderProfileId: string | null;
  settledWriter?: SettledWriter;
}): boolean {
  const { nativeSessionId, holderProfileId, settledWriter } = input;
  let bound = false;
  const pending = new Set(input.runDirs.map((dir) => resolve(dir)));
  const seen = new Map<string, string>();
  const linked = new Map<string, string>();
  const required = new Set<string>();
  const inspected = new Set<string>();
  for (const runDir of pending) {
    const { events, malformed } = readRunEvents(join(runDir, "events.jsonl"));
    const runId = events[0]?.run_id;
    if (malformed || !runId || events.some((event) => event.run_id !== runId)) return false;
    seen.set(runDir, runId);
    inspected.add(runId);
    for (const ref of readContinuationSources(runDir, { strict: true })) {
      const dir = resolve(ref.runDir);
      if (linked.has(dir) && linked.get(dir) !== ref.runId) return false;
      linked.set(dir, ref.runId);
      pending.add(dir);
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
    const writers = journalWriters(events, nativeSessionId, holderProfileId);
    if (settledWriter && resolve(settledWriter.runDir) === runDir) {
      const key = JSON.stringify([settledWriter.attemptId, settledWriter.launchId]);
      const writer = writers.get(key);
      if (writer) writer.reaped = true;
    }
    for (const writer of writers.values()) bound ||= writer.bound;
    if (
      [...writers.values()].some(
        (w) => (w.bound || w.possible) && !w.reaped && (!w.exited || w.unconfirmed),
      ) &&
      // No completed run-scope proof can close an opening in a torn-off run.
      (!events.some((event) => terminalTypeOf(event.type)) || !completeScope(runDir))
    )
      return false;
  }
  return (
    bound &&
    [...linked].every(([dir, id]) => seen.get(dir) === id) &&
    [...required].every((id) => inspected.has(id))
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
