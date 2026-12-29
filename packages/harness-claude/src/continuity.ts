/**
 * Claude Code session continuity (locate / move / typed rejection).
 *
 * A Claude session is one transcript `<store>/projects/<enc(cwd)>/<sid>.jsonl`
 * plus the sibling `<sid>/` directory (spilled `tool-results/`, `subagents/`).
 * The store is the Claudexor-owned `CLAUDE_CONFIG_DIR`: a registered profile's
 * `isolation_locator` (named by the engine under the neutral
 * `CLAUDEXOR_PROFILE_LOCATOR` key) or the default native store. Transcripts
 * carry no account binding, but Claude Code 2.1.341+ stops a `-p --resume` of a
 * session started under another account unless it is allowed to continue (the
 * engine passes that consent for its own moves). A move is a verified copy into
 * the target account's store at the project dir of the cwd the child will use;
 * the source is set aside before the target receives its resumable name. A
 * failed launch can reverse that move. Credentials are outside this closure.
 */
import { readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  CONTINUITY_PROFILE_LOCATOR_ENV,
  CONTINUITY_PROFILE_KIND_ENV,
  CONTINUITY_HELD_FILE_ENV,
  normalizeThroughExistingAncestor,
  RESUME_SESSION_MISSING,
  type EnvMap,
  type HarnessContinuityCapability,
  type NativeSessionFormatEvidence,
} from "@claudexor/core";
import type { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import { claudeNativeEnv, claudeOAuthConfigDir } from "./native-home.js";
import { canonicalProfileConfigDir } from "./profile.js";
import {
  acceptedClaudeSubscription,
  moveClaudeSession,
  reconcileClaudeMove,
  settledClaudeMove,
} from "./session-move.js";
import {
  sameStore,
  sessionEntry,
  sessionPathInStore,
  storeIdentity,
} from "./session-store-path.js";

/** Claude Code's project-dir encoding of a working directory (every non-alphanumeric → `-`). */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function secretBackedRoute(env: EnvMap): boolean {
  const kind = env[CONTINUITY_PROFILE_KIND_ENV];
  return kind === "oauth_token" || kind === "api_key";
}

/** Resolve only a store whose ownership can be established for this profile. A
 * secret-backed route (OAuth token, API key) keeps its sessions in the scoped
 * directory its process runs with, never in the default login's store. */
export function claudeStoreDir(env: EnvMap): string {
  const locator = env[CONTINUITY_PROFILE_LOCATOR_ENV];
  if (typeof locator === "string" && locator.trim()) return canonicalProfileConfigDir(locator);
  const held = env[CONTINUITY_HELD_FILE_ENV];
  if (secretBackedRoute(env)) {
    const projects = held ? dirname(dirname(held)) : null;
    const dir =
      projects && basename(projects) === "projects" ? dirname(projects) : claudeOAuthConfigDir(env);
    if (!dir)
      throw new Error("Claude session store is unproven without a scoped CLAUDE_CONFIG_DIR");
    return canonicalProfileConfigDir(dir);
  }
  const store = String(claudeNativeEnv(env).CLAUDE_CONFIG_DIR);
  // The route of a holder without a row may be unknown. Its recorded file must be in the
  // default login's store: a namesake there never stands in for a session kept elsewhere.
  if (held) sessionPathInStore(store, held);
  return store;
}

function transcriptCandidates(store: string, sid: string, cwd: string): string[] {
  const projects = sessionPathInStore(store, join(store, "projects"));
  const out: string[] = [];
  const preferred = claudeProjectDirName(cwd);
  if (!sessionEntry(projects)?.isDirectory()) return out;
  const dirs = readdirSync(projects, { withFileTypes: true });
  // A linked project is not a profile-owned directory. Never traverse it.
  if (dirs.some((entry) => entry.name === preferred && entry.isSymbolicLink()))
    throw new Error(`Claude project directory is linked: ${join(projects, preferred)}`);
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const file = sessionPathInStore(store, join(projects, dir.name, `${sid}.jsonl`));
    if (sessionEntry(file)?.isFile()) out.push(file);
  }
  return out;
}

export class AmbiguousClaudeTranscript extends Error {}

function locateTranscript(sid: string, cwd: string, store: string, strict = false) {
  if (!/^[A-Za-z0-9_-]+$/.test(sid)) return null;
  const candidates = transcriptCandidates(store, sid, cwd);
  if (strict && candidates.length > 1)
    throw new AmbiguousClaudeTranscript(`Ambiguous Claude transcript for ${sid}`);
  // An ordinary resume can write in the project dir of a different cwd. Keep
  // the prior newest-file selection (current cwd wins a timestamp tie).
  const preferred = join(store, "projects", claudeProjectDirName(cwd), `${sid}.jsonl`);
  const newest = candidates
    .flatMap((file) => {
      const info = sessionEntry(file);
      return info?.isFile() ? [{ file, mtimeMs: info.mtimeMs }] : [];
    })
    .sort(
      (a, b) =>
        b.mtimeMs - a.mtimeMs || Number(b.file === preferred) - Number(a.file === preferred),
    )[0];
  if (!newest) return null;
  const { file, mtimeMs } = newest;
  const sidecar = sessionPathInStore(store, join(dirname(file), sid));
  return {
    file,
    mtimeMs,
    sidecars: sessionEntry(sidecar)?.isDirectory() ? [sidecar] : [],
  };
}

/** Recheck the vendor's session lookup immediately before dispatch. */
export function claudeResumeFile(sid: string, cwd: string, store: string, moved: boolean) {
  return locateTranscript(sid, cwd, canonicalProfileConfigDir(store), moved)?.file;
}

/**
 * Type the exit of a login's resume whose conversation is gone (`RESUME_SESSION_MISSING`).
 * Claude Code looks a conversation up before it sends anything, so its refusal of this exact id
 * says that no message went out. The same words also cover a conversation stored twice or out
 * of reach for now, so no project folder of the store this process ran on may hold it either,
 * and they must all be there to be looked into: neither a store that is away nor a linked
 * folder in it proves anything.
 */
export function typeMissingClaudeSession(
  ev: HarnessEvent,
  { resume_session_id: sid, credential_profile: profile, cwd }: HarnessRunSpec,
  store: string | undefined,
): HarnessEvent {
  if (ev.type !== "completed" || ev.aborted || !ev.payload || !sid || !store) return ev;
  const { exit_code, stderr_tail, output_drain, dropped_unparsed_lines, termination_unconfirmed } =
    ev.payload;
  const stderr = typeof stderr_tail === "string" ? stderr_tail.split(/\r?\n/) : [];
  const refused = stderr.some(
    (line) => line.trim() === `No conversation found with session ID: ${sid}`,
  );
  const unread = output_drain || dropped_unparsed_lines || termination_unconfirmed;
  if (!refused || !exit_code || unread) return ev;
  try {
    const projects = join(canonicalProfileConfigDir(store), "projects");
    if (readdirSync(projects, { withFileTypes: true }).some((entry) => entry.isSymbolicLink()))
      return ev;
    if (claudeResumeFile(sid, cwd, store, false)) return ev;
  } catch {
    return ev; // A store that cannot be read proves no absence.
  }
  return {
    ...ev,
    credential_route: "vendor_native",
    ...(profile ? { credential_profile_id: profile.profile_id } : {}),
    payload: { ...ev.payload, code: RESUME_SESSION_MISSING, native_session_id: sid },
  };
}

export const claudeContinuity: HarnessContinuityCapability = {
  async resumeBlocked(id, scope) {
    const store = scope ? claudeStoreDir(scope.env) : null;
    const note = await reconcileClaudeMove(id);
    if (!note && scope && store) {
      const found = locateTranscript(id, scope.cwd, store);
      // A token or key session can predate its lane's store (an Agent turn once kept it in
      // the operator's directory). The vendor refuses such an id before any work, so it is
      // withheld here, while the thread packet can still carry the turn.
      if (!found && (secretBackedRoute(scope.env) || scope.requireTranscript))
        throw new Error(`Claude session ${id} has no transcript in ${store}`);
    }
    return note;
  },
  acceptedSubscription(id) {
    try {
      return acceptedClaudeSubscription(id);
    } catch {
      return null;
    }
  },
  settledMove: settledClaudeMove,
  async locate(ref, env) {
    if (!/^[A-Za-z0-9_-]+$/.test(ref.nativeSessionId)) return { found: false };
    const store = claudeStoreDir(env);
    const note = await reconcileClaudeMove(ref.nativeSessionId);
    if (note) throw new Error(note);
    const found = locateTranscript(ref.nativeSessionId, ref.cwd, store);
    return found ? { found: true, ...found } : { found: false };
  },

  async move(located, fromEnv, toEnv, targetCwd, runId, disposableRoot) {
    const sid = located.nativeSessionId ?? basename(located.file, ".jsonl");
    if (!/^[A-Za-z0-9_-]+$/.test(sid)) return { ok: false, reason: "invalid native session id" };
    // Account-switch consent exists only between two subscription rows, so a session with
    // an API key on either side is refused here, before anything is staged for its target.
    if ([fromEnv, toEnv].some((env) => env[CONTINUITY_PROFILE_KIND_ENV] === "api_key"))
      return {
        ok: false,
        reason:
          "Claude API-key profile has no verified native session store for an account switch; retained the source",
      };
    try {
      const storePath = claudeStoreDir(toEnv);
      const sourcePath = claudeStoreDir(fromEnv);
      const note = await reconcileClaudeMove(sid);
      if (note) return { ok: false, reason: note };
      if (
        [targetCwd, disposableRoot].some((dir) => {
          if (!dir) return false;
          const rel = relative(normalizeThroughExistingAncestor(dir), storePath);
          return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
        })
      )
        return {
          ok: false,
          code: "native_session_store_ephemeral",
          reason:
            "Claude target transcript store is inside the execution tree or a disposable envelope; retained the source",
        };
      const store = storeIdentity(storePath);
      const from = storeIdentity(sourcePath);
      const shared = sameStore(from, store);
      // The explicit profile root may have a second spelling; entries below it may not.
      const locator = fromEnv[CONTINUITY_PROFILE_LOCATOR_ENV];
      const sourceRoot = locator?.trim() ? locator : from.path;
      const source = transcriptCandidates(from.path, sid, targetCwd);
      if (source.length !== 1 || source[0] !== sessionPathInStore(sourceRoot, located.file))
        return {
          ok: false,
          reason: `Expected one source transcript for ${sid}; found ${source.length}`,
        };
      const sourceSidecar = sessionPathInStore(from.path, join(dirname(source[0]!), sid));
      if (
        located.sidecars.some(
          (path) =>
            sessionPathInStore(sourceRoot, path) !== sourceSidecar || !sessionEntry(sourceSidecar),
        )
      )
        return {
          ok: false,
          reason: `The located Claude sidecar no longer matches ${sourceSidecar}`,
        };
      const prior = shared ? null : transcriptCandidates(store.path, sid, targetCwd)[0];
      if (prior)
        return { ok: false, reason: `destination already contains ${prior}; left unchanged` };
      return moveClaudeSession(
        source[0]!,
        sid,
        shared
          ? dirname(source[0]!)
          : join(store.path, "projects", claudeProjectDirName(targetCwd)),
        runId,
        { source: from, target: store },
        located.expectedSource,
      );
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  },

  /** Only asked on a resumed try. API 400 rejects the carried request;
   * a failed CLI exit can also report the documented missing-session diagnostic.
   * This is vendor stderr, never model prose or a generic execution failure. */
  rejectsCarriedState(ev) {
    if (ev.type === "error") return ev.payload?.["api_error_status"] === 400;
    if (ev.type !== "completed") return false;
    const exitCode = ev.payload?.["exit_code"];
    const failed =
      ev.payload?.["harness_reported_error"] === true ||
      (typeof exitCode === "number" && exitCode > 0);
    const stderr = ev.payload?.["stderr_tail"];
    return (
      failed &&
      typeof stderr === "string" &&
      stderr
        .split(/\r?\n/)
        .some((line) =>
          /^No conversation found with session ID: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
            line.trim(),
          ),
        )
    );
  },
};

/** One recorded session of 2.1.316 on Darwin: its transcript and the spilled tool
 * output beside it. Its subagents, file history, todos, debug log and task state
 * were absent, so a session holding those, or on another host, is not proven by it. */
const CLAUDE_SESSION_EVIDENCE: NativeSessionFormatEvidence = {
  fixture: "packages/harness-claude/fixtures/native-session/2.1.316",
  vendorVersions: ["2.1.316"],
  platforms: ["darwin"],
  transcriptOf(rel, id) {
    const [top, cwd, name, kind, file, ...deeper] = rel.split("/");
    if (top !== "projects" || !cwd || !name) return null;
    const transcript = `projects/${cwd}/${id}.jsonl`;
    if (rel === transcript) return transcript;
    return name === id && kind === "tool-results" && file && deeper.length === 0
      ? transcript
      : null;
  },
  versionField: "version",
};

/** Native persistence is owned together with this adapter's resume contract. */
export const claudePersistence = {
  continuity: claudeContinuity,
  nativeSessionExport: {
    storeRoot: claudeStoreDir,
    // Matched by the exact session id. A recording proves which of these it saw.
    sessionLocations: {
      projects: 2,
      "file-history": 1,
      todos: 1,
      debug: 1,
      "session-env": 1,
      tasks: 1,
    },
    laneCredentialStores: [".claude/.credentials.json", ".claude/.claude.json", ".claude.json"],
    formatEvidence: CLAUDE_SESSION_EVIDENCE,
    // Not this session's transcript parts or sidecars, so outside its closure;
    // whatever its own transcript names in the store is required, and blocks.
    outOfClosure: [
      {
        source: "history.jsonl",
        reason:
          "account-wide prompt log shared by every session, not a part of this one; reading it would read other sessions, so its relation to this session is unknown and it is not exported",
      },
      {
        source: "plans, shell-snapshots",
        reason:
          "not named by session id, so never read; one this session's own transcript names in the store is not carried and blocks retirement",
      },
      {
        source: "paths outside the store",
        reason:
          "project files and temporary output a transcript names are not session material and are never followed",
      },
    ],
  },
  nativeHomeLifetime: {
    status: "not_pruned" as const,
    reason:
      "The Claude CLI owns transcript expiry; independent pruning of its session sidecars is not proven safe.",
  },
};
