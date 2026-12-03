import { missingCodexCapability } from "@claudexor/harness-codex";
import { rmSync } from "node:fs";
import type {
  ControlSetupJob,
  ControlSetupJobTransport,
  SetupDeviceCodeDisclosure,
} from "@claudexor/schema";
import { ACTIVE_SETUP_STATES } from "./setup-job-projection.js";
import { readRunnerDeviceCode } from "./setup-login-protocol.js";

export function clientPtyWaitingPatch(input: {
  job: ControlSetupJob;
  deadlineAt: string;
  startedAt: string;
  command: string;
  authorization: NonNullable<ControlSetupJob["authorization"]>;
}): Partial<ControlSetupJob> {
  return {
    state: "waiting_for_input",
    phase: "launching",
    deadlineAt: input.deadlineAt,
    startedAt: input.startedAt,
    command: input.command,
    authorization: input.authorization,
    message:
      `Ready for the Claudexor client terminal to attach and run the allowlisted ` +
      `${input.job.harness} login.`,
  };
}

export function setupTransportConflict(
  active: ControlSetupJob,
  requested: ControlSetupJobTransport,
): string | null {
  if (active.transport === requested) return null;
  return (
    `another ${active.harness} login job is active (${active.jobId}) with ` +
    `${active.transport} transport; finish or cancel it before starting ${requested}`
  );
}

export function isDeviceCodeSetupJob(job: ControlSetupJob): boolean {
  return job.authorization?.args.includes("app-server") ?? false;
}

export function awaitingSetupUserMessage(job: ControlSetupJob): string {
  return isDeviceCodeSetupJob(job)
    ? `Complete ${job.harness} sign-in: open the URL and enter the one-time code shown in Claudexor.`
    : `Complete ${job.harness} native login in Terminal.`;
}

/**
 * Codex login remedies. They name ChatGPT's device-code toggle and the codex
 * Terminal flow, so they key on the codex harness, never on the `--device-auth`
 * argv Grok's own login shares; another harness keeps its genuine cause. The
 * legacy Terminal handoff is macOS-only (`startObservableLogin` refuses it
 * elsewhere), so only macOS may be told to use it — every other platform
 * reaches these messages through the daemon-hosted device-code flow.
 */
export function deviceAuthUnsupportedMessage(
  harness: string,
  platform: NodeJS.Platform,
  selectedBinary: string | null,
  capability?: { method: string; version?: string },
): string {
  if (harness !== "codex")
    return `${harness} login does not support device-code sign-in in the installed CLI.`;
  const remedy = missingCodexCapability(
    capability?.method ?? "the device-code sign-in capability checked by this job",
    selectedBinary,
    capability?.version,
    platform,
  );
  return platform === "darwin"
    ? `${remedy} For sign-in only, the legacy Terminal browser-redirect can run on the engine host.`
    : remedy;
}

/** Keyed on the authorized codex flow (`--device-auth` Terminal or app-server
 * device-code argv), never on the vendor's rejection prose; "" otherwise. */
export function deviceCodeRejectionRemedy(job: ControlSetupJob, platform: string): string {
  if (job.harness !== "codex") return "";
  if (!job.authorization?.args.includes("--device-auth") && !isDeviceCodeSetupJob(job)) return "";
  const terminal =
    platform === "darwin" ? ", or use `claudexor auth login codex --browser-redirect`" : "";
  return (
    " If the sign-in page rejected your one-time code, enable ChatGPT → Settings → Security → " +
    `"Allow device code login" and retry${terminal}.`
  );
}

export function projectSetupDeviceCode(
  job: ControlSetupJob,
  sidecarPath: string,
): SetupDeviceCodeDisclosure | undefined {
  if (!ACTIVE_SETUP_STATES.has(job.state) || job.phase !== "awaiting_user") return undefined;
  // Any authorized awaiting-user login can carry a disclosure sidecar now:
  // the app-server flows write it after account/login/start, and TERMINAL
  // logins (claude/cursor, codex fallback) write the captured `oauth_url`
  // shape. The sidecar's own jobId/executionId binding below is the gate.
  if (!job.authorization) return undefined;
  let sidecar: ReturnType<typeof readRunnerDeviceCode>;
  try {
    sidecar = readRunnerDeviceCode(sidecarPath);
  } catch {
    return undefined;
  }
  if (
    !sidecar ||
    sidecar.jobId !== job.jobId ||
    sidecar.executionId !== job.authorization.executionId
  ) {
    return undefined;
  }
  return {
    flow: sidecar.flow,
    verificationUrl: sidecar.verificationUrl,
    userCode: sidecar.userCode,
  };
}

export function removeSetupDeviceCodeSidecar(sidecarPath: string): void {
  try {
    rmSync(sidecarPath, { force: true });
  } catch {
    // Best effort: the code is invalid once the durable job is terminal.
  }
}
