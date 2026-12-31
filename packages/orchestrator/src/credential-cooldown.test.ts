import { describe, expect, it } from "vitest";
import {
  REOPENING_UNKNOWN_COOLDOWN_ID,
  type CredentialProfile,
  type QuotaConstraint,
  type QuotaSnapshot,
} from "@claudexor/schema";
import {
  credentialPoolExhausted,
  fullWeeklyHold,
  profileQuotaBlock,
  type PoolExhaustionCandidate,
} from "./credential-cooldown.js";
import {
  nextEligibleProfile,
  preflightDefaultSubject,
  type ProfilePolicy,
} from "./credential-profiles.js";
import { resolveAccountForRun, type AccountResolutionContext } from "./account-resolution.js";
import { selectFromAccountPool } from "./account-pool.js";
import { pinnedWindowBlocked, quotaRefusalWithScope } from "./quota-refusal-scope.js";

/** Strict-pin resolution context (D-U6): everything but the overrides inert. */
function resolutionCtx(overrides: Partial<AccountResolutionContext>): AccountResolutionContext {
  return {
    harnessId: "cursor",
    registry: [],
    policy: { limit_action: "rotate", rotation_eligible: [], headroom_threshold: 0.9 },
    snapshots: [],
    quota: { snapshots: [], absences: [] },
    unusable: [],
    probe: undefined,
    pinnedProfile: null,
    boundProfileId: null,
    threadId: null,
    model: null,
    defaultRoute: "local_session",
    nativeCredentialsDisabled: false,
    authPreference: "auto",
    notePoolApiKeyRoute: () => {},
    emit: () => {},
    ...overrides,
  };
}

const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2020-01-01T00:00:00.000Z";

function profile(id: string): CredentialProfile {
  return {
    profile_id: id,
    harness_id: "cursor",
    display_name: id,
    credential_kind: "config_dir_login",
    isolation_locator: `/tmp/p/${id}`,
    secret_ref: null,
    enabled: true,
    created_at: null,
  };
}

function cooldownSnapshot(
  subjectId: string | null,
  constraint: Partial<QuotaConstraint> = {},
): QuotaSnapshot {
  return {
    subject: {
      harness: "cursor",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: subjectId,
    },
    constraints: [
      {
        id: "cooldown",
        label: "Cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: FUTURE,
        ...constraint,
      } as QuotaConstraint,
    ],
    source: "cursor_rate_limit",
    // STALE on purpose: the registry keeps an aged snapshot alive exactly
    // because its cooldown still extends into the future.
    observed_at: "2026-08-17T00:00:00.000Z",
    freshness: "stale",
  };
}

const policy: ProfilePolicy = {
  limit_action: "rotate",
  rotation_eligible: [],
  headroom_threshold: 0.9,
};

describe("profileQuotaBlock (A4 cooldown reader)", () => {
  it("a stale snapshot blocks only until its cooldown expires", () => {
    expect(profileQuotaBlock([cooldownSnapshot("a")], "cursor", "a", "local_session")).toEqual({
      blocked: true,
      constraint_id: "cooldown",
      resets_at: FUTURE,
      kind: "cooldown",
    });
    expect(
      profileQuotaBlock(
        [cooldownSnapshot("a", { cooldown_until: PAST })],
        "cursor",
        "a",
        "local_session",
      ),
    ).toBeNull();
  });

  it("a spent window with a known future reset blocks as exhausted; unknown reset never blocks", () => {
    expect(
      profileQuotaBlock(
        [cooldownSnapshot("a", { cooldown_until: null, used_ratio: 1, resets_at: FUTURE })],
        "cursor",
        "a",
        "local_session",
      ),
    ).toMatchObject({ kind: "exhausted", resets_at: FUTURE });
    expect(
      profileQuotaBlock(
        [cooldownSnapshot("a", { cooldown_until: null, used_ratio: 1, resets_at: null })],
        "cursor",
        "a",
        "local_session",
      ),
    ).toBeNull();
  });

  it("#558: a usage refusal blocks for its bounded cooldown, which is a recheck, never a reset", () => {
    const refused = cooldownSnapshot("a", { id: REOPENING_UNKNOWN_COOLDOWN_ID });
    expect(profileQuotaBlock([refused], "cursor", "a", "local_session")).toEqual({
      blocked: true,
      constraint_id: REOPENING_UNKNOWN_COOLDOWN_ID,
      resets_at: null,
      reopening: "unknown",
      recheck_at: FUTURE,
      kind: "cooldown",
    });
    expect(
      profileQuotaBlock([refused], "cursor", "a", "local_session", null, new Date(FUTURE)),
    ).toBeNull();
    // Controls: every other reset-less cooldown keeps its release as today, the
    // generic one, a vendor retry delay or day (`cooldown_until` only), and one
    // reported spent by another producer. Only the identity names the refusal.
    for (const constraint of [{}, { id: "cooldown:five_hour" }, { used_ratio: 1 }]) {
      const block = profileQuotaBlock(
        [cooldownSnapshot("a", constraint)],
        "cursor",
        "a",
        "local_session",
      );
      expect(block).toMatchObject({ resets_at: FUTURE });
      expect(block).not.toHaveProperty("reopening");
    }
  });

  it("#558: an active refusal decides the account whatever else blocks it; other dates stay with their windows", () => {
    const LATER = "2099-06-01T00:00:00.000Z";
    const refused = cooldownSnapshot("a", { id: REOPENING_UNKNOWN_COOLDOWN_ID });
    const window: QuotaSnapshot = {
      ...cooldownSnapshot("a", {
        id: "weekly",
        used_ratio: 1,
        resets_at: LATER,
        cooldown_until: null,
      }),
      source: "codex_app_server" as QuotaSnapshot["source"],
    };
    // The plain limit the vendor's words produce beside the typed code: a dated cooldown.
    const plain = cooldownSnapshot("a");
    const both: QuotaSnapshot = {
      ...refused,
      constraints: [...refused.constraints, ...plain.constraints, ...window.constraints],
    };
    for (const snapshots of [
      [refused, window],
      [window, refused],
      [plain, refused],
      [window, plain, refused],
      [both],
    ])
      expect(profileQuotaBlock(snapshots, "cursor", "a", "local_session")).toEqual({
        blocked: true,
        constraint_id: REOPENING_UNKNOWN_COOLDOWN_ID,
        resets_at: null,
        reopening: "unknown",
        recheck_at: FUTURE,
        kind: "cooldown",
      });
    const dated = {
      blocked: true,
      constraint_id: "weekly",
      resets_at: LATER,
      kind: "exhausted",
    };
    // Controls: the window alone keeps its date, and so does it once the refusal has lapsed.
    expect(profileQuotaBlock([window], "cursor", "a", "local_session")).toEqual(dated);
    expect(
      profileQuotaBlock([refused, window], "cursor", "a", "local_session", null, new Date(FUTURE)),
    ).toEqual(dated);
    // A refusal scoped to text never decides another request kind.
    const textOnly = cooldownSnapshot("a", {
      id: REOPENING_UNKNOWN_COOLDOWN_ID,
      applies_to_request_kinds: ["text"],
    });
    expect(
      profileQuotaBlock(
        [textOnly, window],
        "cursor",
        "a",
        "local_session",
        null,
        undefined,
        "image",
      ),
    ).toEqual(dated);
  });

  it("#558: the refusal's control problem is not the timer-healing code a raw caller reads", () => {
    const block = profileQuotaBlock(
      [cooldownSnapshot("a", { id: REOPENING_UNKNOWN_COOLDOWN_ID })],
      "cursor",
      "a",
      "local_session",
    )!;
    const error = quotaRefusalWithScope(pinnedWindowBlocked("a", "cursor", block), {
      harness: "cursor",
      profileId: "a",
    }) as Error & { problem: { code: string; context: Record<string, unknown> }; code: string };
    expect(error.problem.code).toBe("vendor_limit_rejected");
    expect(error.problem.context["resetsAt"]).toBeNull();
    expect(error.message).toContain("no reopening time named");
    expect(error.message).not.toContain("resets ");
  });

  it("#558: one member with no known reopening leaves the whole pool undated and not a quota claim", () => {
    const LATER = "2099-06-01T00:00:00.000Z";
    const snapshots = [
      cooldownSnapshot("a", { id: REOPENING_UNKNOWN_COOLDOWN_ID }),
      cooldownSnapshot("b", { used_ratio: 1, resets_at: LATER, cooldown_until: null }),
    ];
    const selection = selectFromAccountPool({
      registry: [profile("a"), profile("b")],
      harnessId: "cursor",
      snapshots,
      readyProfileIds: new Set(["a", "b"]),
      headroomThreshold: 1,
    });
    expect(selection).toMatchObject({ outcome: "exhausted", resets_at: null });
    const candidates: PoolExhaustionCandidate[] = [
      {
        profile_id: "a",
        rejected: "cooldown",
        headroom: null,
        cooldown: { resets_at: null, reopening: "unknown" },
      },
      {
        profile_id: "b",
        rejected: "headroom_exceeded",
        headroom: { resets_at: LATER },
        cooldown: null,
      },
    ];
    const error = credentialPoolExhausted({
      harnessId: "cursor",
      profileId: null,
      reason: "vendor_limit_rejected",
      candidates,
      subjectLimit: null,
    }) as Error & { resetsAt: string | null; problem: { context: { poolCauses: string[] } } };
    expect(error.resetsAt).toBeNull();
    expect(error.message).not.toContain("earliest pool reset");
    expect(error.problem.context.poolCauses.sort()).toEqual(["quota", "unavailable"]);
    // Alone, the refused member claims no quota at all, so no pool reader maps it to a timer.
    const alone = credentialPoolExhausted({
      harnessId: "cursor",
      profileId: null,
      reason: "profile_headroom_preflight",
      candidates: candidates.slice(0, 1),
      subjectLimit: null,
    });
    expect(alone.resetsAt).toBeNull();
    expect(alone).toHaveProperty("problem.context.poolCauses", ["unavailable"]);
    // A reserve breach's date on the same member is that window's, and promises the pool nothing.
    const breached = credentialPoolExhausted({
      harnessId: "cursor",
      profileId: null,
      reason: "profile_headroom_preflight",
      candidates: [
        {
          profile_id: "a",
          rejected: "headroom_exceeded",
          headroom: { resets_at: LATER },
          cooldown: { resets_at: null, reopening: "unknown" },
        },
      ],
      subjectLimit: null,
    }) as Error & { resetsAt: string | null; problem: { context: { poolCauses: string[] } } };
    expect(breached.resetsAt).toBeNull();
    expect(breached.problem.context.poolCauses).toEqual(["unavailable"]);
  });

  it("blocks only the snapshot's own subject — never a sibling or the default", () => {
    const snapshots = [cooldownSnapshot("a")];
    expect(profileQuotaBlock(snapshots, "cursor", "a", "local_session")).not.toBeNull();
    expect(profileQuotaBlock(snapshots, "cursor", "b", "local_session")).toBeNull();
    expect(profileQuotaBlock(snapshots, "cursor", null, "local_session")).toBeNull();
    expect(profileQuotaBlock(snapshots, "codex", "a", "local_session")).toBeNull();
  });

  it("route-scoped: an api_key-route cooldown never blocks the subscription-session default of the same harness (and vice versa)", () => {
    // Both defaults carry subject_id=null — the credential_route is the only
    // thing separating the managed-api-key subject from the native session.
    const apiKeyDefault: QuotaSnapshot = {
      ...cooldownSnapshot(null),
      subject: {
        harness: "cursor",
        credential_route: "managed_api_key",
        plan_label: null,
        subject_id: null,
      },
    };
    expect(profileQuotaBlock([apiKeyDefault], "cursor", null, "local_session")).toBeNull();
    expect(profileQuotaBlock([apiKeyDefault], "cursor", null, "api_key")).not.toBeNull();
    const nativeDefault = cooldownSnapshot(null); // vendor_native subject
    expect(profileQuotaBlock([nativeDefault], "cursor", null, "api_key")).toBeNull();
    expect(profileQuotaBlock([nativeDefault], "cursor", null, "local_session")).not.toBeNull();
  });

  it("fails OPEN when a display label cannot be proven to cover the routed slug", () => {
    // The init frame reports "Gemini 3.7 Flash High"; the router spends by
    // slug. Unprovable coverage must leave the subject spendable, never cool
    // every model on the account.
    const scoped = [cooldownSnapshot("a", { applies_to_models: ["Gemini 3.7 Flash High"] })];
    expect(profileQuotaBlock(scoped, "cursor", "a", "local_session", "grok-4.6")).toBeNull();
    expect(
      profileQuotaBlock(scoped, "cursor", "a", "local_session", "Gemini 3.7 Flash High"),
    ).not.toBeNull();
    expect(
      profileQuotaBlock(scoped, "cursor", "a", "local_session", "gemini-3.7-flash"),
    ).toBeNull();
    // cursor_rate_limit scopes one refused run's exact id: an alias never
    // widens it, the exact id blocks, and a declared prefix still applies.
    const alias = [cooldownSnapshot("a", { applies_to_models: ["gemini"] })];
    expect(profileQuotaBlock(alias, "cursor", "a", "local_session", "gemini-3.7-flash")).toBeNull();
    const exact = [cooldownSnapshot("a", { applies_to_models: ["gemini-3.7-flash"] })];
    expect(
      profileQuotaBlock(exact, "cursor", "a", "local_session", "gemini-3.7-flash"),
    ).not.toBeNull();
    expect(profileQuotaBlock(exact, "cursor", "a", "local_session", "gemini-3.7-pro")).toBeNull();
    const prefixed = [cooldownSnapshot("a", { applies_to_model_prefixes: ["gemini-3.7-"] })];
    expect(
      profileQuotaBlock(prefixed, "cursor", "a", "local_session", "gemini-3.7-flash"),
    ).not.toBeNull();
    expect(profileQuotaBlock(prefixed, "cursor", "a", "local_session", "grok-4.6")).toBeNull();
    // A source without exactModelScope keeps provable containment (alias ⊂ slug).
    const legacy = [
      { ...cooldownSnapshot("a", { applies_to_models: ["gemini"] }), source: "grok_rate_limit" },
    ] satisfies QuotaSnapshot[];
    expect(
      profileQuotaBlock(legacy, "cursor", "a", "local_session", "gemini-3.7-flash"),
    ).not.toBeNull();
  });

  it("with no model context a scoped window blocks only when it governs the unspecified route", () => {
    const scoped = [cooldownSnapshot("a", { applies_to_models: ["Gemini 3.7 Flash High"] })];
    expect(profileQuotaBlock(scoped, "cursor", "a", "local_session", null)).toBeNull();
    const governing = [
      cooldownSnapshot("a", {
        applies_to_models: ["Gemini 3.7 Flash High"],
        applies_to_unspecified_model: true,
      }),
    ];
    expect(profileQuotaBlock(governing, "cursor", "a", "local_session", null)).not.toBeNull();
  });

  it("recognizes scope-qualified reopening_unknown cooldowns alongside unscoped ones (#819)", () => {
    const scopedId = `${REOPENING_UNKNOWN_COOLDOWN_ID}:model:claude-opus-4-6-thinking`;
    const onlyThirdParty = cooldownSnapshot("a", {
      id: scopedId,
      applies_to_models: ["claude-opus-4-6-thinking"],
      applies_to_model_prefixes: ["claude-", "gpt-"],
      resets_at: null,
      cooldown_until: FUTURE,
    });
    expect(
      profileQuotaBlock([onlyThirdParty], "cursor", "a", "local_session", "claude-opus-5-5-high"),
    ).toMatchObject({
      blocked: true,
      constraint_id: scopedId,
      resets_at: null,
      reopening: "unknown",
      recheck_at: FUTURE,
    });
    expect(
      profileQuotaBlock([onlyThirdParty], "cursor", "a", "local_session", "gemini-4-carbon-high"),
    ).toBeNull();
  });

  it("inherits same-subject unspecified-model scope from raw primary snapshots without reading other profiles' constraints", () => {
    const primary = (
      profileId: string,
      route: "vendor_native" | "managed_api_key" = "vendor_native",
    ): QuotaSnapshot => ({
      subject: {
        harness: "agy",
        credential_route: route,
        plan_label: null,
        subject_id: profileId,
      },
      source: "agy_command_usage",
      observed_at: "2026-10-12T10:00:00.000Z",
      freshness: "fresh",
      constraints: [
        {
          id: "3p-5h",
          label: "5-hour",
          applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
          applies_to_model_prefixes: ["claude-", "gpt-"],
          applies_to_unspecified_model: true,
          used_ratio: 0.2,
          window_seconds: 18_000,
          resets_at: FUTURE,
          cooldown_until: null,
        },
        {
          id: "gemini-5h",
          label: "5-hour",
          applies_to_models: ["gemini-3.1-pro-high"],
          applies_to_model_prefixes: ["gemini-"],
          applies_to_unspecified_model: false,
          used_ratio: 0,
          window_seconds: 18_000,
          resets_at: null,
          cooldown_until: null,
        },
      ],
    });
    const reactive = (
      profileId: string,
      route: "vendor_native" | "managed_api_key" = "vendor_native",
    ): QuotaSnapshot => ({
      subject: {
        harness: "agy",
        credential_route: route,
        plan_label: null,
        subject_id: profileId,
      },
      source: "agy_rate_limit",
      observed_at: "2026-10-12T10:01:00.000Z",
      freshness: "fresh",
      constraints: [
        {
          id: "cooldown:prefix:claude-,gpt-",
          label: "Cooldown",
          applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
          applies_to_model_prefixes: ["claude-", "gpt-"],
          used_ratio: null,
          window_seconds: null,
          resets_at: FUTURE,
          cooldown_until: FUTURE,
        },
      ],
    });

    // Same-subject / same-route raw snapshots inherit unspecified-model scope;
    // explicit non-matching model (Gemini) stays available, and another subject/route never bleeds.
    const raw = [primary("a", "vendor_native"), reactive("a", "vendor_native"), reactive("b")];
    expect(profileQuotaBlock(raw, "agy", "a", "local_session", null)).toMatchObject({
      blocked: true,
      constraint_id: "cooldown:prefix:claude-,gpt-",
      resets_at: FUTURE,
      kind: "cooldown",
    });
    expect(profileQuotaBlock(raw, "agy", "a", "local_session", "gemini-4-carbon-high")).toBeNull();
    expect(profileQuotaBlock(raw, "agy", "b", "local_session", null)).toBeNull();
    // Different credential route on the same profile_id must not bleed when subjectRoute is null.
    const crossRoute = [primary("a", "vendor_native"), reactive("a", "managed_api_key")];
    expect(profileQuotaBlock(crossRoute, "agy", "a", null, null)).toBeNull();

    // Count reads of constraints, separately from filtering snapshot metadata.
    let constraintReads = 0;
    const subjects = new Set<string | null | undefined>();
    const instrument = (snapshot: QuotaSnapshot): QuotaSnapshot => {
      const constraints = snapshot.constraints;
      return Object.defineProperty({ ...snapshot }, "constraints", {
        enumerable: true,
        get() {
          subjects.add(snapshot.subject.subject_id);
          constraintReads += 1;
          return constraints;
        },
      });
    };
    const pool = Array.from({ length: 64 }, (_, i) => `p-${i}`);
    const snapshots = pool.flatMap((id) => [instrument(primary(id)), instrument(reactive(id))]);

    for (const model of ["gemini-4-carbon-high", null]) {
      constraintReads = 0;
      for (const id of pool) {
        subjects.clear();
        const block = profileQuotaBlock(snapshots, "agy", id, "local_session", model);
        if (model === null) expect(block?.blocked).toBe(true);
        else expect(block).toBeNull();
        expect(subjects).toEqual(new Set([id]));
      }
      if (model === null) expect(constraintReads).toBeLessThanOrEqual(400);
      else expect(constraintReads).toBe(128);
    }
  });
});

describe("A4 wiring: rotation and preflight see observed live blocks", () => {
  const a = profile("a");
  const b = profile("b");
  const ready = (...ids: string[]): ReadonlySet<string> => new Set(ids);

  it("nextEligibleProfile skips a candidate whose own windows are still cooling", () => {
    expect(
      nextEligibleProfile([a, b], "cursor", policy, a, [cooldownSnapshot("b")], ready("b")),
    ).toBeNull();
    expect(
      nextEligibleProfile(
        [a, b],
        "cursor",
        policy,
        a,
        [cooldownSnapshot("b", { cooldown_until: PAST })],
        ready("b"),
      )?.profile_id,
    ).toBe("b");
  });

  it("a PINNED profile's live cooldown refuses TYPED for EVERY limit_action — a pin never rotates (D-U6 + A4)", async () => {
    for (const limit_action of ["rotate", "fail", "ask", "auto"] as const) {
      const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
      await expect(
        resolveAccountForRun(
          resolutionCtx({
            pinnedProfile: a,
            registry: [a, b],
            policy: { ...policy, limit_action },
            snapshots: [cooldownSnapshot("a")],
            emit: (type, payload) => events.push({ type, payload }),
          }),
        ),
      ).rejects.toMatchObject({
        code: "subscription_window_exhausted",
        category: "harness_unavailable",
        resetsAt: FUTURE,
      });
      expect(events.map((e) => e.type)).toEqual(["route.profile.headroom_exceeded"]);
      expect(events[0]?.payload).toMatchObject({
        profile_id: "a",
        action: "refuse",
        constraint_id: "cooldown",
        resets_at: FUTURE,
      });
    }
  });

  it("rotation_exhausted names a cooling candidate `cooldown` with its release instant, then refuses TYPED (A5)", () => {
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    // The LEGACY default subject's own live block + a fully-blocked pool is
    // hard evidence (A5 preflight split): the refusal happens BEFORE spawn
    // instead of proceeding into a certain vendor rejection.
    expect(() =>
      preflightDefaultSubject({
        harnessId: "cursor",
        policy,
        registry: [b],
        snapshots: [cooldownSnapshot(null), cooldownSnapshot("b")],
        readyProfileIds: ready("b"),
        defaultRoute: "local_session",
        emit: (type, payload) => events.push({ type, payload }),
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "credential_pool_exhausted",
        category: "harness_unavailable",
        resetsAt: FUTURE,
      }),
    );
    const exhausted = events.find((e) => e.type === "route.profile.rotation_exhausted");
    const candidates = exhausted?.payload["candidates"] as Array<Record<string, unknown>>;
    expect(candidates.find((c) => c["profile_id"] === "b")).toMatchObject({
      rejected: "cooldown",
      resets_at: FUTURE,
      cooldown: { kind: "cooldown", resets_at: FUTURE },
    });
  });

  it("keeps the rowless default's unknown reopening at preflight", async () => {
    const refusal = cooldownSnapshot(null, { id: REOPENING_UNKNOWN_COOLDOWN_ID });
    await expect(
      resolveAccountForRun(resolutionCtx({ snapshots: [cooldownSnapshot(null), refusal] })),
    ).rejects.toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: null,
      problem: { context: { poolCauses: ["unavailable"] } },
    });
  });

  it("the LEGACY default subject fails over to a profile when its own windows are cooling", () => {
    // Unified model: the legacy ladder (a harness with no registered rows)
    // rotates its cooling default onto the next eligible profile — the same
    // A4 block evidence the pool ranking consumes for registered rows.
    expect(
      preflightDefaultSubject({
        harnessId: "cursor",
        policy,
        registry: [b],
        snapshots: [cooldownSnapshot(null)],
        readyProfileIds: ready("b"),
        defaultRoute: "local_session",
        model: null,
        emit: () => {},
      })?.profile_id,
    ).toBe("b");
  });
});

describe("credentialPoolExhausted reset fold (dead-subject exclusion)", () => {
  const SUBJECT_RESET = "2026-09-12T00:00:00.000Z"; // earlier than FUTURE
  const memberRow = (
    id: string,
    resetsAt: string | null,
    over: Partial<PoolExhaustionCandidate> = {},
  ): PoolExhaustionCandidate => ({
    profile_id: id,
    rejected: "cooldown",
    headroom: null,
    cooldown: { resets_at: resetsAt },
    unusable: null,
    ...over,
  });
  const deadSubjectRow: PoolExhaustionCandidate = {
    profile_id: "a",
    rejected: "current",
    headroom: null,
    cooldown: null,
    unusable: { code: "auth_revoked" },
  };
  const resetsAt = (failure: Error): string | null =>
    (failure as Error & { resetsAt: string | null }).resetsAt;

  const current = memberRow("a", FUTURE, { rejected: "current" });
  const dated = { resets_at: "2098-06-01T00:00:00.000Z" };
  const unknown = { resets_at: null, reopening: "unknown" } as const;
  it.each([
    ["unknown in the try", current, unknown, null, ["unavailable"]],
    ["both dated", current, dated, FUTURE, ["quota"]],
    ["no stream date", current, { resets_at: null }, FUTURE, ["quota"]],
    ["unknown in the registry", { ...current, cooldown: unknown }, dated, null, ["unavailable"]],
    ["revoked login", { ...current, unusable: deadSubjectRow.unusable }, unknown, null, ["auth"]],
    ["full reserve", { ...current, ...fullWeeklyHold }, unknown, null, []],
    ["rowless default", null, unknown, null, ["unavailable"]],
  ] as const)(
    "combines the registry and try limits (%s)",
    (_, row, subjectLimit, resetsAt, poolCauses) => {
      const failure = credentialPoolExhausted({
        harnessId: "codex",
        profileId: row?.profile_id ?? null,
        reason: "vendor_limit_rejected",
        candidates: row ? [row] : [],
        subjectLimit,
      });
      expect
        .soft(failure)
        .toMatchObject({ resetsAt, problem: { context: { resetsAt, poolCauses } } });
      if (resetsAt) expect(failure).toHaveProperty("problem.context.quotaResetsAt", resetsAt);
      else {
        expect.soft(failure).not.toHaveProperty("problem.context.quotaResetsAt");
        expect(failure.message).not.toMatch(/earliest pool reset|active quota limit/);
      }
    },
  );

  it.each([
    ["provider cooldown", { resets_at: FUTURE }, {}, FUTURE],
    ["undated block", { resets_at: null }, {}, null],
    ["threshold alone", null, {}, SUBJECT_RESET],
    ["weekly reserve alone", null, { weekly_keep_percent: 20 }, SUBJECT_RESET],
  ] as const)("folds only the controlling reset (%s)", (_, cooldown, reserve, expected) => {
    const failure = credentialPoolExhausted({
      harnessId: "cursor",
      profileId: null,
      reason: "vendor_limit_rejected",
      candidates: [
        memberRow("a", null, {
          rejected: "already_tried",
          headroom: { resets_at: SUBJECT_RESET, used_ratio: 0.95, ...reserve },
          cooldown,
        }),
      ],
      subjectLimit: null,
    });
    expect(failure.resetsAt).toBe(expected);
    expect(failure).toHaveProperty("problem.context.resetsAt", expected);
    expect(failure).toHaveProperty("problem.context.quotaResetsAt", expected);
  });

  it.each([true, false])(
    "includes the subject reset only for a usable credential (revoked=%s)",
    (revoked) => {
      const sibling = memberRow("b", FUTURE);
      const failure = credentialPoolExhausted({
        harnessId: "cursor",
        profileId: "a",
        reason: "vendor_limit_rejected",
        candidates: revoked ? [deadSubjectRow, sibling] : [sibling],
        subjectLimit: { resets_at: SUBJECT_RESET },
        subjectUnusable: revoked ? { code: "auth_revoked" } : null,
      });
      expect(resetsAt(failure)).toBe(revoked ? FUTURE : SUBJECT_RESET);
    },
  );

  it("a dead MEMBER-labeled row neither shapes nor poisons the fold", () => {
    // A dead already-tried row with an UNKNOWN reset would poison the fold to
    // null under the honesty rule; a dead credential's windows are excluded
    // instead, so the living member's reset survives.
    const failure = credentialPoolExhausted({
      harnessId: "cursor",
      profileId: null,
      reason: "structural_pre_progress_failure",
      candidates: [
        memberRow("dead", null, { rejected: "already_tried", unusable: { code: "auth_revoked" } }),
        memberRow("living", FUTURE),
      ],
      subjectLimit: null,
    });
    expect(resetsAt(failure)).toBe(FUTURE);
  });
});
