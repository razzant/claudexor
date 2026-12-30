import { type Dirent, lstatSync, readdirSync, unlinkSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import type {
  NativeHomeLifetime,
  NativeHomeRetentionInput,
  NativeHomeRetentionResult,
} from "@claudexor/core";
import { claudeSessionPersistence, claudeStoreDir } from "./continuity.js";
import { canonicalProfileConfigDir } from "./profile.js";
import { readMove } from "./session-move-record.js";
import { sessionPathInStore } from "./session-store-path.js";

const SESSION = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\.jsonl)?$/;
const DEEP = { recursive: true, withFileTypes: true } as const;

/** One session of the CLI: its transcript, and the folder of the same name beside it (tool results,
 * sub-agents). A resume from another folder may have left a second pair in that folder's directory. */
interface Session {
  transcripts: string[];
  folders: string[];
}

const filesIn = (entries: readonly Dirent[]) =>
  entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

/** The bytes and the last write of some files as they are now. */
function extent(files: readonly string[]) {
  const now = { bytes: 0, lastWrite: 0 };
  for (const file of files) {
    const { size, mtimeMs } = lstatSync(file);
    now.bytes += size;
    now.lastWrite = Math.max(now.lastWrite, mtimeMs);
  }
  return now;
}

/** Old sessions that nothing names go, transcript first. What else the CLI keeps by session id
 * (file history, todos, debug logs) is small, and its own daily sweep takes it. */
async function prune(input: NativeHomeRetentionInput): Promise<NativeHomeRetentionResult> {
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
  const list = async (dir: string) => {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  /** The same path, refused where a link leads out of the account: to the person's own sessions. */
  const own = (path: string) => sessionPathInStore(input.home, path);
  const sessions = new Map<string, Session>();
  try {
    const projects = own(join(input.home, "projects"));
    for (const folder of await list(projects)) {
      if (cancelled()) return result;
      if (!folder.isDirectory()) {
        result.kept_unknown += 1; // a link is not followed
        continue;
      }
      for (const entry of await list(join(projects, folder.name))) {
        const [, id, transcript] = SESSION.exec(entry.name) ?? [];
        if (!id || !(transcript ? entry.isFile() : entry.isDirectory())) continue;
        const session = sessions.get(id) ?? { transcripts: [], folders: [] };
        sessions.set(id, session);
        const path = join(projects, folder.name, entry.name);
        (transcript ? session.transcripts : session.folders).push(path);
      }
    }
  } catch (error) {
    return hold(`Claude sessions kept in ${input.home}: ${String(error)}`);
  }
  for (const [id, { transcripts, folders }] of sessions) {
    if (cancelled()) return result;
    // A folder without its transcript is the CLI's own business.
    if (transcripts.length === 0) continue;
    if (input.protectedSessionIds.has(id)) {
      result.kept_referenced += 1;
      continue;
    }
    try {
      // The pool looks first: most sessions end here, and the last look below waits for no disk.
      let files = transcripts;
      for (const folder of folders) files = files.concat(filesIn(await readdir(folder, DEEP)));
      const stats = await Promise.all(files.map((file) => lstat(file)));
      if (stats.some(({ mtimeMs }) => mtimeMs >= input.olderThan)) {
        result.kept_recent += 1;
        continue;
      }
      if (result.deleted_files.length + transcripts.length > input.maxDeletions) {
        result.truncated = true;
        result.budgetExhausted = true;
        return result;
      }
      await yieldToAdmission();
      // Nothing is awaited from this proof to the last transcript.
      try {
        if (!input.canPrune())
          return hold(`native references or setup state changed: ${input.home}`);
      } catch (error) {
        return hold(`native retention proof unreadable (${String(error)}): ${input.home}`);
      }
      // A move between accounts that is not settled still needs the file it recorded.
      const move = readMove(id);
      if (input.protectedSessionIds.has(id) || (move && move.state !== "settled")) {
        result.kept_referenced += 1;
        continue;
      }
      const main = transcripts.map((path) => ({ path, ...extent([own(path)]) }));
      const beside = folders.map((path) => ({
        path,
        ...extent(filesIn(readdirSync(own(path), DEEP))),
      }));
      if ([...main, ...beside].some(({ lastWrite }) => lastWrite >= input.olderThan)) {
        result.kept_recent += 1; // taken up during the pass
        continue;
      }
      for (const { path, bytes } of main) {
        if (!input.dryRun) unlinkSync(path);
        result.deleted_files.push(path);
        result.freed_bytes += bytes;
      }
      for (const { path, bytes } of beside) {
        if (!input.dryRun) await rm(path, { recursive: true, force: true });
        result.freed_bytes += bytes;
      }
    } catch (error) {
      // What went before it is counted; what the error names stays.
      result.kept_unknown += 1;
      result.errors.push(`Claude session ${id}: ${String(error)}`);
    }
  }
  return result;
}

const nativeHomeLifetime: NativeHomeLifetime = {
  status: "managed",
  preserves:
    "Login, settings, memory, plugins, prompt history, and every session that a chat, unfinished work or a run inside the window names or that was written inside it. The CLI's own expiry of idle sessions (30 days unless the account's settings say otherwise) runs beside it.",
  home: (env) => canonicalProfileConfigDir(claudeStoreDir(env)),
  prune,
};

/** Asked for when the adapter is made: `continuity.js` reaches this module through the adapter's
 * index, so its own exports may not be there yet while this one loads. */
export const claudePersistence = () => ({ ...claudeSessionPersistence, nativeHomeLifetime });
