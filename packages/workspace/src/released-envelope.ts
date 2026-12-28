import { existsSync, renameSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { removeTree, withPoolWriteSlot } from "@claudexor/util";

/**
 * The owner record of an orphan the startup sweep released. It is the durable end of
 * that verdict: nothing outside the base is owed any more, and whatever a deletion cut
 * off half way leaves is still an orphan, not an interrupted run with edits.
 */
const RELEASED_OWNER = "released.json";

/** An owner record beside the mark was written after it: that owner decides. */
export function isReleasedEnvelope(base: string): boolean {
  return existsSync(join(base, RELEASED_OWNER)) && !existsSync(join(base, "owner.json"));
}

/** Atomic, and it needs no new space: an orphan is also what fills a disk. */
export function markEnvelopeReleased(base: string): void {
  renameSync(join(base, "owner.json"), join(base, RELEASED_OWNER));
}

/** Delete a released envelope and its task directory once that is empty. Best effort:
 * false while the base is still there, for the next startup sweep to finish. */
export async function removeReleasedEnvelope(base: string, signal?: AbortSignal): Promise<boolean> {
  // Admission has opened since the verdict. A later owner supersedes it.
  if (!isReleasedEnvelope(base)) return !existsSync(base);
  try {
    await removeTree(base, { lastEntry: RELEASED_OWNER, signal });
    await withPoolWriteSlot(undefined, () => rmdir(dirname(base)));
  } catch {
    /* stopped, refused by the disk, or another attempt shares the task directory */
  }
  return !existsSync(base);
}
