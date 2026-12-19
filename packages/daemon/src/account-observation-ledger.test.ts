import { describe, expect, it } from "vitest";
import { CredentialProfile } from "@claudexor/schema";
import { AccountObservationLedger } from "./account-observation-ledger.js";

const T0 = Date.parse("2026-12-10T18:00:00.000Z");
const MINUTE = 60_000;

function ledgerAt(): { ledger: AccountObservationLedger; clock: { now: number } } {
  const clock = { now: T0 };
  return { ledger: new AccountObservationLedger(() => new Date(clock.now)), clock };
}

function refused(over: Partial<Parameters<AccountObservationLedger["recordRefusal"]>[0]> = {}) {
  return {
    harness_id: "cursor",
    profile_id: "a",
    requested_model: "grok-4.7" as string | null,
    ...over,
  };
}

function substituted(
  over: Partial<Parameters<AccountObservationLedger["recordSubstitution"]>[0]> = {},
) {
  return {
    harness_id: "codex",
    profile_id: "work",
    requested_model: "model-a",
    ...over,
  };
}

function serverFailure(
  over: Partial<Parameters<AccountObservationLedger["recordServerFailure"]>[0]> = {},
) {
  return {
    harness_id: "codex",
    profile_id: "profile-a",
    requested_model: "gpt-6.2-sol",
    account_fingerprint: "shared-fingerprint",
    cause: "overload" as const,
    retry_after_ms: 364_000,
    ...over,
  };
}

describe("AccountObservationLedger (unified bounded ordering memory, INV-135)", () => {
  it("stamps each kind with its own retention and rejects malformed payloads loudly", () => {
    const { ledger } = ledgerAt();
    ledger.recordRefusal(refused());
    ledger.recordSubstitution(substituted());
    ledger.recordServerFailure(serverFailure());

    expect(ledger.liveRefusals()).toEqual([
      {
        ...refused(),
        observed_at: new Date(T0).toISOString(),
        expires_at: new Date(T0 + 60 * MINUTE).toISOString(),
      },
    ]);
    expect(ledger.liveSubstitutions()).toEqual([
      {
        ...substituted(),
        observed_at: new Date(T0).toISOString(),
        expires_at: new Date(T0 + 30 * MINUTE).toISOString(),
      },
    ]);
    expect(ledger.liveOverloads()).toEqual([
      {
        harness_id: "codex",
        profile_id: "profile-a",
        requested_model: "gpt-6.2-sol",
        account_fingerprint: "shared-fingerprint",
        cause: "overload",
        observed_at: new Date(T0).toISOString(),
        expires_at: new Date(T0 + 364_000).toISOString(),
      },
    ]);

    expect(() => ledger.recordRefusal(refused({ profile_id: "" }))).toThrow();
    expect(() =>
      ledger.recordRefusal({ ...refused(), wording: "out of usage" } as unknown as ReturnType<
        typeof refused
      >),
    ).toThrow();
    expect(() =>
      ledger.recordSubstitution({ ...substituted(), made_up: true } as unknown as ReturnType<
        typeof substituted
      >),
    ).toThrow();
    expect(() =>
      ledger.recordServerFailure({ ...serverFailure(), extra: 1 } as unknown as ReturnType<
        typeof serverFailure
      >),
    ).toThrow();
  });

  it("clamps overload retry-after to 15 minutes, skips zero, and retains undated server_error for 15 minutes", () => {
    const { ledger, clock } = ledgerAt();
    ledger.recordServerFailure(
      serverFailure({ profile_id: "a", account_fingerprint: "fp-a", retry_after_ms: 0 }),
    );
    expect(ledger.liveOverloads()).toEqual([]);

    ledger.recordServerFailure(
      serverFailure({ profile_id: "b", account_fingerprint: "fp-b", retry_after_ms: 99 * MINUTE }),
    );
    ledger.recordServerFailure(
      serverFailure({
        profile_id: "c",
        account_fingerprint: "fp-c",
        cause: "server_error",
        retry_after_ms: undefined,
      }),
    );
    expect(ledger.liveOverloads()).toMatchObject([
      {
        profile_id: "b",
        cause: "overload",
        expires_at: new Date(T0 + 15 * MINUTE).toISOString(),
      },
      {
        profile_id: "c",
        cause: "server_error",
        expires_at: new Date(T0 + 15 * MINUTE).toISOString(),
      },
    ]);

    clock.now = T0 + 15 * MINUTE - 1;
    expect(ledger.liveOverloads()).toHaveLength(2);
    clock.now = T0 + 15 * MINUTE;
    expect(ledger.liveOverloads()).toEqual([]);
  });

  it("keys refusals with null default model distinct from empty string and clears on service while keeping substitutions", () => {
    const { ledger } = ledgerAt();
    ledger.recordRefusal(refused());
    ledger.recordRefusal(refused({ requested_model: null }));
    ledger.recordRefusal(refused({ requested_model: "" }));
    ledger.recordRefusal(refused({ profile_id: "b" }));
    const otherRefusals = ledger.liveRefusals();
    expect(otherRefusals).toHaveLength(4);

    ledger.recordSubstitution(substituted({ profile_id: "a", requested_model: "gpt-6.2-sol" }));
    ledger.recordServerFailure(
      serverFailure({
        profile_id: "a",
        account_fingerprint: "fp-shared",
        requested_model: "gpt-6.2-sol",
      }),
    );
    ledger.recordRefusal(
      refused({
        harness_id: "codex",
        profile_id: "a",
        requested_model: "gpt-6.2-sol",
        account_fingerprint: "fp-shared",
      }),
    );

    const observed = { harness_id: "codex", profile_id: "a", requested_model: "gpt-6.2-sol" };
    expect(ledger.liveRefusals()).toContainEqual(expect.objectContaining(observed));
    expect(ledger.liveOverloads()).toMatchObject([observed]);
    // Matching service on an alias sharing the fingerprint clears refused + server, never substituted.
    ledger.clearServed("codex", "a_alias", "gpt-6.2-sol", "fp-shared");
    expect(ledger.liveOverloads()).toEqual([]);
    expect(ledger.liveRefusals()).toEqual(otherRefusals);
    expect(ledger.liveSubstitutions()).toHaveLength(1);
  });

  it("enforces credential generation and operation ordering on late completions across all kinds", () => {
    const { ledger } = ledgerAt();
    const olderFailure = ledger.bind("codex", "a");
    const newerService = ledger.bind("codex", "a");
    ledger.clearServed("codex", "a", "gpt-6.2-sol", "fp-a", newerService);

    // Older in-flight overload/refusal cannot undo newer matching service.
    ledger.recordServerFailure(
      serverFailure({ profile_id: "a", account_fingerprint: "fp-a" }),
      olderFailure,
    );
    ledger.recordRefusal(
      refused({
        harness_id: "codex",
        profile_id: "a",
        requested_model: "gpt-6.2-sol",
        account_fingerprint: "fp-a",
      }),
      olderFailure,
    );
    expect(ledger.liveOverloads()).toEqual([]);
    expect(ledger.liveRefusals()).toEqual([]);

    // Credential mutation voids outstanding bindings (including substitutions!).
    const staleSub = ledger.bind("codex", "work");
    ledger.clearSubject("codex", "work");
    ledger.recordSubstitution(substituted(), staleSub);
    expect(ledger.liveSubstitutions()).toEqual([]);
  });

  it("keeps per-kind 64-row capacity isolated so overload waves never evict refusals or substitutions", () => {
    const { ledger, clock } = ledgerAt();
    ledger.recordRefusal(refused({ profile_id: "keep-refusal" }));
    ledger.recordSubstitution(substituted({ profile_id: "keep-sub" }));
    for (let i = 0; i < 64 + 10; i += 1) {
      clock.now = T0 + i;
      ledger.recordServerFailure(
        serverFailure({ profile_id: `p${i}`, account_fingerprint: `fp-${i}` }),
      );
    }
    expect(ledger.liveOverloads()).toHaveLength(64);
    expect(ledger.liveRefusals().map((o) => o.profile_id)).toEqual(["keep-refusal"]);
    expect(ledger.liveSubstitutions().map((o) => o.profile_id)).toEqual(["keep-sub"]);
  });

  it("discloses duplicate verified identities among enabled subscription rows without auto-disabling", () => {
    const { ledger } = ledgerAt();
    const row = (id: string, enabled = true) =>
      CredentialProfile.parse({
        profile_id: id,
        harness_id: "codex",
        display_name: id,
        credential_kind: "config_dir_login",
        isolation_locator: `/tmp/profiles/${id}`,
        enabled,
      });
    const profiles = [
      row("profile-b"),
      row("profile-a"),
      row("other-profile"),
      row("disabled_alias", false),
    ];
    ledger.noteFingerprint("codex", "profile-a", "shared-fingerprint");
    ledger.noteFingerprint("codex", "profile-b", "shared-fingerprint");
    ledger.noteFingerprint("codex", "disabled_alias", "shared-fingerprint");
    ledger.noteFingerprint("codex", "other-profile", "other-fp");

    expect(ledger.duplicateIdentities(profiles)).toEqual([
      {
        harness_id: "codex",
        account_fingerprint: "shared-fingerprint",
        profile_ids: ["profile-a", "profile-b"],
      },
    ]);
    expect(profiles.map((p) => p.enabled)).toEqual([true, true, true, false]);
  });

  it("inside an open login window records nothing and returns NaN generation", () => {
    let open: string | null = null;
    const ledger = new AccountObservationLedger(
      () => new Date(T0),
      (harness) => harness === open,
    );
    const before = ledger.generation("codex", "a");
    open = "codex";
    ledger.recordServerFailure(serverFailure({ profile_id: "a" }));
    ledger.recordSubstitution(substituted({ profile_id: "a" }));
    ledger.recordRefusal(refused({ harness_id: "codex", profile_id: "a" }));
    expect(ledger.live()).toEqual([]);
    expect(Number.isNaN(ledger.generation("codex", "a"))).toBe(true);
    ledger.recordRefusal(refused({ harness_id: "claude", profile_id: "a" }));
    expect(ledger.liveRefusals().map((o) => o.harness_id)).toEqual(["claude"]);
    open = null;
    expect(ledger.generation("codex", "a")).toBe(before);
  });

  it("enforces order-fenced clearServed, dated server_error TTL, zero-delay replacement, alias contributor retention and namespace separation", () => {
    const { ledger } = ledgerAt();
    // 1. Dated server_error honors clamped retry_after_ms; newer zero delay clears it.
    const firstErr = ledger.bind("codex", "a");
    ledger.recordServerFailure(
      serverFailure({
        profile_id: "a",
        account_fingerprint: "fp-shared",
        cause: "server_error",
        retry_after_ms: 2_000,
      }),
      firstErr,
    );
    expect(ledger.liveOverloads()[0]?.expires_at).toBe(new Date(T0 + 2_000).toISOString());
    const zeroErr = ledger.bind("codex", "a");
    ledger.recordServerFailure(
      serverFailure({
        profile_id: "a",
        account_fingerprint: "fp-shared",
        cause: "overload",
        retry_after_ms: 0,
      }),
      zeroErr,
    );
    expect(ledger.liveOverloads()).toEqual([]);

    // 2. Older in-flight success on A must NOT erase a newer overload on alias B.
    const olderSuccess = ledger.bind("codex", "a");
    const newerOverload = ledger.bind("codex", "b");
    ledger.recordServerFailure(
      serverFailure({ profile_id: "b", account_fingerprint: "fp-shared", retry_after_ms: 60_000 }),
      newerOverload,
    );
    ledger.clearServed("codex", "a", "gpt-6.2-sol", "fp-shared", olderSuccess);
    expect(ledger.liveOverloads()).toHaveLength(1);

    // 3. When both A and B contributed to fp-shared, clearing subject B preserves the shared row for A.
    const aContrib = ledger.bind("codex", "a");
    ledger.recordServerFailure(
      serverFailure({ profile_id: "a", account_fingerprint: "fp-shared", retry_after_ms: 90_000 }),
      aContrib,
    );
    ledger.clearSubject("codex", "b");
    expect(ledger.liveOverloads()).toMatchObject([
      { profile_id: "a", account_fingerprint: "fp-shared" },
    ]);

    // Remove the latest writer too: the earlier contributor must remain.
    ledger.recordServerFailure(
      serverFailure({ profile_id: "b", account_fingerprint: "fp-shared" }),
      ledger.bind("codex", "b"),
    );
    expect(ledger.liveOverloads()).toMatchObject([
      { profile_id: "b", account_fingerprint: "fp-shared" },
    ]);
    ledger.clearSubject("codex", "b");
    expect(ledger.liveOverloads()).toMatchObject([
      { profile_id: "a", account_fingerprint: "fp-shared" },
    ]);

    // 4. Pre-seeded profile-keyed refusal on alias_x is cleared when alias_y serves after fingerprint seeding.
    ledger.recordRefusal({
      harness_id: "codex",
      profile_id: "alias_x",
      requested_model: "gpt-6.2-sol",
    });
    ledger.noteFingerprint("codex", "alias_x", "fp-xy");
    ledger.noteFingerprint("codex", "alias_y", "fp-xy");
    ledger.clearServed("codex", "alias_y", "gpt-6.2-sol", "fp-xy");
    expect(ledger.liveRefusals()).toEqual([]);

    // 5. A 64-hex profile id equal to another account's fingerprint never collides.
    const hexFp = "a".repeat(64);
    ledger.recordServerFailure(
      serverFailure({ profile_id: "real-a", account_fingerprint: hexFp, retry_after_ms: 30_000 }),
    );
    ledger.recordServerFailure(
      serverFailure({ profile_id: hexFp, account_fingerprint: null, retry_after_ms: 30_000 }),
    );
    expect(
      ledger.liveOverloads().filter((o) => o.profile_id === "real-a" || o.profile_id === hexFp),
    ).toHaveLength(2);
    // 6. Older in-flight failure cannot resurrect a server mark cleared by a newer zero-delay response.
    const lateFailure = ledger.bind("codex", "c1");
    const newerZero = ledger.bind("codex", "c2");
    ledger.recordServerFailure(
      serverFailure({
        profile_id: "c2",
        account_fingerprint: "fp-c",
        cause: "overload",
        retry_after_ms: 0,
      }),
      newerZero,
    );
    ledger.recordServerFailure(
      serverFailure({
        profile_id: "c1",
        account_fingerprint: "fp-c",
        cause: "overload",
        retry_after_ms: 60_000,
      }),
      lateFailure,
    );
    expect(ledger.liveOverloads().filter((o) => o.account_fingerprint === "fp-c")).toEqual([]);
  });
});
