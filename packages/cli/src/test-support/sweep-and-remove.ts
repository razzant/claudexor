import { sweepOrphanWorkspaces } from "../orphan-sweeper.js";

/** A whole startup sweep: the verdicts, then the removals the engine leaves until after admission. */
export async function sweepAndRemove(
  ...args: Parameters<typeof sweepOrphanWorkspaces>
): Promise<string[]> {
  const { actions, orphans } = await sweepOrphanWorkspaces(...args);
  for (const remove of orphans) actions.push(await remove(new AbortController().signal));
  return actions;
}
