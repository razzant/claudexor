import { ControlThreadListResponse, type ModeKind } from "@claudexor/schema";
import { flagBool, flagStr, type ParsedArgs } from "./args.js";
import { controlProblemError, type RenderCliFailureOptions } from "./cli-error.js";
import type { ControlApiAddress } from "./control-api-address.js";
import { controlApiFetch } from "./live.js";
import { pickResumableThread } from "./thread-select.js";

export type CliRunScope = { kind: "none" } | { kind: "project"; root: string };

/**
 * The scope a CLI launch names (INV-071): the invoking directory, unless an
 * Ask explicitly passes `--no-project`, which selects the engine's existing
 * no-project scope, the same one MCP `claudexor_ask` names with
 * `noProject: true`. Nothing else leaves the invoking directory: the flag is
 * refused outside Ask, and beside `--thread`/`--resume`, whose turns keep
 * their thread's own scope. `--new-thread` obeys the same two rules.
 */
export function cliRunScope(args: ParsedArgs, mode: ModeKind): CliRunScope {
  const continues = flagStr(args, "thread") !== undefined || flagBool(args, "resume");
  if (flagBool(args, "new-thread")) {
    if (mode !== "ask")
      throw new Error(`--new-thread starts an Ask conversation (got mode '${mode}')`);
    if (continues)
      throw new Error("--new-thread starts a new conversation, so omit --thread/--resume");
  }
  if (!flagBool(args, "no-project")) return { kind: "project", root: process.cwd() };
  if (mode !== "ask") throw new Error(`--no-project is an Ask scope (got mode '${mode}')`);
  if (continues)
    throw new Error(
      "--no-project starts a new Ask without a project; a thread continues in its own scope, so omit --thread/--resume",
    );
  return { kind: "none" };
}

/**
 * `ask --new-thread`: the one explicit CLI start of a conversation. The thread
 * takes this Ask's scope, `--no-project` included, and the Ask becomes its
 * first turn; `ask --thread <id>` continues it in that scope without
 * registering the invoking directory. A plain Ask stays one-shot.
 */
export async function startAskThread(
  addr: ControlApiAddress,
  {
    scope,
    resolvedHarnesses,
    resolvedPrimaryHarness,
    credentialProfileId,
  }: {
    scope: CliRunScope;
    resolvedHarnesses?: string[] | undefined;
    resolvedPrimaryHarness?: string | undefined;
    credentialProfileId?: string | undefined;
  },
): Promise<string> {
  const res = await controlApiFetch(addr, "/threads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      scope,
      mode: "ask",
      eligibleHarnesses: resolvedHarnesses,
      primaryHarness: resolvedPrimaryHarness,
      credentialProfileId,
    }),
  });
  const text = await res.text();
  const body: unknown = text ? JSON.parse(text) : {};
  if (!res.ok)
    throw controlProblemError(res.status, body, `thread creation failed (HTTP ${res.status})`);
  const id = (body as { id?: unknown }).id;
  if (typeof id !== "string" || id === "")
    throw new Error("the new thread came back without an id");
  return id;
}

/**
 * `--resume` (W13/D10): the most recently updated thread of this project (D28).
 * Any cause (transport error, malformed-threads Zod parse) is flattened into one
 * operational message, so no raw Zod dump leaks.
 */
export async function resumeThreadId(addr: ControlApiAddress): Promise<string> {
  let newest: { id: string } | undefined;
  try {
    const res = await controlApiFetch(addr, "/threads");
    if (!res.ok) throw new Error(`GET /threads failed: ${res.status}`);
    // The typed DTO's field is camelCase `updatedAt`; a hand-rolled `updated_at`
    // read silently sorts undefined and throws.
    const list = ControlThreadListResponse.parse(await res.json());
    newest = pickResumableThread(list.threads, process.cwd());
  } catch (err) {
    throw new Error(
      `--resume could not list threads: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!newest) throw new Error("--resume found no threads to continue in this project");
  return newest.id;
}

/** Preserve explicit per-turn choices without freezing defaults or actual fallbacks. */
export function threadContinueLine(
  mode: ModeKind,
  id: string,
  {
    resolvedModel,
    resolvedHarnesses,
    resolvedPrimaryHarness,
    credentialProfileId,
  }: {
    resolvedModel?: string | undefined;
    resolvedHarnesses?: string[] | undefined;
    resolvedPrimaryHarness?: string | undefined;
    credentialProfileId?: string | undefined;
  },
): string {
  const flag = (name: string, value: string | undefined) => {
    if (!value) return "";
    const quoted = /^[\w./:@+-]+$/.test(value)
      ? `"${value}"`
      : `'${value.replaceAll("'", `'"'"'`)}'`;
    return ` --${name}${value.startsWith("--") ? "=" : " "}${quoted}`;
  };
  const flags = [
    ...(resolvedHarnesses ?? []).map((id) => flag("harness", id)),
    flag("primary-harness", resolvedPrimaryHarness),
    flag("profile", credentialProfileId),
    flag("model", resolvedModel),
  ].join("");
  return `  thread: ${id} (continue: claudexor ${mode} --thread ${id}${flags} "...")`;
}

/** A known conversation survives a thrown error even if no run was admitted. */
export function threadFailureFacts(
  threadId: string | undefined,
  stream: boolean,
  run: Record<string, unknown> = {},
): Pick<RenderCliFailureOptions, "extras" | "textContext"> {
  return {
    extras: {
      ...run,
      ...(threadId ? { threadId, ...(stream ? { frame: "run.terminal" } : {}) } : {}),
    },
    ...(threadId ? { textContext: `thread: ${threadId}` } : {}),
  };
}
