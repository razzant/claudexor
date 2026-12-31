import { join } from "node:path";
import type { ArtifactStore } from "@claudexor/artifact-store";
import { supportsModelContextSelectors, type HarnessAdapter } from "@claudexor/core";
import type { EventLog } from "@claudexor/event-log";
import {
  CLAUDE_RESUME_JOURNAL_UNAVAILABLE,
  type GlobalConfig,
  isModelContextSelector,
  isModelFamilySelector,
  makeOutcomeFacts,
  type RunFailure,
  type QuotaRefusal,
  type RunFailureCode,
} from "@claudexor/schema";
import { accountPoolRows } from "./account-pool.js";
import type { CandidateRun } from "./candidateEvidence.js";
import type { ContinuityTerminalFacts } from "./continuity-terminal.js";
import { harnessFailureNextActions } from "./harnessFailure.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import { declaredFailure, writeFailure } from "./runTerminalResults.js";
import { exactRoundIdentity, hasCandidateChanges } from "./secretDiff.js";
import { loginRefused, tryFailures } from "./transientClassify.js";

/**
 * Classify typed routing refusal separately from provider availability.
 *
 * Quota admission runs HERE, during routing, so that the account which will
 * actually spawn is the one whose windows are checked (an opt-in default-subject
 * rotation has to pick its ready profile before the budget router filters the
 * exhausted default away). That placement means a typed refusal thrown by the
 * profile preflight — `subscription_window_exhausted` and its `resetsAt` — never
 * reaches the per-slot catch that records a candidate's `declaredFailure`, so
 * the routing terminal is the only place left that can state it. Dropping it
 * here would hand a scheduler `code: null` and leave it parsing prose for the
 * one fact it needs: when to come back.
 */
export function routingFailureClassification(err: unknown): {
  category: "config_error" | "harness_unavailable";
  code: RunFailureCode | null;
  resetsAt: string | null;
  quotaRefusal?: QuotaRefusal;
  credentialReadiness?: RunFailure["credentialReadiness"];
  nextActions?: string[];
} {
  const isPreflightRefusal =
    !!err &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === "routing_preflight_refused";
  if (isPreflightRefusal) {
    // `routing_preflight_refused` is deliberately NOT a RunFailureCode: it is a
    // classification marker, not a sub-code, so the terminal keeps `code: null`
    // here exactly as it did before.
    return {
      category: "config_error",
      code: null,
      resetsAt: null,
      nextActions: harnessFailureNextActions("config_error"),
    };
  }
  const declared = declaredFailure(err);
  return {
    // A thrower that declared its own category outranks the default, and the
    // schema validates it, so an unrelated error carrying a stray `category`
    // property cannot smuggle in a bogus classification.
    category: declared.category === "config_error" ? "config_error" : "harness_unavailable",
    code: declared.code,
    resetsAt: declared.resetsAt,
    ...(declared.quotaRefusal ? { quotaRefusal: declared.quotaRefusal } : {}),
    ...(declared.credentialReadiness ? { credentialReadiness: declared.credentialReadiness } : {}),
    ...(declared.nextActions ? { nextActions: declared.nextActions } : {}),
  };
}

/**
 * The whole routing-catch terminal, written once instead of per strategy.
 *
 * Every strategy's routing catch wrote the identical twenty-nine lines — the
 * context_error note, the classified failure record, the diagnostic summary and
 * the two lifecycle events — differing only in the mode label printed into the
 * summary. Four copies is four places for the next routing field to be added to
 * three of them, which is exactly how `code`/`resetsAt` reached the terminal
 * late. The caller keeps its own `return`, because the result shape is the one
 * thing that genuinely differs between strategies.
 */
export function writeRoutingFailureTerminal(
  store: ArtifactStore,
  paths: ReturnType<ArtifactStore["runPaths"]>,
  log: EventLog,
  run: { runId: string; modeLabel: string; message: string; err: unknown },
): void {
  store.writeText(
    join(paths.contextDir, "context_error.md"),
    `# Routing Error\n\n${run.message}\n`,
  );
  // A routing preflight refusal is a config_error, not harness_unavailable
  // (A-1/#22): classify identically across every strategy's routing catch.
  const routingFailure = routingFailureClassification(run.err);
  writeFailure(store, paths, {
    ...routingFailure,
    phase: "routing",
    safeMessage: run.message,
    runDir: paths.root,
  });
  store.writeText(
    join(paths.finalDir, "summary.md"),
    `# Run ${run.runId} (${run.modeLabel})\n\n- Lifecycle: failed\n- Phase: routing\n\n${run.message}\n`,
  );
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  log.emit("run.failed", {
    lifecycle: "failed",
    facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
    reason: "harness_failed",
    phase: "routing",
    error: run.message,
    failure_ref: "final/failure.yaml",
  });
}

/**
 * The reviewer-panel preflight terminal: the same artifacts as a routing refusal,
 * written before any candidate spends money. The caller keeps its own result shape.
 */
export async function writeReviewerPreflightFailure(
  store: ArtifactStore,
  paths: ReturnType<ArtifactStore["runPaths"]>,
  log: EventLog,
  run: { runId: string; mode: string; message: string; err?: unknown },
): Promise<void> {
  await store.writeTextAsync(
    join(paths.contextDir, "context_error.md"),
    `# Reviewer Panel Error\n\n${run.message}\n`,
  );
  // A reviewer whose chosen model needs a selection it cannot get (a pinned
  // account listing no member of its `family/<key>`, an effort the family
  // cannot take) keeps the lane's own typed refusal, not a generic outage; one
  // whose resolved member is already spent keeps its typed quota refusal, and
  // one whose every account's member is spent keeps the pool's earliest reset.
  const declared = declaredFailure(run.err);
  const selection = declared.code === "model_selection_required";
  const quota = !selection && declared.quotaRefusal ? declared : null;
  const pool = declared.code === "credential_pool_exhausted" ? declared : null;
  writeFailure(store, paths, {
    phase: "review_preflight",
    category: selection ? "config_error" : "harness_unavailable",
    ...(selection ? { code: "model_selection_required" as const } : {}),
    ...(quota
      ? { code: quota.code, resetsAt: quota.resetsAt, quotaRefusal: quota.quotaRefusal }
      : {}),
    ...(pool ? { code: pool.code, resetsAt: pool.resetsAt } : {}),
    safeMessage: run.message,
    runDir: paths.root,
  });
  await store.writeTextAsync(
    join(paths.finalDir, "summary.md"),
    `# Run ${run.runId} (${run.mode})\n\n- Lifecycle: failed\n- Phase: review preflight\n\n${run.message}\n`,
  );
  log.emit("output.ready", { kind: "summary", path: "final/summary.md", state: "diagnostic" });
  log.emit("run.failed", {
    lifecycle: "failed",
    facts: makeOutcomeFacts("failed", { reason: "harness_failed" }),
    reason: "harness_failed",
    phase: "review_preflight",
    error: run.message,
    failure_ref: "final/failure.yaml",
  });
}

/** A `family/<key>` model (or, where the adapter expands it, a `context/`
 * selector) this lane chose (its routing model, else the harness default) was
 * refused before the task was sent: no configured fallback model or later
 * harness stands in for the chosen selection (a runtime failure keeps its fallback). */
export function familySelectionRefused(
  failure: { code: string | null; preparationRefused?: true } | undefined,
  routingModels: Record<string, string | null | undefined>,
  routed: {
    adapter: { id: string } & Partial<Pick<HarnessAdapter, "modelContexts">>;
    settings?: { defaultModel: string | null } | null;
  },
): boolean {
  const model = routingModels[routed.adapter.id] ?? routed.settings?.defaultModel ?? null;
  const context = supportsModelContextSelectors(routed.adapter) && isModelContextSelector(model);
  return failure?.code === "model_selection_required" && (isModelFamilySelector(model) || context);
}

/** A new dispatch cannot repair a local journal refusal or restore a revoked agy grant. */
export function dispatchFallbackStopped(
  ...args: Parameters<typeof familySelectionRefused>
): boolean {
  const code = args[0]?.code;
  return (
    (args[2].adapter.id === "agy" && args[0]?.preparationRefused === true) ||
    code === CLAUDE_RESUME_JOURNAL_UNAVAILABLE ||
    code === "native_attachment_unavailable" ||
    code === "delivery_unknown" ||
    code === "provider_refused" ||
    familySelectionRefused(...args)
  );
}

/** The vendor kept the model from the run's own input: no other model on that account could read it. */
const inputUnread = (telemetry: CandidateRun["telemetry"]): boolean =>
  tryFailures(telemetry).some((failure) => failure.ownInputUnread);

/** Whether the login rules out `fallback_model`, which sends the same prompt again. It does when
 * the vendor would not let the model open the run's own input: another model could not either. The
 * vendor's final refusal of the login does once the attempt did work of its own (unknown counts as
 * work), and where only a refused login is left to choose: a pin, an account without a row, every
 * row refused. Another enabled row is only a candidate: its admission may still refuse it. */
export function loginEndsFallback(
  last: Pick<ContinuityTerminalFacts, "worked"> & { telemetry: CandidateRun["telemetry"] },
  lane: Pick<RoutedAdapter, "adapter" | "refusedLogins">,
  input: Pick<RunInput, "credentialProfileId">,
  config: Pick<GlobalConfig, "credential_profiles">,
): boolean {
  if (inputUnread(last.telemetry)) return true;
  if (!loginRefused(last.telemetry)) return false;
  const refused = lane.refusedLogins;
  if (last.worked !== false || input.credentialProfileId != null || !refused?.size) return true;
  const rows = accountPoolRows(config.credential_profiles, lane.adapter.id);
  return rows.every((row) => refused.has(row.profile_id));
}

/** The same for another repair round, which may still pass to another harness: `denied` collects
 * those whose login was refused. A tree unlike the previous round's (in round one, the run's base)
 * is work too, with or without an event; so is one whose capture cannot show everything. */
export function loginEndsRepair(
  run: CandidateRun,
  previous: CandidateRun | undefined,
  denied: Set<string>,
): boolean {
  // Even an unchanged tree cannot rule out a command with external effects.
  if (inputUnread(run.telemetry)) return true;
  if (!loginRefused(run.telemetry)) return false;
  denied.add(run.harnessId);
  const left = exactRoundIdentity(run);
  if (run.worked !== false || left === null) return true;
  return previous ? left !== exactRoundIdentity(previous) : hasCandidateChanges(run);
}
