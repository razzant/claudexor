import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  RuntimeConcurrencyCaps,
  type CredentialUnusableObservation,
  type QuotaAdmissionSnapshot,
} from "@claudexor/schema";
import { admitCodexPhysicalSend } from "../../harness-codex/src/processing-session.js";
import { run, tempStoreRoot } from "./inrun-continuity.test-support.js";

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
