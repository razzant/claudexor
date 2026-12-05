import type { ToolRef } from "@claudexor/schema";
import { CLAUDE_SHELL_TOOLS } from "./tool-identity.js";

type Json = any;

interface ShellCall {
  /** Any sign of a background run: the input asked for one, the CLI started the
   * call's task in the background, or its start did not say foreground. */
  background: boolean;
  /** The foreground task the CLI started for this call, and whether it completed. */
  taskId?: string;
  completed: boolean;
}

/** The keys of the synchronous structured result the recorded 2.1.283 CLI attaches
 * to a foreground Bash result (`recorded-live-*-2.1.283.jsonl`). No fixture here
 * records a backgrounded or interrupted result's fields, so any other key (such
 * as a background task id) is read as unrecognized, never as a sign of an end. */
const SYNCHRONOUS_RESULT_KEYS = new Set([
  "stdout",
  "stderr",
  "interrupted",
  "isImage",
  "noOutputExpected",
]);

/**
 * Whether the CLI observably ENDED a shell call before its `ok` result (#450),
 * from the vendor's own typed frames only, never from result prose.
 * - The call's OWN structured result decides when there is one: the frame holds
 *   exactly this one `tool_result` and an object `tool_use_result`. It proves an
 *   end only in the recorded synchronous shape (`interrupted: false`, a `stdout`
 *   string, no other key); an interrupted or unrecognized result proves none,
 *   even after a completed task (recorded 2.1.283 quick and slow commands both
 *   carry the synchronous shape).
 * - Without one (no structured result, or a frame of several results whose single
 *   `tool_use_result` belongs to no particular call), the independent task
 *   observation decides: `task_started` with `is_backgrounded: false`, then
 *   `task_notification` `completed` for the same task, before the result.
 * Any background sign (`run_in_background` input, a start not saying foreground)
 * proves no end. Without proof the row keeps its reported status, gains nothing.
 */
export function createClaudeCommandEnds() {
  const calls = new Map<string, ShellCall>();
  return {
    called(tool: ToolRef, input: Json): void {
      if (tool.use_id && CLAUDE_SHELL_TOOLS.has(tool.name))
        calls.set(tool.use_id, { background: input?.run_in_background === true, completed: false });
    },
    /** A `task_started` / `task_notification` system frame. */
    task(obj: Json): void {
      const call = typeof obj.tool_use_id === "string" ? calls.get(obj.tool_use_id) : undefined;
      if (!call || typeof obj.task_id !== "string") return;
      if (obj.subtype === "task_started") {
        if (obj.is_backgrounded !== false) call.background = true;
        else call.taskId ??= obj.task_id;
      } else if (obj.task_id === call.taskId && obj.status === "completed") call.completed = true;
    },
    /** Consume the call's state at its result; `results` counts the frame's tool_result blocks. */
    ended(useId: string | undefined, frame: Json, results: number): boolean {
      const call = useId === undefined ? undefined : calls.get(useId);
      if (useId !== undefined) calls.delete(useId);
      if (!call || call.background) return false;
      const own = results === 1 ? frame?.tool_use_result : undefined;
      if (own && typeof own === "object") return synchronousResult(own);
      return call.completed;
    },
  };
}

function synchronousResult(result: Json): boolean {
  if (Array.isArray(result) || result.interrupted !== false) return false;
  if (typeof result.stdout !== "string") return false;
  return Object.keys(result).every((key) => SYNCHRONOUS_RESULT_KEYS.has(key));
}
