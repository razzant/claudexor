import type { ToolKind } from "@claudexor/schema";

/** Claude's built-in tools that change a file: each call is also a `file_change`. */
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Claude's built-in tools that run a shell command (`--help` 2.1.281 names
 * Bash and PowerShell among "the tools that run commands"). BashOutput and
 * KillShell act on a shell started earlier: their result ends no command. */
export const CLAUDE_SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/** The normalized kind of one of Claude's own tool names (never another vendor's). */
export function toolKindFor(name: string): ToolKind {
  if (name === "WebSearch" || name === "WebFetch") return "web";
  if (CLAUDE_SHELL_TOOLS.has(name) || name === "BashOutput" || name === "KillShell")
    return "command";
  if (name === "Glob" || name === "Grep") return "search";
  if (name === "Read" || name === "LS" || EDIT_TOOLS.has(name)) return "file";
  if (name.startsWith("mcp__")) return "mcp";
  return "other";
}

export function toolTarget(name: string, input: Record<string, unknown>): string | undefined {
  const candidates = [
    input["query"],
    input["url"],
    input["file_path"],
    input["path"],
    input["command"],
  ];
  const found = candidates.find((v) => typeof v === "string" && v.trim().length > 0);
  // The agent's own tool input (INV-146): bounded for display, never masked.
  return found ? `${name}: ${String(found)}`.slice(0, 500) : undefined;
}
