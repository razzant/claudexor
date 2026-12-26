import { join, sep } from "node:path";
import {
  captureInventoryLines,
  makeOutcomeFacts,
  type ActiveTaskContract,
  type RunOutcomeFacts,
  type RunReason,
  type WorkspaceEnvelope,
  type WorkspaceCaptureFailure,
} from "@claudexor/schema";
import {
  captureFailureEvidence,
  envelopeBaseOf,
  FileSpaceError,
  readEnvelopeCustody,
  retainForInspection,
  retainForContinuation,
  type WorkspaceManager,
} from "@claudexor/workspace";
import { redactSecrets } from "@claudexor/util";

/** Incomplete capture preserves the original source; it never implies a clean tree. */
export interface CaptureRefusal {
  disposition: "discarded" | "manual_cleanup" | "retained";
  detail: string;
  phase?: "workspace" | "artifact_security";
  failure?: WorkspaceCaptureFailure;
  sourceRoot?: string;
  retentionFailure?: WorkspaceCaptureFailure;
}

/** What a capture refusal skips: the configured checks and a requested review. */
export interface SkippedVerification {
  checks: number;
  review: boolean;
}

/** The contract's checks and review intent (absent intent keeps review required). */
export function skippedVerification(
  contract: Pick<ActiveTaskContract, "tests" | "review_requested">,
): SkippedVerification {
  return { checks: contract.tests.commands.length, review: contract.review_requested !== false };
}

/** THE reason of a terminal that a capture refusal leads. */
export const CAPTURE_REFUSED_REASON: RunReason = "capture_refused";

/**
 * THE outcome owner of a terminal that a capture refusal leads: the process
 * failed with its own reason (never `workspace_unavailable`: the workspace was
 * used), and what the changes amounted to stays unknown. Every lane takes its
 * facts from here, so a different headline is one change.
 */
export function captureRefusedFacts(): RunOutcomeFacts {
  return makeOutcomeFacts("failed", { reason: CAPTURE_REFUSED_REASON, noChanges: null });
}

/** Run-summary lines for a refused capture's non-exact inventory ("" without one). */
export function captureInventorySummary(failure: WorkspaceCaptureFailure | undefined): string {
  return failure?.inventory ? `\n${captureInventoryLines(failure.inventory).join("\n")}\n` : "";
}

/** Where the kept source and a failed scratch cleanup can be inspected; a
 * terminal with its own remedy (budget, cancel) appends these instead of a retry. */
export function captureInspectionActions(refusal: CaptureRefusal | undefined): string[] {
  if (!refusal) return [];
  return [
    ...(refusal.sourceRoot
      ? [`Inspect the changed files at ${refusal.sourceRoot}`]
      : refusal.disposition === "manual_cleanup"
        ? ["Inspect the changed files in the project folder directly"]
        : []),
    ...(refusal.failure?.cleanup
      ? ["Inspect Claudexor temporary state: private scratch cleanup failed"]
      : []),
  ];
}

/** Capture happens after the executor's work, so replaying that work is never
 * the remedy: inspect what is kept and decide on it directly. */
export function captureRefusalNextActions(refusal: CaptureRefusal): string[] {
  return [
    ...captureInspectionActions(refusal),
    ...(refusal.disposition === "discarded"
      ? []
      : ["Decide on those changes yourself: Claudexor kept no exact result to apply or revert"]),
  ];
}

function captureCause(failure: WorkspaceCaptureFailure): string {
  switch (failure.code) {
    case "capture_output_exceeded":
      return `a Git output exceeded the ${failure.bufferBudgetBytes ?? "configured"}-byte capture buffer`;
    case "capture_output_incomplete":
      return "the capture output was not completely drained";
    case "capture_preview_truncated":
      return "only a clipped preview of the changes could be read";
    case "capture_space_insufficient":
      if (failure.requiredBytes === undefined)
        return "there was not enough free disk space to keep the exact result";
      return failure.availableBytes !== undefined
        ? `there was not enough free disk space to keep the exact result (${failure.requiredBytes} bytes needed, ${failure.availableBytes} free)`
        : `free disk space for the exact result could not be confirmed (${failure.requiredBytes} bytes needed)`;
    case "capture_git_stalled":
      return `Git stopped making progress while recording the result${failure.stallMs !== undefined ? ` (no progress for ${failure.stallMs} ms)` : ""}`;
    case "capture_git_signal":
      return `Git was terminated${failure.signal ? ` by ${failure.signal}` : ""} while recording the result`;
    case "capture_read_failed":
      return "a changed file could not be read while recording the result";
    case "capture_object_missing":
      return "a Git object the result needs was missing";
    case "capture_failed":
      if (failure.causeCode === "EFBIG")
        return "a file is larger than the destination filesystem accepts (EFBIG)";
      // The class names only a code-shaped cause; the diagnostic follows it.
      return failure.causeCode !== failure.code && /^[\w.-]{1,64}$/.test(failure.causeCode ?? "")
        ? `the capture failed (${failure.causeCode})`
        : "the capture failed";
  }
}

/** The typed failure's own diagnostic (already redacted and bounded by
 * `captureFailureEvidence`) as one sentence: the human receipt names the
 * precise cause the machine record keeps, not only its class. */
function captureDiagnostic(failure: WorkspaceCaptureFailure): string {
  const text = redactSecrets(failure.message.replace(/\s+/g, " ").trim());
  return text ? ` Detail: ${text}${/[.!?]$/.test(text) ? "" : "."}` : "";
}

/** A source this run can keep past disposal, and the run that holds it. */
export interface DirectorySourceHolder {
  wsm: WorkspaceManager;
  envelope: WorkspaceEnvelope;
  holder: { runId: string; runDir: string };
}

/**
 * A directory capture that could not prove containment or read its files fails
 * closed with its typed cause, named as the Git lane names it; content is never
 * a cause (INV-146), its paths and error codes are. In place, the live files stay
 * for inspection. An isolated copy is kept for inspection only when the run's
 * final capture refuses (`kept`); a capture that a later one supersedes holds nothing.
 */
export function directoryCaptureRefusal(
  error: unknown,
  inPlace: boolean,
  kept?: DirectorySourceHolder,
): CaptureRefusal {
  const failure = captureFailureEvidence(error instanceof Error ? error : new Error(String(error)));
  const lead =
    `Directory output capture failed (containment, read or size): ${captureCause(failure)}.` +
    `${captureDiagnostic(failure)} No file payload was published.`;
  if (inPlace || !kept)
    return {
      disposition: inPlace ? "manual_cleanup" : "discarded",
      detail: `${lead} Direct effects require inspection, not a fabricated rollback.`,
      phase: "artifact_security",
      failure,
    };
  const { retentionFailure, custodyWritten } = holdIsolatedSource(
    kept.wsm,
    kept.envelope,
    kept.holder,
  );
  const root = kept.envelope.worktree_path;
  return {
    disposition: retentionFailure ? "manual_cleanup" : "retained",
    detail:
      `${lead} Not recorded: an exact result to apply or revert. Kept: the isolated copy at ${root}` +
      (!retentionFailure
        ? " (not applied)."
        : custodyWritten
          ? ` (not applied), ${ADDRESS_NOT_RECORDED}.`
          : `, ${PROCESS_ONLY}.`),
    phase: "artifact_security",
    sourceRoot: root,
    failure,
    ...(retentionFailure ? { retentionFailure } : {}),
  };
}

/** The post-review comparison could not read or contain the result. That is its
 * own typed cause, never a result that changed under review. */
export class DirectoryStabilityError extends Error {
  constructor(readonly refusal: CaptureRefusal) {
    const failure = refusal.failure!;
    super(
      `The post-review stability check could not verify the result: ${captureCause(failure)}.` +
        captureDiagnostic(failure),
    );
  }
}

/** The typed capture cause an error thrown around a captured result carries. */
export function captureCauseOf(error: unknown): WorkspaceCaptureFailure | undefined {
  if (error instanceof DirectoryStabilityError) return error.refusal.failure;
  return error instanceof FileSpaceError ? captureFailureEvidence(error) : undefined;
}

/** A workspace that could not be made for want of room is a typed capture refusal
 * of its attempt, not an anonymous harness failure that never started. */
export function unpreparedWorkspaceRefusal(
  error: unknown,
  message: string,
): { captureRefusal?: CaptureRefusal } {
  const failure = captureCauseOf(error);
  return failure
    ? {
        captureRefusal: {
          disposition: "discarded",
          phase: "workspace",
          failure,
          detail: `The attempt's workspace could not be prepared: ${message}`,
        },
      }
    : {};
}

/** A strategy that stopped because its workspace could not be made for want of
 * room (convergence prepares its one workspace before its loop) ends as that
 * typed workspace refusal, as a race attempt's unprepared workspace does. */
export function unpreparedRunFailure(error: unknown) {
  if (!(error instanceof FileSpaceError)) return null;
  return {
    phase: "workspace",
    meta: {
      captureFailure: captureFailureEvidence(error),
      category: "project" as const,
      reason: CAPTURE_REFUSED_REASON,
    },
  };
}

/** A captured directory result whose final files could not be written: no final
 * file result exists, while the attempt's complete capture and any delivery
 * receipt stay. */
export function directoryPublicationRefusal(
  error: unknown,
  /** `readiness`: the manifest whose ready line the run's event file kept when
   * only the journal after it failed; it and the files it names stay. */
  input: { artifactRoot: string; delivered: boolean; readiness?: string },
): CaptureRefusal {
  const failure = captureFailureEvidence(error instanceof Error ? error : new Error(String(error)));
  const kept = join(input.artifactRoot, "final/files");
  return {
    disposition: "retained",
    phase: "workspace",
    sourceRoot: kept,
    failure,
    detail:
      (input.readiness
        ? `The run's final files were written and their ready event reached the run's event log, but the daemon journal did not accept it: ${captureCause(failure)}.` +
          `${captureDiagnostic(failure)} No work product was recorded; the manifest ${input.readiness} and the files it names stay as the event log states. Kept: the captured copy at ${kept}.`
        : `The captured result could not be published as the run's final files: ${captureCause(failure)}.` +
          `${captureDiagnostic(failure)} No final file result was recorded. Kept: the captured copy at ${kept}.`) +
      (input.delivered
        ? " What was already delivered stays recorded in final/delivery_receipt.yaml."
        : ""),
  };
}

/** The two stages a failed retention setup can stop at, as one wording for
 * both lanes: the custody record (written first) or only the run's address. */
const ADDRESS_NOT_RECORDED =
  "recorded in durable custody; its address in this run could not be written," +
  " so retention setup is incomplete until crash recovery restores that address";
const PROCESS_ONLY = "held by this process only (durable retention could not be recorded)";
const IN_PLACE_ONLY =
  "left in place by this process only (cleanup after a crash may still remove it)";

/** The refusal receipt: what was not recorded, what is kept, and the release's limit. */
function refusalDetail(input: {
  inPlace: boolean;
  root: string;
  failure: WorkspaceCaptureFailure;
  retentionFailed: boolean;
  custodyWritten: boolean;
  skipped: SkippedVerification;
}): string {
  const lost = [
    "the exact result",
    ...(input.inPlace ? ["a revert point"] : []),
    "apply eligibility",
    ...(input.skipped.checks > 0
      ? [`${input.skipped.checks} configured check(s), which did not run`]
      : []),
    ...(input.skipped.review ? ["the requested review, which did not run"] : []),
  ];
  const kept = input.inPlace
    ? `the changed files in ${input.root} (already in place, not reviewed)`
    : !input.retentionFailed
      ? `the retained isolated source at ${input.root} (not applied)`
      : input.custodyWritten
        ? `the retained isolated source at ${input.root} (not applied), ${ADDRESS_NOT_RECORDED}`
        : `the isolated source at ${input.root}, ${PROCESS_ONLY}`;
  return (
    `The changes could not be captured exactly: ${captureCause(input.failure)}.` +
    `${captureDiagnostic(input.failure)} ` +
    `Not recorded: ${lost.join("; ")}. ` +
    `Kept: the final answer, any media the run produced, and ${kept}.`
  );
}

/** Hold an isolated source past disposal. Existing custody is the durability
 * owner; only an eligible singleton gets the singular continuation pointer,
 * other sources are addressed by attempt. `inspection` never makes a source
 * continuable and leaves one this run already retained as it is. A failed setup
 * leaves the process-local hold and is returned with whether the custody record,
 * which is written before the run's address, was nevertheless recorded. */
function holdIsolatedSource(
  wsm: WorkspaceManager,
  envelope: WorkspaceEnvelope,
  holder: { runId: string; runDir: string },
  inspection = false,
): { retentionFailure?: WorkspaceCaptureFailure; custodyWritten: boolean } {
  wsm.retainEnvelope(envelope);
  try {
    const current = readEnvelopeCustody(envelopeBaseOf(envelope));
    const own = current?.holder_run_id === holder.runId ? current : null;
    if (inspection && own?.state === "retained") return { custodyWritten: true };
    if (!inspection && own && own.continuation_eligible !== false)
      retainForContinuation(envelope, holder, null);
    else retainForInspection(envelope, holder);
    return { custodyWritten: true };
  } catch (error) {
    const custody = readEnvelopeCustody(envelopeBaseOf(envelope));
    return {
      retentionFailure: captureFailureEvidence(
        error instanceof Error ? error : new Error(String(error)),
      ),
      custodyWritten:
        custody?.state === "retained" &&
        custody.holder_run_id === holder.runId &&
        custody.envelope.id === envelope.id,
    };
  }
}

/** Where a file that could not be saved is. Only a hold that also outlasts a crash is
 * `kept_at`; any other is `left_at`, and `hold_failure` says what it lacks. */
export interface SourceHold {
  kept_at?: string;
  left_at?: string;
  hold_failure?: string;
}

/** How a run keeps an output it could not read or copy: disposal leaves the
 * run-owned folder in a live tree, and an isolated source is held for inspection,
 * since the work itself may be finished and applied. One hold covers the whole
 * source, so every file of the attempt reports the same result. */
export function unsavedOutputHold(
  source: DirectorySourceHolder & { inPlace: boolean },
): (path: string) => SourceHold {
  const { wsm, envelope, holder, inPlace } = source;
  const root = envelope.worktree_path;
  const owned = inPlace && wsm.ownedArtifactRelativeDirectory(envelope);
  // One line: a summary names it.
  const failed = (lacks: string, cause: string) => ({
    hold_failure: `${lacks}: ${cause.replace(/\s+/g, " ").trim()}`,
  });
  const take = (): { durable: boolean; hold_failure?: string } => {
    if (inPlace) {
      const error = wsm.keepArtifactDirectory(envelope);
      if (!error) return { durable: true };
      return { durable: false, ...failed(IN_PLACE_ONLY, captureFailureEvidence(error).message) };
    }
    const { retentionFailure, custodyWritten } = holdIsolatedSource(wsm, envelope, holder, true);
    if (!retentionFailure) return { durable: true };
    const lacks = custodyWritten ? ADDRESS_NOT_RECORDED : PROCESS_ONLY;
    return { durable: custodyWritten, ...failed(lacks, retentionFailure.message) };
  };
  let held: ReturnType<typeof take> | undefined;
  return (path) => {
    const file = join(root, path);
    // A project file stays in the project: cleanup removes only the run's own folder.
    if (inPlace && !(owned && `${file}${sep}`.startsWith(join(root, owned) + sep)))
      return { kept_at: file };
    const { durable, ...failure } = (held ??= take());
    return durable ? { kept_at: file, ...failure } : { left_at: file, ...failure };
  };
}

/** A Git capture refusal keeps its source: live media in place, an isolated
 * envelope through `holdIsolatedSource`. */
export function preserveCaptureSource(input: {
  wsm: WorkspaceManager;
  envelope: WorkspaceEnvelope;
  inPlace: boolean;
  holder: { runId: string; runDir: string };
  skipped: SkippedVerification;
  error?: Error;
}): CaptureRefusal {
  const { wsm, envelope, inPlace, holder } = input;
  // Live media may exceed the run's bounded copies: disposal keeps their directory.
  if (inPlace) wsm.keepArtifactDirectory(envelope);
  const { retentionFailure, custodyWritten } = inPlace
    ? { retentionFailure: undefined, custodyWritten: false }
    : holdIsolatedSource(wsm, envelope, holder);
  const failure = captureFailureEvidence(input.error);
  return {
    disposition: inPlace || retentionFailure ? "manual_cleanup" : "retained",
    phase: "workspace",
    sourceRoot: envelope.worktree_path,
    failure,
    ...(retentionFailure ? { retentionFailure } : {}),
    detail: refusalDetail({
      inPlace,
      root: envelope.worktree_path,
      failure,
      retentionFailed: retentionFailure !== undefined,
      custodyWritten,
      skipped: input.skipped,
    }),
  };
}
