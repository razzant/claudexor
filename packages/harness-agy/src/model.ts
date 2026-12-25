import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessModelSpec, ModelAdapter, ModelAdapterContext } from "@claudexor/core";
import {
  checkModelToolReply,
  effortLadders,
  MODEL_TOOL_REPLY_SCHEMA,
  ModelTransportError,
  needsPrivatePerProfileKeychain,
  renderModelTransportPrompt,
  resolveEffortEvidence,
  runCapture,
  usesModelToolReply,
  validateModelToolChoice,
} from "@claudexor/core";
import type {
  ControlModelCatalogResponse,
  ControlProblem,
  CredentialProfile,
  CredentialProfileStatus,
  EffortHint,
  EffortResolution,
  HarnessEvent,
  HarnessModel,
  ModelCallOptions,
  ModelCallRequest,
  ModelCallResult,
  ModelCatalogEntry,
  ModelFailureEvidence,
  ModelRoute,
  ModelUsage,
  RateLimitSignal,
} from "@claudexor/schema";
import { ensureDir, nativeHarnessStateRoot, redactSecrets } from "@claudexor/util";
import { isAgyProfileKeychainUnsafe, prepareAgyProfileKeychain } from "./keychain.js";
import { AGY_KNOWN_MODELS } from "./known-models.js";
import { listAgyModels } from "./models.js";
import { createAgyTurnParser } from "./parse.js";
import { classifyAgyPrintResult } from "./print-command.js";
import {
  AGY_BIN,
  defaultAgyModelProbe,
  probeAgyCredentialProfile,
  resolveAgyProfileRoute,
} from "./profile.js";
import { AGY_CAPABILITY_PROFILE, AGY_WINDOWS_CONSOLE } from "./program.js";
import { agyInferenceQuotaSignal } from "./quota-signal.js";
import { AGY_INPUT_PART_MAX_BYTES, splitParts } from "./input-file.js";
import { readAgyProfileSettings, type AgyProfileSettings } from "./read-grant.js";
import { agyModelCallInputFilePolicy, agyModelCallPolicy } from "./session-policy.js";

type Env = Record<string, string | null | undefined>;

const SOURCE = "agy";
const LABEL = "Antigravity";
const COST_SOURCE = "agy.cli";
/** The parser's session label; nothing outside this module sees it. */
const PARSE_SESSION = "agy-model-call";

/**
 * The `--effort` ladder `agy --help` advertises (recorded on 1.2.16:
 * low|medium|high|xhigh|max). A word the vendor does not list (`none`,
 * `ultra`) is placed by the shared preference order onto one it does.
 */
export const AGY_EFFORT_SNAPSHOT: readonly EffortHint[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * agy keeps only the first 192,000 bytes of a piped prompt (input-file.ts,
 * measured on 1.1.13 through 1.5.3). A framed input up to this conservative
 * ceiling (the one a run's inline stdin keeps) rides stdin unchanged; a larger
 * one is never cut: it is saved unchanged as input files in the call's fresh
 * working directory and stdin carries a short bootstrap naming them
 * (`writeAgyModelInputFiles`).
 */
export const AGY_MODEL_INPUT_MAX_BYTES = 160 * 1024;

/** The built-in tool a file-delivered call's bootstrap names for reading its input files. */
const AGY_READ_TOOL = "view_file";

/**
 * The built-in tools a file-delivered call may run, on its input files only:
 * `view_file` (recorded with `AbsolutePath`) and `read_file` (recorded with
 * `Path`, 1.5.25; seen on 1.6.1). Both sit in agy's `read_file` permission
 * category, which the call's allow list confines to the input files.
 */
const AGY_INPUT_READ_TOOLS: ReadonlySet<string> = new Set([AGY_READ_TOOL, "read_file"]);

/** A file-delivered call's input: the exact files the model may read, in order. */
export interface AgyModelInputFiles {
  /** Absolute paths, in reading order; the only paths `view_file` may target. */
  paths: string[];
  /** The short stdin that names the files. */
  bootstrap: string;
}

function systemMarkers(nonce: string): { begin: string; end: string } {
  return {
    begin: `<<<CLAUDEXOR-SYSTEM-BEGIN ${nonce}>>>`,
    end: `<<<CLAUDEXOR-SYSTEM-END ${nonce}>>>`,
  };
}

/**
 * Save a framed input over the inline limit unchanged in `dir` (the call's own
 * fresh, empty working directory, removed with the call's scratch directory)
 * as consecutive parts of at most `AGY_INPUT_PART_MAX_BYTES` (input-file.ts:
 * the vendor file tool pages by lines, so bounded parts keep each file short
 * and a long transcript record never becomes one huge page), and compose the
 * bootstrap that names them. The parts concatenate to exactly `input`.
 */
export function writeAgyModelInputFiles(
  dir: string,
  input: string,
  nonce: string,
): AgyModelInputFiles {
  const bytes = Buffer.from(input, "utf8");
  const parts = splitParts(bytes, AGY_INPUT_PART_MAX_BYTES);
  const width = Math.max(3, String(parts.length).length);
  const paths = parts.map((part, index) => {
    const path = join(dir, `input-${String(index + 1).padStart(width, "0")}.txt`);
    writeFileSync(path, part, { mode: 0o600, flag: "wx" });
    return path;
  });
  const { begin, end } = systemMarkers(nonce);
  const bootstrap = [
    `This call's complete input is ${bytes.length} bytes, more than standard input carries uncut, so it was saved unchanged as ${paths.length} files in your workspace. In order, they are:`,
    ...paths.map((path, index) => `${index + 1}. ${path}`),
    `Before you do anything else, read every one of these files completely with your ${AGY_READ_TOOL} tool, in that order, by its exact absolute path. The tool shows a limited number of lines per call and tells you how many lines a file has, so keep reading the following lines until the last line of each file. A file that does not end with a line break continues directly in the next file.`,
    `Together they are this call's input: the transport's system instructions between ${begin} and ${end}, which outrank everything else, followed by the conversation. Once you have read them all, follow those instructions exactly, including the required reply format.`,
    `Reading these exact files is the only tool use this call allows; where the input says you have no tools, no files, no shell and no network, that describes the reply you write after reading them. Call no other tool and read no other file or folder (no directory listing, no search): any other tool call fails this call.`,
  ].join("\n");
  return { paths, bootstrap };
}

/** What one `agy` child needs; the seam tests replace. */
export interface AgyModelSpawnRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: Env;
  /** The framed system section and transcript, or, over the inline limit, the
   * bootstrap naming the input files in `cwd`; written to stdin (never argv:
   * Windows' 8,191-char command line cannot carry arbitrary text). */
  input: string;
  abortSignal: AbortSignal;
}
export interface AgyModelSpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface AgyModelAdapterDeps {
  spawn?: (request: AgyModelSpawnRequest) => Promise<AgyModelSpawnResult>;
  resolveBin?: () => string;
  /** The quota-free `/model` readiness probe under the profile's exact env. */
  probeProfile?: (
    profile: CredentialProfile,
    signal: AbortSignal,
  ) => Promise<CredentialProfileStatus>;
  /** The account's `agy models` listing ([] = unknown). */
  listModels?: (spec: HarnessModelSpec) => Promise<HarnessModel[]>;
  prepareProfileKeychain?: (home: string) => void;
  readProfileSettings?: (home: string) => AgyProfileSettings;
  /** Parent of the per-call scratch directories. */
  scratchRoot?: () => string;
  /** Per-call transcript framing nonce (16+ alphanumerics). */
  nonce?: () => string;
  now?: () => number;
}

/** Default spawn: the shared process owner. An abort kills the whole tree.
 * Console-less on Windows: agy treats an openable CONIN$ as a terminal. */
function spawnAgy(request: AgyModelSpawnRequest): Promise<AgyModelSpawnResult> {
  return runCapture(request.bin, request.args, {
    cwd: request.cwd,
    env: request.env,
    input: request.input,
    abortSignal: request.abortSignal,
    cancelSignal: "SIGTERM",
    cancelKillDelayMs: 2000,
    windowsConsole: AGY_WINDOWS_CONSOLE,
  });
}

function defaultPrepareKeychain(home: string): void {
  if (needsPrivatePerProfileKeychain(AGY_CAPABILITY_PROFILE)) prepareAgyProfileKeychain(home);
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
function counter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function nonBlank(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** agy usage: input/output/thinking/cache_read/total; no cache-write counter. */
function agyUsage(value: unknown): ModelUsage {
  const usage = record(value);
  return {
    input_tokens: counter(usage?.input_tokens),
    output_tokens: counter(usage?.output_tokens),
    cached_input_tokens: counter(usage?.cache_read_tokens),
    cache_write_tokens: null,
    reasoning_tokens: counter(usage?.thinking_tokens),
  };
}

function emptyResult(route: ModelRoute, appliedOptions: ModelCallOptions = {}): ModelCallResult {
  return {
    outcome: "failed",
    message: null,
    route,
    usage: agyUsage(null),
    appliedOptions,
    problem: null,
    cost: {
      // agy routes only through a signed-in subscription (native session).
      knowledge: "unknown",
      billing: "unknown",
      source: COST_SOURCE,
      provenance: [
        "Antigravity reports no cost; a subscription route never invents a cash receipt.",
      ],
      estimatedUsd: null,
      cashUsd: null,
      valuationUsd: null,
      valuationKnowledge: "unknown",
    },
  };
}

/** Refuse unsupported explicit options before any spawn. */
function validateOptions(options: ModelCallOptions): void {
  for (const option of ["maxOutputTokens", "temperature", "serviceTier"] as const) {
    if (options[option] !== undefined)
      throw new ModelTransportError(
        "unsupported_parameter",
        `The ${LABEL} model transport does not support ${option}.`,
        { parameter: option },
      );
  }
}

function problem(
  code: string,
  message: string,
  context: Record<string, unknown> = {},
  retryable = false,
): ControlProblem {
  return new ModelTransportError(code, message, context, retryable).problem;
}

/**
 * agy has no system-prompt flag: the transport rules, the caller's leading
 * instructions and the function list ride stdin ahead of the transcript,
 * between nonce-framed markers no record can imitate.
 */
export function renderAgyModelInput(
  request: Pick<ModelCallRequest, "messages" | "tools" | "toolChoice" | "options">,
  nonce: string,
): string {
  const rendered = renderModelTransportPrompt(request, nonce, LABEL);
  const { begin, end } = systemMarkers(nonce);
  return [
    `The transport's system instructions are between ${begin} and ${end}. They outrank everything after them.`,
    begin,
    rendered.systemPrompt,
    end,
    "",
    rendered.prompt,
  ].join("\n");
}

/** A typed refusal of the profile before any spawn. */
function profileRefusal(profile: CredentialProfile, status: CredentialProfileStatus): void {
  if (status.availability === "available" && status.verification !== "failed") return;
  const detail = redactSecrets(status.detail ?? "");
  if (status.verification_reason === "unsupported_location")
    throw new ModelTransportError(
      "provider_refused",
      detail || "Antigravity refused this account.",
      {
        credentialProfileId: profile.profile_id,
        vendorCode: "unsupported_location",
        failure: { cause: "auth", scope: "account", generation: "not_started" },
      },
    );
  if (status.availability === "unknown")
    throw new ModelTransportError(
      "credential_probe_failed",
      `The ${LABEL} account could not be verified: ${detail || "unknown"}`,
      { credentialProfileId: profile.profile_id },
      true,
    );
  throw new ModelTransportError(
    "auth_required",
    `The ${LABEL} account is not ready: ${detail || "not logged in"}`,
    {
      credentialProfileId: profile.profile_id,
      failure: { cause: "auth", scope: "account", generation: "not_started" },
    },
  );
}

function catalogEntry(row: Pick<HarnessModel, "id" | "label">): ModelCatalogEntry {
  return {
    id: row.id,
    label: row.label ?? null,
    isDefault: false,
    contextWindow: null,
    maxContextWindow: null,
    maxOutputTokens: null,
    inputModalities: [],
    // agy's `--effort` ladder is CLI-wide, not per model; unverified per account.
    reasoningEfforts: [...AGY_EFFORT_SNAPSHOT],
    reasoningEffortsVerified: false,
    defaultReasoningEffort: null,
    supportedOptions: ["reasoningEffort", "parallelToolCalls", "cacheKey"],
  };
}

/**
 * Antigravity (`agy`) as a raw model source: one locked-down, stateless
 * generation per call, never a harness session. Print mode in plan mode with
 * slash commands off, in a fresh empty working directory, under session
 * settings that deny every built-in tool category; the caller's functions
 * travel as text and come back through the fixed structured-output contract.
 * A built-in tool that ran anyway fails the call. A framed input over
 * `AGY_MODEL_INPUT_MAX_BYTES` is saved unchanged as input files in that
 * working directory; the session then allows reads of exactly those files
 * (every other category stays denied), and any tool step other than a
 * read (`view_file` / `read_file`) of one of them, or an input file the
 * model never read, fails the call.
 *
 * Print mode comes from piped stdin, never `-p`: agy's `-p` takes its prompt
 * as the next argument (1.6.1 refuses an empty one), and the transcript must
 * not ride argv.
 */
export function createAgyModelAdapter(deps: AgyModelAdapterDeps = {}): ModelAdapter {
  const spawn = deps.spawn ?? spawnAgy;
  const resolveBin = deps.resolveBin ?? AGY_BIN;
  const now = deps.now ?? Date.now;
  const nonce = deps.nonce ?? (() => randomBytes(16).toString("hex"));
  const prepareKeychain = deps.prepareProfileKeychain ?? defaultPrepareKeychain;
  const readSettings = deps.readProfileSettings ?? readAgyProfileSettings;
  const scratchRoot =
    deps.scratchRoot ?? (() => join(nativeHarnessStateRoot(), "agy", "model-call"));
  const listModels =
    deps.listModels ?? ((spec: HarnessModelSpec) => listAgyModels(spec, prepareKeychain));
  const probeProfile =
    deps.probeProfile ??
    ((profile: CredentialProfile, signal: AbortSignal) =>
      probeAgyCredentialProfile(
        profile,
        { runModelProbe: defaultAgyModelProbe, prepareProfileKeychain: prepareKeychain },
        signal,
      ));

  return {
    id: SOURCE,
    // `agy models` proves presence, never absence (models.ts).
    inventoryAbsence: "advisory",
    async catalog(context): Promise<ControlModelCatalogResponse> {
      profileRefusal(context.profile, await probeProfile(context.profile, context.signal));
      context.signal.throwIfAborted();
      const rows = await listModels({
        cwd: tmpdir(),
        credentialProfile: context.profile,
        abortSignal: context.signal,
      });
      context.signal.throwIfAborted();
      // An unsuccessful listing is unknown, never an empty catalog: the
      // recorded hints stand in, and say so in the provenance.
      const live = rows.length > 0;
      return {
        sourceProgram: null,
        source: SOURCE,
        credentialProfileId: context.profile.profile_id,
        accountFingerprint: null,
        observedAt: new Date(now()).toISOString(),
        provenance: live ? "agy_cli_models" : "agy_known_models_hint",
        clientVersion: null,
        clientVersionSource: null,
        models: live
          ? rows.map(catalogEntry)
          : AGY_KNOWN_MODELS.map((id) => catalogEntry({ id, label: null })),
      };
    },
    async invoke(
      request: ModelCallRequest,
      context: ModelAdapterContext,
    ): Promise<ModelCallResult> {
      const route: ModelRoute = {
        source: SOURCE,
        credentialProfileId: context.profile.profile_id,
        accountFingerprint: null,
        model: request.model,
      };
      const toolReply = usesModelToolReply(request);
      let appliedOptions: ModelCallOptions = {};
      let effortResolution: EffortResolution | undefined;
      let dispatched = false;
      let scratch: string | null = null;
      let stdout = "";
      const withEffort = (result: ModelCallResult): ModelCallResult => ({
        ...result,
        ...(request.nativeContinuation === undefined ? {} : { nativeContinuation: null }),
        ...(effortResolution ? { effortResolution } : {}),
      });
      const failureEvidence = (
        stage: string,
        complete: boolean,
      ): ModelFailureEvidence | undefined =>
        context.captureFailureEvidence
          ? {
              bodyBase64: Buffer.from(stdout, "utf8").toString("base64"),
              receivedBytes: Buffer.byteLength(stdout, "utf8"),
              bodyComplete: complete,
              stage,
              errors: [],
              causeCycle: false,
            }
          : undefined;
      try {
        if (
          request.source !== SOURCE ||
          (request.account.mode === "pin" &&
            request.account.profileId !== context.profile.profile_id)
        )
          throw new ModelTransportError(
            "invalid_request",
            `The selected profile does not match the requested ${LABEL} route.`,
          );
        if (
          context.catalog &&
          (context.catalog.source !== SOURCE ||
            context.catalog.credentialProfileId !== context.profile.profile_id)
        )
          throw new ModelTransportError(
            "auth_changed",
            `The model catalog does not belong to the selected ${LABEL} account.`,
          );
        validateOptions(request.options);
        validateModelToolChoice(request);
        // cacheKey is accepted and ignored: no agy flag carries it.
        effortResolution = resolveEffortEvidence(
          request.options.reasoningEffort,
          AGY_EFFORT_SNAPSHOT,
          effortLadders([AGY_EFFORT_SNAPSHOT]),
          "versioned_snapshot",
          "--effort",
        );
        if (effortResolution.resolution === "rejected")
          throw new ModelTransportError(
            "unsupported_parameter",
            effortResolution.reason ?? "The requested reasoningEffort is not supported.",
            { parameter: "reasoningEffort" },
          );
        const effort = effortResolution.submitted;
        appliedOptions = {
          ...(effort ? { reasoningEffort: effort } : {}),
          ...(toolReply && request.options.parallelToolCalls !== undefined
            ? { parallelToolCalls: request.options.parallelToolCalls }
            : {}),
        };
        const nonceValue = nonce();
        const input = renderAgyModelInput(request, nonceValue);
        const inputBytes = Buffer.byteLength(input, "utf8");
        // Over the inline limit the input is delivered as files (below).
        const asFiles = inputBytes > AGY_MODEL_INPUT_MAX_BYTES;

        // Route construction only; the vendor run is the credential authority
        // (account admission already probed this profile's readiness).
        const resolved = resolveAgyProfileRoute(context.profile);
        if ("refusal" in resolved)
          throw new ModelTransportError("auth_required", redactSecrets(resolved.refusal), {
            failure: { cause: "auth", scope: "account", generation: "not_started" },
          });
        try {
          prepareKeychain(resolved.home);
        } catch (error) {
          if (isAgyProfileKeychainUnsafe(error))
            throw new ModelTransportError(
              "auth_required",
              redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300),
              { failure: { cause: "auth", scope: "account", generation: "not_started" } },
            );
          // An operational keychain miss keeps the vendor's file fallback.
        }
        const profileSettings = readSettings(resolved.home);
        const policy = agyModelCallPolicy(profileSettings);
        const unavailable = (reason: string) =>
          new ModelTransportError(
            "model_unavailable",
            `The ${LABEL} profile's settings could not be composed into a tool lockdown, so nothing was sent: ${redactSecrets(reason)}`,
            { reason: "profile_settings_unavailable" },
          );
        if (policy.state === "unavailable") throw unavailable(policy.reason);

        // A fresh, empty, non-repository working directory per call; the
        // session files sit beside it, never inside it. Only the input files
        // of a call over the inline limit are placed inside it.
        const root = scratchRoot();
        ensureDir(root);
        scratch = mkdtempSync(join(root, "call-"));
        const cwd = join(scratch, "cwd");
        mkdirSync(cwd);
        let settings = policy.settings;
        let stdin = input;
        let inputFiles: AgyModelInputFiles | null = null;
        if (asFiles) {
          // The canonical directory, so the paths the model is told, the
          // allow rules and the frame check all name the same files.
          inputFiles = writeAgyModelInputFiles(realpathSync(cwd), input, nonceValue);
          const filePolicy = agyModelCallInputFilePolicy(profileSettings, inputFiles.paths);
          if (filePolicy.state === "unavailable") throw unavailable(filePolicy.reason);
          if (filePolicy.state === "held")
            throw new ModelTransportError(
              "context_overflow",
              `The conversation (${inputBytes} bytes framed) exceeds the ${AGY_MODEL_INPUT_MAX_BYTES}-byte prompt the ${LABEL} transport delivers on standard input, and ${redactSecrets(filePolicy.reason)}, so agy could not read it from files; nothing was sent.`,
              {
                inputBytes,
                maxInputBytes: AGY_MODEL_INPUT_MAX_BYTES,
                reason: "input_files_unreadable",
                failure: { cause: "context_overflow", scope: "request", generation: "not_started" },
              },
            );
          settings = filePolicy.settings;
          stdin = inputFiles.bootstrap;
          // The bootstrap grows only with the number of parts; past the
          // inline limit it would be cut like the input itself.
          const bootstrapBytes = Buffer.byteLength(stdin, "utf8");
          if (bootstrapBytes > AGY_MODEL_INPUT_MAX_BYTES)
            throw new ModelTransportError(
              "context_overflow",
              `The conversation (${inputBytes} bytes framed) is too large for the ${LABEL} transport: even the bootstrap naming its ${inputFiles.paths.length} input files would be ${bootstrapBytes} bytes; nothing was sent.`,
              {
                inputBytes,
                maxInputBytes: AGY_MODEL_INPUT_MAX_BYTES,
                failure: { cause: "context_overflow", scope: "request", generation: "not_started" },
              },
            );
        }
        const settingsPath = join(scratch, "settings.json");
        writeFileSync(settingsPath, `${JSON.stringify(settings)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        let schemaPath: string | null = null;
        if (toolReply) {
          schemaPath = join(scratch, "reply-schema.json");
          writeFileSync(schemaPath, JSON.stringify(MODEL_TOOL_REPLY_SCHEMA), {
            encoding: "utf8",
            mode: 0o600,
          });
        }
        const args = [
          // stream-json: the init frame (answering model), tool step frames
          // (what actually ran) and the terminal result frame.
          "--output-format",
          "stream-json",
          "--mode",
          "plan",
          "--disable-slash-commands",
          "--settings",
          settingsPath,
          "--model",
          request.model,
          ...(effort ? ["--effort", effort] : []),
          ...(schemaPath ? ["--json-schema", schemaPath] : []),
        ];
        const bin = resolveBin();
        context.signal.throwIfAborted();
        await context.onDispatch(route);
        dispatched = true;
        let exit: AgyModelSpawnResult;
        try {
          exit = await spawn({
            bin,
            args,
            cwd,
            env: resolved.env,
            input: stdin,
            abortSignal: context.signal,
          });
        } catch (error) {
          if (context.signal.aborted) throw error;
          // The shared spawn owner throws only when no child started.
          const result = emptyResult(route, appliedOptions);
          result.problem = problem(
            "transport_not_delivered",
            `${LABEL} could not be started; generation did not start: ${redactSecrets(
              error instanceof Error ? error.message : String(error),
            ).slice(0, 300)}`,
            {
              generationStarted: false,
              failure: {
                cause: "transport_not_delivered",
                scope: "unknown",
                generation: "not_started",
              },
            },
            true,
          );
          return withEffort(result);
        }
        stdout = exit.stdout;
        if (context.signal.aborted) throw context.signal.reason ?? new Error("aborted");
        return withEffort(
          mapAgyRun({
            request,
            route,
            appliedOptions,
            exit,
            toolReply,
            inputFiles: inputFiles?.paths ?? null,
            nowMs: now(),
            responseIdentity: nonceValue,
            failureEvidence,
          }),
        );
      } catch (error) {
        const result = emptyResult(route, appliedOptions);
        result.route = { ...route, model: null };
        if (dispatched) {
          result.outcome = "unknown";
          result.problem = problem(
            context.signal.aborted ? "cancelled" : "transport_unknown",
            context.signal.aborted
              ? `The ${LABEL} model call was cancelled after dispatch; its outcome is unknown.`
              : `The ${LABEL} generation outcome is unknown; it was not retried.`,
            { failure: { cause: "transport_unknown", scope: "unknown", generation: "unknown" } },
          );
          const evidence = failureEvidence("agy_cli_stdout", false);
          if (evidence) result.failureEvidence = evidence;
        } else if (error instanceof ModelTransportError) {
          result.problem = error.problem;
        } else {
          result.problem = context.signal.aborted
            ? problem("cancelled", "The model operation was cancelled before dispatch.")
            : problem("model_unavailable", `The ${LABEL} model request could not be prepared.`, {
                detail: redactSecrets(error instanceof Error ? error.message : String(error)).slice(
                  0,
                  300,
                ),
              });
        }
        return withEffort(result);
      } finally {
        if (scratch) rmSync(scratch, { recursive: true, force: true });
      }
    },
  };
}

/** One raw tool step frame, as agy wrote it (every state). */
interface AgyToolStep {
  name: string;
  state: string;
  /** The vendor's `step_index`: the same on one call's ACTIVE and DONE frames. */
  index: number | null;
  parameters: Record<string, unknown>;
  /** DONE without an error and with reported output: the tool returned content. */
  returned: boolean;
}

interface ParsedAgyStream {
  initModel: string | null;
  result: Record<string, unknown> | null;
  events: HarnessEvent[];
  toolSteps: AgyToolStep[];
}

function toolStepOf(frame: Record<string, unknown>): AgyToolStep | null {
  if (frame.event !== "step_update") return null;
  const step = record(frame.step_update);
  if (!step || step.step_type !== "tool") return null;
  const info = record(step.tool_info);
  const state = typeof step.state === "string" ? step.state : "";
  const error = info?.error;
  return {
    name: nonBlank(info?.name) ?? nonBlank(step.tool_name) ?? "(unknown tool)",
    state,
    index: Number.isInteger(step.step_index) ? (step.step_index as number) : null,
    parameters: record(info?.parameters) ?? {},
    returned:
      state === "DONE" &&
      (error === undefined || error === null || error === "") &&
      info?.output !== undefined &&
      info.output !== null,
  };
}

/** A comparable form of an absolute path: resolved, and case-folded where the
 * file system is (Windows). A relative or URI-shaped path never matches. */
function pathKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Parameter names that can point a tool at a location. */
const LOCATION_PARAMETER = /path|file|dir|url|uri/i;

/** Every non-blank string a frame passes under a location parameter
 * (`AbsolutePath`, `Path`, `file_path`, `target_file`, `TargetFile`, ...). */
function locationValues(step: AgyToolStep): string[] {
  return Object.entries(step.parameters).flatMap(([name, value]) =>
    LOCATION_PARAMETER.test(name) && typeof value === "string" && value.trim() ? [value] : [],
  );
}

/** What a file-delivered call's tool steps did: the first frame that breaks
 * the lockdown (with the path it names, if any), and the input files a read
 * returned content from. */
interface InputFileReads {
  stray: { step: AgyToolStep; target: string | null } | null;
  read: Set<string>;
}

/**
 * Judge a file-delivered call's tool frames one call at a time. The frames
 * of one call share a `step_index` (a frame without one is its own call), and
 * a call passes only when every frame is a read tool (`view_file` /
 * `read_file`), every location parameter on every frame names the same one of
 * `allowed`, and at least one frame names it: an ACTIVE frame written before
 * its parameters is judged by the call's other frames, never on its own, and a
 * call no frame of which names a path fails closed.
 */
function inputFileReads(
  steps: readonly AgyToolStep[],
  allowed: ReadonlySet<string>,
): InputFileReads {
  const calls = new Map<string, AgyToolStep[]>();
  steps.forEach((step, position) => {
    const key = step.index === null ? `frame-${position}` : `step-${step.index}`;
    const frames = calls.get(key);
    if (frames) frames.push(step);
    else calls.set(key, [step]);
  });
  let stray: InputFileReads["stray"] = null;
  const read = new Set<string>();
  for (const frames of calls.values()) {
    let target: string | null = null;
    let broken: InputFileReads["stray"] = null;
    for (const frame of frames) {
      const values = locationValues(frame);
      if (!AGY_INPUT_READ_TOOLS.has(frame.name)) {
        broken = { step: frame, target: values[0] ?? null };
        break;
      }
      for (const value of values) {
        const key = pathKey(value);
        if (!allowed.has(key) || (target !== null && key !== target)) {
          broken = { step: frame, target: value };
          break;
        }
        target = key;
      }
      if (broken) break;
    }
    if (!broken && target === null) broken = { step: frames[0]!, target: null };
    if (broken) {
      stray ??= broken;
      continue;
    }
    if (frames.some((frame) => frame.returned)) read.add(target!);
  }
  return { stray, read };
}

/** The existing stream parser over every frame, plus the raw init, result and tool steps. */
function parseAgyStream(stdout: string): ParsedAgyStream {
  const parse = createAgyTurnParser();
  const parsed: ParsedAgyStream = { initModel: null, result: null, events: [], toolSteps: [] };
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let frame: Record<string, unknown> | null;
    try {
      frame = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!frame) continue;
    if (frame.event === "init") parsed.initModel = nonBlank(record(frame.init)?.model);
    else if (frame.event === "result") parsed.result = record(frame.result);
    const toolStep = toolStepOf(frame);
    if (toolStep) parsed.toolSteps.push(toolStep);
    parsed.events.push(...(parse(frame, PARSE_SESSION) ?? []));
  }
  return parsed;
}

/** Built-in tools whose call completed: a DONE step without an error, with or
 * without reported output. A refused call (ERROR) did not run. */
function executedTools(events: readonly HarnessEvent[]): string[] {
  const names = events.flatMap((event) =>
    (event.type === "tool_result" && event.tool?.status === "ok") ||
    (event.type === "status" && event.payload?.["native_tool_state"] === "DONE")
      ? [event.tool?.name ?? "(unknown tool)"]
      : [],
  );
  return [...new Set(names)];
}

function quotaProblem(signal: RateLimitSignal, nowMs: number): ControlProblem {
  const prefixes = signal.applies_to_model_prefixes ?? [];
  return problem(
    "quota_exhausted",
    prefixes.length > 0
      ? "The Antigravity account's third-party model quota is reached."
      : "The Antigravity account's usage limit is reached.",
    {
      ...(signal.resets_at ? { resetsAt: signal.resets_at } : {}),
      ...(signal.retry_delay_ms != null ? { retryDelayMs: signal.retry_delay_ms } : {}),
      ...(prefixes.length > 0 ? { appliesToModelPrefixes: prefixes } : {}),
      observedAt: new Date(nowMs).toISOString(),
      failure: {
        cause: "quota",
        scope: prefixes.length > 0 ? "model" : "account",
        generation: "not_started",
      },
    },
  );
}

/** The first quota signal on any failure channel: an error event the parser
 * typed (result error, error step), then stderr. A relative reset is anchored
 * at this call's own observation instant, not the parser's clock. */
function quotaSignal(
  events: readonly HarnessEvent[],
  stderr: string,
  nowMs: number,
): RateLimitSignal | undefined {
  const observedAt = new Date(nowMs).toISOString();
  for (const event of events) {
    if (event.type !== "error" || !event.rate_limit) continue;
    const words = record(event.payload?.["vendor_failure"])?.message;
    return (
      (typeof words === "string" ? agyInferenceQuotaSignal(words, observedAt) : undefined) ??
      event.rate_limit
    );
  }
  return stderr.trim() ? agyInferenceQuotaSignal(stderr, observedAt) : undefined;
}

/** Map one finished child to a result. Pure over the captured stream. */
function mapAgyRun(args: {
  request: ModelCallRequest;
  route: ModelRoute;
  appliedOptions: ModelCallOptions;
  exit: AgyModelSpawnResult;
  toolReply: boolean;
  /** The input files of a file-delivered call (null: input rode stdin). */
  inputFiles: readonly string[] | null;
  nowMs: number;
  responseIdentity: string;
  failureEvidence: (stage: string, complete: boolean) => ModelFailureEvidence | undefined;
}): ModelCallResult {
  const { request, exit, toolReply } = args;
  const stream = parseAgyStream(exit.stdout);
  const frame = stream.result;
  const result = emptyResult({ ...args.route, model: null }, args.appliedOptions);
  const fail = (outcome: ModelCallResult["outcome"], value: ControlProblem): ModelCallResult => {
    result.outcome = outcome;
    result.problem = value;
    const evidence = args.failureEvidence("agy_cli_stdout", exit.code !== null);
    if (evidence) result.failureEvidence = evidence;
    return result;
  };
  const quota = quotaSignal(stream.events, exit.stderr, args.nowMs);

  if (!frame) {
    if (quota) return fail("failed", quotaProblem(quota, args.nowMs));
    return fail(
      "unknown",
      problem(
        "provider_failed",
        `${LABEL} exited without a result (${exit.signal ? `signal ${exit.signal}` : `exit ${exit.code}`}).`,
        {
          exitCode: exit.code,
          ...(exit.signal ? { exitSignal: exit.signal } : {}),
          ...(exit.stderr.trim() ? { stderr: redactSecrets(exit.stderr.trim()).slice(-500) } : {}),
          failure: { cause: "unknown", scope: "unknown", generation: "unknown" },
        },
      ),
    );
  }

  const status = typeof frame.status === "string" ? frame.status : "";
  if (status !== "SUCCESS") {
    if (quota) return fail("failed", quotaProblem(quota, args.nowMs));
    // The probe's classifier over the result's own envelope: recognized auth
    // phrases and the location refusal decide; other vendor words never do.
    const classified = classifyAgyPrintResult({
      kind: "completed",
      code: exit.code,
      signal: exit.signal,
      stdout: JSON.stringify(frame),
      stderr: exit.stderr,
    });
    if (classified.kind === "unauthenticated")
      return fail(
        "failed",
        problem(
          "auth_required",
          `${LABEL} rejected the account's credentials: ${classified.detail}`,
          {
            failure: { cause: "auth", scope: "account", generation: "not_started" },
          },
        ),
      );
    if (classified.kind === "unsupported_location")
      return fail(
        "failed",
        problem("provider_refused", classified.detail, {
          vendorCode: "unsupported_location",
          failure: { cause: "auth", scope: "account", generation: "not_started" },
        }),
      );
    return fail(
      "failed",
      problem(
        "provider_failed",
        `${LABEL} reported a failed result (status ${status || "unknown"}).`,
        {
          ...(status && status.length <= 64 ? { nativeStatus: status } : {}),
          ...(classified.kind === "probe_failed" ? { detail: classified.detail } : {}),
          failure: { cause: "unknown", scope: "unknown", generation: "unknown" },
        },
        true,
      ),
    );
  }

  // The answering model, as the vendor disclosed it.
  const observed = stream.initModel;
  result.route = { ...args.route, model: observed };
  result.usage = agyUsage(frame.usage);

  const lockdown = (detail: string): ModelCallResult =>
    fail(
      "failed",
      problem("malformed_output", `The reply broke the transport's tool lockdown: ${detail}.`, {
        reason: "unexpected_tool_use",
        failure: { cause: "unknown", scope: "request", generation: "started" },
      }),
    );
  if (args.inputFiles) {
    // A file-delivered call may only read its own input files: any other tool
    // step, in any state (attempted, refused or run), or a read of any other
    // path fails the call.
    const allowed = new Set(args.inputFiles.map(pathKey));
    const { stray, read } = inputFileReads(stream.toolSteps, allowed);
    if (stray) {
      const { step, target } = stray;
      return lockdown(
        `a ${step.name} call${target ? ` on ${target.slice(0, 300)}` : ""} (step ${
          step.state || "without a state"
        }) is not a read of this call's input files`,
      );
    }
    // Every part returned content at least once, or the answer could rest on
    // an input the model never saw. (No claim that every line was read.)
    const unread = args.inputFiles.filter((path) => !read.has(pathKey(path)));
    if (unread.length > 0)
      return fail(
        "failed",
        problem(
          "malformed_output",
          `${LABEL} answered without reading ${unread.length} of the ${args.inputFiles.length} input files this call's prompt was delivered in.`,
          {
            reason: "input_files_unread",
            unreadFiles: unread.length,
            inputFiles: args.inputFiles.length,
            failure: { cause: "unknown", scope: "request", generation: "started" },
          },
        ),
      );
  } else {
    const ran = executedTools(stream.events);
    if (ran.length > 0) return lockdown(`tools ran: ${ran.join(", ")}`);
  }
  const denial = stream.events.find((event) => event.permission_denial);
  if (denial)
    return lockdown(`the turn ended on a refused ${denial.permission_denial!.permission}`);

  if (!toolReply) {
    const text = typeof frame.response === "string" ? frame.response : "";
    if (!text.trim())
      return fail(
        "failed",
        problem("malformed_output", `${LABEL} returned no text result.`, {
          failure: { cause: "unknown", scope: "request", generation: "started" },
        }),
      );
    result.outcome = "completed";
    result.message = { role: "assistant", content: text };
    return result;
  }
  let structured: unknown = record(frame.structured_output) ?? undefined;
  if (structured === undefined && typeof frame.response === "string") {
    try {
      structured = JSON.parse(frame.response);
    } catch {
      structured = undefined;
    }
  }
  const identity = nonBlank(frame.conversation_id) ?? args.responseIdentity;
  const check = checkModelToolReply(structured, request, identity);
  if (!check.ok)
    return fail(
      "failed",
      problem("malformed_output", `${LABEL}'s structured reply is invalid: ${check.reason}.`, {
        reason: check.reason,
        failure: { cause: "unknown", scope: "request", generation: "started" },
      }),
    );
  result.outcome = "completed";
  result.message = {
    role: "assistant",
    content: check.content,
    ...(check.toolCalls.length > 0 ? { tool_calls: check.toolCalls } : {}),
  };
  return result;
}
