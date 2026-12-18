/** Writer evidence for a Claude transfer, read only when selecting native_moved. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { readRunEvents } from "@claudexor/event-log";
import {
  RunProcessScopeLater,
  RunProcessScopeOutcome,
  type HarnessEvent,
  type SessionCapsule,
} from "@claudexor/schema";
import { readContinuationSources } from "@claudexor/workspace";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import { observedWriterExit, unconfirmedMoveExit } from "./moved-session.js";

const WRITER_OPEN = "claude_native_resume_open";
const WRITER_REAPED = "claude_native_writer_reaped";

/** Plan can also write an existing transcript on its own profile. These
 * invocation hooks record its writer without granting any move consent. */
export function claudeWriterHooks(
  emit: InRunContinuityDeps["emit"],
  attemptId: string,
  sessionId: string,
  nativeSessionId: string | null,
  holderProfileId: string | null,
) {
  const evidence = (code: string) =>
    emit("harness.event", {
      harness_id: "claude",
      attempt_id: attemptId,
      session_id: sessionId,
      credential_profile_id: holderProfileId,
      type: "status",
      payload: { code, native_session_id: nativeSessionId },
    });
  return {
    beforeClaudeResume: () => evidence(WRITER_OPEN),
    movedResumeWriterGone: () => evidence(WRITER_REAPED),
  };
}

type Writer = { exited: boolean; unconfirmed: boolean; reaped: boolean };

export type SettledWriter = { runDir: string; attemptId: string; launchId: string };

/** Resolve only the addressed lineage we already carry into this attempt. */
export function claudeSourceWritersGone(
  deps: InRunContinuityDeps,
  capsule: SessionCapsule,
  predecessor?: { runDirs: string[]; settledWriter?: SettledWriter; expired?: readonly string[] },
): boolean {
  if (deps.seed?.expiredWriterSources || predecessor?.expired?.length) return false;
  try {
    const runDirs = predecessor?.runDirs ?? [
      deps.runDir,
      ...readContinuationSources(deps.runDir, { strict: true }).map(({ runDir }) => runDir),
      ...(deps.seed?.evidenceSources?.map(({ runDir }) => runDir) ?? []),
    ];
    return recordedClaudeWritersGone({
      runDirs: [...runDirs, ...(deps.priorClaudeWriterRuns?.() ?? [])],
      nativeSessionId: capsule.nativeSessionId,
      holderProfileId: capsule.holderProfileId,
      settledWriter: predecessor?.settledWriter,
    });
  } catch {
    return false; // An unreadable source cannot establish quiescence.
  }
}

/** A proof only closes its physical launch; a later one can use the same SID. */
export function recordedClaudeWritersGone(input: {
  runDirs: readonly string[];
  nativeSessionId: string;
  holderProfileId: string | null;
  settledWriter?: SettledWriter;
}): boolean {
  const { nativeSessionId, holderProfileId, settledWriter } = input;
  let bound = false;
  for (const runDir of new Set(input.runDirs)) {
    const path = join(runDir, "events.jsonl");
    if (!existsSync(path)) return false;
    const { events, malformed } = readRunEvents(path);
    if (malformed || !events.length) return false;
    const writers = new Map<string, Writer>();
    for (const { type, payload } of events) {
      if (type !== "harness.event" || payload["harness_id"] !== "claude") continue;
      const session = payload["session_id"];
      const attempt = payload["attempt_id"];
      if (typeof session !== "string" || !session || typeof attempt !== "string") continue;
      const key = JSON.stringify([attempt, session]);
      const kind = payload["type"];
      const frame = payload["payload"] as HarnessEvent["payload"];
      const profile = payload["credential_profile_id"];
      if (
        (kind === "started" || (kind === "status" && frame?.["code"] === WRITER_OPEN)) &&
        frame?.["native_session_id"] === nativeSessionId &&
        // Older stream frames did not retain the profile; do not discard a possible writer.
        (profile === undefined || profile === holderProfileId)
      ) {
        if (!writers.has(key))
          writers.set(key, { exited: false, unconfirmed: false, reaped: false });
      }
      const writer = writers.get(key);
      if (!writer) continue;
      if (kind === "status" && frame?.["code"] === WRITER_REAPED) writer.reaped = true;
      if (kind === "completed") {
        writer.exited ||= observedWriterExit({ type: "completed", payload: frame });
        writer.unconfirmed ||= unconfirmedMoveExit({ type: "completed", payload: frame });
      }
    }
    if (settledWriter?.runDir === runDir) {
      const key = JSON.stringify([settledWriter.attemptId, settledWriter.launchId]);
      const writer = writers.get(key);
      if (writer) writer.reaped = true;
    }
    bound ||= writers.size > 0;
    if (
      [...writers.values()].some(
        ({ exited, unconfirmed, reaped }) => !reaped && (!exited || unconfirmed),
      ) &&
      !completeScope(runDir)
    )
      return false;
  }
  return bound;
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
