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
  signal?: AbortSignal,
) {
  const check = context?.mayConsentToAccountSwitch;
  const beforeMovedResume = context?.beforeMovedResume;
  const sid = spec.resume_session_id;
  if (sid && !beforeMovedResume) {
    const note = await reconcileClaudeMove(sid);
    if (note) throw new Error(note);
  }
  const supported =
    subscription &&
    spec.resume_session_id &&
    check?.(spec) &&
    (await probe(spec, signal)) === "passed";
  let flagPassed = false;
  let nativeOutput = false;
  const status = (payload: Record<string, unknown>): HarnessEvent => ({
    type: "status",
    session_id: spec.session_id,
    ts: nowIso(),
    payload,
  });
  return {
    launch(args: string[], effectiveStore?: string) {
      return {
        args,
        ...(sid
          ? {
              beforeSpawn: () => {
                if (beforeMovedResume) {
                  if (!effectiveStore)
                    throw new Error("Claude moved resume has no verified spawn store");
                  beforeMovedResume(spec.env ?? {}, effectiveStore);
                } else {
                  const record = readMove(sid);
                  if (record && record.state !== "settled")
                    throw new Error(`Native Claude resume has pending move custody: ${sid}`);
                }
                if (
                  supported &&
                  check?.(spec) &&
                  (beforeMovedResume ||
                    (effectiveStore && acceptedClaudeSubscription(sid, effectiveStore)))
                ) {
                  args.push(CLAUDE_ACCOUNT_SWITCH_FLAG);
                  flagPassed = true;
                }
              },
              ...(beforeMovedResume || supported
                ? {
                    onLaunched: () => {
                      nativeOutput = true;
                    },
                    reportObservedExit: true,
                  }
                : {}),
            }
          : {}),
      };
    },
    observe(raw: unknown, events: HarnessEvent[] | null) {
      nativeOutput = true;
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
      for await (const event of events) {
        // No CLI process is established by effort, auth, or a spawn-attempt.
        // Stdout or the loop's observed exit is proof the command really ran.
        if (
          flagPassed &&
          !disclosed &&
          (nativeOutput ||
            (event.type === "completed" &&
              event.payload?.["spawn_failed"] !== true &&
              (typeof event.payload?.["exit_code"] === "number" ||
                typeof event.payload?.["exit_signal"] === "string")))
        ) {
          disclosed = true;
          yield {
            ...status({ account_switch_consent: "passed" }),
            text: "Claude launched with account-switch consent for this moved subscription session.",
          };
        }
        yield event;
      }
    },
  };
}
