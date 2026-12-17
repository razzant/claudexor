import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { codexUsageRefusal } from "./retry-signals.js";
import { codexTranscriptVendorFailure } from "./transcript.js";

function wireDiagnostic(event: HarnessEvent, appServer: boolean): HarnessEvent {
  const { rate_limit: _limit, ...diagnostic } = event;
  if (appServer) delete diagnostic.transient;
  return diagnostic;
}

/**
 * Reconcile evidence once at the terminal, after the process drained. An
 * app-server terminal error can carry a wire limit or transport retry signal,
 * but a typed same-turn rollout may contradict it. Compare before yielding.
 * Legacy `exec --json` has no reliable native turn ID: keep its rollout
 * diagnostic, but its spawn-second fence alone cannot authorize a limit.
 */
export async function* withCodexVendorFailure(
  events: AsyncIterable<HarnessEvent>,
  spec: HarnessRunSpec,
  env: Record<string, string | null | undefined>,
  threadId: () => string | undefined,
  { appServer = false } = {},
): AsyncGenerator<HarnessEvent> {
  // `events` is lazy: take the cutoff before its first pull starts the child.
  const spawnedNotBeforeMs = Date.now();
  let wireError: HarnessEvent | undefined;
  try {
    for await (const ev of events) {
      const turnId = ev.payload?.["native_turn_id"];
      const bound = typeof turnId === "string" && turnId !== "";
      const failed =
        ev.type === "completed" &&
        !ev.aborted &&
        ev.payload?.["harness_reported_error"] === true &&
        ev.payload["native_failure_unproven"] !== true;
      const legacyExec = turnId === undefined && !spec.reasoning_mode;
      const vendor =
        failed && (bound || legacyExec) && spec.evidence_policy !== "stream_only"
          ? codexTranscriptVendorFailure(
              env["CODEX_HOME"],
              threadId(),
              spawnedNotBeforeMs,
              bound ? turnId : undefined,
            )
          : null;
      const wire = ev.payload?.["vendor_failure"] as { code?: unknown } | undefined;
      const rolloutRefusal = codexUsageRefusal(vendor?.code);
      const wireLimit = codexUsageRefusal(wire?.code);
      const conflict =
        bound &&
        !!vendor?.code &&
        typeof wire?.code === "string" &&
        !!wireLimit !== !!rolloutRefusal;

      // These terminal errors immediately precede completion; a stream ending
      // without that boundary does not authorize another send.
      const carriedLimit = wireError?.rate_limit?.reopening === "unknown";
      if (wireError) {
        let settled = wireError;
        if (!failed || !bound || conflict) settled = wireDiagnostic(wireError, appServer);
        else if (
          appServer &&
          wireError.transient &&
          (wireLimit || rolloutRefusal || carriedLimit)
        ) {
          const { transient: _retry, ...withoutRetry } = wireError;
          settled = withoutRetry;
        }
        wireError = undefined;
        yield settled;
      }
      if (
        ev.type === "error" &&
        (ev.rate_limit?.reopening === "unknown" || (appServer && ev.transient))
      ) {
        wireError = ev;
        continue;
      }
      if (vendor && (!conflict || wireLimit) && (vendor.code || !wire?.code)) {
        const refusal = bound && !carriedLimit && !conflict ? rolloutRefusal : null;
        yield {
          ...ev,
          ...(refusal ? { rate_limit: refusal } : {}),
          payload: { ...ev.payload, vendor_failure: vendor },
        };
      } else yield ev;
    }
  } finally {
    if (wireError) yield wireDiagnostic(wireError, appServer);
  }
}
