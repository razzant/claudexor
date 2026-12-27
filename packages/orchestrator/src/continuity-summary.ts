/**
 * Bounded inline continuation summariser (INV-137, V9c).
 *
 * When a continuation packet must collapse an older prefix and no fresh cached
 * summary covers it, the orchestrator runs ONE bounded read-only summarisation
 * pass over the collapsed turns — ask-mode intent, the thread's primary harness,
 * the lane's own credential route + scoped home, a hard timeout, and a single
 * turn. Success replaces the mechanical one-liner collapse with real prose;
 * failure/timeout/unavailable falls back to the one-liners (which always work).
 *
 * This is deliberately NOT a run: it opens no run dir, records no native
 * session, and emits no run events — it must never masquerade as a user turn.
 * It reuses the same credential-profile + scoped-home + env-inheritance route a
 * real read-only thread turn uses, so it authenticates identically and consumes
 * quota honestly (the disclosure's `summarized` flag already tells the user the
 * prefix was condensed).
 */
import {
  HarnessRunSpec,
  isModelFamilySelector,
  type CredentialProfile,
  type HarnessEvent as HarnessEventType,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import {
  AnswerAssembly,
  observeCredentialExecution,
  prepareHarnessProcessing,
  supportsModelFamilySelectors,
  type CredentialExecutionObserverFactory,
  type HarnessAdapter,
  type ProcessingAdmission,
} from "@claudexor/core";
import {
  boundAnswer,
  noFinalAnswerText,
  SUMMARY_BUDGET_BYTES,
  tailBytes,
  type ContinuityTurn,
} from "./continuity.js";
import { launchAdmitted } from "./auth-route-classification.js";
import { admitCurrentProfileDispatch, type ModelGovernedRoute } from "./modelGovernance.js";
import {
  armNativeQuotaAssertion,
  familyMemberBlock,
  type DeclaredAuthModes,
  type FamilyMemberBlock,
} from "./family-account-admission.js";
import { selectorSentModel } from "./selector-sent-model.js";

/** Default wall-clock ceiling for one inline summary pass. */
export const SUMMARY_TIMEOUT_MS = 60_000;
/**
 * UTF-8 bytes of each collapsed turn fed to the summariser (prompt + output
 * halves). Like the summary allowance (SUMMARY_BUDGET_BYTES), it counts retained
 * text only: a cut adds its "…" mark outside the allowance (`boundBytes`; before
 * the kept end of an unfinished turn's output).
 */
const PER_TURN_INPUT_BYTES = 4 * 1024;

export interface SummaryRunParams {
  adapter: HarnessAdapter;
  /** The collapsed older-prefix turns to summarise (oldest → newest). */
  turns: ContinuityTurn[];
  /** Read-only working directory (the thread's execution root). */
  cwd: string;
  /** The enclosing run's own `context/`, where an adapter whose stdin cannot
   * carry the transcript keeps its exact copy (`HarnessRunSpec.input_file_dir`). */
  inputFileDir?: string | null;
  /** Scoped lane-home env so the pass authenticates on the lane's own account. */
  env: Record<string, string>;
  /** The current attempt's model on a route whose request must name one (#395)
   * or whose id carries the level (`--model`: a native id or a `family/<key>`
   * selector, resolved for this send, never replaced by a vendor default);
   * otherwise absent, and the vendor chooses for this side computation. */
  model?: string;
  /** The attempt's effective effort, read only on a route whose id carries the
   * level: its member is chosen by this level exactly as the lane's own send is. */
  effort?: string | null;
  /** Resolved credential profile for the lane (null = engine default ladder). */
  credentialProfile: CredentialProfile | null;
  authPreference: "subscription" | "api_key" | "auto";
  envInheritance: "mirror_native" | "clean";
  /** Upper bound on the pass; the caller's run signal aborts it too. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Captured route processing facts and prompt-cache lifetime for this summary pass. */
  processing?: Pick<
    HarnessRunSpec,
    | "processing_preference"
    | "processing"
    | "processing_cost_basis"
    | "processing_allow_paid"
    | "prompt_cache_ttl"
  >;
  /** The same lease-bound admission callback as the enclosing candidate. */
  processingAdmission?: ProcessingAdmission;
  physicalDispatchStarted?: () => void;
  billingVerificationForProfile?: ModelGovernedRoute["billingVerificationForProfile"];
  paidFallback?: ModelGovernedRoute["paidFallback"];
  /** The lane's withheld-$0 mode and admission pin: this auxiliary send is priced at the lane's
   * own send gate by its own strict spec (`admitCurrentProfileDispatch`). */
  diagnosticGeneration?: ModelGovernedRoute["diagnosticGeneration"];
  quotaAdmission?: ModelGovernedRoute["quotaAdmission"];
  /** Live admission facts on the account used by this auxiliary send. */
  quotaSnapshots?: () => readonly QuotaAdmissionSnapshot[];
  /** Same live ordinary-quota policy as the lane, independent of credit admission. */
  familyMemberBlock?: FamilyMemberBlock;
  /** The lane's credential-route estimate and declared `auth_modes` (RoutedAdapter). */
  authRouteEstimate?: ModelGovernedRoute["authRouteEstimate"];
  authModes?: DeclaredAuthModes;
  credentialObserverFactory?: CredentialExecutionObserverFactory;
}

/**
 * The longest prefix of `text` that fits `maxBytes` UTF-8 bytes without
 * splitting a character, followed by "…" when anything was cut. Text that fits
 * is returned unchanged; the "…" is not counted in `maxBytes` (#577).
 */
function boundBytes(text: string, maxBytes: number): string {
  // encodeInto writes whole characters only and reports the UTF-16 code units
  // it consumed, so `read` ends an exact, unsplit prefix of the source text.
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(maxBytes));
  return read === text.length ? text : `${text.slice(0, read)}…`;
}

/** Render the collapsed prefix as the summariser's input transcript. */
function transcript(turns: ContinuityTurn[]): string {
  const half = PER_TURN_INPUT_BYTES / 2;
  return turns
    .map((t, i) => {
      const prompt = boundBytes(t.prompt.trim(), half);
      const missing = noFinalAnswerText(t);
      const text = t.outputText.trim();
      // A turn without a final answer keeps the end of its output, where its newest text is (#405).
      const output = !text
        ? t.noFinalAnswer === "unread"
          ? "(missing here)"
          : "(no recorded answer)"
        : !missing
          ? boundAnswer(text, half, "…")
          : Buffer.byteLength(text, "utf8") > half
            ? `…${tailBytes(text, half)}`
            : text;
      const said = missing ? `Assistant (${missing.note})` : "Assistant";
      const plan = t.implementedPlan
        ? `\n(The turn implements the plan in ${t.implementedPlan})`
        : "";
      return `Turn ${i + 1}\nUser: ${prompt}${plan}\n${said}: ${output}`;
    })
    .join("\n\n");
}

const SUMMARY_INSTRUCTION =
  "You are handing this conversation off to a successor agent that has NOT seen it. " +
  "Summarize the earlier turns below for that agent: the decisions reached, the current " +
  "state of the work, and the open items still to do. Be concise and factual — no preamble, " +
  "no questions, and no tool calls except to read this conversation if it was delivered to you " +
  "as files. Output only the summary.";

/**
 * Run one bounded summary pass. Returns the summary text, or null on any
 * failure/timeout/empty answer (the caller then keeps the mechanical collapse).
 * Never throws.
 */
export async function summarizeThreadPrefix(params: SummaryRunParams): Promise<string | null> {
  if (params.turns.length === 0) return null;
  const timeoutMs = params.timeoutMs ?? SUMMARY_TIMEOUT_MS;
  const abort = new AbortController();
  const onOuterAbort = (): void => abort.abort();
  if (params.signal) {
    if (params.signal.aborted) return null;
    params.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  timer.unref?.();
  const answer = new AnswerAssembly();
  try {
    // On a route whose id carries the level, the receipt names the id the vendor
    // receives, so it is prepared here, on this (cache-miss) send only, for the
    // attempt's own model and level on the summary's OWN account: a caller's
    // receipt may come from another account (an earlier try, a rotation) or an
    // earlier model (a fallback), and its member is never sent here. A family
    // member (or a Cursor context selector's exact expansion) is then judged by
    // this account's quota. An unresolvable family or a spent member throws and
    // the caller keeps the mechanical collapse: nothing is sent on a vendor
    // default or a spent window.
    const family = isModelFamilySelector(params.model);
    const carried = family || (!!params.model && supportsModelFamilySelectors(params.adapter));
    let processing = params.processing;
    let quotaModel = params.model ?? null;
    const quota =
      params.familyMemberBlock ??
      familyMemberBlock(
        params.quotaSnapshots ?? (() => []),
        params.adapter.id,
        params.authRouteEstimate ?? null,
        params.authModes,
      );
    if (carried) {
      const prepared = await prepareHarnessProcessing(params.adapter, {
        preference: processing?.processing_preference,
        model: params.model ?? null,
        effort: params.effort ?? null,
        cwd: params.cwd,
        env: params.env,
        credentialProfile: params.credentialProfile,
        authPreference: params.authPreference,
        // The catalog read ends with the pass (outer cancel or its timeout).
        abortSignal: abort.signal,
        ...(processing?.processing_allow_paid !== undefined
          ? { allowPaid: processing.processing_allow_paid }
          : {}),
        // The catalog read obeys the run's paid policy as the lane's own did.
        ...(params.diagnosticGeneration === "forbidden"
          ? { diagnosticGeneration: "forbidden" as const }
          : {}),
      });
      processing = {
        ...processing,
        processing: processing?.processing_preference
          ? prepared.receipt
          : { ...prepared.receipt, requested: null },
        processing_cost_basis: prepared.costBasis,
      };
      // A family member, or a context selector's exact expansion, is the id sent.
      const member = selectorSentModel(
        params.model,
        prepared.receipt.submittedNative ?? prepared.model,
      );
      if (member) {
        quotaModel = member;
        const spent = quota(params.credentialProfile, member, {
          fromFamilySelector: family,
          authPreference: params.authPreference,
        });
        if (spent) throw spent;
      }
    }
    const spec = HarnessRunSpec.parse({
      session_id: `continuity-summary-${Date.now()}`,
      intent: "explain",
      prompt: `${SUMMARY_INSTRUCTION}\n\n---\n\n${transcript(params.turns)}`,
      cwd: params.cwd,
      input_file_dir: params.inputFileDir ?? null,
      access: "readonly",
      external_context_policy: "off",
      tool_permission_policy: { web: "off", allow: [], deny: [] },
      model_hint: params.model ?? null,
      effort_hint: carried ? (params.effort ?? null) : null,
      max_turns: 1,
      auth_preference: params.authPreference === "auto" ? undefined : params.authPreference,
      credential_profile: params.credentialProfile,
      // A fresh pass: never resume — this is a side computation, not a lane turn.
      resume_session_id: null,
      env_inheritance: params.envInheritance,
      evidence_policy: "stream_only",
      env: params.env,
      attachments: [],
      browser: null,
      stream_deltas: false,
      ...(processing?.processing_preference !== undefined
        ? { processing_preference: processing.processing_preference }
        : {}),
      ...(processing?.processing !== undefined ? { processing: processing.processing } : {}),
      ...(processing?.processing_cost_basis !== undefined
        ? { processing_cost_basis: processing.processing_cost_basis }
        : {}),
      ...(processing?.processing_allow_paid !== undefined
        ? { processing_allow_paid: processing.processing_allow_paid }
        : {}),
      ...(processing?.prompt_cache_ttl !== undefined
        ? { prompt_cache_ttl: processing.prompt_cache_ttl }
        : {}),
      extra: {
        abortSignal: abort.signal,
        ...(params.processingAdmission ? { processingAdmission: params.processingAdmission } : {}),
        markPhysicalDispatchStarted: params.physicalDispatchStarted,
      },
    });
    // Ultrafast requested, Fast submitted, no explicit native choice: Codex takes
    // that step for a named model only (#806). This pass names none, so it keeps the
    // ordinary service the request had before that step, prepared and priced for
    // this account; every other captured receipt, an exact tier's included, is kept.
    const lane = spec.processing;
    if (
      !spec.model_hint &&
      lane?.requested === "ultrafast" &&
      lane.submitted === "fast" &&
      lane.reason !== "native_explicit"
    ) {
      const ordinary = await prepareHarnessProcessing(params.adapter, {
        preference: "standard",
        model: null,
        effort: spec.effort_hint,
        credentialProfile: spec.credential_profile,
        cwd: spec.cwd,
        env: spec.env,
        authPreference: spec.auth_preference,
        allowPaid: spec.processing_allow_paid,
        ...(params.diagnosticGeneration === "forbidden"
          ? { diagnosticGeneration: "forbidden" as const }
          : {}),
      });
      if (abort.signal.aborted) return null;
      spec.processing = {
        ...ordinary.receipt,
        requested: lane.requested,
        reason: "model_unnamed; ordinary_service_requested",
      };
      spec.processing_cost_basis = ordinary.costBasis;
    }
    // Cancelled while preparing: nothing is admitted or sent.
    if (abort.signal.aborted) return null;
    if (
      (params.familyMemberBlock || params.quotaSnapshots) &&
      (!family || !isModelFamilySelector(quotaModel))
    )
      armNativeQuotaAssertion(spec, quotaModel, quota, { fromFamilySelector: family });
    // This side pass never inherits the main run's paid-credit authorization.
    // Summary is a bounded side computation (`max_turns: 1`): enforce one native send.
    await admitCurrentProfileDispatch({ ...params, singleNativeDispatch: true }, spec);
    // Cancelled during that admission: unmarked (above) and never sent.
    if (abort.signal.aborted) return null;
    for await (const raw of observeCredentialExecution(
      params.adapter.id,
      spec,
      launchAdmitted(params.adapter, params.quotaAdmission, spec),
      params.credentialObserverFactory,
    )) {
      if (abort.signal.aborted) return null;
      const event = raw as HarnessEventType;
      if (event.type === "error") return null;
      if (event.type === "message") answer.observe(event);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onOuterAbort);
  }
  if (abort.signal.aborted) return null;
  const text = answer.text().trim();
  return text ? boundBytes(text, SUMMARY_BUDGET_BYTES) : null;
}
