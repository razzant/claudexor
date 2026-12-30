import { composeBaseEnv, resolveSelectedProgramAsync } from "@claudexor/core";
import {
  AGY_CAPABILITY_PROFILE,
  AGY_MANAGED_LOGIN,
  AGY_PROGRAM,
  AGY_WINDOWS_CONSOLE,
} from "./program.js";
import type {
  AccessProfile,
  ConformanceReport,
  HarnessEvent,
  HarnessManifest,
  HarnessModel,
  HarnessRunSpec,
} from "@claudexor/schema";
import {
  ConformanceReport as ConformanceReportSchema,
  credentialProfilePolicyForPlatform,
  credentialTransportsForPlatform,
  HarnessManifest as HarnessManifestSchema,
} from "@claudexor/schema";
import type { DoctorSpec, HarnessAdapter, HarnessModelSpec } from "@claudexor/core";
import {
  abortSignalFromSpec,
  formatNativeArgs,
  HarnessUnavailableError,
  harnessPlatform,
  needsPrivatePerProfileKeychain,
  promptWithInstructions,
  runCliHarness,
} from "@claudexor/core";
import { CLAUDEXOR_VERSION, nowIso, redactSecrets } from "@claudexor/util";
import { runAgyWithPermissionContinuation } from "./permission-continuation.js";
import { createAgyUsageStore, type AgyUsageStore } from "./permission-continuation-turn.js";
import { isAgyProfileKeychainUnsafe, prepareAgyProfileKeychain } from "./keychain.js";
import { agyNativeHomeLifetime } from "./native-home-retention.js";
import { runAgyPrintCommand } from "./print-command.js";
import {
  AGY_BIN,
  agyChildHome,
  agyProfileLoginIdentity,
  agyProfileRunEnv,
  defaultAgyModelProbe,
  probeAgyCredentialProfile,
  resolveAgyProfileRoute,
} from "./profile.js";
import {
  AGY_VENDOR_CLI_VERSION,
  agyReadonlyDoctorCheck,
  agyWorkspaceWriteDoctorCheck,
  extractAgySemver,
} from "./vendor-cli-version.js";
import { listAgyModels } from "./models.js";
import { AGY_KNOWN_MODELS } from "./known-models.js";
import { applyAgyRunProcessing, prepareAgyProcessing } from "./processing.js";
import { prepareAgyRunInput } from "./run-input.js";
import { agyAttachmentInputs, watchAgyAttachments } from "./attachments.js";
import { readsForTry, watchAgyOwnInput } from "./own-input.js";
import { withAgyTurnSessionPolicy, type AgyTurnSessionPolicyHandle } from "./session-policy.js";
import {
  confirmAgyWorkspaceWriteProgram,
  observeAgyWorkspaceWriteCli,
} from "./workspace-write-cli.js";
// The package publishes only what other packages consume. The profile probe,
// the route resolver and the stream parser are reached through the adapter
// this file returns, so re-exporting them would be a dead public surface.
export {
  AGY_BIN,
  agyProfileRunEnv,
  agyVendorRefusalStatus,
  canonicalAgyProfileHome,
} from "./profile.js";
export { isAgyProfileKeychainUnsafe, prepareAgyProfileKeychain } from "./keychain.js";
export {
  classifyAgyPrintResult,
  runAgyPrintCommand,
  type AgyPrintClassification,
} from "./print-command.js";

/**
 * Access mapping, each leg LIVE-PROVEN on agy 1.1.13 (PLAN §1.2 F11, §1.2d):
 * plan mode answered read-only prompts and withheld a requested write;
 * accept-edits wrote into the workspace; --dangerously-skip-permissions wrote
 * and ran commands. Owner decision Л-7 admits full access explicitly.
 *
 * Those proofs read only inside the workspace. Real readonly callers also read
 * outside it, and in a headless run plan mode auto-denies such reads and every
 * shell command: on 2026-10-28, 62 of 123 managed readonly runs (agy 1.3.4)
 * ended without an answer that way. The profile read grant (read-grant.ts,
 * live-proven on 1.3.4) restores reading anywhere; a readonly run's session
 * settings deny commands and writes (session-policy.ts), so a refused call
 * returns to the model as a tool error instead of ending the turn. A
 * workspace_write run's session settings may request the vendor's terminal
 * sandbox for shell commands (session-policy.ts).
 */
function accessArgs(access: AccessProfile): string[] {
  switch (access) {
    case "readonly":
      return ["--mode", "plan"];
    case "workspace_write":
      return ["--mode", "accept-edits"];
    case "full":
      return ["--dangerously-skip-permissions"];
    case "inherit_native":
      return [];
  }
}

async function detectVersion(): Promise<string | null> {
  return (
    await resolveSelectedProgramAsync(AGY_PROGRAM, {
      environment: { ...composeBaseEnv("mirror_native"), ...AGY_PROGRAM.childUpdateEnv },
      windowsConsole: AGY_WINDOWS_CONSOLE,
    })
  ).versionOutput;
}

export { AGY_QUOTA_MODEL_GROUPS } from "./quota-signal.js";
export { AGY_CAPABILITY_PROFILE, AGY_MANAGED_LOGIN };

/** Platform disclosure derived from the same transport and effective-policy
 * facts used by admission. Darwin is the one live-proven profile-isolation
 * lane; other lanes stay explicit rather than maintaining parallel truth. */
export function agyPlatformIsolationDetail(
  platform: NodeJS.Platform = process.platform,
): string | null {
  const host = harnessPlatform(platform);
  if (!host) return `Antigravity credential behavior is undeclared on ${platform}`;
  const transports = credentialTransportsForPlatform(AGY_CAPABILITY_PROFILE.auth, host);
  const policy = credentialProfilePolicyForPlatform(
    AGY_CAPABILITY_PROFILE.auth,
    "native_session",
    host,
  );
  if (host === "darwin") return null;
  const kinds =
    transports.map((transport) => transport.kind).join(" + ") || "no declared transport";
  if (policy.identity_scope === "os_user") {
    return `Antigravity uses ${kinds} credentials scoped to the current OS user; the named HOME scopes vendor state but is not an independent identity (maximum ${policy.max_enabled_profiles ?? "unbounded"} enabled binding)`;
  }
  return `named-account isolation is unverified on ${host}: the declared ${kinds} transport has profile-scoped policy but no live multi-account proof on this platform`;
}

const AGY_ENABLED_INTENTS = [
  "explain",
  "plan",
  "spec",
  "implement",
  "repair",
  "create_from_scratch",
  "review",
  "verify",
  "synthesize",
  "audit",
] as const;

export interface AgyAdapterOptions {
  /** Test seam; production prepares the declared private Darwin keychain. */
  prepareProfileKeychain?: (home: string, platform?: NodeJS.Platform) => void;
}

export function createAgyAdapter(options: AgyAdapterOptions = {}): HarnessAdapter {
  const prepareProfileKeychain =
    options.prepareProfileKeychain ??
    ((home: string, platform = process.platform): void => {
      if (!needsPrivatePerProfileKeychain(AGY_CAPABILITY_PROFILE, platform)) return;
      prepareAgyProfileKeychain(home, { platform });
    });
  const listModels = (spec: HarnessModelSpec) => listAgyModels(spec, prepareProfileKeychain);
  // `cancel` (Stop, the budget guard) of a run in flight: its current vendor
  // process stops and no continuation process starts after it (#818).
  const running = new Map<string, AbortController>();
  const usageStore = createAgyUsageStore();
  const start = (spec: HarnessRunSpec, review: boolean): AsyncIterable<HarnessEvent> =>
    (async function* () {
      const cancel = new AbortController();
      running.set(spec.session_id, cancel);
      try {
        yield* runAgy(spec, prepareProfileKeychain, listModels, {
          review,
          cancel: cancel.signal,
          usageStore,
        });
      } finally {
        if (running.get(spec.session_id) === cancel) running.delete(spec.session_id);
      }
    })();
  return {
    nativeHomeLifetime: agyNativeHomeLifetime({
      version: detectVersion,
      clean: (home, ids, abortSignal) =>
        runAgyPrintCommand(
          AGY_BIN(),
          ["conversations", "clean", "--yes", ...ids],
          agyProfileRunEnv(home),
          { timeoutMs: 120_000, ...(abortSignal ? { abortSignal } : {}) },
        ),
    }),
    id: "agy",
    program: AGY_PROGRAM,
    childHome: agyChildHome,
    // `--conversation` from another folder only adds that folder: shell commands keep
    // running in the creation folder, while `init.cwd` reports the new one.
    resumeKeepsCreationCwd: true,
    nativeAccess: (spec) => formatNativeArgs(accessArgs(spec.access)),
    // The level is a token of the model id: `prepareProcessing` selects the
    // listed variant of the requested model's family from the pinned
    // account's live inventory and returns the effort receipt with it.
    effortParameter: "--model",
    capabilityProfile: AGY_CAPABILITY_PROFILE,

    async discover(): Promise<HarnessManifest> {
      const version = await detectVersion();
      if (version === null) {
        throw new HarnessUnavailableError(
          "agy not found on PATH (install Antigravity CLI or set CLAUDEXOR_AGY_BIN)",
        );
      }
      return HarnessManifestSchema.parse({
        id: "agy",
        display_name: "Antigravity",
        kind: "local_cli",
        version,
        adapter_version: CLAUDEXOR_VERSION,
        provider_family: "google",
        capabilities: {
          plan: true,
          implement: true,
          create_from_scratch: true,
          review: true,
          verify: true,
          synthesize: true,
          read_files: true,
          // No MCP flag path exists (config is file-only), so no browser
          // injector is wired — honest false (INV-066).
          browser_tool: false,
          // Built-in web tools with no enforceable off switch (cursor parity).
          web_policy: "uncontrolled",
          // D-16 default recommendation (В-10): the fenced-block tier costs
          // zero extra vendor turns; the schema-constrained tier is proven to
          // force a SECOND turn per run (PLAN §1.2e) and stays off until the
          // owner opts in.
          work_report_transport: "validated",
          // Effort rides the model slug (`-high`), not a flag (Л-21): an effort
          // preference selects the listed slug variant at preparation.
          effort_levels: [],
          model_inventory_absence: "advisory",
          known_models: [...AGY_KNOWN_MODELS],
          known_models_verified_against: AGY_VENDOR_CLI_VERSION,
        },
        capability_profile: {
          ...AGY_CAPABILITY_PROFILE,
          attachment_inputs: agyAttachmentInputs(version),
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write", "full", "inherit_native"],
      });
    },

    async models(spec) {
      if (!spec?.credentialProfile) {
        // There is no default AGY account. These rows are historical hints,
        // never another profile's live inventory or admission authority.
        return AGY_KNOWN_MODELS.map((id) => ({
          id,
          label: null,
          context_window: null,
          routes: ["local_session" as const],
          origin: "hint" as const,
        }));
      }
      return listModels(spec);
    },

    prepareProcessing(spec) {
      return prepareAgyProcessing(spec, listModels);
    },

    async doctor(spec: DoctorSpec): Promise<ConformanceReport> {
      const version = await detectVersion();
      const installedSemver = extractAgySemver(version);
      // Л-24 + INV-067: Darwin's profile-local keychain plus vendor fallback
      // preserves the proven profile identity route. Linux retains the
      // config-file transport without a live multi-account proof. Windows has
      // a different effective policy altogether: the vendor credential is
      // OS-user-scoped and HOME scopes state only.
      const platformProof = agyPlatformIsolationDetail();
      // The readonly (1.4.10) and workspace_write (1.5.7 strict, 1.5.8 terminal
      // and admin controls, 1.5.22 folder rule) minimums are separate from the fixture pin.
      const readonly = agyReadonlyDoctorCheck(installedSemver);
      const workspaceWrite = agyWorkspaceWriteDoctorCheck(installedSemver);
      const requestedSource = spec.authSource;
      if (requestedSource !== undefined && requestedSource !== "native_session") {
        return ConformanceReportSchema.parse({
          harness_id: "agy",
          status: "unavailable",
          checks: [
            version === null
              ? { id: "installed", status: "fail", detail: "agy not found" }
              : { id: "installed", status: "pass", detail: redactSecrets(version) },
            {
              id: "auth_source",
              status: "fail",
              detail: `agy does not support ${requestedSource}`,
            },
          ],
          enabled_intents: [],
          disabled_intents: AGY_ENABLED_INTENTS,
          reasons: [`agy does not support auth source ${requestedSource}`],
          auth_sources: [
            {
              source: requestedSource,
              availability: "unavailable",
              verification: "not_run",
              detail: `agy does not support ${requestedSource}`,
            },
          ],
        });
      }
      if (version === null) {
        return ConformanceReportSchema.parse({
          harness_id: "agy",
          status: "unavailable",
          checks: [{ id: "installed", status: "fail", detail: "agy not found" }],
          enabled_intents: [],
          disabled_intents: AGY_ENABLED_INTENTS,
          reasons: ["agy not found (install Antigravity CLI or set CLAUDEXOR_AGY_BIN)"],
          auth_sources: [
            {
              source: "native_session",
              availability: "unknown",
              verification: "not_run",
              detail: "agy binary not installed",
            },
          ],
        });
      }
      // Owner decision Л-4: agy has NO engine-default credential store — every
      // account is a named profile. The harness-level doctor therefore reports
      // the default subject honestly unavailable with the remedy; PINNED
      // routing is admitted by the per-profile probe (INV-135 round-15 #1),
      // exactly like a logged-out cursor default with valid named profiles.
      return ConformanceReportSchema.parse({
        harness_id: "agy",
        status: "unavailable",
        checks: [
          { id: "installed", status: "pass", detail: redactSecrets(version) },
          {
            id: "default_credential",
            status: "fail",
            detail: "agy has no engine-default credential by design; accounts are named profiles",
          },
          readonly,
          workspaceWrite,
          ...(platformProof
            ? [{ id: "platform_isolation", status: "skip" as const, detail: platformProof }]
            : []),
        ],
        enabled_intents: [],
        disabled_intents: AGY_ENABLED_INTENTS,
        reasons: [
          "agy routes only through named accounts: add one (`claudexor profiles add agy <id>` + `claudexor profiles login agy <id>`) and pin it (--profile)",
          ...(readonly.status === "fail" ? [readonly.detail] : []),
          ...(workspaceWrite.status === "fail" ? [workspaceWrite.detail] : []),
          ...(platformProof ? [platformProof] : []),
        ],
        auth_sources: [
          {
            source: "native_session",
            availability: "unavailable",
            verification: "not_run",
            detail: "no default store by design (accounts are named profiles)",
          },
        ],
      });
    },

    run(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
      return start(spec, false);
    },

    // The review parser reads every streamed text: each turn's text is keyed so
    // a turn agy ended on a refused call can be abandoned (permission-continuation.ts).
    review(spec: HarnessRunSpec): AsyncIterable<HarnessEvent> {
      return start(spec, true);
    },

    async cancel(sessionId: string): Promise<void> {
      running.get(sessionId)?.abort();
    },

    // INV-135: pinned routing is admitted by THIS probe (there is no default
    // store for the harness doctor to credit).
    credentialProfileIdentity: agyProfileLoginIdentity,
    recentAskReadinessMaxAgeMs: 90_000,
    async probeCredentialProfile(profile, abortSignal, options) {
      // The signal must reach the live probe: dropping it left an aborted
      // doctor sweep waiting out the probe's own 30s timeout.
      return probeAgyCredentialProfile(
        profile,
        {
          runModelProbe: defaultAgyModelProbe,
          prepareProfileKeychain: (home) => prepareProfileKeychain(home),
          onLocalTimeout: options?.onLocalTimeout,
        },
        abortSignal,
      );
    },
  };
}

async function* runAgy(
  spec: HarnessRunSpec,
  prepareProfileKeychain: (home: string, platform?: NodeJS.Platform) => void,
  listModels: (spec: HarnessModelSpec) => Promise<HarnessModel[]>,
  call: { review: boolean; cancel: AbortSignal; usageStore: AgyUsageStore },
): AsyncIterable<HarnessEvent> {
  if (!promptWithInstructions(spec)) {
    yield {
      type: "error",
      session_id: spec.session_id,
      ts: nowIso(),
      error: "agy requires nonempty input for headless execution",
    };
    yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
    return;
  }
  const profile = spec.credential_profile;
  // Л-4: no engine-default credential — an unpinned agy run has nothing to
  // route. Typed stream refusal (error then completed), the one refusal
  // mechanism every adapter's profile gate uses.
  if (!profile) {
    yield {
      type: "error",
      session_id: spec.session_id,
      ts: nowIso(),
      error:
        "agy has no engine-default credential; pin a named account (--profile, or `claudexor profiles add agy <id>`)",
    };
    yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
    return;
  }
  const route = resolveAgyProfileRoute(profile, spec.env);
  if ("refusal" in route) {
    yield { type: "error", session_id: spec.session_id, ts: nowIso(), error: route.refusal };
    yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
    return;
  }

  // Path and identity failures are unsafe and stop before the vendor child.
  // A recoverable security-tool miss keeps agy's own file fallback available;
  // a custom test seam may model that same operational degradation.
  try {
    prepareProfileKeychain(route.home);
  } catch (error) {
    if (isAgyProfileKeychainUnsafe(error)) {
      yield {
        type: "error",
        session_id: spec.session_id,
        ts: nowIso(),
        error: redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300),
      };
      yield { type: "completed", session_id: spec.session_id, ts: nowIso() };
      return;
    }
    // The vendor probe/run remains the final transport authority.
  }

  // ONE prepared result: the id sent is the processing receipt's
  // submittedNative (the effort-selected family variant); spec.model_hint
  // stays the caller's requested id. It is chosen first: an effort may ask
  // the account's `agy models` list, and the access decisions below are taken
  // after that wait, as close to the launch as they can be.
  const prepared = await applyAgyRunProcessing(spec, listModels);
  spec = prepared.spec;
  if (call.cancel.aborted || abortSignalFromSpec(spec)?.aborted) {
    yield { type: "completed", session_id: spec.session_id, ts: nowIso(), aborted: true };
    return;
  }

  const stampProfile = (ev: HarnessEvent): HarnessEvent => {
    if (!ev.credential_route) ev.credential_route = "vendor_native";
    if (!ev.credential_source) ev.credential_source = "native_session";
    if (!ev.credential_profile_id) ev.credential_profile_id = profile.profile_id;
    if (spec.processing) {
      ev.processing ??= spec.processing;
      ev.processing_cost_basis ??= spec.processing_cost_basis;
    }
    return ev;
  };

  // Write access and attachments depend on the version of the agy this run launches.
  const versioned = spec.access === "workspace_write" || (spec.attachments?.length ?? 0) > 0;
  const cli = versioned ? yield* observeAgyWorkspaceWriteCli(spec, route.env, call.cancel) : null;
  if (versioned && !cli) return;

  // Read grant, session policy (readonly or workspace_write), and inline or file input (#653).
  const reads = readsForTry(spec);
  const access = yield* prepareAgyRunInput(spec, route.home, cli?.facts, reads);
  if (!access) return;
  const { settings } = access;

  // AGY 1.1.13 selects print mode from piped stdin only without a print/prompt flag.
  const args = ["--output-format", "stream-json"];
  // Л-18: without --add-dir agy resolves relative paths against its own app
  // data dir instead of the workspace (live-proven §1.2d).
  args.push("--add-dir", spec.cwd);
  args.push(...accessArgs(spec.access));
  if (prepared.nativeModel) args.push("--model", prepared.nativeModel);
  // INV-137: the vendor conversation id is the resumable native session.
  if (spec.resume_session_id) args.push("--conversation", spec.resume_session_id);

  // The version-dependent decisions above hold only for the program they were made on.
  if (cli && !(yield* confirmAgyWorkspaceWriteProgram(spec, route.env, cli, call.cancel))) return;

  // Each vendor process gets its own fresh `--settings` file from the immutable
  // parent snapshot (Turn 0's file is removed on exit; continuations verify the
  // profile settings revision before spawning, #818).
  const resumeId = spec.resume_session_id?.trim() || null;
  // What the launched agy did with offered copies and with the run's own input,
  // read from its own frames.
  const watch = watchAgyAttachments(access.attachments);
  const run = async function* (policy: AgyTurnSessionPolicyHandle) {
    const launch = access.forLaunch(policy.settingsWritten);
    const ownInput = watchAgyOwnInput(
      access.inputParts,
      {
        profileId: profile.profile_id,
        access: spec.access,
        oldCli: spec.access === "workspace_write" && !cli?.facts.folderRule,
        ruleWritten: policy.settingsWritten && access.carried.ownInputRules.length > 0,
        settingsFailed: !policy.settingsWritten && access.carried.ownInputRules.length > 0,
      },
      reads,
    );
    if (launch.accessNote) yield launch.accessNote;
    yield* runAgyWithPermissionContinuation({
      spec,
      args: [...policy.settingsArgs, ...args],
      input: launch.input,
      cancelled: call.cancel,
      speechKeys: call.review,
      initialUsageBaseline: resumeId ? call.usageStore.get(profile.profile_id, resumeId) : null,
      onConfirmedUsage: (id, usage) => call.usageStore.set(profile.profile_id, id, usage),
      confirmPolicy: () => policy.confirmContinuationPolicy(),
      ownInput,
      singleNativeDispatch: watch.exposed,
      ...(cli
        ? {
            confirmProgram: (signal) =>
              confirmAgyWorkspaceWriteProgram(spec, route.env, cli, signal),
          }
        : {}),
      launch: (vendor) =>
        (async function* () {
          try {
            yield* watch.launch(
              runCliHarness({
                program: AGY_PROGRAM,
                bin: AGY_BIN(),
                args: vendor.args,
                input: vendor.input,
                spec: vendor.spec,
                env: route.env,
                windowsConsole: AGY_WINDOWS_CONSOLE,
                label: "agy",
                redact: redactSecrets,
                observeStderr: vendor.observeStderr,
                parseStderrFailure: vendor.parseStderrFailure,
                parseEvent: watch.parser(vendor.parseEvent),
                beforeSpawn: () => {
                  vendor.beforeSpawn?.();
                  if (policy.settingsWritten && access.confirmAllow) {
                    // In-call continuations also require the same regular-file revision.
                    if (vendor.beforeSpawn) policy.assertContinuationPolicy();
                    else access.confirmAllow();
                  }
                },
                onLaunched: watch.started,
              }),
            );
          } finally {
            policy.disposeInitial();
          }
        })(),
    });
  };
  const events = withAgyTurnSessionPolicy(
    {
      settings,
      sessionId: spec.session_id,
      access: spec.access === "workspace_write" ? "workspace_write" : "readonly",
      required: access.settingsRequired,
      terminalRequested: access.terminalRequested,
      carried: access.carried,
      profileHome: route.home,
      policyRevision: access.policyRevision,
    },
    run,
  );
  for await (const ev of watch.delivery(events)) yield stampProfile(ev);
}
