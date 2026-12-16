import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { selectModelFamilyVariant, type HarnessAdapter } from "@claudexor/core";
import { createFakeHarness } from "@claudexor/harness-fake";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  isModelFamilySelector,
  type HarnessModel,
  type HarnessRunSpec,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { Orchestrator } from "./orchestrator.js";
// The daemon's own reader of a run's final/failure.yaml (cross-package, as the CLI tests do).
import { readFailure } from "../../control-api/src/run-card-facts.js";

/**
 * W1 residual 1 for reviewer seats, through a real `Orchestrator.run` (agent
 * mode, one author, one `family/<key>` reviewer seat): the seat's member is the
 * one its account's own preparation chose, judged by that account's quota,
 * both when the panel is admitted (before candidate cost) and at the seat's
 * actual dispatch. Accounts a, b, c list different levels of `grok-4.7`, so
 * "high" is `grok-4.7-high` on a, `grok-4.7-medium` on b and `grok-4.7-low` on c.
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

const CATALOGS: Record<string, string[]> = {
  a: ["grok-4.7-low", "grok-4.7-high", "grok-4.7-low-fast", "grok-4.7-high-fast"],
  b: ["grok-4.7-low", "grok-4.7-medium", "grok-4.7-low-fast", "grok-4.7-medium-fast"],
  c: ["grok-4.7-low", "grok-4.7-xhigh"],
};

/** `models` null = the whole account cools; `until` is the cooldown's end. */
function cooled(
  profileId: string,
  models: string[] | null,
  until = "2099-01-01T00:00:00.000Z",
): QuotaSnapshot {
  return {
    subject: {
      harness: "carrier",
      credential_route: "vendor_native",
      subject_id: profileId,
      plan_label: null,
    },
    constraints: [
      {
        id: `cooldown-${profileId}`,
        label: "model cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: until,
        applies_to_models: models,
      },
    ],
    source: "cursor_rate_limit",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  } as QuotaSnapshot;
}

function repo(
  paidFallback: "never" | "when_unavailable",
  harnesses?: Record<string, unknown>,
): string {
  const root = mkdtempSync(join(tmpdir(), "family-account-reviewers-"));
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
  const profiles = ["a", "b", "c"].map((id) => {
    mkdirSync(join(root, "homes", id), { recursive: true });
    return CredentialProfile.parse({
      profile_id: id,
      harness_id: "carrier",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: join(root, "homes", id),
    });
  });
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      routing: { paid_fallback: paidFallback },
      credential_profiles: profiles,
      ...(harnesses ? { harnesses } : {}),
    }),
  );
  return root;
}

/** The run's one author; `runs` counts its sends (a candidate's spend). */
function author(runs: { count: number }): HarnessAdapter {
  const fake = createFakeHarness("fake-implement");
  return {
    ...fake,
    id: "author",
    async discover() {
      const manifest = await fake.discover();
      return HarnessManifest.parse({
        ...manifest,
        id: "author",
        kind: "local_cli",
        auth_modes: ["local_session"],
        capabilities: { ...manifest.capabilities, review: false, synthesize: false },
      });
    },
    async doctor() {
      // A verified native login: an included route, eligible under paid_fallback "never".
      return ConformanceReport.parse({
        harness_id: "author",
        status: "ok",
        enabled_intents: ["implement", "repair"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      });
    },
    async *run(spec) {
      runs.count += 1;
      const common = { session_id: spec.session_id, ts: new Date().toISOString() };
      yield { ...common, type: "started" };
      writeFileSync(join(spec.cwd, "change.txt"), "change from author\n");
      yield { ...common, type: "message", text: "Changed the fixture." };
      yield { ...common, type: "completed" };
    },
  };
}

interface Prepared {
  profile: string;
  allowPaid: boolean | undefined;
  preference: string | null | undefined;
}

/** A model-id effort reviewer (Cursor-like): each account's own list, read on
 * each preparation (counted), resolved by the ONE resolver. `unreadOnce`: the
 * first read of a's list fails (no rows), every later read succeeds. */
function reviewer(
  opts: {
    unreadOnce?: boolean;
    id?: string;
    family?: string;
    live?: boolean;
    beforeNativeSend?: (spec: HarnessRunSpec) => void;
    /** Accounts whose own readiness probe reports them signed out. */
    signedOut?: readonly string[];
  } = {},
) {
  const id = opts.id ?? "carrier";
  const prepared: Prepared[] = [];
  const sent: Array<{ profile: string | null; native: string | null }> = [];
  let unread = opts.unreadOnce === true;
  const adapter: HarnessAdapter = {
    id,
    effortParameter: "--model",
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: opts.family ?? "cursor",
        access_profiles_supported: ["readonly"],
        capabilities: {
          review: true,
          read_files: true,
          known_models: [],
          model_inventory_absence: "advisory",
        },
      });
    },
    // The Auto panel spawns only on an account's own live read (never a guess).
    ...(opts.live
      ? {
          models: async (spec) =>
            (CATALOGS[spec?.credentialProfile?.profile_id ?? ""] ?? []).map(
              (model) => ({ id: model, label: null, origin: "live" }) as never,
            ),
        }
      : {}),
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["review"],
      });
    },
    async probeCredentialProfile(profile) {
      const out = opts.signedOut?.includes(profile.profile_id);
      return {
        profile_id: profile.profile_id,
        harness_id: "carrier",
        availability: out ? "unavailable" : "available",
        verification: out ? "failed" : "passed",
        verification_source: "local_store",
        ...(out ? { detail: "not signed in" } : {}),
        last_verified_at: new Date().toISOString(),
      };
    },
    prepareProcessing: async (spec) => {
      const profile = spec.credentialProfile?.profile_id ?? "default";
      prepared.push({ profile, allowPaid: spec.allowPaid, preference: spec.preference });
      let listed: HarnessModel[] = (CATALOGS[profile] ?? []).map(
        (id) => ({ id, label: null, origin: "live" }) as never,
      );
      if (unread && profile === "a") {
        unread = false;
        listed = [];
      }
      const level = isModelFamilySelector(spec.model)
        ? selectModelFamilyVariant(spec.effort, spec.model, listed, "the list read failed")
        : { model: spec.model, effort: undefined };
      return {
        model: level.model,
        receipt: {
          requested: spec.preference ?? null,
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
      opts.beforeNativeSend?.(spec);
      sent.push({
        profile: spec.credential_profile?.profile_id ?? null,
        native: spec.processing?.submittedNative ?? spec.model_hint ?? null,
      });
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        // fixture fidelity: the harness reports the model and account it ran
        observed_model: spec.processing?.submittedNative ?? undefined,
        credential_route: "vendor_native",
        ...(spec.credential_profile
          ? { credential_profile_id: spec.credential_profile.profile_id }
          : {}),
      };
      yield { type: "message", session_id: spec.session_id, ts, text: "```json\n[]\n```" };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
  return { adapter, prepared, sent };
}

async function review(args: {
  model: string;
  /** The seat's own effort; the run asks "low", so a "high" member proves own > run. */
  effort: string;
  /** `dispatch`: a's list was read again, by the seat's own dispatch preparation. */
  snapshots: (phase: { dispatch: boolean }) => QuotaSnapshot[];
  pin?: string;
  paidFallback?: "never" | "when_unavailable";
  unreadOnce?: boolean;
  /** No configured panel: the Auto panel, the family selector as carrier's
   * default model, a native `other` family after it, the run's effort `runEffort`. */
  auto?: { runEffort: string };
  /** The seat's accounts answer a live catalog read (`models()`). */
  live?: boolean;
  headroomThreshold?: number;
  beforeNativeSend?: (spec: HarnessRunSpec) => void;
}) {
  const root = repo(
    args.paidFallback ?? "when_unavailable",
    args.auto || args.headroomThreshold !== undefined
      ? {
          carrier: {
            ...(args.auto ? { default_model: args.model } : {}),
            ...(args.headroomThreshold !== undefined
              ? { profile_policy: { headroom_threshold: args.headroomThreshold } }
              : {}),
          },
        }
      : undefined,
  );
  const seat = reviewer({
    unreadOnce: args.unreadOnce,
    live: Boolean(args.auto || args.live),
    beforeNativeSend: args.beforeNativeSend,
  });
  const other = reviewer({ id: "other", family: "openai" });
  const preflight: string[] = [];
  const authorRuns = { count: 0 };
  // A one-family panel has no cross-family verdict (`review` stays "not_run");
  // each seat's own outcome is its reviewer.completed / reviewer.failed event.
  const seats: Array<Record<string, unknown>> = [];
  const result = await new Orchestrator({
    registry: new Map<string, HarnessAdapter>([
      ["author", author(authorRuns)],
      ["carrier", seat.adapter],
      ...(args.auto ? [["other", other.adapter] as const] : []),
    ]),
    ...(args.auto
      ? {}
      : {
          reviewerPanel: [
            {
              harness: "carrier",
              model: args.model,
              effort: args.effort,
              ...(args.pin ? { credentialProfileId: args.pin } : {}),
            },
          ],
        }),
    quotaSnapshots: () =>
      args.snapshots({ dispatch: seat.prepared.filter((p) => p.profile === "a").length > 1 }),
  }).run({
    repoRoot: root,
    prompt: "Make a change",
    mode: "agent",
    harnesses: ["author"],
    effort: args.auto?.runEffort ?? "low",
    review: true,
    synthesis: "never",
    onEvent: (event) => {
      if (event.type === "review.preflight")
        preflight.push(
          ...((event.payload as { ignored_settings?: string[] }).ignored_settings ?? []),
        );
      if (event.type === "reviewer.completed" || event.type === "reviewer.failed")
        seats.push({ type: event.type, ...(event.payload as Record<string, unknown>) });
    },
  });
  // No reviewer send ever carries a selector or an id its account does not list.
  for (const send of seat.sent) {
    expect(isModelFamilySelector(send.native)).toBe(false);
    expect(CATALOGS[send.profile ?? ""] ?? []).toContain(send.native);
  }
  const reviewerErrors = (): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name === "metadata.json") {
          const meta = JSON.parse(readFileSync(path, "utf8")) as { error?: string };
          if (meta.error) found.push(meta.error);
        }
      }
    };
    walk(join(result.runDir, "reviews"));
    return found;
  };
  return {
    result,
    ...seat,
    otherSent: other.sent,
    preflight,
    seats,
    reviewerErrors,
    authorSends: () => authorRuns.count,
  };
}

describe("a family reviewer seat is judged by the member its account resolves", () => {
  it.each([0.85, 0.17])(
    "a late internal reviewer native write keeps the saved reserve at %s",
    async (used) => {
      const snapshot = cooled("a", ["grok-4.7-high"]);
      const window = snapshot.constraints[0]!;
      window.cooldown_until = null;
      window.used_ratio = 0.7;
      let nativeBoundaries = 0;
      let hasCreditHook = false;
      const run = await review({
        model: "family/grok-4.7",
        effort: "high",
        pin: "a",
        headroomThreshold: 0.8,
        snapshots: () => [snapshot],
        beforeNativeSend(spec) {
          nativeBoundaries++;
          hasCreditHook = Boolean(spec.extra["beforeAccountCreditSend"]);
          const assertQuota = spec.extra["assertNativeSendQuota"] as (
            actual: HarnessRunSpec,
            model: string,
          ) => void;
          // Quota changes after the seat's own asynchronous admission and budget callback.
          window.used_ratio = used;
          assertQuota(spec, "grok-4.7-high");
        },
      });
      expect(run.authorSends()).toBe(1);
      expect(nativeBoundaries).toBe(1);
      expect(hasCreditHook).toBe(false);
      expect(run.sent).toHaveLength(used > 0.8 ? 0 : 1);
      if (used > 0.8)
        expect(run.reviewerErrors().join("\n")).toContain("the saved quota reserve was reached");
    },
  );

  it("heterogeneous lists: a's spent High moves the unpinned seat to b's Medium before any send", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high"])],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.seats).toMatchObject([
      { type: "reviewer.completed", credential_profile_id: "b", observed_model: "grok-4.7-medium" },
    ]);
    // Admission prepared a (spent member), then b; the dispatch re-prepared on b.
    expect(run.prepared.map((p) => p.profile)).toEqual(["a", "b", "b"]);
    // Own effort "high" (not the run's "low") placed b's member.
    expect(run.sent).toEqual([{ profile: "b", native: "grok-4.7-medium" }]);
    expect(run.authorSends()).toBe(1);
  });

  it("a cooldown on the seat's member that appears by dispatch refuses that dispatch: nothing sent", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: ({ dispatch }) => (dispatch ? [cooled("a", ["grok-4.7-high"])] : []),
    });
    expect(run.prepared.map((p) => p.profile)).toEqual(["a", "a"]);
    expect(run.sent).toEqual([]);
    // Nothing was known before the candidate: it ran, the late window refused the seat.
    expect(run.authorSends()).toBe(1);
    expect(run.seats).toMatchObject([{ type: "reviewer.failed", credential_profile_id: "a" }]);
    expect(run.reviewerErrors().join("\n")).toContain(
      'cannot send "grok-4.7-high", the member its family selector resolved to',
    );
  });

  it("a pinned seat never moves: its known spent member refuses the run before the candidate", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      pin: "a",
      snapshots: () => [cooled("a", ["grok-4.7-high"])],
    });
    expect(run.prepared.map((p) => p.profile)).toEqual(["a"]);
    expect(run.authorSends()).toBe(0);
    expect(run.sent).toEqual([]);
    expect(run.seats).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.result.candidates).toEqual([]);
    expect(run.result.summary).toContain('cannot send "grok-4.7-high"');
    // The account's own typed quota refusal, read by the daemon's failure reader.
    expect(
      readFailure({ id: "job-review", state: "failed", runDir: run.result.runDir }),
    ).toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: "2099-01-01T00:00:00.000Z",
    });
  });

  it("every eligible account's own member spent: the run is refused before the candidate", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [
        cooled("a", ["grok-4.7-high"]),
        cooled("b", ["grok-4.7-medium"]),
        cooled("c", ["grok-4.7-low", "grok-4.7-xhigh"]),
      ],
    });
    // Each account was prepared once, on its own list; none was sent anything.
    expect(run.prepared.map((p) => p.profile)).toEqual(["a", "b", "c"]);
    expect(run.authorSends()).toBe(0);
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.result.candidates).toEqual([]);
    // Several accounts, every resolved member spent: the ordinary pool verdict
    // with the earliest reset, never one account's code standing for the pool.
    expect(
      readFailure({ id: "job-review", state: "failed", runDir: run.result.runDir }),
    ).toMatchObject({ code: "credential_pool_exhausted", resetsAt: "2099-01-01T00:00:00.000Z" });
  });

  it("a's member opens tomorrow, b's and c's whole accounts sooner: the pool's earliest reopening", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [
        cooled("a", ["grok-4.7-high"], "2099-06-01T00:00:00.000Z"),
        cooled("b", null, "2098-01-01T00:00:00.000Z"),
        cooled("c", null, "2098-06-01T00:00:00.000Z"),
      ],
    });
    expect(run.prepared.map((p) => p.profile)).toEqual(["a"]);
    expect(run.authorSends()).toBe(0);
    expect(run.sent).toEqual([]);
    expect(
      readFailure({ id: "job-review", state: "failed", runDir: run.result.runDir }),
    ).toMatchObject({ code: "credential_pool_exhausted", resetsAt: "2098-01-01T00:00:00.000Z" });
  });

  it("a window on another speed or level never judges the seat's member", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high-fast", "grok-4.7-low"])],
    });
    expect(run.seats).toMatchObject([
      { type: "reviewer.completed", observed_model: "grok-4.7-high" },
    ]);
    expect(run.sent).toEqual([{ profile: "a", native: "grok-4.7-high" }]);
  });

  it("a list that recovers by dispatch keeps Fast Fast and paid_fallback never never", async () => {
    const run = await review({
      model: "family/grok-4.7-fast",
      effort: "high",
      paidFallback: "never",
      unreadOnce: true,
      snapshots: () => [],
    });
    expect(run.seats).toMatchObject([{ type: "reviewer.completed" }]);
    // Admission could not read a's list (deferred, no account walk for an
    // unread list); the dispatch read it and resolved the Fast member.
    expect(run.prepared.map((p) => p.profile)).toEqual(["a", "a"]);
    expect(run.prepared.every((p) => p.allowPaid === false)).toBe(true);
    expect(run.sent).toEqual([{ profile: "a", native: "grok-4.7-high-fast" }]);
    expect(run.authorSends()).toBe(1);
  });

  it("a seat's request error is typed before candidate cost and reaches the daemon's failure reader", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "bogus",
      pin: "a",
      snapshots: () => [],
    });
    // Refused before any account read, candidate send or reviewer send.
    expect(run.prepared).toEqual([]);
    expect(run.sent).toEqual([]);
    expect(run.authorSends()).toBe(0);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.result.candidates).toEqual([]);
    // The SAME typed code the lanes use, read by control-api from the written artifact.
    expect(
      readFailure({ id: "job-review", state: "failed", runDir: run.result.runDir }),
    ).toMatchObject({ code: "model_selection_required" });
  });
});

describe("an Auto reviewer panel omits a family no account serves (W2 items 3 and 6)", () => {
  it("every account's member spent: the family is disclosed and omitted, the next family reviews", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "low",
      auto: { runEffort: "low" },
      snapshots: () => [
        cooled("a", ["grok-4.7-low"]),
        cooled("b", ["grok-4.7-low"]),
        cooled("c", ["grok-4.7-low"]),
      ],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.authorSends()).toBe(1);
    expect(run.sent).toEqual([]);
    expect(run.otherSent).toHaveLength(1);
    // Omitted by the seat's account admission (each account prepared on its own
    // list), not by an earlier inventory or model check.
    expect(run.prepared.map((p) => p.profile)).toEqual(["a", "b", "c"]);
    expect(run.preflight.join("\n")).toMatch(
      /reviewer family 'carrier' skipped: credential pool exhausted/,
    );
  });

  it("a family reviewer outside the run's pool inherits the run's scalar effort", async () => {
    const run = await review({
      model: "family/grok-4.7",
      effort: "high",
      auto: { runEffort: "high" },
      snapshots: () => [],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    // "high" on a is grok-4.7-high; a dropped scalar would have let the
    // account's floor or another level stand in.
    expect(run.sent).toEqual([{ profile: "a", native: "grok-4.7-high" }]);
    expect(run.otherSent).toHaveLength(1);
  });

  it("an explicit unpinned seat no account's list serves still refuses before the candidate", async () => {
    const run = await review({ model: "family/grok-9", effort: "high", snapshots: () => [] });
    expect(run.sent).toEqual([]);
    expect(run.authorSends()).toBe(0);
    expect(run.result.lifecycle).toBe("failed");
    expect(
      readFailure({ id: "job-review", state: "failed", runDir: run.result.runDir }),
    ).toMatchObject({ code: "model_selection_required" });
  });

  it("an explicit unpinned seat whose every account's own catalog lacks the family: typed, not a pool", async () => {
    const run = await review({
      model: "family/grok-9",
      effort: "high",
      live: true,
      snapshots: () => [],
    });
    expect(run.sent).toEqual([]);
    expect(run.authorSends()).toBe(0);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.result.summary).not.toContain("credential pool exhausted");
    expect(
      readFailure({ id: "job-review", state: "failed", runDir: run.result.runDir }),
    ).toMatchObject({ code: "model_selection_required" });
  });
});

describe("explicit diff review: a known exhausted family pool (H3)", () => {
  /** A real `reviewDiff` with an explicit family seat on accounts a, b, c and an
   * independent native seat; `snapshots` is the injected quota reader. */
  async function diffReview(
    snapshots: QuotaSnapshot[],
    opts: { model?: string; signedOut?: string[] } = {},
  ) {
    const root = repo("when_unavailable");
    const seat = reviewer({ signedOut: opts.signedOut });
    const other = reviewer({ id: "other", family: "openai" });
    const run = new Orchestrator({
      registry: new Map<string, HarnessAdapter>([
        ["carrier", seat.adapter],
        ["other", other.adapter],
      ]),
      reviewerPanel: [
        { harness: "carrier", model: opts.model ?? "family/grok-4.7", effort: "high" },
        { harness: "other", model: "gpt-5.5", effort: "high" },
      ],
      quotaSnapshots: () => snapshots,
    }).reviewDiff({
      repoRoot: root,
      diff: "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-fixture\n+candidate\n",
    });
    return { run, seat, other };
  }

  it("every account's member spent refuses the panel typed, before any seat is sent", async () => {
    const { run, seat, other } = await diffReview([
      cooled("a", ["grok-4.7-high"]),
      cooled("b", ["grok-4.7-medium"]),
      cooled("c", ["grok-4.7-low", "grok-4.7-xhigh"]),
    ]);
    await expect(run).rejects.toMatchObject({ code: "credential_pool_exhausted" });
    expect(seat.prepared.map((p) => p.profile)).toEqual(["a", "b", "c"]);
    expect(seat.sent).toEqual([]);
    expect(other.sent).toEqual([]);
  });

  it("a's member spent, b and c signed out: the pool verdict with a's reset, never a's alone", async () => {
    const { run, seat } = await diffReview([cooled("a", ["grok-4.7-high"])], {
      signedOut: ["b", "c"],
    });
    await expect(run).rejects.toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: "2099-01-01T00:00:00.000Z",
    });
    expect(seat.sent).toEqual([]);
  });

  it("a lacks the family, b and c signed out: the pool verdict, not a's catalog refusal", async () => {
    const { run, seat } = await diffReview([], { model: "family/grok-9", signedOut: ["b", "c"] });
    await expect(run).rejects.toMatchObject({ code: "credential_pool_exhausted", resetsAt: null });
    expect(seat.sent).toEqual([]);
  });

  it("control: one account serves its member, both seats are sent", async () => {
    const { run, seat, other } = await diffReview([cooled("a", ["grok-4.7-high"])]);
    await run;
    expect(seat.sent).toEqual([{ profile: "b", native: "grok-4.7-medium" }]);
    expect(other.sent).toHaveLength(1);
  });
});
