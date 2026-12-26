import {
  CONTROL_FAILURE_CODES_VERSION,
  knowsFailureCode,
  type FailureCodesVersion,
  type RunFailure,
} from "./control-run-failure.js";
import type { ControlThreadTurn } from "./control.js";
import type { DecisionRecord, RunOutcomeFacts } from "./decision.js";
import { ControlRouteInfo, readDecidingRoute } from "./route-model.js";
import type { RunFacts } from "./run-facts.js";
import type { ThreadHistoryPage } from "./thread-history.js";

interface RunFactHolder {
  route?: ControlRouteInfo | null;
  outcomeFacts?: RunOutcomeFacts | null;
  failure?: RunFailure | null;
  runFacts?: RunFacts | null;
  decision?: DecisionRecord | null;
}

const engineStop = (facts: RunOutcomeFacts): RunOutcomeFacts =>
  facts.reason === "run_deadline_expired" ? { ...facts, reason: "host_cancelled" } : facts;

/** Keep category, message and next actions when dropping vocabulary the reader cannot decode. */
function releasedFailure(failure: RunFailure, version?: FailureCodesVersion): RunFailure {
  const newCode = failure.code !== null && !knowsFailureCode(failure.code, version);
  const refusal = failure.requestRefusal;
  const newRefusal =
    refusal !== undefined &&
    (!knowsFailureCode(refusal.kind, version) ||
      (refusal.kind === "delivery_unknown" &&
        refusal.source !== "raw_api_post" &&
        version !== "3" &&
        version !== CONTROL_FAILURE_CODES_VERSION) ||
      (refusal.kind === "provider_refused" &&
        refusal.source !== "raw_api_answer" &&
        version !== CONTROL_FAILURE_CODES_VERSION));
  if (!newCode && !newRefusal) return failure;
  const { requestRefusal, ...readable } = failure;
  return {
    ...readable,
    ...(newRefusal ? {} : requestRefusal ? { requestRefusal } : {}),
    code: newCode ? null : failure.code,
  };
}

/** Released readers reject new closed-set deadline values, failure codes or route keys.
 * Preserve the stop category (never user Stop or maxSeconds) and the failure category,
 * and leave the recorded facts intact. */
export function runFactsForReader<T extends RunFactHolder>(
  run: T,
  readsDeadline: boolean,
  routeReceipt = false,
  failureCodes?: FailureCodesVersion | boolean,
): T {
  // The original boolean opt-in knows vocabulary 1, not later additions.
  const version =
    typeof failureCodes === "boolean" ? (failureCodes ? "1" : undefined) : failureCodes;
  let readable = run;
  if (!routeReceipt && run.route) {
    const { requestedModel, observedModel, harnessId, verified } = run.route;
    readable = { ...readable, route: { requestedModel, observedModel, harnessId, verified } };
  }
  if (!routeReceipt && (run.failure?.credentialReadiness || run.failure?.attemptIsAuthor)) {
    const { credentialReadiness: _enriched, attemptIsAuthor: _author, ...failure } = run.failure;
    readable = { ...readable, failure };
  }
  if (version !== CONTROL_FAILURE_CODES_VERSION && readable.failure) {
    const failure = releasedFailure(readable.failure, version);
    if (failure !== readable.failure) readable = { ...readable, failure };
  }
  if (readsDeadline) return readable;
  run = readable;
  return {
    ...run,
    ...(run.outcomeFacts ? { outcomeFacts: engineStop(run.outcomeFacts) } : {}),
    ...(run.failure?.code === "run_deadline_expired"
      ? { failure: { ...run.failure, code: null } }
      : {}),
    ...(run.runFacts
      ? { runFacts: { ...run.runFacts, outcome: engineStop(run.runFacts.outcome) } }
      : {}),
    ...(run.decision
      ? { decision: { ...run.decision, facts: engineStop(run.decision.facts) } }
      : {}),
  };
}

/**
 * Unlike an older run summary, every released history turn bound its route to the
 * run's `final_attempt_id`, so the harness is the deciding one. Its model was that
 * attempt's first report: it names the answer only in a Plan, whose final attempt
 * (solo or Council merge) makes one native call. Elsewhere a retry may have answered.
 */
function readTurnRoute(value: unknown, mode: string | null | undefined): ControlRouteInfo | null {
  const route = ControlRouteInfo.safeParse(value).data;
  if (!route || route.adapterHandoff !== undefined) return route ?? null;
  const { requestedModel, harnessId, observedModel, verified } = route;
  return mode === "plan"
    ? { requestedModel, harnessId, observedModel, verified }
    : { requestedModel, harnessId, observedModel: null, verified: false };
}

/** A thread read's own opt-in to `continuity.degraded`. Released strict clients already send the
 * capabilities header for deadline facts, so that header cannot carry this key as well. */
export const CONTROL_CONTINUITY_DEGRADED_HEADER = "x-claudexor-continuity-degraded";

/** The released turn has no `continuity.degraded` and forbids new keys: a reader that did not
 * opt in gets the rest of that disclosure. The recorded turn keeps it. */
export function continuityForReader<T extends Pick<ControlThreadTurn, "continuity">>(
  turn: T,
  readsDegraded: boolean,
): T {
  if (readsDegraded || !turn.continuity?.degraded) return turn;
  const { degraded: _newer, ...released } = turn.continuity;
  return { ...turn, continuity: released };
}

/** Project a bounded page without re-reading turns or changing its cursors. The released
 * head card had no route at all; turn rows had the four original route keys. */
export function threadHistoryForReader(
  page: ThreadHistoryPage,
  {
    routeReceipt,
    readsDeadline,
    readsDegraded,
    readsClaudeReplies,
    readsAttachments,
    failureCodes: version,
    readsFailureCodes,
  }: {
    routeReceipt: boolean;
    readsDeadline?: boolean;
    /** The opt-in to a turn's `continuity.degraded`; no other opt-in implies it. */
    readsDegraded?: boolean;
    readsClaudeReplies?: boolean;
    readsAttachments?: boolean;
    failureCodes?: FailureCodesVersion | undefined;
    /** Legacy vocabulary-1 opt-in; an explicit failureCodes version takes precedence. */
    readsFailureCodes?: boolean;
  },
): ThreadHistoryPage {
  const failureCodes = version ?? readsFailureCodes;
  const project = <T extends RunFactHolder>(run: T, route: ControlRouteInfo | null): T =>
    runFactsForReader(
      run.route ? { ...run, route } : run,
      readsDeadline === true,
      routeReceipt,
      failureCodes,
    );
  const { headRun } = page.header;
  return {
    ...page,
    header: headRun
      ? {
          ...page.header,
          headRun: {
            ...headRun,
            run: routeReceipt
              ? project(headRun.run, readDecidingRoute(headRun.run.route))
              : runFactsForReader(
                  withoutHeadRoute(headRun.run),
                  readsDeadline === true,
                  false,
                  failureCodes,
                ),
          },
        }
      : page.header,
    turns: page.turns.map((recorded) => {
      const row = continuityForReader(recorded, readsDegraded === true);
      const turn =
        !readsAttachments && row.attachments !== undefined ? withoutAttachments(row) : row;
      if (!turn.run) return turn;
      const { claudeTurnReplies, agyUnconfirmedAttachmentReadCount, ...released } = turn.run;
      const route = readTurnRoute(released.route, released.mode);
      return {
        ...turn,
        run: project(
          {
            ...released,
            ...(readsClaudeReplies && claudeTurnReplies !== undefined ? { claudeTurnReplies } : {}),
            ...(readsAttachments && agyUnconfirmedAttachmentReadCount !== undefined
              ? { agyUnconfirmedAttachmentReadCount }
              : {}),
          },
          route,
        ),
      };
    }),
  };
}

function withoutHeadRoute<T extends RunFactHolder>({ route: _route, ...run }: T) {
  return run;
}

function withoutAttachments({
  attachments: _attachments,
  ...turn
}: ThreadHistoryPage["turns"][number]) {
  return turn;
}
