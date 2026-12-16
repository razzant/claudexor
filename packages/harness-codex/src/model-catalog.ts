import {
  DatedPositives,
  SharedRead,
  waitForRead,
  onProgramObservationChange,
  type ModelAdapterContext,
} from "@claudexor/core";
import type { ControlModelCatalogResponse, ModelCatalogEntry } from "@claudexor/schema";
import { CLAUDEXOR_VERSION, measureModelPreparation, measureWork } from "@claudexor/util";
import type { CodexModelAuth } from "./model-auth.js";
import { CodexModelError, providerProblem, record, text } from "./responses.js";
import { codexProcessingCapability } from "./processing.js";
import { codexModelEfforts, codexNativeOnlyEffort } from "./model-effort.js";
import type { CodexCatalogClientVersion } from "./http-client-version.js";
import { codexProfileLoginIdentity } from "./profile-login-identity.js";

/** Transport limit for the entire /models request and body, not a selection budget.
 * Never shorter than the host's 60-second catalog read timeout. */
export const CODEX_CATALOG_TRANSPORT_MS = 60_000;

/** Socket and DNS codes proving that no connection to the provider was made: the
 * name did not resolve, there was no route, the peer refused, or connecting timed out. */
const UNREACHABLE = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EADDRNOTAVAIL",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** The one host every account of this adapter reads its model catalog from. */
const CODEX_CATALOG_HOST = "chatgpt.com";
const CODEX_CATALOG_URL = `https://${CODEX_CATALOG_HOST}/backend-api/codex/models`;

/** A DNS failure that names THIS endpoint's own host proves that every
 * account's read fails the same way: the shared name does not resolve on this
 * machine. A failure naming any other host (a proxy, a per-account route)
 * says nothing about the other accounts, so it proves no shared outage. */
function sharedEndpointDnsFailure(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) return false;
  seen.add(error);
  const { code, hostname } = error as { code?: string; hostname?: string };
  if ((code === "ENOTFOUND" || code === "EAI_AGAIN") && hostname === CODEX_CATALOG_HOST)
    return true;
  const inner = [(error as { cause?: unknown }).cause];
  if (error instanceof AggregateError) inner.push(...error.errors);
  return inner.some((nested) => sharedEndpointDnsFailure(nested, seen));
}

/** The typed code of a fetch failure that never reached the provider, read from the
 * error and its causes (undici keeps the socket error in `cause`), never from text. */
export function unreachableCode(error: unknown, seen = new Set<unknown>()): string | null {
  if (!error || typeof error !== "object" || seen.has(error)) return null;
  seen.add(error);
  const { code, syscall } = error as NodeJS.ErrnoException;
  if (code && (UNREACHABLE.has(code) || (code === "ETIMEDOUT" && syscall === "connect")))
    return code;
  const inner = [(error as { cause?: unknown }).cause];
  if (error instanceof AggregateError) inner.push(...error.errors);
  for (const nested of inner) {
    const found = unreachableCode(nested, seen);
    if (found) return found;
  }
  return null;
}

export function codexModelHeaders(auth: CodexModelAuth): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.accessToken}`,
    "ChatGPT-Account-ID": auth.accountId,
    "Content-Type": "application/json",
    originator: "claudexor",
    "User-Agent": `claudexor/${CLAUDEXOR_VERSION}`,
  };
}

/** An expired/opaque access token's 401 is not proof that a new login is needed. */
export function authenticatedProblem(
  response: Response,
  body: unknown,
  auth: CodexModelAuth,
  now: number,
) {
  const problem = providerProblem(response.status, body, response.headers, now);
  return response.status === 401 && (auth.expiresAt === null || auth.expiresAt <= now)
    ? new CodexModelError(
        "auth_refresh_failed",
        "Codex refused access credentials whose freshness could not be confirmed.",
        problem.context,
      ).problem
    : problem;
}

function capacity(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Declared input kinds verbatim (open vocabulary). Only a wholly valid, non-empty
 * list counts: a missing, empty, non-array or partly invalid one is unknown (`[]`),
 * never a filtered subset that would read as a confident negative. */
function declaredInputModalities(value: unknown): string[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => text(item)?.trim())
    ? [...value]
    : [];
}

/** Exact backend metadata only; no CLI alias list, compaction limit, or historical default. */
export function parseCodexModelCatalog(value: unknown): ModelCatalogEntry[] {
  const models = record(value)?.models;
  if (!Array.isArray(models))
    throw new CodexModelError("catalog_unavailable", "Codex did not return a model catalog.");
  // Mirror ModelsManager::build_available_models + mark_default_by_picker_visibility
  // using THIS account's metadata. Incomplete metadata does not invent a default.
  const hasPriority = models.every((value) => {
    const item = record(value);
    return (
      Number.isSafeInteger(item?.priority) &&
      ["list", "hide", "none"].includes(String(item?.visibility))
    );
  });
  const ordered = hasPriority
    ? [...models].sort((a, b) => Number(record(a)?.priority) - Number(record(b)?.priority))
    : models;
  const defaultEntry = hasPriority
    ? (ordered.find((value) => record(value)?.visibility === "list") ?? ordered[0])
    : null;
  return ordered.map((value) => {
    const entry = record(value),
      id = text(entry?.slug);
    if (!entry || !id)
      throw new CodexModelError(
        "catalog_unavailable",
        "Codex returned an invalid model catalog entry.",
      );
    const reportedEfforts = entry.supported_reasoning_levels;
    const reasoningEffortsVerified =
      Array.isArray(reportedEfforts) &&
      reportedEfforts.every((item) => text(record(item)?.effort)?.trim());
    const efforts = reasoningEffortsVerified
      ? reportedEfforts.map((item) => text(record(item)?.effort)!)
      : [];
    const projectedEfforts = codexModelEfforts(efforts);
    return {
      id,
      processing: codexProcessingCapability(entry, "codex.models"),
      label: text(entry.display_name),
      isDefault: value === defaultEntry,
      contextWindow: capacity(entry.context_window),
      maxContextWindow: capacity(entry.max_context_window),
      // Backend output-cap parameters are unsupported even when a model has a published output capacity.
      maxOutputTokens: capacity(entry.max_output_tokens),
      inputModalities: declaredInputModalities(entry.input_modalities),
      ...projectedEfforts,
      reasoningEffortsVerified,
      defaultReasoningEffort: codexNativeOnlyEffort(entry.default_reasoning_level)
        ? null
        : text(entry.default_reasoning_level),
      supportedOptions: [
        "toolChoice",
        "cacheKey",
        "serviceTier",
        "processingPreference",
        ...(projectedEfforts.reasoningEfforts.length ? ["reasoningEffort"] : []),
        ...(entry.supports_parallel_tool_calls === true ? ["parallelToolCalls"] : []),
      ],
    };
  });
}

/** One adapter instance owns raw in-flight reads and the dated positives of its
 * completed reads (INV-135, owner decision 2026-11-18): a successful read answers
 * the same full key within the doctor TTL of its start; a hit never renews it. */
export function createCodexCatalogReader(
  fetcher: typeof fetch,
  now: () => number,
  clientVersion: () => Promise<CodexCatalogClientVersion>,
  fileIdentity: typeof codexProfileLoginIdentity = codexProfileLoginIdentity,
) {
  const reads = new SharedRead<ControlModelCatalogResponse>();
  const positives = new DatedPositives<ControlModelCatalogResponse>();
  const close = onProgramObservationChange((harness) => {
    if (harness && harness !== "codex") return;
    positives.drop();
    reads.invalidate(
      undefined,
      new CodexModelError("auth_changed", "The Codex program changed during catalog discovery."),
    );
  });
  const read = async (
    prepared: CodexModelAuth | Promise<CodexModelAuth>,
    context: Omit<ModelAdapterContext, "onDispatch">,
  ): Promise<ControlModelCatalogResponse> => {
    const scope = context.profile.profile_id;
    const publish = positives.observe(scope);
    const auth = await prepared;
    context.signal.throwIfAborted();
    const [declared, files] = await waitForRead(
      Promise.all([clientVersion(), fileIdentity(context.profile)]),
      context.signal,
    );
    const key =
      Number.isFinite(context.credentialGeneration) &&
      files !== null &&
      auth.accountFingerprint &&
      auth.capabilityFingerprint &&
      declared.programKey &&
      declared.program?.version
        ? JSON.stringify([
            "codex",
            context.profile,
            context.credentialGeneration,
            files,
            auth.credentialFingerprint,
            auth.accountFingerprint,
            auth.capabilityFingerprint,
            declared.programKey,
            declared.version,
            declared.source,
          ])
        : null;
    const remembered = positives.get(scope, key, context.reuseCatalog === true);
    if (remembered) return remembered;
    const catalog = await measureModelPreparation("catalogTransport", () =>
      reads.read(scope, key, context.signal, async (signal) => {
        const startedAt = Date.now();
        const deadline = new AbortController();
        const fallback = new AbortController();
        const timer = setTimeout(() => {
          deadline.abort();
          // Let the aborted transport settle with its socket error before bounding an unresponsive one.
          setImmediate(() => fallback.abort(deadline.signal.reason));
        }, CODEX_CATALOG_TRANSPORT_MS);
        timer.unref?.();
        const transport = AbortSignal.any([signal, deadline.signal]);
        try {
          const work = async () => {
            const response = await fetcher(
              `${CODEX_CATALOG_URL}?client_version=${encodeURIComponent(declared.version)}`,
              {
                headers: codexModelHeaders(auth),
                signal: transport,
                redirect: "error",
              },
            );
            transport.throwIfAborted();
            let body: unknown = null;
            try {
              const text = await response.text();
              body = measureWork("catalog.read", () => JSON.parse(text));
            } catch {
              transport.throwIfAborted();
              if (response.ok)
                throw new CodexModelError(
                  "catalog_unavailable",
                  "Codex returned an unreadable model catalog.",
                );
            }
            transport.throwIfAborted();
            if (!response.ok) {
              const problem = authenticatedProblem(response, body, auth, now());
              throw new CodexModelError(
                problem.code === "provider_failed" ? "catalog_unavailable" : problem.code,
                problem.message,
                problem.context,
                problem.retryable,
              );
            }
            return {
              source: "codex",
              credentialProfileId: context.profile.profile_id,
              accountFingerprint: auth.accountFingerprint,
              capabilityFingerprint: auth.capabilityFingerprint,
              observedAt: new Date(now()).toISOString(),
              provenance: "provider_http",
              sourceProgram: declared.program ?? null,
              clientVersion: declared.version,
              clientVersionSource: declared.source,
              models: measureWork("catalog.read", () => parseCodexModelCatalog(body)),
            };
          };
          const answer = await waitForRead(work(), AbortSignal.any([signal, fallback.signal]));
          if (key !== null) publish({ key, at: startedAt, value: answer });
          return answer;
        } catch (error) {
          signal.throwIfAborted();
          publish();
          if (error instanceof CodexModelError) throw error;
          const network = unreachableCode(error);
          throw new CodexModelError(
            "catalog_unavailable",
            network
              ? `The model provider could not be reached from this machine (${network}).`
              : deadline.signal.aborted
                ? "The selected Codex account's catalog exceeded its transport limit."
                : "The selected Codex account's catalog could not be reached.",
            network
              ? {
                  cause: "network",
                  errorCode: network,
                  ...(sharedEndpointDnsFailure(error) ? { networkScope: "shared_endpoint" } : {}),
                }
              : {},
            true,
          );
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    // A program change observed during the read already ended it; an answer is
    // labelled with the client version it was read for.
    return structuredClone(catalog);
  };
  const forget = (profileId: string, model?: string) =>
    positives.drop(
      (id) => id === profileId,
      (catalog) => model !== undefined && !catalog.models.some((row) => row.id === model),
    );
  return Object.assign(read, { forget, close });
}
