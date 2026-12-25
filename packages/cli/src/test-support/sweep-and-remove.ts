import type { PreparationQuietRead } from "@claudexor/workspace";
import { sweepOrphanWorkspaces } from "../orphan-sweeper.js";

/** A whole startup sweep: the verdicts, then the removals the engine leaves until after admission. */
export async function sweepAndRemove(quiet?: PreparationQuietRead): Promise<string[]> {
  const { actions, orphans } = await sweepOrphanWorkspaces(quiet);
  for (const remove of orphans) actions.push(await remove(new AbortController().signal));
  return actions;
}
