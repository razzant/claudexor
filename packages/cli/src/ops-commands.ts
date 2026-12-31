/**
 * Operational commands: daemon lifecycle, auth status/login hints, and the
 * managed secret store. Thin surfaces — every action delegates to the daemon
 * client, gateway, or SecretStore; --json purity via cli-io.
 */
import {
  DaemonClient,
  DaemonTransportError,
  canonicalDefaultSocketPath,
  awaitDaemonTermination,
  defaultSocketPath,
  inspectDaemonWriterLease,
  logPath,
  readToken,
} from "@claudexor/daemon";
import { atRiskNodeAdvisory } from "@claudexor/core";
import {
  ControlHarnessListResponse,
  ControlHarnessModelsResponse,
  ControlHarnessSetupHarness,
  ControlJournalExportReceipt,
  ControlJournalInspection,
  ControlJournalQuarantineReceipt,
  ControlJournalQuarantineRequest,
  ControlJournalValidation,
  ControlSetupJob,
  GitCapability,
} from "@claudexor/schema";
import { CLAUDEXOR_VERSION, safeProblemMessage } from "@claudexor/util";
import { type ParsedArgs, flagStr } from "./args.js";
import { gcCommand } from "./gc-command.js";
export { gcCommand } from "./gc-command.js";
import { harnessListPath, requestedHarnesses, unknownHarnesses } from "./ops-harness-selection.js";
import {
  CliError,
  controlProblemError,
  renderCliFailure,
  usageError,
  unsentAction,
} from "./cli-error.js";
import { accountsCommand, profilesCommand, secretsCommand } from "./credential-commands.js";
import { assertAbsent, rotateStoppedDaemonToken, operatorError } from "./daemon-probe.js";
import { daemonFloorCommand } from "./daemon-floor-command.js";
import { CLI_DAEMON_LAUNCH_SOURCES } from "./daemon-launch.js";
import { reportDaemonStartReady } from "./daemon-start-report.js";
import { daemonLoopLine, daemonStoreLine } from "./daemon-status-report.js";
import { readRouteHealthSection, routeHealthLines } from "./doctor-route-health.js";
import {
  authSourceAvailability,
  checksSummary,
  noModelListLine,
  print,
  printJson,
  printUsageError,
  statusGlyph,
} from "./cli-io.js";
import { authLoginHarnessList, isKnownAuthLoginHarness } from "./auth-login-harnesses.js";
export { authLoginHarnessList, isKnownAuthLoginHarness } from "./auth-login-harnesses.js";
export { stopDaemonForOperator } from "./daemon-run.js";
import {
  DAEMON_START_READY_TIMEOUT_MS,
  ensureDaemon,
  exitCodeForState,
  connectDaemonIfRunning,
  launchDaemon,
  waitForDaemonReady,
  stopDaemonForOperator,
} from "./daemon-run.js";
import { controlApiFetch, followRun, type ControlApiAddress } from "./live.js";
import { streamDurableLogin } from "./setup-login-inline.js";
import { terminalLoginFallback } from "./setup-login-fallback.js";
import { scannerCommand } from "./scanner-command.js";
import { readDaemonDiagnosticTail } from "./startup-diagnostics.js";
import { readDaemonRareHistory, withRareHistory } from "./daemon-rare-history.js";
import {
  assertOperatorDaemonLifecycle,
  daemonOwner,
  daemonUnavailableMessage,
  managedDaemonUnavailable,
} from "./daemon-owner.js";

export function dispatchOpsCommand(
  command: string,
  args: ParsedArgs,
  json: boolean,
): Promise<number> | undefined {
  switch (command) {
    case "auth":
      return authCommand(args, json);
    case "daemon":
      return daemonCommand(args, json);
    case "doctor":
      return doctorCommand(args, json);
    case "gc":
      return gcCommand(args, json);
    case "models":
      return modelsCommand(args, json);
    case "recovery":
      return recoveryCommand(args, json);
    case "secrets":
      return secretsCommand(args, json);
    case "profiles":
      return profilesCommand(args, json);
    case "accounts":
      return accountsCommand(args, json);
    case "scanner":
      return scannerCommand(args, json);
    default:
      return undefined;
  }
}

/** Read a previously selected daemon without authorizing a replacement. */
async function existingConnection() {
  const connection = await connectDaemonIfRunning();
  if (!connection)
    throw new CliError(
      "operational",
      daemonUnavailableMessage("run `claudexor daemon start` first"),
      { code: "daemon_unavailable", retryable: true },
    );
  return connection;
}

export async function existingAddress() {
  return (await existingConnection()).addr;
}

export async function followCommand(runId: string, json: boolean, onOpen?: () => void) {
  const { addr, client } = await existingConnection().catch((error: unknown) => {
    throw unsentAction("Follow request", error);
  });
  try {
    const terminal = await followRun(runId, json, addr, client, onOpen);
    if (json && terminal.streamIncomplete)
      process.stderr.write("claudexor follow: output may be incomplete.\n");
    return exitCodeForState(terminal.status, terminal.facts);
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== "run_observation_lost") throw error;
    process.stderr.write(`claudexor follow: ${error.message}\n`);
    return 1;
  }
}

export async function daemonCommand(args: ParsedArgs, json: boolean): Promise<number> {
  daemonOwner();
  const sub = args._[1] ?? "status";
  if (sub === "floor") return daemonFloorCommand(json);
  if (["start", "stop", "rotate-token"].includes(sub)) assertOperatorDaemonLifecycle();
  if (sub === "start") {
    const deadline = Date.now() + DAEMON_START_READY_TIMEOUT_MS;
    let launch;
    try {
      let ready = await connectDaemonIfRunning(deadline, { purpose: "start" });
      if (!ready) {
        launch = launchDaemon(CLI_DAEMON_LAUNCH_SOURCES.explicitStart);
        ready = await waitForDaemonReady(deadline - Date.now(), launch);
        if (!ready) throw launch.callerError("readiness_wait", DAEMON_START_READY_TIMEOUT_MS);
      }
      // A competing legacy writer can answer before the losing child exits.
      // Attribute a launch only to the PID the serving socket confirmed.
      const existing = !launch || !!launch.failure() || ready.pid !== launch.pid;
      reportDaemonStartReady({
        json,
        socket: defaultSocketPath(),
        servingMode: ready.engine.servingMode,
        pid: existing ? null : (launch?.pid ?? null),
        alreadyRunning: existing,
      });
      return 0;
    } catch (error) {
      return renderCliFailure(json, error, {
        extras: { pid: launch?.pid ?? null, socket: defaultSocketPath(), ready: false },
      });
    } finally {
      launch?.closeCapture();
    }
  }
  if (sub === "logs") {
    const rare = readDaemonRareHistory();
    let tail: string;
    try {
      tail = readDaemonDiagnosticTail({ path: logPath(), lines: 40 }).text;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const message = `no daemon log at ${logPath()} (${detail})`;
      if (!rare?.hasEvents) {
        const problem = rare?.text.trim();
        const hint = problem
          ? `${message}\n${problem}`
          : `${message}; the daemon may not have started on this machine yet`;
        return renderCliFailure(json, new Error(hint));
      }
      tail = `[${safeProblemMessage(message)}]\n`;
    }
    const extra = rare === null ? {} : { rare_tail: rare.text };
    if (json) printJson({ ok: true, log_tail: tail, ...extra });
    else print(rare === null ? tail : withRareHistory(tail, rare.text));
    return 0;
  }

  const token = readToken();
  if (!token) {
    // A first writer holds the lease before it publishes a usable token.
    try {
      await assertAbsent();
    } catch (error) {
      return renderCliFailure(json, error);
    }
    return renderCliFailure(
      json,
      daemonOwner() === "external"
        ? managedDaemonUnavailable()
        : new Error("daemon not initialized and not running. Run `claudexor daemon start`."),
    );
  }
  const client = new DaemonClient(
    daemonOwner() === "external" ? canonicalDefaultSocketPath() : defaultSocketPath(),
    token,
  );
  try {
    if (sub === "status") {
      const health = await client.health();
      if (json) printJson(health);
      else
        print(
          `claudexord: ${JSON.stringify(health)}\n${daemonLoopLine(health)}\n${daemonStoreLine(health)}`,
        );
      return 0;
    }
    if (sub === "stop") {
      // "stop requested" is not "stopped" (W3.5): confirm the daemon's death
      // before reporting success, so scripts and test disposers can trust the
      // exit code instead of racing a still-live process.
      const termination = await stopDaemonForOperator(defaultSocketPath(), {
        inspectLease: inspectDaemonWriterLease,
        shutdown: () =>
          client.shutdown({
            name: "claudexor-cli",
            version: CLAUDEXOR_VERSION,
            pid: process.pid,
            ppid: process.ppid,
          }),
        awaitTermination: awaitDaemonTermination,
      });
      if (termination.outcome === "still_alive") {
        // D-7 projector: one failure envelope; the stop-state facts ride as
        // per-command extras (previously a message-less {ok:false,...} straggler).
        return renderCliFailure(json, new Error(`claudexord stop failed: ${termination.detail}`), {
          extras: { stopping: true, stopped: false, ...termination },
        });
      }
      if (json) printJson({ ok: true, stopping: true, stopped: true, ...termination });
      else
        print(
          termination.outcome === "killed"
            ? `claudexord stopped (${termination.detail})`
            : "claudexord stopped",
        );
      return 0;
    }
    if (sub === "rotate-token") {
      // Rotating under a LIVE daemon would strand it: the daemon keeps the old
      // in-memory token while stop/status would read the new one from disk.
      await rotateStoppedDaemonToken();
      const note = "token rotated; it takes effect on the next daemon start";
      if (json) printJson({ ok: true, rotated: true, note });
      else print(note);
      return 0;
    }
    return renderCliFailure(
      json,
      usageError("usage: claudexor daemon start|status|stop|logs|floor|rotate-token"),
    );
  } catch (err) {
    const error = await operatorError(err);
    const absent = error instanceof CliError && error.code === "daemon_unavailable";
    return renderCliFailure(json, error, {
      messagePrefix:
        sub === "stop" && err instanceof DaemonTransportError && !absent
          ? "daemon stop unconfirmed. Check `claudexor daemon status` before retrying."
          : error instanceof DaemonTransportError
            ? "daemon did not answer. Its state is unknown."
            : undefined,
    });
  }
}

export async function daemonReader() {
  const { addr } = await ensureDaemon();
  return (path: string) => daemonGet(path, addr);
}

export async function daemonGet(path: string, addr?: ControlApiAddress): Promise<unknown> {
  const response = await controlApiFetch(addr ?? (await ensureDaemon()).addr, path);
  if (!response.ok) {
    // The status stays typed so an additive read can tell an older daemon (404).
    throw Object.assign(
      new Error(`control API ${path} failed (${response.status}): ${await response.text()}`),
      { status: response.status },
    );
  }
  return response.json();
}

export async function doctorCommand(args: ParsedArgs, json: boolean): Promise<number> {
  const get = await daemonReader();
  const raw = await get(harnessListPath(args));
  const response = ControlHarnessListResponse.parse(raw);
  const unknown = unknownHarnesses(
    requestedHarnesses(args),
    response.harnesses.map((status) => status.id),
  );
  if (unknown.length > 0) {
    return printUsageError(
      json,
      `claudexor: unknown harness(es): ${unknown.join(", ")} (run \`claudexor harness list --all\`)`,
    );
  }
  // Additive/optional for old-daemon compatibility. Parsing from the raw
  // response preserves omission/null without a second catalog request (and
  // therefore without repeating harness discovery/model probes).
  const parsedGit = GitCapability.nullable()
    .optional()
    .safeParse(
      raw && typeof raw === "object" ? (raw as Record<string, unknown>)["git"] : undefined,
    );
  const git = parsedGit.success ? (parsedGit.data ?? null) : null;
  const advisory = atRiskNodeAdvisory();
  // Additive like `git`: an older engine (404) reports null, not a failure; any
  // other failure is named and never costs the sections above (#569).
  const routeHealth = await readRouteHealthSection(get);
  if (json) {
    printJson({
      harnesses: response.harnesses,
      git,
      node_advisory: advisory,
      route_health: routeHealth.health,
      route_health_problem: routeHealth.problem,
    });
    return 0;
  }
  print(
    git?.status === "available"
      ? `✓ git${git.version ? ` ${git.version}` : ""}`
      : git
        ? `✗ git: ${git.status}${git.remediation ? ` — ${git.remediation}` : ""}`
        : "? git: readiness unavailable from this engine version",
  );
  for (const status of response.harnesses) {
    const version = status.manifest?.version ? ` ${status.manifest.version}` : "";
    print(`${statusGlyph(status.status)} ${status.id}${version}`);
    if (status.enabledIntents.length) print(`    intents: ${status.enabledIntents.join(", ")}`);
    // `intents` is what an explicit selection may run; the Auto pool routes
    // only a doctor-ok harness (empty on degraded/unavailable, #133).
    print(
      `    auto-routable: ${status.routableIntents.length ? status.routableIntents.join(", ") : "(none)"}`,
    );
    print(`    auth sources: ${authSourceAvailability(status)}`);
    print(`    checks: ${checksSummary(status)}`);
    if (status.reasons.length) print(`    reasons: ${status.reasons.join(", ")}`);
    if (status.configuredModelCheck?.status === "rejected") {
      print(`    model: INVALID — ${status.configuredModelCheck.message}`);
    } else if (status.configuredModelCheck?.message) {
      // An advisory harness admitted a model its list lacks: the human form
      // says so too, not only the JSON readiness row.
      print(`    model: ${status.configuredModel ?? ""} — ${status.configuredModelCheck.message}`);
    }
  }
  for (const line of routeHealthLines(routeHealth.health, routeHealth.problem)) print(line);
  if (advisory) print(`advisory: ${advisory}`);
  return 0;
}

/** List the daemon's live model truth for each requested/available harness. */
export async function modelsCommand(args: ParsedArgs, json: boolean): Promise<number> {
  const get = await daemonReader();
  const statuses = ControlHarnessListResponse.parse(await get(harnessListPath(args)));
  const requested = requestedHarnesses(args);
  const unknown = unknownHarnesses(
    requested,
    statuses.harnesses.map((status) => status.id),
  );
  if (unknown.length > 0) {
    return printUsageError(
      json,
      `claudexor: unknown harness(es): ${unknown.join(", ")} (run \`claudexor harness list --all\`)`,
    );
  }
  const ids =
    requested ?? statuses.harnesses.filter((s) => s.status !== "unavailable").map((s) => s.id);
  const route = flagStr(args, "route");
  if (route !== undefined && route !== "local_session" && route !== "api_key") {
    return printUsageError(json, "claudexor: --route must be local_session or api_key");
  }
  const results = await Promise.all(
    ids.map(async (id) =>
      ControlHarnessModelsResponse.parse(
        await get(`/harnesses/${encodeURIComponent(id)}/models${route ? `?route=${route}` : ""}`),
      ),
    ),
  );
  if (json) {
    printJson({ harnesses: results });
    return 0;
  }
  for (const r of results) {
    if (r.source === "none") {
      print(noModelListLine(r.harnessId, statuses.harnesses, route));
      continue;
    }
    // A failed read is not an empty catalog (#393): say what failed.
    if (r.problem) {
      print(
        `${r.harnessId}: model catalog unavailable [source=${r.source}] — ${r.problem.message}`,
      );
      continue;
    }
    print(`${r.harnessId}: ${r.models.length} model(s) [source=${r.source}]`);
    for (const m of r.models) {
      const ctx = m.context_window ? ` (${m.context_window} ctx)` : "";
      const label = m.label && m.label !== m.id ? ` — ${m.label}` : "";
      const routes = m.routes ? ` [routes: ${m.routes.join(", ")}]` : "";
      const resolved =
        m.resolved_model && m.resolved_model !== m.id ? ` → ${m.resolved_model}` : "";
      const hint = m.origin === "hint" ? " (hint)" : "";
      print(`    ${m.id}${label}${resolved}${ctx}${routes}${hint}`);
    }
  }
  return 0;
}

export interface AuthCommandOptions {
  /** ACP owns the interactive terminal: never detach successfully or open a second terminal. */
  acpTerminal?: boolean;
}

export async function authCommand(
  args: ParsedArgs,
  json: boolean,
  options: AuthCommandOptions = {},
): Promise<number> {
  const sub = args._[1] ?? "status";
  const harness = args._[2];
  if (sub === "status") {
    const queryArgs = harness ? { ...args, flags: { ...args.flags, harness } } : args;
    const statuses = ControlHarnessListResponse.parse(
      await daemonGet(harnessListPath(queryArgs, true)),
    ).harnesses;
    // An explicit unknown harness must FAIL LOUDLY, not silently succeed over empty.
    if (harness && !statuses.some((s) => s.id === harness)) {
      return printUsageError(
        json,
        `claudexor: unknown harness '${harness}' (run \`claudexor harness list --all\`)`,
      );
    }
    const filtered = statuses;
    if (json) {
      printJson({ harnesses: filtered });
      return 0;
    }
    for (const s of filtered) {
      print(
        `${statusGlyph(s.status)} ${s.id} ready=${s.status} sources=${authSourceAvailability(s)}`,
      );
      print(`    checks: ${checksSummary(s)}`);
      if (s.reasons.length) print(`    reasons: ${s.reasons.join(", ")}`);
    }
    return 0;
  }
  if (sub === "login") {
    if (!harness) {
      return printUsageError(json, `usage: claudexor auth login <${authLoginHarnessList()}>`);
    }
    if (!isKnownAuthLoginHarness(harness)) {
      return printUsageError(
        json,
        ControlHarnessSetupHarness.safeParse(harness).success
          ? `claudexor: ${harness} has no default account to sign in to — use \`claudexor profiles login ${harness} <profile-id>\``
          : `claudexor: unknown auth-login harness '${harness}' (expected ${authLoginHarnessList()})`,
      );
    }
    // --browser-redirect (codex only): explicit opt-in for the localhost
    // OAuth flow; the default is device-auth (v3.0.3 S6, safe for sibling
    // OpenAI sessions when completed in an isolated browser context).
    const browserRedirect = args.flags["browser-redirect"] === true;
    if (browserRedirect && harness !== "codex") {
      return printUsageError(json, "claudexor: --browser-redirect applies only to codex login");
    }
    const { addr } = await ensureDaemon();
    const response = await controlApiFetch(addr, "/setup/jobs", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        harness,
        action: "login",
        authRequest: "subscription",
        ...(browserRedirect ? { loginFlow: "browser_redirect" } : {}),
      }),
    });
    if (!response.ok) {
      const detail = await response.text();
      // D-7 projector: canonical envelope; harness + HTTP status ride as extras.
      return renderCliFailure(
        json,
        new Error(`could not create durable ${harness} login job (${response.status}): ${detail}`),
        { extras: { harness, status: response.status } },
      );
    }
    const job = ControlSetupJob.parse(await response.json());
    const accepted = !["failed", "cancelled", "timed_out", "not_supported"].includes(job.state);
    // Daemon-hosted login discloses its interaction in the job snapshot:
    // URL-only, device code, or URL plus one-shot completion input. The explicit
    // legacy browser redirect retains its actual external-terminal handoff.
    if (accepted && job.transport === "daemon" && !browserRedirect) {
      if (!json) print(`${harness} login is managed by claudexord as ${job.jobId}.`);
      return streamDurableLogin(addr, job.jobId, {
        label: harness,
        json,
        resumeCommand: `claudexor auth login ${harness}`,
        ...(options.acpTerminal
          ? { detachExitCode: 130 }
          : harness === "codex"
            ? { fallback: { harness: "codex" as const } }
            : {}),
      });
    }
    if (json) {
      const nextAction = terminalLoginFallback(job);
      printJson({ ok: accepted, job, ...(nextAction ? { nextAction } : {}) });
      return accepted ? 0 : 1;
    }
    print(
      accepted
        ? `${harness} login is managed by claudexord as ${job.jobId}: ${job.message}`
        : `${harness} login was not started: ${job.message}`,
    );
    return accepted ? 0 : 1;
  }
  return printUsageError(json, "usage: claudexor auth status|login");
}

export async function recoveryCommand(args: ParsedArgs, json: boolean): Promise<number> {
  const action = args._[1] ?? "inspect";
  const partition = args._[2];
  if (!partition) {
    return printUsageError(
      json,
      "usage: claudexor recovery inspect|validate|export <partition> | quarantine <partition> <fingerprint> quarantine_and_start_fresh",
    );
  }
  const { addr } = await ensureDaemon();
  const base = `/recovery/partitions/${encodeURIComponent(partition)}`;
  const request = async (path: string, init?: RequestInit): Promise<unknown> => {
    const response = await controlApiFetch(addr, path, init);
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      // Preserve the typed server problem (code/retryable/fieldErrors/context)
      // through the ONE projector instead of flattening it to a bare string
      // (QA-063): the top-level projector renders the JSON envelope even when
      // the run fails.
      throw controlProblemError(
        response.status,
        body,
        `journal recovery request failed (HTTP ${response.status})`,
      );
    }
    return body;
  };
  let result: unknown;
  if (action === "inspect") {
    result = ControlJournalInspection.parse(await request(base));
  } else if (action === "validate") {
    result = ControlJournalValidation.parse(await request(`${base}/validate`, { method: "POST" }));
  } else if (action === "export") {
    result = ControlJournalExportReceipt.parse(await request(`${base}/export`, { method: "POST" }));
  } else if (action === "quarantine") {
    const expectedFingerprint = args._[3];
    const confirmation = args._[4];
    const body = ControlJournalQuarantineRequest.parse({ expectedFingerprint, confirmation });
    result = ControlJournalQuarantineReceipt.parse(
      await request(`${base}/quarantine`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  } else {
    return printUsageError(json, `unknown recovery action '${action}'`);
  }
  if (json) printJson(result);
  else print(JSON.stringify(result, null, 2));
  return 0;
}
