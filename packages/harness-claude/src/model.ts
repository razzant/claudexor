import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve as resolvePath } from "node:path";
import type {
  CaptureResult,
  CaptureTermination,
  ModelAdapter,
  ModelAdapterContext,
} from "@claudexor/core";
import {
  captureTerminationOf,
  modelFailureErrors,
  observeHarnessProgram,
  onProgramObservationChange,
  runCaptureRaw,
  SharedRead,
} from "@claudexor/core";
import type {
  ControlModelCatalogResponse,
  CredentialProfile,
  EffortResolution,
  HarnessModel,
  HarnessProgramIdentity,
  ModelCallOptions,
  ModelCallRequest,
  ModelCallResult,
  ModelCatalogEntry,
  ModelRoute,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import {
  claudeAdvertisedEffortsForRun,
  claudeRunEffortResolution,
  detectClaudeVersion,
  probeClaudeEffortLevels,
  resolveClaudeBin,
} from "./effort-probe.js";
import { probeAuthStatus } from "./index.js";
import { checkModelLogin, modelStepEnv, refuseUnadmitted } from "./model-login.js";
import {
  CLAUDE_TOOL_REPLY_SCHEMA,
  ClaudeModelError,
  renderClaudeModelPrompt,
  usesToolReply,
  validateClaudeToolChoice,
} from "./model-prompt.js";
import { captureClaudeModelObservation } from "./model-probe.js";
import { problem } from "./model-failure.js";
import { rateLimitReceipts } from "./model-frames.js";
import { claudeModelScratchRoot, openCallDir, releaseCallDir } from "./model-scratch.js";
import { emptyResult, mapClaudeRun, type ClaudeModelSpawnResult } from "./model-stream.js";
import { resolvedSelector } from "./model-verdict.js";
import { CLAUDE_PROGRAM } from "./program.js";

export { claudeModelScratchRoot, reclaimClaudeModelScratch } from "./model-scratch.js";

type Env = Record<string, string | null | undefined>;

/** One model turn plus the StructuredOutput tool turn (live-verified 2.1.340). */
const TOOL_REPLY_MAX_TURNS = "2";

/** What one `claude -p` child needs; the seam tests replace. */
interface ClaudeModelSpawnRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: Env;
  /** One stream-json user frame on stdin (never argv: Windows' 8,191-char
   * command line and `.cmd` shim quoting cannot carry arbitrary text). */
  input: string;
  abortSignal: AbortSignal;
}

interface ClaudeModelAdapterDeps {
  spawn?: (request: ClaudeModelSpawnRequest) => Promise<ClaudeModelSpawnResult>;
  resolveBin?: () => string;
  probeAuthStatus?: typeof probeAuthStatus;
  /** The account's picker, captured by the one catalog read that owns it. */
  probeModels?: typeof captureClaudeModelObservation;
  /** The installed program a catalog read is keyed by and attributed to (passive). */
  observeProgram?: typeof observeHarnessProgram;
  /** The installed binary's `--effort` ladder and version (INV-105). */
  probeEffortLevels?: typeof probeClaudeEffortLevels;
  detectVersion?: typeof detectClaudeVersion;
  /** Parent of the stable working directory and per-call scratch directories. */
  scratchRoot?: () => string;
  /** Identity of a stdin frame and of a reply that names none. */
  newId?: () => string;
  now?: () => number;
}

/** Default spawn: the shared byte-exact process owner, under its combined
 * buffer budget. An abort stops the whole tree; the capture says whether the
 * read reached EOF, what became of the child and when each rate-limit frame
 * arrived. */
async function spawnClaude(request: ClaudeModelSpawnRequest): Promise<ClaudeModelSpawnResult> {
  const receipts = rateLimitReceipts(Date.now);
  const exit = await runCaptureRaw(request.bin, request.args, {
    cwd: request.cwd,
    env: request.env,
    input: request.input,
    abortSignal: request.abortSignal,
    cancelSignal: "SIGTERM",
    cancelKillDelayMs: 2000,
    stdoutBytes: true,
    onOutput: (stream, chunk) => {
      if (stream === "stdout") receipts.write(chunk);
    },
  });
  return {
    code: exit.code,
    signal: exit.signal,
    stdout: exit.stdoutBytes ?? Buffer.alloc(0),
    stderr: exit.stderr,
    stdoutEnded: exit.stdoutEnded === true,
    ...(exit.drain ? { drain: exit.drain } : {}),
    ...(exit.termination ? { termination: exit.termination } : {}),
    rateLimitReceivedAt: receipts.times,
  };
}

/** Survivors a stop could not rule out, in the process owners' disclosure shape. */
function terminationDisclosure(termination: CaptureTermination | undefined) {
  if (termination?.status !== "unconfirmed") return null;
  const { reason, groups } = termination;
  const alive = reason === "group_alive" || reason === "direct_child_alive";
  return {
    survivors: alive ? [...groups] : [],
    unresolved: alive ? [] : groups.map((pgid) => ({ pgid, reason })),
    reason,
  };
}

/** Node reports a child that never started as an error of the `spawn` syscall. */
function neverStarted(error: unknown): boolean {
  const syscall = (error as { syscall?: unknown } | null)?.syscall;
  return typeof syscall === "string" && syscall.startsWith("spawn");
}

/** The launcher as the child in `cwd` would find it: an explicitly relative
 * path resolves from there, as the spawn layer does; a bare name stays a PATH search. */
function launcherIn(bin: string, cwd: string): string {
  return isAbsolute(bin) || !/[\\/]/.test(bin) ? bin : resolvePath(cwd, bin);
}

/** The picker's selector resolutions as part of the catalog's identity: a
 * `default` that moves to another model, with the same ids listed, is another
 * catalog, so a selection bound to the old one no longer holds. */
function resolutionDigest(resolutions: ReadonlyMap<string, string>): string {
  const pairs = [...resolutions].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256")
    .update(JSON.stringify(["claude", pairs]))
    .digest("hex");
}

/** One physical catalog read and the picker resolutions it saw. */
interface ClaudeCatalogRead {
  catalog: ControlModelCatalogResponse;
  /** Picker selector -> the exact model it resolved to in this read. */
  resolutions: ReadonlyMap<string, string>;
}

/** Refuse unsupported explicit options before auth, catalog or spawn. */
function validateOptions(options: ModelCallOptions): void {
  for (const option of [
    "maxOutputTokens",
    "temperature",
    "serviceTier",
    "processingPreference",
  ] as const) {
    if (options[option] !== undefined)
      throw new ClaudeModelError(
        "unsupported_parameter",
        `The Claude Code model transport does not support ${option}.`,
        { parameter: option },
      );
  }
}

function catalogEntry(row: HarnessModel, efforts: readonly string[]): ModelCatalogEntry {
  return {
    id: row.id,
    label: row.label ?? null,
    isDefault: row.id === "default",
    contextWindow: row.context_window ?? null,
    maxContextWindow: null,
    maxOutputTokens: null,
    inputModalities: [],
    // Claude's ladder is CLI-wide, not per model: what the installed binary
    // accepts (INV-105), unverified for this account.
    reasoningEfforts: [...efforts],
    reasoningEffortsVerified: false,
    defaultReasoningEffort: null,
    supportedOptions: ["toolChoice", "reasoningEffort", "parallelToolCalls"],
  };
}

/**
 * Claude Code (`claude -p`) as a raw model source: one locked-down, stateless
 * launch per model step, never a harness session. No settings, MCP servers,
 * slash commands, built-in tools or persisted session; the caller's functions
 * travel as text and come back through a fixed structured-output contract.
 * Inside that launch the CLI may repeat its own request (retry, continuation,
 * structured-output correction); the result discloses what its stream shows.
 */
export function createClaudeModelAdapter(deps: ClaudeModelAdapterDeps = {}): ModelAdapter {
  const spawn = deps.spawn ?? spawnClaude;
  const resolveBin = deps.resolveBin ?? resolveClaudeBin;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const scratchRoot = deps.scratchRoot ?? claudeModelScratchRoot;
  const probeModels = deps.probeModels ?? captureClaudeModelObservation;
  const observeProgram = deps.observeProgram ?? observeHarnessProgram;
  const probeStatus = deps.probeAuthStatus ?? probeAuthStatus;
  const effortOwner = {
    probeEffortLevels: deps.probeEffortLevels ?? probeClaudeEffortLevels,
    detectVersion: deps.detectVersion ?? detectClaudeVersion,
  };
  const reads = new SharedRead<ClaudeCatalogRead>();
  /** Launch login proofs in flight: a program change voids each one. */
  const proofs = new Set<AbortController>();
  /** Claude program changes seen so far (each voids what was read before it). */
  let revision = 0;
  const programChanged = (when: string) =>
    new ClaudeModelError("auth_changed", `The Claude program changed ${when}.`);
  const stopWatching = onProgramObservationChange((harness) => {
    if (harness && harness !== CLAUDE_PROGRAM.id) return;
    revision += 1;
    reads.invalidate(undefined, programChanged("during catalog discovery"));
    for (const proof of proofs) proof.abort(programChanged("before the launch"));
  });
  /** The read behind each object `catalog()` returned, with the revision it
   * began at: an operation compares the answer with the read it selected,
   * never with another operation's, and refuses one a program change outlived. */
  const selected = new WeakMap<object, ClaudeCatalogRead & { revision: number }>();
  const resolutionsFor = (context: ModelAdapterContext) => {
    const read = context.catalogRead ?? context.catalog;
    const known = read && selected.get(read);
    if (known && known.revision !== revision)
      throw programChanged("after catalog discovery; nothing was sent");
    if (known?.catalog.credentialProfileId !== context.profile.profile_id) return undefined;
    // The host's validated copy, when given, is of that same read.
    const copy = context.catalog;
    return copy && copy.observedAt !== known.catalog.observedAt ? undefined : known.resolutions;
  };

  /** What the installed binary accepts for `--effort` (INV-105): its live
   * `--help` ladder, or the recorded snapshot only on the version it was
   * captured from; otherwise nothing is claimed. */
  const installedEfforts = async (signal: AbortSignal): Promise<readonly string[]> => {
    const efforts = await effortOwner.probeEffortLevels(signal);
    return claudeAdvertisedEffortsForRun(
      efforts,
      efforts.live ? null : await effortOwner.detectVersion(signal),
    );
  };

  /** One physical catalog read: the login in the launch's own environment,
   * the account's picker in a capture this read owns (never the Agent's
   * cached or shared answer), then the installed `--effort` ladder. The
   * picker is that program's answer: its path and remembered version. */
  const readCatalog = async (
    profile: CredentialProfile,
    signal: AbortSignal,
    sourceProgram: HarnessProgramIdentity | null,
  ): Promise<ClaudeCatalogRead> => {
    await checkModelLogin(profile, signal, "catalog", probeStatus);
    const observation = await probeModels({
      cwd: scratchRoot(),
      credentialProfile: profile,
      abortSignal: signal,
    });
    signal.throwIfAborted();
    // Manifest hints are presence floors, not this account's catalog.
    const live = observation.rows.filter((row) => row.origin === "live");
    if (live.length === 0 || observation.observedAtMs === null)
      throw new ClaudeModelError(
        "catalog_unavailable",
        "Claude Code did not list this account's models; no catalog is claimed.",
        { reason: "model_picker_unavailable" },
        true,
      );
    const efforts = await installedEfforts(signal);
    signal.throwIfAborted();
    const resolutions = new Map<string, string>();
    for (const row of live) if (row.resolved_model) resolutions.set(row.id, row.resolved_model);
    return {
      resolutions,
      catalog: {
        sourceProgram,
        source: "claude",
        credentialProfileId: profile.profile_id,
        accountFingerprint: null,
        // Daemon-internal (the public catalog drops it): what a binding compares.
        capabilityFingerprint: resolutionDigest(resolutions),
        observedAt: new Date(observation.observedAtMs).toISOString(),
        provenance: "claude_cli_initialize",
        clientVersion: null,
        clientVersionSource: null,
        models: live.map((row) => catalogEntry(row, efforts)),
      },
    };
  };

  return {
    id: "claude",
    // The picker proves presence, never absence (model-probe.ts, INV-104).
    inventoryAbsence: "advisory",
    // model-verdict.ts: an unproven answering model stays unknown.
    statesModelMismatch: true,
    // Only a read this adapter returned resolves an alias; none is assumed.
    resolvedModel: (catalogRead, model) =>
      resolvedSelector(selected.get(catalogRead)?.resolutions, model) ?? null,
    close: stopWatching,
    async catalog(context): Promise<ControlModelCatalogResponse> {
      const { profile, signal } = context;
      const begun = revision;
      refuseUnadmitted(profile);
      // No dated reuse (INV-135): no owned file version proves a remembered
      // answer of this login current. Identical reads in flight (profile,
      // known credential generation, observed program) share one physical
      // read; each caller still selects on its own copy.
      const program = await observeProgram(CLAUDE_PROGRAM, modelStepEnv(profile), resolveBin(), {
        probe: false,
      });
      const key =
        Number.isFinite(context.credentialGeneration) && program.program?.version
          ? JSON.stringify(["claude", profile, context.credentialGeneration, program.key])
          : null;
      const read = await reads.read(profile.profile_id, key, signal, (owned) =>
        readCatalog(profile, owned, program.program),
      );
      const catalog = structuredClone(read.catalog);
      selected.set(catalog, { ...read, revision: begun });
      return catalog;
    },
    async invoke(
      request: ModelCallRequest,
      context: ModelAdapterContext,
    ): Promise<ModelCallResult> {
      const route: ModelRoute = {
        source: "claude",
        credentialProfileId: context.profile.profile_id,
        accountFingerprint: null,
        model: request.model,
      };
      const toolReply = usesToolReply(request);
      // The stream echoes no option back, so none is reported as applied
      // (submission is not observation); the effort receipt says what was sent.
      const appliedOptions: ModelCallOptions = {};
      let effortResolution: EffortResolution | undefined;
      let dispatched = false;
      let scratch: string | null = null;
      // What the launch's capture read, for the result and its private evidence.
      let received: Buffer = Buffer.alloc(0);
      let receivedAll = false;
      let stage = "claude_cli_stdout";
      let thrown: { error: unknown } | undefined;
      let termination: CaptureTermination | undefined;
      const finish = (result: ModelCallResult): ModelCallResult => {
        // A stop that could not prove the child gone is disclosed, even beside
        // a reply that finished before it.
        const disclosure = terminationDisclosure(termination);
        if (disclosure)
          result.problem = result.problem
            ? {
                ...result.problem,
                context: { ...result.problem.context, termination_unconfirmed: disclosure },
              }
            : problem(
                "termination_unconfirmed",
                "Claude Code answered, but Claudexor could not confirm that its processes ended after the stop.",
                { termination_unconfirmed: disclosure },
              );
        if (
          dispatched &&
          context.captureFailureEvidence &&
          !(result.outcome === "completed" && result.problem === null)
        )
          result.failureEvidence = {
            bodyBase64: received.toString("base64"),
            receivedBytes: received.length,
            bodyComplete: receivedAll,
            stage,
            ...(thrown ? modelFailureErrors(thrown.error) : { errors: [], causeCycle: false }),
          };
        return {
          ...result,
          ...(request.nativeContinuation === undefined ? {} : { nativeContinuation: null }),
          ...(effortResolution ? { effortResolution } : {}),
        };
      };
      try {
        if (
          request.source !== "claude" ||
          (request.account.mode === "pin" &&
            request.account.profileId !== context.profile.profile_id)
        )
          throw new ClaudeModelError(
            "invalid_request",
            "The selected profile does not match the requested Claude route.",
          );
        refuseUnadmitted(context.profile);
        if (
          context.catalog &&
          (context.catalog.source !== "claude" ||
            context.catalog.credentialProfileId !== context.profile.profile_id)
        )
          throw new ClaudeModelError(
            "auth_changed",
            "The model catalog does not belong to the selected Claude account.",
          );
        validateOptions(request.options);
        validateClaudeToolChoice(request);
        // cacheKey is accepted and not applied: no Claude Code flag carries it,
        // and the prompt cache keys on the stable prompt prefix itself.
        // The installed binary's own ladder decides `--effort` (INV-105).
        effortResolution = (
          await claudeRunEffortResolution(
            { session_id: "model-operation", effort_hint: request.options.reasoningEffort ?? null },
            effortOwner,
            context.signal,
          )
        ).resolution;
        context.signal.throwIfAborted();
        if (effortResolution.resolution === "rejected")
          throw new ClaudeModelError(
            "unsupported_parameter",
            effortResolution.reason ?? "The requested reasoningEffort is not supported.",
            { parameter: "reasoningEffort" },
          );
        const effort = effortResolution.submitted;
        const rendered = renderClaudeModelPrompt(request);
        const env = modelStepEnv(context.profile);
        // The stable working directory and this step's own prompt file.
        const { cwd, dir, systemPromptPath } = openCallDir(scratchRoot(), rendered.systemPrompt);
        scratch = dir;
        const args = [
          "-p",
          "--input-format",
          "stream-json",
          // stream-json, not json: the same terminal result frame plus the init
          // frame (offered tools), assistant frames (tools actually used, the
          // answering model, each provider response), retry, compaction and
          // rate_limit_event frames (quota resets).
          "--output-format",
          "stream-json",
          "--verbose",
          "--setting-sources",
          "",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
          "--tools",
          "",
          "--model",
          request.model,
          "--system-prompt-file",
          systemPromptPath,
          ...(effort ? ["--effort", effort] : []),
          ...(toolReply
            ? [
                "--json-schema",
                JSON.stringify(CLAUDE_TOOL_REPLY_SCHEMA),
                "--max-turns",
                TOOL_REPLY_MAX_TURNS,
              ]
            : ["--max-turns", "1"]),
        ];
        const input = `${JSON.stringify({
          type: "user",
          message: { role: "user", content: rendered.content },
          parent_tool_use_id: null,
          uuid: newId(),
        })}\n`;
        // One launcher for the proof and the launch, found from where the child runs.
        const bin = launcherIn(resolveBin(), cwd);
        // The catalog read proved the login for selection, on the program then
        // installed (a change since voids it); the launch needs the vendor's verdict
        // again, just before it, with that launcher there. A change meanwhile voids it.
        const resolutions = resolutionsFor(context);
        const proof = new AbortController();
        proofs.add(proof);
        try {
          await checkModelLogin(
            context.profile,
            AbortSignal.any([context.signal, proof.signal]),
            "dispatch",
            probeStatus,
            { bin, cwd },
          );
          proof.signal.throwIfAborted();
          context.signal.throwIfAborted();
          await context.onDispatch(route);
          dispatched = true;
        } finally {
          proofs.delete(proof);
        }
        const notLaunched = (message: string, retryable = true) => {
          stage = "claude_cli_launch";
          return finish({
            ...emptyResult({ ...route, model: null }),
            problem: problem(
              "transport_not_delivered",
              message,
              {
                generationStarted: false,
                requestDelivery: { state: "not_delivered", basis: "process_not_started" },
                failure: {
                  cause: "transport_not_delivered",
                  scope: "unknown",
                  generation: "not_started",
                },
              },
              retryable,
            ),
          });
        };
        // The durable dispatch mark can itself have waited across an update,
        // or outlived the operation (the capture would still start a child).
        if (proof.signal.aborted)
          return notLaunched("Claude Code changed before launch; nothing was sent.");
        if (context.signal.aborted)
          return notLaunched("The operation ended before launch; nothing was sent.", false);
        let exit: ClaudeModelSpawnResult;
        try {
          exit = await spawn({ bin, args, cwd, env, input, abortSignal: context.signal });
        } catch (error) {
          thrown = { error };
          termination = captureTerminationOf(error);
          // A failed byte capture keeps the stdout it read within budget and
          // its EOF: private evidence only, never parsed into a reply or usage.
          const read = error as Partial<Pick<CaptureResult, "stdoutBytes" | "stdoutEnded">> | null;
          const prefix = read?.stdoutBytes;
          if (Buffer.isBuffer(prefix)) {
            received = prefix;
            receivedAll = read?.stdoutEnded === true;
          }
          if (context.signal.aborted || !neverStarted(error)) throw error;
          return notLaunched(
            `Claude Code could not be started; nothing was sent: ${redactSecrets(
              error instanceof Error ? error.message : String(error),
            ).slice(0, 300)}`,
          );
        }
        received = exit.stdout;
        receivedAll = exit.stdoutEnded;
        termination = exit.termination;
        // What the capture read decides, even when Cancel won the race after a
        // complete result: provider completion and cancellation are separate facts.
        return finish(
          mapClaudeRun({
            request,
            context,
            route,
            appliedOptions,
            exit,
            toolReply,
            nowMs: now(),
            responseIdentity: newId(),
            // Only the operation's own selected read resolves an alias.
            resolutions,
            // The caller cancelled and our stop reached this launch.
            cancelled: context.signal.aborted && exit.termination !== undefined,
          }),
        );
      } catch (error) {
        thrown ??= { error };
        const result = emptyResult(route, appliedOptions);
        result.route = { ...route, model: null };
        if (dispatched) {
          result.outcome = "unknown";
          result.problem = problem(
            context.signal.aborted ? "cancelled" : "transport_unknown",
            context.signal.aborted
              ? "The Claude model call was cancelled after dispatch; its outcome is unknown."
              : "The Claude generation outcome is unknown; Claudexor did not launch it again.",
            { failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" } },
          );
        } else if (error instanceof ClaudeModelError) {
          result.problem = error.problem;
        } else {
          result.problem = context.signal.aborted
            ? problem("cancelled", "The model operation was cancelled before dispatch.")
            : problem("model_unavailable", "The Claude model request could not be prepared.", {
                detail: redactSecrets(error instanceof Error ? error.message : String(error)).slice(
                  0,
                  300,
                ),
              });
        }
        return finish(result);
      } finally {
        // Never throws: a cleanup fault cannot replace the result.
        if (scratch) releaseCallDir(scratch, termination);
      }
    },
  };
}
