import { resolve } from "node:path";
import { controlRoute } from "@claudexor/control-api";
import {
  ControlRouteInfo,
  WorkProduct,
  readDecidingRoute,
  type RunFailure,
  type RunTelemetry,
} from "@claudexor/schema";
import { connectDaemonIfRunning } from "./daemon-run.js";
import { controlApiFetch } from "./live.js";

/** Where `claudexor inspect` read the route receipt. */
export type InspectRouteSource = "daemon" | "run_dir";

/** `claudexor inspect --json` spreads this as `route` and `routeSource`. */
export interface InspectRoute {
  route: ControlRouteInfo | null;
  routeSource: InspectRouteSource;
  /** Older daemons can still supply the original scalar even when the deciding route is local. */
  requestSource?: "daemon";
}

/** `undefined` = the daemon gave no answer for this exact run directory. */
export type DaemonRouteRead = (
  runId: string,
  runDir: string,
) => Promise<ControlRouteInfo | null | undefined>;

const DAEMON_ROUTE_TIMEOUT_MS = 5_000;

/**
 * The run's route receipt for `claudexor inspect`. A running daemon that
 * answers for this exact run directory supplies its own `summary.route`: the
 * receipt `GET /v2/runs/:id`, terminal JSON and MCP carry. A lookup never
 * starts a daemon (#93). Without that answer the same projection (controlRoute)
 * reads the run directory's telemetry and failure. The run directory keeps no
 * request, so the requested side stays unknown unless a daemon supplied it;
 * a recorded substitution belongs to the attempt itself.
 */
export async function inspectRunRoute(args: {
  runId: string;
  runDir: string;
  telemetry: RunTelemetry | null;
  failure: RunFailure | null;
  readDaemonRoute?: DaemonRouteRead;
  daemonRoute?: ControlRouteInfo | null;
  workProduct?: unknown;
}): Promise<InspectRoute> {
  const fromDaemon =
    args.daemonRoute !== undefined
      ? args.daemonRoute
      : await (args.readDaemonRoute ?? readDaemonRoute)(args.runId, args.runDir);
  if (fromDaemon && fromDaemon.adapterHandoff !== undefined)
    return { route: fromDaemon, routeSource: "daemon" };
  const producer = WorkProduct.safeParse(args.workProduct);
  const local = controlRoute(
    args.telemetry,
    {},
    args.failure,
    producer.success && producer.data.kind === "report"
      ? producer.data.producer_attempt_id
      : undefined,
  );
  if (fromDaemon && local)
    return {
      route: { ...local, requestedHarness: undefined, requestedModel: fromDaemon.requestedModel },
      routeSource: "run_dir",
      requestSource: "daemon",
    };
  if (fromDaemon && !local) return { route: readDecidingRoute(fromDaemon), routeSource: "daemon" };
  return { route: local, routeSource: fromDaemon === null && !local ? "daemon" : "run_dir" };
}

async function readDaemonRoute(
  runId: string,
  runDir: string,
): Promise<ControlRouteInfo | null | undefined> {
  try {
    const connection = await connectDaemonIfRunning();
    if (!connection) return undefined;
    const response = await controlApiFetch(connection.addr, `/runs/${encodeURIComponent(runId)}`, {
      signal: AbortSignal.timeout(DAEMON_ROUTE_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { summary?: { runDir?: unknown; route?: unknown } };
    const summary = body?.summary;
    // Another store's run with the same id is not this run's receipt.
    if (typeof summary?.runDir !== "string" || resolve(summary.runDir) !== resolve(runDir))
      return undefined;
    if (summary.route === null || summary.route === undefined) return null;
    const parsed = ControlRouteInfo.safeParse(summary.route);
    return parsed.success ? parsed.data : undefined;
  } catch {
    // A refusing, unreachable or slow daemon leaves the run directory as the source.
    return undefined;
  }
}

/** One human line for the receipt, the same facts every surface discloses. */
export function inspectRouteLines({ route, routeSource, requestSource }: InspectRoute): string[] {
  if (!route) return [];
  const requested =
    routeSource === "daemon" || requestSource === "daemon"
      ? `requested ${route.requestedHarness === undefined ? "unknown" : (route.requestedHarness ?? "auto")}/${route.requestedModel ?? (route.requestedHarness === undefined ? "unknown" : "default")}`
      : "requested unknown (run directory; no daemon receipt)";
  const sent =
    route.adapterHandoff === false
      ? "adapter not reached"
      : route.adapterHandoff === true
        ? `adapter ${route.harnessId ?? "unknown"}/${route.submittedModel ?? "default"}${route.submittedNativeModel ? ` (prepared ${route.submittedNativeModel})` : ""}`
        : `adapter handoff unknown${route.harnessId ? ` (${route.harnessId})` : ""}`;
  const notes: string[] = [];
  const fromModel = route.fallbackFromModel ? ` from ${route.fallbackFromModel}` : "";
  if (route.harnessFallback === true)
    notes.push(
      `fallback harness${route.fallbackFromHarness ? ` from ${route.fallbackFromHarness}` : ""}`,
    );
  if (route.modelFallback === true) notes.push(`fallback model${fromModel}`);
  else if (route.modelFallback === null && route.adapterHandoff === true)
    notes.push(`engine model override${fromModel}; same model not proven`);
  if (!route.harnessId && route.soleHarness)
    notes.push(`no deciding try; every try used ${route.soleHarness}`);
  return [
    `route: ${requested}; ${sent}; reported ${route.observedModel ?? "unknown"}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`,
  ];
}
