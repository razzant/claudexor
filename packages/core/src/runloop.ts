import { measureWork } from "@claudexor/util";
import { prepareNativeProgram, type NativeProgramRun } from "./native-program.js";
import type { HarnessEvent, HarnessRunSpec, HarnessProgram } from "@claudexor/schema";
import { spawnProcess, type ChildStdin } from "./proc.js";
import { WindowsJobLost } from "./windows-run-job.js";
import type { WindowsConsolePolicy } from "./runtime-env.js";
import type { ProcessTreeTerminationOutcome, ReapProcessTreeOptions } from "./process-tree.js";

/**
 * Shared CLI adapter run loop.
 *
 * Every local-CLI adapter (claude/codex/cursor/opencode) streams NDJSON from a
 * spawned binary and translates lines into normalized HarnessEvents. This loop
 * owns the parts that previously drifted between four copy-pasted variants:
 *
 * - stderr is captured (bounded ring buffer, adapter-redacted) and attached to
 *   the terminal `completed` payload as `stderr_tail` whenever it is non-empty
 *   — raw diagnostics only, never a verdict axis (INV-116 untouched). The
 *   tail rides that terminal event, so
 *   persistence into attempt events is guaranteed for consumers that drain
 *   this stream to completion (zero and nonzero exits alike); an
 *   orchestrator-side abort that stops consuming before the terminal event
 *   will not persist it (bounded residue, ledgered). On an unexplained
 *   nonzero exit the same tail is additionally folded into the synthesized
 *   error text (adapters parse that failure-path argument — deliberate
 *   duplication);
 * - unparseable stdout lines and recognized-but-unmapped native events are
 *   COUNTED and reported on the terminal `completed` event payload
 *   (`dropped_unparsed_lines` / `dropped_unrecognized_events`), never silently
 *   discarded;
 * - a pipe that the bounded post-exit drain had to force closed is disclosed on
 *   that payload as `output_drain: "truncated"` (the same key as Codex), never
 *   as a failure;
 * - a terminal `completed` event is guaranteed exactly once on every path
 *   (clean exit, nonzero exit, spawn failure, abort);
 * - abort is honored via the duck-typed AbortSignal smuggled in `spec.extra`
 *   (instanceof checks break across module realms).
 */

const STDERR_RING_MAX = 40;
const STDERR_DETAIL_MAX = 1000;

export function abortSignalFromSpec(spec: HarnessRunSpec): AbortSignal | undefined {
  const signal = spec.extra?.["abortSignal"];
  if (!signal || typeof signal !== "object") return undefined;
  const candidate = signal as Partial<AbortSignal>;
  return typeof candidate.aborted === "boolean" && typeof candidate.addEventListener === "function"
    ? (signal as AbortSignal)
    : undefined;
}

export type CloseStdinIf = (ready: () => boolean) => void;

export interface CliRunLoopOptions {
  program?: HarnessProgram;
  /** Adapter-owned field from the vendor startup frame, never error prose. */
  programVersion?: (frame: unknown) => unknown;
  bin: string;
  args: string[];
  /** Native process I/O seam; event parsing and lifecycle remain production-owned. */
  spawn?: typeof spawnProcess;
  spec: HarnessRunSpec;
  /** One-shot stdin payload. Mutually exclusive with the bidirectional session owner. */
  input?: string;
  /**
   * Translate one parsed JSON stdout object into normalized events.
   * Return `null` for UNRECOGNIZED shapes (counted as dropped) and `[]` for
   * recognized-but-intentionally-skipped events (progress ticks etc.).
   */
  parseEvent: (obj: unknown, sessionId: string) => HarnessEvent[] | null;
  env?: Record<string, string | null | undefined>;
  /** Forwarded to spawnProcess: the adapter's Windows console policy (default `hidden`). */
  windowsConsole?: WindowsConsolePolicy;
  /** Label used in synthesized error messages; defaults to `bin`. */
  label?: string;
  /** Redactor applied to stderr detail before it is surfaced. */
  redact?: (text: string) => string;
  /** Adapter-owned native evidence, observed before diagnostic-tail eviction. */
  observeStderr?: (line: string) => void;
  /** Adapter-owned translation for a recognized stderr-only nonzero exit. */
  parseStderrFailure?: (stderr: string, sessionId: string) => HarnessEvent | null;
  /** Stop and reap the harness immediately after a normalized fatal event. */
  stopAfterEvent?: (event: HarnessEvent) => boolean;
  /** Persist launch evidence before the final synchronous dispatch check. */
  persistBeforeSpawn?: (signal?: AbortSignal) => Promise<void>;
  /** A transport with its own native send gate (including credit authorization). */
  admitSend?: () => void;
  /**
   * The caller's synchronous last check at the action boundary: run after any
   * asynchronous preparation (native program) and the Stop check, with no
   * await before the process is created. A throw refuses the launch: nothing
   * is spawned and no terminal event is synthesized; the error reaches the
   * caller, which owns that refusal.
   */
  beforeSpawn?: () => void;
  /**
   * Bidirectional session support (e.g. Claude's stream-json control
   * protocol). When set, stdin stays open, `initialStdin` is written at spawn,
   * frames matching `matches` are routed to `handle` (an async generator that
   * may yield normalized events and write control responses via the stdin
   * handle), and stdin is closed when `closeStdinOn` matches a frame —
   * the cooperative end of a streaming session. An adapter that must keep the
   * session open past a native terminal frame (a queued live message the CLI
   * runs as its next native turn, a run-owned background task) returns `false`
   * there; the deadline, inactivity and cancel bounds stay the outer limits.
   */
  session?: {
    initialStdin?: string;
    matches: (obj: unknown) => boolean;
    handle: (obj: unknown, io: ChildStdin) => AsyncGenerator<HarnessEvent>;
    closeStdinOn?: (obj: unknown) => boolean;
    /**
     * Called with the live handle after `initialStdin` is written and with
     * `null` exactly once when stdin closes. Between frames the adapter can
     * request EOF with its current close condition. A control handler already
     * using stdin finishes its reply before the loop checks that condition.
     */
    onIo?: (io: ChildStdin | null, sessionId: string, closeStdinIf?: CloseStdinIf) => void;
  };
  /** Injection seam for the whole-tree death proof (deterministic tests of the
   * termination_unconfirmed terminal fact). Forwarded to spawnProcess; production
   * callers never set this. */
  reap?: (opts: ReapProcessTreeOptions) => Promise<ProcessTreeTerminationOutcome>;
  onLaunched?: () => void;
  /** The child never launched, closed after a complete drain, or was confirmed reaped. */
  onTerminationConfirmed?: () => void;
  /** Distinguish an observed exit from a mere end of the adapter stream. */
  reportObservedExit?: boolean;
}

function preSpawnAbortedCompleted(sessionId: string): HarnessEvent {
  return {
    type: "completed",
    session_id: sessionId,
    ts: new Date().toISOString(),
    aborted: true,
    payload: { aborted: true },
  };
}

export async function* runCliHarness(opts: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
  if (abortSignalFromSpec(opts.spec)?.aborted) {
    yield preSpawnAbortedCompleted(opts.spec.session_id);
    return;
  }
  if (!opts.program) {
    yield* runCliHarnessObserved(opts);
    return;
  }
  const program = await prepareNativeProgram(
    opts.program,
    opts.bin,
    opts.spec,
    opts.env,
    !!opts.programVersion,
  );
  if (abortSignalFromSpec(opts.spec)?.aborted) {
    yield program.event(preSpawnAbortedCompleted(opts.spec.session_id));
    return;
  }
  for await (const event of runCliHarnessObserved({ ...opts, bin: program.bin }, program))
    yield program.event(event);
}

async function* runCliHarnessObserved(
  opts: CliRunLoopOptions,
  program?: NativeProgramRun,
): AsyncGenerator<HarnessEvent> {
  if (opts.input !== undefined && opts.session !== undefined) {
    throw new Error("runCliHarness input and session are mutually exclusive stdin owners");
  }
  const { spec } = opts;
  const label = opts.label ?? opts.bin;
  // A harness name for the main-thread work counters, never a path.
  const harness = opts.program?.id ?? opts.label ?? null;
  const redact = opts.redact ?? ((text: string): string => text);
  const ts = (): string => new Date().toISOString();
  const stderrRing: string[] = [];
  let droppedUnparsedLines = 0;
  let droppedUnrecognizedEvents = 0;
  let sawError = false;
  // The harness's OWN stdout frames produced an `error` event (adapter parse or
  // adapter session handler). Never set for a spawn failure, an unconfirmed
  // termination, a stderr-only failure, or the loop's synthesized exit error.
  let harnessReportedError = false;
  let spawnFailed = false;
  let launched = false;
  let launchAdvisory: string | null = null;
  const takeLaunchAdvisory = (): HarnessEvent | null => {
    if (!launchAdvisory) return null;
    const text = redact(launchAdvisory);
    launchAdvisory = null;
    return {
      type: "status",
      session_id: spec.session_id,
      ts: ts(),
      text,
      payload: { launch_advisory: true },
    };
  };
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  // The post-exit drain force-closed a pipe a descendant kept open: what was
  // read is complete, later output was not read. Disclosed, never a failure.
  let outputDrainTruncated = false;
  // QA-027: a cancellation whose whole-tree death proof could not confirm death
  // (a proven-alive survivor group or an unreadable-identity group). Never silent.
  let terminationUnconfirmed: {
    survivors: number[];
    unresolved: Array<{ pgid: number; reason: string }>;
  } | null = null;
  const abortSignal = abortSignalFromSpec(spec);
  if (abortSignal?.aborted) {
    yield preSpawnAbortedCompleted(spec.session_id);
    return;
  }
  const closeUnlaunchedOpening = (): void => {
    try {
      opts.onTerminationConfirmed?.();
    } catch {
      /* Retain the opening if its closure also fails. */
    }
  };
  if (opts.persistBeforeSpawn) {
    let landed = false;
    try {
      await opts.persistBeforeSpawn(abortSignal);
      landed = true;
    } finally {
      // The opening can have reached the file; no child was spawned on these paths.
      if (!landed || abortSignal?.aborted) closeUnlaunchedOpening();
    }
    if (abortSignal?.aborted) {
      yield preSpawnAbortedCompleted(spec.session_id);
      return;
    }
  }
  try {
    // The child receives the work at launch. Refuse while any session move is
    // still reversible, after both program preparation and writer persistence.
    if (opts.admitSend) opts.admitSend();
    else if (spec.credential_profile && spec.credential_profile.credential_kind !== "api_key") {
      const check = spec.extra["assertNativeSendQuota"];
      if (typeof check === "function") check(spec, null, true);
    }
    opts.beforeSpawn?.();
  } catch (error) {
    if (opts.persistBeforeSpawn) closeUnlaunchedOpening();
    throw error;
  }

  const stderrTail = (): string => redact(stderrRing.join("\n")).slice(-STDERR_DETAIL_MAX).trim();

  // Box the stdin handle: it is assigned inside the onSpawn callback, which
  // TypeScript's control-flow narrowing cannot see through a plain let.
  const session: { io: ChildStdin | null } = { io: null };
  // Frames, released holds and loop cleanup all end stdin and notify the adapter once.
  const closeSessionStdin = (): void => {
    if (!session.io) return;
    session.io.end();
    session.io = null;
    opts.session?.onIo?.(null, spec.session_id);
  };
  let handlingControl = false;
  let jobPending = false;
  let checkAfterControl: (() => boolean) | undefined;
  const closeStdinIf: CloseStdinIf = (ready) => {
    // A control handler that already has stdin may still be writing its reply.
    if (handlingControl) checkAfterControl = ready;
    else if (session.io && ready()) closeSessionStdin();
  };
  try {
    for await (const ev of (opts.spawn ?? spawnProcess)(opts.bin, opts.args, {
      cwd: spec.cwd,
      env: opts.env,
      inheritEnv: spec.env_inheritance,
      abortSignal,
      ...(opts.windowsConsole ? { windowsConsole: opts.windowsConsole } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.reap ? { reap: opts.reap } : {}),
      ...(opts.onLaunched || opts.onTerminationConfirmed
        ? {
            onLaunched: () => {
              launched = true;
              opts.onLaunched?.();
            },
            onTerminationConfirmed: opts.onTerminationConfirmed,
          }
        : {}),
      onTerminationUnconfirmed: (info) => {
        terminationUnconfirmed = { survivors: info.survivors, unresolved: info.unresolved };
        sawError = true;
      },
      ...(opts.session
        ? {
            keepStdinOpen: true,
            onSpawn: (io: ChildStdin) => {
              session.io = io;
              if (opts.session?.initialStdin) io.write(opts.session.initialStdin);
              opts.session?.onIo?.(io, spec.session_id, closeStdinIf);
            },
          }
        : {}),
    })) {
      if (ev.type === "launch_advisory") {
        launchAdvisory = ev.detail;
        continue;
      }
      if (ev.type === "stderr") {
        opts.observeStderr?.(redact(ev.line));
        stderrRing.push(ev.line);
        if (stderrRing.length > STDERR_RING_MAX) stderrRing.shift();
        continue;
      }
      if (ev.type === "exit") {
        jobPending = ev.jobPending === true;
        exitCode = ev.code;
        exitSignal = ev.signal;
        outputDrainTruncated = ev.drain === "truncated";
        continue;
      }
      if (ev.type === "termination_unconfirmed") {
        // Death could not be proven — a fail-closed terminal fact (QA-027). Mark
        // the attempt non-clean so it can never launder as a clean success.
        terminationUnconfirmed = { survivors: ev.survivors, unresolved: ev.unresolved };
        sawError = true;
        continue;
      }
      let obj: unknown;
      try {
        obj = measureWork("run.stream", () => JSON.parse(ev.line), harness);
      } catch {
        droppedUnparsedLines += 1;
        continue;
      }
      program?.observeVersion(opts.programVersion?.(obj));
      if (opts.session && session.io && opts.session.matches(obj)) {
        handlingControl = true;
        for await (const out of opts.session.handle(obj, session.io)) {
          if (out.type === "error") sawError = harnessReportedError = true;
          yield out;
          if (out.type === "started") {
            const advisory = takeLaunchAdvisory();
            if (advisory) yield advisory;
          }
        }
        handlingControl = false;
        if (checkAfterControl) {
          closeStdinIf(checkAfterControl);
          checkAfterControl = undefined;
        }
        continue;
      }
      const events = measureWork(
        "run.stream",
        () => opts.parseEvent(obj, spec.session_id),
        harness,
      );
      if (opts.session && session.io && opts.session.closeStdinOn?.(obj)) {
        // The native terminal frame arrived; close stdin so the streaming
        // session ends cooperatively instead of waiting for more input.
        closeSessionStdin();
      }
      if (events === null) {
        droppedUnrecognizedEvents += 1;
        continue;
      }
      let stop = false;
      for (const out of events) {
        if (out.type === "error") sawError = harnessReportedError = true;
        yield out;
        if (out.type === "started") {
          const advisory = takeLaunchAdvisory();
          if (advisory) yield advisory;
        }
        if (opts.stopAfterEvent?.(out)) {
          stop = true;
          break;
        }
      }
      if (stop) break;
    }
  } catch (err) {
    sawError = true;
    jobPending = err instanceof WindowsJobLost;
    spawnFailed = !jobPending;
    if (!launched && spawnFailed) opts.onTerminationConfirmed?.();
    yield {
      type: "error",
      session_id: spec.session_id,
      ts: ts(),
      error: `${label} ${jobPending ? "lost supervision" : "failed to start"}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    closeSessionStdin();
  }

  const aborted = abortSignal?.aborted === true;
  // QA-027 fail-closed: an unconfirmed death is disclosed as its own typed terminal
  // fact EVEN on an aborted run (a default cancellation that could not prove death
  // is exactly the silent-survivor case) — emitted regardless of `aborted`.
  if (terminationUnconfirmed) {
    yield {
      type: "error",
      session_id: spec.session_id,
      ts: ts(),
      error: `${label} cancellation could not confirm process death: ${terminationUnconfirmed.survivors.length} surviving group(s)${
        terminationUnconfirmed.unresolved.length
          ? `, ${terminationUnconfirmed.unresolved.length} group(s) with unreadable identity`
          : ""
      }`,
    };
  }
  if (!sawError && !aborted && exitCode !== null && exitCode !== 0) {
    const tail = stderrTail();
    yield (
      (tail ? opts.parseStderrFailure?.(tail, spec.session_id) : null) ?? {
        type: "error",
        session_id: spec.session_id,
        ts: ts(),
        error: `${label} exited with code ${exitCode}${tail ? `: ${tail}` : ""}`,
      }
    );
  } else if (!sawError && !aborted && exitCode === null && exitSignal) {
    yield {
      type: "error",
      session_id: spec.session_id,
      ts: ts(),
      error: `${label} was killed by signal ${exitSignal}`,
    };
  }

  const payload: Record<string, unknown> = {};
  // No fabricated startup status when the vendor never started. Keep the
  // selected/skipped evidence on the terminal diagnostic in that case.
  if (launchAdvisory) payload["launch_advisory"] = redact(launchAdvisory);
  if (droppedUnparsedLines > 0) payload["dropped_unparsed_lines"] = droppedUnparsedLines;
  if (droppedUnrecognizedEvents > 0)
    payload["dropped_unrecognized_events"] = droppedUnrecognizedEvents;
  if (aborted) payload["aborted"] = true;
  if (exitCode !== null) payload["exit_code"] = exitCode;
  if (jobPending) payload["windows_job_pending"] = true;
  if (opts.reportObservedExit && (exitCode !== null || exitSignal !== null))
    payload["process_exit_observed"] = true;
  if (outputDrainTruncated) payload["output_drain"] = "truncated";
  // Typed unconfirmed-death terminal fact (QA-027): the run cannot read as a clean
  // cancel/success while a proven survivor lives — the disclosure rides the
  // terminal completed event (and the error above), never a silent drop.
  if (terminationUnconfirmed) {
    payload["termination_unconfirmed"] = {
      survivors: terminationUnconfirmed.survivors,
      unresolved: terminationUnconfirmed.unresolved,
    };
  }
  // Typed crash evidence (GH #31): a non-aborted signal kill or spawn failure is
  // a process crash the orchestrator classifies without parsing prose.
  if (!aborted && exitSignal) payload["exit_signal"] = exitSignal;
  if (spawnFailed) payload["spawn_failed"] = true;
  // Typed "the harness voiced its own error" fact: lets the orchestrator tell a
  // CLI that reported a failed turn and exited non-zero from a crashed process,
  // without parsing prose. Only this loop can tell a harness frame from its own
  // synthesized exit error.
  if (harnessReportedError) payload["harness_reported_error"] = true;
  // Raw stderr diagnostics ride EVERY terminal payload (GH #120) — zero-exit and
  // aborted runs previously discarded the ring. Bounded + redacted here, redacted
  // again by the orchestrator before persistence; surfaced only through the raw
  // diagnostics channel (events.jsonl / SSE / --json-stream), never classified.
  const stderrDetail = stderrTail();
  if (stderrDetail) payload["stderr_tail"] = stderrDetail;
  yield {
    type: "completed",
    session_id: spec.session_id,
    ts: ts(),
    ...(aborted ? { aborted: true } : {}),
    ...(Object.keys(payload).length > 0 ? { payload } : {}),
  };
}
