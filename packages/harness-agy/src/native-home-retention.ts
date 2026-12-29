import { lstatSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import {
  CONTINUITY_PROFILE_LOCATOR_ENV,
  type NativeHomeLifetime,
  type NativeHomeRetentionInput,
  type NativeHomeRetentionResult,
} from "@claudexor/core";
import type { AgyPrintCommandResult } from "./print-command.js";
import { canonicalAgyProfileHome } from "./profile.js";
import { extractAgySemver, isAgyVersionAtLeast } from "./vendor-cli-version.js";

/** The first release that deletes a conversation by its id, its own index entry included. */
const AGY_CLEAN_MIN_CLI_VERSION = "1.5.19";
/** One vendor call: a short command line, and little left undone when a pass is stopped. */
const IDS_PER_CALL = 50;
const CONVERSATION = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.db$/;
const COMPANION = /\.db-(?:wal|shm)$/;

export interface AgyConversationCleaner {
  version(): Promise<string | null>;
  clean(home: string, ids: readonly string[], signal?: AbortSignal): Promise<AgyPrintCommandResult>;
}

/** Null only for what is not there: a path that cannot be read is an error, not an absence. */
async function present<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
const gone = (path: string) => lstatSync(path, { throwIfNoEntry: false }) === undefined;

/** A folder of the vendor's store, or null where the home has none. A link on the way to it is
 * refused: it can lead to the person's own conversations. */
function storeFolder(home: string, name: string): string | null {
  if (canonicalAgyProfileHome(home) !== home) throw new Error(`${home} leads to another place`);
  let path = home;
  for (const part of [".gemini", "antigravity-cli", name]) {
    path = join(path, part);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isDirectory()) throw new Error(`${path} is not a plain directory`);
  }
  return path;
}

/** A conversation as it is now: the bytes of its database (null once that is gone), of the log
 * beside it and of the working folder the vendor keeps for it, and the last write in any of them. */
async function look(conversations: string, brain: string | null, id: string) {
  let lastWrite = 0;
  const size = async (path: string) => {
    const stat = await present(lstat(path));
    if (!stat) return null;
    if (!stat.isFile()) throw new Error(`${path} is not a plain file`);
    lastWrite = Math.max(lastWrite, stat.mtimeMs);
    return stat.size;
  };
  const database = await size(join(conversations, `${id}.db`));
  const log = (await size(join(conversations, `${id}.db-wal`))) ?? 0;
  const working = brain ? join(brain, id) : null;
  const stat = working ? await present(lstat(working)) : null;
  if (stat && !stat.isDirectory()) throw new Error(`${working} is not a plain directory`);
  let folder = 0;
  if (working && stat)
    for (const entry of await readdir(working, { recursive: true, withFileTypes: true }))
      if (entry.isFile()) folder += (await size(join(entry.parentPath, entry.name))) ?? 0;
  return { id, database, log, folder, lastWrite };
}

/** Old conversations that nothing names go through the vendor's own command. The engine then takes
 * the working folder the command leaves behind, only after a call that finished and only for a
 * conversation it saw disappear. */
async function prune(
  input: NativeHomeRetentionInput,
  vendor: AgyConversationCleaner,
): Promise<NativeHomeRetentionResult> {
  const result: NativeHomeRetentionResult = {
    deleted_files: [],
    errors: [],
    freed_bytes: 0,
    kept_referenced: 0,
    kept_recent: 0,
    kept_unknown: 0,
    truncated: false,
  };
  const hold = (reason: string) => {
    result.holdReason = reason;
    result.errors.push(reason);
    return result;
  };
  const cancelled = () => (result.truncated ||= input.signal?.aborted === true);
  let conversations: string | null;
  let brain: string | null;
  try {
    conversations = storeFolder(input.home, "conversations");
    brain = storeFolder(input.home, "brain");
  } catch (error) {
    return hold(`Antigravity home kept: ${String(error)}`);
  }
  if (!conversations) return result;
  const old: string[] = [];
  for (const name of await readdir(conversations)) {
    if (cancelled()) return result;
    const id = CONVERSATION.exec(name)?.[1];
    if (!id) {
      if (!COMPANION.test(name)) result.kept_unknown += 1;
      continue;
    }
    if (input.protectedSessionIds.has(id)) {
      result.kept_referenced += 1;
      continue;
    }
    const stat = await present(lstat(join(conversations, name)));
    if (!stat) continue;
    if (!stat.isFile()) result.kept_unknown += 1;
    else if (stat.mtimeMs >= input.olderThan) result.kept_recent += 1;
    else old.push(id);
  }
  if (old.length === 0) return result;
  const installed = extractAgySemver(await vendor.version());
  if (isAgyVersionAtLeast(installed, AGY_CLEAN_MIN_CLI_VERSION) !== true)
    return hold(
      `${old.length} old Antigravity conversations kept in ${input.home}: CLI ${installed ?? "of unknown version"} cannot delete one by id, ${AGY_CLEAN_MIN_CLI_VERSION} can`,
    );
  let cleaned = false;
  while (old.length > 0) {
    await yieldToAdmission();
    if (cancelled()) return result;
    const room = input.maxDeletions - result.deleted_files.length;
    if (room <= 0) {
      result.truncated = true;
      result.budgetExhausted = true;
      return result;
    }
    // Looked at just before the call: one taken up since the listing stays. One whose database is
    // gone went with an earlier call, which takes the sub-agents of a conversation too.
    const batch = [];
    for (const id of old.splice(0, Math.min(IDS_PER_CALL, room)))
      try {
        const now = await look(conversations, brain, id);
        if (now.database === null && !cleaned) continue;
        if (now.lastWrite >= input.olderThan) result.kept_recent += 1;
        else batch.push(now);
      } catch (error) {
        result.kept_unknown += 1;
        result.errors.push(`Antigravity conversation ${id} kept: ${String(error)}`);
      }
    if (cancelled()) return result;
    // Nothing is awaited between this proof, the last look at the references and the call.
    try {
      if (!input.canPrune()) return hold(`native references or setup state changed: ${input.home}`);
    } catch (error) {
      return hold(`native retention proof unreadable (${String(error)}): ${input.home}`);
    }
    const due = batch.filter(({ id }) => !input.protectedSessionIds.has(id));
    result.kept_referenced += batch.length - due.length;
    // The vendor refuses a whole call that names a conversation it does not find.
    const ids = due.filter(({ database }) => database !== null).map(({ id }) => id);
    const ran =
      input.dryRun || ids.length === 0 ? null : await vendor.clean(input.home, ids, input.signal);
    const finished = !ran || (ran.kind === "completed" && ran.code === 0);
    cleaned ||= ran !== null && finished;
    const left: string[] = [];
    for (const { id, ...bytes } of due) {
      const database = join(conversations, `${id}.db`);
      const folder = brain ? join(brain, id) : null;
      try {
        if (!input.dryRun && !gone(database)) {
          // The vendor passes over a conversation that some process has open: it stays whole.
          if (finished) result.kept_recent += 1;
          continue;
        }
        result.deleted_files.push(database);
        result.freed_bytes += bytes.database ?? 0;
        if (input.dryRun || gone(`${database}-wal`)) result.freed_bytes += bytes.log;
        if (!folder || gone(folder)) continue;
        if (!finished) {
          left.push(id);
          continue;
        }
        if (!input.dryRun) {
          // Judged again: the call took its time, and this removal is the engine's own.
          if ((await look(conversations, brain, id)).lastWrite >= input.olderThan)
            throw new Error(`${folder} was written to meanwhile and stays`);
          storeFolder(input.home, "brain");
          await rm(folder, { recursive: true, force: true });
        }
        result.freed_bytes += bytes.folder;
      } catch (error) {
        result.errors.push(`Antigravity conversation ${id}: ${String(error)}`);
      }
    }
    if (!finished) {
      const why = ran.kind === "failed" ? ran.detail : `exit ${ran.code ?? ran.signal}`;
      const folders = left.length > 0 ? `; folders left in ${brain}: ${left.join(", ")}` : "";
      return hold(`Antigravity did not finish cleaning ${input.home}: ${why}${folders}`);
    }
  }
  return result;
}

export function agyNativeHomeLifetime(vendor: AgyConversationCleaner): NativeHomeLifetime {
  return {
    status: "managed",
    preserves:
      "Login, settings, vendor logs, and every conversation that a retained run or thread names, that was written inside the window or that a process has open. A conversation takes its sub-agents with it.",
    // Without a profile the CLI runs in the person's own HOME, and those conversations are theirs.
    home: (env) => {
      const locator = env[CONTINUITY_PROFILE_LOCATOR_ENV];
      return typeof locator === "string" && locator.trim()
        ? canonicalAgyProfileHome(locator)
        : null;
    },
    prune: (input) => prune(input, vendor),
  };
}
