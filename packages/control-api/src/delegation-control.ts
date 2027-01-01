import {
  isRunResultPublished,
  needsTerminalRecovery,
  type CancelReasonCode,
} from "@claudexor/schema";
export interface DelegationControlRecord {
  id: string;
  runId?: string;
  state: string;
  errorCode?: string;
}

export interface DelegationControlDaemon {
  status(id: string): Promise<DelegationControlRecord>;
  /** A fresh pre-signal read can already prove that execution ended. */
  cancel(id: string, reasonCode?: CancelReasonCode): Promise<"settled" | void>;
  fenceDelegationParent?(runId: string): Promise<unknown>;
  terminalFilesPending?(id: string): boolean;
}

/** One monotonic deadline for the family drain and the local publisher join. */
export const stopDeadline = (timeoutMs = 10_000) => performance.now() + timeoutMs;

/** Timed out requests leave the running jobs with their original owner. */
export async function joinStopPublishers(
  ids: ReadonlySet<string>,
  waitForJob: (id: string) => Promise<void>,
  deadline: number,
): Promise<"timeout" | "join_failed" | undefined> {
  if (!ids.size) return;
  const remaining = deadline - performance.now();
  if (remaining <= 0) return "timeout";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.ceil(remaining));
  });
  try {
    const joins = Promise.allSettled([...ids].map(async (id) => waitForJob(id)));
    const results = await Promise.race([joins, expired]);
    if (!results || performance.now() >= deadline) return "timeout";
    if (results.some((result) => result.status === "rejected")) return "join_failed";
  } finally {
    clearTimeout(timer);
  }
}

/** Stop waits for execution to end. Publishing files keeps the command active
 * for readers, but its process and delegated budget have already settled. */
export function settledForStop(
  record: DelegationControlRecord,
  terminalFilesPending?: (id: string) => boolean,
): string | null {
  if (isRunResultPublished(record)) return record.state;
  if (needsTerminalRecovery(record)) return "awaiting result recovery";
  return terminalFilesPending?.(record.id) ? "publishing its result" : null;
}

/** Fence admission, cancel the whole family, and wait for child settlement.
 * Every cancel is attempted even after another fails; the collected failure is
 * reported only after the parent has also been signalled. */
export async function cancelDelegationFamily(input: {
  daemon: DelegationControlDaemon;
  parent: DelegationControlRecord;
  descendantsAfterFence: () => Promise<DelegationControlRecord[]>;
  timeoutMs?: number;
  deadline?: number;
  pollMs?: number;
  /** Typed cancellation class, forwarded to every family member's abort so
   * the terminal writers stop coercing host cancels into user_cancelled. */
  reasonCode?: CancelReasonCode;
}): Promise<{ descendants: DelegationControlRecord[] }> {
  const deadline = input.deadline ?? stopDeadline(input.timeoutMs);
  const parentRunId = input.parent.runId ?? input.parent.id;
  const failures: string[] = [];
  let parentSignalled = false;
  try {
    if (!input.daemon.fenceDelegationParent) throw new Error("daemon does not expose a fence");
    await input.daemon.fenceDelegationParent(parentRunId);
  } catch (error) {
    const fenceFailure = `fence: ${error instanceof Error ? error.message : String(error)}`;
    // Without a confirmed fence, abort the parent BEFORE taking the child
    // snapshot. Daemon cancellation fences its live run authority atomically,
    // so no new child can enter the family between snapshot and cascade.
    try {
      await input.daemon.cancel(input.parent.id, input.reasonCode);
      parentSignalled = true;
    } catch (cancelError) {
      failures.push(fenceFailure);
      failures.push(
        `parent ${parentRunId}: ${cancelError instanceof Error ? cancelError.message : String(cancelError)}`,
      );
    }
  }
  let descendants: DelegationControlRecord[] = [];
  try {
    descendants = await input.descendantsAfterFence();
  } catch (error) {
    failures.push(`descendant snapshot: ${error instanceof Error ? error.message : String(error)}`);
  }
  const settled = (record: DelegationControlRecord) =>
    settledForStop(record, input.daemon.terminalFilesPending) !== null;
  const active = descendants.filter((record) => !settled(record)).reverse();
  const toDrain: DelegationControlRecord[] = [];
  for (const child of active) {
    try {
      if ((await input.daemon.cancel(child.id, input.reasonCode)) === "settled") continue;
    } catch (error) {
      failures.push(
        `child ${child.runId ?? child.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    toDrain.push(child);
  }
  if (!parentSignalled) {
    try {
      await input.daemon.cancel(input.parent.id, input.reasonCode);
      parentSignalled = true;
    } catch (error) {
      failures.push(
        `parent ${parentRunId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const pollMs = input.pollMs ?? 25;
  for (const child of toDrain) {
    for (;;) {
      if (performance.now() >= deadline) {
        failures.push(`child ${child.runId ?? child.id}: terminal drain timed out`);
        break;
      }
      try {
        const current = await input.daemon.status(child.id);
        if (settled(current)) break;
      } catch (error) {
        failures.push(
          `child ${child.runId ?? child.id} status: ${error instanceof Error ? error.message : String(error)}`,
        );
        break;
      }
      const remaining = deadline - performance.now();
      if (remaining > 0)
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
    }
  }
  if (failures.length > 0) {
    throw Object.assign(
      new Error(`delegation family cancellation incomplete: ${failures.join("; ")}`),
      {
        code: "delegation_cancel_incomplete",
        status: 503,
      },
    );
  }
  return { descendants: active.reverse() };
}
