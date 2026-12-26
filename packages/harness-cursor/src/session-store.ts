import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  CONTINUITY_PROFILE_LOCATOR_ENV,
  type EnvMap,
  type ResumeStoreCapability,
} from "@claudexor/core";
import { resolveCursorMcpConfigDir } from "./mcp-config.js";
import { cursorBaseEnv, cursorProfileRunEnv } from "./profile.js";

/**
 * Where cursor-agent keeps a chat (2026.12.15):
 * `<config folder>/chats/<md5 of its working folder>/<chat id>/store.db`, one database updated
 * in place. `--resume <id>` opens that one path. When it is missing, the CLI starts an empty
 * chat there under the same id and reports success, so a run in another folder, HOME or account
 * forgets the conversation without a word. A run with a config folder of its own has a link there
 * to the `chats` it goes on with (`context-run.ts`), and real paths name both alike.
 */
export const cursorResumeStore: ResumeStoreCapability = {
  async locate({ nativeSessionId, cwd }, env) {
    const chats = chatsFolder(env);
    if (!chats || !/^[\w-]+$/.test(nativeSessionId)) return { found: false };
    try {
      // `process.cwd()` in the child: the real path, or on Windows the path it was given. There
      // another spelling of one folder (letter case, a short name) is another key, hence a miss.
      const at = process.platform === "win32" ? resolve(cwd) : realpathSync.native(cwd);
      const folder = createHash("md5").update(at).digest("hex");
      const file = realpathSync(join(chats, folder, nativeSessionId, "store.db"));
      const stats = statSync(file);
      // SQLite opens a file of no bytes as a new database, so the chat would begin empty.
      if (!stats.isFile() || stats.size === 0) return { found: false };
      return { found: true, file, mtimeMs: stats.mtimeMs, sidecars: [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { found: false };
      throw err;
    }
  },
  /** The folder a lane HOME gives its own runs, so every mode of a thread finds the same chat. */
  laneEnv(lane): Record<string, string> {
    const dir = resolveCursorMcpConfigDir(lane);
    return dir ? { CURSOR_CONFIG_DIR: dir } : {};
  },
};

/** The config folder that keeps a run's chats: the lane's when the spec env names one (a scoped
 * HOME, or `laneEnv` on a turn that keeps its account's settings), else the folder the run itself
 * is given (`runEnv`). Launch and lookup both ask here. */
export function cursorChatsConfigDir(specEnv: EnvMap, runEnv: EnvMap): string | null {
  return resolveCursorMcpConfigDir(specEnv) ?? resolveCursorMcpConfigDir(runEnv);
}

/** The chats a run started with this env reads and writes: in the config folder that keeps them,
 * else in the one the CLI itself picks on this host. Null when the host names that folder in
 * CURSOR_CONFIG_DIR: a run with a clean environment does not inherit the name, so this process
 * cannot tell which folder the CLI will read. */
function chatsFolder(env: EnvMap): string | null {
  const account = env[CONTINUITY_PROFILE_LOCATOR_ENV];
  const given = account ? cursorProfileRunEnv(account, env) : cursorBaseEnv(env);
  const own = cursorChatsConfigDir(env, given);
  if (own) return join(own, "chats");
  const { CURSOR_CONFIG_DIR: named, XDG_CONFIG_HOME: xdg } = process.env;
  if (named?.trim()) return null;
  return join(xdg?.trim() ? join(xdg, "cursor") : join(homedir(), ".cursor"), "chats");
}
