/**
 * The vendor's account-switch consent for a resume the engine itself moved.
 *
 * Claude Code 2.1.341+ stops a `-p --resume` of a session that another account
 * or an API key started unless `--allow-account-switch` is passed. Claudexor
 * passes that flag for its own moves between two subscription profiles of one
 * pool, as a flag on this one process (never an inherited environment variable,
 * which would reach the agent's own child commands), and only when the installed
 * CLI advertises it. An older CLI does not stop and receives nothing.
 */
import type { HarnessRunContext } from "@claudexor/core";
import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { nowIso } from "@claudexor/util";
import { acceptedClaudeSubscription, reconcileClaudeMove } from "./session-move.js";
import { readMove } from "./session-move-record.js";
import {
  AmbiguousClaudeTranscript,
  claudeResumeFile,
  typeMissingClaudeSession,
} from "./continuity.js";
import { isSuccessResultFrame, isResultFrame } from "./interactive.js";
import { FOREIGN_RESULT } from "./live-input.js";
import { claudeRunPatchPath, probeClaudeHelp } from "./effort-probe.js";

export const CLAUDE_ACCOUNT_SWITCH_FLAG = "--allow-account-switch";

/** Whether a `claude --help` text lists the flag as a whole token. */
export function claudeHelpAdvertisesAccountSwitch(help: string): boolean {
  return new RegExp(`(?:^|\\s)${CLAUDE_ACCOUNT_SWITCH_FLAG}(?:\\s|,|$)`).test(help);
}

/**
 * "passed" only when the binary this run will execute advertises the flag: the
 * shared `--help` capture (INV-105) must have exited 0 and list the token. A
 * failed, non-zero or flag-less probe answers "omitted".
 */
export async function claudeAccountSwitchConsent(
  spec: { env?: Record<string, string | null | undefined> },
  abortSignal?: AbortSignal,
): Promise<"passed" | "omitted"> {
  const probe = await probeClaudeHelp(abortSignal, claudeRunPatchPath(spec));
  if (!probe.ok || probe.code !== 0 || !claudeHelpAdvertisesAccountSwitch(probe.help))
    return "omitted";
  return "passed";
}

/** Only the actual Try execution can supply this context. The callback runs
 * at the existing last synchronous dispatch check; none of the spec extras
 * can add the flag or bypass the pool/settings check. */
export async function prepareMovedInvocation(
  spec: HarnessRunSpec,
  context: HarnessRunContext | undefined,
  subscription: boolean,
  probe: typeof claudeAccountSwitchConsent,
  promptUuid: string,
  signal?: AbortSignal,
) {
  const check = context?.mayConsentToAccountSwitch;
  const beforeMovedResume = context?.beforeMovedResume;
  const writerGone = context?.movedResumeWriterGone;
  const sid = spec.resume_session_id;
  if (sid && !beforeMovedResume) {
    const note = await reconcileClaudeMove(sid);
    if (note) throw new Error(note);
  }
  let proofUnavailable = false;
  let duplicateTranscript = false;
  let holderWriterUnconfirmed = false;
  const consentAllowed = () => {
    try {
      return check?.(spec) === true;
    } catch {
      proofUnavailable = true;
      return false;
    }
  };
  const supported =
    subscription && sid && consentAllowed() && (await probe(spec, signal)) === "passed";
  let flagPassed = false;
  let launched = false;
  let store: string | undefined;
  const status = (payload: Record<string, unknown>): HarnessEvent => ({
    type: "status",
    session_id: spec.session_id,
    ts: nowIso(),
    payload,
  });
  const consentReceipt = () =>
    flagPassed && launched
      ? {
          ...status({ account_switch_consent: "passed" }),
          text: "Claude launched with account-switch consent for this moved subscription session.",
        }
      : holderWriterUnconfirmed
        ? {
            ...status({
              account_switch_consent: "omitted",
              code: "claude_move_holder_writer_unconfirmed",
            }),
            text: "Claude resumed without account-switch consent: termination of an earlier holder writer is unconfirmed.",
          }
        : proofUnavailable
          ? status({
              account_switch_consent: "omitted",
              code: duplicateTranscript
                ? "claude_session_transcript_ambiguous"
                : "claude_move_proof_unavailable",
            })
          : null;
  return {
    launch(args: string[], effectiveStore?: string) {
      store = effectiveStore;
      return {
        args,
        ...(writerGone ? { onTerminationConfirmed: writerGone, reportObservedExit: true } : {}),
        ...(sid
          ? {
              persistBeforeSpawn: context?.beforeClaudeResume,
              beforeSpawn: () => {
                if (beforeMovedResume && !effectiveStore)
                  throw new Error("Claude moved resume has no verified spawn store");
                if (!beforeMovedResume) {
                  const record = readMove(sid);
                  if (record && record.state !== "settled")
                    throw new Error(`Native Claude resume has pending move custody: ${sid}`);
                }
                const file =
                  effectiveStore &&
                  claudeResumeFile(sid, spec.cwd, effectiveStore, Boolean(beforeMovedResume));
                if (supported && !consentAllowed()) proofUnavailable = true;
                flagPassed = Boolean(supported) && !proofUnavailable;
                if (flagPassed && !beforeMovedResume) {
                  try {
                    flagPassed = Boolean(
                      file &&
                      effectiveStore &&
                      claudeResumeFile(sid, spec.cwd, effectiveStore, true) === file &&
                      acceptedClaudeSubscription(sid, effectiveStore, file),
                    );
                  } catch (error) {
                    duplicateTranscript = error instanceof AmbiguousClaudeTranscript;
                    flagPassed = false;
                  }
                  proofUnavailable = !flagPassed;
                  if (flagPassed && context?.holderWritersGone?.(spec) === false) {
                    holderWriterUnconfirmed = true;
                    flagPassed = false;
                  }
                }
                if (flagPassed) args.push(CLAUDE_ACCOUNT_SWITCH_FLAG);
                // This last action writes custody before OS dispatch. Never check policy after it.
                if (beforeMovedResume) beforeMovedResume(spec.env ?? {}, effectiveStore);
              },
              ...(beforeMovedResume || supported
                ? {
                    onLaunched: () => {
                      launched = true;
                      if (flagPassed) context?.movedResumeConsentPassed?.();
                    },
                    reportObservedExit: true,
                  }
                : {}),
            }
          : {}),
      };
    },
    observe(raw: unknown, events: HarnessEvent[] | null) {
      launched = true;
      if (
        !beforeMovedResume ||
        !raw ||
        typeof raw !== "object" ||
        !events?.some((event) => event.type !== "usage") ||
        events.some((event) => event.payload?.["code"] === FOREIGN_RESULT) ||
        !isResultFrame(raw as Record<string, unknown>)
      )
        return events;
      const frame = raw as Record<string, unknown>;
      if (
        !Array.isArray(frame.user_message_uuids) ||
        !frame.user_message_uuids.includes(promptUuid)
      )
        return events;
      return [
        ...(events ?? []),
        status({
          claude_result_success:
            isSuccessResultFrame(frame) &&
            (frame.subtype === "success" || frame.is_error === false),
        }),
      ];
    },
    async *disclose(events: AsyncIterable<HarnessEvent>) {
      let disclosed = false;
      try {
        for await (const event of events) {
          launched ||=
            event.type === "completed" &&
            event.payload?.["spawn_failed"] !== true &&
            (event.payload?.["process_exit_observed"] === true ||
              typeof event.payload?.["exit_code"] === "number" ||
              typeof event.payload?.["exit_signal"] === "string");
          const receipt = !disclosed && consentReceipt();
          if (receipt) {
            disclosed = true;
            yield receipt;
          }
          yield subscription ? typeMissingClaudeSession(event, spec, store) : event;
        }
      } catch (error) {
        const receipt = !disclosed && consentReceipt();
        if (receipt) yield receipt;
        throw error;
      }
      const receipt = !disclosed && consentReceipt();
      if (receipt) yield receipt;
    },
  };
}
