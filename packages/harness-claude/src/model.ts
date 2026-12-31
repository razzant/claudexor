import { randomUUID } from "node:crypto";
import type {
  CaptureResult,
  CaptureTermination,
  ModelAdapter,
  ModelAdapterContext,
} from "@claudexor/core";
import {
  captureTerminationOf,
  composeSpawnEnv,
  inputRequirementsShortfall,
  modelFailureErrors,
  observeHarnessProgram,
  onProgramObservationChange,
  SharedRead,
} from "@claudexor/core";
import type {
  ControlModelCatalogResponse,
  EffortResolution,
  HarnessProgramIdentity,
  ModelCallOptions,
  ModelCallRequest,
  ModelCallResult,
  ModelRoute,
} from "@claudexor/schema";
import { redactSecrets } from "@claudexor/util";
import {
  CLAUDE_PDF_MINIMUM_VERSION,
  claudeDocumentVersionSupported,
} from "./capability-profile.js";
import {
  claudeAdvertisedEffortsForRun,
  claudeRunEffortResolution,
  detectClaudeVersion,
  probeClaudeEffortLevels,
  resolveClaudeBin,
} from "./effort-probe.js";
import { probeAuthStatus } from "./index.js";
import { claudeCreditIdentity, claudeModelCreditEvents } from "./credit-identity.js";
import {
  catalogEntry,
  resolutionDigest,
  type ClaudeCatalogRead,
  type SelectedCatalogRead,
} from "./model-catalog-read.js";
import { checkModelLogin, modelStepEnv, refuseUnadmitted } from "./model-login.js";
import {
  CLAUDE_MODEL_INPUT_CLASSES,
  CLAUDE_TOOL_REPLY_SCHEMA,
  renderClaudeModelPrompt,
  usesToolReply,
  validateClaudeModelOptions,
  validateClaudeToolChoice,
} from "./model-prompt.js";
import { ClaudeModelError, unsupported } from "./model-refusal.js";
import { captureClaudeModelObservation } from "./model-probe.js";
import { problem } from "./model-failure.js";
import { ObservedModelLimits } from "./model-limits.js";
import {
  launcherIdentity,
  launcherIn,
  spawnClaude,
  type ClaudeModelSpawnRequest,
} from "./model-launch.js";
import { claudeModelScratchRoot, openCallDir, releaseCallDir, stepCwd } from "./model-scratch.js";
import { emptyResult, mapClaudeRun, type ClaudeModelSpawnResult } from "./model-stream.js";
import { resolvedSelector } from "./model-verdict.js";
import { CLAUDE_PROGRAM } from "./program.js";
import { asksForCache, modelStepCache, modelStepCacheOptions } from "./prompt-cache.js";

export { claudeModelScratchRoot, reclaimClaudeModelScratch } from "./model-scratch.js";

/** One model turn plus the StructuredOutput tool turn (live-verified 2.1.340). */
const TOOL_REPLY_MAX_TURNS = "2";

interface ClaudeModelAdapterDeps {
  spawn?: (request: ClaudeModelSpawnRequest) => Promise<ClaudeModelSpawnResult>;
  resolveBin?: () => string;
  probeAuthStatus?: typeof probeAuthStatus;
  /** The account's picker, captured by the one catalog read that owns it. */
  probeModels?: typeof captureClaudeModelObservation;
  /** Installed program identity for catalog attribution and PDF version admission. */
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
  /** Limits the results stated, which a later catalog read repeats as observed. */
  const observed = new ObservedModelLimits();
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
  const selected = new WeakMap<object, SelectedCatalogRead>();
  const readBehind = (context: ModelAdapterContext) => {
    const read = context.catalogRead ?? context.catalog;
    return read && selected.get(read);
  };
  const resolutionsOf = (context: ModelAdapterContext) => {
    const known = readBehind(context);
    if (known?.catalog.credentialProfileId !== context.profile.profile_id) return undefined;
    // The host's validated copy, when given, is of that same read.
    const copy = context.catalog;
    return copy && copy.observedAt !== known.catalog.observedAt ? undefined : known.resolutions;
  };
  const resolutionsFor = (context: ModelAdapterContext, identity: string | null) => {
    const known = readBehind(context);
    if (known && (known.revision !== revision || known.identity !== identity))
      throw programChanged("after catalog discovery; nothing was sent");
    return resolutionsOf(context);
  };

  /** The installed version, asked once per binary and remembered by the program
   * observer: which cache options a step can honor depends on it. */
  const installedVersion = async (env: ReturnType<typeof modelStepEnv>, bin: string) =>
    (await observeProgram(CLAUDE_PROGRAM, env, bin)).program?.version ?? null;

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
    { profile, onCreditPicker }: Parameters<ModelAdapter["catalog"]>[0],
    signal: AbortSignal,
    sourceProgram: HarnessProgramIdentity | null,
    askVersion: () => Promise<string | null>,
  ): Promise<ClaudeCatalogRead> => {
    await checkModelLogin(profile, signal, "catalog", probeStatus);
    onCreditPicker?.(claudeCreditIdentity(profile.isolation_locator)?.payerId ?? null);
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
    const cacheOptions = modelStepCacheOptions(sourceProgram?.version ?? (await askVersion()));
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
        models: live.map((row) => catalogEntry(row, efforts, cacheOptions)),
      },
    };
  };

  return {
    id: "claude",
    inputClasses: CLAUDE_MODEL_INPUT_CLASSES,
    // The picker proves presence, never absence (model-probe.ts, INV-104).
    inventoryAbsence: "advisory",
    // model-verdict.ts: an unproven answering model stays unknown.
    statesModelMismatch: true,
    // Only a read this adapter returned resolves an alias; none is assumed.
    resolvedModel: (catalogRead, model) =>
      resolvedSelector(selected.get(catalogRead)?.resolutions, model) ?? null,
    close: stopWatching,
    async catalog(context): Promise<ControlModelCatalogResponse> {
      const { profile, signal, credentialGeneration, onCreditPicker } = context;
      refuseUnadmitted(profile);
      // No dated reuse (INV-135). An external sign-in can change the payer
      // without advancing the generation, so a credit picker never joins.
      const env = modelStepEnv(profile);
      const bin = resolveBin();
      const identity = launcherIdentity(bin, env);
      const program = await observeProgram(CLAUDE_PROGRAM, env, bin, { probe: false });
      // The observer may itself report an already completed update. Its new
      // epoch can start a fresh read; a change across that read cannot publish.
      const begun = revision;
      const key =
        !onCreditPicker && Number.isFinite(credentialGeneration) && program.program?.version
          ? JSON.stringify(["claude", profile, credentialGeneration, program.key, identity])
          : null;
      const read = await reads.read(profile.profile_id, key, signal, (owned) =>
        readCatalog(context, owned, program.program, () => installedVersion(env, bin)),
      );
      if (begun !== revision || launcherIdentity(resolveBin(), env) !== identity)
        throw programChanged("during catalog discovery");
      const catalog = structuredClone(read.catalog);
      const own = { ...read, revision: begun, identity, credentialGeneration };
      observed.apply(catalog, own);
      selected.set(catalog, own);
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
      // (submission is not observation) but the cache lifetime its usage shows
      // (mapClaudeRun); the effort receipt says what was sent.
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
        // The CLI picker proves no provider modalities or verified account fingerprint.
        const shortfall = inputRequirementsShortfall(request.inputRequirements, request.model);
        if (shortfall)
          throw new ClaudeModelError(shortfall.code, shortfall.message, shortfall.context);
        validateClaudeModelOptions(request.options);
        validateClaudeToolChoice(request);
        // `--model` carries the id as given; Node refuses an argument with a NUL
        // only at spawn, after the dispatch mark.
        if (request.model.includes("\0"))
          throw new ClaudeModelError(
            "invalid_request",
            "The Claude model id contains a NUL character, which a command line cannot carry.",
            { parameter: "model" },
          );
        // cacheKey is accepted and not applied: no Claude Code flag carries it,
        // and the prompt cache keys on the prompt prefix itself
        // (`cachePrefixMessages` says where the stable part of it ends).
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
        const env = modelStepEnv(context.profile);
        // One launcher for the version and login checks and the launch, found from
        // where the child runs and identified first: a change since voids the step.
        const cwd = stepCwd(scratchRoot());
        const bin = launcherIn(resolveBin(), cwd);
        const launchIdentity = launcherIdentity(bin, env);
        const launchChanged = () => launcherIdentity(bin, env) !== launchIdentity;
        const asked =
          asksForCache(request.options) && observeProgram(CLAUDE_PROGRAM, env, bin, { cwd });
        // As in catalog(): the observer may first report an update already completed.
        const begun = revision;
        const cliVersion = asked ? (await asked).program?.version : null;
        context.signal.throwIfAborted();
        if (begun !== revision || launchChanged())
          throw programChanged("during the version check; nothing was sent");
        const cache = modelStepCache(
          request.options,
          request.model,
          // A read a program change outlived is refused below, before the launch.
          resolutionsOf(context),
          composeSpawnEnv("mirror_native", env),
          cliVersion,
        );
        const rendered = renderClaudeModelPrompt(request, cache.breakpoint, cache.splitSystem);
        const { dir, systemPromptPath } = openCallDir(scratchRoot(), rendered.systemPrompt);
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
        // The catalog read proved the login for selection, on the program then
        // installed (a change since voids it); the launch needs the vendor's verdict
        // again, just before it, with that launcher there. A change meanwhile voids it.
        const resolutions = resolutionsFor(context, launchIdentity);
        const proof = new AbortController();
        proofs.add(proof);
        try {
          if (rendered.requiresPdf) {
            const installed = await observeProgram(CLAUDE_PROGRAM, env, bin, { cwd });
            proof.signal.throwIfAborted();
            context.signal.throwIfAborted();
            if (launchChanged())
              throw programChanged("during the PDF version check; nothing was sent");
            const version = installed.program?.version ?? null;
            if (!claudeDocumentVersionSupported(version))
              unsupported(
                `Native PDF requires a verified Claude Code ${CLAUDE_PDF_MINIMUM_VERSION} or newer.`,
                { reason: "pdf_cli_version", installedVersion: version },
              );
          }
          await checkModelLogin(
            context.profile,
            AbortSignal.any([context.signal, proof.signal]),
            "dispatch",
            probeStatus,
            { bin, cwd },
          );
          proof.signal.throwIfAborted();
          context.signal.throwIfAborted();
          if (launchChanged())
            throw programChanged("during the launch login check; nothing was sent");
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
        if (launchChanged())
          return notLaunched("Claude Code changed before launch; nothing was sent.");
        const onRateLimits = claudeModelCreditEvents(context, env.CLAUDE_CONFIG_DIR);
        let exit: ClaudeModelSpawnResult;
        try {
          exit = await spawn({
            bin,
            args,
            cwd,
            env: { ...env, ...cache.env, ...rendered.env },
            input,
            abortSignal: context.signal,
          });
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
        const result = mapClaudeRun({
          request,
          context: { ...context, onRateLimits },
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
        });
        const read = context.catalogRead ?? context.catalog;
        observed.note(result, request.model, read && selected.get(read), new Date(now()));
        return finish(result);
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
