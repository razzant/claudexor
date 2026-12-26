import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import {
  ControlRunDetail,
  DecisionRecord,
  RunTelemetry,
  SCHEMA_VERSION,
  THREAD_HISTORY_EVENT_BYTES,
  TaskContract,
  makeOutcomeFacts,
  requiredActionsFor,
  validateRunFactsInvariants,
} from "@claudexor/schema";
import { budgetValuation } from "./budget-valuation.js";
import { projectBulkJob } from "./bulk-worker.js";
import { detailForReader } from "./run-card-facts.js";
import { readRunEventFacts, retainedRunEventFactsForTests } from "./run-event-facts.js";
import { inRunProjection } from "./projection-context.js";
import { detailFor } from "./run-projection.js";
import type { DaemonRunRecord } from "./run-record.js";
import { projectHistoryRun } from "./thread-history-run.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)
const at = "2026-10-29T00:00:00.000Z";
const TIMELINE_FACT_KEYS = ["harnessEventType", "toolStatus", "toolExitCode", "contextKind"];
const receipt = {
  tryIndex: 0,
  attemptId: "a01",
  carrier: "native",
  cause: "pool_exhausted",
  from: { runId: "run-p", attemptId: "a01", profileId: "claude-a" },
  to: { profileId: "claude-a" },
  workspace: "same_root",
  memory: "full",
  instructions: "as_sent",
  reingestedTokens: 1200,
  observedModel: "claude-opus-5-5",
  modelMismatch: false,
  identityCheck: "matched_before_effects",
  inputDelivery: "confirmed",
};

function run(id: string) {
  const runDir = mkdtempSync(join(tmpdir(), "claudexor-event-facts-"));
  roots.push(runDir);
  for (const dir of ["context", "final", "arbitration", "reviews"]) mkdirSync(join(runDir, dir));
  const record: DaemonRunRecord = {
    id: `job-${id}`,
    runId: `run-${id}`,
    taskId: `task-${id}`,
    state: "succeeded",
    runDir,
    params: { mode: "ask", scope: { kind: "project", root: runDir }, prompt: "facts" },
  };
  const write = (rel: string, value: unknown) =>
    writeFileSync(join(runDir, rel), typeof value === "string" ? value : stringifyYaml(value));
  const task = (maxUsd: number) =>
    write(
      "context/task.yaml",
      TaskContract.parse({
        schema_version: SCHEMA_VERSION,
        task_id: record.taskId,
        created_at: at,
        repo: { root: runDir, base_ref: "HEAD" },
        mode: { kind: "ask" },
        user_intent: { raw: "facts" },
        tests: { commands: [] },
        budget: { paid_budget: { kind: "finite", maxUsd } },
      }),
    );
  const telemetry = (input_tokens: number) =>
    write(
      "final/telemetry.yaml",
      RunTelemetry.parse({
        schema_version: SCHEMA_VERSION,
        run_id: record.runId,
        task_id: record.taskId,
        mode: "ask",
        requested_access: "external_sandbox_full",
        effective_access: "external_sandbox_full",
        external_context_policy: "auto",
        effective_web_mode: "auto",
        web: {
          required: false,
          policy: "auto",
          effective_mode: "auto",
          attempted: false,
          satisfied: false,
          status: "none",
          tool: null,
          target: null,
          error_summary: null,
        },
        usage_totals: { input_tokens, output_tokens: 5 },
        generated_at: at,
      }),
    );
  const winner = (attempt: string) =>
    write(
      "arbitration/decision.yaml",
      DecisionRecord.parse({ winner: attempt, facts: makeOutcomeFacts("succeeded") }),
    );
  const outcome = {
    lifecycle: "succeeded" as const,
    noChanges: true,
    checks: "not_configured" as const,
    review: "not_run" as const,
    review_requested: false,
    reason: null,
  };
  write(
    "final/run_facts.yaml",
    validateRunFactsInvariants({
      schema_version: SCHEMA_VERSION,
      run_id: record.runId,
      task_id: record.taskId,
      mode: "ask",
      outcome,
      deliverable: {
        present: true,
        kind: "answer",
        path: "final/answer.md",
        producer_attempt_id: "a01",
      },
      presentation: { state: "ready", primary: { kind: "answer", path: "final/answer.md" } },
      participants: {
        planners: 0,
        attempts: [
          {
            attempt_id: "a01",
            harness_id: "codex",
            role: "candidate",
            deliverable_present: true,
            status: "success",
          },
        ],
      },
      gates: { configured: false, required: 0, total: 0, executed: false, state: "not_configured" },
      review: { state: "not_run", blockers: 0, blocker_ids: [] },
      apply: { eligibility: null, operator_decision_present: false },
      required_actions: requiredActionsFor(outcome, false),
      generated_at: at,
    }),
  );
  task(10);
  telemetry(100);
  winner("a01");
  write("final/answer.md", "Answer one.\n");
  let seq = 0;
  const line = (type: string, payload: Record<string, unknown>, end = "\n") =>
    `${JSON.stringify({ seq: ++seq, ts: at, run_id: record.runId, type, payload })}${end}`;
  const deltas = (count: number) =>
    Array.from({ length: count }, () =>
      line("harness.event", {
        harness_id: "codex",
        attempt_id: "a01",
        type: "message",
        text: `d${seq}`,
        payload: { delta: true },
      }),
    ).join("");
  const plan = (attempt: string, title: string, end?: string) =>
    line(
      "plan.progress",
      { attempt_id: attempt, items: [{ id: "p", title, status: "in_progress" }] },
      end,
    );
  const path = join(runDir, "events.jsonl");
  return {
    record,
    runDir,
    path,
    write,
    task,
    telemetry,
    winner,
    line,
    deltas,
    plan,
    reset: () => (seq = 0),
  };
}

/**
 * The worker's detail job keeps folded facts; a projection outside any scope folds
 * afresh. Each reader is compared with the fresh fold as that same reader reads it:
 * with every opt-in every recorded fact, by default the released shape. Equivalent
 * requests stay byte-identical in both lanes, and the projection itself gives an
 * ordinary reader no harness row facts.
 */
async function bothLanes(record: DaemonRunRecord): Promise<ControlRunDetail> {
  const keptAs = async (optIn: boolean) =>
    (await projectBulkJob(
      {
        kind: "detail",
        input: {
          record,
          cursor: 7,
          pending: [],
          operator: null,
          children: [],
          ...(optIn
            ? { runDeadlineFacts: true, routeReceipt: true, includeTimelineFacts: true }
            : {}),
        },
      },
      async () => null,
    )) as string;
  // The opted-in read goes first, so the incremental fold after each append is the
  // one compared with every recorded fact; the default read then reuses that fold.
  const kept = await keptAs(true);
  const fresh = detailFor(record, [], 7, null, [], { includeTimelineFacts: true });
  expect(kept).toBe(JSON.stringify(fresh));
  const released = await keptAs(false);
  const ordinary = detailFor(record, [], 7);
  expect(released).toBe(JSON.stringify(detailForReader(ordinary, false)));
  // The same rows, each without the opted-in facts.
  expect(ordinary.timeline).toEqual(
    fresh.timeline.map((row) => {
      const earlier: Record<string, unknown> = { ...row };
      for (const key of TIMELINE_FACT_KEYS) delete earlier[key];
      return earlier;
    }),
  );
  return ControlRunDetail.parse(JSON.parse(kept));
}

describe("folded run event facts at the detail job", () => {
  it("equals a fresh complete fold across appends, pending/torn lines, winners, artifacts and replacement", async () => {
    const r = run("eq");
    const buffered = () =>
      r.line("harness.event", {
        harness_id: "cursor",
        type: "message",
        text: "b",
        payload: { buffered: true },
      });
    writeFileSync(
      r.path,
      r.plan("a01", "A one") +
        r.plan("a02", "B one") +
        // Legacy ledger: estimated exact zero with a positive valuation.
        r.line("budget.cash", { cash_spend_usd: 0, estimated: true, valuation_usd: 0.5 }) +
        r.line("run.continuity", { harness_id: "claude", receipt }) +
        r.line("budget.observation", { kind: "spend", usd: 0.25, estimated: true }) +
        r.line("harness.event", { harness_id: "codex", type: "usage", usage: { cost_usd: 0.1 } }) +
        r.deltas(600) +
        buffered() +
        buffered(),
    );
    let d = await bothLanes(r.record);
    expect(d.timeline[0]?.title).toBe("106 earlier event(s) omitted from this projection");
    expect(d.timeline.map((row) => row.harnessEventType)).toContain("message");
    expect(d.budget).toMatchObject({
      spendUsd: 0,
      estimated: false,
      valuationUsd: 0.5,
      valuationKnowledge: "estimated",
      remainingUsd: 10,
      evidence: "complete",
    });
    expect(d.planProgress?.items[0]?.title).toBe("A one");
    expect(d.summary.continuity).toHaveLength(1);
    const runsAfterFirst = retainedRunEventFactsForTests().runs;
    expect(runsAfterFirst).toBeGreaterThan(0);

    // Unchanged log, then a component-aware ledger receipt appended.
    expect(await bothLanes(r.record)).toEqual(d);
    appendFileSync(
      r.path,
      r.line("budget.cash", {
        cash_spend_usd: 1.5,
        estimated: false,
        cash_knowledge: "exact",
        controllable_cash_knowledge: "exact",
        valuation_usd: 2,
        valuation_knowledge: "exact",
      }) + r.deltas(10),
    );
    d = await bothLanes(r.record);
    expect(d.budget).toMatchObject({
      spendUsd: 1.5,
      estimated: false,
      cashKnowledge: "exact",
      valuationUsd: 2,
      valuationKnowledge: "exact",
      remainingUsd: 8.5,
    });

    // A final record without its newline counts now, and exactly once later.
    appendFileSync(r.path, r.plan("a01", "A two", ""));
    d = await bothLanes(r.record);
    expect(d.planProgress?.items[0]?.title).toBe("A two");
    const pendingRows = d.timeline.length;
    appendFileSync(r.path, `\n${r.deltas(1)}`);
    d = await bothLanes(r.record);
    expect(d.planProgress?.items[0]?.title).toBe("A two");
    expect(d.timeline.length).toBe(pendingRows);
    expect(d.timeline[0]?.title).toBe("119 earlier event(s) omitted from this projection");

    // A torn last line is disclosed for this answer only.
    appendFileSync(r.path, '{"seq":');
    d = await bothLanes(r.record);
    expect(d.timeline[0]?.type).toBe("timeline.evidence_incomplete");
    expect(d.budget.evidence).toBe("incomplete");
    appendFileSync(r.path, `${9_999},"type":"harness.event","payload":{}}\n`);
    d = await bothLanes(r.record);
    expect(d.timeline[0]?.type).toBe("timeline.truncated");
    expect(d.budget.evidence).toBe("complete");

    // Corrupt complete lines stay counted.
    appendFileSync(r.path, "{oops\n[1,2]\n" + r.deltas(1));
    d = await bothLanes(r.record);
    expect(d.timeline[0]?.title).toBe("2 malformed run event line(s) omitted from this projection");

    // Unchanged log, changed winner and artifacts: all read fresh.
    r.winner("a02");
    r.telemetry(999);
    r.task(20);
    r.write("final/answer.md", "Answer two.\n");
    r.write("reviews/r1.yaml", {
      findings: [
        {
          id: "f1",
          severity: "FIX_FIRST",
          category: "correctness",
          claim: "c",
          reviewer: { harness_id: "codex" },
        },
      ],
    });
    d = await bothLanes(r.record);
    expect(d.planProgress?.items[0]?.title).toBe("B one");
    expect(d.summary.inputTokens).toBe(999);
    expect(d.budget.remainingUsd).toBe(18.5);
    expect(d.primaryOutput?.text).toBe("Answer two.\n");
    expect(d.reviewFindings.map((f) => f.id)).toEqual(["f1"]);

    // Truncated in place, then rewritten longer in place, then replaced.
    r.reset();
    writeFileSync(r.path, r.plan("a02", "T") + r.line("budget.cash", { cash_spend_usd: 3 }));
    d = await bothLanes(r.record);
    expect(d.budget.spendUsd).toBe(3);
    expect(d.planProgress?.items[0]?.title).toBe("T");
    expect(d.summary.continuity).toEqual([]);
    r.reset();
    writeFileSync(r.path, r.line("budget.cash", { cash_spend_usd: 4 }) + r.deltas(50));
    d = await bothLanes(r.record);
    expect(d.budget.spendUsd).toBe(4);
    expect(d.planProgress).toBeNull();
    r.reset();
    writeFileSync(`${r.path}.next`, r.line("budget.cash", { cash_spend_usd: 5 }) + r.deltas(5));
    renameSync(`${r.path}.next`, r.path);
    d = await bothLanes(r.record);
    expect(d.budget.spendUsd).toBe(5);

    // Absent, then present again.
    unlinkSync(r.path);
    d = await bothLanes(r.record);
    expect(d.timeline).toEqual([]);
    expect(d.budget.spendUsd).toBeNull();
    r.reset();
    writeFileSync(r.path, r.line("budget.cash", { cash_spend_usd: 6 }));
    expect((await bothLanes(r.record)).budget.spendUsd).toBe(6);
  });

  describe("a reported zero is evidence, never an exact total before settlement (#171)", () => {
    type Fixture = ReturnType<typeof run>;
    /** One lane spend row for a reported zero of the given meaning. */
    const zeroRow = (r: Fixture, attempt: string, amountKind: string, estimated = false) =>
      r.line("budget.observation", {
        harness_id: "raw-api",
        attempt_id: attempt,
        kind: "spend",
        usd: 0,
        estimated,
        amount_kind: amountKind,
      });
    /** The usage event the row discloses, journaled just before it. */
    const usageZero = (r: Fixture, attempt: string) =>
      r.line("harness.event", {
        harness_id: "raw-api",
        attempt_id: attempt,
        type: "usage",
        usage: { cost_usd: 0 },
      });
    const settle = (r: Fixture, cash: "exact" | "unknown", valuation: "exact" | "unknown") =>
      r.line("budget.cash", {
        cash_spend_usd: 0,
        valuation_usd: 0,
        estimated: cash !== "exact",
        valuation_knowledge: valuation,
        cash_knowledge: cash,
        controllable_cash_knowledge: cash,
      });
    /** Reported cash zeros alone: an estimate with its derived headroom. */
    const ESTIMATE = {
      cashKnowledge: "estimated",
      spendUsd: 0,
      estimated: true,
      remainingUsd: 10,
      valuationUsd: null,
      valuationKnowledge: "unknown",
    };
    /** Any other zero: what cash the work took was not reported. */
    const UNKNOWN = { ...ESTIMATE, cashKnowledge: "unknown", spendUsd: null, remainingUsd: null };

    it.each([
      [
        "an unknown zero, then a valuation zero",
        [
          ["a01", "unknown"],
          ["a01", "valuation"],
        ],
      ],
      [
        "a valuation zero, then an unknown zero",
        [
          ["a01", "valuation"],
          ["a01", "unknown"],
        ],
      ],
      [
        "two attempts' zeros",
        [
          ["a01", "cash"],
          ["a02", "valuation"],
        ],
      ],
    ] as const)("%s reads by its own meaning after every append", async (name, rows) => {
      const r = run(`estimate-${name.replace(/[^a-z0-9]+/g, "-")}`);
      writeFileSync(r.path, "");
      for (const [attempt, kind] of rows) {
        appendFileSync(r.path, usageZero(r, attempt) + zeroRow(r, attempt, kind));
        const detail = await bothLanes(r.record);
        expect(detail.budget).toMatchObject(kind === "cash" ? ESTIMATE : UNKNOWN);
      }
    });

    it("then reads a clean settlement's exact $0 cash and valuation, which a later zero leaves alone", async () => {
      const r = run("clean-zero");
      writeFileSync(r.path, usageZero(r, "a01") + zeroRow(r, "a01", "valuation"));
      expect((await bothLanes(r.record)).budget).toMatchObject(UNKNOWN);

      appendFileSync(r.path, settle(r, "exact", "exact"));
      const settled = {
        cashKnowledge: "exact",
        spendUsd: 0,
        estimated: false,
        remainingUsd: 10,
        valuationUsd: 0,
        valuationKnowledge: "exact",
      };
      expect((await bothLanes(r.record)).budget).toMatchObject(settled);

      // After a settlement the ledger's latest disclosure governs, as before #171.
      appendFileSync(r.path, usageZero(r, "a02") + zeroRow(r, "a02", "cash"));
      expect((await bothLanes(r.record)).budget).toMatchObject(settled);
    });

    it("then reads a settlement that found an unpriced try as unknown", async () => {
      const r = run("unknown-zero");
      writeFileSync(r.path, usageZero(r, "a01") + zeroRow(r, "a01", "cash"));
      expect((await bothLanes(r.record)).budget).toMatchObject(ESTIMATE);

      appendFileSync(r.path, settle(r, "unknown", "unknown"));
      expect((await bothLanes(r.record)).budget).toMatchObject({
        cashKnowledge: "unknown",
        spendUsd: null,
        estimated: true,
        remainingUsd: null,
        valuationUsd: null,
        valuationKnowledge: "unknown",
      });
    });
  });

  describe("amounts read by their origin until they settle", () => {
    type Fixture = ReturnType<typeof run>;
    type Amount = { usd: number; basis?: string; route?: string; attempt?: string };
    /** A run its daemon stopped writing: events, and no decision, telemetry or facts. */
    const unfinished = (id: string, state = "interrupted") => {
      const r = run(id);
      r.record.state = state as DaemonRunRecord["state"];
      for (const rel of ["final", "arbitration"]) {
        rmSync(join(r.runDir, rel), { recursive: true });
        mkdirSync(join(r.runDir, rel));
      }
      return r;
    };
    const started = (r: Fixture, attempt = "a01") =>
      r.line("harness.started", { harness_id: "fixture", attempt_id: attempt });
    /** A usage event as the lane journals it, before its spend row. */
    const used = (r: Fixture, { usd, basis, route, attempt = "a01" }: Amount) =>
      r.line("harness.event", {
        harness_id: "fixture",
        attempt_id: attempt,
        type: "usage",
        ...(route ? { credential_route: route } : {}),
        usage: {
          cost_usd: usd,
          ...(basis ? { cost_basis: { kind: basis, source: "fixture" } } : {}),
        },
      });
    const row = (r: Fixture, { usd, basis, attempt = "a01" }: Amount) =>
      r.line("budget.observation", {
        harness_id: "fixture",
        attempt_id: attempt,
        kind: "spend",
        usd,
        estimated: false,
        ...(basis ? { amount_kind: basis } : {}),
      });
    /** The panel's aggregate names the attempt it reviewed and its own harness. */
    const panelRow = (r: Fixture, cash_usd: number, attempt: string) =>
      r.line("budget.observation", {
        harness_id: "review-panel",
        attempt_id: attempt,
        kind: "spend",
        usd: cash_usd,
        cash_usd,
        valuation_usd: 0,
        unknown_usd: 0,
        estimated: false,
      });
    const settled = (r: Fixture, usd: number, valuation = 0) =>
      r.line("budget.cash", {
        cash_spend_usd: usd,
        valuation_usd: valuation,
        estimated: false,
        valuation_knowledge: "exact",
        cash_knowledge: "exact",
        controllable_cash_knowledge: "exact",
      });
    /** Append one line at a time, so every prefix is compared with a fresh fold. */
    const details = async (r: Fixture, lines: string[]) => {
      writeFileSync(r.path, "");
      const read: ControlRunDetail[] = [];
      for (const line of lines) {
        appendFileSync(r.path, line);
        const detail = await bothLanes(r.record);
        expect(detail.summary.spendUsd).toBe(detail.budget.spendUsd);
        expect(detail.summary.spendEstimated).toBe(detail.budget.estimated);
        read.push(detail);
      }
      return read;
    };
    const readings = async (r: Fixture, lines: string[]) =>
      (await details(r, lines)).map((detail) => detail.budget);
    const last = async (r: Fixture, lines: string[]) => (await details(r, lines)).at(-1)!;
    const unknown = (valuationUsd: number | null) => ({
      cashKnowledge: "unknown",
      spendUsd: null,
      controllableSpendUsd: null,
      remainingUsd: null,
      estimated: true,
      source: "events",
      valuationUsd,
      valuationKnowledge: valuationUsd === null ? "unknown" : "estimated",
    });
    const cash = (usd: number) => ({
      cashKnowledge: "estimated",
      spendUsd: usd,
      controllableSpendUsd: usd,
      remainingUsd: 10 - usd,
      estimated: true,
      source: "events",
      valuationUsd: null,
      valuationKnowledge: "unknown",
    });
    const exact = (usd: number, valuationUsd = 0) => ({
      cashKnowledge: "exact",
      spendUsd: usd,
      controllableSpendUsd: usd,
      remainingUsd: 10 - usd,
      estimated: false,
      valuationUsd,
      valuationKnowledge: "exact",
    });
    /** One attempt's disclosure; an omitted component was not reported. */
    const spent = (
      attemptId: string,
      amounts?: { cash?: number; valuation?: number; unknown?: number },
    ) => ({
      attemptId,
      harnessId: "fixture",
      ...(amounts
        ? {
            usageCost: {
              cashUsd: amounts.cash ?? 0,
              valuationUsd: amounts.valuation ?? 0,
              unknownUsd: amounts.unknown ?? 0,
              cashKnowledge: amounts.cash === undefined ? "unknown" : "estimated",
              valuationKnowledge:
                amounts.valuation === undefined || amounts.unknown !== undefined
                  ? "unknown"
                  : "estimated",
            },
          }
        : {}),
    });
    const LIST = { basis: "valuation" };
    const PAID = { basis: "cash" };
    const UNCLEAR = { basis: "unknown" };

    describe.each(["with its row", "cut before its row"])("an interrupted amount %s", (ending) => {
      const mirrored = ending === "with its row";
      it.each([
        ["valuation 5", [{ usd: 5, ...LIST }], unknown(5), { valuation: 5 }],
        ["cash 2", [{ usd: 2, ...PAID }], cash(2), { cash: 2 }],
        ["cash 0", [{ usd: 0, ...PAID }], cash(0), { cash: 0 }],
        [
          "cash 0.25 and valuation 0.5",
          [
            { usd: 0.25, ...PAID },
            { usd: 0.5, ...LIST },
          ],
          unknown(0.5),
          { cash: 0.25, valuation: 0.5 },
        ],
        [
          "cash 0.25 and unknown 0.5",
          [
            { usd: 0.25, ...PAID },
            { usd: 0.5, ...UNCLEAR },
          ],
          unknown(null),
          { cash: 0.25, unknown: 0.5 },
        ],
        [
          "valuation 0.25 and unknown 0.5",
          [
            { usd: 0.25, ...LIST },
            { usd: 0.5, ...UNCLEAR },
          ],
          unknown(null),
          { valuation: 0.25, unknown: 0.5 },
        ],
        ["unknown 0.5 only", [{ usd: 0.5, ...UNCLEAR }], unknown(null), { unknown: 0.5 }],
        [
          "a vendor login's 0.5 without a basis",
          [{ usd: 0.5, route: "vendor_native" }],
          unknown(null),
          { unknown: 0.5 },
        ],
        [
          "an API key's 0.5 without a basis",
          [{ usd: 0.5, route: "managed_api_key" }],
          cash(0.5),
          { cash: 0.5 },
        ],
      ] as [string, Amount[], object, Parameters<typeof spent>[1]][])(
        "%s",
        async (name, amounts, budget, usage) => {
          const r = unfinished(`${ending}-${name}`.replace(/[^a-z0-9]+/g, "-"));
          const lines = [started(r)];
          amounts.forEach((amount, index) => {
            lines.push(used(r, amount));
            if (mirrored || index < amounts.length - 1) lines.push(row(r, amount));
          });
          lines.push(started(r, "a02"));
          const detail = await last(r, lines);
          expect(detail.budget).toMatchObject(budget);
          expect(detail.attemptExecution).toEqual([spent("a01", usage), spent("a02")]);
        },
      );

      it("amounts of no recorded meaning keep the old estimate and disclose no attempt", async () => {
        const r = unfinished(`no-origin-${mirrored}`);
        const amount = { usd: 0.25 };
        const detail = await last(r, [
          started(r),
          used(r, amount),
          ...(mirrored ? [row(r, amount)] : []),
        ]);
        expect(detail.budget).toMatchObject({
          spendUsd: 0.25,
          remainingUsd: 9.75,
          estimated: true,
          valuationUsd: mirrored ? 0.25 : null,
        });
        expect(detail.budget.cashKnowledge).toBeUndefined();
        expect(detail.attemptExecution).toBeUndefined();
      });

      it("one of no recorded meaning beside a paid one counts as unknown", async () => {
        const r = unfinished(`no-origin-beside-${mirrored}`);
        const other = { usd: 0.5, attempt: "a02" };
        const detail = await last(r, [
          started(r),
          used(r, { usd: 0.25, ...PAID }),
          row(r, { usd: 0.25, ...PAID }),
          started(r, "a02"),
          used(r, other),
          ...(mirrored ? [row(r, other)] : []),
        ]);
        expect(detail.budget).toMatchObject(unknown(null));
        expect(detail.attemptExecution).toEqual([
          spent("a01", { cash: 0.25 }),
          spent("a02", { unknown: 0.5 }),
        ]);
      });
    });

    it("counts each amount once around its row, per attempt, whatever the order", async () => {
      const r = unfinished("interleaved");
      const read = await details(r, [
        used(r, { usd: 0.25, attempt: "a01", ...LIST }),
        used(r, { usd: 0.25, attempt: "a02", ...LIST }),
        row(r, { usd: 0.25, attempt: "a02", ...LIST }),
        row(r, { usd: 0.25, attempt: "a01", ...LIST }),
        // The same amount again in one attempt is a second amount.
        used(r, { usd: 0.25, attempt: "a01", ...LIST }),
      ]);
      expect(read.map(({ budget }) => budget.valuationUsd)).toEqual([0.25, 0.5, 0.5, 0.5, 0.75]);
      expect(read.at(-1)!.attemptExecution).toEqual([
        spent("a01", { valuation: 0.5 }),
        spent("a02", { valuation: 0.25 }),
      ]);
    });

    it("gives an older row without a kind the meaning of its usage event", async () => {
      const r = unfinished("untyped-row");
      const vendor = { usd: 0.5, route: "vendor_native" };
      const read = await readings(r, [
        used(r, { usd: 0.25, ...LIST }),
        row(r, { usd: 0.25 }),
        // A row that names the meaning adds what its event did not carry.
        used(r, vendor),
        row(r, { ...vendor, ...LIST }),
        used(r, vendor),
        row(r, vendor),
      ]);
      expect(read).toMatchObject(
        [0.25, 0.25, null, 0.75, null, null].map((valuation) => unknown(valuation)),
      );
    });

    it.each([
      ["a paid amount of the next attempt", { usd: 2, ...PAID }],
      ["one of unknown meaning", { usd: 2, ...UNCLEAR }],
      ["a list price", { usd: 2, ...LIST }],
    ])("the last settlement stays in charge beside %s", async (name, amount) => {
      // The settled valuation and cash include Delegate children the events never state.
      for (const [usd, valuation] of [
        [0, 10],
        [2, 0],
      ] as const) {
        const r = unfinished(`after-settlement-${usd}-${name.replace(/[^a-z]+/g, "-")}`);
        const next = { ...amount, attempt: "a02" };
        const read = await details(r, [
          started(r),
          settled(r, usd, valuation),
          started(r, "a02"),
          used(r, next),
          row(r, next),
          panelRow(r, 3, "a02"),
        ]);
        for (const detail of read.slice(1)) {
          expect(detail.budget).toMatchObject(exact(usd, valuation));
          expect(detail.attemptExecution).toBeUndefined();
        }
      }
    });

    it("a live run discloses no attempt from its events", async () => {
      const r = unfinished("live", "running");
      const read = await details(r, [started(r), used(r, { usd: 2, ...PAID })]);
      expect(read.at(-1)!.budget).toMatchObject(cash(2));
      for (const detail of read) expect(detail.attemptExecution).toBeUndefined();
    });

    it("leaves a decision's amount and any telemetry file in charge", async () => {
      const r = unfinished("accounted");
      const log = [started(r), used(r, { usd: 2, ...PAID })];
      r.write("final/telemetry.yaml", "attempts: [\n");
      expect((await last(r, log)).attemptExecution).toBeUndefined();
      r.telemetry(1);
      expect((await bothLanes(r.record)).attemptExecution).toEqual([]);
      unlinkSync(join(r.runDir, "final/telemetry.yaml"));
      expect((await bothLanes(r.record)).attemptExecution).toEqual([spent("a01", { cash: 2 })]);
      r.write(
        "arbitration/decision.yaml",
        DecisionRecord.parse({
          winner: "a01",
          facts: makeOutcomeFacts("succeeded"),
          budget_summary: { spend_usd: 0, controllable_cash_usd: 0 },
        }),
      );
      const decided = await bothLanes(r.record);
      expect(decided.budget).toMatchObject({ spendUsd: 0, source: "decision" });
      expect(decided.attemptExecution).toBeUndefined();
    });

    it.skipIf(process.platform === "win32")(
      "rebuilds attempts only where telemetry is absent, not where its link is refused",
      async () => {
        const r = unfinished("telemetry-link");
        const telemetry = join(r.runDir, "final/telemetry.yaml");
        const target = join(r.runDir, "target.yaml");
        r.telemetry(1);
        renameSync(telemetry, target);
        const log = [started(r), used(r, { usd: 2, ...PAID })];
        const rebuilt = [spent("a01", { cash: 2 })];
        expect((await last(r, log)).attemptExecution).toEqual(rebuilt);
        for (const to of [target, join(r.runDir, "missing.yaml")]) {
          symlinkSync(to, telemetry);
          expect((await bothLanes(r.record)).attemptExecution).toBeUndefined();
          unlinkSync(telemetry);
        }
        expect((await bothLanes(r.record)).attemptExecution).toEqual(rebuilt);
      },
    );

    it("never gives a review panel's cash to an attempt", async () => {
      const r = unfinished("panel-unsettled");
      const detail = await last(r, [
        started(r),
        used(r, { usd: 1, ...PAID }),
        row(r, { usd: 1, ...PAID }),
        panelRow(r, 2, "a01"),
      ]);
      expect(detail.budget).toMatchObject(cash(3));
      expect(detail.attemptExecution).toEqual([spent("a01", { cash: 1 })]);
    });

    it("does not take a row of another meaning for the same amount's mirror", async () => {
      const r = unfinished("other-kind");
      const read = await details(r, [
        started(r),
        used(r, { usd: 0.25, ...LIST }),
        row(r, { usd: 0.25, ...PAID }),
        row(r, { usd: 0.25, ...LIST }),
      ]);
      expect(read.map(({ budget }) => budget)).toMatchObject([
        { spendUsd: null },
        ...Array(3).fill(unknown(0.25)),
      ]);
      expect(read.at(-1)!.attemptExecution).toEqual([
        spent("a01", { cash: 0.25, valuation: 0.25 }),
      ]);
    });

    /** A harness event of any type, with or without a price of its own. */
    const frame = (r: Fixture, type: string, more: Record<string, unknown> = {}) =>
      r.line("harness.event", { harness_id: "fixture", attempt_id: "a01", type, ...more });
    const KEY = { credential_route: "managed_api_key" };
    const LOGIN = { credential_route: "vendor_native" };
    const switchedTo = (r: Fixture, to_auth_mode: string) =>
      frame(r, "message", { payload: { auth_switched: true, to_auth_mode } });

    it.each([
      ["cut before the second row", true],
      ["cut before any row", false],
    ])("carries the API-key route an ACP attempt declares at its start: %s", async (_, withRow) => {
      // The ACP adapter names its route once, then sends bare cumulative-cost deltas.
      const r = unfinished(`acp-${withRow}`);
      const delta = { usd: 0.25 };
      const detail = await last(r, [
        started(r),
        frame(r, "started", KEY),
        used(r, delta),
        ...(withRow ? [row(r, { ...delta, ...PAID })] : []),
        used(r, delta),
      ]);
      expect(detail.budget).toMatchObject(cash(0.5));
      expect(detail.attemptExecution).toEqual([spent("a01", { cash: 0.5 })]);
    });

    it.each([
      ["a login's try", (r: Fixture) => [frame(r, "started", LOGIN)]],
      ["a try that names no route", (r: Fixture) => [frame(r, "started")]],
      ["an auth switch to the login", (r: Fixture) => [switchedTo(r, "subscription")]],
    ])("drops the API key's route at %s", async (name, next) => {
      const r = unfinished(`route-${name.replace(/[^a-z]+/g, "-")}`);
      const read = await details(r, [
        started(r),
        frame(r, "started", KEY),
        used(r, { usd: 0.25 }),
        ...next(r),
        used(r, { usd: 0.5 }),
      ]);
      expect(read[2]!.budget).toMatchObject(cash(0.25));
      expect(read.at(-1)!.budget).toMatchObject(unknown(null));
      expect(read.at(-1)!.attemptExecution).toEqual([spent("a01", { cash: 0.25, unknown: 0.5 })]);
    });

    it("lets a stated basis and an amount's own route outrank the carried one", async () => {
      const r = unfinished("route-outranked");
      const read = await readings(r, [
        started(r),
        frame(r, "started", LOGIN),
        used(r, { usd: 1, route: "managed_api_key" }),
        used(r, { usd: 2, ...PAID }),
        // Another attempt has a route of its own.
        used(r, { usd: 3, attempt: "a02", route: "managed_api_key" }),
        switchedTo(r, "api_key"),
        used(r, { usd: 1 }),
        used(r, { usd: 5, ...LIST }),
      ]);
      expect(read.slice(4)).toMatchObject([cash(6), cash(6), cash(7), unknown(5)]);
    });

    it("counts a price on any event once, as the settlement does", async () => {
      const r = unfinished("price-elsewhere");
      const paid = { cost_basis: { kind: "cash", source: "fixture" } };
      const elsewhere = frame(r, "completed", { usage: { cost_usd: 3, ...paid } });
      const read = await details(r, [
        started(r),
        elsewhere,
        used(r, { usd: 2, ...PAID }),
        elsewhere,
        row(r, { usd: 2, ...PAID }),
      ]);
      expect(read.slice(1).map(({ budget }) => budget)).toMatchObject([
        cash(3),
        cash(5),
        cash(8),
        cash(8),
      ]);
      expect(read.at(-1)!.attemptExecution).toEqual([spent("a01", { cash: 8 })]);

      // The only charge of a log without origins keeps its old estimate.
      const old = unfinished("price-elsewhere-old");
      const { budget } = await last(old, [
        started(old),
        frame(old, "completed", { usage: { cost_usd: 9 } }),
      ]);
      expect(budget).toMatchObject({ spendUsd: 9, remainingUsd: 1, estimated: true });
      expect(budget.cashKnowledge).toBeUndefined();
    });

    it("ignores an amount the settlement would refuse", async () => {
      const r = unfinished("negative");
      const read = await readings(r, [
        started(r),
        used(r, { usd: 2, ...PAID }),
        used(r, { usd: -1, ...PAID }),
        row(r, { usd: -1, ...PAID }),
      ]);
      expect(read.slice(1)).toMatchObject([cash(2), cash(2), cash(2)]);
    });

    describe("in a thread's bounded history", () => {
      const history = (r: Fixture) =>
        projectHistoryRun(r.record, {
          waitingOnUser: false,
          asyncQuestionsOnly: false,
          operator: null,
          childRunIds: [],
        }).run;
      const list = { usd: 5, ...LIST };
      const paid = { usd: 2, ...PAID };
      const filler = (r: Fixture) =>
        frame(r, "message", { text: "x".repeat(1_000) }).repeat(
          Math.ceil(THREAD_HISTORY_EVENT_BYTES / 1_000),
        );

      it("reads a tail without a settlement as unknown and incomplete", async () => {
        const cases: [string, (r: Fixture) => [string, string]][] = [
          ["paid", (r) => [used(r, list) + row(r, list), used(r, paid) + row(r, paid)]],
          // An older engine's row names nothing; the frame that did is cut off.
          ["untyped", (r) => [used(r, list), row(r, { usd: 5 })]],
          ["silent", (r) => [used(r, paid) + row(r, paid), ""]],
        ];
        for (const [name, log] of cases) {
          const r = unfinished(`history-${name}`);
          const [early, late] = log(r);
          writeFileSync(r.path, started(r) + early + late);
          const complete = history(r);
          expect(complete.budget).toEqual((await bothLanes(r.record)).budget);
          expect(complete.budget.evidence).toBe("complete");

          writeFileSync(r.path, started(r) + early + filler(r) + late);
          const cut = history(r);
          expect(cut.budget).toMatchObject({ ...unknown(null), evidence: "incomplete" });
          expect(cut.spendUsd).toBeNull();
        }
      });

      it("reads a lone settlement the tail starts at, but not one it cuts into", () => {
        const r = unfinished("history-boundary");
        const settlement = settled(r, 0.25, 5);
        const message = frame(r, "message", { text: "" });
        const tail = (bytes: number) => {
          const pad = "x".repeat(bytes - Buffer.byteLength(settlement + message));
          return settlement + message.replace('"text":""', `"text":"${pad}"`);
        };
        writeFileSync(r.path, started(r) + used(r, list) + tail(THREAD_HISTORY_EVENT_BYTES));
        expect(history(r).budget).toMatchObject({ ...exact(0.25, 5), evidence: "complete" });

        writeFileSync(r.path, started(r) + used(r, list) + tail(THREAD_HISTORY_EVENT_BYTES + 1));
        expect(history(r).budget).toMatchObject({ ...unknown(null), evidence: "incomplete" });
      });

      it("keeps a settlement in the tail, or a decision, in charge", () => {
        const r = unfinished("history-settled");
        writeFileSync(r.path, started(r) + used(r, list) + filler(r) + settled(r, 0.25, 5));
        expect(history(r).budget).toMatchObject({ ...exact(0.25, 5), evidence: "complete" });

        writeFileSync(r.path, started(r) + used(r, list) + filler(r) + row(r, paid));
        r.write(
          "arbitration/decision.yaml",
          DecisionRecord.parse({
            winner: "a01",
            facts: makeOutcomeFacts("succeeded"),
            budget_summary: { spend_usd: 1, valuation_usd: 5, valuation_knowledge: "exact" },
          }),
        );
        expect(history(r).budget).toMatchObject({
          spendUsd: 1,
          remainingUsd: 9,
          valuationUsd: 5,
          source: "decision",
          evidence: "complete",
        });
      });
    });

    it("keeps every amount but a bounded record of usages that never get a row", async () => {
      const r = unfinished("rowless");
      const usage = used(r, { usd: 0.25, ...LIST });
      const kept: number[] = [];
      for (const count of [100, 1_000]) {
        writeFileSync(r.path, started(r) + usage.repeat(count));
        const { budget } = readRunEventFacts(r.record);
        expect(budgetValuation(budget).valuationUsd).toBe(count / 4);
        kept.push(JSON.stringify([...budget.latestUsage, ...budget.attempts]).length);
      }
      expect(kept[1]! - kept[0]!).toBeLessThan(10);
    });

    it("leaves an older settlement without knowledge in charge", async () => {
      const r = unfinished("legacy-cash");
      const read = await details(r, [
        started(r),
        used(r, { usd: 0.25 }),
        r.line("budget.cash", { cash_spend_usd: 0.25, estimated: false }),
        used(r, { usd: 0.5, ...LIST }),
      ]);
      for (const { budget, attemptExecution } of read.slice(2)) {
        expect(budget).toMatchObject({ spendUsd: 0.25, estimated: false, remainingUsd: 9.75 });
        expect(budget.cashKnowledge).toBeUndefined();
        expect(attemptExecution).toBeUndefined();
      }
    });

    describe("beside a decision", () => {
      const decided = (id: string, budget_summary: Record<string, unknown>) => {
        const r = run(id);
        r.write(
          "arbitration/decision.yaml",
          DecisionRecord.parse({
            winner: "a01",
            facts: makeOutcomeFacts("succeeded"),
            budget_summary,
          }),
        );
        return r;
      };

      it("a stated unknown total is unknown, whatever certainty the events carry", async () => {
        const r = decided("decision-unknown", { spend_usd: null, controllable_cash_usd: 0.5 });
        const read = await readings(r, [
          started(r),
          used(r, { usd: 0.25, ...PAID }),
          r.line("budget.cash", { cash_spend_usd: 0.25, estimated: false }),
          settled(r, 0.25),
        ]);
        for (const budget of read)
          expect(budget).toMatchObject({
            cashKnowledge: "unknown",
            spendUsd: null,
            controllableSpendUsd: 0.5,
            remainingUsd: 9.5,
            estimated: true,
            source: "decision",
          });
      });

      it("a stated unknown cap-governed part leaves neither a total nor a remainder", async () => {
        const r = decided("decision-all-unknown", { spend_usd: null, controllable_cash_usd: null });
        for (const budget of await readings(r, [started(r), settled(r, 0.25)]))
          expect(budget).toMatchObject({
            cashKnowledge: "unknown",
            spendUsd: null,
            controllableSpendUsd: null,
            remainingUsd: null,
            estimated: true,
            source: "decision",
          });
      });

      it("one from before the split states nothing by its null total", async () => {
        const r = decided("decision-old", { spend_usd: null });
        const [before, after] = await readings(r, [started(r), settled(r, 0.25)]);
        expect(before).toMatchObject({ spendUsd: null, estimated: false, source: "unknown" });
        expect(before!.cashKnowledge).toBeUndefined();
        expect(after).toMatchObject({ ...exact(0.25), source: "events" });
      });
    });
  });

  it("keeps nothing outside a projection and bounds what the worker keeps", async () => {
    const before = retainedRunEventFactsForTests();
    const outside = run("outside");
    writeFileSync(outside.path, outside.deltas(20));
    detailFor(outside.record, [], 0);
    expect(retainedRunEventFactsForTests()).toEqual(before);

    // A run whose kept rows exceed its share is answered by a full fold each time.
    const big = run("big");
    const text = "x".repeat(20_000);
    writeFileSync(
      big.path,
      Array.from({ length: 520 }, () =>
        big.line("harness.event", { harness_id: "codex", type: "message", text }),
      ).join(""),
    );
    await bothLanes(big.record);
    await bothLanes(big.record);
    expect(retainedRunEventFactsForTests().runs).toBe(before.runs);

    // More runs than the bound: the oldest are retired, answers stay exact.
    for (let i = 0; i < 40; i++) {
      const small = run(`small-${i}`);
      writeFileSync(small.path, small.line("budget.cash", { cash_spend_usd: i }));
      expect((await bothLanes(small.record)).budget.spendUsd).toBe(i);
    }
    const bounded = retainedRunEventFactsForTests();
    expect(bounded.runs).toBe(32);
    expect(bounded.bytes).toBeLessThanOrEqual(64 * 1024 * 1024);

    // The byte limit evicts before the entry limit. JSON whitespace charges
    // source bytes without retaining large strings in the parsed facts.
    const MiB = 1024 * 1024;
    const row = Buffer.from('{"type":"run.created"}'.padEnd(7 * MiB - 1) + "\n");
    for (let index = 0; index < 10; index++) {
      const runDir = mkdtempSync(join(tmpdir(), "cx-event-size-"));
      roots.push(runDir);
      writeFileSync(join(runDir, "events.jsonl"), row);
      inRunProjection(() => readRunEventFacts({ runDir }));
    }
    const full = retainedRunEventFactsForTests();
    expect(full.runs).toBe(9);
    expect(full.bytes).toBeGreaterThanOrEqual(63 * MiB);
    expect(full.bytes).toBeLessThanOrEqual(64 * MiB);
  });
});
