import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import {
  RunFailure,
  RuntimeConcurrencyCaps,
  type CredentialUnusableObservation,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import { admitCodexPhysicalSend } from "../../harness-codex/src/processing-session.js";
import { limit, run, saveAccountRules, tempStoreRoot } from "./inrun-continuity.test-support.js";

const MODEL = "m1";
const FINGERPRINT = "fixture-c-owned-store";

function quota(profileId: string, usedRatio: number): QuotaAdmissionSnapshot {
  const now = Date.now();
  return {
    subject: {
      harness: "fake",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: profileId,
    },
    source: "codex_app_server",
    freshness: "fresh",
    observed_at: new Date(now).toISOString(),
    constraints: [
      {
        id: "codex:primary",
        label: "Included",
        used_ratio: usedRatio,
        window_seconds: 3600,
        resets_at: new Date(now + 3_600_000).toISOString(),
        cooldown_until: null,
        applies_to_request_kinds: ["text"],
      },
    ],
  };
}

const snapshot = (profile: string, used: number) => {
  const row = quota(profile, used);
  return { ...row, subject: { ...row.subject, harness: "codex" } };
};
const creditC = ({ profile_id }: { profile_id: string }) =>
  profile_id === "c"
    ? { client: "fixture", harnessId: "codex", profileId: "c", payerId: "payer-c" }
    : undefined;

it.each([
  { rotate: false, binding: "protected", expected: [] },
  { rotate: true, binding: "protected", expected: ["a"] },
  { rotate: true, binding: "spent", expected: ["a", "c"] },
  { rotate: true, binding: "revoked", expected: ["a", "c"] },
])(
  "checks a $binding binding outside the credit targets (rotate=$rotate)",
  async ({ rotate, binding, expected }) => {
    const probes: string[] = [];
    const paid: string[] = [];
    const unusable: CredentialUnusableObservation[] = [];
    const { result, spawns, rotated, events } = await run({
      mode: "ask",
      harnessId: "codex",
      profiles: ["a", "b", "c"],
      rotationEligible: rotate ? ["a", "c"] : ["c"],
      root: tempStoreRoot(),
      storeRoot: tempStoreRoot(),
      limitAction: "auto",
      maxRetries: 0,
      input: () => {
        saveAccountRules("codex", { b: { weekly_keep_percent: 20 } });
        return {
          workspaceKind: "directory",
          paidBudget: { kind: "unlimited" },
          threadAccountBindings: { codex: "b" },
        };
      },
      snapshots: [snapshot("b", binding === "spent" ? 1 : 0.25), snapshot("c", 1)],
      deps: { accountCredits: creditC, credentialUnusable: () => unusable },
      onProbe(id) {
        probes.push(id);
      },
      *script({ spec, profile, model, emit }) {
        if (profile === "a") {
          if (binding === "revoked")
            unusable.push({
              harness_id: "codex",
              profile_id: "b",
              model: null,
              credential_route: "vendor_native",
              code: "auth_revoked",
              source: "attempt_stream",
              detail: "login refused",
              observed_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            });
          return yield* limit(emit);
        }
        (spec.extra["beforeAccountCreditSend"] as (id: string, model: string | null) => void)(
          FINGERPRINT,
          model,
        );
        paid.push(profile);
        yield emit({ type: "started" });
        yield emit({ type: "message", final: true, text: "done" });
        yield emit({ type: "completed" });
      },
    });
    expect(probes.filter((id) => id === "b")).toEqual(["b"]);
    expect(
      spawns.map(({ profile }) => profile),
      result.summary,
    ).toEqual(expected);
    expect(rotated.map((row) => row["to_profile_id"])).toEqual(expected.slice(1));
    expect(paid).toEqual(expected.slice(1));
    expect(result.lifecycle, result.summary).toBe(binding === "protected" ? "failed" : "succeeded");
    if (binding === "protected") {
      const failure = RunFailure.parse(
        parse(readFileSync(join(result.runDir, "final", "failure.yaml"), "utf8")),
      );
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: "credential_pool_exhausted",
      });
      if (!rotate) {
        expect(failure.safeMessage).toContain("20% weekly reserve");
        expect(
          events.find(({ type }) => type === "route.account.pool_exhausted")?.payload,
        ).toMatchObject({ resets_at: null });
      }
    }
  },
);

it.each(["pool", "binding", "pin"])(
  "rechecks a sibling's weekly reserve at the first native credit send (%s)",
  async (choice) => {
    const pinned = choice === "pin";
    const bound = choice === "binding";
    let snapshots = [snapshot("b", 1), snapshot("c", 1)];
    const sends: string[] = [];
    const { result, spawns } = await run({
      mode: "ask",
      harnessId: "codex",
      profiles: ["b", "c"],
      rotationEligible: bound ? ["c"] : undefined,
      root: tempStoreRoot(),
      storeRoot: tempStoreRoot(),
      maxRetries: 0,
      ...(pinned ? { pinned: "c" } : {}),
      input: {
        workspaceKind: "directory",
        paidBudget: { kind: "unlimited" },
        threadAccountBindings: bound ? { codex: "b" } : undefined,
      },
      deps: {
        quotaSnapshots: () => snapshots,
        accountCredits: creditC,
      },
      *script({ spec, profile, model, emit }) {
        saveAccountRules("codex", { b: { weekly_keep_percent: 20 } });
        snapshots = [snapshot("b", 0.25), snapshot("c", 1)];
        const check = spec.extra["beforeAccountCreditSend"] as (
          id: string,
          model: string | null,
        ) => void;
        check(FINGERPRINT, model);
        sends.push(profile);
        yield emit({ type: "started" });
        yield emit({ type: "message", final: true, text: "done" });
        yield emit({ type: "completed" });
      },
    });
    expect(
      spawns.map(({ profile }) => profile),
      result.summary,
    ).toEqual(["c"]);
    expect(sends, result.summary).toEqual(pinned ? ["c"] : []);
    expect(result.lifecycle).toBe(pinned ? "succeeded" : "failed");
  },
);

it.each([
  { scenario: "Auto sees B recover", pinned: false, denied: false, next: "b", paid: false },
  { scenario: "strict pin stays on C", pinned: true, denied: false, next: "c", paid: true },
  { scenario: "Auto honors new denial of B", pinned: false, denied: true, next: "c", paid: true },
])(
  "ranks the next scout after its login probe: $scenario",
  async ({ pinned, denied, next, paid }) => {
    let snapshots = [quota("b", 1), quota("c", 1)];
    const audits: [profile: string, model: string | null, paid: boolean][] = [];
    let observedDuringProbe = false;
    const { result } = await run({
      mode: "ask",
      profiles: ["b", "c"],
      storeRoot: tempStoreRoot(),
      maxRetries: 0,
      ...(pinned ? { pinned: "c" } : {}),
      input: { authPreference: "auto", paidBudget: { kind: "unlimited" }, deepScan: true, n: 2 },
      deps: {
        runtimeConcurrencyCaps: RuntimeConcurrencyCaps.parse({ max_parallel_candidates: 1 }),
        quotaSnapshots: () => snapshots,
        accountCredits: (profile, model, _config, fingerprint) =>
          profile.profile_id === "c" &&
          model === MODEL &&
          (fingerprint === undefined || fingerprint === FINGERPRINT)
            ? { client: "fixture", harnessId: "fake", profileId: "c", payerId: "payer-c" }
            : undefined,
      },
      async onProbe(profileId) {
        if (audits.length !== 1 || profileId !== (pinned ? "c" : "b") || observedDuringProbe)
          return;
        await Promise.resolve();
        observedDuringProbe = true;
        // An accepted poll replaces the array, not just the fields of pre-read snapshots.
        const b = quota("b", 0.25);
        snapshots = [{ ...b, ...(denied ? { includedUsageDenied: true } : {}) }, quota("c", 1)];
      },
      *script({ spec, profile, model, emit }) {
        const admit = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string, confirmedModel: string | null) => void) | undefined;
        if (admit) admit(FINGERPRINT, model);
        else (spec.extra["markPhysicalDispatchStarted"] as () => void)();
        if (spec.intent === "audit") {
          audits.push([profile, model, Boolean(admit)]);
          // In the denial case B has recovered before the second decision starts;
          // its later authoritative denial must win even with a 25% measured ratio.
          if (denied && audits.length === 1) snapshots = [quota("b", 0.25), quota("c", 1)];
        }
        yield emit({ type: "started" });
        yield emit({ type: "message", text: `Evidence ${audits.length}`, final: true });
        yield emit({ type: "completed" });
      },
    });
    expect(observedDuringProbe, result.summary).toBe(true);
    expect(audits, result.summary).toEqual([
      ["c", MODEL, true],
      [next, MODEL, paid],
    ]);
  },
);

it.each([
  { change: "spent", pinned: false, next: "b" },
  { change: "reserve", pinned: false, next: "b" },
  { change: "unusable", pinned: false, next: "b" },
  { change: "none", pinned: false, next: "c" },
  { change: "spent", pinned: true, next: "c" },
])(
  "rechecks the repair account after its login probe: $change (pin=$pinned)",
  async ({ change, pinned, next }) => {
    let snapshots = [quota("b", 0.25), quota("c", 0.75)];
    let unusable: CredentialUnusableObservation[] = [];
    let observedDuringProbe = false;
    const repairProbes: string[] = [];
    const sends: [profile: string, model: string | null, paid: boolean][] = [];
    const threadId = "thread-fixture";
    const { events, result, rotated } = await run({
      mode: "agent",
      profiles: ["b", "c"],
      storeRoot: tempStoreRoot(),
      maxRetries: 0,
      ...(pinned ? { pinned: "c" } : {}),
      ...(change === "reserve" ? { headroomThreshold: 0.9 } : {}),
      input: {
        authPreference: "auto",
        threadId,
        ...(pinned ? {} : { threadAccountBindings: { fake: "c" } }),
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
      deps: {
        quotaSnapshots: () => snapshots,
        credentialUnusable: () => unusable,
        accountCredits: (profile, model, _config, fingerprint) =>
          observedDuringProbe &&
          change === "spent" &&
          profile.profile_id === "c" &&
          model === MODEL &&
          (fingerprint === undefined || fingerprint === FINGERPRINT)
            ? { client: "fixture", harnessId: "fake", profileId: "c", payerId: "payer-c" }
            : undefined,
      },
      async onProbe(profileId) {
        if (sends.length !== 1) return;
        repairProbes.push(profileId);
        if (profileId !== "c" || observedDuringProbe) return;
        await Promise.resolve();
        observedDuringProbe = true;
        if (change === "spent" || change === "reserve") {
          snapshots = [quota("b", 0.25), quota("c", change === "spent" ? 1 : 0.95)];
        } else if (change === "unusable") {
          unusable = [
            {
              harness_id: "fake",
              profile_id: "c",
              model: MODEL,
              credential_route: "vendor_native",
              code: "capability_refused",
              source: "attempt_stream",
              detail: "late model refusal",
              observed_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + 60_000).toISOString(),
            },
          ];
        }
      },
      *script({ spec, profile, model, emit }) {
        const admit = spec.extra["beforeAccountCreditSend"] as
          ((fingerprint: string, confirmedModel: string | null) => void) | undefined;
        if (admit) admit(FINGERPRINT, model);
        else {
          admitCodexPhysicalSend({ spec, env: {}, managedSubscription: true }, model, false);
          (spec.extra["markPhysicalDispatchStarted"] as () => void)();
        }
        sends.push([profile, model, Boolean(admit)]);
        yield emit({ type: "started" });
        writeFileSync(
          join(spec.cwd, "repair-state.txt"),
          sends.length === 1 ? "not ready" : "ready",
        );
        yield emit({ type: "message", text: `Round ${sends.length}`, final: true });
        yield emit({ type: "completed" });
      },
    });

    expect(observedDuringProbe, result.summary).toBe(true);
    expect(sends, result.summary).toEqual([
      ["c", MODEL, false],
      [next, MODEL, pinned],
    ]);
    // Readmission checks C and opens the pool only when the binding cannot serve.
    // The selected row is probed again by the existing dispatch-time billing check.
    expect(repairProbes).toEqual(next === "b" ? ["c", "b", "b"] : ["c", "c"]);
    expect(rotated).toEqual([]);
    expect(
      events
        .filter(({ type }) => type === "route.account.lane_switch")
        .map(({ payload }) => [
          payload["thread_id"],
          payload["from_profile_id"],
          payload["to_profile_id"],
        ]),
    ).toEqual(next === "b" ? [[threadId, "c", "b"]] : []);
  },
);
