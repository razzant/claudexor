import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { selectModelFamilyVariant, type HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  REOPENING_UNKNOWN_COOLDOWN_ID,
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
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

const CATALOGS: Record<string, string[]> = {
  a: ["grok-4.7-low", "grok-4.7-high"],
  b: ["grok-4.7-low", "grok-4.7-high", "grok-5-high"],
};
const SOON = "2098-01-01T00:00:00.000Z";
const LATER = "2098-06-01T00:00:00.000Z";

type Readiness = "ready" | "signed_out" | "unknown";

/** `models` null = the whole account cools; `until` "unknown" = no reopening. */
function cooled(profileId: string, models: string[] | null, until: string): QuotaSnapshot {
  return {
    subject: {
      harness: "carrier",
      credential_route: "vendor_native",
      subject_id: profileId,
      plan_label: null,
    },
    constraints: [
      {
        id: until === "unknown" ? REOPENING_UNKNOWN_COOLDOWN_ID : `cooldown-${profileId}`,
        label: "model cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: until === "unknown" ? "2099-01-01T00:00:00.000Z" : until,
        applies_to_models: models,
      },
    ],
    source: "cursor_rate_limit",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  } as QuotaSnapshot;
}

function setup(disabled: readonly string[], rotation: readonly string[] = []) {
  const root = mkdtempSync(join(tmpdir(), "family-pool-causes-"));
  roots.push(root);
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["-C", root, "add", "README.md"]);
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-qm",
    "base",
  ]);
  const profiles = ["a", "b"].map((id) => {
    mkdirSync(join(root, "homes", id), { recursive: true });
    return CredentialProfile.parse({
      profile_id: id,
      harness_id: "carrier",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: join(root, "homes", id),
      enabled: !disabled.includes(id),
    });
  });
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      credential_profiles: profiles,
      harnesses: {
        carrier: { profile_policy: { limit_action: "rotate", rotation_eligible: rotation } },
      },
    }),
  );
  return root;
}

function status(id: string, profile: string, readiness: Readiness): CredentialProfileStatus {
  const now = new Date().toISOString();
  return readiness === "ready"
    ? ({
        profile_id: profile,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        last_verified_at: now,
      } as CredentialProfileStatus)
    : readiness === "signed_out"
      ? ({
          profile_id: profile,
          harness_id: id,
          availability: "unavailable",
          verification: "failed",
          verification_source: "local_store",
          detail: "not signed in",
          last_verified_at: now,
        } as CredentialProfileStatus)
      : ({
          profile_id: profile,
          harness_id: id,
          availability: "unknown",
          verification: "not_run",
          detail: "the sign-in check did not answer",
        } as CredentialProfileStatus);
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

async function ask(args: {
  model: string;
  snapshots: QuotaSnapshot[];
  /** b's own readiness (a is always ready unless `aReadiness` says otherwise). */
  b?: Readiness;
  aReadiness?: Readiness;
  /** The carrier wears Antigravity's traits and the Ask runs under `auto`. */
  agy?: boolean;
  /** No harness named: the Auto pool, with a healthy native `sibling` in it. */
  implicit?: boolean;
  pin?: string;
  disabled?: string[];
  /** The carrier's `rotation_eligible` list (empty: every enabled account). */
  rotation?: string[];
}) {
  const root = setup(args.disabled ?? [], args.rotation);
  const sent: Array<{ profile: string | null; native: string | null }> = [];
  const siblingSent: Array<{ profile: string | null; native: string | null }> = [];
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const result = await new Orchestrator({
    registry: new Map<string, HarnessAdapter>([
      [
        "carrier",
        carrier(sent, {
          agy: args.agy,
          readiness: { a: args.aReadiness ?? "ready", b: args.b ?? "ready" },
        }),
      ],
      ...(args.implicit ? [["sibling", carrier(siblingSent, { id: "sibling" })] as const] : []),
    ]),
    reviewers: [],
    quotaSnapshots: () => args.snapshots,
  }).run({
    repoRoot: root,
    mode: "ask",
    prompt: "fixture",
    ...(args.implicit ? {} : { harnesses: ["carrier"] }),
    models: { carrier: args.model },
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
  return { result, sent, siblingSent, failure, poolEvents };
}

describe("M1: an Antigravity fresh Ask whose remaining account is not ready", () => {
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
    expect(run.result.summary).not.toContain("has no ready account");
    expect(run.poolEvents().at(-1)).toMatchObject({ harness_id: "carrier", resets_at: SOON });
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

  it("control: the first choice still refuses an Ask no account is ready for, naming each row", async () => {
    const run = await ask({
      agy: true,
      aReadiness: "signed_out",
      b: "signed_out",
      model: "family/grok-4.7",
      snapshots: [],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.result.summary).toContain("carrier has no ready account (a: not signed in; b:");
    expect(run.failure()?.["code"]).not.toBe("credential_pool_exhausted");
  });

  it("control: the first choice still says readiness is unknown when no check answered", async () => {
    const run = await ask({
      agy: true,
      aReadiness: "unknown",
      b: "unknown",
      model: "family/grok-4.7",
      snapshots: [],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.summary).toContain("carrier sign-in readiness is unknown");
    expect(run.failure()?.["code"]).not.toBe("credential_pool_exhausted");
  });
});

describe("M2: an account that is not ready still states a pool cause, never a reset", () => {
  it("a lacks the family, b signed out: the pool verdict, not a's catalog refusal", async () => {
    const run = await ask({ b: "signed_out", model: "family/grok-5", snapshots: [] });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({
      code: "credential_pool_exhausted",
      category: "harness_unavailable",
      resetsAt: null,
    });
  });

  it("the same pool in an implicit Auto pool: the lane is omitted, a healthy sibling answers", async () => {
    const run = await ask({
      b: "signed_out",
      implicit: true,
      model: "family/grok-5",
      snapshots: [],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.siblingSent).toHaveLength(1);
  });

  it("a's member cooled, b signed out: the pool verdict with a's reset, b kept as a cause", async () => {
    const run = await ask({
      b: "signed_out",
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], LATER)],
    });
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: LATER });
    expect(run.result.summary).toContain("the available accounts cannot serve this request");
  });

  it("a signed-out account's own earlier window promises no reopening", async () => {
    const run = await ask({
      b: "signed_out",
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], LATER), cooled("b", null, SOON)],
    });
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: LATER });
  });

  it("a's member refused with no reopening: the pool's reset stays unknown", async () => {
    const run = await ask({
      b: "signed_out",
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], "unknown")],
    });
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: null });
  });

  it("a lacks the family, b healthy but outside the rotation policy: a's catalog refusal stands", async () => {
    const run = await ask({ rotation: ["a"], model: "family/grok-5", snapshots: [] });
    expect(run.sent).toEqual([]);
    expect(run.failure()).toMatchObject({ code: "model_selection_required" });
    expect(run.poolEvents()).toEqual([]);
  });

  it("implicit Auto: an account outside the policy weighs as a disabled one, never as unavailable", async () => {
    const outside = await ask({
      rotation: ["a"],
      implicit: true,
      model: "family/grok-5",
      snapshots: [],
    });
    const disabled = await ask({
      disabled: ["b"],
      implicit: true,
      model: "family/grok-5",
      snapshots: [],
    });
    expect(outside.result.lifecycle).toBe(disabled.result.lifecycle);
    expect(outside.siblingSent).toEqual(disabled.siblingSent);
    expect(outside.failure()?.["code"]).toBe(disabled.failure()?.["code"]);
  });

  it("control: b inside the rotation policy and signed out is still a pool cause", async () => {
    const run = await ask({
      rotation: ["a", "b"],
      b: "signed_out",
      model: "family/grok-5",
      snapshots: [],
    });
    expect(run.failure()).toMatchObject({
      code: "credential_pool_exhausted",
      category: "harness_unavailable",
      resetsAt: null,
    });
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

  it("control: a disabled account is no cause, so a's catalog refusal stands", async () => {
    const run = await ask({ disabled: ["b"], model: "family/grok-5", snapshots: [] });
    expect(run.sent).toEqual([]);
    expect(run.failure()).toMatchObject({ code: "model_selection_required" });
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

  it("M1's Ask pool verdict is recorded once, with its reset", async () => {
    const run = await ask({
      agy: true,
      b: "signed_out",
      model: "family/grok-4.7",
      snapshots: [cooled("a", ["grok-4.7-high"], SOON)],
    });
    expect(run.poolEvents()).toEqual([expect.objectContaining({ resets_at: SOON })]);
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
