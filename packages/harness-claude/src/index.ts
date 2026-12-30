import { CLAUDE_PROGRAM } from "./program.js";
import { randomUUID } from "node:crypto";
import { claudeMcpArgs } from "./mcp-args.js";
import {
  prepareClaudeSessionProcessing,
  claudeProcessingArgs,
  applyClaudeRunProcessing,
  claudeProcessingObserver,
} from "./processing.js";
import { claudePromptCacheObserver, withClaudePromptCacheTtl } from "./prompt-cache.js";
import type {
  CredentialProfile,
  CredentialProfileStatus,
  EffortHint,
  HarnessEvent,
  HarnessManifest,
  HarnessRunSpec,
} from "@claudexor/schema";
import { HarnessManifest as HarnessManifestSchema } from "@claudexor/schema";
import type { HarnessAdapter, InteractionChannel } from "@claudexor/core";
import {
  abortSignalFromSpec,
  composeSpawnEnv,
  resolveHarnessCommandOnPath,
  HarnessUnavailableError,
  throwIfEffortRejected,
  interactionChannelFromSpec,
  providerScrubEnv,
  runCapture,
  runCliHarness,
  PROVIDER_SECRET_ENV,
  selectStrictAuthRoute,
} from "@claudexor/core";
import { resolveSecret } from "@claudexor/secrets";
import { CLAUDEXOR_VERSION, nowIso, redactSecrets } from "@claudexor/util";
import {
  CLAUDE_CAPABILITY_PROFILE,
  CLAUDE_KNOWN_MODELS,
  CLAUDE_KNOWN_MODELS_VERIFIED_AGAINST,
} from "./capability-profile.js";
export { CLAUDE_MANAGED_LOGIN } from "./capability-profile.js";
import { claudeInstallation, claudeMissingDetail } from "./doctor-remedy.js";
import { claudeDoctor } from "./doctor.js";
import {
  claudeNativeEnv,
  claudeOAuthConfigDir,
  defaultNativeClaudeConfigDir,
} from "./native-home.js";
export {
  claudeAccountIdentity,
  defaultNativeClaudeConfigDir,
  claudeNativeEnv,
  selectorFreeEnv,
} from "./native-home.js";
import {
  claudeNativeAccess,
  permissionArgs,
  toolPermissionArgs,
  toolPermissionSets,
} from "./access-args.js";
import { createClaudeParser } from "./parse.js";
import { withClaudeApiFailureParser, withClaudeVendorFailure } from "./vendor-failure.js";
import { probeClaudeCredentialProfile, resolveClaudeProfileRoute } from "./profile.js";
export { canonicalProfileConfigDir } from "./profile.js";
import {
  claudeAuthRefusal,
  probeClaudeAuthStatus,
  redactClaudeDoctorDetail,
  staleClaudeAuthStatusEvent,
  type ClaudeAuthStatusProbe,
} from "./auth-status.js";
export {
  clearClaudeAuthStatusCache,
  claudeAuthSourceReadiness,
  redactClaudeDoctorDetail,
} from "./auth-status.js";
export type { ClaudeAuthStatusProbe } from "./auth-status.js";
import { smokeIsolatedApiKey, smokeIsolatedOAuthToken } from "./smoke.js";
import {
  resolveClaudeBin,
  CLAUDE_EFFORT_SNAPSHOT,
  CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST,
  claudeRunEffortResolution,
  claudeEffortResolution,
  claudeRunPatchPath,
  detectClaudeVersion,
  probeClaudeEffortLevels,
  probeClaudeReadonlyProfile,
} from "./effort-probe.js";
import { claudeAccountSwitchConsent, prepareMovedInvocation } from "./account-switch.js";
export {
  resolveClaudeBin,
  CLAUDE_EFFORT_SNAPSHOT,
  detectClaudeVersion,
  probeClaudeReadonlyProfile,
} from "./effort-probe.js";
export {
  CLAUDE_AUTH_REFRESH_TERMINATION_UNCONFIRMED,
  claudeOauthAccessTokenIsFresh,
  refreshClaudeNativeAuth,
} from "./auth-refresh.js";
import {
  handleControlRequestFrame,
  initialSessionFrames,
  isControlRequestFrame,
} from "./interactive.js";
import { claudeAttachmentInputs, prepareClaudeAttachmentTransport } from "./attachments.js";
import { createClaudeLiveInput, type ClaudeLiveInput } from "./live-input.js";
import { withClaudeInstructionsFile } from "./instructions-file.js";
import { CLAUDE_MODEL_INVENTORY, probeClaudeModels } from "./model-probe.js";
export { clearClaudeModelProbeCache } from "./model-probe.js";
export {
  claudeModelScratchRoot,
  createClaudeModelAdapter,
  reclaimClaudeModelScratch,
} from "./model.js";
import { claudePersistence } from "./native-home-retention.js";
import { claudeStartupVersion } from "./vendor-cli-version.js";

export const CLAUDE_PROVIDER_ENV_DENYLIST = PROVIDER_SECRET_ENV.filter(
  (k) => k !== "ANTHROPIC_API_KEY",
);

/** Exported for focused route-policy tests; runtime uses this exact selector. */
export const selectClaudeRunAuthRoute = selectStrictAuthRoute;

/** Options for probing the default or explicitly selected native Claude store. */
export interface ClaudeAuthStatusProbeOptions {
  env?: Record<string, string | null | undefined>;
  /** Use the launch's directory for both program observation and auth status. */
  cwd?: string;
  /** Explicit CLAUDE_CONFIG_DIR for the probe (INV-135): a credential-profile
   * probe must inspect its own store, never the default's. */
  configDir?: string;
  abortSignal?: AbortSignal;
  runCapture?: typeof runCapture;
}

export async function probeAuthStatus(
  bin: string = resolveClaudeBin(),
  options: ClaudeAuthStatusProbeOptions = {},
): Promise<ClaudeAuthStatusProbe> {
  try {
    const configDir = options.configDir ?? defaultNativeClaudeConfigDir(options.env);
    const env = claudeNativeEnv(options.env, configDir);
    return await probeClaudeAuthStatus(bin, {
      env,
      configDir,
      cwd: options.cwd,
      abortSignal: options.abortSignal,
      runCapture: options.runCapture,
    });
  } catch (err) {
    // Config/home normalization is part of the probe boundary too.  A bad
    // locator or keychain bridge must remain a typed probe failure, rather
    // than escaping and making callers mistake a transient status problem for
    // a harness crash or a logged-out account.
    const detail = err instanceof Error ? err.message : String(err);
    return {
      loggedIn: false,
      authed: false,
      authMethod: null,
      probeError: redactClaudeDoctorDetail(detail),
    };
  }
}

export function anthropicApiKey(): string | null {
  return (
    process.env.CLAUDEXOR_ANTHROPIC_API_KEY ||
    resolveSecret("anthropic") ||
    process.env.ANTHROPIC_API_KEY ||
    null
  );
}

/** A stored/long-lived Claude Code OAuth (`claude setup-token`) for headless
 * subscription auth. The hermetic kill switch is honored inside resolveSecret
 * (single owner), so this reads env-only under CLAUDEXOR_DISABLE_STORED_SECRETS. */
function claudeOAuthToken(): string | null {
  return resolveSecret("claude_oauth") || process.env.CLAUDE_CODE_OAUTH_TOKEN || null;
}

/** The runtime surface the profile module needs (test-stubbable). */
export type ClaudeProfileRuntimeDeps = Pick<
  ClaudeRuntimeDeps,
  "probeAuthStatus" | "resolveProfileSecret"
>;

export type ClaudeRuntimeDeps = {
  detectVersion: typeof detectClaudeVersion;
  installation: typeof claudeInstallation;
  probeAuthStatus: typeof probeAuthStatus;
  anthropicApiKey: typeof anthropicApiKey;
  claudeOAuthToken: typeof claudeOAuthToken;
  /** Profile-scoped secret resolution (INV-135): reads exactly the profile's
   * namespaced ref, never the engine-default ladder. */
  resolveProfileSecret: (ref: string) => string | null;
  smokeIsolatedApiKey: typeof smokeIsolatedApiKey;
  smokeIsolatedOAuthToken: typeof smokeIsolatedOAuthToken;
  probeReadonlyProfile: typeof probeClaudeReadonlyProfile;
  /** Effort ladder of the installed binary; falls back to the recorded snapshot. */
  probeEffortLevels: typeof probeClaudeEffortLevels;
  /** Cached prompt-free initialize picker (model-probe.ts); total, never empty. */
  probeModels: typeof probeClaudeModels;
  runCliHarness: typeof runCliHarness;
  probeAccountSwitch: typeof claudeAccountSwitchConsent;
};

export function createClaudeAdapter(deps: Partial<ClaudeRuntimeDeps> = {}): HarnessAdapter {
  const runtime: ClaudeRuntimeDeps = {
    detectVersion: detectClaudeVersion,
    installation: claudeInstallation,
    probeAuthStatus,
    anthropicApiKey,
    claudeOAuthToken,
    resolveProfileSecret: (ref) => resolveSecret(ref),
    smokeIsolatedApiKey,
    smokeIsolatedOAuthToken,
    probeReadonlyProfile: probeClaudeReadonlyProfile,
    probeEffortLevels: probeClaudeEffortLevels,
    probeModels: probeClaudeModels,
    runCliHarness,
    probeAccountSwitch: claudeAccountSwitchConsent,
    ...deps,
  };
  const live = createClaudeLiveInput();
  return {
    id: "claude",
    program: CLAUDE_PROGRAM,
    effortParameter: "--effort",
    nativeAccess: claudeNativeAccess,
    capabilityProfile: CLAUDE_CAPABILITY_PROFILE,
    prepareProcessing: prepareClaudeSessionProcessing,
    // Live input into a running interactive session (live-input.ts): typed
    // receipts from the native stdin queue; never cancels or fails the run.
    message: live.message,
    async discover(): Promise<HarnessManifest> {
      const version = await runtime.detectVersion();
      if (version === null) {
        throw new HarnessUnavailableError(
          claudeMissingDetail(
            runtime.installation(resolveClaudeBin()),
            "claude CLI not found on PATH (set CLAUDEXOR_CLAUDE_BIN to override)",
          ),
        );
      }
      const apiKey = runtime.anthropicApiKey() !== null;
      const readonlyProfile = await runtime.probeReadonlyProfile();
      // The ladder belongs to the INSTALLED CLI: read it there, not from one version's list.
      const efforts = await runtime.probeEffortLevels();
      const native = await runtime.probeAuthStatus(resolveClaudeBin(), { env: claudeNativeEnv() });
      // A stale result is only bounded last-known-good evidence for an
      // already selected profile.  Discovery must not advertise it as a
      // currently authenticated default route.
      const authed = native.authed && native.stale !== true;
      const oauthTokenAvailable = runtime.claudeOAuthToken() !== null;
      const authModes = [
        ...(authed || oauthTokenAvailable ? ["local_session"] : []),
        ...(apiKey ? ["api_key"] : []),
      ];
      return HarnessManifestSchema.parse({
        id: "claude",
        display_name: "Claude Code",
        kind: "local_cli",
        version,
        adapter_version: CLAUDEXOR_VERSION,
        provider_family: "anthropic",
        capabilities: {
          ...CLAUDE_MODEL_INVENTORY,
          processing_preferences: ["standard", "fast", "ultrafast", "economy"],
          plan: true,
          implement: true,
          create_from_scratch: true,
          review: true,
          verify: true,
          synthesize: true,
          read_files: true,
          // inline JSON (no disk write) — gated on web policy.
          browser_tool: true,
          // LIVE-VERIFIED (claude 2.1.165): `--json-schema <schema>` (inline JSON).
          json_schema_output: true,
          // D-16: `--json-schema` materializes a StructuredOutput TOOL, so a
          // WorkReport envelope rides the tool while the prose final stays
          // markdown (side_tool). Interactive stream-json lanes disclose
          // unsupported at spec build, not here.
          work_report_transport: "constrained",
          structured_output_channel: "side_tool",
          web_policy: "tools",
          max_turns: true,
          tool_lists: true,
          interactive: true,
          // Whatever THIS binary's --help documents; the snapshot fills in when
          // the parse fails. Claude's ladder is CLI-wide, not per model, so
          // `model_effort_levels` stays empty and every model falls back here.
          effort_levels: [...efforts.levels],
          effort_levels_verified_against: efforts.live
            ? version
            : CLAUDE_EFFORT_SNAPSHOT_VERIFIED_AGAINST,
          // Manifest model truth and its verified CLI live in capability-profile.ts.
          known_models: [...CLAUDE_KNOWN_MODELS],
          known_models_verified_against: CLAUDE_KNOWN_MODELS_VERIFIED_AGAINST,
        },
        capability_profile: {
          ...CLAUDE_CAPABILITY_PROFILE,
          attachment_inputs: claudeAttachmentInputs(version),
          access_control: {
            ...CLAUDE_CAPABILITY_PROFILE.access_control,
            readonly_mechanism: readonlyProfile.supported ? "tool_allowlist" : "none",
          },
          auth: {
            ...CLAUDE_CAPABILITY_PROFILE.auth,
            preferred_source: authed
              ? "native_session"
              : oauthTokenAvailable
                ? "oauth_token_env"
                : apiKey
                  ? "api_key_env"
                  : null,
          },
        },
        auth_modes: authModes,
        access_profiles_supported: [
          ...(readonlyProfile.supported ? ["readonly" as const] : []),
          ...(["workspace_write", "full", "inherit_native"] as const),
        ],
      });
    },
    doctor: (spec) => claudeDoctor(spec, runtime, claudeNativeEnv),
    ...claudePersistence(),

    run: (spec) => runClaude(spec, runtime, live),
    runWithContext: (spec, context) => runClaude(spec, runtime, live, context),
    review: (spec) => runClaude(spec, runtime, live),

    models(spec) {
      return runtime.probeModels(spec, { resolveProfileSecret: runtime.resolveProfileSecret });
    },

    probeCredentialProfile(
      profile: CredentialProfile,
      abortSignal?: AbortSignal,
    ): Promise<CredentialProfileStatus> {
      return probeClaudeCredentialProfile(profile, runtime, abortSignal);
    },
  };
}

export function claudeArgsForSpec(
  spec: HarnessRunSpec,
  interactive = false,
  suppressBare = false,
  /** The run's ONE effort receipt (`submitted`, see claudeRunEffortResolution);
   * arg-shape callers without a probe resolve against the recorded snapshot
   * through the same resolver, so they stay synchronous and never diverge. */
  effort: EffortHint | null = claudeEffortResolution(
    spec.effort_hint,
    CLAUDE_EFFORT_SNAPSHOT,
    "versioned_snapshot",
  ).submitted,
  instructionsPath?: string,
): string[] {
  // Both paths use stdin; the interactive control protocol keeps sole ownership.
  const args = interactive
    ? [
        "-p",
        "--output-format",
        "stream-json",
        "--input-format",
        "stream-json",
        "--verbose",
        "--permission-prompt-tool",
        "stdio",
        // Echo every stdin user frame back (`isReplay`): the live-input receipt.
        "--replay-user-messages",
        ...permissionArgs(spec.access),
      ]
    : [
        "-p",
        "--input-format",
        "text",
        "--output-format",
        "stream-json",
        "--verbose",
        ...permissionArgs(spec.access),
      ];
  if (spec.model_hint) args.push("--model", spec.model_hint);
  args.push(...claudeProcessingArgs(spec));
  // W-C4 live deltas (engine-gated to single-candidate lanes; parser tags payload.delta).
  if (spec.stream_deltas) args.push("--include-partial-messages");
  // The flag is the receipt's `submitted`: exact, clamped, or omitted — never a
  // second resolution against a different ladder.
  if (effort) args.push("--effort", effort);
  if (spec.max_turns !== null && spec.max_turns > 0)
    args.push("--max-turns", String(spec.max_turns));
  if (spec.instructions?.trim()) {
    if (!instructionsPath) throw new Error("Claude system instructions require an owned file");
    args.push("--append-system-prompt-file", instructionsPath);
  }
  // The engine gates native final-output constraints on json_schema_output.
  if (spec.output_schema !== undefined && spec.output_schema !== null) {
    args.push("--json-schema", JSON.stringify(spec.output_schema));
  }
  // Resume a native Claude session as a follow-up turn of the same conversation.
  if (spec.resume_session_id) args.push("--resume", spec.resume_session_id);
  args.push(...claudeMcpArgs(spec));
  args.push(...toolPermissionArgs(spec));
  // `--bare` disables OAuth/keychain auth, so it is mutually exclusive with the
  // subscription (native session) route — suppress it there or the run 401s.
  if (spec.extra?.["bare"] === true && !suppressBare) args.push("--bare");
  return args;
}

async function* runClaude(
  spec: HarnessRunSpec,
  runtime: ClaudeRuntimeDeps,
  live: ClaudeLiveInput,
  context?: import("@claudexor/core").HarnessRunContext,
): AsyncIterable<HarnessEvent> {
  spec = withClaudePromptCacheTtl(spec);
  const abortSignal = abortSignalFromSpec(spec);
  const input = abortSignal?.aborted
    ? null
    : await prepareClaudeAttachmentTransport(spec, () =>
        runtime.detectVersion(abortSignal, claudeRunPatchPath(spec)),
      );
  if (!input || abortSignal?.aborted) {
    yield { type: "completed", session_id: spec.session_id, ts: nowIso(), aborted: true };
    return;
  }
  if ("refusal" in input) {
    yield input.refusal;
    yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
    return;
  }
  if (spec.access === "readonly") {
    const readonlyProfile = await runtime.probeReadonlyProfile(
      abortSignal,
      claudeRunPatchPath(spec),
    );
    if (!readonlyProfile.supported) {
      yield {
        type: "error",
        session_id: spec.session_id,
        ts: nowIso(),
        error: `Claude readonly enforcement is unavailable: ${readonlyProfile.detail}`,
        payload: {
          code: "readonly_enforcement_unavailable",
          missing_flags: readonlyProfile.missingFlags,
        },
      };
      yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
      return;
    }
  }
  const channel: InteractionChannel | undefined = interactionChannelFromSpec(spec);
  // Attachments require stream-json even without an interaction channel.
  const interactive =
    channel !== undefined || input.blocks.length > 0 || Boolean(context?.beforeMovedResume);
  // The prompt UUID distinguishes this result from a resumed session's previous result (#536).
  const promptUuid = randomUUID();
  const profile = spec.credential_profile;
  const authPreference = spec.auth_preference ?? "auto";
  let nativeEnv = claudeNativeEnv(spec.env);
  let key: string | null = null;
  let oauthToken: string | null = null;
  let subscriptionSource: "native_session" | "oauth_token_env" | null = null;
  let route: "subscription" | "api_key" | null;
  let staleAuthStatus: { ageMs?: number } | null = null;

  if (profile) {
    const resolved = await resolveClaudeProfileRoute(profile, spec.env, runtime, abortSignal);
    if (resolved.refusal !== null) {
      yield { type: "error", session_id: spec.session_id, ts: nowIso(), error: resolved.refusal };
      yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
      return;
    }
    ({ nativeEnv, key, oauthToken, subscriptionSource } = resolved);
    route = resolved.route;
    if (resolved.authStatusStale) staleAuthStatus = { ageMs: resolved.authStatusStaleAgeMs };
  } else {
    // An engine launch names the source its admission chose: the lane's store and session are that
    // credential's, so Auto may elect no other. A direct call names none and keeps Auto's order.
    const admitted = context?.admittedAuthSource;
    const admits = (source: typeof admitted) => admitted === undefined || admitted === source;
    const native: ClaudeAuthStatusProbe =
      authPreference === "api_key" || !admits("native_session")
        ? { loggedIn: false, authed: false, authMethod: null, probeError: null }
        : await runtime.probeAuthStatus(resolveClaudeBin(), {
            env: nativeEnv,
            abortSignal,
          });

    // Explicit routes are strict; auto is subscription-first and alone may fall
    // back to API-key auth. Preserve the exact selected subscription source so a
    // native session can never be silently replaced by an OAuth-token env route.
    const trySub = (): boolean => {
      // The process-local LKG grace belongs to explicit profile routes.  The
      // unprofiled/default ladder must not let a stale native verdict mask the
      // OAuth/API fallback or claim that the default session is live.
      if (native.authed && native.stale !== true) {
        subscriptionSource = "native_session";
        return true;
      }
      if (authPreference === "auto" && admits("oauth_token_env"))
        oauthToken ??= runtime.claudeOAuthToken();
      if (authPreference === "auto" && oauthToken !== null) {
        subscriptionSource = "oauth_token_env";
        return true;
      }
      return false;
    };
    route = selectClaudeRunAuthRoute(authPreference, trySub, () => {
      if (admits("api_key_env")) key ??= runtime.anthropicApiKey();
      return key !== null;
    });

    if (native.stale) {
      staleAuthStatus = { ageMs: native.staleAgeMs };
    }

    if (staleAuthStatus !== null)
      yield staleClaudeAuthStatusEvent(spec.session_id, staleAuthStatus.ageMs);

    // Auto selecting its API-key fallback is a paid-route switch and must remain
    // typed/visible; explicit routes never fall back.
    if (authPreference === "auto" && route === "api_key") {
      yield {
        type: "message",
        session_id: spec.session_id,
        ts: nowIso(),
        text: "[auth] native subscription route unavailable; auto selected api_key",
        payload: {
          auth_switched: true,
          from_auth_mode: "local_session",
          to_auth_mode: "api_key",
          reason: "readiness_preferred",
        },
      };
    }

    if (route === null) {
      // No child was started, so none can hold the session this turn was to resume.
      context?.movedResumeWriterGone?.();
      yield {
        type: "error",
        session_id: spec.session_id,
        ts: nowIso(),
        ...claudeAuthRefusal(authPreference, admitted, native.probeError),
      };
      yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
      return;
    }
  }

  if (profile && staleAuthStatus !== null) {
    yield staleClaudeAuthStatusEvent(spec.session_id, staleAuthStatus.ageMs);
  }

  const useSubscription = route === "subscription";
  const effort = await claudeRunEffortResolution(spec, runtime, abortSignalFromSpec(spec));
  spec = applyClaudeRunProcessing(spec, nativeEnv.CLAUDE_CONFIG_DIR, useSubscription);
  const processing = spec.processing;
  yield effort.event;
  throwIfEffortRejected(effort.resolution);
  const moved = await prepareMovedInvocation(
    spec,
    context,
    useSubscription,
    runtime.probeAccountSwitch,
    promptUuid,
    abortSignal,
  );
  const env: Record<string, string | null | undefined> =
    subscriptionSource === "native_session" ? nativeEnv : { ...spec.env, ...providerScrubEnv() };
  env.CLAUDE_CODE_NO_MODEL_FALLBACK = "1"; // scrub secrets above; prevent silent CLI model fallback
  if (route === "api_key" && key) env.ANTHROPIC_API_KEY = key;
  else if (subscriptionSource === "oauth_token_env" && oauthToken)
    env.CLAUDE_CODE_OAUTH_TOKEN = oauthToken;

  // Disclose the actual auth route on every normalized event.
  const credentialRoute = useSubscription
    ? ("vendor_native" as const)
    : ("managed_api_key" as const);
  const credentialSource = useSubscription ? subscriptionSource! : ("api_key_env" as const);
  const observeProcessing =
    processing && claudeProcessingObserver(processing, spec.processing_cost_basis!);
  const observePromptCache = claudePromptCacheObserver(spec);
  // Whether the session's stdin is still open, as the run loop reports it.
  let inputOpen = false;
  const baseParser = withClaudeApiFailureParser(
    createClaudeParser({
      deniedTools: toolPermissionSets(spec).deny,
      requiredMcpServers: (spec.extra_mcp_servers ?? [])
        .filter((server) => server.required)
        .map((server) => server.name),
      questionInput: () => (!interactive ? "none" : inputOpen ? "open" : "closed"),
    }),
    resolveHarnessCommandOnPath(
      resolveClaudeBin(),
      composeSpawnEnv(spec.env_inheritance, env).PATH ?? "",
    ).command?.entrypoint ?? null,
  );
  const events = withClaudeInstructionsFile(spec.instructions, (instructionsPath) => {
    const launch = moved.launch(
      claudeArgsForSpec(
        spec,
        interactive,
        useSubscription,
        effort.resolution.submitted,
        instructionsPath,
      ),
      // The store this child runs with, paid route included; it grants no move into it.
      claudeOAuthConfigDir(env),
    );
    return runtime.runCliHarness({
      program: CLAUDE_PROGRAM,
      programVersion: claudeStartupVersion,
      bin: resolveClaudeBin(),
      ...launch,
      onLaunched: input.launchHook(launch.onLaunched),
      spec,
      env,
      label: "claude",
      redact: redactSecrets,
      parseEvent: (obj, sessionId) => {
        const parsed = baseParser(obj, sessionId);
        const processed = observeProcessing ? observeProcessing(obj, parsed, sessionId) : parsed;
        const owned = moved.observe(
          obj,
          live.observe(
            obj,
            observePromptCache(obj, processed, sessionId),
            sessionId,
            input.correlate || Boolean(context?.beforeMovedResume),
          ),
        );
        const out = input.observe(obj, owned, promptUuid);
        for (const ev of out ?? []) {
          ev.credential_route = credentialRoute;
          ev.credential_source = credentialSource;
          if (profile) ev.credential_profile_id = profile.profile_id;
        }
        return out;
      },
      stopAfterEvent: (event) => event.payload?.["code"] === "required_mcp_startup_failed",
      ...(interactive
        ? {
            session: {
              initialStdin: initialSessionFrames(spec.prompt, input.blocks, promptUuid),
              matches: isControlRequestFrame,
              handle: (obj, io) => handleControlRequestFrame(obj, io, spec.session_id, channel),
              // Hold stdin for live messages and background work, never past a quota refusal.
              closeStdinOn: (obj) => live.closeStdinOn(spec.session_id, obj),
              onIo: (io, sessionId, closeStdinIf) => {
                inputOpen = io !== null;
                if (inputOpen) input.markAttempt();
                live.onIo(io, sessionId, promptUuid, closeStdinIf);
              },
            },
          }
        : { input: spec.prompt }),
    });
  });
  yield* input.settle(
    moved.disclose(live.stream(spec.session_id, promptUuid, withClaudeVendorFailure(events))),
  );
}
export { claudeResourceReason, claudeResetDescription } from "./account-resources.js";
export { reconcileClaudeMove } from "./session-move.js";
