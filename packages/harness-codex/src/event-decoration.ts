import type { EffortResolution, HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { estimateCodexCostUsd } from "./pricing.js";
import { codexReasoningModeReceipt } from "./reasoning-mode.js";
import { type CodexRolloutCursor, codexRolloutCursor, codexRolloutFacts } from "./transcript.js";

export type CodexEventDecoration = {
  spec: HarnessRunSpec;
  env: Record<string, string | null | undefined>;
  credentialRoute: NonNullable<HarnessEvent["credential_route"]>;
  credentialSource: NonNullable<HarnessEvent["credential_source"]>;
  tempCodexHome: string | null;
  model: string | null;
  nativeThreadId?: string;
  /** The root turn the stream started (app-server `native_turn_id`); the transcript model must be its. */
  nativeTurnId?: string;
  transcriptModel?: string;
  /** Where this run's rollout reading left off; the model and the quota share one pass. */
  rollout?: CodexRolloutCursor;
  /** An exact run's newest proven own root turn (null: one without an id), as the
   * app-server run tells it; absent until one is proven. */
  ownTurnId?: string | null;
  /** The turn the last exact receipt describes and the effort its own record reported. */
  observed?: { turnId: string | null; effort: string | null };
};

export function decorateCodexEvent(
  event: HarnessEvent,
  context: CodexEventDecoration,
): HarnessEvent {
  const { spec } = context;
  const profile = spec.credential_profile;
  if (event.type === "started") {
    const nativeId = event.payload?.["native_session_id"];
    if (typeof nativeId === "string") context.nativeThreadId = nativeId;
    const turnId = event.payload?.["native_turn_id"];
    if (typeof turnId === "string") context.nativeTurnId = turnId;
  }
  if (spec.processing) {
    event.processing = spec.processing;
    event.processing_cost_basis = spec.processing_cost_basis;
  }
  if (event.type === "started" && spec.model_hint && !event.observed_model) {
    event.payload = {
      ...(event.payload ?? {}),
      requested_model: spec.model_hint,
      observed_model_source: "unobserved",
    };
  }
  event.credential_route = context.credentialRoute;
  event.credential_source = context.credentialSource;
  if (profile) event.credential_profile_id = profile.profile_id;
  const mode = spec.reasoning_mode;
  // An exact run's receipt and model describe its newest proven own root turn: a
  // newer one first forgets what the previous one reported, and only its own
  // record (the same turn id) observes it; until then, or on a CLI that records
  // none, both stay unknown. Any other run reads the turn the stream started.
  let receipt: EffortResolution | undefined;
  if (mode && context.ownTurnId !== undefined && context.observed?.turnId !== context.ownTurnId) {
    if (context.observed?.effort) receipt = codexReasoningModeReceipt(mode);
    context.observed = { turnId: context.ownTurnId, effort: null };
    context.transcriptModel = undefined;
  }
  const turnId = mode ? context.ownTurnId || undefined : context.nativeTurnId;
  // At most one incremental rollout pass per event, shared by the model, the
  // exact mode and the quota.
  let facts: ReturnType<typeof codexRolloutFacts> | undefined;
  const read = () =>
    facts !== undefined || spec.evidence_policy === "stream_only"
      ? (facts ?? null)
      : (facts = codexRolloutFacts(
          context.env["CODEX_HOME"],
          context.nativeThreadId,
          (context.rollout ??= codexRolloutCursor()),
          turnId,
        ));
  if (!event.observed_model && spec.evidence_policy !== "stream_only" && (!mode || turnId)) {
    // Only a found model is kept; until then each event reads just the
    // appended bytes, and only that turn's record can supply it.
    context.transcriptModel ??= read()?.model ?? undefined;
    if (context.transcriptModel) {
      event.observed_model = context.transcriptModel;
      event.payload = { ...(event.payload ?? {}), observed_model_source: "transcript" };
    }
  }
  const effort = mode && turnId && !context.observed?.effort ? read()?.effort : null;
  if (mode && effort && context.observed) {
    context.observed.effort = effort;
    receipt = codexReasoningModeReceipt(mode, effort);
  }
  if (receipt) event.effort_resolution = receipt;
  if (
    event.type === "started" &&
    context.tempCodexHome &&
    event.payload &&
    "native_session_id" in event.payload
  ) {
    const { native_session_id: _dropped, ...rest } = event.payload as Record<string, unknown>;
    event.payload = { ...rest, resume_disabled: "ephemeral_codex_home" };
  }
  if (
    event.type === "usage" &&
    event.usage &&
    event.usage.cost_usd === undefined &&
    !spec.processing
  ) {
    const estimate = estimateCodexCostUsd(context.model, event.usage);
    if (estimate !== undefined) {
      event.usage.cost_usd = estimate;
      event.usage.estimated = true;
    }
  }
  if (event.type === "usage" && !event.quota && spec.evidence_policy !== "stream_only") {
    const quota = read()?.quota;
    if (quota) event.quota = quota;
  }
  if (event.quota && profile && event.quota.subject_id == null) {
    event.quota = { ...event.quota, subject_id: profile.profile_id };
  }
  return event;
}
