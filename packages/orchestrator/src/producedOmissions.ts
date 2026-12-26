import { existsSync, lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { absentPath } from "@claudexor/workspace";
import type { SourceHold } from "./captureRefusal.js";
import type { ContinuityTerminalFacts } from "./continuity-terminal.js";

/** The limits one attempt's saved output files keep to: each file, and all together. */
export const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** Why a produced file was not kept, by size, place, name and file shape only (never
 * by what its bytes look like). Recorded beside `produced_files` so a reader sees
 * every output the run linked or wrote but did not save. */
export type ProducedOmissionReason =
  | "over_file_cap"
  | "over_total_cap"
  | "unreadable"
  | "copy_failed"
  | "unsupported_name"
  | "not_regular_file"
  | "symlink"
  | "not_owned"
  | "unsafe_path";

/** One file that was not saved. Its hold is stated when it was found and could not be read,
 * copied or given its name; otherwise cleanup may take the file. */
export interface ProducedOmission extends SourceHold {
  path: string;
  reason: ProducedOmissionReason;
  /** Size observed before the decision; null when it could not be read. */
  bytes: number | null;
  /** The held file as it was then (`fileState`), or null when that is not known. No record
   * states it: it tells whether the file is still the one that was left out. */
  state?: string | null;
}

/** Inode and change time tell a replaced or rewritten file from the one before it, also at
 * the same size and modification time. No device number: a remount may change it, and the
 * path says the place. */
export const fileState = ({
  ino,
  size,
  mtimeMs,
  ctimeMs,
}: Pick<Stats, "ino" | "size" | "mtimeMs" | "ctimeMs">): string =>
  [ino, size, mtimeMs, ctimeMs].join(":");

/** What an attempt saved of its output files, and what it left out. */
export interface CollectedOutputs {
  producedFiles: string[];
  producedOmitted?: ProducedOmission[];
}

/** An omission as a record states it, by what is at its address now. A check or a later
 * attempt may have removed the file since: then there is no address. Or it changed the
 * file: then the address is not that of the one left out, and the record says so. */
function stated({ state, ...omission }: ProducedOmission): Omit<ProducedOmission, "state"> {
  const { path, reason, bytes } = omission;
  const at = omission.kept_at ?? omission.left_at;
  if (!at) return omission;
  try {
    const now = fileState(lstatSync(at));
    if (!state || now === state) return omission;
    return { path, reason, bytes, left_at: at, hold_failure: "changed since it was left out" };
  } catch (error) {
    return absentPath(error) ? { path, reason, bytes } : omission;
  }
}

/** `produced_omitted` as every record of a run states it; nothing when no file was left out. */
export function omittedRecord(omitted?: readonly ProducedOmission[]): Record<string, unknown> {
  return omitted?.length ? { produced_omitted: omitted.map(stated) } : {};
}

/** An attempt's output files in its record, whether it finished or failed. */
export function producedRecord(outputs: CollectedOutputs): Record<string, unknown> {
  return { produced_files: outputs.producedFiles, ...omittedRecord(outputs.producedOmitted) };
}

/** The files an attempt left out as one `summary.md` line states them: the first five with
 * size, reason and place, and the `record` that has the rest. */
function omissionList(omitted: readonly ProducedOmission[], record: string): string {
  const reasons: Record<ProducedOmissionReason, string> = {
    over_file_cap: `over the ${MAX_OUTPUT_BYTES / 1024 / 1024} MiB per-file cap`,
    over_total_cap: `over the ${MAX_TOTAL_BYTES / 1024 / 1024} MiB combined budget`,
    unreadable: "unreadable",
    copy_failed: "could not be copied",
    unsupported_name: "a backslash in its name",
    not_regular_file: "not a regular file",
    symlink: "a symbolic link",
    not_owned: "saved by another run's Browser",
    unsafe_path: "outside the workspace or behind a link",
  };
  const named = omitted
    .slice(0, 5)
    .map(stated)
    .map(
      (o) =>
        `${o.path}: ${reasons[o.reason]}` +
        (o.bytes === null ? "" : `, ${o.bytes} bytes`) +
        (o.kept_at ? `, kept at ${o.kept_at}` : "") +
        (o.left_at ? `, left at ${o.left_at}` : "") +
        (o.hold_failure ? `, ${o.hold_failure}` : ""),
    );
  if (omitted.length > 5) named.push(`+${omitted.length - 5} more: see ${record}`);
  return `${omitted.length} (${named.join("; ")})`;
}

/** The delivered attempt's line for them. Null when nothing was left out. The result in
 * `runDir`, once written, also has the files that found no place at the run root; without
 * one, the attempt's folder has its record and the saved copies. */
export function producedOmissionSummaryLine(
  omitted: readonly ProducedOmission[] | undefined,
  attemptId: string,
  runDir?: string,
): string | null {
  if (!omitted?.length) return null;
  const result = "final/work_product.yaml";
  const record = runDir && existsSync(join(runDir, result)) ? result : `attempts/${attemptId}`;
  return `- Files not saved: ${omissionList(omitted, record)}`;
}

/** The lines of a run that delivers no attempt: one, `\n`-prefixed, for each attempt that
 * left files out, a failed continuation included; "" when none did. */
export function unsavedOutputLines(attempts: readonly ContinuityTerminalFacts[]): string {
  return attempts
    .flatMap((run) => [run, run.failedContinuation])
    .map((run) =>
      run?.attemptId && run.producedOmitted?.length
        ? `\n- Files not saved by ${run.attemptId}: ${omissionList(run.producedOmitted, `attempts/${run.attemptId}`)}`
        : "",
    )
    .join("");
}
