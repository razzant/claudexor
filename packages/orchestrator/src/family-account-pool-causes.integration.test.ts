import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cooled, familyRepo, familyProfiles } from "../test-support/family-accounts.js";
import { ArtifactStore } from "@claudexor/artifact-store";
import { selectModelFamilyVariant, type HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  type CredentialProfile,
  type CredentialUnusableObservation,
  HarnessManifest,
  isModelFamilySelector,
  type CredentialProfileStatus,
  type HarnessModel,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { Orchestrator } from "./orchestrator.js";

/**
 * A family request no account serves states every account's reason (Carbon R2
 * M1, M2, N1), through a real `Orchestrator.run`. Two accounts: a is ready and
 * lists `grok-4.7` but not `grok-5`; b lists both, and its own readiness probe
 * may say it is signed out or that its readiness is unknown. `agy: true` gives
 * the carrier Antigravity's own traits (`credentialProfileIdentity`,
 * `recentAskReadinessMaxAgeMs`), so an unpinned fresh Ask under `auto` takes
 * the recent-readiness route of the ordinary account choice.
 */
const CATALOGS: Record<string, string[]> = {
  a: ["grok-4.7-low", "grok-4.7-high"],
  b: ["grok-4.7-low", "grok-4.7-high", "grok-5-high"],
};
const SOON = "2098-01-01T00:00:00.000Z";
const LATER = "2098-06-01T00:00:00.000Z";

type Readiness = "ready" | "signed_out" | "unknown" | "bad_path" | "unsupported_location";

type AccountRule = { role?: "manual"; weekly_keep_percent?: number };

function setup(args: AskOptions) {
  const root = familyRepo();
  const { disabled, rotation = [], policyA, policyB, neverPaid, harnessId } = args;
  // Weekly reserves require a harness that reports weekly usage.
  const id = harnessId ?? (policyA || policyB ? "agy" : "carrier");
  const profiles = familyProfiles(root, ["a", "b"], disabled).map((p) => ({
    ...p,
    harness_id: id,
  }));
  if (args.codexFirst)
    profiles.unshift({ ...familyProfiles(root, ["spent"])[0]!, harness_id: "codex" });
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      credential_profiles: profiles,
      ...(neverPaid ? { routing: { paid_fallback: "never" } } : {}),
      harnesses: {
        [id]: {
          profile_policy: {
            limit_action: "rotate",
            rotation_eligible: rotation,
            headroom_threshold: args.headroomThreshold,
            ...(args.skipExtraUsage ? { skip_extra_usage: true } : {}),
            ...(policyA || policyB ? { accounts: { a: policyA, b: policyB } } : {}),
          },
        },
      },
    }),
  );
  return { root, id };
}

function status(id: string, profile: string, readiness: Readiness): CredentialProfileStatus {
  const row = { profile_id: profile, harness_id: id, last_verified_at: new Date().toISOString() };
  const local = { ...row, verification_source: "local_store" } as const;
  const denied = { ...row, verification_source: "vendor", verification: "failed" } as const;
  switch (readiness) {
    case "ready":
      return { ...local, availability: "available", verification: "passed" };
    case "signed_out":
      return { ...denied, availability: "unavailable", detail: "not signed in" };
    case "bad_path":
      return {
        ...local,
        last_verified_at: null,
        availability: "unavailable",
        verification: "failed",
        detail: "invalid profile path",
      };
    case "unsupported_location":
      return {
        ...denied,
        availability: "available",
        verification_reason: "unsupported_location",
        detail: "Service unavailable in your location",
      };
    case "unknown":
      return {
        ...local,
        last_verified_at: null,
        availability: "unknown",
        verification: "not_run",
        detail: "the sign-in check did not answer",
      };
  }
}

function carrier(
  sent: Array<{ profile: string | null; native: string | null }>,
  opts: { id?: string; agy?: boolean; readiness?: Record<string, Readiness> } = {},
): HarnessAdapter {
  const id = opts.id ?? "carrier";
  return {
    id,
    effortParameter: "--model",
    discover: async () =>
      HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "cursor",
        capabilities: {
          explain: true,
          read_files: true,
          known_models: [],
          model_inventory_absence: "advisory",
          effort_levels: [],
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write"],
      }),
    doctor: async () =>
      ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain"],
        auth_sources: [
          { source: "native_session", availability: "unavailable", verification: "not_run" },
        ],
      }),
    ...(opts.agy
      ? {
          credentialProfileIdentity: async (profile: CredentialProfile) =>
            `login-${profile.profile_id}`,
          recentAskReadinessMaxAgeMs: 90_000,
        }
      : {}),
    async probeCredentialProfile(profile) {
      return status(id, profile.profile_id, opts.readiness?.[profile.profile_id] ?? "ready");
    },
    prepareProcessing: async (spec) => {
      const profile = spec.credentialProfile?.profile_id ?? "default";
      const listed: HarnessModel[] = (CATALOGS[profile] ?? []).map(
        (model) => ({ id: model, label: null, origin: "live" }) as never,
      );
      const level = isModelFamilySelector(spec.model)
        ? selectModelFamilyVariant(spec.effort, spec.model, listed, "unread")
        : { model: spec.model, effort: undefined };
      return {
        model: level.model,
        receipt: {
          requested: null,
          submitted: null,
          submittedNative: level.model,
          observed: "unknown",
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
        ...(level.effort ? { effort: level.effort } : {}),
      };
    },
    async *run(spec) {
      sent.push({
        profile: spec.credential_profile?.profile_id ?? null,
        native: spec.processing?.submittedNative ?? spec.model_hint ?? null,
      });
      const common = { session_id: spec.session_id, ts: new Date().toISOString() };
      yield { ...common, type: "started" };
      yield { ...common, type: "message", text: "done", final: true };
      yield { ...common, type: "completed" };
    },
  };
}

interface AskOptions {
  model: string;
  snapshots: QuotaSnapshot[];
  harnessId?: string;
  /** b's own readiness (a is always ready unless `aReadiness` says otherwise). */
  b?: Readiness;
  aReadiness?: Readiness;
  /** The carrier wears Antigravity's traits and the Ask runs under `auto`. */
  agy?: boolean;
  /** No harness named: the Auto pool, with a healthy native `sibling` in it. */
  implicit?: boolean;
  preferCarrier?: boolean;
  neverPaid?: boolean;
  codexFirst?: boolean;
  unusable?: readonly CredentialUnusableObservation[];
  pin?: string;
  disabled?: string[];
  /** The carrier's `rotation_eligible` list (empty: every enabled account). */
  rotation?: string[];
  headroomThreshold?: number;
  skipExtraUsage?: boolean;
  policyA?: AccountRule;
  policyB?: AccountRule;
}

async function ask(args: AskOptions) {
  const { root, id } = setup(args);
  const sent: Array<{ profile: string | null; native: string | null }> = [];
  const siblingSent: Array<{ profile: string | null; native: string | null }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const result = await new Orchestrator({
    registry: new Map<string, HarnessAdapter>([
      ...(args.codexFirst ? [["codex", carrier(sent, { id: "codex" })] as const] : []),
      [
        id,
        carrier(sent, {
          id,
          agy: args.agy,
          readiness: { a: args.aReadiness ?? "ready", b: args.b ?? "ready" },
        }),
      ],
      ...(args.implicit ? [["sibling", carrier(siblingSent, { id: "sibling" })] as const] : []),
    ]),
    reviewers: [],
    accountFacts: () =>
      args.skipExtraUsage
        ? ["a", "b"].map((profile_id) => ({
            harness_id: id,
            profile_id,
            extra_usage_enabled: true,
          }))
        : [],
    credentialUnusable: () => args.unusable ?? [],
    quotaSnapshots: () => args.snapshots,
  }).run({
    repoRoot: root,
    mode: "ask",
    prompt: "fixture",
    ...(args.implicit ? {} : { harnesses: [id] }),
    ...(args.preferCarrier ? { primaryHarness: id } : {}),
    models: { [id]: args.model },
    effort: "high",
    authPreference: args.agy ? "auto" : "subscription",
    review: false,
    web: "off",
    ...(args.pin ? { credentialProfileId: args.pin } : {}),
    onEvent: (event) =>
      events.push({ type: event.type, payload: (event.payload ?? {}) as Record<string, unknown> }),
  });
  const failure = () =>
    new ArtifactStore(root).readYaml<Record<string, unknown>>(
      join(result.runDir, "final", "failure.yaml"),
    );
  const poolEvents = () =>
    events.filter((event) => event.type === "route.account.pool_exhausted").map((e) => e.payload);
  const divergence = () => events.find((event) => event.type === "route.primary.diverged")?.payload;
  return { result, sent, siblingSent, failure, poolEvents, divergence };
}

describe("the primary account pool's refusal", () => {
  const primary = { implicit: true, preferCarrier: true, model: "grok-4.7-high", snapshots: [] };
  const full = { weekly_keep_percent: 100 };
  const failed: CredentialUnusableObservation = {
    harness_id: "claude",
    profile_id: "b",
    code: "verification_failed",
    source: "local_probe",
    model: null,
    detail: null,
    observed_at: new Date().toISOString(),
    expires_at: LATER,
  };

  const manual = { role: "manual" } as const;
  it.each([
    ["manual only", { policyA: manual, policyB: manual }, "account_readiness_unavailable"],
    ["extra usage", { skipExtraUsage: true }, "account_readiness_unavailable"],
    ["100% weekly reserve", { policyA: manual, policyB: full }, "owner_reserve"],
    [
      "weekly usage is unknown",
      { policyA: manual, policyB: { weekly_keep_percent: 20 } },
      "owner_reserve",
    ],
  ] as const)("reports the primary hold for %s", async (detail, options, reason) => {
    const run = await ask({ ...primary, harnessId: "claude", ...options });
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toHaveLength(1);
    expect(run.divergence()).toMatchObject({
      requested: "claude",
      effective: "sibling",
      reason,
      detail: expect.stringContaining(detail),
    });
  });

  it.each(["claude", "agy"])("reports only full reserves on %s", async (harnessId) => {
    const run = await ask({
      ...primary,
      harnessId,
      agy: harnessId === "agy",
      policyA: full,
      policyB: full,
    });
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toHaveLength(1);
    expect(run.divergence()).toMatchObject({
      requested: harnessId,
      reason: "owner_reserve",
      detail: expect.stringContaining("100% weekly reserve"),
    });
  });

  it.each([
    ["sign-out beside a full reserve", { policyA: full, b: "signed_out" }],
    ["all logins signed out", { aReadiness: "signed_out", b: "signed_out" }],
    ["local route failure", { policyA: full, b: "bad_path" }],
    ["stored verification failure", { policyA: full, unusable: [failed] }],
  ] as const)("reports readiness on Claude for %s", async (_, options) => {
    const run = await ask({ ...primary, harnessId: "claude", ...options });
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toHaveLength(1);
    expect(run.divergence()).toMatchObject({
      requested: "claude",
      effective: "sibling",
      reason: "account_readiness_unavailable",
    });
  });

  function spentAsk(unusable: CredentialUnusableObservation[], implicit = true) {
    const spent = cooled("a", null, SOON);
    spent.subject.harness = "agy";
    spent.source = "agy_rate_limit";
    return ask({
      harnessId: "agy",
      agy: true,
      implicit,
      neverPaid: implicit,
      model: primary.model,
      snapshots: [spent],
      unusable,
    });
  }

  it.each([false, true])(
    "names a failed verification beside a spent login on an Auto Ask (implicit=%s)",
    async (implicit) => {
      const run = await spentAsk([{ ...failed, harness_id: "agy" }], implicit);
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toEqual([]);
      expect(run.failure()).toMatchObject({
        code: "credential_pool_exhausted",
        resetsAt: SOON,
        safeMessage: expect.stringContaining('sign-in for "b" could not be checked'),
      });
    },
  );

  it("keeps the budget refusal for a model denial without sign-in evidence", async () => {
    const run = await spentAsk([
      {
        ...failed,
        harness_id: "agy",
        code: "capability_refused",
        source: "attempt_stream",
        model: primary.model,
      },
    ]);
    expect(run.failure()?.safeMessage).toContain("no harness remains eligible");
  });

  it("finds the Auto Ask readiness refusal behind a spent Codex lane after ranking", async () => {
    const codex = cooled("spent", null, LATER);
    codex.subject.harness = "codex";
    codex.source = "codex_rollout";
    const agy = cooled("a", null, SOON);
    agy.subject.harness = "agy";
    agy.source = "agy_rate_limit";
    const run = await ask({
      implicit: true,
      codexFirst: true,
      agy: true,
      harnessId: "agy",
      neverPaid: true,
      model: primary.model,
      b: "signed_out",
      snapshots: [codex, agy],
    });
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toEqual([]);
    expect(
      run
        .poolEvents()
        .map((event) => event.harness_id)
        .sort(),
    ).toEqual(["agy", "codex"]);
    expect(run.failure()).toMatchObject({
      phase: "routing",
      code: "credential_pool_exhausted",
      resetsAt: SOON,
      safeMessage: expect.stringContaining('"b" needs sign-in'),
    });
  });

  it("offers a pinned full reserve only remedies that can release it", async () => {
    const run = await ask({
      harnessId: "claude",
      pin: "a",
      policyA: full,
      model: primary.model,
      snapshots: [],
    });
    const failure = run.failure();
    expect(failure).toMatchObject({
      resetsAt: null,
      quotaRefusal: { basis: "owner_reserve", threshold: 0 },
    });
    const actions = String(failure?.nextActions);
    expect(actions).toMatch(/choose another account/i);
    expect(actions).toMatch(/change the reserve/i);
    expect(actions).not.toMatch(/wait|reset/i);
  });

  it.each([100, 20])(
    "advises waiting only for a dated reserve (weekly_keep_percent=%s)",
    async (keep) => {
      const run = await ask({
        harnessId: "claude",
        pin: "a",
        policyA: { weekly_keep_percent: keep },
        headroomThreshold: 0.8,
        model: primary.model,
        snapshots: [
          {
            subject: {
              harness: "claude",
              credential_route: "vendor_native",
              subject_id: "a",
              plan_label: null,
            },
            source: "claude_oauth_usage",
            observed_at: new Date().toISOString(),
            freshness: "fresh",
            constraints: [
              {
                id: "five_hour",
                label: "5 hour",
                window_seconds: 18_000,
                used_ratio: 0.9,
                resets_at: SOON,
                cooldown_until: null,
              },
            ],
          },
        ],
      });
      const failure = run.failure();
      expect(failure).toMatchObject({
        resetsAt: keep === 100 ? null : SOON,
        quotaRefusal: { basis: "owner_reserve", threshold: 0.8 },
      });
      const actions = String(failure?.nextActions);
      expect(actions).toMatch(/choose another account/i);
      expect(actions).toMatch(/change the reserve/i);
      if (keep === 100) expect(actions).not.toMatch(/wait|reset/i);
      else expect(actions).toMatch(/wait for the reset/i);
    },
  );
});

describe("M1: an Antigravity fresh Ask whose remaining account is not ready", () => {
  for (const [b, detail] of [
    ["bad_path", 'sign-in for "b" could not be checked'],
    ["unsupported_location", "b: Service unavailable in your location"],
  ] as const) {
    const ordinary = { agy: true, harnessId: "agy", implicit: true, model: "grok-4.7-high", b };
    const snapshot = cooled("a", null, SOON);
    snapshot.subject.harness = "agy";
    snapshot.source = "agy_rate_limit";
    it(`reports readiness for ${b} beside a full reserve`, async () => {
      const run = await ask({
        ...ordinary,
        preferCarrier: true,
        policyA: { weekly_keep_percent: 100 },
        snapshots: [],
      });
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toHaveLength(1);
      expect(run.divergence()).toMatchObject({
        requested: "agy",
        effective: "sibling",
        reason: "account_readiness_unavailable",
        detail: expect.stringContaining(detail),
      });
      expect(run.divergence()?.detail).toContain("100% weekly reserve");
    });

    it(`keeps ${b} and the reset when paid policy removes the alternative`, async () => {
      const run = await ask({ ...ordinary, neverPaid: true, snapshots: [snapshot] });
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toEqual([]);
      expect(run.failure()).toMatchObject({
        phase: "routing",
        code: "credential_pool_exhausted",
        resetsAt: SOON,
        safeMessage: expect.stringContaining(detail),
      });
    });

    it(`keeps quota_exhausted for a dated limit beside ${b}`, async () => {
      const run = await ask({ ...ordinary, preferCarrier: true, snapshots: [snapshot] });
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toHaveLength(1);
      expect(run.divergence()).toMatchObject({ reason: "quota_exhausted" });
    });
  }

  const auto = { agy: true, implicit: true, model: "grok-4.7-high" };
  const signedOut = { ...auto, b: "signed_out" as const };
  const dated = { ...signedOut, snapshots: [cooled("a", null, SOON)] };
  const undated = { ...signedOut, snapshots: [cooled("a", null, "unknown")] };
  const unread = { ...signedOut, policyA: { weekly_keep_percent: 20 }, snapshots: [] };
  const full = { weekly_keep_percent: 100 };
  const held: AskOptions = { ...auto, aReadiness: "signed_out", policyB: full, snapshots: [] };
  const login = '"b" needs sign-in';
  const week = '"a" (current weekly usage is unknown';
  for (const [name, options, requested, ...details] of [
    ["a full reserve", held, "agy", '"a" needs sign-in', "100% weekly reserve"],
    ["unknown weekly usage", unread, "agy", login, week],
    ["an undated refusal", undated, "carrier", login],
  ] as const) {
    it(`reports readiness for sign-out beside ${name}`, async () => {
      const run = await ask({ ...options, preferCarrier: true });
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toHaveLength(1);
      expect(run.divergence()).toMatchObject({
        requested,
        effective: "sibling",
        reason: "account_readiness_unavailable",
      });
      for (const detail of details) expect(run.divergence()?.detail).toContain(detail);
    });
  }

  it("keeps quota_exhausted for a dated limit beside sign-out", async () => {
    const run = await ask({ ...dated, preferCarrier: true });
    expect(run.divergence()).toMatchObject({ reason: "quota_exhausted" });
  });

  for (const [name, options, resetsAt, ...details] of [
    ["a dated limit", dated, SOON, login],
    ["unknown weekly usage", unread, null, login, week],
  ] as const) {
    it(`keeps sign-out and ${name} when paid policy removes the alternative`, async () => {
      const run = await ask({ ...options, neverPaid: true });
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toEqual([]);
      const failure = run.failure();
      const code = "credential_pool_exhausted";
      expect(failure, run.result.summary).toMatchObject({ phase: "routing", code, resetsAt });
      for (const detail of details) expect(failure?.safeMessage).toContain(detail);
    });
  }

  it("reports the whole pool before a native Ask when a is spent and b signed out", async () => {
    const run = await ask({
      agy: true,
      b: "signed_out",
      model: "grok-4.7-high",
      snapshots: [cooled("a", null, SOON)],
    });
    expect(run.sent).toEqual([]);
    expect(run.failure()).toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: SOON,
      safeMessage: expect.stringContaining('"b" needs sign-in'),
    });
    expect(run.poolEvents()).toMatchObject([{ harness_id: "carrier", resets_at: SOON }]);
  });

  it("explicit, b signed out: the pool verdict keeps a's member reset and both accounts' causes", async () => {
    const run = await ask({
      agy: true,
      b: "signed_out",
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], SOON)],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: SOON });
    expect(run.failure()?.["credentialReadiness"]).toBeUndefined();
    // a's spent member is quota; b's sign-out is no quota evidence.
    expect(run.result.summary).toContain("the available accounts cannot serve this request");
    expect(run.result.summary).toContain('"b" needs sign-in');
    expect(run.result.summary).not.toContain("has no ready account");
    expect(run.poolEvents()).toMatchObject([{ harness_id: "carrier", resets_at: SOON }]);
  });

  it("explicit, b unknown: retryable readiness with no pool reset, a's reset and b's cause recorded", async () => {
    const run = await ask({
      agy: true,
      b: "unknown",
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], SOON)],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    // The same answer the pool gives a native model (INV-135): retry, no reset.
    const failure = run.failure()!;
    expect(failure).toMatchObject({
      category: "harness_unavailable",
      resetsAt: null,
      credentialReadiness: { state: "unknown", retryable: true },
      nextActions: ["Retry when the local sign-in check can respond."],
    });
    expect(failure["code"]).not.toBe("credential_pool_exhausted");
    expect(failure).not.toHaveProperty("quotaRefusal");
    // The persisted record still names b's inconclusive check and a's spent
    // member with its own reset; no pool event promises that reset.
    const said = String(failure["safeMessage"]);
    expect(said).toContain("carrier sign-in readiness is unknown");
    expect(said).toContain("b: the sign-in check did not answer");
    expect(said).toMatch(/a: credential profile "a" \(carrier\) cannot send "grok-4\.7-high"/);
    expect(said).toContain(`resets ${SOON}`);
    expect(run.poolEvents()).toEqual([]);
  });

  for (const b of ["signed_out", "unknown"] as const) {
    it(`implicit Auto, b ${b}: the family lane is omitted and a healthy sibling answers`, async () => {
      const run = await ask({
        agy: true,
        b,
        implicit: true,
        model: "family/grok-4.7",
        snapshots: [cooled("a", ["grok-4.7-high"], SOON)],
      });
      expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
      expect(run.sent).toEqual([]);
      expect(run.siblingSent).toHaveLength(1);
    });
  }

  it("control: b ready serves the family on b", async () => {
    const run = await ask({
      agy: true,
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], SOON)],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([{ profile: "b", native: "grok-4.7-high" }]);
  });

  for (const b of ["signed_out", "unknown"] as const) {
    it(`control: a pinned account keeps its own member refusal and reset (b ${b})`, async () => {
      const run = await ask({
        agy: true,
        b,
        pin: "a",
        model: "family/grok-4.7",
        snapshots: [cooled("a", ["grok-4.7-high"], SOON)],
      });
      expect(run.sent).toEqual([]);
      expect(run.failure()).toMatchObject({
        code: "subscription_window_exhausted",
        resetsAt: SOON,
      });
      expect(run.failure()?.["credentialReadiness"]).toBeUndefined();
    });
  }

  it.each([
    ["signed_out", "carrier has no ready account (a: not signed in; b: not signed in)", undefined],
    [
      "unknown",
      "carrier sign-in readiness is unknown (a: the sign-in check did not answer; b: the sign-in check did not answer)",
      { state: "unknown", retryable: true },
    ],
  ] as const)(
    "names both rows and their readiness on the first choice (%s)",
    async (readiness, message, expected) => {
      const run = await ask({
        agy: true,
        aReadiness: readiness,
        b: readiness,
        model: "family/grok-4.7",
        snapshots: [],
      });
      expect(run.sent).toEqual([]);
      expect(run.result.lifecycle).toBe("failed");
      expect(run.result.summary).toContain(message);
      const failure = run.failure();
      expect(failure).toMatchObject({
        category: "harness_unavailable",
        code: null,
        resetsAt: null,
      });
      expect(failure?.["credentialReadiness"]).toEqual(expected);
    },
  );
});

describe("M2: an account that is not ready still states a pool cause, never a reset", () => {
  it("tries the other harness when a lacks the family and b has a 100% weekly reserve", async () => {
    const run = await ask({
      agy: true,
      implicit: true,
      policyB: { weekly_keep_percent: 100 },
      model: "family/grok-5",
      snapshots: [],
    });
    expect(run.sent).toEqual([]);
    expect(run.siblingSent, run.result.summary).toHaveLength(1);
    expect(run.result.lifecycle).toBe("succeeded");
    expect(run.poolEvents()).toMatchObject([{ harness_id: "agy", resets_at: null }]);
  });

  it.each([{ rotation: undefined }, { rotation: ["a", "b"] }])(
    "counts a signed-out row even when a lacks the family (rotation=$rotation)",
    async ({ rotation }) => {
      const run = await ask({ rotation, b: "signed_out", model: "family/grok-5", snapshots: [] });
      expect(run.sent).toEqual([]);
      expect(run.result.lifecycle).toBe("failed");
      expect(run.failure()).toMatchObject({
        code: "credential_pool_exhausted",
        category: "harness_unavailable",
        resetsAt: null,
      });
    },
  );

  it("the same pool in an implicit Auto pool: the lane is omitted, a healthy sibling answers", async () => {
    const run = await ask({
      b: "signed_out",
      implicit: true,
      model: "family/grok-5",
      snapshots: [],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.siblingSent).toHaveLength(1);
  });

  it.each([
    ["a dated member", LATER, [], LATER],
    ["an earlier window on the signed-out row", LATER, [cooled("b", null, SOON)], LATER],
    ["an undated refusal", "unknown", [], null],
  ] as const)(
    "keeps b as a cause without borrowing its date (%s)",
    async (_case, until, other, reset) => {
      const run = await ask({
        b: "signed_out",
        model: "family/grok-4.7",
        snapshots: [cooled("a", ["grok-4.7-high"], until), ...other],
      });
      expect(run.sent).toEqual([]);
      expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: reset });
      expect(run.result.summary).toContain("the available accounts cannot serve this request");
    },
  );

  it.each([{ rotation: ["a"] }, { disabled: ["b"] }])(
    "excludes %j without turning a catalog refusal into pool exhaustion",
    async (options) => {
      const run = await ask({ ...options, model: "family/grok-5", snapshots: [] });
      expect(run.sent).toEqual([]);
      expect(run.failure()).toMatchObject({ code: "model_selection_required" });
      expect(run.poolEvents()).toEqual([]);
    },
  );

  it.each([
    { rotation: ["a"] },
    { disabled: ["b"] },
    { policyB: { role: "manual" as const, weekly_keep_percent: 100 } },
  ])("implicit Auto also preserves the catalog refusal with %j", async (options) => {
    const run = await ask({ ...options, implicit: true, model: "family/grok-5", snapshots: [] });
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({
      code: "model_selection_required",
      category: "config_error",
    });
    expect(run.poolEvents()).toEqual([]);
  });

  it("native: an account outside the rotation policy is no cause of an exhausted pool", async () => {
    const run = await ask({
      rotation: ["a"],
      model: "grok-4.7-high",
      snapshots: [cooled("a", null, LATER)],
    });
    expect(run.sent).toEqual([]);
    // Same verdict and reset; b no longer reads as an unavailable account.
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: LATER });
    expect(run.result.summary).toContain("the available accounts have an active quota limit");
  });
});

describe("N1: the run's pool event states the pool its failure states", () => {
  it("a's member opens SOON, b's whole account LATER: one event, the final pool's reset", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], SOON), cooled("b", null, LATER)],
    });
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: SOON });
    expect(run.poolEvents()).toEqual([expect.objectContaining({ resets_at: SOON })]);
  });

  it("every account lacks the family: the catalog refusal, and no pool event beside it", async () => {
    const run = await ask({ model: "family/grok-9", snapshots: [] });
    expect(run.failure()).toMatchObject({ code: "model_selection_required" });
    expect(run.poolEvents()).toEqual([]);
  });

  it("control: an ordinary native request's exhausted pool keeps its own event and reset", async () => {
    const run = await ask({
      model: "grok-4.7-high",
      snapshots: [cooled("a", null, LATER), cooled("b", null, SOON)],
    });
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: SOON });
    expect(run.poolEvents()).toEqual([expect.objectContaining({ resets_at: SOON })]);
  });
});
