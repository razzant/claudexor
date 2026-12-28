/**
 * What the next process of a run is told of the questions its agents asked the
 * user before (INV-137). A new session knows none of them, and a native one may
 * lack an answer that was accepted just before its process ended. Attempts that
 * work at the same time are told nothing of each other's.
 */
import { join } from "node:path";
import type { HarnessRunSpec } from "@claudexor/schema";
import { EVIDENCE_SECTION_BUDGET_BYTES, uncoveredWorkSection } from "./continuation-evidence.js";
import { unacceptedMoveWork, uncoveredWork, unheardAnswers } from "./continuation-evidence-io.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import type { PlannerAttemptArgs } from "./plannerAttempt.js";

interface SourceRun {
  runDir: string;
  runId: string;
  attempts: readonly string[];
  uncovered: readonly string[];
  resumedFrom: { runId: string } | null;
}

/** A native successor may itself have stopped before starting. Follow its
 * recorded source through those links until a run actually held the session.
 * A newer link with no carrier can also have asked a question before failing. */
export async function outsideSession(
  chain: readonly SourceRun[],
  run: SourceRun,
  session: string,
  harness: string,
  hasUncertainInput = false,
): Promise<string> {
  const { runDir, uncovered } = run;
  const attempts = new Set(run.attempts);
  const held = run.attempts.filter((id) => !uncovered.includes(id));
  const work = uncoveredWork(runDir, uncovered, held);
  const withMessages = work.steering.length > 0 || hasUncertainInput;
  const answers: string[] = [];
  let remaining = EVIDENCE_SECTION_BUDGET_BYTES;
  let source = run.runId;
  for (const link of chain) {
    const note = await unheardAnswers(link.runDir, { session, harness, withMessages });
    if (note) {
      remaining -= Buffer.byteLength(note) + 2;
      if (remaining < 0 && answers.length) {
        answers.unshift(`Earlier replies omitted. See ${join(link.runDir, "events.jsonl")}.`);
        break;
      }
      answers.unshift(note);
    }
    if (link.runId !== source) continue;
    if (!link.resumedFrom) break;
    source = link.resumedFrom.runId;
  }
  return [
    unacceptedMoveWork(runDir, attempts),
    uncoveredWorkSection(work, answers.length > 0),
    ...answers,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const endingWith = (prompt: string, note: string) => (note ? `${prompt}\n\n${note}` : prompt);

/** The prompt of a step that follows every attempt of its run so far, in a session of its own. */
export async function afterAttempts(runDir: string, prompt: string): Promise<string> {
  return endingWith(prompt, await unheardAnswers(runDir));
}

/** Council drafts are independent. A merge can resume the session of one of the drafters. */
export async function plannerPrompt(
  { input, intent, paths, promptBody, routed }: PlannerAttemptArgs,
  session?: string | null,
): Promise<string> {
  if (input.council && intent === "plan") return promptBody;
  const note = await unheardAnswers(paths.root, { session, harness: routed.adapter.id });
  return endingWith(promptBody, note);
}

/**
 * Tell an attempt what the `earlier` ones of its run asked the user. The note is
 * part of its first prompt, so whatever later sends that prompt again, with
 * another thread record or an evidence index, carries it too.
 */
export async function tellEarlierAnswers(
  deps: InRunContinuityDeps,
  spec: HarnessRunSpec,
): Promise<{ deps: InRunContinuityDeps; spec: HarnessRunSpec }> {
  const { runDir, earlier, framing } = deps;
  if (!earlier) return { deps, spec };
  const attempts = earlier === "all" ? undefined : new Set(earlier);
  // A later packet opens a fresh session even if this try resumes one. It
  // needs the earlier exchanges that this session could omit.
  const all = await unheardAnswers(runDir, { attempts });
  if (!all) return { deps, spec };
  const session = spec.resume_session_id;
  const note = session
    ? await unheardAnswers(runDir, { attempts, session, harness: deps.adapter.id })
    : all;
  if (framing) {
    const { promptWith } = framing;
    framing.promptWith = (record) => endingWith(promptWith(record), all);
  }
  return {
    deps: { ...deps, firstPrompt: endingWith(deps.firstPrompt, all) },
    spec: { ...spec, prompt: endingWith(spec.prompt, note) },
  };
}

/** What the carrier of an attempt's next try does not hold of the `carried` attempts of this run:
 * the work of a Claude transfer that was not accepted and, for a `resumed` native session, the
 * answers it may lack. An evidence index has the answers itself. */
export async function outsideCarrier(
  { adapter, runDir }: InRunContinuityDeps,
  carried: ReadonlySet<string>,
  resumed: string | null,
  hasUncertainInput = false,
): Promise<string> {
  return [
    adapter.id === "claude" ? unacceptedMoveWork(runDir, carried) : "",
    resumed
      ? await unheardAnswers(runDir, {
          attempts: carried,
          session: resumed,
          harness: adapter.id,
          withMessages: hasUncertainInput,
        })
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The note each attempt's prompt ends with since it was last sent again. */
const replayNotes = new WeakMap<InRunContinuityDeps, string>();

/**
 * The spec that sends an attempt's prompt again after a try that did no work. A
 * question is not work, so that try may have asked one: the answers its successor
 * may lack follow the prompt, in place of the ones the last replay told.
 */
export async function replayed(
  deps: InRunContinuityDeps,
  next: HarnessRunSpec,
): Promise<HarnessRunSpec> {
  const attempts = new Set([deps.attemptId]);
  const session = next.resume_session_id;
  const note = await unheardAnswers(deps.runDir, {
    attempts,
    session,
    harness: session ? deps.adapter.id : undefined,
  });
  const told = replayNotes.get(deps);
  if (!note && !told) return next;
  const last = endingWith("", told ?? "");
  const prompt =
    last && next.prompt.endsWith(last) ? next.prompt.slice(0, -last.length) : next.prompt;
  replayNotes.set(deps, note);
  return { ...next, prompt: endingWith(prompt, note) };
}
