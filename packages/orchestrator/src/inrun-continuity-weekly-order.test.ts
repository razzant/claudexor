/**
 * `profile_policy.order: weekly_reset_first` (INV-135) inside a run, through the real
 * orchestrator and an offline fake harness: the account that takes work over after a limit.
 * The rule itself is covered in weekly-reset-order.test.ts. The last block calls the rotation's
 * choice directly, for the limits a run would only repeat.
 */
import { describe, expect, it, vi } from "vitest";
import { CredentialProfile, type QuotaConstraint, type QuotaSnapshot } from "@claudexor/schema";
import { limit, run, seedSession } from "./inrun-continuity.test-support.js";
import { nextEligibleProfile } from "./next-eligible-profile.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const GEMINI = "gemini-3.7-flash-low";
const CLAUDE = "claude-sonnet-4-6";

/** Antigravity quota records as of now. */
function records() {
  const asked = Date.now();
  const at = (ms: number) => new Date(asked + ms).toISOString();
  /** One weekly window of an Antigravity model group; `own`: the group of the account's `/model`. */
  const week = (
    group: "gemini" | "claude",
    days: number,
    own: boolean,
    used = 0.3,
  ): QuotaConstraint => ({
    id: `${group}-weekly`,
    label: "Weekly",
    applies_to_model_prefixes: [`${group}-`],
    applies_to_unspecified_model: own,
    used_ratio: used,
    window_seconds: 604_800,
    resets_at: at(days * DAY),
    cooldown_until: null,
  });
  const poll = (id: string, ...constraints: QuotaConstraint[]): QuotaSnapshot => ({
    subject: {
      harness: "agy",
      credential_route: "vendor_native",
      plan_label: null,
      subject_id: id,
    },
    source: "agy_command_usage",
    observed_at: at(0),
    freshness: "fresh",
    constraints,
  });
  /** What `Third-party quota reached` left on an account a run met it on: no usage figure, only
   * the time until which Claude and GPT are refused there. `resets`: the `Resets in 3h` the vendor
   * named, or null when it named none and the engine rechecks in five minutes. */
  const thirdPartyRefusal = (id: string, resets: number | null = 3 * HOUR): QuotaSnapshot => ({
    ...poll(id, {
      id: `cooldown:${resets === null ? "reopening_unknown:" : ""}model:claude-opus-4-6-thinking,claude-sonnet-4-6,gpt-oss-120b-medium`,
      label: "Cooldown",
      applies_to_models: ["claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
      applies_to_model_prefixes: ["claude-", "gpt-"],
      used_ratio: null,
      window_seconds: null,
      resets_at: resets === null ? null : at(resets),
      cooldown_until: at(resets ?? 5 * MINUTE),
    }),
    source: "agy_rate_limit",
  });
  return { week, poll, thirdPartyRefusal };
}

/** A run that names no model. Account `a` attests `attested` and meets its limit, after it
 * worked or before; any other account finishes. Returns who ran, and with which model. */
async function handOver(scenario: {
  profiles: string[];
  attested: string;
  worked: boolean;
  snapshots: QuotaSnapshot[];
  profileOrder?: "weekly_reset_first";
  headroomThreshold?: number;
}) {
  const o = await run({
    mode: "ask",
    harnessId: "agy",
    profiles: scenario.profiles,
    // An account starts on its own selection.
    model: null,
    profileOrder: scenario.profileOrder,
    headroomThreshold: scenario.headroomThreshold,
    models: async () =>
      [GEMINI, CLAUDE].map((id) => ({ id, label: null, context_window: null, routes: null })),
    snapshots: scenario.snapshots,
    script: function* ({ profile, spec, emit }) {
      if (profile === "a") {
        seedSession(spec.cwd, "a", "sid-work");
        yield emit({
          type: "started",
          observed_model: scenario.attested,
          payload: { native_session_id: "sid-work" },
        });
        if (scenario.worked)
          yield emit({ type: "tool_call", tool: { name: "Read", kind: "file" } });
        yield* limit(emit);
        return;
      }
      yield emit({ type: "started", payload: { native_session_id: "sid-work" } });
      yield emit({ type: "message", text: "finished", final: true });
      yield emit({ type: "completed" });
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("succeeded");
  return o.spawns.map((spawn) => [spawn.profile, spawn.model]);
}

describe("weekly_reset_first inside a run", () => {
  it("hands work that hit a limit to the account whose week for the attested model ends first", async () => {
    const { week, poll } = records();
    /** Who ran, and with which model, when account `a` met its limit before or after it worked. */
    const handedOver = (worked: boolean, profileOrder?: "weekly_reset_first") =>
      handOver({
        profiles: ["a", "b", "c"],
        attested: GEMINI,
        worked,
        profileOrder,
        snapshots: [
          poll("a", week("gemini", 0.5, true)),
          // b's own selection is Claude, whose week ends tomorrow. Its Gemini week ends in six days.
          poll("b", week("claude", 1, true), week("gemini", 6, false)),
          poll("c", week("gemini", 2, true)),
        ],
      });
    // Work that began goes on with Gemini wherever it lands, so Gemini's week is the one compared.
    expect(await handedOver(true)).toEqual([
      ["a", null],
      ["b", GEMINI],
    ]);
    expect(await handedOver(true, "weekly_reset_first")).toEqual([
      ["a", null],
      ["c", GEMINI],
    ]);
    // Before any work nothing is carried over: the next account starts on its own selection,
    // and is compared by that selection's week.
    expect(await handedOver(false, "weekly_reset_first")).toEqual([
      ["a", null],
      ["b", null],
    ]);
  });

  // In both tests below the work began on Claude. Without a model b answers with Gemini, so the
  // check made for a run that named none passes b, whatever b holds against Claude.

  it("keeps an account that refuses the attested model for now behind one that takes it", async () => {
    const { week, poll, thirdPartyRefusal } = records();
    const handedOver = (profileOrder?: "weekly_reset_first") =>
      handOver({
        // The configured list has c before b.
        profiles: ["a", "c", "b"],
        attested: CLAUDE,
        worked: true,
        profileOrder,
        snapshots: [
          poll("a", week("claude", 0.5, true)),
          // b's Claude week is the first to end, but Claude is refused there for three more hours.
          poll("b", week("gemini", 6, true), week("claude", 1, false)),
          thirdPartyRefusal("b"),
          poll("c", week("gemini", 5, true), week("claude", 2, false)),
        ],
      });
    const onC = [
      ["a", null],
      ["c", CLAUDE],
    ];
    expect(await handedOver()).toEqual(onC);
    // On b the work would stop: an account that refuses work already begun ends the run.
    expect(await handedOver("weekly_reset_first")).toEqual(onC);
  });

  it("does not send work on to an account past its saved reserve for the attested model", async () => {
    const { week, poll } = records();
    const handedOver = (profileOrder?: "weekly_reset_first") =>
      handOver({
        profiles: ["a", "b", "c"],
        attested: CLAUDE,
        worked: true,
        profileOrder,
        headroomThreshold: 0.9,
        snapshots: [
          poll("a", week("claude", 0.5, true)),
          poll("b", week("gemini", 6, true), week("claude", 1, false, 0.95)),
          // c was never polled: it has no date to be compared by.
        ],
      });
    // The default order is the configured list, as before.
    expect(await handedOver()).toEqual([
      ["a", null],
      ["b", CLAUDE],
    ]);
    expect(await handedOver("weekly_reset_first")).toEqual([
      ["a", null],
      ["c", CLAUDE],
    ]);
  });
});

describe("weekly_reset_first: the rotation target for the model the work goes on with", () => {
  const [a, b, c] = ["a", "b", "c"].map((id) =>
    CredentialProfile.parse({
      profile_id: id,
      harness_id: "agy",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: `/nonexistent/store-${id}`,
    }),
  ) as [CredentialProfile, CredentialProfile, CredentialProfile];
  type Limits = (r: ReturnType<typeof records>) => QuotaSnapshot[];
  /** The target after `a` for work that goes on with Claude in a run that named no model, and
   * how often the marks were read. `marked`: an account that just refused Claude. */
  const target = (
    snapshots: QuotaSnapshot[],
    setting: { order?: "weekly_reset_first"; list?: string[]; marked?: string } = {},
  ) => {
    const softEvidence = vi.fn(() => ({
      continuesOn: CLAUDE,
      refusals: [setting.marked].flatMap((id) =>
        id === undefined
          ? []
          : {
              harness_id: "agy",
              profile_id: id,
              requested_model: CLAUDE,
              observed_at: new Date(Date.now() - MINUTE).toISOString(),
              expires_at: new Date(Date.now() + 10 * MINUTE).toISOString(),
            },
      ),
    }));
    const next = nextEligibleProfile(
      [a, b, c],
      "agy",
      {
        limit_action: "rotate",
        rotation_eligible: setting.list ?? [],
        headroom_threshold: 1,
        ...(setting.order ? { order: setting.order } : {}),
      },
      a,
      snapshots,
      new Set(["a", "b", "c"]),
      new Set(),
      null,
      softEvidence,
    );
    return [next?.profile_id, softEvidence.mock.calls.length];
  };
  const order = "weekly_reset_first" as const;

  // b answers with Gemini when no model is named, so each of these limits on Claude leaves it
  // eligible. c was never polled and has no date.
  it.each<[string, Limits]>([
    [
      "a refusal with a reset time",
      (r) => [
        r.poll("b", r.week("gemini", 6, true), r.week("claude", 1, false)),
        r.thirdPartyRefusal("b"),
      ],
    ],
    [
      "a refusal that names no reopening time",
      (r) => [
        r.poll("b", r.week("gemini", 6, true), r.week("claude", 1, false)),
        r.thirdPartyRefusal("b", null),
      ],
    ],
    [
      "a spent week",
      (r) => [r.poll("b", r.week("gemini", 6, true), r.week("claude", 1, false, 1))],
    ],
  ])("passes over an account that holds %s for that model", (_name, limits) => {
    const snapshots = limits(records());
    expect(target(snapshots, { order })).toEqual(["c", 1]);
    // The default order is the configured list and reads nothing more.
    expect(target(snapshots)).toEqual(["b", 0]);
  });

  it("still names a target when each one is refused for that model, in the configured order", () => {
    const r = records();
    // c's Claude week ends first: a refused target is not compared by its date.
    const snapshots = [
      r.poll("b", r.week("gemini", 6, true), r.week("claude", 2, false)),
      r.thirdPartyRefusal("b"),
      r.poll("c", r.week("gemini", 6, true), r.week("claude", 1, false)),
      r.thirdPartyRefusal("c"),
    ];
    expect(target(snapshots, { order })).toEqual(["b", 1]);
    expect(target(snapshots, { order, list: ["c", "b"] })).toEqual(["c", 1]);
  });

  it("tries an account that recently refused the model before one that is known to refuse it", () => {
    const r = records();
    // b comes first in the list, and neither account is compared by a date: c was never polled.
    const snapshots = [
      r.poll("b", r.week("gemini", 6, true), r.week("claude", 1, false)),
      r.thirdPartyRefusal("b"),
    ];
    expect(target(snapshots, { order, marked: "c" })).toEqual(["c", 1]);
  });
});
