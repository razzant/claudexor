/** Stream identity and positive completion evidence of one physical try. */
import {
  abortSignalFromSpec,
  CONTINUITY_IDENTITY_MISMATCH_CODE,
  type HarnessAdapter,
} from "@claudexor/core";
import type { ContinuityIdentityCheck, HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import type { AppendPacing } from "@claudexor/util";
import type { LocatedCapsule } from "@claudexor/workspace";
import { marksAgentProgress, type AttemptOutputMarkers } from "./attemptOutputMarkers.js";
import { TryModels } from "./inrun-continuity-receipt.js";
import { claudeHolderWritersGone, claudeWriterHooks } from "./claude-writer-proof.js";
import type { InRunContinuityDeps, TryFacts } from "./inrun-continuity-types.js";
import { moveDispatchContext, type PendingMove } from "./moved-session.js";
import {
  sessionOriginCwd,
  type ResumeRootAdapter,
  type SessionLaunch,
} from "./native-session-root.js";
import { startedCapsule } from "./session-capsule.js";

/** Some adapters (notably Codex before turn/start) reject a foreign session without
 * emitting started. Only a typed mismatch or a continuity adapter's explicit ID proves it. */
export function otherSession(
  ev: HarnessEvent,
  expected: string | null | undefined,
  { continuity }: Pick<HarnessAdapter, "continuity">,
  worked: boolean,
): string | null {
  if (expected && ev.type === "error" && ev.payload?.["code"] === CONTINUITY_IDENTITY_MISMATCH_CODE)
    return ev.error || "recovered native session differs from the requested session";
  const nid = ev.type === "started" && ev.payload?.["native_session_id"];
  if (typeof nid !== "string" || !nid || !expected || nid === expected || !continuity) return null;
  return `resumed native session ${nid} is not the requested ${expected}; the try was stopped${worked ? " (effects may have occurred)" : " before any effect"}`;
}

export class NativeTry {
  readonly models = new TryModels();
  launch!: SessionLaunch;
  identity: ContinuityIdentityCheck = "not_applicable";
  inputTokens: number | null = null;
  started: HarnessEvent | null = null;
  sessionId: string | null = null;
  expected: string | null = null;
  private profileId: string | null = null;
  private success = false;
  terminalQuota = false;
  private explicit429 = false;
  private sawAssistant = false;
  private sawEffects = false;
  private cleanExit = false;
  progressedUnderMatch = false;
  consentPassed = false;
  carriedStateRejected = false;

  dispatchContext(
    deps: InRunContinuityDeps,
    spec: HarnessRunSpec,
    pacing: AppendPacing,
    move: PendingMove | undefined,
    keepHolder: (sid: string) => void,
  ) {
    const sessionId = this.sessionId;
    if (!sessionId) return undefined;
    const expected = this.expected;
    const hooks = claudeWriterHooks(
      deps.emit,
      deps.attemptId,
      sessionId,
      this.expected,
      this.profileId,
      deps.landWriterOpening,
      pacing,
    );
    const context = moveDispatchContext(
      deps,
      move,
      sessionId,
      !!this.expected,
      () => {
        if (this.sessionId === sessionId) this.consentPassed = true;
      },
      hooks.movedResumeWriterGone,
    );
    return expected && deps.adapter.id === "claude"
      ? {
          ...context,
          beforeClaudeResume: async (signal = abortSignalFromSpec(spec)) => {
            let landed = false;
            try {
              await hooks.beforeClaudeResume(signal);
              landed = !signal?.aborted;
            } finally {
              if (!landed && !move) keepHolder(expected);
            }
          },
          holderWritersGone: (spec: HarnessRunSpec) => claudeHolderWritersGone(deps, spec),
        }
      : context;
  }

  observeCustody(ev: HarnessEvent, move?: PendingMove): void {
    this.consentPassed ||=
      ev.type === "status" && ev.payload?.["account_switch_consent"] === "passed";
    move?.observe(ev);
  }

  begin(spec: HarnessRunSpec, adapter: ResumeRootAdapter) {
    this.launch = { harness: adapter.id, originCwd: sessionOriginCwd(adapter, spec.cwd) };
    this.sessionId = spec.session_id;
    this.profileId = spec.credential_profile?.profile_id ?? null;
    this.identity = "not_applicable";
    this.inputTokens = null;
    this.started = null;
    this.terminalQuota = this.sawEffects = this.explicit429 = this.sawAssistant = false;
    this.expected = spec.resume_session_id ?? null;
    this.success =
      this.cleanExit =
      this.progressedUnderMatch =
      this.carriedStateRejected =
      this.consentPassed =
        false;
    this.models.begin(spec.model_hint ?? null);
  }

  /** The record of the session `started` named. A resume store is looked up anew when the try
   * settles, so until then the file an earlier try left does not stand for this one. */
  openRecord(
    deps: InRunContinuityDeps,
    known: LocatedCapsule | null,
    sessionId: string,
    holder: string | null,
    spec: HarnessRunSpec,
  ): LocatedCapsule {
    const record = startedCapsule(known, sessionId, holder, this.launch, spec);
    return deps.adapter.resumeStore ? { ...record, file: null, mtimeMs: null } : record;
  }

  observe(
    ev: HarnessEvent,
    spec: HarnessRunSpec,
    deps: InRunContinuityDeps,
    markers: AttemptOutputMarkers,
    move: PendingMove | undefined,
  ): { rejected?: boolean; mismatch?: string } {
    this.models.observe(ev);
    if (ev.type === "error") {
      this.terminalQuota = ev.rate_limit != null || ev.payload?.["api_error_status"] === 429;
      this.explicit429 = ev.payload?.["api_error_status"] === 429;
    }
    const assistant =
      ev.type === "message" &&
      ev.payload?.["auth_switched"] !== true &&
      ev.payload?.["api_error_message"] !== true;
    this.sawAssistant ||= assistant;
    this.sawEffects ||= marksAgentProgress(ev) || (assistant && ev.final === true);
    if (this.expected && ev.type === "usage" && this.inputTokens === null)
      this.inputTokens =
        ev.usage?.input_token_usage?.total_tokens ?? ev.usage?.input_tokens ?? null;
    // An adapter can withhold work frames and report only delivery_unknown.
    const worked =
      this.sawEffects ||
      markers.sawAgentProgress ||
      ev.request_refusal?.kind === "delivery_unknown";
    const mismatch = otherSession(ev, this.expected, deps.adapter, worked);
    if (mismatch) {
      this.identity = worked ? "mismatch_after_possible_effects" : "mismatch_before_effects";
      // A rejected transfer can restore its source. Only an ordinary resume rejects its binding.
      if (!worked && !move) deps.thread?.rejectResume?.(spec);
      if (ev.type === "started") void deps.adapter.cancel?.(spec.session_id)?.catch(() => {});
      return { rejected: true, mismatch };
    }
    const rejected =
      this.expected !== null && (deps.adapter.continuity?.rejectsCarriedState?.(ev) ?? false);
    if (move) {
      this.carriedStateRejected ||= rejected;
      if (this.identity === "matched_before_effects") {
        if (ev.type === "status" && typeof ev.payload?.["claude_result_success"] === "boolean")
          this.success = ev.payload["claude_result_success"] === true;
        this.progressedUnderMatch ||=
          marksAgentProgress(ev) && ev.payload?.["structured_output_retries_exhausted"] !== true;
      }
      if (ev.type === "completed")
        this.cleanExit =
          ev.payload?.["exit_code"] === 0 &&
          !ev.aborted &&
          ev.payload?.["harness_reported_error"] !== true;
    }
    if (ev.type !== "started") return { rejected };
    if (
      this.expected &&
      ev.payload?.["native_session_id"] === this.expected &&
      (!move ||
        (!this.sawEffects &&
          !markers.sawAgentProgress &&
          (ev.credential_profile_id ?? spec.credential_profile?.profile_id ?? null) ===
            move.target.holderProfileId))
    )
      this.identity = "matched_before_effects";
    // Do not replace the first matching init with a later, content-free startup event.
    if (!move) this.started = ev;
    else if (this.started === null && this.identity === "matched_before_effects") this.started = ev;
    return { rejected };
  }

  quotaRefusalBeforeWork(): boolean {
    return this.explicit429 && !this.carriedStateRejected && !this.sawEffects && !this.sawAssistant;
  }

  acceptsMove(facts: TryFacts | undefined): boolean {
    if (this.identity !== "matched_before_effects") return false;
    if (this.progressedUnderMatch) return true;
    return (
      this.success &&
      this.cleanExit &&
      !this.carriedStateRejected &&
      (!facts ||
        !(facts.aborted || facts.budgetStopped || facts.requestRefused || facts.harnessErrored))
    );
  }
}
