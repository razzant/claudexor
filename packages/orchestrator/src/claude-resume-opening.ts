/** Cancellation and bounded retries for the local writer-open barrier. */
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";

export const CLAUDE_RESUME_JOURNAL_UNAVAILABLE = "claude_native_resume_journal_unavailable";

/** A matching init without a requested SID identifies a new conversation. */
export function claudeWriterEventFields(
  event: HarnessEvent,
  spec: Pick<HarnessRunSpec, "resume_session_id" | "credential_profile"> | undefined,
) {
  return {
    credential_profile_id:
      event.credential_profile_id === undefined
        ? spec?.credential_profile?.profile_id
        : event.credential_profile_id,
    ...(spec && event.type === "started"
      ? { resume_session_id: spec.resume_session_id ?? null }
      : {}),
  };
}

export class ClaudeResumeJournalError extends Error {
  readonly category = "internal";
  readonly code = CLAUDE_RESUME_JOURNAL_UNAVAILABLE;
  constructor(error: unknown) {
    super(
      `Could not record the Claude native resume in the local journal: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
      { cause: error },
    );
  }
}

/** The queued write may still land after Stop. It has no authority to spawn. */
export async function awaitOpening(
  write: () => Promise<unknown>,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return;
  let stop: (() => void) | undefined;
  try {
    const stopped =
      signal &&
      new Promise<void>((resolve) => {
        stop = resolve;
        signal.addEventListener("abort", stop, { once: true });
      });
    const record = async () => {
      try {
        await write();
      } catch {
        if (signal?.aborted) return;
        await delay(40, undefined, { signal });
        if (!signal?.aborted) await write();
      }
    };
    if (stopped) await Promise.race([record(), stopped]);
    else await record();
  } catch (error) {
    if (!signal?.aborted) throw new ClaudeResumeJournalError(error);
  } finally {
    if (stop) signal?.removeEventListener("abort", stop);
  }
}
