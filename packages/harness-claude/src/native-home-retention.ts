import { lstatSync, unlinkSync } from "node:fs";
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

const SESSION = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(\.jsonl)?$/;

/** One session of the CLI: its transcript, and the folder of the same name beside it (tool results,
 * sub-agents). A resume from another folder may have left a second pair in that folder's directory. */
interface Session {
  transcripts: Array<{ path: string; mtimeMs: number; size: number }>;
  folders: string[];
  bytes: number;
  lastWrite: number;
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
  const projects = join(input.home, "projects");
  const list = async (dir: string) => {
    try {
      return await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const sessions = new Map<string, Session>();
  for (const folder of await list(projects)) {
    if (cancelled()) return result;
    if (!folder.isDirectory()) {
      result.kept_unknown += 1; // a link is not followed
      continue;
    }
    for (const entry of await list(join(projects, folder.name))) {
      const [, id, transcript] = SESSION.exec(entry.name) ?? [];
      const path = join(projects, folder.name, entry.name);
      if (!id || !(transcript ? entry.isFile() : entry.isDirectory())) continue;
      const session = sessions.get(id) ?? {
        ...{ transcripts: [], folders: [], bytes: 0, lastWrite: 0 },
      };
      sessions.set(id, session);
      if (!transcript) {
        session.folders.push(path);
        continue;
      }
      const { mtimeMs, size } = await lstat(path);
      session.transcripts.push({ path, mtimeMs, size });
      session.bytes += size;
      session.lastWrite = Math.max(session.lastWrite, mtimeMs);
    }
  }
  for (const [id, session] of sessions) {
    if (cancelled()) return result;
    // A folder without its transcript is the CLI's own business.
    if (session.transcripts.length === 0) continue;
    if (input.protectedSessionIds.has(id)) {
      result.kept_referenced += 1;
      continue;
    }
    for (const folder of session.lastWrite < input.olderThan ? session.folders : [])
      for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const { mtimeMs, size } = await lstat(join(entry.parentPath, entry.name));
        session.lastWrite = Math.max(session.lastWrite, mtimeMs);
        session.bytes += size;
      }
    if (session.lastWrite >= input.olderThan) {
      result.kept_recent += 1;
      continue;
    }
    if (result.deleted_files.length + session.transcripts.length > input.maxDeletions) {
      result.truncated = true;
      result.budgetExhausted = true;
      return result;
    }
    await yieldToAdmission();
    // Nothing is awaited from this proof to the last transcript.
    if (!input.canPrune()) return hold(`native references or setup state changed: ${input.home}`);
    if (input.protectedSessionIds.has(id)) {
      result.kept_referenced += 1;
      continue;
    }
    try {
      for (const { path, mtimeMs, size } of session.transcripts) {
        const now = lstatSync(path);
        if (now.mtimeMs !== mtimeMs || now.size !== size)
          return hold(`Claude session changed during the pass: ${path}`);
      }
      if (!input.dryRun) for (const { path } of session.transcripts) unlinkSync(path);
    } catch (error) {
      result.errors.push(`Claude session ${id}: ${String(error)}`);
      continue;
    }
    result.deleted_files.push(...session.transcripts.map(({ path }) => path));
    result.freed_bytes += session.bytes;
    if (!input.dryRun)
      for (const folder of session.folders) await rm(folder, { recursive: true, force: true });
  }
  return result;
}

const nativeHomeLifetime: NativeHomeLifetime = {
  status: "managed",
  preserves:
    "Login, settings, memory, plugins, prompt history, and every session that a retained run or thread names or that was written inside the window. The CLI's own expiry of idle sessions (30 days unless the account's settings say otherwise) runs beside it.",
  home: (env) => canonicalProfileConfigDir(claudeStoreDir(env)),
  prune,
};

export const claudePersistence = { ...claudeSessionPersistence, nativeHomeLifetime };
