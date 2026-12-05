/**
 * The bounded per-run read behind `GET /v2/daemon/route-health`. Route health
 * needs four facts of a terminal run (its settled route, its failure record,
 * its primary harness and its effective access) and nothing else of the run
 * card, so it never goes through the shared summarizer, which also projects
 * budgets from the whole event journal and reads artifacts without a size
 * limit. This read opens at most four small engine artifacts, each capped at
 * ROUTE_HEALTH_ARTIFACT_MAX_BYTES, and never the event journal: the work
 * product only for a deep scan whose synthesis was skipped, where it names the
 * scout that produced the report, as on the run card. An artifact
 * that is absent, malformed or over the cap counts as absent, so the run
 * falls back along the contract's attribution order, down to unknown. It runs
 * in the shared bulk worker (job kind `route-facts`), off the control plane.
 */
import {
  RunFailure,
  RunTelemetry,
  TaskContract,
  WorkProduct,
  type ControlRunSummary,
} from "@claudexor/schema";
import { safeReadStructuredArtifact } from "./run-artifact-read.js";
import { controlRoute } from "./run-card-facts.js";
import { paramsRecord, type DaemonRunRecord } from "./run-record.js";

/** Read allowance per artifact; a larger artifact counts as absent. */
export const ROUTE_HEALTH_ARTIFACT_MAX_BYTES = 1_048_576;

/** The run-card fields route health reads, and only those. */
export type RouteHealthFacts = Pick<
  ControlRunSummary,
  "route" | "failure" | "primaryHarness" | "effectiveAccess" | "error"
>;

function bounded<T>(
  record: DaemonRunRecord,
  relPath: string,
  schema: { parse(value: unknown): T },
): T | null {
  try {
    return safeReadStructuredArtifact(record, relPath, schema, ROUTE_HEALTH_ARTIFACT_MAX_BYTES);
  } catch (error) {
    // Over the allowance, or rewritten mid-read: absent, like a missing file.
    if ((error as { status?: number }).status === 503) return null;
    throw error;
  }
}

/**
 * A failure record written before `attemptIsAuthor` may name the first of several
 * failed candidates. Its harness owns the run only when it was the run's one lane:
 * every recorded attempt used it, or, without readable attempts, the request pool
 * held nothing else. A budget denial names the exact lane it refused, and a
 * failure that names no attempt was attributed by its own writer: both keep it.
 */
function provenFailureHarness(
  failure: RunFailure,
  telemetry: RunTelemetry | null,
  pool: unknown,
): RunFailure {
  if (failure.attemptId === null || failure.attemptIsAuthor || failure.phase === "budget")
    return failure;
  const recorded = telemetry?.attempts.map((attempt) => attempt.harness_id) ?? [];
  const lanes: unknown[] = recorded.length > 0 ? recorded : Array.isArray(pool) ? pool : [];
  const proven = lanes.length > 0 && lanes.every((lane) => lane === failure.harnessId);
  return proven ? failure : { ...failure, harnessId: null };
}

export function routeHealthFactsOf(record: DaemonRunRecord): RouteHealthFacts {
  const params = paramsRecord(record);
  const telemetry = bounded(record, "final/telemetry.yaml", RunTelemetry);
  // Access truth comes from engine artifacts only, as on the run card; the
  // task contract is read only when telemetry names no effective access.
  const effectiveAccess =
    telemetry?.effective_access ??
    bounded(record, "context/task.yaml", TaskContract)?.access.effective_profile;
  // The run card's failure rule (run-card-facts readFailure) with a bounded read:
  // a typed failure record, else the job error as an unknown-category failure.
  const failure =
    bounded(record, "final/failure.yaml", RunFailure) ??
    (record.error
      ? RunFailure.parse({
          category: "unknown",
          safeMessage: record.error,
          runDir: record.runDir ?? null,
        })
      : null);
  const product =
    telemetry?.deep_scan_synthesis?.status === "skipped"
      ? bounded(record, "final/work_product.yaml", WorkProduct)
      : null;
  return {
    route: controlRoute(
      telemetry,
      params,
      failure,
      product?.kind === "report" ? product.producer_attempt_id : undefined,
    ),
    failure: failure && provenFailureHarness(failure, telemetry, params["harnesses"]),
    primaryHarness:
      typeof params["primaryHarness"] === "string" ? params["primaryHarness"] : undefined,
    effectiveAccess,
    error: record.error,
  };
}
