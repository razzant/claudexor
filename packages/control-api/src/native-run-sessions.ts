import { basename } from "node:path";
import { readRunFiles, type RunNativeSessions } from "@claudexor/workspace";

export function addNativeSessions(
  sessions: Map<string, Set<string>>,
  { sessions: named }: RunNativeSessions,
): void {
  for (const [harness, id] of named) {
    const ids = sessions.get(harness) ?? new Set<string>();
    ids.add(id);
    sessions.set(harness, ids);
  }
}

/** Explicit calls reread a producer's own files. Previously read terminal
 * ancestry is immutable; new edges are followed once, with cycle protection. */
export function collectNativeRunSessions(
  run: string,
  sessions: Map<string, Set<string>>,
  seen: Set<string>,
  ignored: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): void {
  signal?.throwIfAborted();
  if (ignored.has(basename(run))) return;
  const row = readRunFiles("native", { dir: run });
  if (!row) return;
  seen.add(run);
  addNativeSessions(sessions, row);
  for (const source of row.sources)
    if (!seen.has(source)) collectNativeRunSessions(source, sessions, seen, ignored, signal);
}
