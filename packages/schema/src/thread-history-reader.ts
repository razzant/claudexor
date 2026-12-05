import type { RunFailure } from "./control-run-failure.js";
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

/** Released readers reject new closed-set deadline values or route keys. Preserve the
 * stop category (never user Stop or maxSeconds) and leave the recorded facts intact. */
export function runFactsForReader<T extends RunFactHolder>(
  run: T,
  readsDeadline: boolean,
  routeReceipt = false,
): T {
  let readable = run;
  if (!routeReceipt && run.route) {
    const { requestedModel, observedModel, harnessId, verified } = run.route;
    readable = { ...readable, route: { requestedModel, observedModel, harnessId, verified } };
  }
  if (!routeReceipt && (run.failure?.credentialReadiness || run.failure?.attemptIsAuthor)) {
    const { credentialReadiness: _enriched, attemptIsAuthor: _author, ...failure } = run.failure;
    readable = { ...readable, failure };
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

/** Project a bounded page without re-reading turns or changing its cursors. The released
 * head card had no route at all; turn rows had the four original route keys. */
export function threadHistoryForReader(
  page: ThreadHistoryPage,
  {
    routeReceipt,
    readsDeadline,
    readsClaudeReplies,
  }: {
    routeReceipt: boolean;
    readsDeadline?: boolean;
    readsClaudeReplies?: boolean;
  },
): ThreadHistoryPage {
  const project = <T extends RunFactHolder>(run: T, route: ControlRouteInfo | null): T =>
    runFactsForReader(run.route ? { ...run, route } : run, readsDeadline === true, routeReceipt);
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
              : runFactsForReader(withoutHeadRoute(headRun.run), readsDeadline === true),
          },
        }
      : page.header,
    turns: page.turns.map((turn) => {
      if (!turn.run) return turn;
      const { claudeTurnReplies: _previews, ...released } = turn.run;
      const route = readTurnRoute(turn.run.route, turn.run.mode);
      return { ...turn, run: project(readsClaudeReplies ? turn.run : released, route) };
    }),
  };
}

function withoutHeadRoute<T extends RunFactHolder>({ route: _route, ...run }: T) {
  return run;
}
