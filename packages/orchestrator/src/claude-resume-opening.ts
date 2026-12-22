/** The local writer-open barrier and its cancellation. */
import {
  CLAUDE_RESUME_JOURNAL_UNAVAILABLE,
  type HarnessEvent,
  type HarnessRunSpec,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";

/** A matching init without a requested SID identifies a new conversation. A start also
 * keeps its credential source: without a row, the login and the setup token share one route. */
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
      ? {
          resume_session_id: spec.resume_session_id ?? null,
          credential_source: event.credential_source,
        }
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
    // A partial append can leave torn bytes that a second append would join.
    const record = write();
    await (stopped ? Promise.race([record, stopped]) : record);
  } catch (error) {
    if (!signal?.aborted) throw new ClaudeResumeJournalError(error);
  } finally {
    if (stop) signal?.removeEventListener("abort", stop);
  }
}
