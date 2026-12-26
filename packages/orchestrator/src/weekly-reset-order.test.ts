/**
 * `profile_policy.order: weekly_reset_first` (INV-135): the one date it compares
 * and the two places that compare it, the unpinned pool and account rotation.
 * The setting only reorders accounts each path already found eligible, so every
 * case also states what the default order does with the same evidence.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessRunSpec,
  type CredentialProfile,
  type PreProgressRefusalObservation,
  type QuotaAdmissionSnapshot,
  type QuotaConstraint,
  type QuotaSnapshot,
  type QuotaSource,
} from "@claudexor/schema";
import { rankAccountPool, selectFromAccountPool } from "./account-pool.js";
import { rotateSpecOnTypedLimit, type ProfilePolicy } from "./credential-profile-rotation.js";
import { nextEligibleProfile } from "./next-eligible-profile.js";
import { compareWeeklyResets, weeklyResetAt } from "./weekly-reset-order.js";

const NOW = Date.parse("2026-08-18T00:01:00Z");
const WEEK = 604_800;
const order = "weekly_reset_first" as const;
/** An instant `days` after the decision, and one `minutes` before it. */
const at = (days: number) => new Date(NOW + days * 86_400_000).toISOString();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const row = (id: string, over: Partial<CredentialProfile> = {}): CredentialProfile => ({
  profile_id: id,
  harness_id: "claude",
  display_name: id,
  credential_kind: "config_dir_login",
  isolation_locator: `/tmp/claudexor-test/profiles/claude-${id}`,
  secret_ref: null,
  enabled: true,
  created_at: null,
  ...over,
});
const paidRow = (id: string) =>
  row(id, { credential_kind: "api_key", isolation_locator: null, secret_ref: `anthropic:${id}` });

const weekly = (resets_at: string | null, over: Partial<QuotaConstraint> = {}): QuotaConstraint =>
  ({
    id: "seven_day",
    label: "Weekly",
    used_ratio: 0.5,
    window_seconds: WEEK,
    resets_at,
    cooldown_until: null,
    ...over,
  }) as QuotaConstraint;
const short = (used_ratio: number): QuotaConstraint =>
  weekly(at(0.1), { id: "five_hour", label: "5 hour", used_ratio, window_seconds: 18_000 });

function usage(
  id: string,
  constraints: QuotaConstraint[],
  over: Partial<QuotaSnapshot> = {},
): QuotaSnapshot {
  return {
    subject: {
      harness: "claude",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: id,
    },
    constraints,
    source: "claude_oauth_usage",
    observed_at: ago(1),
    freshness: "fresh",
    ...over,
  };
}
/** What a run reports on the way: a reading stamped when it arrived. */
const reported = (id: string, constraints: QuotaConstraint[], observed_at: string) =>
  usage(id, constraints, { source: "claude_api_retry", observed_at });
/** A usage refusal with no reopening time, met `minutes` ago and rechecked five minutes later. */
const undatedRefusal = (minutes: number, over: Partial<QuotaConstraint> = {}): QuotaConstraint => ({
  id: "cooldown:reopening_unknown",
  label: "Cooldown",
  used_ratio: null,
  window_seconds: null,
  resets_at: null,
  cooldown_until: ago(minutes - 5),
  ...over,
});
const refused = (profile_id: string, observed_at: string): PreProgressRefusalObservation => ({
  harness_id: "claude",
  profile_id,
  requested_model: "sonnet",
  observed_at,
  expires_at: "2099-01-01T00:00:00.000Z",
});

describe("the weekly reset an account is compared by", () => {
  const read = (
    snapshots: QuotaSnapshot | QuotaSnapshot[],
    over: Partial<Parameters<typeof weeklyResetAt>[0]> = {},
  ) =>
    weeklyResetAt({
      snapshots: [snapshots].flat(),
      profile: row("a"),
      headroomThreshold: 1,
      now: NOW,
      ...over,
    });

  it("is the reset of a measured seven-day window, whatever the window is called", () => {
    expect(read(usage("a", [weekly(at(2))]))).toBe(Date.parse(at(2)));
    expect(read(usage("a", [weekly(at(2), { id: "primary", label: "Included" })]))).toBe(
      Date.parse(at(2)),
    );
  });

  it.each<[string, QuotaSnapshot]>([
    [
      "a window only named weekly",
      usage("a", [weekly(at(2), { window_seconds: null }), weekly(at(2), { window_seconds: 1 })]),
    ],
    ["a monthly window", usage("a", [weekly(at(2), { window_seconds: 2_592_000 })])],
    ["unmeasured usage", usage("a", [weekly(at(2), { used_ratio: null })])],
    ["no date", usage("a", [weekly(null)])],
    ["a date that has passed", usage("a", [weekly(at(-1))])],
    ["a reset at this very instant", usage("a", [weekly(at(0))])],
    ["an unreadable date", usage("a", [weekly("soon")])],
    ["a stale date that has passed", usage("a", [weekly(at(-1))], { observed_at: ago(4000) })],
    ["evidence of unknown freshness", usage("a", [weekly(at(2))], { freshness: "unknown" })],
    ["another account's window", usage("b", [weekly(at(2))])],
    [
      "the paid route's window",
      usage("a", [weekly(at(2))], {
        subject: {
          harness: "claude",
          credential_route: "managed_api_key",
          plan_label: null,
          subject_id: "a",
        },
      }),
    ],
    ["another model's window", usage("a", [weekly(at(2), { applies_to_models: ["opus"] })])],
    ["an image-only window", usage("a", [weekly(at(2), { applies_to_request_kinds: ["image"] })])],
  ])("is unknown for %s", (_name, snapshot) => {
    expect(read(snapshot, { model: "sonnet" })).toBeNull();
  });

  it("dates a week that has started, never the moving week of an unused account", () => {
    /** A poll `minutes` ago that put the reset `ms` after itself, with 0% used either way. */
    const polled = (minutes: number, ms: number) =>
      usage(
        "a",
        [weekly(new Date(Date.parse(ago(minutes)) + ms).toISOString(), { used_ratio: 0 })],
        { observed_at: ago(minutes) },
      );
    // Unused: every poll answers "a week from now", 4 seconds after it asked in
    // #343, so the date moves with the poll and lands just past seven days.
    for (const minutes of [1, 4, 90]) expect(read(polled(minutes, WEEK * 1000 + 4_000))).toBeNull();
    expect(read(polled(1, WEEK * 1000))).toBeNull();
    // Started by a request 46 seconds before the poll: the date now stands still.
    expect(read(polled(1, WEEK * 1000 - 46_000))).toBe(NOW - 60_000 + WEEK * 1000 - 46_000);
  });

  it("compares a whole-second reset with the whole second the poll asked in, and returns it exactly", () => {
    const asked = (resets: string, observed_at = "2026-08-17T12:00:00.100Z") =>
      read(usage("a", [weekly(resets, { used_ratio: 0 })], { observed_at }));
    // Codex drops the milliseconds: "a week from now", asked at .100, comes back as .000.
    expect(asked("2026-08-24T12:00:00.000Z")).toBeNull();
    expect(asked("2026-08-24T12:00:00Z", "2026-08-17T12:00:00.999Z")).toBeNull();
    expect(asked("2026-08-24T11:59:59Z")).toBe(Date.parse("2026-08-24T11:59:59Z"));
    // A reset that carries milliseconds is compared as it stands.
    expect(asked("2026-08-24T12:00:00.100Z")).toBeNull();
    expect(asked("2026-08-24T12:00:00.099Z")).toBe(Date.parse("2026-08-24T12:00:00.099Z"));
  });

  it.each<[string, QuotaSource, boolean]>([
    ["codex", "codex_app_server", true],
    ["claude", "claude_oauth_usage", true],
    ["agy", "agy_command_usage", true],
    ["codex", "codex_app_server_event", false],
    ["codex", "codex_rollout", false],
    ["claude", "claude_rate_limit_event", false],
    ["claude", "claude_statusline", false],
    // A poll speaks for its own vendor only.
    ["codex", "claude_oauth_usage", false],
  ])("for %s, a %s reading 3 seconds into a window: %s", (harness_id, source, dates) => {
    // At 0% used, a poll shows a week that has started. A reading a run delivers may only be
    // three seconds late with the answer "a week from now".
    const resets = new Date(Date.parse(ago(1)) - 3_000 + WEEK * 1000).toISOString();
    const reading = usage("a", [weekly(resets, { used_ratio: 0 })], {
      subject: { ...usage("a", []).subject, harness: harness_id },
      source,
    });
    expect(read(reading, { profile: row("a", { harness_id }) })).toBe(
      dates ? Date.parse(resets) : null,
    );
  });

  it("believes the latest poll alone, whatever a run reported before or after it", () => {
    const poll = usage("a", [weekly(at(6), { id: "codex:secondary" })], { observed_at: ago(3) });
    const others = [
      usage("a", [weekly(at(2))], { observed_at: ago(9) }),
      reported("a", [weekly(at(1), { id: "primary" })], ago(9)),
      reported("a", [weekly(at(4), { id: "secondary" })], ago(1)),
    ];
    expect(read([poll, ...others])).toBe(Date.parse(at(6)));
    expect(read([...others, poll])).toBe(Date.parse(at(6)));
    // Without that window the poll dates nothing, and no older reading speaks for it.
    expect(read([usage("a", [short(0.1)], { observed_at: ago(3) }), ...others])).toBeNull();
  });

  it("keeps the date of a started week when the poll goes stale", () => {
    for (const over of [{ observed_at: ago(6) }, { observed_at: ago(2 * 24 * 60) }])
      expect(read(usage("a", [weekly(at(1))], over))).toBe(Date.parse(at(1)));
    expect(read(usage("a", [weekly(at(1))], { freshness: "stale" }))).toBe(Date.parse(at(1)));
  });

  it.each(["the poll", "a run since"])(
    "gives no date to an account %s saw at the owner's reserve, until that window resets",
    (witness) => {
      const seen = (window: QuotaConstraint, minutes = 10) => {
        const asked = { observed_at: ago(30) };
        return read(
          witness === "the poll"
            ? usage("a", [window, weekly(at(1))], asked)
            : [usage("a", [weekly(at(1))], asked), reported("a", [window], ago(minutes))],
          { headroomThreshold: 0.9, model: "claude-sonnet-5" },
        );
      };
      expect(seen(short(0.89))).toBe(Date.parse(at(1)));
      expect(seen(short(0.9))).toBeNull();
      expect(seen({ ...short(0.92), resets_at: null })).toBeNull();
      expect(seen({ ...short(0.92), resets_at: ago(1) })).toBe(Date.parse(at(1)));
      // Another model's window, or another kind of request, holds nothing back here.
      for (const over of [
        { applies_to_model_prefixes: ["claude-opus-"] },
        { applies_to_request_kinds: ["image" as const] },
      ])
        expect(seen({ ...short(0.92), ...over })).toBe(Date.parse(at(1)));
      // The poll answers whatever was read before it asked.
      if (witness === "a run since") expect(seen(short(0.92), 30)).toBe(Date.parse(at(1)));
    },
  );

  it("gives no date after a refusal that named no reset, until a later poll", () => {
    const polled = (minutes: number) => usage("a", [weekly(at(1))], { observed_at: ago(minutes) });
    // The five-minute block of a refusal 12 minutes ago is over; the refusal is still on record.
    const refusal = (over: Partial<QuotaConstraint> = {}) =>
      reported("a", [undatedRefusal(12, over)], ago(12));
    const model = "claude-sonnet-5";
    // As for every other refusal, a read of the same instant is not a later one.
    for (const minutes of [20, 12])
      expect(read([polled(minutes), refusal()], { model })).toBeNull();
    for (const minutes of [10, 1])
      expect(read([polled(minutes), refusal()], { model })).toBe(Date.parse(at(1)));
    for (const over of [
      { applies_to_model_prefixes: ["claude-opus-"] },
      { applies_to_request_kinds: ["image" as const] },
    ])
      expect(read([polled(20), refusal(over)], { model })).toBe(Date.parse(at(1)));
    // A run's later reading keeps the refusal in one record with itself, stamped anew. The
    // refusal's own recheck still says when it was met, so the poll in between answers it.
    const carried = reported("a", [weekly(at(1)), undatedRefusal(12)], ago(1));
    for (const minutes of [10, 5])
      expect(read([polled(minutes), carried], { model })).toBe(Date.parse(at(1)));
    expect(read([polled(20), carried], { model })).toBeNull();
  });

  it("gives no date by a poll the registry says dates no week for this request", () => {
    const polled = (datesNoWeek: QuotaAdmissionSnapshot["datesNoWeek"]) => ({
      ...usage("a", [
        weekly(at(1), { applies_to_request_kinds: ["text"] }),
        weekly(at(2), { id: "images", applies_to_request_kinds: ["image"] }),
      ]),
      datesNoWeek,
    });
    expect(read(polled(undefined))).toBe(Date.parse(at(1)));
    // After a login nobody knows whose week the poll shows.
    for (const requestKind of [undefined, "text", "image"] as const)
      expect(read(polled("any_request"), { requestKind })).toBeNull();
    // A denial of ordinary usage says nothing about image generation.
    for (const requestKind of [undefined, "text"] as const)
      expect(read(polled("ordinary_usage"), { requestKind })).toBeNull();
    expect(read(polled("ordinary_usage"), { requestKind: "image" })).toBe(Date.parse(at(2)));
    // Only the latest poll speaks, so an older one's word is gone with it.
    const older = { ...polled("any_request"), observed_at: ago(9) };
    expect(read([older, polled(undefined)])).toBe(Date.parse(at(1)));
  });

  it("takes the soonest window that governs this model and request, as an instant", () => {
    const windows = usage("a", [
      weekly(at(5)),
      weekly(at(3), { id: "seven_day_opus", applies_to_model_prefixes: ["claude-opus-"] }),
      weekly(at(1), { id: "images", applies_to_request_kinds: ["image"] }),
    ]);
    expect(read(windows, { model: "claude-opus-5" })).toBe(Date.parse(at(3)));
    expect(read(windows, { model: "claude-sonnet-5" })).toBe(Date.parse(at(5)));
    expect(read(windows, { model: "claude-sonnet-5", requestKind: "image" })).toBe(
      Date.parse(at(1)),
    );
  });

  it("compares instants, not date strings, and puts a missing date last", () => {
    const moscow = Date.parse("2026-08-20T03:00:00+03:00");
    expect(compareWeeklyResets(moscow, Date.parse("2026-08-20T00:00:00Z"))).toBe(0);
    // Later as text, earlier in time.
    expect(compareWeeklyResets(moscow, Date.parse("2026-08-20T00:30:00Z"))).toBeLessThan(0);
    expect(compareWeeklyResets(moscow, Date.parse("2026-08-20T00:00:00.001Z"))).toBeLessThan(0);
    expect(compareWeeklyResets(null, moscow)).toBeGreaterThan(0);
    expect(compareWeeklyResets(moscow, null)).toBeLessThan(0);
    expect(compareWeeklyResets(null, null)).toBe(0);
  });
});

describe("the unpinned pool under weekly_reset_first", () => {
  const pool = (
    snapshots: QuotaSnapshot[],
    over: Partial<Parameters<typeof selectFromAccountPool>[0]> = {},
  ) => {
    const ids = ["a", "b", "c", "d"];
    return {
      registry: ids.map((id) => row(id)),
      harnessId: "claude",
      snapshots,
      readyProfileIds: new Set(ids),
      headroomThreshold: 1,
      model: "sonnet" as string | null,
      ...over,
    };
  };
  /** The same pool in the default order and under the setting. */
  const orders = (args: ReturnType<typeof pool>) => ({
    byDefault: rankAccountPool(args).map((c) => c.profile.profile_id),
    weekly: rankAccountPool({ ...args, order }).map((c) => c.profile.profile_id),
  });

  it("puts the soonest week first over headroom, then undated accounts in the default order", () => {
    const args = pool([
      usage("a", [short(0.1), weekly(at(6), { used_ratio: 0.1 })]),
      usage("b", [short(0.2), weekly(at(1), { used_ratio: 0.9 })]),
      // No week was reported for c; d has no evidence at all.
      usage("c", [short(0)]),
    ]);
    expect(orders(args)).toEqual({ byDefault: ["c", "a", "b", "d"], weekly: ["b", "a", "c", "d"] });
    expect(selectFromAccountPool({ ...args, order })).toMatchObject({
      outcome: "selected",
      candidate: {
        profile: { profile_id: "b" },
        verdict: { kind: "fresh_headroom", headroom: expect.closeTo(0.1) },
        weeklyReset: Date.parse(at(1)),
      },
    });
    // The default ranking carries no trace of the setting.
    expect(rankAccountPool(args)[0]).toEqual({
      profile: args.registry[2],
      verdict: { kind: "fresh_headroom", headroom: 1 },
    });
  });

  it("lets stale evidence date a week, and prove nothing else", () => {
    const args = pool(
      [
        usage("a", [weekly(at(6), { used_ratio: 0.1 })]),
        usage("b", [weekly(at(1), { used_ratio: 0.9 })], { observed_at: ago(6) }),
      ],
      { registry: [row("a"), row("b")] },
    );
    expect(orders(args)).toEqual({ byDefault: ["a", "b"], weekly: ["b", "a"] });
    for (const setting of [undefined, order])
      expect(
        rankAccountPool({ ...args, order: setting }).find((c) => c.profile.profile_id === "b"),
      ).toMatchObject({ verdict: { kind: "unknown" } });
    // Usage last seen at the owner's reserve does not lead the queue by going stale.
    expect(orders({ ...args, headroomThreshold: 0.9 }).weekly).toEqual(["a", "b"]);
  });

  it("leaves equal weeks and undated accounts to the default order", () => {
    const sameWeek = [
      usage("a", [weekly("2026-08-20T03:00:00+03:00", { used_ratio: 0.8 })]),
      usage("b", [weekly("2026-08-20T00:00:00Z", { used_ratio: 0.2 })]),
    ];
    // c and d have unknown quota: the one that last served the model leads.
    const lastService = { orders: () => new Map([["d", 7]]) };
    expect(orders(pool(sameWeek, { lastService }))).toEqual({
      byDefault: ["b", "a", "d", "c"],
      weekly: ["b", "a", "d", "c"],
    });
  });

  it("never routes to a blocked account because its week ends first", () => {
    const args = pool([
      usage("a", [weekly(at(6))]),
      // b's short window is spent, c is cooling down, d reached the saved reserve.
      usage("b", [short(1), weekly(at(1))]),
      usage("c", [weekly(at(1)), { ...short(0), id: "cooldown", cooldown_until: at(0.1) }]),
      usage("d", [weekly(at(1), { used_ratio: 0.95 })]),
    ]);
    const reserved = { ...args, headroomThreshold: 0.9 };
    expect(orders(reserved)).toEqual({
      byDefault: ["a", "b", "c", "d"],
      weekly: ["a", "b", "c", "d"],
    });
    expect(selectFromAccountPool({ ...reserved, order })).toMatchObject({
      candidate: { profile: { profile_id: "a" } },
    });
  });

  it("keeps the ranking of spent accounts, so a credit choice does not depend on the setting", () => {
    const spent = ["a", "b", "c", "d"].map((id, i) =>
      usage(id, [weekly(at(4 - i * 0.5), { used_ratio: 1 })]),
    );
    expect(orders(pool(spent))).toEqual({
      byDefault: ["a", "b", "c", "d"],
      weekly: ["a", "b", "c", "d"],
    });
    const terminal = selectFromAccountPool(pool(spent));
    expect(terminal).toMatchObject({ outcome: "exhausted", resets_at: at(2.5) });
    expect(selectFromAccountPool({ ...pool(spent), order })).toEqual(terminal);
  });

  it("lets a recent refusal mark and a verified $0 account outrank the week", () => {
    const snapshots = [
      usage("a", [weekly(at(1))]),
      usage("b", [weekly(at(2))]),
      usage("c", [weekly(at(3))]),
      usage("d", [weekly(at(4))]),
    ];
    // Marked accounts follow the clean ones and keep their turns, oldest mark first.
    const refusals = [refused("a", ago(0.5)), refused("b", ago(0.8))];
    expect(orders(pool(snapshots, { refusals })).weekly).toEqual(["c", "d", "b", "a"]);
    // A withheld $0 Ask starts with the accounts its vendor proof entitles.
    const entitled = pool(snapshots, { entitledProfileIds: new Set(["d", "c"]) });
    expect(selectFromAccountPool({ ...entitled, order })).toMatchObject({
      candidate: { profile: { profile_id: "c" } },
    });
  });

  it("orders by the week of the requested model, and never lets an API key in", () => {
    // a's own week for Opus ends in five hours, its general one in six days; b's ends tomorrow.
    const opusWeek = weekly(at(5 / 24), {
      id: "seven_day_opus",
      applies_to_model_prefixes: ["claude-opus-"],
    });
    const snapshots = [
      usage("a", [weekly(at(6)), opusWeek]),
      usage("b", [weekly(at(1))]),
      usage("paid", [weekly(at(0.1))]),
    ];
    const args = pool(snapshots, {
      registry: [row("a"), row("b"), paidRow("paid")],
      readyProfileIds: new Set(["a", "b", "paid"]),
    });
    expect(orders({ ...args, model: "claude-opus-5" }).weekly).toEqual(["a", "b"]);
    for (const model of ["claude-sonnet-5", null])
      expect(orders({ ...args, model }).weekly).toEqual(["b", "a"]);
  });

  it("changes nothing on a harness that has no usage poll, whatever its config says", () => {
    const onCursor = (id: string) => row(id, { harness_id: "cursor" });
    const args = pool([], { harnessId: "cursor", registry: [onCursor("a"), onCursor("b")] });
    expect(rankAccountPool({ ...args, order })).toEqual(rankAccountPool(args));
  });
});

describe("account rotation under weekly_reset_first", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => row(id)) as [
    CredentialProfile,
    CredentialProfile,
    CredentialProfile,
    CredentialProfile,
  ];
  const policy: ProfilePolicy = {
    limit_action: "rotate",
    rotation_eligible: [],
    headroom_threshold: 1,
  };
  const ids = new Set(["a", "b", "c", "d"]);
  /** The next target after `a`, in the default order and under the setting. */
  const next = (snapshots: QuotaSnapshot[], over: Partial<ProfilePolicy> = {}, tried = "") =>
    [{}, { order }].map(
      (setting) =>
        nextEligibleProfile(
          [a, b, c, d],
          "claude",
          { ...policy, ...over, ...setting },
          a,
          snapshots,
          ids,
          new Set(tried ? [tried] : []),
          "sonnet",
        )?.profile_id ?? null,
    );

  it("moves to the eligible account whose week ends first instead of the first in the list", () => {
    const weeks = [
      usage("b", [weekly(at(6))]),
      usage("c", [weekly(at(3))]),
      usage("d", [weekly(at(1))]),
    ];
    expect(next(weeks)).toEqual(["b", "d"]);
    // An account this run already tried stays out, as before.
    expect(next(weeks, {}, "d")).toEqual(["b", "c"]);
    // rotation_eligible still decides who takes part.
    expect(next(weeks, { rotation_eligible: ["b", "c"] })).toEqual(["b", "c"]);
    // The requested model's own week, five hours from its end, goes before d's general one.
    const sonnetWeek = weekly(at(5 / 24), { id: "sonnet", applies_to_models: ["sonnet"] });
    const forSonnet = [weeks[0]!, usage("c", [weekly(at(6)), sonnetWeek]), weeks[2]!];
    expect(next(forSonnet)).toEqual(["b", "c"]);
  });

  it("keeps the configured order for equal and unknown weeks, and passes over blocked accounts", () => {
    expect(next([])).toEqual(["b", "b"]);
    const list = { rotation_eligible: ["d", "c", "b"] };
    expect(next([], list)).toEqual(["d", "d"]);
    const equal = [usage("b", [weekly(at(2))]), usage("c", [weekly(at(2))])];
    expect(next(equal, list)).toEqual(["d", "c"]);
    const blocked = [
      usage("b", [weekly(at(6))]),
      usage("c", [weekly(at(3))]),
      usage("d", [short(1), weekly(at(1))]),
    ];
    expect(next(blocked)).toEqual(["b", "c"]);
  });

  it("puts an account that recently refused this model behind the others", async () => {
    const weeks = [
      usage("b", [weekly(at(6))]),
      usage("c", [weekly(at(3))]),
      usage("d", [weekly(at(1))]),
    ];
    const rotate = async (over: Partial<ProfilePolicy>, ...marked: string[]) => {
      const softEvidence = vi.fn(() => ({ refusals: marked.map((id) => refused(id, ago(1))) }));
      const rotated = await rotateSpecOnTypedLimit({
        spec: HarnessRunSpec.parse({
          session_id: "ses-1",
          intent: "implement",
          prompt: "do it",
          cwd: "/tmp/claudexor-test",
          model_hint: "sonnet",
          credential_profile: a,
        }),
        harnessId: "claude",
        attemptId: "a01",
        policy: { ...policy, ...over },
        registry: [a, b, c, d],
        quotaSnapshots: () => weeks,
        probeReadyProfiles: async () => ids,
        softEvidence,
        triedProfiles: new Set(),
        markers: { sawAgentProgress: false, fileChanges: 0 },
        sawTypedLimit: true,
        sawRetryable: false,
        attemptErrored: true,
        deliverableEmpty: true,
        lastLimit: null,
        emit: () => {},
        newSessionId: () => "ses-2",
      });
      const target = rotated && !("poolExhausted" in rotated) ? rotated.credential_profile : null;
      return [target?.profile_id, softEvidence.mock.calls.length];
    };
    expect(await rotate({ order })).toEqual(["d", 1]);
    expect(await rotate({ order }, "d")).toEqual(["c", 1]);
    // With every candidate marked the week decides again.
    expect(await rotate({ order }, "b", "c", "d")).toEqual(["d", 1]);
    // The default order is the list, whichever way it runs, and never reads a mark.
    expect(await rotate({}, "b")).toEqual(["b", 0]);
    expect(await rotate({ rotation_eligible: ["d", "c", "b"] }, "d")).toEqual(["d", 0]);
  });

  it("compares the week of the model the work goes on with, once a run that named none made progress", () => {
    /** A weekly window of one model family; `own`: the family the account answers with by default. */
    const family = (prefix: string, resets: string, own: boolean) =>
      weekly(resets, {
        id: prefix,
        applies_to_model_prefixes: [prefix],
        applies_to_unspecified_model: own,
      });
    const weeks = [
      // b's default is Opus, whose week ends tomorrow. Its Sonnet week ends in six days.
      usage("b", [family("claude-opus-", at(1), true), family("claude-sonnet-", at(6), false)]),
      usage("c", [family("claude-sonnet-", at(2), true)]),
    ];
    const sonnet = "claude-sonnet-5";
    const target = (
      soft: { continuesOn?: string; marked?: string } = {},
      model: string | null = null,
      setting: Partial<ProfilePolicy> = { order },
    ) => {
      const softEvidence = vi.fn(() => ({
        continuesOn: soft.continuesOn,
        refusals: soft.marked ? [{ ...refused(soft.marked, ago(1)), requested_model: sonnet }] : [],
      }));
      const next = nextEligibleProfile(
        [a, b, c],
        "claude",
        { ...policy, ...setting },
        a,
        weeks,
        ids,
        new Set(),
        model,
        softEvidence,
      );
      return [next?.profile_id, softEvidence.mock.calls.length];
    };
    // Nothing attested, as before progress: each account is dated by its own default.
    expect(target()).toEqual(["b", 1]);
    expect(target({ continuesOn: sonnet })).toEqual(["c", 1]);
    // The marks are read for the same model: c just refused it.
    expect(target({ continuesOn: sonnet, marked: "c" })).toEqual(["b", 1]);
    expect(target({ marked: "c" })).toEqual(["b", 1]);
    // A model the run named itself is the one compared, whatever a try attested.
    expect(target({ continuesOn: sonnet }, "claude-opus-5")).toEqual(["b", 1]);
    // The default order reads none of it.
    expect(target({ continuesOn: sonnet }, null, {})).toEqual(["b", 0]);
    expect(target({ continuesOn: sonnet }, null, { rotation_eligible: ["c", "b"] })).toEqual([
      "c",
      0,
    ]);
  });

  it("stays within the credential kind the run is paying with", () => {
    const [k1, k2] = [paidRow("k1"), paidRow("k2")];
    const weeks = [usage("k1", [weekly(at(1))]), usage("b", [weekly(at(3))])];
    const ready = new Set(["k1", "k2", "b"]);
    const target = (current: CredentialProfile) =>
      nextEligibleProfile([k1, k2, b], "claude", { ...policy, order }, current, weeks, ready)
        ?.profile_id;
    expect(target(a)).toBe("b");
    expect(target(k1)).toBe("k2");
  });

  it.each<[string, (id: string) => CredentialProfile]>([
    ["a harness that has no usage poll", (id) => row(id, { harness_id: "cursor" })],
    ["paid API keys", paidRow],
  ])("keeps the configured order for %s and reads no mark", (_name, make) => {
    const [x, y, z] = [make("x"), make("y"), make("z")];
    const subject = { ...usage("z", []).subject, harness: x.harness_id };
    const paidWeek = usage("z", [weekly(at(1))], {
      subject: { ...subject, credential_route: "managed_api_key" },
    });
    const softEvidence = vi.fn(() => ({
      refusals: [{ ...refused("y", ago(1)), harness_id: x.harness_id }],
    }));
    const target = nextEligibleProfile(
      [x, y, z],
      x.harness_id,
      { ...policy, order },
      x,
      [paidWeek],
      new Set(["x", "y", "z"]),
      new Set(),
      "sonnet",
      softEvidence,
    );
    expect([target?.profile_id, softEvidence.mock.calls.length]).toEqual(["y", 0]);
  });
});
