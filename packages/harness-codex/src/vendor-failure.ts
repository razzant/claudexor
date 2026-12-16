import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { codexUsageRefusal } from "./retry-signals.js";
import { codexTranscriptVendorFailure } from "./transcript.js";

/**
 * Reconcile evidence once at the terminal, after the process drained. An
 * app-server error can carry a wire limit, but a typed same-turn rollout may
 * contradict it. Do not yield that limit to retry/rotation before comparing.
 * Legacy `exec --json` has no reliable native turn ID: keep its rollout
 * diagnostic, but its spawn-second fence alone cannot authorize a limit.
 */
export async function* withCodexVendorFailure(
  events: AsyncIterable<HarnessEvent>,
  spec: HarnessRunSpec,
  env: Record<string, string | null | undefined>,
  threadId: () => string | undefined,
): AsyncGenerator<HarnessEvent> {
  // `events` is lazy: take the cutoff before its first pull starts the child.
  const spawnedNotBeforeMs = Date.now();
  let wireRefusal: HarnessEvent | undefined;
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

      // The runner yields a wire refusal immediately before its completion. A
      // stream ending without that boundary does not authorize another send.
      const carried = wireRefusal !== undefined;
      if (wireRefusal) {
        const { rate_limit: _limit, ...diagnostic } = wireRefusal;
        const settled = failed && bound && !conflict ? wireRefusal : diagnostic;
        wireRefusal = undefined;
        yield settled;
      }
      if (ev.type === "error" && ev.rate_limit?.reopening === "unknown") {
        wireRefusal = ev;
        continue;
      }
      if (vendor && (!conflict || wireLimit) && (vendor.code || !wire?.code)) {
        const refusal = bound && !carried && !conflict ? rolloutRefusal : null;
        yield {
          ...ev,
          ...(refusal ? { rate_limit: refusal } : {}),
          payload: { ...ev.payload, vendor_failure: vendor },
        };
      } else yield ev;
    }
  } finally {
    if (wireRefusal) {
      const { rate_limit: _limit, ...diagnostic } = wireRefusal;
      yield diagnostic;
    }
  }
}
