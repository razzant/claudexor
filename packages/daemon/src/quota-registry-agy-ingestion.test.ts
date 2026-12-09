/**
 * AGY reactive quota ingestion (`agy_rate_limit`) and epoch-reset replay
 * normalization (`agy_command_usage`) through the real adapter and
 * QuotaRegistry. Drives `createAgyAdapter` over `runCliHarness` replaying
 * synthetic frames across `result.error`, `AGY_ERROR`, and stderr-only exits
 * so credential-route stamping, model-group scoping, rollback persistence,
 * and epoch-reset restoration are proven end-to-end.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliRunLoopOptions } from "@claudexor/core";
import {
  HarnessRunSpec,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  isReopeningUnknownCooldownId,
  quotaSnapshotAvailability,
  withQuotaAvailability,
  type HarnessEvent,
} from "@claudexor/schema";
import { claudexorOwnedRoot } from "@claudexor/util";
import { createAgyAdapter } from "../../harness-agy/src/index.js";
import { QuotaRegistry } from "./quota-registry.js";
import { DurableJournal } from "./store/test-support/fixtures/legacy/journal/index.js";

const fixture = vi.hoisted(() => ({ file: "" }));
vi.mock("@claudexor/core", async (original) => {
  const actual = await original<typeof import("@claudexor/core")>();
  return {
    ...actual,
    runCliHarness: (options: CliRunLoopOptions) =>
      actual.runCliHarness({
        ...options,
        bin: process.execPath,
        args: [
          "-e",
          `const fs = require('node:fs'); fs.readFileSync(0);
           for (const frame of JSON.parse(fs.readFileSync(process.argv[1], 'utf8')))
             if (typeof frame.__stderr === 'string') process.stderr.write(frame.__stderr + '\\n');
             else if (typeof frame.__exit === 'number') process.exitCode = frame.__exit;
             else process.stdout.write(JSON.stringify(frame) + '\\n');`,
          fixture.file,
        ],
      }),
  };
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

async function runAgyAdapterFrames(
  frames: unknown[],
  profileId = "acct-a",
  model = "claude-opus-5-5-high",
): Promise<HarnessEvent[]> {
  const workDir = tempDir("agy-quota-ingest-run-");
  fixture.file = join(workDir, "frames.json");
  writeFileSync(fixture.file, JSON.stringify(frames));
  const profileHome = join(claudexorOwnedRoot(), "profiles", `agy-${profileId}`);
  mkdirSync(profileHome, { recursive: true });
  roots.push(profileHome);
  const adapter = createAgyAdapter({
    prepareProfileKeychain: () => undefined,
  });
  const spec = HarnessRunSpec.parse({
    session_id: "ses-agy-quota",
    intent: "explain",
    cwd: workDir,
    prompt: "Check quota.",
    model_hint: model,
    access: "readonly",
    credential_profile: {
      profile_id: profileId,
      harness_id: "agy",
      display_name: profileId,
      credential_kind: "config_dir_login",
      isolation_locator: profileHome,
      secret_ref: null,
      enabled: true,
      created_at: null,
    },
  });
  const out: HarnessEvent[] = [];
  for await (const ev of adapter.run(spec)) out.push(ev);
  return out;
}

const THIRD_PARTY_ERR =
  "Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h44m33s.";
const THIRD_PARTY_AGY_ERROR = `AGY_ERROR: ${JSON.stringify({
  short_error: `RESOURCE_EXHAUSTED (code 429): ${THIRD_PARTY_ERR}`,
  status: "RESOURCE_EXHAUSTED",
  error_code: 429,
  retryable: false,
  error_id: "fx-agy-429",
})}`;

describe("AGY reactive quota ingestion (`agy_rate_limit`) through the real adapter (#819)", () => {
  it.each([
    [
      "result.error",
      [
        {
          event: "init",
          conversation_id: "c1",
          init: { model: "claude-opus-5-5-high", tools: [] },
        },
        { event: "result", result: { status: "ERROR", response: "", error: THIRD_PARTY_ERR } },
        { __stderr: THIRD_PARTY_AGY_ERROR },
        { __exit: 3 },
      ],
    ],
    [
      "AGY_ERROR after generic result.error",
      [
        {
          event: "init",
          conversation_id: "c2",
          init: { model: "claude-opus-5-5-high", tools: [] },
        },
        { event: "result", result: { status: "ERROR", response: "", error: "" } },
        { __stderr: THIRD_PARTY_AGY_ERROR },
        { __exit: 3 },
      ],
    ],
    ["stderr-only exit", [{ __stderr: THIRD_PARTY_AGY_ERROR }, { __exit: 3 }]],
  ])(
    "ingests %s into an agy_rate_limit third-party cooldown that leaves Gemini available",
    async (_channel, frames) => {
      const events = await runAgyAdapterFrames(frames);
      expect(events.some((e) => e.request_refusal)).toBe(false);
      const limitEvent = events.find((e) => e.rate_limit);
      expect(limitEvent?.credential_route).toBe("vendor_native");
      expect(limitEvent?.credential_profile_id).toBe("acct-a");

      const observedMs = Date.parse(limitEvent!.ts);
      let clockMs = observedMs + 1_000;
      const journalDir = tempDir("agy-quota-journal-");
      const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
      try {
        const registry = new QuotaRegistry(journal, [], () => new Date(clockMs));
        for (const ev of events) registry.ingest("agy", ev);

        const snap = registry.read().snapshots.find((s) => s.source === "agy_rate_limit");
        expect(snap?.subject).toMatchObject({
          harness: "agy",
          credential_route: "vendor_native",
          subject_id: "acct-a",
        });
        expect(snap?.constraints).toHaveLength(1);
        expect(snap!.constraints[0]!.id).toMatch(/^cooldown:model:/);
        expect(snap!.constraints[0]!.applies_to_model_prefixes).toEqual(["claude-", "gpt-"]);

        // Third-party models are blocked; Gemini stays available on the same profile.
        for (const model of [
          "claude-opus-5-5-high",
          "claude-sonnet-5-5-high",
          "gpt-oss-120b-medium",
        ]) {
          expect(
            quotaSnapshotAvailability(snap!, { now: new Date(clockMs), model }).state,
            model,
          ).toBe("cooldown");
        }
        expect(
          quotaSnapshotAvailability(snap!, {
            now: new Date(clockMs),
            model: "gemini-4-carbon-high",
          }).state,
        ).toBe("available");

        // A later /quota refresh does not prematurely clear the explicit 429 cooldown.
        clockMs += 5_000;
        registry.upsert({
          subject: {
            harness: "agy",
            credential_route: "vendor_native",
            plan_label: null,
            subject_id: "acct-a",
          },
          source: "agy_command_usage",
          observed_at: new Date(clockMs).toISOString(),
          freshness: "fresh",
          constraints: [
            {
              id: "3p-5h",
              label: "5-hour",
              applies_to_models: [
                "claude-opus-4-6-thinking",
                "claude-sonnet-4-6",
                "gpt-oss-120b-medium",
              ],
              applies_to_model_prefixes: ["claude-", "gpt-"],
              used_ratio: 0.9,
              window_seconds: 18_000,
              resets_at: new Date(clockMs + 3 * 3600_000).toISOString(),
              cooldown_until: null,
            },
          ],
        });
        expect(
          registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
        ).toHaveLength(1);

        // Durable journal writes v3.2.0-compatible `claude_api_retry` base + scoped_prepared,
        // and replays back as `agy_rate_limit` with full third-party scope.
        const rawUpserts = [...journal.records(0, ["quota.snapshot.upserted"])];
        expect(
          rawUpserts.some((r) => (r.payload as { source?: string }).source === "claude_api_retry"),
        ).toBe(true);
        const replayed = new QuotaRegistry(journal, [], () => new Date(clockMs));
        const restored = replayed.read().snapshots.find((s) => s.source === "agy_rate_limit");
        expect(restored?.constraints[0]?.applies_to_model_prefixes).toEqual(["claude-", "gpt-"]);

        // Once the reset instant passes, the scoped cooldown auto-prunes.
        clockMs = Date.parse(snap!.constraints[0]!.resets_at!) + 1_000;
        expect(
          registry.read().snapshots.find((s) => s.source === "agy_rate_limit"),
        ).toBeUndefined();
      } finally {
        journal.close();
      }
    },
  );

  it("keeps dated individual cooldown across partial Gemini-only /quota reads and retires only on full-group coverage", async () => {
    const datedEvents = await runAgyAdapterFrames([
      {
        event: "result",
        result: {
          status: "ERROR",
          response: "",
          error:
            "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h50m13s.",
        },
      },
      { __exit: 3 },
    ]);
    const limitEv = datedEvents.find((e) => e.rate_limit)!;
    let nowMs = Date.parse(limitEv.ts) + 1_000;
    const journalDir = tempDir("agy-individual-journal-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(nowMs));
      for (const ev of datedEvents) registry.ingest("agy", ev);

      const snap = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(snap.constraints[0]?.id).toBe("cooldown");
      expect(snap.constraints[0]?.applies_to_models).toBeUndefined();
      expect(
        quotaSnapshotAvailability(snap, { now: new Date(nowMs), model: "gemini-4-carbon-high" })
          .state,
      ).toBe("cooldown");

      // A partial /quota read containing only Gemini does NOT prove Claude/third-party recovered.
      nowMs += 5_000;
      registry.upsert({
        subject: {
          harness: "agy",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "acct-a",
        },
        source: "agy_command_usage",
        observed_at: new Date(nowMs).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "gemini-5h",
            label: "5-hour",
            applies_to_models: ["gemini-3.1-pro-high"],
            applies_to_model_prefixes: ["gemini-"],
            used_ratio: 0,
            window_seconds: 18_000,
            resets_at: null,
            cooldown_until: null,
          },
        ],
      });
      const afterPartial = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(afterPartial.constraints).toHaveLength(1);
      expect(
        quotaSnapshotAvailability(afterPartial, {
          now: new Date(nowMs),
          model: "claude-opus-5-5-high",
        }).state,
      ).toBe("cooldown");

      // An unbacked 100% third-party row (no future reset) also must not retire the cooldown.
      nowMs += 5_000;
      registry.upsert({
        subject: {
          harness: "agy",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "acct-a",
        },
        source: "agy_command_usage",
        observed_at: new Date(nowMs).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "gemini-5h",
            label: "5-hour",
            applies_to_models: ["gemini-3.1-pro-high"],
            applies_to_model_prefixes: ["gemini-"],
            used_ratio: 0,
            window_seconds: 18_000,
            resets_at: null,
            cooldown_until: null,
          },
          {
            id: "3p-5h",
            label: "5-hour",
            applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            used_ratio: 1,
            window_seconds: 18_000,
            resets_at: null,
            cooldown_until: null,
          },
        ],
      });
      expect(
        registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
      ).toHaveLength(1);

      // A newer full /quota read measuring BOTH Gemini and Third-party retires the generic cooldown.
      nowMs += 5_000;
      registry.upsert({
        subject: {
          harness: "agy",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "acct-a",
        },
        source: "agy_command_usage",
        observed_at: new Date(nowMs).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "gemini-5h",
            label: "5-hour",
            applies_to_models: ["gemini-3.1-pro-high"],
            applies_to_model_prefixes: ["gemini-"],
            used_ratio: 0,
            window_seconds: 18_000,
            resets_at: null,
            cooldown_until: null,
          },
          {
            id: "3p-5h",
            label: "5-hour",
            applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            used_ratio: 0.2,
            window_seconds: 18_000,
            resets_at: new Date(nowMs + 3 * 3600_000).toISOString(),
            cooldown_until: null,
          },
        ],
      });
      expect(
        registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
      ).toEqual([]);
    } finally {
      journal.close();
    }
  });

  it("keeps undated Individual and Third-party refusals independent without overwriting Gemini cooldown", () => {
    const nowMs = Date.parse("2026-12-09T12:00:05.000Z");
    const individualUndated = {
      type: "error" as const,
      session_id: "s-ind-undated",
      ts: "2026-12-09T12:00:00.000Z",
      credential_route: "vendor_native" as const,
      credential_profile_id: "acct-a",
      error: "Individual quota reached.",
      rate_limit: { resets_at: null, retry_delay_ms: null, reopening: "unknown" as const },
    };
    const thirdPartyUndated = {
      type: "error" as const,
      session_id: "s-3p-undated",
      ts: "2026-12-09T12:00:01.000Z",
      credential_route: "vendor_native" as const,
      credential_profile_id: "acct-a",
      error: "Third-party quota reached. Please switch to Gemini models.",
      rate_limit: {
        applies_to_models: ["claude-opus-4-6-thinking", "claude-sonnet-4-6", "gpt-oss-120b-medium"],
        applies_to_model_prefixes: ["claude-", "gpt-"],
        resets_at: null,
        retry_delay_ms: null,
        reopening: "unknown" as const,
      },
    };
    const journalDir = tempDir("agy-undated-coexist-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(nowMs));
      // Lone third-party undated refusal leaves Gemini available and keeps resets_at null.
      registry.ingest("agy", thirdPartyUndated);
      const lone = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(lone.constraints).toHaveLength(1);
      expect(isReopeningUnknownCooldownId(lone.constraints[0]!.id)).toBe(true);
      expect(lone.constraints[0]!.id).not.toBe(REOPENING_UNKNOWN_COOLDOWN_ID);
      expect(
        quotaSnapshotAvailability(lone, { now: new Date(nowMs), model: "gemini-4-carbon-high" })
          .state,
      ).toBe("available");
      expect(
        quotaSnapshotAvailability(lone, { now: new Date(nowMs), model: "claude-opus-5-5-high" }),
      ).toMatchObject({ state: "cooldown", resets_at: null });

      // Account-wide Individual followed by Third-party keeps BOTH active so Gemini stays cooled.
      const journalDir2 = tempDir("agy-undated-order-");
      const journal2 = new DurableJournal({ rootDir: journalDir2, partition: "global" });
      try {
        const reg2 = new QuotaRegistry(journal2, [], () => new Date(nowMs));
        reg2.ingest("agy", individualUndated);
        reg2.ingest("agy", thirdPartyUndated);
        const both = reg2.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
        expect(both.constraints).toHaveLength(2);
        expect(both.constraints.every((c) => isReopeningUnknownCooldownId(c.id))).toBe(true);
        expect(
          quotaSnapshotAvailability(both, { now: new Date(nowMs), model: "gemini-4-carbon-high" }),
        ).toMatchObject({ state: "cooldown", resets_at: null });
        expect(
          quotaSnapshotAvailability(both, { now: new Date(nowMs), model: "claude-opus-5-5-high" }),
        ).toMatchObject({ state: "cooldown", resets_at: null });
      } finally {
        journal2.close();
      }
    } finally {
      journal.close();
    }
  });

  it("inherits /model-selected group for unspecified-model runs while keeping Gemini available", async () => {
    const events = await runAgyAdapterFrames([
      {
        event: "result",
        result: { status: "ERROR", response: "", error: THIRD_PARTY_ERR },
      },
      { __exit: 3 },
    ]);
    const nowMs = Date.parse(events.find((e) => e.rate_limit)!.ts) + 1_000;
    const journalDir = tempDir("agy-unspecified-scope-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(nowMs));
      registry.upsert({
        subject: {
          harness: "agy",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "acct-a",
        },
        source: "agy_command_usage",
        observed_at: new Date(nowMs - 5_000).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "3p-5h",
            label: "5-hour",
            applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            applies_to_unspecified_model: true,
            used_ratio: 0.4,
            window_seconds: 18_000,
            resets_at: new Date(nowMs + 3 * 3600_000).toISOString(),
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
      for (const ev of events) registry.ingest("agy", ev);

      const decorated = withQuotaAvailability(registry.read(), {
        now: new Date(nowMs),
        model: null,
      });
      const rateLimitView = decorated.snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(rateLimitView.availability?.state).toBe("cooldown");
      const admissionSnap = registry
        .readAdmission(nowMs)
        .snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(admissionSnap.constraints[0]?.applies_to_unspecified_model).toBe(true);
      expect(
        quotaSnapshotAvailability(admissionSnap, { now: new Date(nowMs), model: null }).state,
      ).toBe("cooldown");
      expect(
        quotaSnapshotAvailability(admissionSnap, {
          now: new Date(nowMs),
          model: "gemini-4-carbon-high",
        }).state,
      ).toBe("available");
    } finally {
      journal.close();
    }
  });

  it("does not clear a dated Individual cooldown when any AGY /quota window has unknown usage, and clears once every window is measured or blocking", () => {
    const T0 = Date.parse("2026-10-12T10:00:00.000Z");
    let nowMs = T0;
    const journalDir = tempDir("agy-incomplete-window-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(nowMs));
      registry.ingest("agy", {
        type: "error",
        session_id: "s-ind",
        ts: new Date(T0).toISOString(),
        credential_route: "vendor_native",
        credential_profile_id: "acct-a",
        error: "Individual quota reached. Resets in 2h.",
        rate_limit: {
          resets_at: new Date(T0 + 2 * 3600_000).toISOString(),
          retry_delay_ms: 2 * 3600_000,
        },
      });
      const baseSubject = {
        harness: "agy" as const,
        credential_route: "vendor_native" as const,
        plan_label: null,
        subject_id: "acct-a",
      };
      const geminiFree = {
        id: "gemini-5h",
        label: "5-hour",
        applies_to_models: ["gemini-3.1-pro-high"],
        applies_to_model_prefixes: ["gemini-"],
        used_ratio: 0,
        window_seconds: 18_000,
        resets_at: null,
        cooldown_until: null,
      };
      const thirdParty5hFree = {
        id: "3p-5h",
        label: "5-hour",
        applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
        applies_to_model_prefixes: ["claude-", "gpt-"],
        used_ratio: 0.2,
        window_seconds: 18_000,
        resets_at: new Date(T0 + 3 * 3600_000).toISOString(),
        cooldown_until: null,
      };

      // Free Gemini + free 3p-5h + unknown 3p-weekly (both null and future resets_at)
      // must NOT clear the dated Individual hold.
      for (const weeklyReset of [null, new Date(T0 + 5 * 24 * 3600_000).toISOString()]) {
        nowMs += 5_000;
        registry.upsert({
          subject: baseSubject,
          source: "agy_command_usage",
          observed_at: new Date(nowMs).toISOString(),
          freshness: "fresh",
          constraints: [
            geminiFree,
            thirdParty5hFree,
            {
              id: "3p-weekly",
              label: "Weekly",
              applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
              applies_to_model_prefixes: ["claude-", "gpt-"],
              used_ratio: null,
              window_seconds: 7 * 24 * 3600,
              resets_at: weeklyReset,
              cooldown_until: null,
            },
          ],
        });
        expect(
          registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
        ).toHaveLength(1);
      }

      // Once 3p-weekly reports an active replacement block (used_ratio: 1 + future resets_at),
      // every returned window is measured or blocking so the generic Individual hold retires.
      nowMs += 5_000;
      registry.upsert({
        subject: baseSubject,
        source: "agy_command_usage",
        observed_at: new Date(nowMs).toISOString(),
        freshness: "fresh",
        constraints: [
          geminiFree,
          thirdParty5hFree,
          {
            id: "3p-weekly",
            label: "Weekly",
            applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            used_ratio: 1,
            window_seconds: 7 * 24 * 3600,
            resets_at: new Date(T0 + 5 * 24 * 3600_000).toISOString(),
            cooldown_until: null,
          },
        ],
      });
      expect(
        registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
      ).toEqual([]);
    } finally {
      journal.close();
    }
  });

  it("preserves independent scopes and orders competing same-scope refusals and interleaved /quota by real observation time", () => {
    const T0 = Date.parse("2026-10-12T11:00:00.000Z");
    const T1 = T0 + 1_000;
    const T2 = T0 + 2_000;
    const T3 = T0 + 3_000;
    const T4 = T0 + 4_000;
    const nowMs = T4 + 1_000;
    const individualEvent = (ts: number, resetOffsetMs: number) => ({
      type: "error" as const,
      session_id: "s-ind",
      ts: new Date(ts).toISOString(),
      credential_route: "vendor_native" as const,
      credential_profile_id: "acct-a",
      error: "Individual quota reached.",
      rate_limit: {
        resets_at: new Date(T0 + resetOffsetMs).toISOString(),
        retry_delay_ms: resetOffsetMs,
      },
    });
    const thirdPartyEvent = (ts: number, resetOffsetMs: number) => ({
      type: "error" as const,
      session_id: "s-3p",
      ts: new Date(ts).toISOString(),
      credential_route: "vendor_native" as const,
      credential_profile_id: "acct-a",
      error: "Third-party quota reached.",
      rate_limit: {
        applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
        applies_to_model_prefixes: ["claude-", "gpt-"],
        resets_at: new Date(T0 + resetOffsetMs).toISOString(),
        retry_delay_ms: resetOffsetMs,
      },
    });

    const journalDir = tempDir("agy-out-of-order-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(nowMs));
      // Newer Third-party (T3) arrives before older Individual (T1): BOTH survive,
      // snapshot keeps newer observed_at (T3), and Gemini is blocked.
      registry.ingest("agy", thirdPartyEvent(T3, 3 * 3600_000));
      registry.ingest("agy", individualEvent(T1, 2 * 3600_000));
      const merged = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(merged.observed_at).toBe(new Date(T3).toISOString());
      expect(merged.constraints).toHaveLength(2);
      expect(
        quotaSnapshotAvailability(merged, { now: new Date(nowMs), model: "gemini-4-carbon-high" })
          .state,
      ).toBe("cooldown");
      expect(
        quotaSnapshotAvailability(merged, { now: new Date(nowMs), model: "claude-opus-5-5-high" })
          .state,
      ).toBe("cooldown");

      // Journal replay preserves both independent constraints identically.
      const replayed = new QuotaRegistry(journal, [], () => new Date(nowMs));
      expect(
        replayed.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
      ).toEqual(merged.constraints);

      // Older competing same-scope refusals (T0 Individual, T2 Third-party) never overwrite newer ones;
      // a newer Individual refusal (T2 > T1) updates Individual while keeping T3 Third-party & observed_at T3.
      registry.ingest("agy", individualEvent(T0, 30 * 60_000));
      registry.ingest("agy", thirdPartyEvent(T2, 45 * 60_000));
      let afterCompeting = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(afterCompeting.constraints.find((c) => c.id === "cooldown")?.resets_at).toBe(
        new Date(T0 + 2 * 3600_000).toISOString(),
      );
      expect(afterCompeting.constraints.find((c) => c.id !== "cooldown")?.resets_at).toBe(
        new Date(T0 + 3 * 3600_000).toISOString(),
      );

      registry.ingest("agy", individualEvent(T2, 4 * 3600_000));
      afterCompeting = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(afterCompeting.observed_at).toBe(new Date(T3).toISOString());
      expect(afterCompeting.constraints.find((c) => c.id === "cooldown")?.resets_at).toBe(
        new Date(T0 + 4 * 3600_000).toISOString(),
      );

      // An interleaved /quota read at T2+500ms retires T2 Individual (T2+500 > T2)
      // while preserving T3 Third-party (T2+500 < T3).
      registry.upsert({
        subject: {
          harness: "agy",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "acct-a",
        },
        source: "agy_command_usage",
        observed_at: new Date(T2 + 500).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "gemini-5h",
            label: "5-hour",
            applies_to_models: ["gemini-3.1-pro-high"],
            applies_to_model_prefixes: ["gemini-"],
            used_ratio: 0,
            window_seconds: 18_000,
            resets_at: null,
            cooldown_until: null,
          },
          {
            id: "3p-5h",
            label: "5-hour",
            applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            used_ratio: 0.1,
            window_seconds: 18_000,
            resets_at: new Date(T0 + 5 * 3600_000).toISOString(),
            cooldown_until: null,
          },
        ],
      });
      const afterQuota = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(afterQuota.constraints.map((c) => c.id)).toEqual([
        "cooldown:model:claude-opus-4-6-thinking,gpt-oss-120b-medium",
      ]);

      // A genuinely newer Individual refusal (T4 > T2+500) survives the earlier /quota read.
      registry.ingest("agy", individualEvent(T4, 6 * 3600_000));
      const afterNewerInd = registry.read().snapshots.find((s) => s.source === "agy_rate_limit")!;
      expect(afterNewerInd.constraints).toHaveLength(2);
      expect(afterNewerInd.constraints.find((c) => c.id === "cooldown")?.resets_at).toBe(
        new Date(T0 + 6 * 3600_000).toISOString(),
      );
    } finally {
      journal.close();
    }
  });

  it("refreshWithCursor().admission matches readAdmission() with inherited unspecified-model scope", async () => {
    const T0 = Date.parse("2026-10-12T12:00:00.000Z");
    const journalDir = tempDir("agy-refresh-admission-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const refresher = async () => ({
        snapshots: [
          {
            subject: {
              harness: "agy",
              credential_route: "vendor_native" as const,
              plan_label: null,
              subject_id: "acct-a",
            },
            source: "agy_command_usage" as const,
            observed_at: new Date(T0).toISOString(),
            freshness: "fresh" as const,
            constraints: [
              {
                id: "3p-5h",
                label: "5-hour",
                applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
                applies_to_model_prefixes: ["claude-", "gpt-"],
                applies_to_unspecified_model: true,
                used_ratio: 0.4,
                window_seconds: 18_000,
                resets_at: new Date(T0 + 3 * 3600_000).toISOString(),
                cooldown_until: null,
              },
            ],
          },
        ],
        absences: [],
      });
      const registry = new QuotaRegistry(journal, [refresher], () => new Date(T0 + 2_000));
      registry.ingest("agy", {
        type: "error",
        session_id: "s-3p",
        ts: new Date(T0 + 1_000).toISOString(),
        credential_route: "vendor_native",
        credential_profile_id: "acct-a",
        error: THIRD_PARTY_ERR,
        rate_limit: {
          applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
          applies_to_model_prefixes: ["claude-", "gpt-"],
          resets_at: new Date(T0 + 3 * 3600_000).toISOString(),
          retry_delay_ms: 3 * 3600_000,
        },
      });
      const { admission } = await registry.refreshWithCursor();
      expect(admission).toEqual(registry.readAdmission(T0 + 2_000));
      const rateLimit = admission.snapshots.find((s) => s.source === "agy_rate_limit");
      expect(rateLimit?.constraints[0]?.applies_to_unspecified_model).toBe(true);
    } finally {
      journal.close();
    }
  });

  it("durably retires AGY reactive cooldowns on credential replacement while preserving metadata edits and unrelated logins", () => {
    const T0 = Date.parse("2026-12-09T12:00:00.000Z");
    let clockMs = T0;
    const journalDir = tempDir("agy-cred-replace-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(clockMs));
      const seedCooldown = (profileId: string, tsMs: number) =>
        registry.ingest("agy", {
          type: "error",
          session_id: `s-${profileId}-${tsMs}`,
          ts: new Date(tsMs).toISOString(),
          credential_route: "vendor_native",
          credential_profile_id: profileId,
          error: THIRD_PARTY_ERR,
          rate_limit: {
            applies_to_models: ["claude-opus-4-6-thinking"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            resets_at: new Date(tsMs + 72 * 3600_000).toISOString(),
            retry_delay_ms: 72 * 3600_000,
          },
        });
      seedCooldown("acct-a", T0);
      seedCooldown("acct-b", T0);

      // Metadata-only edit (no replacement scope) and unrelated Codex/sibling logins preserve acct-a.
      clockMs = T0 + 10_000;
      registry.noteCredentialChange();
      registry.noteCredentialChange({ harnessId: "codex", profileId: "cx-1" });
      registry.noteCredentialChange({ harnessId: "agy", profileId: "acct-b" });
      const snapA = () =>
        registry
          .read()
          .snapshots.find(
            (s) => s.source === "agy_rate_limit" && s.subject.subject_id === "acct-a",
          );
      const snapB = () =>
        registry
          .read()
          .snapshots.find(
            (s) => s.source === "agy_rate_limit" && s.subject.subject_id === "acct-b",
          );
      expect(snapA()?.constraints).toHaveLength(1);
      expect(snapB()?.constraints).toEqual([]);

      // Replacing acct-a durably retires its cooldown across restart and rejects stale pre-replacement events.
      clockMs = T0 + 20_000;
      registry.noteCredentialChange({ harnessId: "agy", profileId: "acct-a" });
      expect(snapA()?.constraints).toEqual([]);

      // Stale event from before replacement is rejected; a fresh event from the replacement is recorded.
      seedCooldown("acct-a", T0 + 5_000);
      expect(snapA()?.constraints).toEqual([]);
      const replayed = new QuotaRegistry(journal, [], () => new Date(clockMs + 1_000));
      expect(
        replayed
          .read()
          .snapshots.find((s) => s.source === "agy_rate_limit" && s.subject.subject_id === "acct-a")
          ?.constraints,
      ).toEqual([]);

      clockMs = T0 + 30_000;
      seedCooldown("acct-a", T0 + 30_000);
      expect(snapA()?.constraints).toHaveLength(1);
    } finally {
      journal.close();
    }
  });

  it("gives one answer for one set of observations in every delivery order; only a real replacement excludes older events", () => {
    const T0 = Date.parse("2026-12-09T12:00:00.000Z");
    const subject = {
      harness: "agy",
      credential_route: "vendor_native" as const,
      plan_label: null,
      subject_id: "acct-a",
    };
    const refusal = (ts: number, scope: "third_party" | "individual") => ({
      type: "error" as const,
      session_id: `s-${scope}-${ts}`,
      ts: new Date(ts).toISOString(),
      credential_route: "vendor_native" as const,
      credential_profile_id: "acct-a",
      error: scope === "third_party" ? THIRD_PARTY_ERR : "Individual quota reached.",
      rate_limit: {
        ...(scope === "third_party"
          ? {
              applies_to_models: ["claude-opus-4-6-thinking"],
              applies_to_model_prefixes: ["claude-", "gpt-"],
            }
          : {}),
        resets_at: new Date(T0 + 3 * 3600_000).toISOString(),
        retry_delay_ms: 3 * 3600_000,
      },
    });
    const window = (id: string, prefix: string) => ({
      id,
      label: "5-hour",
      applies_to_models: [`${prefix}model`],
      applies_to_model_prefixes: [prefix],
      used_ratio: 0.1,
      window_seconds: 18_000,
      resets_at: null,
      cooldown_until: null,
    });
    // T+1s Third-party, T+2s Individual, T+3s healthy full /quota (every group measured).
    const observations: Array<(registry: QuotaRegistry) => void> = [
      (r) => r.ingest("agy", refusal(T0 + 1_000, "third_party")),
      (r) => r.ingest("agy", refusal(T0 + 2_000, "individual")),
      (r) =>
        r.upsert({
          subject,
          source: "agy_command_usage",
          observed_at: new Date(T0 + 3_000).toISOString(),
          freshness: "fresh",
          constraints: [
            window("gemini-5h", "gemini-"),
            window("claude-5h", "claude-"),
            window("gpt-5h", "gpt-"),
          ],
        }),
    ];
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ];
    const reactive = (registry: QuotaRegistry) =>
      registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints;
    const journals: Array<InstanceType<typeof DurableJournal>> = [];
    try {
      const results = orders.map((order, index) => {
        const journal = new DurableJournal({
          rootDir: tempDir(`agy-order-${index}-`),
          partition: "global",
        });
        journals.push(journal);
        const registry = new QuotaRegistry(journal, [], () => new Date(T0 + 4_000));
        for (const step of order) observations[step]!(registry);
        return reactive(registry);
      });
      // The /quota read measured no Third-party window of the refusal's own
      // identity, so that refusal stays in force; the superseded Individual
      // one is gone: the same answer however the three observations arrive.
      for (const constraints of results) {
        expect(constraints?.map((c) => c.id)).toEqual(["cooldown:model:claude-opus-4-6-thinking"]);
        expect(constraints).toEqual(results[0]);
      }

      // A real replacement (and only it) excludes older events, across a restart.
      const journal = journals[4]!;
      let clockMs = T0 + 10_000;
      const registry = new QuotaRegistry(journal, [], () => new Date(clockMs));
      for (const step of orders[4]!) observations[step]!(registry);
      registry.noteCredentialChange({ harnessId: "agy", profileId: "acct-a" });
      expect(reactive(registry)).toEqual([]);
      registry.ingest("agy", refusal(T0 + 5_000, "third_party"));
      expect(reactive(registry)).toEqual([]);
      const replayed = new QuotaRegistry(journal, [], () => new Date(clockMs + 1_000));
      replayed.ingest("agy", refusal(T0 + 6_000, "third_party"));
      expect(reactive(replayed)).toEqual([]);
      clockMs = T0 + 20_000;
      registry.ingest("agy", refusal(T0 + 20_000, "third_party"));
      expect(reactive(registry)).toHaveLength(1);
    } finally {
      for (const journal of journals) journal.close();
    }
  });

  it("drops an earlier stderr Individual refusal (12:00:00) superseded by a healthy full /quota (12:00:01) even when ingested at exit (12:00:02)", () => {
    const T0 = Date.parse("2026-12-09T12:00:00.000Z");
    const journalDir = tempDir("agy-stderr-order-");
    const journal = new DurableJournal({ rootDir: journalDir, partition: "global" });
    try {
      const registry = new QuotaRegistry(journal, [], () => new Date(T0 + 2_000));
      registry.upsert({
        subject: {
          harness: "agy",
          credential_route: "vendor_native",
          plan_label: null,
          subject_id: "acct-a",
        },
        source: "agy_command_usage",
        observed_at: new Date(T0 + 1_000).toISOString(),
        freshness: "fresh",
        constraints: [
          {
            id: "gemini-5h",
            label: "5-hour",
            applies_to_models: ["gemini-3.1-pro-high"],
            applies_to_model_prefixes: ["gemini-"],
            used_ratio: 0,
            window_seconds: 18_000,
            resets_at: null,
            cooldown_until: null,
          },
          {
            id: "3p-5h",
            label: "5-hour",
            applies_to_models: ["claude-opus-4-6-thinking", "gpt-oss-120b-medium"],
            applies_to_model_prefixes: ["claude-", "gpt-"],
            used_ratio: 0.1,
            window_seconds: 18_000,
            resets_at: new Date(T0 + 5 * 3600_000).toISOString(),
            cooldown_until: null,
          },
        ],
      });
      // Event emitted at child exit 12:00:02 carrying live stderr observation ts 12:00:00.
      registry.ingest("agy", {
        type: "error",
        session_id: "s-late-exit",
        ts: new Date(T0).toISOString(),
        credential_route: "vendor_native",
        credential_profile_id: "acct-a",
        error: "Individual quota reached. Resets in 2h.",
        rate_limit: {
          resets_at: new Date(T0 + 2 * 3600_000).toISOString(),
          retry_delay_ms: 2 * 3600_000,
        },
      });
      expect(
        registry.read().snapshots.find((s) => s.source === "agy_rate_limit")?.constraints,
      ).toEqual([]);
    } finally {
      journal.close();
    }
  });
});
