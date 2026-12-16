import type {
  ActiveTaskContract,
  EffortHint,
  ExternalContextPolicy,
  PromptCacheTtl,
  ReasoningMode,
} from "@claudexor/schema";
import {
  ReasoningModeUnsupportedError,
  type HarnessAdapter,
  type PreparedHarnessProcessing,
} from "@claudexor/core";
import type { RoutedAdapter } from "./orchestrator.js";
import { routePromptCacheTtl } from "./prompt-cache-routing.js";

/** The per-lane knobs every task-producing spec is built from. */
export interface RouteSpecKnobs {
  model: string | null;
  fallbackFrom?: string | null;
  effort: EffortHint | null;
  processing?: PreparedHarnessProcessing;
  processingAllowPaid?: boolean;
  promptCacheTtl?: PromptCacheTtl;
  reasoningMode?: ReasoningMode;
  webPolicy: ExternalContextPolicy;
  maxTurns: number | null;
  toolsAllow: string[];
  toolsDeny: string[];
  ignored: string[];
}

/** An exact reasoning mode runs only on an adapter that declares it: checked when
 * the strict lane is routed (before any lease) and again at every spec build. */
export function assertReasoningModeDeclared(
  adapter: Pick<HarnessAdapter, "id" | "capabilityProfile"> | undefined,
  mode: ReasoningMode | undefined,
): void {
  if (mode && adapter && !adapter.capabilityProfile?.reasoning_modes?.includes(mode))
    throw new ReasoningModeUnsupportedError(
      `reasoningMode=${mode} is not declared by harness ${adapter.id}; the run is refused rather than run at another level`,
    );
}

/** Freeze the same per-lane model and knobs used by every execution path. */
export function routeSpecKnobs(
  routed: Pick<
    RoutedAdapter,
    | "adapter"
    | "settings"
    | "supportsMaxTurns"
    | "supportsToolLists"
    | "processing"
    | "processingAllowPaid"
  >,
  contract: ActiveTaskContract,
  overrideModel?: string,
  effortHint?: EffortHint,
): RouteSpecKnobs {
  const s = routed.settings;
  const contractPolicy = contract.external_context.policy;
  const ignored: string[] = [];
  let maxTurns: number | null = null;
  let toolsAllow: string[] = [];
  let toolsDeny: string[] = [];
  // Run-level cap beats per-harness settings (specific beats general).
  const requestedMaxTurns = contract.max_turns ?? s?.maxTurns ?? null;
  if (requestedMaxTurns) {
    if (routed.supportsMaxTurns) maxTurns = requestedMaxTurns;
    else
      ignored.push(
        `max_turns=${requestedMaxTurns} (manifest capabilities.max_turns=false for ${routed.adapter.id})`,
      );
  }
  if ((s?.toolsAllow.length ?? 0) > 0 || (s?.toolsDeny.length ?? 0) > 0) {
    if (routed.supportsToolLists) {
      toolsAllow = s?.toolsAllow ?? [];
      toolsDeny = s?.toolsDeny ?? [];
    } else {
      ignored.push(
        `tools_allow/tools_deny (manifest capabilities.tool_lists=false for ${routed.adapter.id})`,
      );
    }
  }
  const promptCache = routePromptCacheTtl(routed.adapter, contract.prompt_cache_ttl);
  if (promptCache.ignored) ignored.push(promptCache.ignored);
  // The per-harness web default applies only when the run-level policy is the
  // default "auto"; an explicit run policy always wins.
  const webPolicy = contractPolicy === "auto" && s?.web ? s.web : contractPolicy;
  // Harness-scoped model resolution (INV-103): explicit per-attempt
  // override (budget downgrade / fallback retry) beats the contract's
  // per-harness map, which beats the per-harness settings default. There is
  // no run-global model.
  const defaultModel = contract.routing_models[routed.adapter.id] ?? s?.defaultModel ?? null;
  const model = (contract.strict_model ? undefined : overrideModel) ?? defaultModel;
  // The effort PREFERENCE travels to the route unchanged (INV-105): discovery
  // describes the DEFAULT account, so only the final route may resolve it — a
  // knob adapter against the catalog of the profile env its child runs in, the
  // engine as `omitted` for a route without a knob — and that one resolution is
  // what the receipt and the disclosure record. The contract's FROZEN per-lane
  // effort (QA-035) wins so Exact Retry replays it without re-reading settings;
  // `effortHint`/settings apply only to an unfrozen lane.
  //
  // An exact reasoning mode (strict singleton route) is that lane's whole effort
  // choice: never ranked, clamped or dropped, and no frozen, hinted or Settings effort competes.
  const reasoningMode = contract.reasoning_mode;
  assertReasoningModeDeclared(routed.adapter, reasoningMode);
  const effort = reasoningMode
    ? null
    : (contract.routing_efforts[routed.adapter.id] ?? effortHint ?? s?.effort ?? null);
  return {
    model,
    ...(model !== defaultModel ? { fallbackFrom: defaultModel } : {}),
    effort,
    ...(reasoningMode ? { reasoningMode } : {}),
    processing: routed.processing,
    processingAllowPaid: routed.processingAllowPaid,
    promptCacheTtl: promptCache.ttl,
    webPolicy,
    maxTurns,
    toolsAllow,
    toolsDeny,
    ignored,
  };
}
