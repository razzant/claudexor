import { describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
  FINAL_MESSAGES_PATH,
  RunEvent,
  RunFacts,
  RunFailure,
  RunTelemetry,
  type CreditAdmission,
  type CredentialProfile,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import { limit, run, tempStoreRoot } from "./inrun-continuity.test-support.js";
import type { RunInput } from "./orchestrator.js";
import {
  THREAD,
  TURN,
  vendor,
  wire,
} from "../../harness-codex/src/test-support/usage-refusal-wire.js";

function spent(profileId: string, usedRatio = 1): QuotaAdmissionSnapshot {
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

const approval = (
  profile: CredentialProfile,
  model: string | null,
  fingerprint?: string | null,
): CreditAdmission | undefined =>
  profile.profile_id === "c" &&
  model === "m1" &&
  (fingerprint === undefined || fingerprint === "exact-owned-store")
    ? { client: "fixture", harnessId: "fake", profileId: "c", payerId: "payer-c" }
    : undefined;

const requiredRepair = {
  attempts: 2,
  paidBudget: { kind: "unlimited" as const },
  tests: [
    {
      program: process.execPath,
      args: [
        "-e",
        "process.exit(require('node:fs').readFileSync('repair-state.txt','utf8') === 'ready' ? 0 : 3)",
      ],
      envAllowlist: [],
    },
  ],
} satisfies Partial<RunInput>;

describe("native credit settlement recovery guidance", () => {
  it.each(["ask", "agent"] as const)("guides %s to inspect before a new request", async (mode) => {
    const answer = "Read this answer before considering a new request.";
    let paidSends = 0;
    const output = await run({
      mode,
      profiles: ["c"],
      snapshots: [spent("c")],
      pinned: "c",
      deps: { accountCredits: (profile, model, _config, key) => approval(profile, model, key) },
      input: { paidBudget: { kind: "finite", maxUsd: 1 } },
      *script({ spec, emit }) {
        (spec.extra["beforeAccountCreditSend"] as (fingerprint: string) => void)(
          "exact-owned-store",
        );
        paidSends += 1;
        yield emit({ type: "started" });
        yield emit({ type: "message", text: answer, final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(paidSends).toBe(1);
    expect(output.spawns.map(({ profile }) => profile)).toEqual(["c"]);
    expect(output.result.facts).toMatchObject({ lifecycle: "failed", reason: "cost_unverifiable" });
    const final = join(output.result.runDir, "final");
    expect(readFileSync(join(final, "retained-output.md"), "utf8")).toContain(answer);
    expect(parse(readFileSync(join(final, "failure.yaml"), "utf8"))).toMatchObject({
      category: "budget",
      code: null,
      nextActions: [
        "Inspect any retained output and artifacts from this run",
        "Check the provider's usage before deciding whether to start a new request",
      ],
    });
  });
});

describe("native credit settlement of produced plans", () => {
  it.each([
    { label: "solo Plan with unobserved debit", council: false, paid: true },
    { label: "Council with unobserved debit", council: true, paid: true },
    { label: "ordinary solo Plan", council: false, paid: false },
    { label: "ordinary Council", council: true, paid: false },
  ])("publishes only the outcome earned by $label", async ({ council, paid }) => {
    const text =
      "# Proposed plan\n\nUse the existing interface.\n\n## Open Questions\n- [text] Which variant?";
    const memberDraft = "# Draft from the available member";
    const intents: string[] = [];
    const output = await run({
      mode: "plan",
      capabilities: { plan: true },
      profiles: ["c"],
      snapshots: [spent("c", paid ? 1 : 0.25)],
      pinned: "c",
      ...(paid
        ? {
            deps: {
              accountCredits: (profile, model, _config, key) => approval(profile, model, key),
            },
          }
        : {}),
      input: { council, ...(council ? { n: 2 } : {}), paidBudget: { kind: "finite", maxUsd: 1 } },
      *script({ spec, emit }) {
        const admit = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string, confirmedModel: string) => void) | undefined;
        expect(Boolean(admit)).toBe(paid);
        if (admit) admit("exact-owned-store", "m1");
        else (spec.extra["markPhysicalDispatchStarted"] as () => void)();
        intents.push(spec.intent);
        yield emit({ type: "started" });
        yield emit({
          type: "message",
          text: council && spec.intent === "plan" ? memberDraft : text,
          final: true,
          payload: { final_source: "result" },
        });
        yield emit({ type: "completed" });
      },
    });
    // With only one available member, Council still runs a distinct draft and merge.
    expect(intents, output.result.summary).toEqual(council ? ["plan", "synthesize"] : ["plan"]);
    expect(output.spawns.map(({ profile, model }) => [profile, model])).toEqual(
      intents.map(() => ["c", "m1"]),
    );
    const root = output.result.runDir;
    const read = (path: string) => readFileSync(join(root, path), "utf8");
    const exists = (path: string) => existsSync(join(root, path));
    const terminal = output.events.filter(({ type }) =>
      ["run.completed", "run.blocked", "run.failed"].includes(type),
    );
    expect(terminal.map(({ type }) => type)).toEqual([paid ? "run.failed" : "run.completed"]);
    expect(output.result.facts).toMatchObject({
      lifecycle: paid ? "failed" : "succeeded",
      reason: paid ? "cost_unverifiable" : null,
      noChanges: true,
    });
    const facts = RunFacts.parse(parse(read("final/run_facts.yaml")));
    expect(facts.outcome).toEqual(output.result.facts);
    expect(facts.presentation).toEqual({
      state: paid ? "diagnostic" : "ready",
      primary: paid
        ? { kind: "report", path: "final/diagnostic-plan.md" }
        : { kind: "plan", path: "final/plan.md" },
    });
    expect(facts.deliverable.present).toBe(!paid);
    const telemetry = RunTelemetry.parse(parse(read("final/telemetry.yaml")));
    const attemptIds = council ? ["p01", "p02"] : ["p01"];
    expect(telemetry.final_attempt_id).toBe(attemptIds.at(-1));
    expect(telemetry.attempts.map(({ attempt_id }) => attempt_id)).toEqual(attemptIds);
    const credit = { client: "fixture", harness_id: "fake", profile_id: "c", payer_id: "payer-c" };
    expect(telemetry.attempts.map(({ credit_admissions }) => credit_admissions)).toEqual(
      attemptIds.map(() => (paid ? [credit] : undefined)),
    );
    for (const file of ["final/plan.md", "final/questions.json", "final/work_product.yaml"]) {
      expect(exists(file), file).toBe(!paid);
    }
    const questionEvents = output.events.filter(({ type }) => type === "plan.questions");
    expect(questionEvents).toHaveLength(paid ? 0 : 1);
    if (paid) {
      expect(facts.required_actions).toEqual([]);
      for (const attempt of telemetry.attempts) {
        expect(attempt.usage_cost?.cashKnowledge).toBe("unknown");
      }
      expect(read("final/diagnostic-plan.md")).toBe(`${text}\n`);
      expect(read("final/retained-output.md")).toContain(text);
      expect(terminal[0]?.payload).toMatchObject({
        facts: facts.outcome,
        phase: "budget",
        reason: "cost_unverifiable",
        final_messages: { path: FINAL_MESSAGES_PATH, state: "complete", count: attemptIds.length },
      });
      expect(
        read(FINAL_MESSAGES_PATH)
          .trimEnd()
          .split("\n")
          .slice(1)
          .map((row) => RunEvent.parse(JSON.parse(row)).payload["text"]),
      ).toEqual(council ? [memberDraft, text] : [text]);
      expect(RunFailure.parse(parse(read("final/failure.yaml")))).toMatchObject({
        phase: "budget",
        category: "budget",
        code: "cost_unverifiable",
        nextActions: [
          "Inspect any retained output and artifacts from this run",
          "Check the provider's usage before deciding whether to start a new request",
        ],
      });
    } else {
      expect(read("final/plan.md")).toBe(`${text}\n`);
      expect(exists("final/failure.yaml")).toBe(false);
      expect(questionEvents[0]?.payload).toMatchObject({
        readiness: "needs_answers",
        question_count: 1,
      });
      expect(exists("final/diagnostic-plan.md")).toBe(false);
    }
  });
});

describe("native credit synthesis re-admission", () => {
  it.each([
    {
      name: "a sibling regains included usage",
      recover: "b",
      pin: false,
      revoke: false,
      merge: "b",
    },
    {
      name: "the pinned account regains included usage",
      recover: "c",
      pin: true,
      revoke: false,
      merge: "c",
    },
    {
      name: "the grant is revoked with both accounts still spent",
      recover: null,
      pin: false,
      revoke: true,
      merge: null,
    },
    {
      name: "a sibling recovers but the exhausted pin's grant is revoked",
      recover: "b",
      pin: true,
      revoke: true,
      merge: null,
    },
  ])(
    "uses the selected Council harness and current funding when $name",
    async ({ recover, pin, revoke, merge }) => {
      const snapshots = [spent("b"), spent("c")];
      const writes: [string, string, string | null, boolean][] = [];
      let enabled = true;
      const output = await run({
        mode: "plan",
        capabilities: { plan: true },
        profiles: ["b", "c"],
        snapshots,
        ...(pin ? { pinned: "c" } : {}),
        deps: {
          accountCredits: (profile, model, _config, key) =>
            enabled && snapshots[1]!.constraints[0]!.used_ratio === 1
              ? approval(profile, model, key)
              : undefined,
        },
        input: { council: true, n: 2, paidBudget: { kind: "unlimited" } },
        *script({ profile, spec, emit }) {
          const admit = spec.extra["beforeAccountCreditSend"] as
            ((fingerprint: string, confirmedModel: string) => void) | undefined;
          if (admit) admit("exact-owned-store", "m1");
          else (spec.extra["markPhysicalDispatchStarted"] as () => void)();
          writes.push([spec.intent, profile, spec.model_hint, Boolean(admit)]);
          yield emit({ type: "started" });
          if (spec.intent === "plan") {
            if (recover) snapshots[recover === "b" ? 0 : 1] = spent(recover, 0.25);
            enabled = !revoke;
          } else {
            expect(spec.prompt).toContain("WORK-ORDER-7f3a");
            const draftPath = join(spec.input_file_dir!, "..", "council", "draft-fake.md");
            expect(spec.prompt).toContain(draftPath);
            expect(readFileSync(draftPath, "utf8")).toContain("# Original draft");
          }
          yield emit({
            type: "message",
            text: spec.intent === "plan" ? "# Original draft" : "# Merged plan",
            final: true,
            payload: { final_source: "result" },
          });
          yield emit({ type: "completed" });
        },
      });
      expect(writes, output.result.summary).toEqual([
        ["plan", "c", "m1", true],
        ...(merge ? [["synthesize", merge, "m1", false]] : []),
      ]);
      expect(output.spawns.map(({ profile }) => profile)).toEqual(merge ? ["c", merge] : ["c"]);
      expect(output.result.lifecycle).toBe(merge ? "succeeded" : "failed");
      expect(existsSync(join(output.result.runDir, "final", "plan.md"))).toBe(Boolean(merge));
      const receipt = RunTelemetry.parse(
        parse(readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8")),
      );
      expect(
        receipt.attempts
          .flatMap((attempt) => attempt.credit_admissions ?? [])
          .map((record) => record.profile_id),
      ).toEqual(["c"]);
    },
  );

  it.each(["Deep Scan", "Best-of"] as const)(
    "reselects included usage for %s synthesis after two paid attempts",
    async (strategy) => {
      const deepScan = strategy === "Deep Scan";
      const snapshots = [spent("b"), spent("c")];
      const writes: [string, string, string | null, boolean][] = [];
      const output = await run({
        mode: deepScan ? "ask" : "agent",
        capabilities: { synthesize: true },
        profiles: ["b", "c"],
        snapshots,
        deps: { accountCredits: (profile, model, _config, key) => approval(profile, model, key) },
        input: {
          ...(deepScan
            ? { deepScan: true }
            : { inPlace: false, synthesis: "always", review: true }),
          n: 2,
          paidBudget: { kind: "unlimited" },
        },
        *script({ profile, spec, emit }) {
          const admit = spec.extra["beforeAccountCreditSend"] as
            ((fingerprint: string, confirmedModel: string) => void) | undefined;
          if (admit) admit("exact-owned-store", "m1");
          else (spec.extra["markPhysicalDispatchStarted"] as () => void)();
          writes.push([spec.intent, profile, spec.model_hint, Boolean(admit)]);
          if (writes.length === 2) snapshots[0] = spent("b", 0.25);
          yield emit({ type: "started" });
          if (!deepScan) writeFileSync(join(spec.cwd, "README.md"), `fixture ${writes.length}\n`);
          yield emit({
            type: "message",
            text: spec.intent === "synthesize" ? "Merged scan evidence" : "Original scout report",
            final: true,
            payload: { final_source: "result" },
          });
          yield emit({ type: "completed" });
        },
      });
      expect(writes, output.result.summary).toEqual([
        [deepScan ? "audit" : "implement", "c", "m1", true],
        [deepScan ? "audit" : "implement", "c", "m1", true],
        ["synthesize", "b", "m1", false],
      ]);
      if (deepScan) {
        expect(output.result.lifecycle).toBe("succeeded");
        expect(readFileSync(join(output.result.runDir, "final", "report.md"), "utf8")).toContain(
          "Merged scan evidence",
        );
      }
    },
  );
});

describe("native continuation onto the last same-model paid tier", () => {
  it("lets an ordinary Ask use B even when A reports explicit denial at 90%, and still refuses A", async () => {
    const snapshots: QuotaAdmissionSnapshot[] = [
      { ...spent("a", 0.9), includedUsageDenied: true },
      spent("b", 0.25),
    ];
    const fixture = {
      mode: "ask" as const,
      profiles: ["a", "b"],
      snapshots,
      input: { paidBudget: { kind: "finite" as const, maxUsd: 0 } },
    };
    const healthy = await run({
      ...fixture,
      *script({ spec, emit }) {
        expect(spec.extra["beforeAccountCreditSend"]).toBeUndefined();
        yield emit({ type: "started" });
        yield emit({ type: "message", text: "B's subscription answered", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(healthy.spawns.map(({ profile }) => profile)).toEqual(["b"]);
    expect(healthy.result.lifecycle).toBe("succeeded");
    expect(readFileSync(join(healthy.result.runDir, "final", "answer.md"), "utf8")).toContain(
      "B's subscription answered",
    );

    const refused = await run({
      ...fixture,
      pinned: "a",
      *script() {
        throw new Error("The denied profile must never send");
      },
    });
    expect(refused.spawns).toEqual([]);
    expect(refused.result.lifecycle).toBe("failed");
    expect(
      parse(readFileSync(join(refused.result.runDir, "final", "failure.yaml"), "utf8")),
    ).toMatchObject({
      quotaRefusal: { constraintId: "codex:ordinary_usage_denied" },
      resetsAt: null,
    });
  });

  it("reaches a second paid repair round when a required check fails the first", async () => {
    let sends = 0;
    const output = await run({
      mode: "agent",
      profiles: ["c"],
      snapshots: [spent("c")],
      deps: {
        accountCredits: (profile, model, _config, fingerprint) =>
          approval(profile, model, fingerprint),
      },
      input: requiredRepair,
      *script({ spec, emit }) {
        (spec.extra["beforeAccountCreditSend"] as (fingerprint: string) => void)(
          "exact-owned-store",
        );
        sends += 1;
        yield emit({ type: "started" });
        writeFileSync(join(spec.cwd, "repair-state.txt"), sends === 1 ? "not ready" : "ready");
        yield emit({ type: "message", text: `Repair ${sends}`, final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(output.spawns.map(({ profile }) => profile)).toEqual(["c", "c"]);
    expect(sends).toBe(2);
    expect(output.result.lifecycle).toBe("succeeded");
    const telemetry = parse(
      readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8"),
    );
    expect(
      telemetry.attempts.map(
        (attempt: { credit_admissions: unknown[] }) => attempt.credit_admissions.length,
      ),
    ).toEqual([1, 1]);
  });

  it.each([
    {
      change: "grant stays current",
      attempts: 2,
      expected: ["a", "c", "c"],
      paid: 2,
      terminal: "run.completed",
    },
    {
      change: "ordinary sibling opens",
      attempts: 2,
      expected: ["a", "c", "b"],
      paid: 1,
      terminal: "run.completed",
    },
    {
      change: "grant is withdrawn",
      attempts: 2,
      expected: ["a", "c"],
      paid: 1,
      terminal: "run.failed",
    },
    {
      change: "round cap is reached",
      attempts: 1,
      expected: ["a", "c"],
      paid: 1,
      terminal: "run.blocked",
    },
    {
      change: "positive finite budget records both sends with unobserved debit",
      attempts: 2,
      expected: ["a", "c", "c"],
      paid: 2,
      terminal: "run.failed",
    },
  ])(
    "reads the next repair after a mid-round rotation: $change",
    async ({ change, attempts, expected, paid, terminal }) => {
      const finite = change === "positive finite budget records both sends with unobserved debit";
      const reset = new Date(Date.now() + 3_600_000).toISOString();
      const snapshots = [spent("a", 0.8), spent("c"), spent("b")];
      let enabled = true;
      let paidSends = 0;
      const output = await run({
        mode: "agent",
        profiles: ["a", "b", "c"],
        storeRoot: tempStoreRoot(),
        snapshots,
        deps: {
          accountCredits: (profile, model, _config, fingerprint) =>
            enabled ? approval(profile, model, fingerprint) : undefined,
        },
        input: {
          ...requiredRepair,
          attempts,
          paidBudget: finite ? { kind: "finite", maxUsd: 1 } : requiredRepair.paidBudget,
        },
        *script({ profile, spec, resume, emit }) {
          const credit = spec.extra["beforeAccountCreditSend"] as
            ((fingerprint: string) => void) | undefined;
          if (profile === "a") {
            expect(credit).toBeUndefined();
            const storage = join(spec.credential_profile!.isolation_locator!, "sessions");
            mkdirSync(storage, { recursive: true });
            writeFileSync(join(storage, "native-a.jsonl"), '{"thread":"fixture"}\n');
            yield emit({ type: "started", payload: { native_session_id: "native-a" } });
            yield emit({ type: "thinking", text: "working before the limit" });
            snapshots[0] = spent("a");
            yield* limit(emit, reset);
            return;
          }
          if (profile === "c") {
            credit!("exact-owned-store");
            if (++paidSends === 1) {
              expect(resume).toBe("native-a");
              if (change === "ordinary sibling opens") snapshots[2] = spent("b", 0.25);
              if (change === "grant is withdrawn") enabled = false;
            }
          } else expect(credit).toBeUndefined();
          yield emit({ type: "started", payload: { native_session_id: resume ?? "native-c" } });
          writeFileSync(
            join(spec.cwd, "repair-state.txt"),
            profile === "c" && paidSends === 1 ? "not ready" : "ready",
          );
          yield emit({ type: "message", text: `Repair ${paidSends}`, final: true });
          yield emit({ type: "completed" });
        },
      });
      expect(output.receipts).toContainEqual(expect.objectContaining({ carrier: "native_moved" }));
      expect(output.spawns.map(({ profile }) => profile)).toEqual(expected);
      expect(paidSends).toBe(paid);
      expect(
        output.events
          .filter(({ type }) => ["run.completed", "run.blocked", "run.failed"].includes(type))
          .map(({ type }) => type),
      ).toEqual([terminal]);
      if (terminal === "run.blocked")
        expect(output.result.facts).toMatchObject({
          lifecycle: "succeeded",
          checks: "failed",
          reason: "checks_failed",
        });
      if (finite) {
        const receipt = parse(
          readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8"),
        );
        for (const round of receipt.attempts) {
          expect(round.credit_admissions).toHaveLength(1);
          expect(round.usage_cost).toMatchObject({ cashKnowledge: "unknown" });
        }
        expect(output.result.facts).toMatchObject({
          lifecycle: "failed",
          reason: "cost_unverifiable",
        });
      }
      expect(
        output.events
          .filter((event) => event.type === "gate.completed")
          .map((event) => [event.payload["attempt_id"], event.payload["passed"]]),
      ).toEqual(
        expected.length === 3
          ? [
              ["a01", false],
              ["a02", true],
            ]
          : [["a01", false]],
      );
    },
  );

  it("does not start a credit-funded continuation when ordinary usage fails at finite(0)", async () => {
    const reset = new Date(Date.now() + 3_600_000).toISOString();
    const snapshots = [spent("a", 0.8), spent("c")];
    let ordinarySends = 0;
    const output = await run({
      mode: "agent",
      profiles: ["a", "c"],
      snapshots,
      deps: {
        accountCredits: (profile, model, _config, fingerprint) =>
          approval(profile, model, fingerprint),
      },
      input: { ...requiredRepair, paidBudget: { kind: "finite", maxUsd: 0 } },
      *script({ profile, spec, emit }) {
        expect(profile).toBe("a");
        expect(spec.extra["beforeAccountCreditSend"]).toBeUndefined();
        ordinarySends += 1;
        yield emit({ type: "started" });
        yield emit({ type: "thinking", text: "working before the limit" });
        snapshots[0] = spent("a");
        yield* limit(emit, reset);
      },
    });
    expect(ordinarySends).toBe(1);
    expect(output.spawns.map(({ profile }) => profile)).toEqual(["a"]);
    expect(output.result.lifecycle).toBe("failed");
    const receipt = parse(
      readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8"),
    );
    expect(receipt.attempts).toHaveLength(1);
    expect(receipt.attempts[0].credit_admissions).toBeUndefined();
  });

  it("does not retry or change funding when ordinary quota becomes known spent before the native write", async () => {
    const snapshots = [spent("a", 0.8)];
    let writes = 0;
    const output = await run({
      mode: "ask",
      profiles: ["a"],
      snapshots,
      pinned: "a",
      maxRetries: 2,
      input: { paidBudget: { kind: "finite", maxUsd: 0 } },
      *script({ spec, emit }) {
        expect(spec.extra["beforeAccountCreditSend"]).toBeUndefined();
        snapshots[0] = spent("a");
        (spec.extra["assertNativeSendQuota"] as ((actual: typeof spec) => void) | undefined)?.(
          spec,
        );
        writes += 1;
        yield emit({ type: "started" });
        yield emit({ type: "message", text: "unexpected send", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(writes).toBe(0);
    expect(output.spawns.map(({ profile }) => profile)).toEqual(["a"]);
    const failure = parse(
      readFileSync(join(output.result.runDir, "final", "failure.yaml"), "utf8"),
    );
    expect(failure).toMatchObject({
      code: "subscription_window_exhausted",
      category: "harness_unavailable",
      resetsAt: snapshots[0]!.constraints[0]!.resets_at,
      quotaRefusal: { basis: "provider_window", constraintId: "codex:primary" },
    });
  });

  it("uses ordinary rotation first, then transfers the native session to the consented paid account", async () => {
    const reset = new Date(Date.now() + 60_000).toISOString();
    const creditReads: string[] = [];
    const output = await run({
      mode: "ask",
      profiles: ["a", "c", "b"],
      storeRoot: tempStoreRoot(),
      snapshots: [spent("c")],
      deps: {
        accountCredits: (profile, model, _config, fingerprint) => {
          creditReads.push(`${profile.profile_id}:${model}:${fingerprint ?? "none"}`);
          return approval(profile, model, fingerprint);
        },
      },
      input: { paidBudget: { kind: "unlimited" } },
      *script({ profile, resume, spec, emit }) {
        const credit = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string | null) => void) | undefined;
        expect(Boolean(credit)).toBe(profile === "c");
        credit?.("exact-owned-store");
        if (profile === "a") {
          const storage = join(spec.credential_profile!.isolation_locator!, "sessions");
          mkdirSync(storage, { recursive: true });
          writeFileSync(join(storage, "native-a.jsonl"), '{"thread":"fixture"}\n');
        } else expect(resume).toBe("native-a");
        yield emit({ type: "started", payload: { native_session_id: "native-a" } });
        if (profile === "a") yield emit({ type: "thinking", text: "working" });
        if (profile !== "c") {
          yield* limit(emit, reset);
          return;
        }
        yield emit({ type: "message", text: "finished", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(
      output.spawns.map(({ profile, model }) => [profile, model]),
      JSON.stringify({
        creditReads,
        result: output.result.summary,
        exhaustion: output.events.find((e) => e.type === "route.profile.rotation_exhausted")
          ?.payload,
      }),
    ).toEqual([
      ["a", "m1"],
      ["b", "m1"],
      ["c", "m1"],
    ]);
    expect(output.receipts).toContainEqual(expect.objectContaining({ carrier: "native_moved" }));
    expect(output.result.lifecycle).toBe("succeeded");
    const telemetry = parse(
      readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8"),
    );
    expect(telemetry.attempts[0].credit_admissions).toEqual([
      { client: "fixture", harness_id: "fake", profile_id: "c", payer_id: "payer-c" },
    ]);
  });

  it("first paid send cannot reuse a newly proven alias of an in-run limit", async () => {
    let linked = false;
    const written: string[] = [];
    const output = await run({
      mode: "ask",
      profiles: ["a", "c"],
      snapshots: [spent("c")],
      deps: {
        accountCredits: (profile, model, _config, fingerprint) =>
          approval(profile, model, fingerprint),
        accountFacts: () =>
          linked
            ? ["a", "c"].map((profile_id) => ({
                harness_id: "fake",
                profile_id,
                shared_key: "same",
              }))
            : [],
      },
      input: { paidBudget: { kind: "unlimited" } },
      *script({ profile, spec, emit }) {
        if (profile === "c") {
          linked = true;
          (spec.extra["beforeAccountCreditSend"] as (fingerprint: string) => void)(
            "exact-owned-store",
          );
        }
        written.push(profile);
        yield emit({ type: "started" });
        if (profile === "a") return yield* limit(emit);
        yield emit({ type: "completed" });
      },
    });
    expect(linked).toBe(true);
    expect(written).toEqual(["a"]);
    expect(output.result.lifecycle).toBe("failed");
    const telemetry = parse(
      readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8"),
    );
    expect(telemetry.attempts[0].credit_admissions).toBeUndefined();
  });

  it("does not replay a paid try whose generation outcome is unknown", async () => {
    const output = await run({
      mode: "ask",
      profiles: ["c"],
      snapshots: [spent("c")],
      maxRetries: 2,
      deps: {
        accountCredits: (profile, model, _config, fingerprint) =>
          approval(profile, model, fingerprint),
      },
      input: { paidBudget: { kind: "unlimited" } },
      *script({ spec }) {
        (spec.extra["beforeAccountCreditSend"] as (fingerprint: string) => void)(
          "exact-owned-store",
        );
        throw Object.assign(new Error("fixture connection ended without a response"), {
          code: "ETIMEDOUT",
        });
      },
    });
    expect(output.spawns.map((spawn) => spawn.profile)).toEqual(["c"]);
    const telemetry = parse(
      readFileSync(join(output.result.runDir, "final", "telemetry.yaml"), "utf8"),
    );
    expect(telemetry.attempts[0].credit_admissions).toHaveLength(1);
  });

  const controls = [
    { first: "a", typed: false, expected: ["a"], sends: [] },
    { first: "c", typed: false, expected: ["c"], sends: ["c"] },
    { first: "c", typed: true, expected: ["c", "d"], sends: ["c", "d"] },
  ];
  async function checkWire(test: (typeof controls)[number], earlierTurn?: string) {
    const turn = {
      id: TURN,
      status: "failed",
      error: {
        message: earlierTurn
          ? "network failure"
          : "network failure reading account/rateLimits/read",
        codexErrorInfo: test.typed ? "usageLimitExceeded" : "httpConnectionFailed",
      },
    };
    // The actual app-server parser supplies the events. The continuity fixture
    // only substitutes the process and credit admission, never the limit signal.
    const events = await wire(
      vendor({
        afterTurn: [
          ...(earlierTurn
            ? [
                {
                  method: "error",
                  params: {
                    threadId: THREAD,
                    turnId: earlierTurn,
                    willRetry: false,
                    error: {
                      message: "earlier fixture refusal",
                      codexErrorInfo: "usageLimitExceeded",
                    },
                  },
                },
              ]
            : []),
          { method: "turn/completed", params: { threadId: THREAD, turn } },
        ],
        status: "idle",
      }),
    );
    const paidSends: string[] = [];
    const output = await run({
      mode: "ask",
      profiles: [test.first, "d"],
      snapshots: test.first === "c" ? [spent("c"), spent("d")] : [spent("d")],
      maxRetries: 0,
      deps: {
        accountCredits: (profile, model, _config, fingerprint) =>
          ["c", "d"].includes(profile.profile_id) &&
          model === "m1" &&
          (fingerprint === undefined || fingerprint === "exact-owned-store")
            ? {
                client: "fixture",
                harnessId: "fake",
                profileId: profile.profile_id,
                payerId: `payer-${profile.profile_id}`,
              }
            : undefined,
      },
      input: { paidBudget: { kind: "unlimited" } },
      *script({ profile, spec, emit }) {
        const send = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string) => void) | undefined;
        if (send) {
          send("exact-owned-store");
          paidSends.push(profile);
        }
        if (profile === "d") {
          yield emit({ type: "message", text: "finished", final: true });
          yield emit({ type: "completed" });
          return;
        }
        for (const event of events) yield emit({ ...event, session_id: spec.session_id });
      },
    });
    expect(paidSends.join(","), "credit dispatch sequence").toBe(test.sends.join(","));
    expect(
      output.spawns.map(({ profile }) => profile),
      output.result.summary,
    ).toEqual(test.expected);
    expect(paidSends).toEqual(test.sends);
    expect(output.rotated.map(({ reason }) => reason)).toEqual(
      test.typed ? ["vendor_limit_rejected"] : [],
    );
  }

  it.each(controls)(
    "first=$first: only a typed native denial ($typed) can hop to credits",
    (test) => checkWire(test),
  );

  it.each([
    ["already superseded turn", "previous"],
    ["contradicted current turn", TURN],
  ])("D1 paid: %s cannot authorize a second paid send", (_case, earlierTurn) =>
    checkWire(controls[1]!, earlierTurn),
  );
});
