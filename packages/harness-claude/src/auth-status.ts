import { createHmac, randomBytes } from "node:crypto";
import { observeHarnessProgram } from "@claudexor/core";
import { CLAUDE_PROGRAM } from "./program.js";
import type { CaptureResult } from "@claudexor/core";
import type {
  AuthPreference,
  AuthSourceKind,
  AuthSourceReadiness,
  HarnessEvent,
} from "@claudexor/schema";
import {
  ReadInvalidated,
  SharedRead,
  composeSpawnEnv,
  credentialMutationWindowOpen,
  isExecutableFormatError,
  labelStreams,
  normalizeThroughExistingAncestor,
  runCapture,
} from "@claudexor/core";
import { nowIso, redactSecrets } from "@claudexor/util";
import { CLAUDE_PROVIDER_SELECTOR, selectorFreeEnv } from "./native-home.js";

/**
 * Native-session probe with a distinct PROBE-FAILURE state (same contract as
 * the codex adapter's probeLogin). `claude auth status` prints a typed JSON
 * verdict; a probe that produces no parseable verdict is a probe error, never
 * a silent "not logged in".
 */
export interface ClaudeAuthStatusProbe {
  loggedIn: boolean;
  authed: boolean;
  authMethod: string | null;
  probeError: string | null;
  /** The API provider the verdict names (`firstParty` for Anthropic's own
   * API); absent when the CLI does not report one. */
  apiProvider?: string;
  /** True only when the result came from the bounded LKG grace window. */
  stale?: boolean;
  /** Age of the LKG auth verdict in milliseconds, when `stale` is true. */
  staleAgeMs?: number;
}

/**
 * Auth-status is a read of one vendor-owned store.  A daemon can ask for the
 * same store from several concurrent runs, so coalesce those reads and keep a
 * short, process-local last-known-good value.  The cache is deliberately not
 * persisted: it is only a grace window for a transient child-process failure,
 * never an auth proof after a daemon restart.
 */
// A transient daemon/Keychain read may keep the last positive verdict alive
// briefly, but this is deliberately much shorter than a login session.  It is
// a recovery grace window, never durable auth proof.
export const CLAUDE_AUTH_STATUS_CACHE_TTL_MS = 60_000;
/** The two-attempt probe must fit the same 10s wall-clock budget as one run. */
export const CLAUDE_AUTH_STATUS_TOTAL_TIMEOUT_MS = 10_000;
const CLAUDE_AUTH_STATUS_RETRY_DELAY_MS = 50;

interface ClaudeAuthStatusCoordinatorOptions {
  env: Record<string, string | null | undefined>;
  configDir: string;
  /** Where the child runs and a relative binary resolves: a model step's own
   * launch directory. Absent, the daemon's. Reads in different ones never share. */
  cwd?: string;
  abortSignal?: AbortSignal;
  runCapture?: typeof runCapture;
}

export function redactClaudeDoctorDetail(text: string): string {
  return redactSecrets(text).slice(0, 500);
}

export function claudeAuthSourceReadiness(input: {
  native: ClaudeAuthStatusProbe;
  oauthAvailable: boolean;
  oauthVerification: "passed" | "failed" | "not_run";
  oauthDetail: string;
  apiKeyAvailable: boolean;
  apiKeyVerification: "passed" | "failed" | "not_run";
  apiKeyDetail: string;
}): AuthSourceReadiness[] {
  const nativeReady =
    input.native.authed && input.native.probeError === null && input.native.stale !== true;
  const nativeAvailability =
    input.native.probeError || input.native.stale
      ? "unknown"
      : input.native.loggedIn
        ? "available"
        : "unavailable";
  const nativeVerification = nativeReady
    ? "passed"
    : input.native.probeError || input.native.stale || !input.native.loggedIn
      ? "not_run"
      : "failed";
  return [
    {
      source: "native_session",
      availability: nativeAvailability,
      verification: nativeVerification,
      detail: nativeReady
        ? "vendor status confirmed authMethod=claude.ai in the exact run environment"
        : input.native.stale
          ? `auth-status probe is stale; using last-known-good native session${
              input.native.staleAgeMs === undefined ? "" : ` (${input.native.staleAgeMs}ms old)`
            }`
          : input.native.probeError
            ? `auth-status probe failed: ${redactClaudeDoctorDetail(input.native.probeError)}`
            : input.native.loggedIn
              ? `Claude is logged in via ${input.native.authMethod ?? "unknown"}, not claude.ai`
              : "official native Claude session is not logged in",
    },
    {
      source: "oauth_token_env",
      availability: input.oauthAvailable ? "available" : "unavailable",
      verification: input.oauthVerification,
      detail: input.oauthDetail,
    },
    {
      source: "api_key_env",
      availability: input.apiKeyAvailable ? "available" : "unavailable",
      verification: input.apiKeyVerification,
      detail: input.apiKeyDetail,
    },
  ];
}

export function staleClaudeAuthStatusEvent(sessionId: string, ageMs?: number): HarnessEvent {
  return {
    type: "status",
    session_id: sessionId,
    ts: nowIso(),
    text: `[auth] native auth-status probe stale; using last-known-good session${
      ageMs === undefined ? "" : ` (${ageMs}ms old)`
    }`,
    payload: {
      auth_status_stale: true,
      ...(ageMs === undefined ? {} : { auth_status_stale_age_ms: ageMs }),
    },
  };
}

const ADMITTED_SOURCE_NAME: Partial<Record<AuthSourceKind, string>> = {
  native_session: "claude.ai login",
  oauth_token_env: "setup token",
  api_key_env: "API key",
};

/**
 * Why a launch without an account row has no credential to run on; nothing was started. An engine
 * launch is held to the source its run was admitted on, whose store keeps that run's session, so
 * another source that is ready now is refused rather than used instead.
 */
export function claudeAuthRefusal(
  preference: AuthPreference,
  admitted: AuthSourceKind | undefined,
  probeError: string | null,
): Pick<HarnessEvent, "error" | "payload"> {
  if (admitted !== undefined) {
    const cause = probeError === null ? "" : ` (${redactClaudeDoctorDetail(probeError)})`;
    return {
      error:
        `Claude was not started: this run was set to use the ${ADMITTED_SOURCE_NAME[admitted] ?? admitted}, ` +
        `which is not ready now${cause}. Other credentials keep their sessions in other stores, ` +
        "so none was used instead. Run it again to use one that is ready.",
      payload: { code: "admitted_auth_source_unavailable", admitted_source: admitted },
    };
  }
  return {
    error:
      preference === "subscription"
        ? "Claude subscription auth was explicitly requested but a verified claude.ai native session is not ready"
        : preference === "api_key"
          ? "Claude API-key auth was explicitly requested but no Anthropic API key route is ready"
          : "no usable Claude auth: native/setup-token subscription routes and API-key fallback are unavailable",
  };
}

interface CachedAuthStatus {
  configDir: string;
  result: ClaudeAuthStatusProbe;
  checkedAt: number;
}

interface ProbeAttempt {
  result?: ClaudeAuthStatusProbe;
  transportFailure: boolean;
  detail: string;
}

/** A pending program lookup has not yet joined SharedRead. A store change
 * drops its ticket, and completion releases it even on a failed lookup. */
const resolving = new Set<{ configDir: string }>();
const cache = new Map<string, CachedAuthStatus>();
/** In-flight child per exact (store, program, selectors, cwd): raw I/O only. It
 * ends when its last waiter leaves or on invalidation; nothing outlives it. */
const reads = new SharedRead<ClaudeAuthStatusProbe>();
/** Keys the selector digest: process-local, never stored or logged. */
const selectorDigestKey = randomBytes(32);

/**
 * An explicit credential mutation drops the last-known-good verdicts of the
 * login store it touched (`configDir`, compared as the filesystem resolves it;
 * every store without one) and ends that store's in-flight probes, so none
 * repopulates the grace with a pre-mutation verdict. Other stores keep theirs.
 */
export function clearClaudeAuthStatusCache(configDir?: string): void {
  if (configDir === undefined) {
    resolving.clear();
    cache.clear();
    reads.invalidate();
    return;
  }
  const target = normalizeThroughExistingAncestor(configDir);
  const sameDir = (dir: string) => normalizeThroughExistingAncestor(dir) === target;
  for (const ticket of resolving) if (sameDir(ticket.configDir)) resolving.delete(ticket);
  for (const [key, entry] of cache) if (sameDir(entry.configDir)) cache.delete(key);
  reads.invalidate(sameDir);
}

/**
 * The provider selectors set in the env the child actually receives (the same
 * composition the capture applies), names AND values, as one keyed digest: some
 * values are credentials, so none is stored. The verdict names the provider
 * those select, so reads that could reach different providers never share a
 * child or a last-known-good verdict: a model step's selector-free read stays
 * apart from an Agent read that keeps, say, `ANTHROPIC_PROFILE`, and two Agent
 * reads with different values of it stay apart too. Windows names fold to one case.
 */
function providerSelectorDigest(env: Record<string, string | null | undefined>): string {
  const pairs = Object.entries(composeSpawnEnv("mirror_native", env))
    .filter(([name, value]) => value !== undefined && CLAUDE_PROVIDER_SELECTOR.test(name))
    .map(([name, value]) =>
      JSON.stringify([process.platform === "win32" ? name.toUpperCase() : name, value]),
    );
  return createHmac("sha256", selectorDigestKey)
    .update(JSON.stringify([...new Set(pairs)].sort()))
    .digest("hex");
}

function probeErrorDetail(capture: CaptureResult): string {
  return (
    labelStreams(capture.stderr, capture.stdout, { transform: redactSecrets }) ??
    `claude auth status exited with ${capture.code ?? capture.signal ?? "unknown result"}`
  );
}

function thrownErrorDetail(err: unknown): string {
  return [...redactSecrets(err instanceof Error ? err.message : String(err))]
    .slice(0, 300)
    .join("");
}

function typedVerdict(capture: CaptureResult): ClaudeAuthStatusProbe | null {
  // A killed/timed-out child may have flushed a complete-looking JSON object
  // before the signal arrived.  The bytes are not a fresh vendor verdict in
  // that case.  Keep exit-code semantics separate: `claude auth status` uses
  // code 1 for a clean logged-out JSON response, so code alone cannot reject
  // an otherwise complete status result.
  if (capture.signal !== null) return null;
  try {
    const verdict = JSON.parse(capture.stdout.trim()) as {
      loggedIn?: unknown;
      authMethod?: unknown;
      apiProvider?: unknown;
    };
    if (typeof verdict.loggedIn === "boolean" && typeof verdict.authMethod === "string") {
      return {
        loggedIn: verdict.loggedIn,
        authed: verdict.loggedIn && verdict.authMethod === "claude.ai",
        authMethod: verdict.authMethod,
        probeError: null,
        ...(typeof verdict.apiProvider === "string" ? { apiProvider: verdict.apiProvider } : {}),
      };
    }
  } catch {
    // The caller turns an absent typed verdict into a probe error below.
  }
  return null;
}

async function waitBeforeRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function attempt(
  bin: string,
  options: ClaudeAuthStatusCoordinatorOptions,
  timeoutMs: number,
): Promise<ProbeAttempt> {
  const capture = options.runCapture ?? runCapture;
  try {
    const result = await capture(bin, ["auth", "status"], {
      env: options.env,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      timeoutMs,
      abortSignal: options.abortSignal,
      cancelSignal: "SIGTERM",
      cancelKillDelayMs: 0,
    });
    const verdict = typedVerdict(result);
    if (verdict !== null) {
      return { result: verdict, transportFailure: false, detail: "" };
    }
    return {
      transportFailure: result.code === null || result.signal !== null,
      detail: probeErrorDetail(result),
    };
  } catch (err) {
    // A file the OS cannot execute in its format (or a launch refused for that
    // reason) is structural: the retry would hit the same bytes, and the LKG
    // would hide a broken install behind an old verdict.
    return { transportFailure: !isExecutableFormatError(err), detail: thrownErrorDetail(err) };
  }
}

async function probeUnshared(
  bin: string,
  options: ClaudeAuthStatusCoordinatorOptions,
  key: string,
): Promise<ClaudeAuthStatusProbe> {
  // #363: while a login may be rewriting the Claude store, a verdict is the
  // vendor's live answer only: it neither seeds the LKG nor leans on it.
  const fenced = credentialMutationWindowOpen("claude");
  const settled = () => !fenced && !credentialMutationWindowOpen("claude");
  const deadline = Date.now() + CLAUDE_AUTH_STATUS_TOTAL_TIMEOUT_MS;
  let latest = await attempt(bin, options, Math.max(1, deadline - Date.now()));
  if (options.abortSignal?.aborted) return abortedProbe();
  if (latest.result !== undefined) {
    // A clean logged-out or wrong-method verdict is authoritative and must
    // invalidate an older positive cache entry, so it cannot resurrect a
    // session that the vendor explicitly says is gone.
    if (!latest.result.authed) cache.delete(key);
    else if (settled())
      cache.set(key, {
        configDir: options.configDir,
        result: latest.result,
        checkedAt: Date.now(),
      });
    return latest.result;
  }

  if (latest.transportFailure && !options.abortSignal?.aborted) {
    const remainingBeforeWait = deadline - Date.now();
    if (remainingBeforeWait > 0) {
      await waitBeforeRetry(
        Math.min(CLAUDE_AUTH_STATUS_RETRY_DELAY_MS, remainingBeforeWait),
        options.abortSignal,
      );
      const remaining = deadline - Date.now();
      if (remaining > 0 && !options.abortSignal?.aborted)
        latest = await attempt(bin, options, remaining);
    }
    if (options.abortSignal?.aborted) return abortedProbe();
  }

  if (latest.result !== undefined) {
    if (!latest.result.authed) cache.delete(key);
    else if (settled())
      cache.set(key, {
        configDir: options.configDir,
        result: latest.result,
        checkedAt: Date.now(),
      });
    return latest.result;
  }

  // Only a transport failure can use LKG.  A parseable vendor error is a real
  // negative signal and remains a probe error, preserving the tri-state caller
  // contract instead of hiding configuration corruption behind stale data.
  if (latest.transportFailure && !options.abortSignal?.aborted && settled()) {
    const prior = cache.get(key);
    if (prior !== undefined) {
      const staleAgeMs = Math.max(0, Date.now() - prior.checkedAt);
      if (staleAgeMs <= CLAUDE_AUTH_STATUS_CACHE_TTL_MS) {
        return {
          ...prior.result,
          probeError: null,
          stale: true,
          staleAgeMs,
        };
      }
      cache.delete(key);
    }
  }
  return {
    loggedIn: false,
    authed: false,
    authMethod: null,
    probeError: latest.detail,
  };
}

/**
 * Probe one exact `(binary, config-dir)` store.  Concurrent callers share one
 * child process, and each waits on its own signal: the child ends when its
 * last waiter leaves (no retry, no cache from it), never while another reader
 * still waits.  The coordination is process-local and auth-status-only; full
 * Claude runs are not serialized and no cross-process lock or wire schema is
 * required for this recovery path.
 */
export async function probeClaudeAuthStatus(
  bin: string,
  options: ClaudeAuthStatusCoordinatorOptions,
): Promise<ClaudeAuthStatusProbe> {
  const signal = options.abortSignal;
  if (signal?.aborted) return abortedProbe();
  const store = options.configDir;
  const ticket = { configDir: store };
  resolving.add(ticket);
  let program;
  try {
    // Version discovery needs the launcher and its cwd, not the Agent's login settings.
    program = await observeHarnessProgram(CLAUDE_PROGRAM, selectorFreeEnv(options.env), bin, {
      cwd: options.cwd,
    });
    if (!resolving.has(ticket) || signal?.aborted) return abortedProbe();
  } finally {
    resolving.delete(ticket);
  }
  const key = JSON.stringify([
    bin,
    store,
    program.key,
    providerSelectorDigest(options.env),
    options.cwd ?? null,
  ]);
  try {
    // Shared by every caller, so the child carries no caller's abort signal
    // or run marker: only its own, ended by its last waiter or invalidation.
    const verdict = await reads.read(store, key, signal ?? new AbortController().signal, (own) =>
      probeUnshared(bin, { ...options, abortSignal: own }, key),
    );
    return signal?.aborted ? abortedProbe() : verdict;
  } catch (err) {
    if (signal?.aborted || err instanceof ReadInvalidated) return abortedProbe();
    return {
      loggedIn: false,
      authed: false,
      authMethod: null,
      probeError: thrownErrorDetail(err),
    };
  }
}

function abortedProbe(): ClaudeAuthStatusProbe {
  return {
    loggedIn: false,
    authed: false,
    authMethod: null,
    probeError: "claude auth status probe aborted",
  };
}
