import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
  HarnessModel,
  RunTelemetry,
  type CreditAdmission,
  type HarnessRunSpec,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import { admitCodexPhysicalSend } from "../../harness-codex/src/processing-session.js";
import { run, tempStoreRoot } from "./inrun-continuity.test-support.js";

function quota(profileId: string, usedRatio: number): QuotaAdmissionSnapshot {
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
const creditSend = (spec: HarnessRunSpec) =>
  spec.extra["beforeAccountCreditSend"] as
    ((fingerprint: string, confirmedModel: string | null) => void) | undefined;
const sendIncluded = (spec: HarnessRunSpec, model: string) =>
  (spec.extra["assertNativeSendQuota"] as (actual: HarnessRunSpec, model: string) => void)(
    spec,
    model,
  );

function receipt(runDir: string) {
  return RunTelemetry.parse(parse(readFileSync(join(runDir, "final", "telemetry.yaml"), "utf8")));
}

describe("fresh native funding at a repair boundary", () => {
  it.each([
    { label: "an ordinary sibling recovers", restored: "b", pin: false, second: "b", paid: 1 },
    { label: "the paid profile recovers", restored: "c", pin: false, second: "c", paid: 1 },
    {
      label: "an ordinary sibling recovers under a pin",
      restored: "b",
      pin: true,
      second: "c",
      paid: 2,
    },
  ])(
    "re-admits C after a completed paid repair round when $label",
    async ({ restored, pin, second, paid }) => {
      const snapshots = [quota("b", 1), quota("c", 1)];
      const writes: string[] = [];
      let paidSends = 0;
      const output = await run({
        mode: "agent",
        profiles: ["b", "c"],
        snapshots,
        storeRoot: tempStoreRoot(),
        ...(pin ? { pinned: "c" } : {}),
        deps: {
          accountCredits: (profile, model, _config, fingerprint) =>
            profile.profile_id === "c" &&
            model === "m1" &&
            (fingerprint === undefined || fingerprint === "c-owned-store")
              ? approval
              : undefined,
        },
        input: {
          attempts: 2,
          paidBudget: { kind: "unlimited" },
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
        },
        *script({ profile, spec, emit }) {
          const authorize = creditSend(spec);
          if (authorize) {
            authorize("c-owned-store", "m1");
            paidSends++;
          } else sendIncluded(spec, "m1");
          writes.push(profile);
          yield emit({ type: "started" });
          writeFileSync(
            join(spec.cwd, "repair-state.txt"),
            writes.length === 1 ? "not ready" : "ready",
          );
          if (writes.length === 1) snapshots[restored === "b" ? 0 : 1] = quota(restored, 0.25);
          yield emit({ type: "message", text: `Repair ${writes.length}`, final: true });
          yield emit({ type: "completed" });
        },
      });
      expect(output.spawns.map(({ profile, model }) => [profile, model])).toEqual([
        ["c", "m1"],
        [second, "m1"],
      ]);
      expect(writes).toEqual(["c", second]);
      expect(paidSends).toBe(paid);
      expect(
        receipt(output.result.runDir).attempts.map((a) => a.credit_admissions?.length ?? 0),
      ).toEqual([1, paid - 1]);
      expect(
        output.events.filter((e) => e.type === "gate.completed").map((e) => e.payload["passed"]),
      ).toEqual([false, true]);
      expect(output.result.lifecycle).toBe("succeeded");
    },
  );
});

describe("paid native model at the write boundary", () => {
  const list = [
    HarnessModel.parse({ id: "m1" }),
    HarnessModel.parse({ id: "m2" }),
    HarnessModel.parse({ id: "alias", resolved_model: "m1" }),
  ];

  it.each([
    {
      label: "implicit model has a fresh refusal",
      hint: null,
      actual: "m2",
      refused: "m2",
      paid: false,
    },
    { label: "implicit model is allowed", hint: null, actual: "m2", refused: null, paid: true },
    {
      label: "explicit models are known different",
      hint: "m1",
      actual: "m2",
      refused: null,
      paid: false,
    },
    { label: "catalog proves the alias", hint: "alias", actual: "m1", refused: null, paid: true },
    {
      label: "the original alias has a late refusal",
      hint: "alias",
      actual: "m1",
      refused: "alias",
      paid: false,
    },
    {
      label: "catalog cannot identify the reported spelling",
      hint: "m1",
      actual: "unlisted-native-id",
      refused: null,
      paid: true,
    },
  ])("preserves current evidence when $label", async ({ hint, actual, refused, paid }) => {
    const checked: Array<string | null> = [];
    let writes = 0;
    const output = await run({
      mode: "ask",
      profiles: ["c"],
      pinned: "c",
      snapshots: [quota("c", 1)],
      model: hint,
      models: async () => list,
      deps: {
        accountCredits: (_profile, model, _config, fingerprint) => {
          if (fingerprint === undefined) return approval;
          checked.push(model);
          return fingerprint === "c-owned-store" && (!refused || model !== refused)
            ? approval
            : undefined;
        },
      },
      input: { paidBudget: { kind: "unlimited" } },
      *script({ spec, emit }) {
        creditSend(spec)!("c-owned-store", actual);
        writes++;
        yield emit({ type: "started" });
        yield emit({ type: "message", text: "Admitted", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(output.spawns).toHaveLength(1);
    expect(writes).toBe(paid ? 1 : 0);
    const recorded = receipt(output.result.runDir).attempts[0]!;
    expect(recorded.credit_admissions?.length ?? 0).toBe(writes);
    if (paid) expect(checked).toContain(actual);
    if (refused) expect(checked).toContain(refused);
    expect(output.result.lifecycle).toBe(paid ? "succeeded" : "failed");
  });
});

describe("native send rechecks the saved quota reserve", () => {
  it.each([
    { label: "first write", threshold: 0.8, first: 0.85, second: 0.85, expected: 0 },
    { label: "tool follow-up", threshold: 0.8, first: 0.7, second: 0.85, expected: 1 },
    { label: "no tighter reserve", threshold: 1, first: 0.85, second: 0.85, expected: 2 },
  ])("keeps the saved reserve at $label", async ({ threshold, first, second, expected }) => {
    const snapshots = [quota("a", 0.7)];
    let writes = 0;
    const output = await run({
      mode: "ask",
      profiles: ["a"],
      pinned: "a",
      snapshots,
      headroomThreshold: threshold,
      input: { paidBudget: { kind: "unlimited" } },
      *script({ spec, emit }) {
        snapshots[0] = quota("a", first);
        sendIncluded(spec, "m1");
        writes++;
        yield emit({ type: "started" });
        yield emit({ type: "tool_result", tool: { name: "fixture", kind: "file", status: "ok" } });
        snapshots[0] = quota("a", second);
        sendIncluded(spec, "m1");
        writes++;
        yield emit({ type: "message", text: "Admitted", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(writes).toBe(expected);
    expect(output.spawns.map(({ profile }) => profile)).toEqual(["a"]);
    expect(receipt(output.result.runDir).attempts[0]!.credit_admissions).toBeUndefined();
    if (expected === 2) expect(output.result.lifecycle).toBe("succeeded");
    else {
      expect(output.result.lifecycle).toBe("failed");
      expect(
        parse(readFileSync(join(output.result.runDir, "final", "failure.yaml"), "utf8")),
      ).toMatchObject({
        code: "subscription_window_exhausted",
        quotaRefusal: {
          basis: "owner_reserve",
          constraintId: "codex:primary",
          usedRatio: 0.85,
          threshold: 0.8,
        },
        resetsAt: snapshots[0]!.constraints[0]!.resets_at,
      });
    }
  });
});

describe("ordinary native writer keeps fresh exhaustion and side-send reserve", () => {
  const nativeSend = (spec: HarnessRunSpec) =>
    admitCodexPhysicalSend({ spec, env: {}, managedSubscription: true }, "m1", false);

  it.each([
    { name: "fresh 100% without a reset", blocked: true },
    { name: "fresh 17% without a reset", used: 0.17 },
    { name: "unknown usage", used: null },
    { name: "elapsed reset", reset: "2000-01-01T00:00:00.000Z" },
    { name: "aged observation", aged: true },
    { name: "explicit stale evidence", freshness: "stale" as const },
    { name: "unknown freshness", freshness: "unknown" as const },
    { name: "image-only window", kind: "image" as const },
    { name: "other model's window", otherModel: true },
  ])("judges $name at the default threshold", async (row) => {
    const snapshots = [quota("a", 0.7)];
    let writes = 0;
    const output = await run({
      mode: "ask",
      profiles: ["a"],
      pinned: "a",
      snapshots,
      *script({ spec, emit }) {
        const late = quota("a", 1);
        const window = late.constraints[0]!;
        window.used_ratio = row.used === undefined ? 1 : row.used;
        window.resets_at = row.reset ?? null;
        if (row.aged) late.observed_at = "2000-01-01T00:00:00.000Z";
        if (row.freshness) late.freshness = row.freshness;
        if (row.kind) window.applies_to_request_kinds = [row.kind];
        if (row.otherModel) window.applies_to_models = ["m2"];
        snapshots[0] = late;
        nativeSend(spec);
        writes++;
        yield emit({ type: "started" });
        yield emit({ type: "message", text: "Admitted", final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(output.spawns.map(({ profile }) => profile)).toEqual(["a"]);
    expect(writes).toBe(row.blocked ? 0 : 1);
    expect(receipt(output.result.runDir).attempts[0]!.credit_admissions).toBeUndefined();
    expect(output.result.lifecycle).toBe(row.blocked ? "failed" : "succeeded");
    if (row.blocked)
      expect(
        parse(readFileSync(join(output.result.runDir, "final", "failure.yaml"), "utf8")),
      ).toMatchObject({
        code: "subscription_window_exhausted",
        resetsAt: null,
        quotaRefusal: { basis: "provider_window", constraintId: "codex:primary", usedRatio: 1 },
      });
  });

  it.each([0.85, 0.17])(
    "keeps the saved reserve for a late continuity summary at %s",
    async (used) => {
      const initial = quota("a", 0.7);
      const snapshots = [initial];
      let summaryStarts = 0;
      let summaryWrites = 0;
      let userWrites = 0;
      let summaryHasCreditHook = false;
      const output = await run({
        mode: "ask",
        profiles: ["a"],
        pinned: "a",
        snapshots,
        storeRoot: tempStoreRoot(),
        headroomThreshold: 0.8,
        input: {
          threadId: "native-summary-reserve",
          threadContinuity: {
            turnId: "current",
            profileId: "a",
            priorTurns: Array.from({ length: 6 }, (_, i) => ({
              id: `prior-${i}`,
              prompt: `prior turn ${i}: `.repeat(1500),
              runId: null,
            })),
            laneCheckpoints: [],
          },
        },
        *script({ spec, emit }) {
          if (spec.session_id.startsWith("continuity-summary-")) {
            summaryStarts++;
            summaryHasCreditHook = Boolean(creditSend(spec));
            snapshots[0] = quota("a", used);
            try {
              nativeSend(spec);
            } finally {
              // Isolate the auxiliary denial from the separately admitted user turn.
              snapshots[0] = initial;
            }
            summaryWrites++;
          } else {
            nativeSend(spec);
            userWrites++;
          }
          yield emit({ type: "started" });
          yield emit({ type: "message", text: "Admitted", final: true });
          yield emit({ type: "completed" });
        },
      });
      expect(summaryStarts).toBe(1);
      expect(summaryWrites).toBe(used > 0.8 ? 0 : 1);
      expect(summaryHasCreditHook).toBe(false);
      expect(userWrites).toBe(1);
      expect(output.result.lifecycle).toBe("succeeded");
    },
  );
});
