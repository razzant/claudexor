import {
  COMMAND_EXIT_OBSERVED,
  commandOutcomeUnconfirmed,
  ControlTimelineEvent,
} from "@claudexor/schema";

/** The keys a harness.event row may gain; only `includeTimelineFacts=true` readers receive them. */
const FACT_KEYS = ["harnessEventType", "toolStatus", "toolExitCode", "contextKind"] as const;
type HarnessRowFacts = Partial<Pick<ControlTimelineEvent, (typeof FACT_KEYS)[number]>>;

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** Typed facts of a harness.event row, only those the journal carries in a
 * valid shape: an absent or unrecognized value leaves its key out.
 * `harnessId` is the row's own `harnessId` (`harness_id`, else `harness`). */
export function harnessRowFacts(
  type: string,
  payload: Record<string, unknown>,
  tool: Record<string, unknown>,
  harnessId: string | null,
): HarnessRowFacts {
  if (type !== "harness.event") return {};
  const shape = ControlTimelineEvent.shape;
  const status = shape.toolStatus.safeParse(tool["status"]).data;
  // #450: a command handed to a background shell, timed out or in an unknown
  // state did not finish observably: no exit code. A command's `ok` needs a
  // positive observed end: an exit code, an `exited` outcome or the adapter's
  // typed observation. Without one it proves no exit, so it is left out.
  const outcome = tool["command_outcome"] as { state?: unknown } | null | undefined;
  const unconfirmed = commandOutcomeUnconfirmed(outcome);
  const exitCode = unconfirmed ? undefined : shape.toolExitCode.safeParse(tool["exit_code"]).data;
  const nested = payload["payload"] as Record<string, unknown> | null | undefined;
  // Claude's built-in PowerShell runs a command; Claude journals before this
  // release stored it as kind `other`. The name counts only on Claude's own rows.
  const command =
    tool["kind"] === "command" || (harnessId === "claude" && tool["name"] === "PowerShell");
  const okProven =
    !unconfirmed &&
    (!command ||
      exitCode !== undefined ||
      outcome?.state === "exited" ||
      nested?.["code"] === COMMAND_EXIT_OBSERVED);
  const facts: HarnessRowFacts = {
    harnessEventType: nonEmpty(payload["type"]),
    toolStatus: status === "ok" && !okProven ? undefined : status,
    toolExitCode: exitCode,
    contextKind: shape.contextKind.safeParse(
      (payload["context"] as Record<string, unknown> | null | undefined)?.["kind"],
    ).data,
  };
  for (const key of FACT_KEYS) if (facts[key] === undefined) delete facts[key];
  return facts;
}
