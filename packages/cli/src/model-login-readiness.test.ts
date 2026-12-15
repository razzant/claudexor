import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialProfile, type CredentialProfileStatus } from "@claudexor/schema";
import type {
  CredentialProfileProbeOptions,
  HarnessAdapter,
  RecentAskReadinessCheck,
} from "@claudexor/core";
import { CredentialGeneration } from "@claudexor/daemon";
import { ModelLoginReadiness } from "./model-login-readiness.js";
import { displayAccountObservation } from "./account-observations.js";
import { profileDoctorStatus } from "./accounts-projection.js";

const registry = vi.hoisted(() => new Map<string, unknown>());
vi.mock("./registry.js", () => ({ buildRegistry: () => registry }));

vi.mock("@claudexor/core", async (load) => ({
  ...(await load<typeof import("@claudexor/core")>()),
  observeHarnessProgram: async () => ({
    key: "synthetic-agy-program",
    program: { path: "/fixture/agy", version: "1.0.0-fixture" },
  }),
}));

const profile = CredentialProfile.parse({
  harness_id: "agy",
  profile_id: "fixture",
  display_name: "Fixture",
  credential_kind: "config_dir_login",
  isolation_locator: "/fixture/profile",
});

function fixture() {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const generation = new CredentialGeneration(() => false);
  const owner = new ModelLoginReadiness(generation);
  let identity = "named-store-1";
  let outcome: "accepted" | "denied" | "location" | "local_timeout" | "unknown" | "throws" =
    "accepted";
  let physicalProbes = 0;
  const adapter = {
    id: "agy",
    recentAskReadinessMaxAgeMs: 90_000,
    credentialProfileIdentity: async () => identity,
    probeCredentialProfile: async (p, _signal, options): Promise<CredentialProfileStatus> => {
      physicalProbes++;
      if (outcome === "throws") throw new Error("fixture probe failure");
      if (outcome === "local_timeout") options?.onLocalTimeout?.();
      if (outcome === "location")
        return {
          profile_id: p.profile_id,
          harness_id: p.harness_id,
          availability: "available",
          verification: "failed",
          verification_source: "vendor",
          verification_reason: "unsupported_location",
          detail: "fixture location refusal",
          last_verified_at: null,
        };
      return {
        profile_id: p.profile_id,
        harness_id: p.harness_id,
        availability:
          outcome === "accepted" ? "available" : outcome === "denied" ? "unavailable" : "unknown",
        verification:
          outcome === "accepted" ? "passed" : outcome === "denied" ? "failed" : "not_run",
        verification_source:
          outcome === "accepted" || outcome === "denied" ? "vendor" : "local_store",
        ...(outcome === "denied" ? { detail: "fixture signed out" } : {}),
        last_verified_at: outcome === "accepted" ? new Date(now).toISOString() : null,
      };
    },
  } satisfies Pick<
    HarnessAdapter,
    "id" | "recentAskReadinessMaxAgeMs" | "credentialProfileIdentity" | "probeCredentialProfile"
  >;
  const start = owner.runStartProbe(adapter as unknown as HarnessAdapter);
  const rotation = owner.runStartProbe(adapter as unknown as HarnessAdapter, true);
  registry.set("agy", adapter);
  return {
    rotate: (p = profile, signal?: AbortSignal) => rotation(p, signal),
    receipt: () => profileDoctorStatus(profile, "darwin", owner),
    probe: (
      p = profile,
      options: CredentialProfileProbeOptions = { allowRecentAfterTimeout: true },
    ) => start(p, undefined, options),
    setOutcome: (value: typeof outcome) => {
      outcome = value;
    },
    setIdentity: (value: string) => {
      identity = value;
    },
    advance: (ms: number) => {
      now += ms;
    },
    probes: () => physicalProbes,
    generation,
    refresh: () =>
      displayAccountObservation(
        profile,
        adapter as unknown as HarnessAdapter,
        true,
        undefined,
        owner,
      ),
    close: () => owner.close(),
  };
}

afterEach(() => vi.restoreAllMocks());

describe("Antigravity dated sign-in evidence (#785)", () => {
  it("does not renew the dated observation, skip a physical probe, or widen a pin", async () => {
    const f = fixture();
    try {
      const accepted = await f.probe();
      f.setOutcome("local_timeout");
      f.advance(1_000);
      expect(await f.probe()).toMatchObject({
        availability: "unknown",
        verification: "not_run",
        stale: true,
        stale_basis: "last_positive_after_timeout",
        stale_age_ms: 1_000,
        last_verified_at: accepted.last_verified_at,
      });
      expect(
        await f.probe(profile, { allowRecentAfterTimeout: true, pinned: true }),
      ).not.toHaveProperty("stale_basis");
      expect(await f.probe(profile, {})).not.toHaveProperty("stale_basis");
      f.advance(89_000);
      expect(await f.probe()).not.toHaveProperty("stale_basis");
      expect(f.probes()).toBe(5);
    } finally {
      f.close();
    }
  });

  it("keeps a quiet Accounts refresh unknown and lets a later logout retire the same fact", async () => {
    const f = fixture();
    try {
      const prior = await f.probe();
      f.setOutcome("local_timeout");
      f.advance(1_000);
      const refresh = await f.refresh();
      expect(refresh.status).toMatchObject({
        availability: "unknown",
        verification: "not_run",
        last_verified_at: null,
      });
      expect(refresh.status).not.toHaveProperty("stale_basis");
      const witnesses: RecentAskReadinessCheck[] = [];
      const dated = await f.probe(profile, {
        allowRecentAfterTimeout: true,
        onRecentAfterTimeout: (check) => witnesses.push(check),
      });
      expect(dated.last_verified_at).toBe(prior.last_verified_at);
      expect(witnesses).toHaveLength(1);
      expect(await witnesses[0]!()).toBe(true);
      f.setOutcome("denied");
      expect((await f.refresh()).status.verification).toBe("failed");
      expect(await witnesses[0]!()).toEqual({ signedOut: "fixture signed out" });
      // A later sign-in does not resurrect this retired proof or keep showing an obsolete refusal.
      f.setOutcome("accepted");
      await f.refresh();
      expect(await witnesses[0]!()).toBe(false);
      f.setOutcome("local_timeout");
      expect(await f.probe()).not.toHaveProperty("stale_basis");
    } finally {
      f.close();
    }
  });

  it("reports a fresh same-binding sign-out after the earlier success expires", async () => {
    const f = fixture();
    try {
      await f.probe();
      f.advance(89_000);
      f.setOutcome("local_timeout");
      const witnesses: RecentAskReadinessCheck[] = [];
      await f.probe(profile, {
        allowRecentAfterTimeout: true,
        onRecentAfterTimeout: (check) => witnesses.push(check),
      });
      expect(witnesses).toHaveLength(1);
      f.setOutcome("denied");
      expect((await f.refresh()).status.verification).toBe("failed");
      f.advance(2_000);
      expect(await witnesses[0]!()).toEqual({ signedOut: "fixture signed out" });
      f.advance(88_000);
      expect(await witnesses[0]!()).toBe(false);
      expect(f.probes()).toBe(3);
    } finally {
      f.close();
    }
  });

  it.each(["identity", "expiry"] as const)("checks %s again at handoff", async (change) => {
    const f = fixture();
    try {
      await f.probe();
      f.advance(30_000);
      f.setOutcome("local_timeout");
      const checks: RecentAskReadinessCheck[] = [];
      await f.probe(profile, {
        allowRecentAfterTimeout: true,
        onRecentAfterTimeout: (check) => checks.push(check),
      });
      expect(checks).toHaveLength(1);
      if (change === "identity") f.setIdentity("new store identity");
      else f.advance(60_000);
      expect(await checks[0]!()).toBe(false);
      expect(f.probes()).toBe(2);
    } finally {
      f.close();
    }
  });

  it.each([
    "vendor denial",
    "unknown not a local timeout",
    "profile identity",
    "generation",
    "different row",
  ])("does not reuse the previous confirmation after %s", async (reason) => {
    const f = fixture();
    try {
      await f.probe();
      if (reason === "vendor denial" || reason === "unknown not a local timeout") {
        f.setOutcome(reason === "vendor denial" ? "denied" : "unknown");
        expect(await f.probe()).not.toHaveProperty("stale_basis");
      }
      if (reason === "profile identity") f.setIdentity("named-store-2");
      if (reason === "generation") f.generation.clearSubject("agy", profile.profile_id);
      f.setOutcome("local_timeout");
      const target =
        reason === "different row" ? { ...profile, profile_id: "other-fixture" } : profile;
      expect(await f.probe(target)).not.toHaveProperty("stale_basis");
    } finally {
      f.close();
    }
  });
});

describe("Antigravity location refusal seen by a rotation check (#793)", () => {
  const sibling = { ...profile, profile_id: "sibling" };

  it("retires only that binding's dated sign-in, without a sign-out, until a new success", async () => {
    const f = fixture();
    try {
      await f.probe();
      await f.probe(sibling);
      f.setOutcome("location");
      expect(await f.rotate()).toMatchObject({
        availability: "available",
        verification: "failed",
        verification_reason: "unsupported_location",
      });
      f.setOutcome("local_timeout");
      f.advance(1_000);
      const checks: RecentAskReadinessCheck[] = [];
      const quiet = await f.probe(profile, {
        allowRecentAfterTimeout: true,
        onRecentAfterTimeout: (check) => checks.push(check),
      });
      expect(quiet).toMatchObject({ availability: "unknown", verification: "not_run" });
      expect(quiet).not.toHaveProperty("stale_basis");
      expect(checks).toEqual([]);
      expect(await f.probe(sibling)).toMatchObject({ stale_basis: "last_positive_after_timeout" });
      // A rotation success never dates a sign-in; the next run-start success does.
      f.setOutcome("accepted");
      await f.rotate();
      f.setOutcome("local_timeout");
      expect(await f.probe()).not.toHaveProperty("stale_basis");
      f.setOutcome("accepted");
      await f.probe();
      f.setOutcome("local_timeout");
      expect(await f.probe()).toMatchObject({ stale_basis: "last_positive_after_timeout" });
      expect(f.probes()).toBe(9);
    } finally {
      f.close();
    }
  });

  it("is retired by an account receipt's own check as well", async () => {
    const f = fixture();
    try {
      await f.probe();
      f.setOutcome("location");
      expect(await f.receipt()).toMatchObject({ verification_reason: "unsupported_location" });
      f.setOutcome("local_timeout");
      expect(await f.probe()).not.toHaveProperty("stale_basis");
      expect(f.probes()).toBe(3);
    } finally {
      f.close();
    }
  });

  it.each([
    ["a sign-in denial, as a sign-out", "denied", { signedOut: "fixture signed out" }],
    ["an unknown that is no quiet timeout", "unknown", false],
    ["a quiet local timeout, which keeps it", "local_timeout", true],
  ] as const)(
    "answers a waiting quiet Ask after a rotation check sees %s",
    async (_, outcome, expected) => {
      const f = fixture();
      try {
        await f.probe();
        f.setOutcome("local_timeout");
        const checks: RecentAskReadinessCheck[] = [];
        await f.probe(profile, {
          allowRecentAfterTimeout: true,
          onRecentAfterTimeout: (check) => checks.push(check),
        });
        expect(checks).toHaveLength(1);
        f.setOutcome(outcome);
        await f.rotate();
        expect(await checks[0]!()).toEqual(expected);
      } finally {
        f.close();
      }
    },
  );

  it("retires it when the check itself fails, never when its caller left it", async () => {
    const f = fixture();
    try {
      await f.probe();
      f.setOutcome("throws");
      const left = new AbortController();
      left.abort();
      await expect(f.rotate(profile, left.signal)).rejects.toThrow("fixture probe failure");
      f.setOutcome("local_timeout");
      expect(await f.probe()).toMatchObject({ stale_basis: "last_positive_after_timeout" });
      f.setOutcome("throws");
      await expect(f.rotate()).rejects.toThrow("fixture probe failure");
      f.setOutcome("local_timeout");
      expect(await f.probe()).not.toHaveProperty("stale_basis");
    } finally {
      f.close();
    }
  });

  it("ends a waiting quiet Ask's admission as not current, never as signed out", async () => {
    const f = fixture();
    try {
      await f.probe();
      f.setOutcome("local_timeout");
      await f.rotate();
      const checks: RecentAskReadinessCheck[] = [];
      await f.probe(profile, {
        allowRecentAfterTimeout: true,
        onRecentAfterTimeout: (check) => checks.push(check),
      });
      expect(checks).toHaveLength(1);
      expect(await checks[0]!()).toBe(true);
      f.setOutcome("location");
      await f.rotate();
      expect(await checks[0]!()).toBe(false);
    } finally {
      f.close();
    }
  });
});
