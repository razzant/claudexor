/**
 * Evidence-index packet builder — PURE (A10).
 *
 * When no native carrier exists (the vendor refused the moved session, the
 * adapter cannot move, the mind asked for a re-brief), the successor is a
 * FRESH vendor session re-grounded by an EVIDENCE INDEX: the original work
 * order, admitted steering (live messages) with their delivery status, the
 * questions the agent asked the user with the answers, the retained assistant
 * output, a tool-call index (name, completed / unconfirmed command / unresolved),
 * the diff stat and absolute paths to the predecessor's event log and attempt
 * artifacts readable from the new environment. Bounded inline with honest
 * truncation (`summarized` is true also when a single section was cut). No
 * second summarizer, no recap model call.
 *
 * This is NOT the thread continuation packet (`continuity.ts`
 * `buildContinuation`, INV-137): thread turns and the D-16d context-exhaustion
 * continuation keep that packet; the evidence index serves in-run packet hops
 * and `continueFrom`.
 */
import { commandOutcomeLabel, type ResumableCause } from "@claudexor/schema";
import { bytePreview, wholeCharPrefix } from "@claudexor/util";
import {
  exchangeHeading,
  exchangeList,
  INPUT_EVENT_ORDER,
  type RunExchanges,
} from "./run-exchanges.js";

/** Admitted steering message of the predecessor (POST /v2/runs/:id/messages). */
export interface EvidenceSteering {
  text: string;
  /** confirmed: the vendor echoed it into its history; uncertain: it may not have been delivered. */
  delivery: "confirmed" | "uncertain";
  /** Where this message was admitted. A delivery receipt alone cannot date the admission. */
  admission?: { run: string; seq: number };
}

export function admissionLabel(at: NonNullable<EvidenceSteering["admission"]>): string {
  return `[${at.run}, admission event ${at.seq}]`;
}

/** Where the I/O collector reads the predecessor's evidence. */
export interface EvidenceIndexSources {
  runDir: string;
  attemptId: string;
  /** Serial attempts of this run whose evidence the source carries, in order
   * (default: `attemptId`); each keeps its own tool-result pairing boundary. */
  attemptIds?: readonly string[];
  workOrder: string;
  /** The complete chain work order file (`context/work-order.md`), when one exists. */
  workOrderPath?: string | null;
  /** The prompt carries the whole work order itself (a route that cannot read files). */
  workOrderInPrompt?: boolean;
  steering: EvidenceSteering[];
  /** Its work was, or may have been, done in another folder than the one that continues it. */
  otherFolder?: boolean;
  /** Earlier runs, oldest first; each keeps its own tool-result pairing boundary. */
  predecessors?: readonly PredecessorEvidenceSource[];
}

export type PredecessorEvidenceSource = Omit<EvidenceIndexSources, "predecessors"> & {
  retainedOutput: string;
  diffStat: string | null;
};

export interface EvidenceToolCall {
  name: string;
  target: string | null;
  /** True only when a result or a typed completion was recorded for it. */
  resolved: boolean;
  /** A recorded non-ok outcome of that result or completion (completed is not success). */
  outcome?: "error" | "cancelled" | "denied";
  /** The result's stored `command_outcome` (#450), when it reported one, or
   * the later refinement of it (#546). */
  commandOutcome?: unknown;
  /** An untyped edit frame repeated: the repeat may be its completion or another start. */
  unconfirmed?: true;
  /** The attempt that recorded it, when the evidence spans several attempts of one run. */
  attempt?: string;
}

/** Fully-resolved inputs of the pure builder (the collector reads them from the run dir). */
export interface EvidenceIndexInput {
  cause: ResumableCause;
  completed?: boolean;
  otherFolder?: boolean;
  workOrder: string;
  workOrderPath?: string | null;
  workOrderInPrompt?: boolean;
  steering: EvidenceSteering[];
  /** What the agents asked the user, by run, oldest first. */
  questions?: readonly RunExchanges[];
  /** The retained assistant output (`final/retained-output.md` or the attempt's answer), "" when none. */
  retainedOutput: string;
  toolCalls: EvidenceToolCall[];
  /** `git diff --stat`-style file list of the predecessor's tree, null when unknown. */
  diffStat: string | null;
  /** Absolute paths readable from the new environment; null when absent. `retainedOutput`
   * is a finished source's own final/retained-output.md. */
  artifacts: {
    eventsLog: string | null;
    attemptDir: string | null;
    patch: string | null;
    retainedOutput?: string | null;
  };
  /** A file holding exactly `retainedOutput`, the whole text its section bounds. */
  completeRetainedOutput?: string | null;
  predecessorArtifacts?: EvidenceIndexInput["artifacts"][];
}

export interface EvidenceIndex {
  /** The packet body delivered to the successor (bounded). */
  markdown: string;
  /** True when any section was truncated or collapsed. */
  summarized: boolean;
  toolCalls: number;
  unresolvedToolCalls: number;
  bytes: number;
}

/** Per-section verbatim budget. */
export const EVIDENCE_SECTION_BUDGET_BYTES = 8 * 1024;
/** Whole-index budget; the tool index collapses to counts past it. */
export const EVIDENCE_TOTAL_BUDGET_BYTES = 24 * 1024;
/** Tool rows kept verbatim before the index collapses to counts. */
export const EVIDENCE_TOOL_ROWS = 60;

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Truncate to at most `maxBytes` UTF-8 bytes on a safe char boundary. */
function bound(text: string, maxBytes: number): { text: string; cut: boolean } {
  if (bytes(text) <= maxBytes) return { text, cut: false };
  const marker = "\n…[truncated]";
  return { text: bytePreview(text, Math.max(0, maxBytes - bytes(marker)), marker), cut: true };
}

const CAUSE_LINE: Record<ResumableCause, string> = {
  vendor_limit: "a usage limit on its account",
  pool_exhausted: "every account's usage limit",
  pinned_limit: "the pinned account's usage limit",
  transport: "an error without a typed cause",
  permission_denied: "a native tool permission refusal",
  context_exhausted: "context exhaustion",
  turn_limit: "the max-turns limit",
  wall_clock: "the wall-clock deadline",
  cancelled: "a cancel",
  host_restart: "a host restart",
  input_required: "a request for input",
  other: "an interruption",
};

/** Said by both packets, this index and the thread's (`continuity.ts`). */
export const OTHER_FOLDER_LINE =
  "Recorded work may have been done in another folder: work in the current one, and check which of the recorded changes are present in it.";

/** The questions of each run, within the section budget: the newest runs keep theirs, and the
 * logs of the others are among the paths the index ends with. */
function questionsSection(runs: readonly RunExchanges[], withMessages: boolean) {
  const shown: string[] = [];
  let left = EVIDENCE_SECTION_BUDGET_BYTES;
  let cut = false;
  for (const run of runs.toReversed()) {
    const list = exchangeList(run, withMessages);
    const name = withMessages || runs.length > 1 ? exchangeHeading(run) : "";
    left -= bytes(name + list.text);
    if (left < 0 && shown.length > 0) break;
    shown.unshift(name + list.text);
    cut ||= list.cut;
  }
  const older = runs.length - shown.length;
  if (older > 0)
    shown.unshift(
      `[${older} older run(s) asked questions as well; their event logs are listed below.]`,
    );
  return { text: shown.join("\n\n"), cut: cut || older > 0 };
}

/** Pure: render the bounded evidence index for a packet carrier. */
export function buildEvidenceIndex(input: EvidenceIndexInput): EvidenceIndex {
  let summarized = false;
  const section = (text: string): string => {
    const b = bound(text, EVIDENCE_SECTION_BUDGET_BYTES);
    summarized ||= b.cut;
    return b.text;
  };
  const unresolved = input.toolCalls.filter((call) => !call.resolved);
  const unconfirmed = unresolved.filter((call) => call.unconfirmed).length;
  const workOrder = input.workOrder;
  const shownWorkOrder = bound(workOrder, EVIDENCE_SECTION_BUDGET_BYTES);
  summarized ||= shownWorkOrder.cut;
  const parts: string[] = [
    input.completed
      ? "# Evidence index of the previous work"
      : "# Evidence index of the interrupted work",
    "",
    input.completed
      ? `This index records the completed predecessor's work order, messages and actions. ${input.otherFolder ? OTHER_FOLDER_LINE : "Check the current workspace before relying on its changes."}`
      : `The previous process stopped (${CAUSE_LINE[input.cause]}) before finishing. This index is mechanical evidence of what it was asked, told and did; it is not a summary. ${input.otherFolder ? OTHER_FOLDER_LINE : "The workspace is as it was left."}`,
    "",
    "## Original work order",
    "",
    shownWorkOrder.text || "(empty)",
    ...(shownWorkOrder.cut
      ? [
          `[Work order truncated to the ${EVIDENCE_SECTION_BUDGET_BYTES}-byte section budget; the whole work order is ${bytes(workOrder)} bytes.${input.workOrderInPrompt ? " It is given in full above." : input.workOrderPath ? ` It is complete in the file ${input.workOrderPath}.` : ""}]`,
        ]
      : []),
    "",
  ];
  // Several long steering messages can exhaust the whole prose budget.
  // Reserve the bounded clarification section before those messages.
  if (input.questions?.length) {
    const withMessages = input.steering.length > 0;
    const questions = questionsSection(input.questions, withMessages);
    summarized ||= questions.cut;
    parts.push("## Questions it asked the user", "");
    if (withMessages) parts.push(INPUT_EVENT_ORDER, "");
    parts.push(questions.text, "");
  }
  if (input.steering.length > 0) {
    parts.push("## Messages sent while it ran", "");
    for (const [index, message] of input.steering.entries()) {
      const delivery =
        message.delivery === "confirmed"
          ? "delivered"
          : "delivery uncertain — reconcile against the work, do not replay blindly";
      const at = input.questions?.length && message.admission;
      const when = at ? ` ${admissionLabel(at)}` : "";
      parts.push(`### Message ${index + 1} (${delivery})${when}`, "", section(message.text), "");
    }
  }
  parts.push("## Retained assistant output", "");
  const output = bound(input.retainedOutput, EVIDENCE_SECTION_BUDGET_BYTES);
  summarized ||= output.cut;
  parts.push(output.text || "(no output retained)");
  if (output.cut && input.completeRetainedOutput)
    parts.push(
      `[Retained output truncated to the ${EVIDENCE_SECTION_BUDGET_BYTES}-byte section budget; it is complete in the file ${input.completeRetainedOutput}.]`,
    );
  parts.push("", "## Tool calls", "");
  if (input.toolCalls.length === 0) {
    parts.push("(none recorded)");
  } else if (input.toolCalls.length > EVIDENCE_TOOL_ROWS) {
    summarized = true;
    parts.push(
      `${input.toolCalls.length} tool calls recorded, ${unresolved.length - unconfirmed} without a recorded result (cut off)${unconfirmed ? `, ${unconfirmed} with completion not confirmed` : ""}. The last ${EVIDENCE_TOOL_ROWS} follow:`,
      "",
      ...input.toolCalls.slice(-EVIDENCE_TOOL_ROWS).map(toolRow),
    );
  } else {
    parts.push(...input.toolCalls.map(toolRow));
  }
  parts.push("", "## Changed files", "");
  parts.push(input.diffStat && input.diffStat.trim() ? section(input.diffStat) : "(no diff stat)");
  const refs = [
    input.workOrderPath ? `- Complete work order: ${input.workOrderPath}` : null,
    input.completeRetainedOutput
      ? `- Complete retained assistant output: ${input.completeRetainedOutput}`
      : null,
    ...[input.artifacts, ...(input.predecessorArtifacts ?? [])].flatMap((artifacts) => [
      artifacts.eventsLog && `- Event log: ${artifacts.eventsLog}`,
      artifacts.attemptDir && `- Attempt artifacts: ${artifacts.attemptDir}`,
      artifacts.patch && `- Patch so far: ${artifacts.patch}`,
      artifacts.retainedOutput &&
        `- Retained output of a finished run: ${artifacts.retainedOutput}`,
    ]),
  ].filter((line): line is string => typeof line === "string");
  const footer = [
    "",
    "",
    "## Full evidence",
    "",
    refs.length ? section(refs.join("\n")) : "(no artifact paths available)",
    "",
    `Tool calls: ${input.toolCalls.length}; unresolved: ${unresolved.length}${unconfirmed ? ` (completion not confirmed: ${unconfirmed})` : ""}.`,
    "",
  ].join("\n");
  const total = bound(parts.join("\n"), EVIDENCE_TOTAL_BUDGET_BYTES - bytes(footer));
  summarized ||= total.cut;
  const markdown = total.text + footer;
  return {
    markdown,
    summarized,
    toolCalls: input.toolCalls.length,
    unresolvedToolCalls: unresolved.length,
    bytes: bytes(markdown),
  };
}

/**
 * The complete work order a route that cannot read files must receive inline
 * (`git_patch_envelope`: its process reads no path), set only when the index
 * would cut it and the prompt does not already carry it. Every other route
 * keeps the bounded section plus the file.
 */
export function readlessWorkOrder(
  route: { implementationTransport?: string } | undefined,
  workOrder: string,
  prompt: string,
): string | null {
  return route?.implementationTransport === "git_patch_envelope" &&
    bytes(workOrder) > EVIDENCE_SECTION_BUDGET_BYTES &&
    !prompt.includes(workOrder)
    ? workOrder
    : null;
}

/** Recorded work of the previous run's other processes that a resumed native session never received. */
export interface UncoveredWork {
  /** Steering delivered only to those processes. */
  steering: Pick<EvidenceSteering, "text" | "admission">[];
  retainedOutput: string;
  toolCalls: EvidenceToolCall[];
  eventsLog: string | null;
}

/** Pure: the bounded, labelled evidence a native resume adds for work outside its session ("" when none). */
export function uncoveredWorkSection(work: UncoveredWork, withReplies = false): string {
  if (!work.steering.length && !work.retainedOutput.trim() && !work.toolCalls.length) return "";
  const section = (text: string) => bound(text, EVIDENCE_SECTION_BUDGET_BYTES).text;
  const parts = [
    "Other processes of the previous run recorded the work below after or apart from the session you are resuming. It is not part of the resumed session's history: reconcile it against the workspace; do not replay it blindly.",
  ];
  if (work.steering.length) {
    const messages = work.steering.map(({ text, admission }, i) => {
      const when = withReplies && admission ? ` ${admissionLabel(admission)}` : "";
      return `### Message ${i + 1}${when}\n\n${section(text)}`;
    });
    parts.push(`Messages delivered to them:\n\n${messages.join("\n\n")}`);
  }
  if (work.retainedOutput.trim()) parts.push(`Their output:\n\n${section(work.retainedOutput)}`);
  if (work.toolCalls.length) {
    const shown = work.toolCalls.slice(-EVIDENCE_TOOL_ROWS);
    parts.push(
      `Their tool calls${shown.length < work.toolCalls.length ? ` (the last ${shown.length} of ${work.toolCalls.length})` : ""}:\n\n${shown.map(toolRow).join("\n")}`,
    );
  }
  // The record's path survives any cut of the prose above it.
  const footer = work.eventsLog ? `\n\nFull record: ${work.eventsLog}` : "";
  return bound(parts.join("\n\n"), EVIDENCE_TOTAL_BUDGET_BYTES - bytes(footer)).text + footer;
}

function toolRow(call: EvidenceToolCall): string {
  const target = call.target ? ` — ${wholeCharPrefix(call.target.replace(/\s+/g, " "), 160)}` : "";
  // A recorded result whose command was moved to the background, timed out or
  // ended unknown is not a completed command (#450); neither is one whose later
  // reported completion carried no exit code (#546).
  const unconfirmed = call.resolved ? commandOutcomeLabel(call.commandOutcome) : null;
  const state = unconfirmed
    ? `unconfirmed: ${unconfirmed}`
    : call.resolved
      ? `completed${call.outcome ? `: ${call.outcome}` : ""}`
      : call.unconfirmed
        ? "completion not confirmed"
        : "unresolved: no result recorded";
  return `- ${call.name}${target} (${state})${call.attempt ? ` · attempt ${call.attempt}` : ""}`;
}
