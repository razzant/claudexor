import { describe, expect, it } from "vitest";
import { inspectDelegationLines } from "./delegation-output.js";
import { terminalRunDetailLines } from "./terminal-run-output.js";

describe("Delegate terminal projection", () => {
  it("keeps a mixed-pool downgrade prominent even when another lane used Delegate", () => {
    const remediation =
      "One selected lane continued as ordinary Agent; inspect its Delegate requirement receipt or choose only Delegate-capable lanes.";
    const receipt = {
      requested: true,
      effective: true,
      used: true,
      reason: "partially_degraded",
      remediation,
    };
    expect(terminalRunDetailLines({ summary: { delegation: receipt } })).toContain(
      "  WARNING: one selected lane continued without Delegate; inspect its typed requirement receipt.",
    );
    const lines = inspectDelegationLines(receipt);
    expect(lines).toContain(
      "WARNING: Delegate was unavailable on one selected lane; that lane continued as ordinary Agent.",
    );
    expect(lines).toContain(`  next: ${remediation}`);
  });
});
