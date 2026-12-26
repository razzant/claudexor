import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { SHORT_ID_LENGTH } from "@claudexor/util";
import type { CatalogInputLimit, HarnessInputLimit, HarnessRunSpec } from "@claudexor/schema";
import type { ContinuityAnchor, ContinuityResult } from "./continuity.js";

const EARLIER_FILES =
  "Files attached to earlier turns are not attached again; only this text record of those turns is.";

export function threadContextPointer(path: string): string {
  return `Earlier conversation context for this thread is at: ${path} — read it before answering. ${EARLIER_FILES}`;
}

/** A turn's thread record (INV-137): a pointer line that follows the question, or
 * a record that leads it. */
export interface TurnContinuity {
  pointerLine: string | null;
  lead?: string;
  /** What was disclosed of the thread's earlier turns with this prompt; it is `degraded` when
   * the prompt itself got no record of them. */
  told?: ContinuityResult["disclosure"];
  /** The prompt carries every earlier turn; a resumed session is told only those it missed. */
  whole?: boolean;
  /** The workspace as it was read for this record; a later try is told the same. */
  anchor?: ContinuityAnchor | null;
  /** The last record could not be built or written: the turn runs without it, and that is
   * disclosed. */
  degraded?: true;
  /** Why; only the run's own log shows it. */
  reason?: string;
}

/** A prompt and the thread record inside it, kept apart: a try on another lane, or in a new
 * session over recorded work, is given its own record in place of the first one, never both. */
export interface ThreadFraming {
  /** What the active prompt was given: the first try's record, then the one of the last try that
   * was told the thread again. Null outside a thread. */
  record: TurnContinuity | null;
  promptWith(record: TurnContinuity | null): string;
}

/** The thread's continuation packet for this turn (INV-137): a pointer to its file,
 * or, on a route whose process reads no path (`git_patch_envelope`, the raw API),
 * the packet's byte-bounded inline copy (`ContinuityResult.inlineMarkdown`) in the
 * prompt itself, BEFORE the question it ends by naming, so the question is the
 * last thing read. Only this turn's own attachments ride along: an earlier turn's
 * files are known only through its text record. */
export function threadContinuity(
  path: string,
  inlineMarkdown: string | null,
  route: { implementationTransport?: string } | undefined,
): TurnContinuity {
  if (inlineMarkdown === null || route?.implementationTransport !== "git_patch_envelope")
    return { pointerLine: threadContextPointer(path) };
  return {
    pointerLine: null,
    lead: [
      `Earlier conversation context for this thread follows. ${EARLIER_FILES}`,
      inlineMarkdown.trim(),
      "## The question to answer now",
    ].join("\n\n"),
  };
}

/** An attempt's packet file in its run's `context/`. Attempts can run at the same time, each
 * on a lane that knows a different part of the thread, so no two share a file. A run's first
 * one, an ordinary Ask's only one, has the plain name. */
export function threadPacketPath(contextDir: string, attemptId: string): string {
  const name = /^[ap]01$/.test(attemptId) ? "THREAD.md" : `THREAD-${attemptId}.md`;
  return join(contextDir, name);
}

/** Write the attempt's packet, when its lane needs one, to its own file and frame it. */
export async function deliverThreadPacket(
  store: ArtifactStore,
  contextDir: string,
  attemptId: string,
  { packetMarkdown, inlineMarkdown }: ContinuityResult,
  route: Parameters<typeof threadContinuity>[2],
  path = threadPacketPath(contextDir, attemptId),
): Promise<TurnContinuity> {
  if (!packetMarkdown) return { pointerLine: null };
  await store.writeTextAsync(path, packetMarkdown);
  return threadContinuity(path, inlineMarkdown, route);
}

/** The question, after the record that leads it when there is one. */
export function ledBy(continuity: TurnContinuity | null | undefined, prompt: string): string {
  return continuity?.lead ? `${continuity.lead}\n\n${prompt}` : prompt;
}

/** A turn's prompt: its record (leading, or a pointer after it) and other pointers. */
export function turnPrompt(
  continuity: TurnContinuity | null | undefined,
  prompt: string,
  ...pointers: (string | null | undefined)[]
): string {
  return promptWithPointers(ledBy(continuity, prompt), continuity?.pointerLine, ...pointers);
}

export function promptWithPointers(
  prompt: string,
  ...pointers: (string | null | undefined)[]
): string {
  return [prompt, ...pointers].filter((part): part is string => Boolean(part)).join("\n\n");
}

/** Pure projection over the real path/id/prompt producers; creates no run or directory. */
export function catalogInputLimits(limits: readonly HarnessInputLimit[]): CatalogInputLimit[] {
  const paths = new ArtifactStore("/nonexistent-claudexor-project").runPaths(
    `run-${"0".repeat(SHORT_ID_LENGTH)}`,
  );
  const framed = promptWithPointers(
    "x",
    threadContextPointer(threadPacketPath(paths.contextDir, "a01")),
  );
  const engineOverheadMax = Array.from(framed).length - 1;
  return limits.map((limit) => ({
    ...limit,
    askPromptBudget: { shape: "ordinary_initial_attempt", engineOverheadMax },
  }));
}

/** WorkReport guidance stays in instructions, outside native turn-text capacity. */
export function applyWorkEnvelope(
  spec: HarnessRunSpec,
  workEnvelope: import("./workReportEnvelope.js").ResolvedWorkReportEnvelope,
): import("./workReportEnvelope.js").WorkReportEnvelopeMode {
  if (workEnvelope.outputSchema !== undefined) spec.output_schema = workEnvelope.outputSchema;
  const instruction = workEnvelope.mode.instruction;
  if (instruction) {
    spec.instructions =
      spec.instructions && spec.instructions.trim()
        ? `${spec.instructions}\n\n${instruction}`
        : instruction;
  }
  return workEnvelope.mode;
}
