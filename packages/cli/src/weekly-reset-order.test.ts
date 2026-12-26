/**
 * `profile_policy.order: weekly_reset_first` (INV-135) from the saved setting to
 * the choice, over the readings the daemon's own quota registry keeps. The rule
 * itself is covered in orchestrator weekly-reset-order.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, updateGlobalConfig } from "@claudexor/config";
import { createAccountEvidence } from "@claudexor/daemon";
import {
  ControlSettingsUpdateRequest,
  CredentialProfile,
  type CredentialProfileStatus,
  type HarnessEvent,
  type QuotaConstraint,
  type QuotaSnapshot,
  type QuotaSource,
} from "@claudexor/schema";
import { noProjectRepoRoot } from "@claudexor/util";
import type { QuotaRefreshResult } from "../../daemon/src/quota-poll-lanes.js";
import { QuotaRegistry } from "../../daemon/src/quota-registry.js";
import { resolveAccountForRun } from "../../orchestrator/src/account-resolution.js";
import { profileQuotaBlock } from "../../orchestrator/src/credential-cooldown.js";
import { profileHeadroomBreach } from "../../orchestrator/src/credential-profile-rotation.js";
import { weeklyResetAt } from "../../orchestrator/src/weekly-reset-order.js";
import { accountPoolsProjection } from "./accounts-projection.js";
import { bustLoginCredentialState } from "./credential-status-invalidation.js";
import { commitSettingsUpdate, settingsSnapshot } from "./settings-service.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

const T0 = Date.parse("2026-08-18T00:00:00.000Z");
const WEEK = 604_800;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const root = noProjectRepoRoot();

/** The usage poll of every harness that can date a week. */
const POLL = {
  agy: "agy_command_usage",
  claude: "claude_oauth_usage",
  codex: "codex_app_server",
} as const satisfies Record<string, QuotaSource>;
type Harness = keyof typeof POLL;
/** Every Antigravity window names its group of models; this one also governs a run without a model. */
const MODELS: Record<Harness, Partial<QuotaConstraint>> = {
  agy: { applies_to_model_prefixes: ["gemini-"], applies_to_unspecified_model: true },
  claude: {},
  codex: {},
};

const profile = (id: string, harness_id: Harness = "codex") =>
  CredentialProfile.parse({
    profile_id: id,
    harness_id,
    display_name: id,
    credential_kind: "config_dir_login",
    isolation_locator: `/tmp/claudexor-test/${id}`,
  });
const ready = (row: CredentialProfile): CredentialProfileStatus => ({
  harness_id: row.harness_id,
  profile_id: row.profile_id,
  availability: "available",
  verification: "passed",
  verification_source: "local_store",
  detail: "fixture",
  last_verified_at: null,
});
const quotaWindow = (
  id: string,
  used_ratio: number,
  window_seconds: number,
  resetsAt: number,
): QuotaConstraint => ({
  id,
  label: id,
  applies_to_request_kinds: ["text"],
  used_ratio,
  window_seconds,
  resets_at: iso(resetsAt),
  cooldown_until: null,
});

const imageWeek = (resetsAt: number): QuotaConstraint => ({
  ...quotaWindow("codex:image_gen", 0.2, WEEK, resetsAt),
  applies_to_request_kinds: ["image"],
});
/** The cycle recorded the answer too long after it asked for a denial in it to block. */
const LATE = 5 * MINUTE + 1;

/** One daemon registry over the Codex accounts `ids`. */
const daemon = (...ids: string[]) => daemonOf("codex", ...ids);

/** One daemon registry over `ids`, the vendor's words it hears, and what the engine then picks. */
function daemonOf(harness: Harness, ...ids: string[]) {
  const subject = (id: string) => ({
    harness,
    credential_route: "vendor_native" as const,
    plan_label: null,
    subject_id: id,
  });
  /** What the vendor's usage poll answers about one account now. */
  const answer = (
    id: string,
    used: number,
    resetsAt: number,
    ...more: QuotaConstraint[]
  ): QuotaSnapshot => ({
    subject: subject(id),
    source: POLL[harness],
    observed_at: iso(Date.now()),
    freshness: "fresh",
    constraints: [quotaWindow("codex:secondary", used, WEEK, resetsAt), ...more].map((window) => ({
      ...window,
      ...MODELS[harness],
    })),
  });
  const journal = memoryEventLedger(iso(T0));
  /** What the vendor answers the next refresh cycle, and how long the cycle then takes. */
  let cycle: QuotaRefreshResult & { takesMs: number } = { snapshots: [], takesMs: 0 };
  const payer = (id: string) => `payer-of-${id}`;
  const open = (refreshers: ConstructorParameters<typeof QuotaRegistry>[1]) =>
    new QuotaRegistry(journal, refreshers, undefined, undefined, undefined, {
      currentPayer: payer,
    });
  const registry = open([
    async () => {
      vi.setSystemTime(Date.now() + cycle.takesMs);
      return cycle;
    },
  ]);
  const profiles = ids.map((id) => profile(id, harness));
  updateGlobalConfig((cfg) => ({ ...cfg, credential_profiles: profiles }));
  const at = (minutes: number) => vi.setSystemTime(T0 + minutes * MINUTE);
  const event = (id: string, minutes: number, body: Partial<HarnessEvent>) => {
    at(minutes);
    registry.ingest(harness, {
      session_id: "session-1",
      ts: iso(Date.now()),
      credential_route: "vendor_native",
      credential_profile_id: id,
      ...body,
    });
  };
  return {
    at,
    registry,
    journal,
    /** How many full readings the journal holds, and how many records for the order alone. */
    frames: () => journal.records(0, ["quota.snapshot.upserted"]).length,
    marks: () => journal.records(0, ["quota.poll.undated"]).length,
    restarted: () => open([]),
    /** One usage poll, `minutes` after T0. */
    poll(id: string, minutes: number, used: number, resetsAt: number, ...more: QuotaConstraint[]) {
      at(minutes);
      registry.upsert(answer(id, used, resetsAt, ...more));
    },
    /** A refresh cycle in which the vendor does not answer for the account. */
    async unanswered(id: string, minutes: number) {
      at(minutes);
      const failed = { reason: "refresh_failed" as const, detail: "fixture" };
      const absences = [{ ...failed, subject: subject(id), observed_at: iso(Date.now()) }];
      cycle = { takesMs: 0, snapshots: [], absences };
      await registry.refresh();
    },
    /** One edge of the login window of row `id`, or of a login that names no row, as the daemon's
     * login lifecycle reports it. What the registry shows, and so blocks by, stays the same. */
    login(id: string | null, completed: boolean, platform?: NodeJS.Platform) {
      const shown = JSON.stringify(registry.read());
      bustLoginCredentialState(
        () => registry as unknown as ReturnType<Parameters<typeof bustLoginCredentialState>[0]>,
        createAccountEvidence(),
        { invalidate() {} },
        harness,
        id,
        completed,
        platform,
      );
      expect(JSON.stringify(registry.read())).toBe(shown);
    },
    /** One usage poll through a refresh cycle, as the app-server source delivers it: the account's
     * row of resources and whether its ordinary usage is `allowed`. Its week for images ends a
     * day after the one for text. The cycle records the answer `takesMs` after it asked, with the
     * payer it was read for, or none (`payerId` null) when the reply did not confirm one. */
    async asked(
      id: string,
      minutes: number,
      resetsAt: number,
      allowed: boolean,
      takesMs = 0,
      payerId: string | null = payer(id),
    ) {
      at(minutes);
      const poll = answer(id, 0.5, resetsAt, imageWeek(resetsAt + DAY));
      cycle = {
        takesMs,
        snapshots: [poll],
        resources: [{ target: { harness: "codex", profile_id: id } }],
        codexCreditPayers: payerId
          ? [
              {
                profileId: id,
                payerId,
                observedAt: poll.observed_at,
                ordinaryUsageAllowed: allowed,
              },
            ]
          : [],
      };
      await registry.refresh();
    },
    /** The date the order compares for this account and kind of request. */
    week: (id: string, requestKind: "text" | "image", from = registry) =>
      weeklyResetAt({
        snapshots: from.readAdmission().snapshots,
        profile: profile(id, harness),
        headroomThreshold: 1,
        requestKind,
        now: Date.now(),
      }),
    /** A finished run's own session log about the account it ran on, or what an image answer said.
     * It reaches the registry `minutes` after T0 and was written at minute `readAt`. */
    ran: (
      id: string,
      minutes: number,
      constraint: QuotaConstraint,
      readAt = minutes,
      source: "codex_rollout" | "codex_image_response" = "codex_rollout",
    ) =>
      event(id, minutes, {
        type: "usage",
        ts: iso(T0 + readAt * MINUTE),
        quota: { source, plan_label: null, subject_id: null, constraints: [constraint] },
      }),
    /** The vendor refused text usage and named no reset. */
    refused: (id: string, minutes: number) =>
      event(id, minutes, {
        type: "error",
        error: "usage limit reached",
        rate_limit: {
          resets_at: null,
          retry_delay_ms: null,
          reopening: "unknown",
          applies_to_request_kinds: ["text"],
        },
      }),
    /** Whether anything the registry knows blocks the account now. */
    blocked: (id: string, from = registry) =>
      profileQuotaBlock(from.readAdmission().snapshots, harness, id, "local_session") !== null,
    /** Whether a fresh reading shows the account spent, which holds it back without a reset too. */
    spent: (id: string, from = registry) =>
      profileHeadroomBreach(from.readAdmission().snapshots, harness, id, 1) !== null,
    /** The `next_up` row and an ordinary run's account, which must agree. */
    async choose(from = registry) {
      const { snapshots } = from.readAdmission();
      const policy = loadConfig(root).global.harnesses[harness]?.profile_policy;
      const pools = await accountPoolsProjection(root, createAccountEvidence(), snapshots, {
        statuses: [],
        profiles: profiles.map((row) => ({ profile: row, status: ready(row) })),
      });
      const events: Array<Record<string, unknown>> = [];
      const chosen = await resolveAccountForRun({
        harnessId: harness,
        registry: profiles,
        policy: policy ?? { limit_action: "auto", rotation_eligible: [], headroom_threshold: 1 },
        snapshots,
        quota: { snapshots, absences: [] },
        unusable: [],
        probe: async (row) => ready(row),
        pinnedProfile: null,
        boundProfileId: null,
        threadId: null,
        model: null,
        defaultRoute: "local_session",
        nativeCredentialsDisabled: false,
        authPreference: "subscription",
        notePoolApiKeyRoute: () => undefined,
        emit: (type, payload) => events.push({ type, ...payload }),
      });
      expect(pools.find((pool) => pool.harness_id === harness)?.next_up).toEqual({
        kind: "profile",
        profileId: chosen?.profile_id,
      });
      return [chosen?.profile_id, events.at(-1)?.weekly_resets_at];
    },
  };
}
const save = (profileOrder: string, harness: Harness = "codex") =>
  commitSettingsUpdate(
    root,
    ControlSettingsUpdateRequest.parse({ harnesses: { [harness]: { profileOrder } } }),
  );
/** The owner's reserve is edited in config.yaml; Settings keeps it but cannot write it. */
const reserve = (headroom_threshold: number) =>
  updateGlobalConfig((cfg) => {
    const codex = cfg.harnesses["codex"]!;
    const profile_policy = { ...codex.profile_policy, headroom_threshold };
    return { ...cfg, harnesses: { ...cfg.harnesses, codex: { ...codex, profile_policy } } };
  });

describe("weekly_reset_first over the registry's readings", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(async () => {
    for (const harness of ["agy", "claude", "codex"] as const) await save("default", harness);
    reserve(1);
    vi.useRealTimers();
  });

  it("gives next_up and an ordinary run the same account, from the week that really ends first", async () => {
    const d = daemon("ends-first", "renewed", "unused");
    // Six minutes old at the decision, so stale; its week ends in a day.
    d.poll("ends-first", 0, 0.9, T0 + DAY);
    // A run's log once showed a week ending in twelve hours under another window name. The
    // registry keeps that reading beside the poll that has seen the renewed week since.
    d.ran("renewed", 1, quotaWindow("primary", 0.5, WEEK, T0 + 12 * HOUR));
    d.poll("renewed", 2, 0.01, T0 + 6 * DAY);
    // Never used: the vendor answers "a week from now" on every poll.
    d.poll("unused", 5, 0, T0 + 5 * MINUTE + WEEK * 1000 + 4_000);
    d.at(6);
    expect(
      d.registry.readAdmission().snapshots.filter((s) => s.subject.subject_id === "renewed"),
    ).toHaveLength(2);

    expect(await d.choose()).toEqual(["unused", undefined]);
    await save("weekly_reset_first");
    expect(settingsSnapshot(root)).toMatchObject({
      harnesses: { codex: { profileOrder: "weekly_reset_first" } },
      profileOrders: { codex: ["default", "weekly_reset_first"] },
    });
    expect(await d.choose()).toEqual(["ends-first", iso(T0 + DAY)]);
    await save("default");
    expect(await d.choose()).toEqual(["unused", undefined]);
  });

  it("does not queue an account first after a refusal that named no reset, until it is polled again", async () => {
    const d = daemon("refusing", "other");
    d.poll("refusing", 0, 0.5, T0 + DAY);
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first");
    expect(await d.choose()).toEqual(["refusing", iso(T0 + DAY)]);

    d.refused("refusing", 6);
    d.at(12);
    // The five-minute block is over, and nothing shows that the usage came back.
    expect(d.blocked("refusing")).toBe(false);
    for (const registry of [d.registry, d.restarted()])
      expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);

    // Polled a minute after the next refusal. A run then reports usage into the record that keeps
    // the refusal, and moves its time past the poll; the refusal itself is still the older one.
    d.refused("refusing", 13);
    d.poll("refusing", 14, 0.6, T0 + DAY);
    d.ran("refusing", 15, quotaWindow("secondary", 0.6, WEEK, T0 + DAY));
    d.at(19);
    expect(d.blocked("refusing")).toBe(false);
    for (const registry of [d.registry, d.restarted()])
      expect(await d.choose(registry)).toEqual(["refusing", iso(T0 + DAY)]);
  });

  it("keeps over a restart a poll that answered a refusal with the figures from before it", async () => {
    const d = daemon("refusing", "other");
    d.poll("refusing", 0, 0.5, T0 + DAY);
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first");
    d.refused("refusing", 6);
    const before = d.frames();
    // The same figures again, now after the refusal, and then twice more.
    for (const minutes of [13, 14, 15]) {
      d.poll("refusing", minutes, 0.5, T0 + DAY);
      d.poll("other", minutes, 0.5, T0 + 3 * DAY);
    }
    expect(d.frames()).toBe(before);
    expect(d.marks()).toBe(1);
    for (const registry of [d.registry, d.restarted()])
      expect(await d.choose(registry)).toEqual(["refusing", iso(T0 + DAY)]);
  });

  it("does not queue an account first by an old poll once a run saw it at the owner's reserve", async () => {
    const d = daemon("busy", "other");
    d.poll("busy", 0, 0.5, T0 + DAY);
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first");
    reserve(0.9);
    expect(await d.choose()).toEqual(["busy", iso(T0 + DAY)]);

    d.ran("busy", 1, quotaWindow("primary", 0.95, 18_000, T0 + 2 * HOUR));
    // Six minutes later that reading no longer holds the account back, and proves no recovery.
    d.at(7);
    for (const registry of [d.registry, d.restarted()])
      expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
    // The window has reset.
    d.at(120);
    expect(await d.choose()).toEqual(["busy", iso(T0 + DAY)]);
  });

  // 0: the poll, the reset and the poll after it share one millisecond; the journal orders them.
  it.each([0, 1])(
    "does not date an account by a poll from before its reset %d min later, and keeps the block that poll shows",
    async (minute) => {
      const d = daemon("reset", "other", "spent");
      d.poll("reset", 0, 0.5, T0 + DAY);
      d.poll("other", 0, 0.5, T0 + 3 * DAY);
      d.poll("spent", 0, 0.5, T0 + DAY, quotaWindow("codex:primary", 1, 18_000, T0 + 2 * HOUR));
      await save("weekly_reset_first");
      expect(await d.choose()).toEqual(["reset", iso(T0 + DAY)]);

      // Both accounts are reset, and reading them again fails.
      d.at(minute);
      for (const profile_id of ["reset", "spent"])
        d.registry.invalidateAccountResources({ harness: "codex", profile_id });
      for (const registry of [d.registry, d.restarted()]) {
        expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
        expect([d.blocked("reset", registry), d.blocked("spent", registry)]).toEqual([false, true]);
        expect(registry.read().snapshots.map((s) => [s.subject.subject_id, s.freshness])).toEqual([
          ["reset", "stale"],
          ["other", "fresh"],
          ["spent", "stale"],
        ]);
      }

      d.poll("reset", minute, 0.01, T0 + 2 * DAY);
      for (const registry of [d.registry, d.restarted()])
        expect(await d.choose(registry)).toEqual(["reset", iso(T0 + 2 * DAY)]);
    },
  );

  it("does not queue an account first by a poll that denied ordinary usage, however late it was recorded", async () => {
    const d = daemon("denied", "other");
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first");
    // Another lane held the cycle, which recorded the answer too late to block the account,
    // exactly as before. The same answer a second time writes nothing.
    await d.asked("denied", 0, T0 + DAY, false, LATE);
    const before = d.frames();
    await d.asked("denied", 6, T0 + DAY, false, LATE);
    expect(d.frames()).toBe(before);
    for (const registry of [d.registry, d.restarted()]) {
      expect(d.blocked("denied", registry)).toBe(false);
      expect(
        registry.readAdmission().snapshots.some((snapshot) => snapshot.includedUsageDenied),
      ).toBe(false);
      expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
      // Images are not ordinary usage: the same poll still dates their week.
      expect(d.week("denied", "image", registry)).toBe(T0 + 2 * DAY);
    }
    // A later poll that allows the usage dates the week again, over a restart too.
    await d.asked("denied", 12, T0 + DAY, true);
    for (const registry of [d.registry, d.restarted()])
      expect(await d.choose(registry)).toEqual(["denied", iso(T0 + DAY)]);
  });

  // The figures repeat, and none of these answers may record that the usage is allowed again.
  it.each([
    ["for another payer", 0, "someone-else"],
    ["without a confirmed payer", 0, null],
    ["and recorded late", LATE, undefined],
  ] as const)(
    "keeps over a restart the date of the poll after a denial that ran out, read %s",
    async (_how, takesMs, payerId) => {
      const d = daemon("denied", "other");
      d.poll("other", 0, 0.5, T0 + 3 * DAY);
      await save("weekly_reset_first");
      await d.asked("denied", 0, T0 + DAY, false);
      expect(d.blocked("denied")).toBe(true);
      const before = d.frames();
      await d.asked("denied", 7, T0 + DAY, true, takesMs, payerId);
      for (const registry of [d.registry, d.restarted()]) {
        expect(await d.choose(registry)).toEqual(["denied", iso(T0 + DAY)]);
        expect(d.week("denied", "image", registry)).toBe(T0 + 2 * DAY);
      }
      await d.asked("denied", 14, T0 + DAY, true, takesMs, payerId);
      expect(d.frames()).toBe(before);
      expect(d.marks()).toBe(1);
    },
  );

  // The registry writes the stored poll again, with its latest time, when it outdates what a run
  // read before it.
  it.each([
    ["late", "a run's log", LATE, quotaWindow("secondary", 0.4, WEEK, T0 + DAY), "codex_rollout"],
    ["in time", "a run's log", 0, quotaWindow("secondary", 0.4, WEEK, T0 + DAY), "codex_rollout"],
    ["late", "an image answer", LATE, imageWeek(T0 + 2 * DAY), "codex_image_response"],
    ["in time", "an image answer", 0, imageWeek(T0 + 2 * DAY), "codex_image_response"],
  ] as const)(
    "keeps over a restart a late denial that repeats one recorded %s, once %s arrives with an older reading",
    async (_how, _what, takesMs, window, source) => {
      const d = daemon("denied", "other");
      d.poll("other", 0, 0.5, T0 + 3 * DAY);
      await save("weekly_reset_first");
      await d.asked("denied", 0, T0 + DAY, false, takesMs);
      const before = d.frames();
      await d.asked("denied", 6, T0 + DAY, false, LATE);
      expect(d.frames()).toBe(before);
      d.ran("denied", 12, window, 5, source);
      expect(d.frames()).toBeGreaterThan(before);
      for (const registry of [d.registry, d.restarted()]) {
        expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
        expect(d.week("denied", "image", registry)).toBe(T0 + 2 * DAY);
      }
    },
  );

  it("keeps the week of image requests when a text denial stops blocking", async () => {
    const d = daemon("denied", "other");
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first");
    await d.asked("denied", 0, T0 + DAY, false);
    expect(d.blocked("denied")).toBe(true);
    expect(d.week("denied", "image")).toBe(T0 + 2 * DAY);
    d.at(6);
    for (const registry of [d.registry, d.restarted()]) {
      // No longer blocked, and nothing shows that ordinary usage came back.
      expect(d.blocked("denied", registry)).toBe(false);
      expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
      expect(d.week("denied", "text", registry)).toBeNull();
      expect(d.week("denied", "image", registry)).toBe(T0 + 2 * DAY);
    }
  });

  it.each(["codex", "claude", "agy"] as const)(
    "does not queue a %s row first by the week of whoever was logged in before",
    async (harness) => {
      const d = daemonOf(harness, "relogged", "other");
      d.poll("relogged", 0, 0.5, T0 + DAY, imageWeek(T0 + 2 * DAY));
      d.poll("other", 0, 0.5, T0 + 3 * DAY, imageWeek(T0 + 4 * DAY));
      await save("weekly_reset_first", harness);
      // No row of resources stands behind these polls.
      expect(d.registry.readResources()).toEqual([]);
      expect(await d.choose()).toEqual(["relogged", iso(T0 + DAY)]);
      expect(d.week("relogged", "image")).toBe(T0 + 2 * DAY);

      // The login window opens and closes, and asking the vendor again fails.
      d.at(1);
      d.login("relogged", false);
      d.login("relogged", true);
      await d.unanswered("relogged", 2);
      for (const registry of [d.registry, d.restarted()]) {
        expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
        expect(d.week("relogged", "image", registry)).toBeNull();
        expect(d.week("other", "image", registry)).toBe(T0 + 4 * DAY);
      }

      // The next poll speaks for whoever is logged in now, also over a restart. Its figures repeat.
      const before = [d.frames(), d.marks()] as const;
      for (const minutes of [3, 4])
        d.poll("relogged", minutes, 0.5, T0 + DAY, imageWeek(T0 + 2 * DAY));
      expect([d.frames(), d.marks()]).toEqual([before[0], before[1] + 1]);
      for (const registry of [d.registry, d.restarted()]) {
        expect(await d.choose(registry)).toEqual(["relogged", iso(T0 + DAY)]);
        expect(d.week("relogged", "image", registry)).toBe(T0 + 2 * DAY);
      }
    },
  );

  it("holds an account back after a restart only as long as without the order", async () => {
    const d = daemonOf("claude", "relogged");
    const spent = { ...quotaWindow("five_hour", 1, 18_000, T0), resets_at: null };
    d.poll("relogged", 0, 0.5, T0 + DAY, spent);
    d.at(1);
    d.login("relogged", true);
    const before = d.frames();
    d.poll("relogged", 4, 0.5, T0 + DAY, spent);
    expect(d.frames()).toBe(before);
    d.at(6);
    // The spent window names no reset, so only a poll of the last five minutes holds the account.
    // The process heard one two minutes ago; the journal has the first poll with these figures.
    expect(d.spent("relogged")).toBe(true);
    expect(d.spent("relogged", d.restarted())).toBe(false);
  });

  it.each([
    ["the login window closes", 1],
    ["the next refresh is journaled, though no poll answers", 2],
  ])("keeps a login over a restart when it can only be saved once %s", async (_when, failures) => {
    const d = daemonOf("claude", "relogged", "other");
    d.poll("relogged", 0, 0.5, T0 + DAY);
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first", "claude");
    const write = vi.spyOn(d.journal, "appendBatch");
    for (let failure = 0; failure < failures; failure += 1)
      write.mockImplementationOnce(() => {
        throw new Error("disk full");
      });
    d.at(1);
    d.login("relogged", false);
    d.login("relogged", true);
    expect(await d.choose()).toEqual(["other", iso(T0 + 3 * DAY)]);
    await d.unanswered("relogged", 2);
    expect(await d.choose(d.restarted())).toEqual(["other", iso(T0 + 3 * DAY)]);
    expect(d.marks()).toBe(1);
  });

  // A login that names no row may change every row of its harness; on Windows so does any
  // Antigravity login, whose rows share one store.
  it.each([
    ["codex", null, undefined],
    ["claude", null, undefined],
    ["agy", "first", "win32"],
  ] as const)(
    "dates no %s row after a login that may have changed them all, and keeps their blocks",
    async (harness, id, platform) => {
      const d = daemonOf(harness, "first", "second", "spent");
      d.poll("first", 0, 0.5, T0 + 3 * DAY);
      d.poll("second", 0, 0.5, T0 + DAY);
      d.poll("spent", 0, 0.5, T0 + DAY, quotaWindow("codex:primary", 1, 18_000, T0 + 2 * HOUR));
      d.at(1);
      d.login(id, true, platform);
      for (const registry of [d.registry, d.restarted()]) {
        for (const row of ["first", "second"]) {
          expect(d.week(row, "text", registry)).toBeNull();
          expect(d.blocked(row, registry)).toBe(false);
        }
        expect(d.blocked("spent", registry)).toBe(true);
      }
    },
  );

  it("does not date a Codex row that holds no balance by a poll from before its login", async () => {
    const d = daemon("relogged", "other");
    d.poll("other", 0, 0.5, T0 + 3 * DAY);
    await save("weekly_reset_first");
    // Without a balance the login retires none of the row's quota evidence.
    await d.asked("relogged", 0, T0 + DAY, true);
    expect(d.registry.readResources().map((row) => row.balances.value)).toEqual([null]);
    expect(await d.choose()).toEqual(["relogged", iso(T0 + DAY)]);
    d.at(1);
    d.login("relogged", true);
    for (const registry of [d.registry, d.restarted()]) {
      expect(await d.choose(registry)).toEqual(["other", iso(T0 + 3 * DAY)]);
      expect(d.week("relogged", "image", registry)).toBeNull();
    }
    await d.asked("relogged", 2, T0 + DAY, true);
    for (const registry of [d.registry, d.restarted()])
      expect(await d.choose(registry)).toEqual(["relogged", iso(T0 + DAY)]);
  });
});
