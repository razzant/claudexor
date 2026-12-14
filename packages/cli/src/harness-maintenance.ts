import { loadConfig } from "@claudexor/config";
import { noProjectRepoRoot } from "@claudexor/util";
import type { HarnessAdapter } from "@claudexor/core";
import type { CredentialProfile } from "@claudexor/schema";
import {
  programUpdateAvailable,
  programObservationPublisher,
  invalidateProgramObservations,
  resolveHarnessCommandOnPath,
  programPlatform,
  resolveSelectedProgramAsync,
  resolveSelectedProgram,
  verifyProgramSelection,
} from "@claudexor/core";
import {
  ControlProblem,
  HarnessVendorVersion,
  type HarnessMaintenanceEntry,
  type HarnessMaintenanceEvidence,
  type HarnessProgram,
  type HarnessProgramCommand,
  type SelectedHarnessProgram,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import {
  acquireHarnessInstallLease,
  HARNESS_INSTALL_LOCK_TIMEOUT_MS,
} from "./harness-install-lease.js";
import { installerRuntime, type InstallerRuntimeOptions } from "./harness-install-runtime.js";
import { harnessProgram, harnessProgramAdapter } from "./harness-programs.js";
import { newestSource, observeNewest } from "./harness-newest.js";
import {
  productNpmCopy,
  recoveryRefusalAdvice,
  renameRefusalProblem,
  replacementProgram,
  retireProductNpmCopy,
  recoverProductNpmCopies,
  windowsRenameRefusal,
  type WindowsRenameRefusal,
} from "./harness-npm-conversion.js";
import { prepareProgramCommand, previewProgramCommand } from "./harness-program-command.js";

export type HarnessInspection = Omit<HarnessMaintenanceEntry, "operation">;
export interface MaintenanceOptions extends InstallerRuntimeOptions {
  program?: HarnessProgram;
  fetch?: typeof fetch;
  now?: () => Date;
  lock?: boolean;
  /** Durable service acknowledges this evidence before any vendor mutation. */
  beforeMutation?: (evidence: HarnessMaintenanceEvidence) => Promise<void>;
  requester?: HarnessMaintenanceEvidence["requester"];
  activeRunsAtStart?: number | null;
  installOnly?: boolean;
  dryRun?: boolean;
  planProfileProgramCleanup?: HarnessAdapter["planProfileProgramCleanup"];
  credentialProfiles?: readonly CredentialProfile[];
}
const action = (available: boolean, reason: string, commands: HarnessProgramCommand[]) => ({
  available,
  reason: available ? null : reason,
  commands: available ? commands : [],
});
/** Why Install does not run. It points to Update only where Update has a command
 * for the selection; otherwise this platform's own reason stands. */
function installRefusal(
  program: HarnessProgram,
  platform: NodeJS.Platform,
  selection: Pick<SelectedHarnessProgram, "path" | "version">,
  updates: boolean,
): string {
  const data = programPlatform(program, platform);
  const own = data?.install
    ? "A program is already selected."
    : (data?.reasons?.install ?? `${program.id} has no installer for ${platform}.`);
  if (!selection.path) return own;
  if (selection.version) return updates ? "A program is already selected; use Update." : own;
  return updates
    ? "The selected program cannot answer --version; repair it or use Update before installing."
    : `The selected program cannot answer --version. ${own}`;
}
function programActions(
  program: HarnessProgram,
  selection: SelectedHarnessProgram,
  runtime: ReturnType<typeof installerRuntime>,
): HarnessInspection["actions"] {
  const harness = program.id;
  const data = programPlatform(program, runtime.platform);
  const converting = productNpmCopy(program, selection, runtime) !== null;
  const pinnedCopy = converting && selection.overrideValue !== null;
  const pinnedReason =
    "An override pins the program to the old product-made npm copy; clearing the override lets Update replace it.";
  const update = converting ? data?.install : data?.update;
  const preview = (command: HarnessProgramCommand | undefined, path = selection.path) =>
    command ? [previewProgramCommand(command, runtime, path)] : [];
  const exactCommands =
    converting && data?.exactVersion?.kind === "exec" && data.exactVersion.command === "{program}"
      ? [...preview(data.install), ...preview(data.exactVersion, null)]
      : preview(data?.exactVersion);
  // An action this platform has no command for gives the platform's own reason,
  // never a pointer to the other action, which may be unavailable too.
  const actions = {
    install: action(
      !selection.path && !!data?.install,
      installRefusal(program, runtime.platform, selection, !!update),
      preview(data?.install),
    ),
    update: action(
      !!selection.path && !!update && !pinnedCopy,
      pinnedCopy
        ? pinnedReason
        : !selection.path && update
          ? data?.install
            ? "No program is selected; use Install."
            : `No program is selected. ${installRefusal(program, runtime.platform, selection, false)}`
          : ((converting ? data?.reasons?.install : data?.reasons?.update) ??
            `${harness} has no update command for ${runtime.platform}.`),
      preview(update),
    ),
    exactVersion: action(
      !pinnedCopy &&
        !!data?.exactVersion &&
        (!converting || !!data.install) &&
        (data.exactVersion.kind !== "exec" ||
          data.exactVersion.command !== "{program}" ||
          !!selection.path),
      pinnedCopy
        ? pinnedReason
        : converting && !data?.install
          ? (data?.reasons?.install ??
            `${harness} has no vendor installer for this conversion on ${runtime.platform}.`)
          : (data?.reasons?.exactVersion ??
            (selection.path
              ? `${harness} has no exact-version command for ${runtime.platform}.`
              : "Install the program before requesting an exact version.")),
      exactCommands,
    ),
  };
  // Windows can launch app execution aliases that are not readable executable
  // images. Only the OS launch can establish that an installer command is absent.
  if (runtime.platform === "win32") return actions;
  for (const offered of Object.values(actions)) {
    if (!offered.available) continue;
    for (const command of offered.commands) {
      if (command.kind !== "exec" || command.command.startsWith("{")) continue;
      if (
        !resolveHarnessCommandOnPath(
          command.command,
          runtime.environment.PATH ?? "",
          runtime.platform,
          runtime.environment,
        ).command
      ) {
        offered.available = false;
        offered.reason = `${command.command} is not available on this machine; install it before running this vendor command.`;
        offered.commands = [];
        break;
      }
    }
  }
  return actions;
}
export async function inspectHarness(
  harness: string,
  options: MaintenanceOptions & { latest?: boolean } = {},
): Promise<HarnessInspection> {
  const program = options.program ?? harnessProgram(harness);
  const runtime = installerRuntime(program, options);
  const publish = programObservationPublisher(program, runtime);
  const selection = options.spawn
    ? resolveSelectedProgram(program, runtime)
    : await resolveSelectedProgramAsync(program, runtime);
  publish(selection);
  const now = (options.now ?? (() => new Date()))();
  const newest = options.latest
    ? await observeNewest(program, runtime.platform, runtime.arch, options.fetch, now)
    : {
        status: "not_read" as const,
        source: newestSource(program, runtime.platform, runtime.arch)?.url ?? null,
      };
  return {
    harness,
    selection,
    observedAt: now.toISOString(),
    newest,
    updateAvailable: programUpdateAvailable(
      program.versionScheme,
      selection.version,
      newest.status === "available" ? newest.version : null,
    ),
    releaseNotesUrl: program.releaseNotesUrl ?? null,
    actions: programActions(program, selection, runtime),
  };
}

export interface HarnessUpdateReceipt extends HarnessMaintenanceEvidence {
  ok: boolean;
  harness: string;
  dryRun: boolean;
}
function changed(before: SelectedHarnessProgram, after: SelectedHarnessProgram): boolean {
  return (
    before.path !== after.path ||
    before.realPath !== after.realPath ||
    before.version !== after.version
  );
}
export function emptyMaintenanceEvidence(
  target: HarnessMaintenanceEvidence["target"],
  requester = { source: "cli", requestId: null as string | null },
): HarnessMaintenanceEvidence {
  return {
    phase: "accepted",
    target,
    requester,
    installationHome: null,
    commands: [],
    before: null,
    after: null,
    elsewhere: null,
    activeRunsAtStart: null,
    exitCode: null,
    outcome: "unknown",
    mutation: "none",
    termination: "not_applicable",
    limitations: [],
    progress: [],
    problem: null,
  };
}

/** A problem code needs at least one character; an empty or non-string thrown
 * or recorded code yields the owning path's fallback instead of a throw. */
export function maintenanceProblemCode(code: unknown, fallback: string): string {
  return typeof code === "string" && code.length > 0 ? code : fallback;
}

/** One vendor operation under the installation HOME. Newest lookup is never
 * an update prerequisite. Package metadata is consulted only for conversion. */
export async function runHarnessUpdate(
  harness: string,
  requested?: string,
  options: MaintenanceOptions = {},
): Promise<HarnessUpdateReceipt> {
  const version = requested === "latest" || requested === undefined ? null : requested;
  const evidence = emptyMaintenanceEvidence(
    version ? { kind: "version", version } : { kind: "latest", version: null },
    options.requester,
  );
  const receipt: HarnessUpdateReceipt = {
    ...evidence,
    ok: false,
    harness,
    dryRun: options.dryRun === true,
  };
  let lease: ReturnType<typeof acquireHarnessInstallLease> | undefined;
  let prepared: Awaited<ReturnType<typeof prepareProgramCommand>> | undefined;
  const preparedCommands: Array<Awaited<ReturnType<typeof prepareProgramCommand>>> = [];
  let started = false;
  let cleaned = false;
  let verifyFinalSelection = !receipt.dryRun;
  let program: HarnessProgram | undefined;
  let runtime: ReturnType<typeof installerRuntime> | undefined;
  let conversion:
    | {
        selection: SelectedHarnessProgram;
        installerFailure: (Error & { code: string }) | null;
        installerExit: number | null;
      }
    | undefined;
  let renameRefusal: WindowsRenameRefusal | undefined;
  let recoveryRefusals: WindowsRenameRefusal[] = [];
  const observe = () =>
    verifyProgramSelection(() => resolveSelectedProgram(program!, runtime!), receipt.limitations);
  let otherBefore: SelectedHarnessProgram | undefined;
  const other = () => {
    const sourceEnv = { ...runtime!.sourceEnv, [program!.overrideEnv]: "" };
    return resolveSelectedProgram(program!, {
      ...runtime!,
      sourceEnv,
      maskedPaths: receipt.before?.path
        ? [receipt.before.path, receipt.before.realPath!].filter(Boolean)
        : [],
    });
  };
  try {
    if (version && !HarnessVendorVersion.safeParse(version).success)
      throw Object.assign(
        new Error(
          "Use --vendor-version with one exact version; previous and baseline are retired.",
        ),
        { code: "invalid_vendor_version" },
      );
    program = options.program ?? harnessProgram(harness);
    runtime = installerRuntime(program, options);
    receipt.installationHome = runtime.home;
    receipt.activeRunsAtStart = options.activeRunsAtStart ?? null;
    if (options.lock !== false && !options.dryRun)
      lease = acquireHarnessInstallLease(runtime.home, HARNESS_INSTALL_LOCK_TIMEOUT_MS);
    receipt.phase = "preparing";
    let before = observe();
    receipt.before = before;
    otherBefore = other();
    const cleanup =
      options.planProfileProgramCleanup ??
      (!options.program ? harnessProgramAdapter(harness)?.planProfileProgramCleanup : undefined);
    /** True once removal may have started, even if it then failed part-way. */
    const cleanupProfiles = async (recoverOnly: boolean, selected: SelectedHarnessProgram) => {
      if (!cleanup || options.dryRun) return false;
      let executing = false;
      try {
        const profiles =
          options.credentialProfiles ?? loadConfig(noProjectRepoRoot()).global.credential_profiles;
        const plan = cleanup(profiles, selected, { recoverOnly });
        receipt.limitations.push(...plan.limitations.map(redactSecrets));
        if (!plan.paths.length) return false;
        receipt.profileCleanup ??= { plannedPaths: [], removedPaths: [] };
        receipt.profileCleanup.plannedPaths.push(...plan.paths);
        await options.beforeMutation?.(receipt);
        executing = true;
        const result = plan.execute(() => resolveSelectedProgram(program!, runtime!));
        receipt.profileCleanup.removedPaths.push(...result.removed);
        receipt.limitations.push(...result.limitations.map(redactSecrets));
        cleaned ||= result.removed.length > 0;
      } catch (error) {
        receipt.limitations.push(
          `Profile program cleanup did not finish: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
        );
      }
      return executing;
    };
    // Unavailable actions cannot mutate even profile copies. Healthy repeated
    // Install is an idempotent read; broken Install still gets recovery first.
    if (!(options.installOnly && before.path && !version)) {
      const initial = programActions(program, before, runtime)[
        version ? "exactVersion" : before.path ? "update" : "install"
      ];
      if (!initial.available)
        throw Object.assign(new Error(initial.reason!), { code: "program_action_unavailable" });
    }
    if (!options.dryRun) {
      const recovered = await recoverProductNpmCopies(program, runtime, async (path) => {
        receipt.limitations.push(`Recovering interrupted npm conversion at ${path}.`);
        await options.beforeMutation?.(receipt);
      });
      receipt.limitations.push(...recovered.limitations.map(redactSecrets));
      recoveryRefusals = recovered.refusals;
      cleaned ||= recovered.changed;
      if (recovered.changed) before = observe();
    }
    // A recovery pass that planned nothing cannot have moved the selection; a
    // mute program would otherwise spend another version-check budget here.
    if (await cleanupProfiles(true, before)) before = observe();
    const data = programPlatform(program, runtime.platform);
    const copy = productNpmCopy(program, before, runtime);
    if (version && program.majorVersion && Number(version.split(".")[0]) !== program.majorVersion)
      throw new Error(`${harness} supports only ${program.majorVersion}.x (#668).`);
    if (options.installOnly && before.path && !version) {
      // The final observation below determines health, including a first launch
      // that did not answer, for dry runs too. No command ran or exit is invented.
      verifyFinalSelection = true;
      receipt.ok = true;
      return receipt;
    }
    const available = programActions(program, before, runtime)[
      version ? "exactVersion" : before.path ? "update" : "install"
    ];
    if (!available.available)
      throw Object.assign(new Error(available.reason!), { code: "program_action_unavailable" });
    const command = copy
      ? data!.install!
      : version
        ? data!.exactVersion!
        : before.path
          ? data!.update!
          : data!.install!;
    const exact = version ? data?.exactVersion : undefined;
    // An exact verb on a product npm copy first needs a native vendor program.
    // Keep the old package selected until both planned commands have succeeded.
    const exactAfterInstall =
      !!copy && !!exact && exact.kind === "exec" && exact.command === "{program}";
    const selectedCommand = copy && exact && !exactAfterInstall ? exact : command;
    if (version && version === before.version && !copy) {
      receipt.ok = true;
      receipt.after = before;
      receipt.outcome = "not_changed";
      return receipt;
    }
    prepared = await prepareProgramCommand(
      selectedCommand,
      runtime,
      before.path,
      version,
      options.fetch,
    );
    preparedCommands.push(prepared);
    receipt.commands = [prepared.evidence];
    if (options.dryRun) {
      if (exactAfterInstall)
        receipt.limitations.push(
          "The exact version will be requested from the new vendor program before retiring the old npm copy.",
        );
      receipt.ok = true;
      return receipt;
    }
    const execute = async (
      invocation: Awaited<ReturnType<typeof prepareProgramCommand>>,
      allowFailure = false,
    ) => {
      receipt.phase = "installing";
      receipt.mutation = "unknown";
      await options.beforeMutation?.(receipt);
      const result = invocation.run();
      started = true;
      receipt.exitCode = result.exitCode;
      receipt.progress = [...receipt.progress, ...result.progress].slice(-40);
      if (result.exitCode !== 0) {
        const failure = Object.assign(
          new Error(result.progress.at(-1) ?? `Vendor command exited ${result.exitCode}`),
          { code: "vendor_command_failed" },
        );
        if (!allowFailure) throw failure;
        return failure;
      }
      return null;
    };
    const installerFailure = await execute(prepared, !!copy);
    const installerExit = receipt.exitCode;
    try {
      if (copy && exactAfterInstall) {
        const native = replacementProgram(program, copy, runtime, receipt.limitations);
        if (!native.path || !native.version)
          throw Object.assign(
            new Error(
              "The vendor installer did not produce a versioned replacement; conversion removed nothing.",
            ),
            { code: "conversion_verification_failed" },
          );
        if (native.version !== version) {
          const requested = await prepareProgramCommand(
            exact!,
            runtime,
            native.path,
            version,
            options.fetch,
          );
          preparedCommands.push(requested);
          receipt.commands.push(requested.evidence);
          receipt.limitations.push(`Vendor installer exit status: ${installerExit}.`);
          await execute(requested);
        }
        if (replacementProgram(program, copy, runtime, receipt.limitations).version !== version)
          throw Object.assign(
            new Error(
              "The new vendor program did not report the requested exact version; conversion removed nothing.",
            ),
            { code: "conversion_verification_failed" },
          );
      }
      if (copy) {
        const { selection } = retireProductNpmCopy(
          program,
          copy,
          runtime,
          before,
          receipt.limitations,
        );
        conversion = { selection, installerFailure, installerExit };
      }
    } catch (error) {
      renameRefusal = windowsRenameRefusal(error);
      if (!installerFailure) throw error;
      // The replacement passed every check before Windows kept refusing the
      // move, so that refusal is the problem; the exit remains its own fact.
      if (renameRefusal) {
        receipt.limitations.push(
          `The installer exited ${installerExit}: ${redactSecrets(installerFailure.message)}`,
        );
        throw error;
      }
      // The installer's own exit stays the problem; the conversion's reason
      // must not disappear behind it.
      const code = maintenanceProblemCode((error as { code?: unknown } | null)?.code, "");
      receipt.limitations.push(
        `After the installer exited ${installerExit}, npm copy conversion failed${code ? ` (${code})` : ""}: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
      );
      throw installerFailure;
    }
    receipt.ok = true;
    if (cleanup) {
      receipt.after = observe();
      if (receipt.after.path && receipt.after.version) await cleanupProfiles(false, receipt.after);
    }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    receipt.problem = ControlProblem.parse({
      code: maintenanceProblemCode(code, "maintenance_failed"),
      message: redactSecrets(error instanceof Error ? error.message : String(error)),
      retryable: true,
    });
  } finally {
    try {
      if (runtime && program && receipt.before) {
        // Settle against the last observation, after every mutation. An earlier
        // missed answer cannot leave a verification error beside a healthy after.
        receipt.after = verifyFinalSelection ? observe() : resolveSelectedProgram(program, runtime);
        // Guidance for a refused hide reads this final observation, never an earlier one.
        // A recovery's refusal advises only when no problem of this operation does.
        if (renameRefusal && receipt.problem)
          receipt.problem = renameRefusalProblem(
            receipt.problem,
            renameRefusal,
            receipt.after,
            version,
          );
        else if (!conversion && !receipt.problem) {
          const advice = recoveryRefusalAdvice(recoveryRefusals, receipt.after);
          if (advice) receipt.limitations.push(advice);
        }
        if (receipt.ok && conversion) {
          const { selection, installerFailure, installerExit } = conversion;
          if (changed(selection, receipt.after)) {
            const shown = ({ path, realPath, version }: SelectedHarnessProgram) =>
              JSON.stringify({ path, realPath, version });
            const message = `Final selection after npm conversion differs from the verified replacement: expected ${shown(selection)}, observed ${shown(receipt.after)}.`;
            if (installerFailure) receipt.limitations.push(redactSecrets(message));
            receipt.ok = false;
            receipt.problem = ControlProblem.parse({
              code: installerFailure?.code ?? "conversion_verification_failed",
              message: redactSecrets(installerFailure?.message ?? message),
              retryable: true,
            });
          } else if (installerFailure) {
            receipt.limitations.push(
              `The installer exited ${installerExit}, but conversion completed because the selected replacement answers its version and is not known to be older.`,
            );
          }
        }
        if (receipt.ok && verifyFinalSelection && (!receipt.after.path || !receipt.after.version)) {
          receipt.ok = false;
          receipt.problem = ControlProblem.parse({
            code: "program_verification_failed",
            message:
              (options.installOnly && !started && receipt.after.path
                ? programActions(program, receipt.after, runtime).install.reason
                : null) ??
              "The selected program did not answer --version after maintenance and profile cleanup.",
            retryable: true,
          });
        }
        const otherAfter = other();
        if (otherBefore) receipt.elsewhere = { before: otherBefore, after: otherAfter };
        const selectedChanged = changed(receipt.before, receipt.after);
        const elsewhereChanged = !!otherBefore && changed(otherBefore, otherAfter);
        receipt.outcome = selectedChanged
          ? "changed"
          : elsewhereChanged
            ? "changed_elsewhere"
            : receipt.after.version
              ? "not_changed"
              : "unknown";
        receipt.mutation =
          selectedChanged || elsewhereChanged || cleaned
            ? "applied"
            : started && !receipt.ok
              ? "unknown"
              : "none";
        // A plain vendor upgrade may follow the vendor's newest line past the
        // adapter's declared major. The observed effect stays recorded as is.
        const major = receipt.after.version?.split(".")[0];
        if (
          receipt.ok &&
          started &&
          program.majorVersion &&
          major !== undefined &&
          Number(major) !== program.majorVersion
        ) {
          receipt.ok = false;
          receipt.problem = ControlProblem.parse({
            code: "program_unsupported_major",
            message: `After the vendor command, the selected ${harness} reports ${receipt.after.version}; Claudexor supports only ${program.majorVersion}.x (#668). The installed program was kept; nothing was rolled back.`,
            retryable: false,
          });
        }
        receipt.limitations = [...new Set(receipt.limitations)];
      }
    } finally {
      receipt.phase = "settled";
      if (program) invalidateProgramObservations(program.id);
      try {
        for (const command of preparedCommands) command.dispose();
      } finally {
        lease?.release();
      }
    }
  }
  return receipt;
}
