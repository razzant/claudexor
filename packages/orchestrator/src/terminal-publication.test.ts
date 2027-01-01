import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BudgetLedger } from "@claudexor/budget";
import { expect, it, vi } from "vitest";
import { createRunEventLog } from "./runEventLog.js";
import { DelegationBudgetAuthority } from "./delegationBudgetAuthority.js";

it("a child's files waiting for 35 seconds do not consume its parent's 30-second drain", async () => {
  const authority = new DelegationBudgetAuthority();
  const dir = mkdtempSync(join(tmpdir(), "cx-child-"));
  authority.registerParent("parent", new BudgetLedger());
  authority.noteChildAccepted("parent", "job");
  authority.attachChild("parent", "job", "child", "task");
  let start!: () => void, release!: () => void;
  const committed = new Promise<void>((resolve) => (start = resolve));
  const completion = new Promise<void>((resolve) => (release = resolve));
  const log = createRunEventLog(
    join(dir, "events.jsonl"),
    "child",
    "task",
    {
      delegatedFromRunId: "parent",
      onTerminalPersist: () => {
        start();
        return { state: "publishing", completion };
      },
    },
    authority,
  );
  const publishing = log.emitTerminal("run.completed");
  try {
    await committed;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    authority.beginParentClose("parent");
    const drained = authority.waitForChildren("parent").then(
      () => true,
      () => false,
    );
    await vi.advanceTimersByTimeAsync(35000);
    expect(await drained).toBe(true);
    expect(log.terminalCommitted()).toBe(false);
  } finally {
    vi.useRealTimers();
    release();
    await publishing;
    authority.releaseRun("parent");
    rmSync(dir, { recursive: true, force: true });
  }
});
