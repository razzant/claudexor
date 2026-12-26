import { describe, expect, it, vi } from "vitest";
import type { HarnessAdapter } from "@claudexor/core";
import {
  HarnessRunSpec,
  type CredentialUnusableObservation,
  type PreProgressRefusalObservation,
} from "@claudexor/schema";
import type { RunInput } from "./orchestrator.js";
import {
  OrchestratorCredentials,
  reviewerProfileResolver,
  type CredentialResolutionHost,
} from "./orchestrator-credentials.js";
import {
  preProgressPoolEvidence,
  preProgressRefusalSubject,
  type PreProgressRefusalMemory,
} from "./pre-progress-refusal.js";
import type { TransientFailureObservation } from "./transientClassify.js";
import { CredentialUnusableLedger } from "../../daemon/src/credential-unusable-ledger.js";
import { createCredentialExecutionObserver } from "./credential-execution.js";
import type { CredentialExecutionSubject } from "@claudexor/core";
import { rotateSpecOnTypedLimit } from "./credential-profile-rotation.js";
import { newAttemptOutputMarkers } from "./attemptOutputMarkers.js";

// #363: the A7 differential verdict about a try's CURRENT subject is recorded
// only while the credential that try bound is still the account's current one.

const authRefusal: TransientFailureObservation = {
  kind: "unknown",
  category: "auth_failed",
  retryable: false,
  retryDelayMs: null,
  httpStatus: null,
  signal: null,
  adapterCode: "auth_required",
};

function fixture() {
  const recorded: CredentialUnusableObservation[] = [];
  let generation = 0;
  const memory: PreProgressRefusalMemory = {
    live: () => [],
    generation: () => generation,
    record: () => {},
    clear: () => {},
  };
  const host = {
    quotaSnapshots: () => [],
    quotaAbsences: () => [],
    credentialUnusable: () => [],
    recordCredentialUnusable: (obs: CredentialUnusableObservation) => void recorded.push(obs),
    preProgressRefusals: () => memory,
  } as unknown as CredentialResolutionHost;
  const spec = {
    model_hint: "m",
    credential_profile: {
      profile_id: "a",
      harness_id: "cursor",
      display_name: "a",
      credential_kind: "config_dir_login",
      isolation_locator: "/tmp/cursor-a",
      secret_ref: null,
      enabled: true,
      created_at: null,
    },
  } as unknown as HarnessRunSpec;
  const credentials = new OrchestratorCredentials(host);
  const adapter = { id: "cursor" } as HarnessAdapter;
  return {
    recorded,
    verdict: async (bindAt: number) => {
      generation = bindAt;
      const refusal = preProgressRefusalSubject(memory, "cursor", spec);
      return (subjectAfter: number) => {
        generation = subjectAfter;
        return credentials
          .rotationObservations(adapter, spec, [authRefusal], refusal)
          .probeCurrentSubject();
      };
    },
  };
}

describe("marks a rotation may rank by (INV-135)", () => {
  it("are the pool's own, read when the decision asks", () => {
    const refusals: PreProgressRefusalObservation[] = [];
    const memory: PreProgressRefusalMemory = {
      live: () => [...refusals],
      generation: () => 0,
      record: () => {},
      clear: () => {},
    };
    const host = {
      quotaSnapshots: () => [],
      quotaAbsences: () => [],
      credentialUnusable: () => [],
      preProgressRefusals: () => memory,
    } as unknown as CredentialResolutionHost;
    const spec = { model_hint: "m", credential_profile: null } as unknown as HarnessRunSpec;
    const { softEvidence } = new OrchestratorCredentials(host).rotationObservations(
      { id: "claude" } as HarnessAdapter,
      spec,
      [],
      null,
    );
    // A sibling run's refusal, recorded after this try ended.
    refusals.push({
      harness_id: "claude",
      profile_id: "a",
      requested_model: "m",
      observed_at: "2026-08-18T00:00:00.000Z",
      expires_at: "2099-01-01T00:00:00.000Z",
    });
    expect(softEvidence().refusals).toHaveLength(1);
    expect(softEvidence()).toEqual(preProgressPoolEvidence(memory, "claude"));
  });
});

describe("OrchestratorCredentials differential verdict fence (#363)", () => {
  it("keeps the typed rotation verdict and event with a managed observer, without duplicate storage", async () => {
    const ledger = new CredentialUnusableLedger();
    const recorded: CredentialUnusableObservation[] = [];
    const host = {
      quotaSnapshots: () => [],
      quotaAbsences: () => [],
      credentialUnusable: () => ledger.live(),
      credentialEvidence: () => ledger,
      credentialObserverFactory: () => (subject: CredentialExecutionSubject) =>
        createCredentialExecutionObserver(ledger, ledger.bind(subject)),
      recordCredentialUnusable: (obs: CredentialUnusableObservation) => recorded.push(obs),
    } as unknown as CredentialResolutionHost;
    const spec = {
      model_hint: "model-a",
      auth_preference: "subscription",
      credential_profile: null,
      extra: {},
    } as unknown as HarnessRunSpec;
    const observations = new OrchestratorCredentials(host).rotationObservations(
      { id: "claude" } as HarnessAdapter,
      spec,
      [authRefusal],
      null,
    );
    expect(await observations.probeCurrentSubject()).toMatchObject({
      source: "attempt_stream",
      code: "auth_revoked",
    });
    expect(ledger.live()).toEqual([]);
    expect(recorded).toEqual([]);
    const events: { type: string; payload: unknown }[] = [];
    const result = await rotateSpecOnTypedLimit({
      spec,
      harnessId: "claude",
      attemptId: "a01",
      policy: { limit_action: "rotate", rotation_eligible: [], headroom_threshold: 1 },
      registry: [],
      quotaSnapshots: () => [],
      probeReadyProfiles: async () => new Set(),
      ...observations,
      triedProfiles: new Set(),
      markers: newAttemptOutputMarkers(),
      sawTypedLimit: false,
      sawRetryable: false,
      attemptErrored: true,
      deliverableEmpty: true,
      lastLimit: null,
      emit: (type, payload) => {
        events.push({ type, payload });
        return undefined as never;
      },
      newSessionId: () => "session-next",
      defaultRouteWasVendorNative: true,
    });
    expect(
      events.find((event) => event.type === "route.profile.credential_unusable")?.payload,
    ).toMatchObject({ source: "attempt_stream", code: "auth_revoked" });
    expect(result).toHaveProperty("poolExhausted");
    expect(ledger.live()).toEqual([]);
  });
  it.each([false, true])(
    "records a local probe only for the current credential (changed=%s)",
    async (changed) => {
      for (const api of [false, true]) {
        const ledger = new CredentialUnusableLedger();
        const spec = {
          model_hint: "m",
          auth_preference: api ? "api_key" : "subscription",
          credential_profile: {
            profile_id: "a",
            harness_id: "claude",
            credential_kind: api ? "api_key" : "config_dir_login",
          },
          extra: {},
        } as unknown as HarnessRunSpec;
        let complete!: (value: unknown) => void;
        const result = new Promise((resolve) => {
          complete = resolve;
        });
        const unbound = vi.fn();
        const host = {
          quotaSnapshots: () => [],
          quotaAbsences: () => [],
          credentialUnusable: () => ledger.live(),
          credentialEvidence: () => ledger,
          credentialObserverFactory: () => (subject: CredentialExecutionSubject) =>
            createCredentialExecutionObserver(ledger, ledger.bind(subject)),
          recordCredentialUnusable: unbound,
        } as unknown as CredentialResolutionHost;
        const adapter = {
          id: "claude",
          probeCredentialProfile: vi.fn(() => result),
        } as unknown as HarnessAdapter;
        const probe = new OrchestratorCredentials(host)
          .rotationObservations(adapter, spec, [], null)
          .probeCurrentSubject();
        expect(adapter.probeCredentialProfile).toHaveBeenCalledTimes(1);
        if (changed) ledger.clearSubject("claude", "a");
        complete({
          harness_id: "claude",
          profile_id: "a",
          availability: "available",
          verification: "failed",
          verification_source: "local_store",
          last_verified_at: null,
        });
        const expected = { code: "verification_failed", profile_id: "a", source: "local_probe" };
        expect(await probe).toMatchObject(expected);
        expect(unbound).not.toHaveBeenCalled();
        expect(ledger.live()).toMatchObject(
          changed
            ? []
            : [{ ...expected, credential_route: api ? "managed_api_key" : "vendor_native" }],
        );
      }
    },
  );
  it("keeps a default poller refusal on its native route without storing a second copy", async () => {
    const ledger = new CredentialUnusableLedger();
    const host = {
      quotaSnapshots: () => [],
      quotaAbsences: () => [
        {
          subject: {
            harness: "claude",
            subject_id: null,
            credential_route: "vendor_native",
            plan_label: null,
          },
          reason: "auth_revoked",
          detail: "vendor rejection",
          observed_at: new Date().toISOString(),
        },
      ],
      credentialUnusable: () => ledger.live(),
      credentialEvidence: () => ledger,
      credentialObserverFactory: () => (subject: CredentialExecutionSubject) =>
        createCredentialExecutionObserver(ledger, ledger.bind(subject)),
    } as unknown as CredentialResolutionHost;
    const credentials = new OrchestratorCredentials(host);
    const spec = {
      model_hint: "m",
      credential_profile: null,
      auth_preference: "subscription",
      extra: {},
    } as unknown as HarnessRunSpec;
    const adapter = { id: "claude" } as HarnessAdapter;
    const late = credentials.rotationObservations(adapter, spec, [], null).probeCurrentSubject();
    ledger.clearDefaultSubjects();
    expect(await late).toMatchObject({
      profile_id: null,
      code: "auth_revoked",
      credential_route: "vendor_native",
      source: "vendor_poller",
    });
    expect(ledger.live()).toEqual([]);
    const api = { ...spec, auth_preference: "api_key" } as HarnessRunSpec;
    expect(
      await credentials.rotationObservations(adapter, api, [], null).probeCurrentSubject(),
    ).toBeNull();
  });
  it("records the verdict while the bound credential is current", async () => {
    const f = fixture();
    const probe = await f.verdict(3);
    expect(await probe(3)).toMatchObject({ code: "auth_revoked", profile_id: "a" });
    expect(f.recorded).toHaveLength(1);
  });

  it.each([
    ["a credential change since the try spawned", 4],
    ["an open login window (generation is no number)", Number.NaN],
  ])("does not record it after %s", async (_label, after) => {
    const f = fixture();
    const probe = await f.verdict(3);
    // The rotation decision still sees the verdict; only the memory refuses it.
    expect(await probe(after)).toMatchObject({ code: "auth_revoked" });
    expect(f.recorded).toEqual([]);
  });
});

const row = (profileId: string) => ({
  profile_id: profileId,
  harness_id: "stub",
  display_name: profileId,
  credential_kind: "config_dir_login" as const,
  isolation_locator: `/tmp/stub-${profileId}`,
  secret_ref: null,
  enabled: true,
  created_at: null,
});

describe("reviewer seat account preflight (#532)", () => {
  function seats(ready: boolean, runStartProbe?: CredentialResolutionHost["runStartProbe"]) {
    const probes: Array<{ profileId: string; signal: AbortSignal | undefined; options: unknown }> =
      [];
    const adapter = {
      id: "stub",
      run: vi.fn(),
      async probeCredentialProfile(
        profile: { profile_id: string },
        signal?: AbortSignal,
        options?: unknown,
      ) {
        probes.push({ profileId: profile.profile_id, signal, options });
        return {
          profile_id: profile.profile_id,
          harness_id: "stub",
          availability: ready ? "available" : "unknown",
          verification: ready ? "passed" : "not_run",
          verification_source: "local_store",
          detail: ready ? "login verified" : "Cursor did not confirm sign-in within 120s",
          last_verified_at: null,
        };
      },
    } as unknown as HarnessAdapter;
    const host = {
      config: () => ({ global: { credential_profiles: [row("a"), row("b")], harnesses: {} } }),
      registry: () => new Map([["stub", adapter]]),
      quotaSnapshots: () => [],
      quotaAbsences: () => [],
      credentialUnusable: () => [],
      recordCredentialUnusable: () => {},
      preProgressRefusals: () => undefined,
      authPreferenceForHarness: () => "auto",
      ...(runStartProbe ? { runStartProbe } : {}),
    } as unknown as CredentialResolutionHost;
    return { probes, credentials: new OrchestratorCredentials(host), adapter };
  }
  const seat = (credentialProfileId: string | null) => ({
    harnessId: "stub",
    model: null,
    authPreference: "auto" as const,
    credentialProfileId,
  });

  it("an explicit seat's pin is checked with the pin fact under the run's cancellation", async () => {
    const { probes, credentials } = seats(true);
    const run = new AbortController();
    const profile = await reviewerProfileResolver(credentials, "/repo", run.signal)(seat("a"));
    expect(profile?.profile_id).toBe("a");
    expect(probes[0]).toEqual({ profileId: "a", signal: run.signal, options: { pinned: true } });
  });

  it("an explicit seat whose sign-in is not confirmed refuses with that reason", async () => {
    const { credentials } = seats(false);
    await expect(
      reviewerProfileResolver(credentials, "/repo", new AbortController().signal)(seat("a")),
    ).rejects.toThrow(
      'reviewer credential profile "a" (stub) is not ready: Cursor did not confirm sign-in within 120s',
    );
  });

  it("run start asks the host's dated positive owner; mid-run rotation keeps the physical probe", async () => {
    const owner: Array<{ profileId: string; options: unknown }> = [];
    const rotations: string[] = [];
    const { probes, credentials } = seats(true, (adapter, rotation) => {
      // #793: the owner only learns of a rotation; a host that declines keeps it physical.
      if (rotation) return void rotations.push(adapter.id);
      return (profile, signal, options) => {
        owner.push({ profileId: profile.profile_id, options });
        return adapter.probeCredentialProfile!(profile, signal, options);
      };
    });
    const input = { repoRoot: "/repo" } as RunInput;
    expect(await credentials.preflightProfile(input, "stub", null, undefined, null)).not.toBeNull();
    await reviewerProfileResolver(credentials, "/repo", new AbortController().signal)(seat("a"));
    expect(owner).toContainEqual({ profileId: "a", options: { pinned: true } });
    expect(owner.map((call) => call.profileId)).toEqual(expect.arrayContaining(["a", "b"]));
    expect(probes).toHaveLength(owner.length);
    expect(rotations).toEqual([]);
    const initial = structuredClone(owner);
    await credentials.readyProfileIdsForRotation(input, "stub", null);
    expect(rotations).toEqual(["stub"]);
    expect(owner).toEqual(initial);
    expect(
      probes
        .slice(initial.length)
        .map((call) => call.profileId)
        .sort(),
    ).toEqual(["a", "b"]);
  });

  it("checks the current subject with one physical probe and no generation", async () => {
    const { adapter, probes, credentials } = seats(true);
    const spec = HarnessRunSpec.parse({
      session_id: "current",
      intent: "explain",
      prompt: "fixture",
      cwd: "/repo",
      credential_profile: row("work"),
    });
    const observed = credentials.rotationObservations(adapter, spec, [], null);
    await expect(observed.probeCurrentSubject()).resolves.toBeNull();
    expect(probes.map((call) => call.profileId)).toEqual(["work"]);
    expect(adapter.run).not.toHaveBeenCalled();
  });

  it("an automatic seat keeps the ordinary probe, without the pin fact", async () => {
    const { probes, credentials } = seats(true);
    const run = new AbortController();
    const profile = await reviewerProfileResolver(credentials, "/repo", run.signal)(seat(null));
    expect(["a", "b"]).toContain(profile?.profile_id);
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.every((probe) => probe.options === undefined)).toBe(true);
  });
});

describe("withheld $0 Ask account choice (production preflight)", () => {
  it("prefers the vendor-verified row; pins, bindings and other modes keep theirs", async () => {
    // The quota poller's authenticated read of one account with that account's own token.
    const vendorRead = (profileId: string) => ({
      subject: {
        harness: "stub",
        credential_route: "vendor_native",
        plan_label: null,
        subject_id: profileId,
      },
      constraints: [],
      source: "claude_oauth_usage",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
    });
    // Two otherwise ready named logins, a then b; only `verified` have vendor evidence.
    const choose = async (
      verified: string[],
      mode?: "allowed" | "forbidden",
      input: Partial<RunInput> = {},
    ) => {
      const probes: string[] = [];
      const adapter = {
        id: "stub",
        async probeCredentialProfile(profile: { profile_id: string }) {
          probes.push(profile.profile_id);
          return {
            profile_id: profile.profile_id,
            harness_id: "stub",
            availability: "available",
            verification: "passed",
            verification_source: "local_store",
            detail: "login file present",
            last_verified_at: null,
          };
        },
      } as unknown as HarnessAdapter;
      const host = {
        config: () => ({ global: { credential_profiles: [row("a"), row("b")], harnesses: {} } }),
        registry: () => new Map([["stub", adapter]]),
        quotaSnapshots: () => verified.map(vendorRead),
        quotaAbsences: () => [],
        credentialUnusable: () => [],
        recordCredentialUnusable: () => {},
        preProgressRefusals: () => undefined,
        authPreferenceForHarness: () => "auto",
      } as unknown as CredentialResolutionHost;
      const credentials = new OrchestratorCredentials(host);
      const run = { repoRoot: "/repo", ...input } as RunInput;
      const profile = await credentials.preflightProfile(run, "stub", null, undefined, null, mode);
      return { chosen: profile?.profile_id, probes: probes.sort() };
    };
    // R7 chose a, whose $0 lease then refused although b could be served.
    expect(await choose(["b"], "forbidden")).toEqual({ chosen: "b", probes: ["a", "b"] });
    // The ranked row stays in every other mode, among verified rows, and with none verified.
    expect((await choose(["b"], "allowed")).chosen).toBe("a");
    expect((await choose(["b"])).chosen).toBe("a");
    expect((await choose(["a", "b"], "forbidden")).chosen).toBe("a");
    expect((await choose([], "forbidden")).chosen).toBe("a");
    // An explicit pin and a ready bound account are never moved.
    expect((await choose(["b"], "forbidden", { credentialProfileId: "a" })).chosen).toBe("a");
    const bound = { threadAccountBindings: { stub: "a" } };
    expect((await choose(["b"], "forbidden", bound)).chosen).toBe("a");
  });
});
