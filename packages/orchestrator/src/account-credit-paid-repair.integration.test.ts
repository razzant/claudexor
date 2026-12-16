import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isBlocking,
  ReviewFinding,
  RunFailure,
  RunTelemetry,
  validateRunFactsInvariants,
  type CreditAdmission,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { detailFor } from "../../control-api/src/run-projection.js";
import { admitCodexPhysicalSend } from "../../harness-codex/src/processing-session.js";
import { run, tempStoreRoot } from "./inrun-continuity.test-support.js";

function includedUsage(profileId: string, usedRatio: number): QuotaAdmissionSnapshot {
  return {
    subject: {
      harness: "fake",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: profileId,
    },
    source: "codex_app_server",
    freshness: "fresh",
    observed_at: new Date().toISOString(),
    constraints: [
      {
        id: "codex:primary",
        label: "Included",
        used_ratio: usedRatio,
        window_seconds: 3600,
        resets_at: new Date(Date.now() + 3_600_000).toISOString(),
        cooldown_until: null,
        applies_to_request_kinds: ["text"],
      },
    ],
  };
}

const approval: CreditAdmission = {
  client: "fixture",
  harnessId: "fake",
  profileId: "c",
  payerId: "payer-c",
};
const creditReceipt = {
  client: "fixture",
  harness_id: "fake",
  profile_id: "c",
  payer_id: "payer-c",
};
const ordinaryAnswer = "First round finished on the included allowance.";
const repairAnswer = "Separate repair finished and fixed the gate.";
const policyPath = "terraform/main.tf";
const policyContent = "# Local fixture requiring a human review\n";

describe("Agent repair after an ordinary round spends its last included quota", () => {
  it.each([
    { name: "strict C admits credits for the new round despite available B", second: "c" },
    { name: "Auto chooses included B ahead of the available credits on C", second: "b" },
    {
      name: "strict C honors revocation and reports the dated refusal",
      second: null,
      revoke: true,
    },
    {
      name: "strict C honors revocation and reports the undated refusal",
      second: null,
      revoke: true,
      undated: true,
    },
    {
      name: "keeps policy-only blockers beside a dated repair refusal",
      second: null,
      revoke: true,
      policyOnly: true,
    },
    {
      name: "keeps policy-only blockers beside an undated repair refusal",
      second: null,
      revoke: true,
      undated: true,
      policyOnly: true,
    },
    {
      name: "policy-only block without a repair refusal still needs a decision",
      second: null,
      policyOnly: true,
    },
    { name: "strict C cannot spend at finite(0)", second: null, cap: 0 },
    {
      name: "strict C with a positive cap retains paid work and unknown cash",
      second: "c",
      cap: 1,
    },
  ])("$name", async ({ second, revoke, cap, undated, policyOnly }) => {
    const attemptsCap = policyOnly && !revoke ? 1 : 2;
    const snapshots = [includedUsage("c", 0.7), includedUsage("b", 0.85)];
    const spent = includedUsage("c", 1);
    if (!undated) spent.includedUsageDenied = true;
    const window = spent.constraints[0]!;
    if (undated) window.resets_at = null;
    let enabled = true;
    let cIsSpent = false;
    const sends: Array<{ profile: string; model: string | null; funding: "included" | "credits" }> =
      [];
    const output = await run({
      mode: "agent",
      profiles: ["b", "c"],
      snapshots,
      storeRoot: tempStoreRoot(),
      ...(second === "b" ? {} : { pinned: "c" }),
      deps: {
        // Emulate only the daemon-owned payer/coverage result. The real
        // orchestrator must read it, choose this lane and bind its send lease.
        accountCredits: (profile, model, _config, fingerprint) =>
          enabled &&
          cIsSpent &&
          profile.profile_id === "c" &&
          model === "m1" &&
          (fingerprint === undefined || fingerprint === "c-owned-store")
            ? approval
            : undefined,
      },
      input: {
        attempts: attemptsCap,
        paidBudget: cap === undefined ? { kind: "unlimited" } : { kind: "finite", maxUsd: cap },
        tests: policyOnly
          ? []
          : [
              {
                program: process.execPath,
                args: [
                  "-e",
                  "process.exit(require('node:fs').readFileSync('repair-state.txt','utf8') === 'ready' ? 0 : 3)",
                ],
                envAllowlist: [],
              },
            ],
      },
      *script({ profile, model, spec, emit }) {
        const admitPaid = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string, nativeModel: string | null) => void) | undefined;
        if (admitPaid) {
          admitPaid("c-owned-store", model);
        } else {
          admitCodexPhysicalSend({ spec, env: {}, managedSubscription: true }, model, false);
          (spec.extra["markPhysicalDispatchStarted"] as () => void)();
        }
        sends.push({ profile, model, funding: admitPaid ? "credits" : "included" });
        const first = sends.length === 1;
        yield emit({ type: "started" });
        if (policyOnly) {
          mkdirSync(join(spec.cwd, "terraform"), { recursive: true });
          writeFileSync(join(spec.cwd, policyPath), policyContent);
        } else {
          writeFileSync(join(spec.cwd, "repair-state.txt"), first ? "not ready" : "ready");
        }
        yield emit({ type: "message", text: first ? ordinaryAnswer : repairAnswer, final: true });
        // The first generation already produced a result on included usage.
        // Its ensuing gate fails, and the next round sees this paired poll.
        if (first) {
          snapshots[0] = spent;
          cIsSpent = true;
          if (revoke) enabled = false;
        }
        yield emit({ type: "completed" });
      },
    });

    expect(sends).toEqual([
      { profile: "c", model: "m1", funding: "included" },
      ...(second
        ? [{ profile: second, model: "m1", funding: second === "c" ? "credits" : "included" }]
        : []),
    ]);
    expect(output.rotated).toEqual([]);
    if (second || revoke || policyOnly) {
      expect(output.spawns.map(({ profile, model }) => [profile, model])).toEqual([
        ["c", "m1"],
        ...(second ? [[second, "m1"]] : []),
      ]);
    }
    expect(
      output.events
        .filter(({ type }) => type === "gate.completed")
        .map(({ payload }) => [payload["attempt_id"], payload["passed"]]),
    ).toEqual(
      policyOnly
        ? [["a01", true]]
        : second
          ? [
              ["a01", false],
              ["a02", true],
            ]
          : [["a01", false]],
    );

    const final = join(output.result.runDir, "final");
    const { attempts } = RunTelemetry.parse(
      parse(readFileSync(join(final, "telemetry.yaml"), "utf8")),
    );
    expect(attempts[0]).toMatchObject({ attempt_id: "a01", harness_id: "fake" });
    expect(attempts[0]?.credit_admissions).toBeUndefined();
    if (second || revoke || policyOnly)
      expect(attempts.map(({ attempt_id }) => attempt_id)).toEqual(
        second ? ["a01", "a02"] : ["a01"],
      );
    expect(attempts.flatMap(({ credit_admissions }) => credit_admissions ?? [])).toEqual(
      second === "c" ? [creditReceipt] : [],
    );
    if (second === "c") {
      expect(attempts[1]).toMatchObject({
        credit_admissions: [creditReceipt],
        processing_cost_basis: { kind: "paid_credits", debit: "unobserved" },
        usage_cost: { cashKnowledge: "unknown" },
      });
    }
    expect(
      readFileSync(join(output.root, policyOnly ? policyPath : "repair-state.txt"), "utf8"),
    ).toBe(policyOnly ? policyContent : second ? "ready" : "not ready");
    if (policyOnly) {
      const { findings } = parse(
        readFileSync(join(output.result.runDir, "reviews", "a01.yaml"), "utf8"),
      );
      const blockers = (findings as unknown[])
        .map((finding) => ReviewFinding.parse(finding))
        .filter(isBlocking);
      expect(blockers).toMatchObject([
        { severity: "NEEDS_HUMAN", status: "accepted", reviewer: { harness_id: "policy" } },
      ]);
      const expected = {
        lifecycle: revoke ? "failed" : "succeeded",
        reason: revoke ? "harness_failed" : "review_blocked",
        review: "blocked",
        checks: "not_configured",
        review_requested: false,
        noChanges: false,
      };
      const runFacts = validateRunFactsInvariants(
        parse(readFileSync(join(final, "run_facts.yaml"), "utf8")),
      );
      expect(runFacts).toMatchObject({
        outcome: expected,
        gates: { configured: false, executed: false, state: "not_configured" },
        review: { state: "blocked", blockers: 1, blocker_ids: [blockers[0]!.id] },
        deliverable: { present: true, kind: "patch", producer_attempt_id: "a01" },
      });
      const finalType = revoke ? "run.failed" : "run.blocked";
      const terminal = output.events.find(({ type }) => type === finalType);
      expect(terminal?.payload).toMatchObject({
        facts: expected,
        attempts: 1,
        run_facts: runFacts,
      });
      expect(output.result.facts).toMatchObject(expected);
      expect(readFileSync(join(final, "patch.diff"), "utf8")).toContain(
        `+${policyContent.trimEnd()}`,
      );
      expect(readFileSync(join(final, "answer.md"), "utf8")).toContain(ordinaryAnswer);
      const detail = detailFor({
        id: "policy-only-repair-fixture",
        state: output.result.lifecycle,
        runId: output.result.runId,
        taskId: output.result.taskId,
        runDir: output.result.runDir,
        params: { mode: "agent", attempts: attemptsCap },
      });
      expect(detail.summary.outcomeFacts).toMatchObject(expected);
      expect(detail.runFacts).toMatchObject(runFacts);
      expect(detail.workProduct?.meta).toMatchObject({
        adopted: true,
        apply_state: "applied_review_blocked",
      });
      expect(detail.applyEligibility).toMatchObject({
        eligible: false,
        state: "already_applied",
        requiredAction: null,
      });
      expect(detail.requiredActions.map(({ id }) => id)).toEqual(
        revoke ? [] : ["resolve_review_block", "record_operator_decision"],
      );
    }
    if (second) {
      expect(readFileSync(join(final, "answer.md"), "utf8")).toContain(repairAnswer);
      expect(output.result.facts).toMatchObject(
        cap === 1
          ? { lifecycle: "failed", reason: "cost_unverifiable" }
          : { lifecycle: "succeeded", checks: "passed" },
      );
      if (cap === 1) {
        const failure = RunFailure.parse(parse(readFileSync(join(final, "failure.yaml"), "utf8")));
        expect(failure.nextActions).toEqual([
          "Inspect any retained output and artifacts from this run",
          "Check the provider's usage before deciding whether to start a new request",
        ]);
        const detail = detailFor({
          id: "paid-repair-settlement-fixture",
          state: output.result.lifecycle,
          runId: output.result.runId,
          taskId: output.result.taskId,
          runDir: output.result.runDir,
          params: { mode: "agent", attempts: attemptsCap },
        });
        expect(detail.failure?.nextActions).toEqual(failure.nextActions);
      }
    } else if (revoke) {
      const reason = { lifecycle: "failed", reason: "harness_failed" };
      const refusal = {
        category: "harness_unavailable",
        code: "subscription_window_exhausted",
        resetsAt: window.resets_at,
        quotaRefusal: { basis: "provider_window", constraintId: window.id, usedRatio: 1 },
        attemptId: null,
        poolAttempts: [],
      };
      expect(readFileSync(join(final, "answer.md"), "utf8")).toContain(ordinaryAnswer);
      expect(output.events.filter(({ type }) => type === "run.failed")).toMatchObject([
        { payload: { ...reason, attempts: 1, pool_attempts: [] } },
      ]);
      expect(output.result.facts).toMatchObject(reason);
      const failure = RunFailure.parse(parse(readFileSync(join(final, "failure.yaml"), "utf8")));
      expect(failure).toMatchObject(refusal);
      expect(failure.nextActions.join(" ")).not.toMatch(
        /more attempts|narrower prompt|increase.*budget/i,
      );
      const detail = detailFor({
        id: "repair-refusal-fixture",
        state: output.result.lifecycle,
        runId: output.result.runId,
        taskId: output.result.taskId,
        runDir: output.result.runDir,
        params: { mode: "agent", attempts: 2 },
      });
      expect(detail.failure).toMatchObject(refusal);
      expect(detail.summary).toMatchObject({ outcomeFacts: reason, failure: refusal });
      expect(detail.attemptExecution?.map(({ attemptId }) => attemptId)).toEqual(["a01"]);
      expect(detail.applyEligibility).toEqual({
        eligible: false,
        state: "already_applied",
        reason: "This change is already applied.",
        requiredAction: null,
      });
    } else {
      expect(output.result.facts.reason).not.toBe("cost_unverifiable");
    }
  });
});
