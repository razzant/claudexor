/**
 * One reader and one wording for the Antigravity observation that a file was offered to the
 * model with no read output seen (`agy_attachment_read_observation`). Only the number leaves
 * the journal: the row's own text and its list of files name engine paths.
 */
const OBSERVATION_CODE = "agy_attachment_read_observation";

const positiveCount = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;

const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

/** The files without observed read output one `harness.event` payload reports; 0 for any other. */
export function unconfirmedAttachmentReads(payload: unknown): number {
  const { type, harness_id, payload: nested } = recordOf(payload);
  if (type !== "status" || harness_id !== "agy") return 0;
  const detail = recordOf(nested);
  return detail["code"] === OBSERVATION_CODE ? positiveCount(detail["unconfirmed_read_count"]) : 0;
}

/** The count a run detail reports, as the one optional key every projection of it keeps. */
export function attachmentReadFact(detail: unknown): {
  agyUnconfirmedAttachmentReadCount?: number;
} {
  const count = positiveCount(recordOf(detail)["agyUnconfirmedAttachmentReadCount"]);
  return count > 0 ? { agyUnconfirmedAttachmentReadCount: count } : {};
}

/** The warning a person reads wherever the answer is shown; null without a positive count. */
export function attachmentReadWarning(count: unknown): string | null {
  const files = positiveCount(count);
  return files > 0
    ? `WARNING: no read output observed for ${files} attachment(s); the answer may omit them.`
    : null;
}
