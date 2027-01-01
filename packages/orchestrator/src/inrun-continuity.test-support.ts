/**
 * In-run continuation contract on a scripted fake harness (no vendor calls):
 * the owner's "auto-rotation inside the work". Each scenario scripts what the
 * fake does per (profile, try) and asserts the engine's carrier, the spec the
 * next process receives, the receipts and the terminal `resumable` block.
 */
import { afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HarnessAdapter,
  HarnessContinuityCapability,
  HarnessRunContext,
} from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  type HarnessEvent,
  type HarnessModel,
  type HarnessRunSpec,
  type RunEvent,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { Orchestrator, type RunInput } from "./orchestrator.js";
import type { ReviewerSpec } from "@claudexor/review";
import { readSessionCapsule } from "./session-capsule.js";

const roots: string[] = [];
afterEach(
  () => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })),
  0,
); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

interface Spawn {
  profile: string;
  resume: string | null;
  prompt: string;
  model: string | null;
  tryOfProfile: number;
}

type Script = (
  ctx: Spawn & {
    spec: HarnessRunSpec;
    context?: HarnessRunContext;
    /** Every hook the engine supplied; `context` is set only when a move or consent is open. */
    hooks: HarnessRunContext;
    emit: (ev: Partial<HarnessEvent>) => HarnessEvent;
  },
) => Generator<HarnessEvent> | AsyncGenerator<HarnessEvent>;

interface Scenario {
  mode: "agent" | "ask" | "plan";
  profiles: string[];
  harnessId?: string;
  script: Script;
  continuity?: HarnessContinuityCapability | null;
  pinned?: string;
  limitAction?: "auto" | "rotate" | "fail" | "ask";
  /** The saved quota reserve (`profile_policy.headroom_threshold`; default 1). */
  headroomThreshold?: number;
  rotationEligible?: string[];
  /** The saved account order (`profile_policy.order`; default: the configured order). */
  profileOrder?: "weekly_reset_first";
  /** Extra settings of the fake harness entry (e.g. `fallback_model`). */
  harnessSettings?: Record<string, unknown>;
  maxRetries?: number;
  inactivityTimeoutMs?: number;
  retryDelayMs?: number;
  /** The run's requested model; null = none (the harness default). */
  model?: string | null;
  /** Extra run input, or a function of the fixture repository it needs to name. */
  input?: Partial<RunInput> | ((repoRoot: string) => Partial<RunInput>);
  snapshots?: QuotaSnapshot[];
  reviewers?: ReviewerSpec[];
  capabilities?: Partial<HarnessManifest["capabilities"]>;
  adapterControls?: Pick<
    HarnessAdapter,
    "capabilityProfile" | "effortParameter" | "prepareProcessing"
  >;
  /** Further harnesses the engine knows, besides the scripted one. */
  others?: readonly HarnessAdapter[];
  /** The project of an earlier run to work in, instead of a new one. */
  root?: string;
  registryProfiles?: (profiles: CredentialProfile[]) => CredentialProfile[];
  /** The live inventory each account answers (default: `m1` for every account). */
  models?: (profileId: string | null) => Promise<HarnessModel[]>;
  /** Extra Orchestrator dependencies (e.g. a Delegate drain authority). */
  deps?: Partial<ConstructorParameters<typeof Orchestrator>[0]>;
  /** Runs inside each asynchronous credential readiness probe (e.g. time
   * passing or a new quota observation landing while readiness is checked). */
  onProbe?: (profileId: string) => void | Promise<void>;
  /** Where the account stores live (default `<repo>/store-<id>`). Outside the
   * workspace (`tempStoreRoot`), a session move leaves the captured tree as it
   * was, as production stores do. */
  storeRoot?: string;
  /** The script itself calls `beforeMovedResume` (or never does), as an adapter
   * that refuses or fails before its process exists. Default: marked up front. */
  scriptedLaunch?: boolean;
  /** The harness also reports a ready API key, so an unpinned `api_key` run is admitted. */
  apiKeyReady?: boolean;
}

/** The `profile` a spawn records when its run carries no registry row (the unpinned paid route). */
export const UNPINNED = "(unpinned)";

export const RESET = "2026-10-06T21:00:00.000Z";

function gitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "cx-inrun-"));
  roots.push(root);
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base"],
    { cwd: root, stdio: "pipe" },
  );
  return root;
}

/** A movable fake store: sessions live under `<locator>/sessions/<sid>.jsonl`. */
export function fileStoreContinuity(
  over: Partial<HarnessContinuityCapability> = {},
): HarnessContinuityCapability {
  const fileFor = (env: Record<string, string | null | undefined>, sid: string) =>
    join(String(env["CLAUDEXOR_PROFILE_LOCATOR"] ?? "/nowhere"), "sessions", `${sid}.jsonl`);
  return {
    async locate(ref, env) {
      const file = fileFor(env, ref.nativeSessionId);
      return existsSync(file)
        ? { found: true, file, mtimeMs: Date.now(), sidecars: [] }
        : { found: false };
    },
    async move(located, _fromEnv, toEnv, _cwd) {
      const sid = located.nativeSessionId ?? "?";
      const target = fileFor(toEnv, sid);
      execFileSync("mkdir", ["-p", join(target, "..")]);
      writeFileSync(target, readFileSync(located.file));
      return {
        ok: true,
        resumeRef: { nativeSessionId: sid },
        retire: () => rmSync(located.file),
      };
    },
    ...over,
  };
}

/** A directory outside every fixture repository for account stores (`storeRoot`). */
export function tempStoreRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "cx-inrun-stores-"));
  roots.push(dir);
  return dir;
}

export async function run(scenario: Scenario) {
  const root = scenario.root ?? gitRepo();
  const harnessId = scenario.harnessId ?? "fake";
  const configDir = process.env.CLAUDEXOR_CONFIG_DIR!;
  const storeRoot = scenario.storeRoot ?? root;
  const stores = Object.fromEntries(
    scenario.profiles.map((id) => [id, join(storeRoot, `store-${id}`)]),
  );
  const profiles = scenario.profiles.map((id) =>
    CredentialProfile.parse({
      profile_id: id,
      harness_id: harnessId,
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: stores[id],
    }),
  );
  writeFileSync(
    join(configDir, "config.yaml"),
    JSON.stringify({
      runtime: {
        ...(scenario.inactivityTimeoutMs !== undefined
          ? { harness_inactivity_timeout_ms: scenario.inactivityTimeoutMs }
          : {}),
        transient_retry: {
          max_retries: scenario.maxRetries ?? 2,
          initial_delay_ms: scenario.retryDelayMs ?? 1,
          max_delay_ms: scenario.retryDelayMs ?? 2,
        },
      },
      credential_profiles: scenario.registryProfiles?.(profiles) ?? profiles,
      harnesses: {
        [harnessId]: {
          ...scenario.harnessSettings,
          profile_policy: {
            limit_action: scenario.limitAction ?? "rotate",
            ...(scenario.rotationEligible ? { rotation_eligible: scenario.rotationEligible } : {}),
            ...(scenario.profileOrder ? { order: scenario.profileOrder } : {}),
            ...(scenario.headroomThreshold
              ? { headroom_threshold: scenario.headroomThreshold }
              : {}),
          },
        },
      },
    }),
  );
  const spawns: Spawn[] = [];
  const perProfile = new Map<string, number>();
  const adapter: HarnessAdapter = {
    id: harnessId,
    ...scenario.adapterControls,
    ...(scenario.continuity === null
      ? {}
      : { continuity: scenario.continuity ?? fileStoreContinuity() }),
    async discover() {
      return HarnessManifest.parse({
        id: harnessId,
        display_name: "fake",
        kind: "local_cli",
        provider_family: "local",
        capabilities: {
          implement: true,
          read_files: true,
          effort_levels: ["high"],
          repair: true,
          explain: true,
          audit: true,
          known_models: ["m1"],
          ...scenario.capabilities,
        },
        auth_modes: scenario.apiKeyReady ? ["local_session", "api_key"] : ["local_session"],
        access_profiles_supported: ["workspace_write", "readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: harnessId,
        status: "ok",
        enabled_intents: ["implement", "repair", "explain", "audit", "plan"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
          ...(scenario.apiKeyReady
            ? [{ source: "api_key_env", availability: "available", verification: "passed" }]
            : []),
        ],
      });
    },
    async probeCredentialProfile(profile) {
      await scenario.onProbe?.(profile.profile_id);
      return {
        profile_id: profile.profile_id,
        harness_id: harnessId,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        last_verified_at: new Date().toISOString(),
      };
    },
    async models(query) {
      if (scenario.models) return scenario.models(query?.credentialProfile?.profile_id ?? null);
      return [{ id: "m1", label: null, context_window: null, routes: null }];
    },
    run(spec) {
      return adapter.runWithContext!(spec, {});
    },
    async *runWithContext(spec, context) {
      if (!scenario.scriptedLaunch) {
        // As in the Claude adapter, only a resume records its opening.
        if (spec.resume_session_id) await context?.beforeClaudeResume?.();
        context?.beforeMovedResume?.(spec.env ?? {});
      }
      const row = spec.credential_profile?.profile_id ?? null;
      const profile = row ?? UNPINNED;
      const tryOfProfile = (perProfile.get(profile) ?? 0) + 1;
      perProfile.set(profile, tryOfProfile);
      const ctx: Spawn = {
        profile,
        resume: spec.resume_session_id ?? null,
        prompt: spec.prompt,
        model: spec.model_hint ?? null,
        tryOfProfile,
      };
      spawns.push(ctx);
      const emit = (ev: Partial<HarnessEvent>): HarnessEvent =>
        ({
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          // Like the real adapter: a paid run discloses its route, with or without a row.
          credential_route:
            spec.credential_profile?.credential_kind === "api_key" ||
            (row === null && spec.auth_preference === "api_key")
              ? "managed_api_key"
              : "vendor_native",
          ...(row === null ? {} : { credential_profile_id: row }),
          ...ev,
        }) as HarnessEvent;
      yield* scenario.script({
        ...ctx,
        spec,
        emit,
        hooks: context,
        context:
          context.beforeMovedResume || context.mayConsentToAccountSwitch ? context : undefined,
      });
    },
  };
  const events: RunEvent[] = [];
  const runInput = typeof scenario.input === "function" ? scenario.input(root) : scenario.input;
  const result = await new Orchestrator({
    registry: new Map([adapter, ...(scenario.others ?? [])].map((each) => [each.id, each])),
    reviewers: scenario.reviewers ?? [],
    quotaSnapshots: () => scenario.snapshots ?? [],
    ...(scenario.deps?.accountCredits ? { accountCreditHarnesses: [adapter.id] } : {}),
    ...scenario.deps,
  }).run({
    repoRoot: root,
    ...(scenario.mode === "agent" ? { inPlace: true } : {}),
    mode: scenario.mode,
    prompt: "WORK-ORDER-7f3a: build the dashboard",
    harnesses: [harnessId],
    review: false,
    ...(scenario.model === null ? {} : { models: { [harnessId]: scenario.model ?? "m1" } }),
    effort: "high",
    authPreference: "subscription",
    web: "off",
    ...(scenario.pinned ? { credentialProfileId: scenario.pinned } : {}),
    ...runInput,
    onEvent: (event) => {
      events.push(event);
      runInput?.onEvent?.(event);
    },
  });
  const attemptsDir = join(result.runDir, "attempts");
  const attemptId = existsSync(attemptsDir) ? readdirSync(attemptsDir).sort()[0] : undefined;
  const receipts = events
    .filter((e) => e.type === "run.continuity")
    .map((e) => e.payload["receipt"] as Record<string, unknown>);
  const terminal = events.find((e) =>
    ["run.failed", "run.completed", "run.blocked"].includes(e.type),
  );
  return {
    root,
    stores,
    result,
    spawns,
    events,
    receipts,
    rotated: events.filter((e) => e.type === "route.profile.rotated").map((e) => e.payload),
    resumable: terminal?.payload["resumable"] as Record<string, unknown> | undefined,
    capsule: attemptId ? readSessionCapsule(join(attemptsDir, attemptId)) : null,
    attemptDir: attemptId ? join(attemptsDir, attemptId) : null,
  };
}

/** Save the owner's rules for single accounts, as Settings does while a run goes on. */
export function saveAccountRules(
  harnessId: string,
  accounts: Record<string, { role?: "manual" | "reserve"; weekly_keep_percent?: number }>,
): void {
  const file = join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml");
  const config = JSON.parse(readFileSync(file, "utf8"));
  config.harnesses[harnessId].profile_policy.accounts = accounts;
  writeFileSync(file, JSON.stringify(config));
}

/** Script helpers. */
export function seedSession(root: string, profile: string, sid: string): void {
  const dir = join(root, `store-${profile}`, "sessions");
  execFileSync("mkdir", ["-p", dir]);
  writeFileSync(join(dir, `${sid}.jsonl`), `{"sid":"${sid}"}\n`);
}
export const limit = (
  emit: (ev: Partial<HarnessEvent>) => HarnessEvent,
  resetsAt: string | null = RESET,
) => [
  emit({
    type: "status",
    status: { kind: "api_retry", error_category: "rate_limit" },
    rate_limit: { resets_at: resetsAt, retry_delay_ms: null, constraint_id: "five_hour" },
  }),
  emit({ type: "error", error: "usage limit reached" }),
  emit({ type: "completed" }),
];
export const crash = (emit: (ev: Partial<HarnessEvent>) => HarnessEvent) => [
  emit({ type: "error", error: "connection reset" }),
  emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } }),
];
