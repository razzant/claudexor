import { controlRoute } from "@claudexor/control-api";
import {
  WorkProduct,
  readDecidingRoute,
  type ControlRouteInfo,
  type RunFailure,
  type RunTelemetry,
} from "@claudexor/schema";

/** Where `claudexor inspect` read the route receipt. */
export type InspectRouteSource = "daemon" | "run_dir";

/** `claudexor inspect --json` spreads this as `route` and `routeSource`. */
export interface InspectRoute {
  route: ControlRouteInfo | null;
  routeSource: InspectRouteSource;
  /** Older daemons can still supply the original scalar even when the deciding route is local. */
  requestSource?: "daemon";
}

/**
 * Project from the lookup's already-read daemon receipt, if any, and the
 * run directory. No I/O here: a local hit must not attach to the daemon.
 * The frozen task contract's resolved model map includes engine defaults,
 * not the original request. Do not reconstruct it from the executed lane.
 */
export function inspectRunRoute(args: {
  telemetry: RunTelemetry | null;
  failure: RunFailure | null;
  daemonRoute?: ControlRouteInfo | null;
  workProduct?: unknown;
}): InspectRoute {
  const fromDaemon = args.daemonRoute;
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
