import { describe, expect, it } from "vitest";
import { type BudgetDenial, classifyBudgetFailure } from "./budgetFailure.js";

const denial = (code: BudgetDenial["code"], harnessId: string | null = "cursor"): BudgetDenial => ({
  code,
  reason: "ledger reason",
  harnessId,
  attemptId: harnessId ? "a01" : null,
});

/** QA-050: neither a budget denial nor an uncertain settlement calls for authentication. */
const AUTH_WORDS = /auth|authenticat|log ?in|log ?out|sign ?in|setup|credential/i;

describe("classifyBudgetFailure (QA-050 shared budget-denial classifier)", () => {
  it.each([
    ["hard_cap", /budget cap|--max-usd/i],
    ["estimate_headroom", /estimate|cheaper/i],
    ["unknown_paid_in_flight", /wait .*settle/i],
  ] as const)("gives %s its own budget remedy", (code, remedy) => {
    const failure = classifyBudgetFailure({ denial: denial(code), terminal: null });
    expect(failure).toMatchObject({
      code,
      phase: "budget",
      category: "budget",
      reason: "budget_exhausted",
    });
    const actions = failure.nextActions.join("\n");
    expect(actions).toMatch(remedy);
    expect(actions).not.toMatch(AUTH_WORDS);
  });

  it.each([
    ["budget_overshoot", "budget_overshoot", /settled spend|budget cap/i],
    [
      "cost_unverifiable",
      "cost_unverifiable",
      /^inspect .*retained output.*\ncheck .*provider's usage before deciding/i,
    ],
    ["budget_exhausted", "hard_cap", /budget cap|--max-usd/i],
  ] as const)("reports %s from the settled ledger without a denial", (terminal, code, remedy) => {
    const failure = classifyBudgetFailure({ denial: null, terminal });
    expect(failure).toMatchObject({ phase: "budget", code, reason: terminal });
    const actions = failure.nextActions.join("\n");
    expect(actions).toMatch(remedy);
    expect(actions).not.toMatch(AUTH_WORDS);
  });

  it("keeps a null route when the denial did not name one", () => {
    const m = classifyBudgetFailure({ denial: denial("finite_zero", null), terminal: null });
    expect(m.harnessId).toBeNull();
    expect(m.safeMessage).not.toContain("(null");
  });
});
