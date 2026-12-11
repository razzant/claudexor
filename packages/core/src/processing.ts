import {
  EffortResolution,
  ProcessingReceipt,
  ProcessingCostBasis,
  type HarnessRunSpec,
} from "@claudexor/schema";
import type {
  HarnessAdapter,
  HarnessProcessingSpec,
  PreparedHarnessProcessing,
} from "./adapter.js";
import { abortSignalFromSpec } from "./runloop.js";
import { assertCredentialBindingFence } from "./credential-binding-fence.js";

/** Shared fallback for adapters without service controls. Never changes model,
 * effort, credential route, or output policy. Native observations stay unknown.
 * An adapter whose effort rides the model id returns its effort receipt from
 * the same call; it is validated here and travels with the prepared result. */
export async function prepareHarnessProcessing(
  adapter: HarnessAdapter,
  spec: HarnessProcessingSpec,
): Promise<PreparedHarnessProcessing> {
  const prepared: PreparedHarnessProcessing = adapter.prepareProcessing
    ? await adapter.prepareProcessing(spec)
    : {
        model: spec.model,
        receipt: {
          requested: spec.preference ?? null,
          submitted: null,
          submittedNative: null,
          observed: "unknown" as const,
          observedNative: [],
          reason: "processing_control_unavailable",
          source: "adapter-capability",
        },
        costBasis: { nativeMode: null, kind: "unknown" as const, source: "adapter-capability" },
      };
  const receipt = ProcessingReceipt.parse(prepared.receipt);
  return {
    model: prepared.model,
    receipt,
    costBasis: ProcessingCostBasis.parse(prepared.costBasis),
    ...(prepared.effort ? { effort: EffortResolution.parse(prepared.effort) } : {}),
    ...(prepared.catalog ? { catalog: prepared.catalog } : {}),
  };
}

/** Runtime-only callback owned by the caller's existing budget lease. It sees
 * the exact prepared spec, after account/model resolution and before spawn. */
export type ProcessingAdmission = (spec: HarnessRunSpec) => void | Promise<void>;

// Native observation for this in-process admission only. A serialized run spec
// cannot supply it; normal object spreads within the admission chain preserve it.
const CONFIRMED_NATIVE_MODEL = Symbol("confirmedNativeModel");
type NativeAdmissionSpec = HarnessRunSpec & { [CONFIRMED_NATIVE_MODEL]?: string };

/** The model id a confirmed native conversation reported, attached by an
 * adapter to the spec of an in-call continuation's admission; null when none
 * was attached. Quota admission judges a send whose model is otherwise
 * implicit by it; it never selects or changes the route. */
export function confirmedNativeModel(spec: HarnessRunSpec): string | null {
  return (spec as NativeAdmissionSpec)[CONFIRMED_NATIVE_MODEL] ?? null;
}

/** The synchronous part of {@link admitPreparedProcessing} alone, for the
 * moment right before spawn after the caller's own async preparation: throws
 * `credential_binding_changed` when an observed execution's binding moved.
 * Never re-runs `processingAdmission`; a spec outside an observed execution
 * carries no fence and passes. */
export function assertProcessingBindingCurrent(spec: HarnessRunSpec): void {
  assertCredentialBindingFence(spec);
}

/** Admit one native send. Inside an observed execution (an in-call
 * continuation) the execution's credential binding must still be current
 * first; `facts.confirmedModel` is what that execution's confirmed
 * conversation reported as its model. */
export async function admitPreparedProcessing(
  spec: HarnessRunSpec,
  facts: { confirmedModel?: string | null } = {},
): Promise<void> {
  if (abortSignalFromSpec(spec)?.aborted) return;
  assertCredentialBindingFence(spec);
  const admission = spec.extra["processingAdmission"];
  if (typeof admission !== "function") return;
  const confirmed = facts.confirmedModel?.trim();
  const actual: NativeAdmissionSpec = confirmed
    ? { ...spec, [CONFIRMED_NATIVE_MODEL]: confirmed }
    : spec;
  await (admission as ProcessingAdmission)(actual);
}
