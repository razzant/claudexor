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
  type CredentialProfile,
  type HarnessEvent as HarnessEventType,
} from "@claudexor/schema";
import {
  AnswerAssembly,
  observeCredentialExecution,
  prepareHarnessProcessing,
  type CredentialExecutionObserverFactory,
  type HarnessAdapter,
  type ProcessingAdmission,
} from "@claudexor/core";
import { noFinalAnswerText, tailBytes, type ContinuityTurn } from "./continuity.js";
import { admitCurrentProfileDispatch, type ModelGovernedRoute } from "./modelGovernance.js";

/** Default wall-clock ceiling for one inline summary pass. */
export const SUMMARY_TIMEOUT_MS = 60_000;
/**
 * UTF-8 bytes of each collapsed turn fed to the summariser (prompt + output
 * halves). Like the summary allowance below, it counts retained text only: a
 * cut adds its "…" mark outside the allowance (`boundBytes`; before the kept
 * end of an unfinished turn's output).
 */
const PER_TURN_INPUT_BYTES = 4 * 1024;
/** UTF-8 bytes retained from the summary answer. */
const MAX_SUMMARY_BYTES = 8 * 1024;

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
  /** The lane's own model on a route whose request must name one (#395); otherwise
   * absent, and the vendor chooses for this side computation. */
  model?: string;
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
        ? "(no recorded answer)"
        : missing && Buffer.byteLength(text, "utf8") > half
          ? `…${tailBytes(text, half)}`
          : boundBytes(text, half);
      const said = missing ? `Assistant (${missing.note})` : "Assistant";
      return `Turn ${i + 1}\nUser: ${prompt}\n${said}: ${output}`;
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
      effort_hint: null,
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
      ...(params.processing?.processing_preference !== undefined
        ? { processing_preference: params.processing.processing_preference }
        : {}),
      ...(params.processing?.processing !== undefined
        ? { processing: params.processing.processing }
        : {}),
      ...(params.processing?.processing_cost_basis !== undefined
        ? { processing_cost_basis: params.processing.processing_cost_basis }
        : {}),
      ...(params.processing?.processing_allow_paid !== undefined
        ? { processing_allow_paid: params.processing.processing_allow_paid }
        : {}),
      ...(params.processing?.prompt_cache_ttl !== undefined
        ? { prompt_cache_ttl: params.processing.prompt_cache_ttl }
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
    await admitCurrentProfileDispatch(params, spec);
    for await (const raw of observeCredentialExecution(
      params.adapter.id,
      spec,
      params.adapter.run(spec),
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
  return text ? boundBytes(text, MAX_SUMMARY_BYTES) : null;
}
