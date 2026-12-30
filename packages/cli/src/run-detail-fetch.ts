/** Terminal projections share one Control API detail read (INV-116). */
import { controlProblemError } from "./cli-error.js";
import { ACCOUNT_CREDITS_HEADER } from "@claudexor/control-api";
import { controlApiFetch, processExitCodeForRunStatus, type ControlApiAddress } from "./live.js";
import {
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  type RunOutcomeFacts,
  outcomeExitCode,
  runOutcomeLabel,
  workStateVetoes,
} from "@claudexor/schema";
import { readRunDetailResponse } from "./run-detail-response.js";
import { runDetailPath } from "./run-detail-path.js";
import type { EngineIdentity } from "./engine-skew.js";

/** Legacy terminals without outcome facts carry only the lifecycle. */
export function exitCodeForState(state: string, facts?: RunOutcomeFacts | null): number {
  if (facts) return outcomeExitCode(facts);
  return processExitCodeForRunStatus(state);
}

/** One detail read feeds every terminal projection. A missing or unreachable
 * detail leaves the observed outcome intact. Typed refusals and invalid 200
 * responses fail the command. */
export async function fetchRunDetail(
  addr: ControlApiAddress,
  runId: string,
  includeFinalMessages = false,
  engine?: EngineIdentity,
  includeEarlierAssistantOutput = false,
  accountCredits = false,
): Promise<Record<string, unknown> | null> {
  if (!runId) return null;
  let res: Awaited<ReturnType<typeof controlApiFetch>>;
  try {
    const path = await runDetailPath(
      addr,
      runId,
      includeFinalMessages,
      engine,
      includeEarlierAssistantOutput,
    );
    res = await controlApiFetch(addr, path, {
      headers: {
        [CONTROL_THREAD_ATTACHMENTS_HEADER]: "1",
        ...(accountCredits ? { [ACCOUNT_CREDITS_HEADER]: "1" } : {}),
      },
    });
  } catch {
    return null;
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => ({}));
    throw controlProblemError(res.status, body, `run detail failed (HTTP ${res.status})`);
  }
  return readRunDetailResponse(res);
}

/** CLI-only opt-in after a launch that negotiated and sent credit approval. */
export function fetchCliRunDetail(
  addr: ControlApiAddress,
  runId: string,
  accountCredits: boolean,
): Promise<Record<string, unknown> | null> {
  return fetchRunDetail(addr, runId, false, undefined, false, accountCredits);
}

/** A succeeded lifecycle can still need input or a decision (D8, INV-116). */
export function daemonOutcomeSummary(out: {
  runId: string;
  status: string;
  error?: string;
  outcomeFacts?: RunOutcomeFacts | null;
}): string | undefined {
  const facts = out.outcomeFacts ?? null;
  if (facts && !facts.reason && workStateVetoes(facts)) return runOutcomeLabel(facts);
  if (
    facts?.lifecycle === "succeeded" &&
    (facts.review === "blocked" || facts.checks === "failed")
  ) {
    return `run needs a human decision — claudexor decision ${out.runId} --accept-risk | --rerun --feedback "..."`;
  }
  if (out.error) return out.error;
  if (exitCodeForState(out.status, facts) === 0) return undefined;
  return `run ${out.status}${facts?.reason ? ` (${facts.reason})` : ""}`;
}
