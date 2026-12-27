import type { HarnessRunSpec } from "@claudexor/schema";
import type { AttemptTelemetry } from "./attemptTelemetry.js";
import { newAttemptOutputMarkers } from "./attemptOutputMarkers.js";

/** Arm the send boundary on this spec only. A fallback has its own telemetry. */
export function watchRecoverySend(t: AttemptTelemetry, spec: HarnessRunSpec): void {
  t.recoveryTurn ??= "pending";
  spec.extra["observeRecoverySend"] = () => {
    t.recoverySend ??= { sawRootProgress: false };
  };
}

/**
 * A3 per-try isolation, shared by the Agent and Ask/report loops: what a native
 * retry of the same attempt must not inherit. Progress markers restart, and the
 * catalog proof ends: it certified the try whose event set observedModel, and
 * a later try (a continuation, a transient retry or a rotated account) may run
 * another model or report none. observedModel stays first-wins, and a proof
 * only ever comes from the event that set it, so no later try's proof is
 * paired with an earlier try's string. The vendor's own failure evidence is the
 * try's too: a later try that ends without it (a crash, a cancel, an early stop)
 * never speaks with an earlier try's cause (#414). So is the selected Browser's
 * startup (#215), the native context window, the effort resolution and the thread
 * session (INV-137): a later process reports its own or nothing. The classified
 * failures stay on record; only where this try's begin moves (`tryFailures`).
 */
export function beginNativeRetry(t: AttemptTelemetry, next?: HarnessRunSpec): void {
  // Specs copy extra. Each further try in this recovery needs its own proof
  // of dispatch and progress, even a continuation after a successful start.
  if (next) {
    delete next.extra["observeRecoverySend"];
    const replacement = !next.resume_session_id && t.missingResume?.tryId === next.session_id;
    if (!t.recoverySend && (replacement || t.recoveryTurn)) watchRecoverySend(t, next);
  }
  delete t.missingResume;
  delete t.recoverySend;
  t.tryStart = t.transientFailures.length;
  t.outputMarkers = newAttemptOutputMarkers();
  t.observedModelCatalogMatch = null;
  t.lastNativeModel = null;
  t.vendorFailure = null;
  t.tryQuotaRefusal = false;
  t.browser.startup = null;
  delete t.nativeContextWindow;
  delete t.effortResolution;
  delete t.keepSession;
  delete t.moveLaneOn;
}
