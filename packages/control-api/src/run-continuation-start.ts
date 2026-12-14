/**
 * `continueFrom` on POST /v2/runs (INTERFACES §1): the HTTP half of the run
 * chain. The daemon's enqueue RPC owns the atomic one-successor claim; this
 * module resolves what a continuation inherits BEFORE ordinary request
 * defaults fill it, and answers the same admission verdict with its typed
 * context (the chain `head`), preserved by the daemon socket as well.
 */
import {
  continuationPredecessor,
  continuationRefusal,
  continuationRefusalError,
  continuedRunOf,
  assertDeferredReservation,
  isModelFamilySelector,
  isTerminalLifecycle,
} from "@claudexor/schema";
import { paramsRecord, readFrozenRouting, type DaemonFacadeClient } from "./run-record.js";

/** What a continuation needs to find its carrier and workspace: the work's
 * kind, project and execution tree, harness and model, the strict-model routing
 * prohibition, plus the native prompt-cache lifetime the predecessor's sessions
 * were started under. Nothing else is inherited implicitly. Either explicit key
 * replaces its whole related group; an explicit `strictModel: false` opts the
 * successor out of the predecessor's strict routing. */
const INHERITED_GROUPS = [
  ["mode"],
  ["scope"],
  ["execution"],
  ["harnesses", "primaryHarness"],
  ["model", "models"],
  ["promptCacheTtl"],
  ["strictModel"],
] as const;
/** The same groups as one key list, for reads that disclose inherited values. */
export const CONTINUATION_INHERITED_KEYS: readonly string[] = INHERITED_GROUPS.flat();

/**
 * Fill the omitted inheritable keys of a raw `continueFrom` body from the
 * predecessor's accepted request, and name the predecessor by its run id
 * (a job id is accepted too). Runs on the RAW body, before the request schema
 * injects defaults — an omitted scope must not become "no project". An
 * unknown predecessor is left untouched: admission refuses it typed.
 */
export async function resolveContinuationBody(
  daemon: Pick<DaemonFacadeClient, "list">,
  body: unknown,
): Promise<unknown> {
  return (await readContinuationBody(daemon, body)).body;
}

/**
 * The same resolution, also saying whether it recovered what an accepted create inherited.
 * `unrecovered` is a `continueFrom` no retained record answers to: the body stays raw,
 * while any continuation accepted from it carried that predecessor's keys. Admission never
 * accepts a successor of a run-less predecessor. Ordinary lookup keeps its raw projection;
 * a claim cannot freeze it while that predecessor may still acquire a run and scope.
 */
export async function readContinuationBody(
  daemon: Pick<DaemonFacadeClient, "list">,
  body: unknown,
): Promise<{ body: unknown; unrecovered: string | null; unbound?: "pending" | "terminal" }> {
  if (body && typeof body === "object" && "continueModelInherited" in body) {
    throw Object.assign(new Error("continueModelInherited is server-owned"), { status: 400 });
  }
  const from = continuedRunOf(body);
  if (from === null || !body || typeof body !== "object" || Array.isArray(body))
    return { body, unrecovered: null };
  const predecessor = continuationPredecessor(from, await daemon.list({ id: from }));
  if (!predecessor) return { body, unrecovered: from };
  if (!predecessor.runId)
    return {
      body,
      unrecovered: null,
      unbound: isTerminalLifecycle(predecessor.state) ? "terminal" : "pending",
    };
  return {
    body: inheritContinuationBody(predecessor, body as Record<string, unknown>),
    unrecovered: null,
  };
}

/** Internal capture can inherit a queued handle without granting public
 * admission. The ordinary continuation refusal still rejects live work. */
export function inheritContinuationBody(
  predecessor: { id: string; runId?: string; runDir?: string; params?: unknown },
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const inherited = paramsRecord(predecessor);
  const resolved: Record<string, unknown> = {
    ...raw,
    continueFrom: predecessor.runId ?? predecessor.id,
  };
  for (const group of INHERITED_GROUPS) {
    if (group.some((key) => key in raw)) continue;
    for (const key of group) {
      if (inherited[key] !== undefined) resolved[key] = inherited[key];
    }
  }
  // Preserve caller intent through durable request normalization and settings defaults.
  const modelInherited = !("model" in raw || "models" in raw);
  resolved["continueModelInherited"] = modelInherited;
  if (!modelInherited) return resolved;
  // An inherited family lane keeps the selector that governed it, even one a
  // since-changed Settings default chose, TOGETHER with its effective level.
  const lanes = familyLanes(predecessor, inherited);
  if (!lanes) return resolved;
  if (Object.keys(lanes.models).length > 0)
    resolved["models"] = { ...lanes.models, ...record(resolved["models"]) };
  // A scalar effort governs every lane; an `efforts` entry wins only for its
  // harness. A malformed `efforts` (an array, a scalar) stays as sent, for the
  // request parser to refuse.
  const named = raw["efforts"];
  if (
    !("effort" in raw) &&
    Object.keys(lanes.efforts).length > 0 &&
    (named === undefined || isRecord(named))
  )
    resolved["efforts"] = { ...lanes.efforts, ...record(named) };
  return resolved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * Each inherited `family/<key>` lane: its selector and effective effort. A
 * selector names no level, so a successor that inherits it without its level
 * would refuse or run another level; and one a Settings default chose is in no
 * request, so a later Settings change would silently re-route it. Read from the
 * predecessor's frozen contract (routing_models / routing_efforts, the values
 * that governed it), else from its accepted request (a queued handle has no
 * contract yet). Native lanes are never touched. Null = no family lane.
 */
function familyLanes(
  predecessor: { runDir?: string },
  params: Record<string, unknown>,
): { models: Record<string, string>; efforts: Record<string, string> } | null {
  const models: Record<string, string> = {};
  const efforts: Record<string, string> = {};
  const named = record(params["efforts"]);
  const scalar = typeof params["effort"] === "string" ? params["effort"] : undefined;
  let family = false;
  const lane = (harness: string, model: unknown, effort: unknown, fromContract = false) => {
    if (!isModelFamilySelector(model as string)) return;
    family = true;
    // The request already carries its own selectors; the contract adds the
    // ones a Settings default chose.
    if (fromContract) models[harness] = model as string;
    if (typeof effort === "string") efforts[harness] = effort;
  };
  const map = record(params["models"]);
  for (const [harness, model] of Object.entries(map))
    lane(harness, model, named[harness] ?? scalar);
  const harnesses = Array.isArray(params["harnesses"]) ? params["harnesses"] : [];
  const primary =
    typeof params["primaryHarness"] === "string"
      ? params["primaryHarness"]
      : harnesses.length === 1 && typeof harnesses[0] === "string"
        ? harnesses[0]
        : undefined;
  // A `models` entry wins over the scalar model, so a native one leaves the
  // primary a native lane whatever the scalar names.
  if (primary && !(primary in map)) lane(primary, params["model"], named[primary] ?? scalar);
  const frozen = readFrozenRouting(predecessor);
  for (const [harness, model] of Object.entries(frozen.models ?? {}))
    lane(harness, model, frozen.efforts?.[harness] ?? efforts[harness], true);
  return family ? { models, efforts } : null;
}

/** Throw the typed admission refusal (with its context) for a continuation
 * that may not start now; ordinary requests pass untouched. */
export async function assertContinuationAdmissible(
  daemon: Pick<DaemonFacadeClient, "list" | "deferredMessageProjection">,
  request: unknown,
  read: <T>(lookup: () => Promise<T>) => Promise<T> = (lookup) => lookup(),
): Promise<void> {
  const from = continuedRunOf(request);
  if (from === null) return;
  if (daemon.deferredMessageProjection)
    assertDeferredReservation(await read(() => daemon.deferredMessageProjection!(from)));
  const refusal = continuationRefusal(
    request,
    await read(() => daemon.list({ continuationChainOf: from })),
  );
  if (refusal) throw continuationRefusalError(refusal);
}
