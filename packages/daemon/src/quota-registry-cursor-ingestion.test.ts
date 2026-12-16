/**
 * Cursor vendor-limit events register a reactive cooldown EXACTLY as the
 * ADAPTER emits them (adversarial round-1 CRITICAL): `QuotaRegistry.ingest`
 * keys the cooldown on the event's own `credential_route`, so a cursor error
 * event that lacked the stamp carried a typed `rate_limit` that silently
 * registered NOTHING — and rotation re-dispatched into the spent account.
 * The stream and stderr cases use createCursorAdapter with a run loop
 * replaying wire frames through its own parsers. The negative controls
 * deliberately mix diagnostics and typed flags to check the registry.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DurableJournal } from "./store/test-support/fixtures/legacy/journal/index.js";
import { claudexorOwnedRoot } from "@claudexor/util";
import type { CliRunLoopOptions } from "@claudexor/core";
import {
  HarnessRunSpec,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  observedResourceFacet,
  quotaSnapshotAvailability,
  type HarnessEvent,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { QuotaRegistry } from "./quota-registry.js";
import {
  reactiveCooldownSnapshot,
  withoutSupersededQuotaConstraints,
} from "./quota-registry-support.js";
import { createCursorAdapter } from "../../harness-cursor/src/index.js";
// The router's reader of the same constraint (cross-package, like the adapter above).
import { quotaConstraintAppliesToModel } from "../../budget/src/quota-model-scope.js";

const INCIDENT =
  "ActionRequiredError: You've hit your usage limit. " +
  "Your usage limits will reset when your monthly cycle ends on 9/12/2026.";

const invoice = "ActionRequiredError: You have an unpaid invoice (team account).";
const dispose: Array<() => void> = [];
afterEach(() => {
  for (const close of dispose.splice(0)) close();
}, 0);

function openJournal() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cursor-route-ingest-")));
  const journal = new DurableJournal({ rootDir: root, partition: "global" });
  dispose.push(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
  });
  return journal;
}
function beforeReset() {
  // Read before the vendor's reset day (9/12/2026).
  return new QuotaRegistry(openJournal(), [], () => new Date("2026-09-01T00:00:00.000Z"));
}

/** Run the real adapter over an injected run loop and collect its events. */
async function adapterEvents(
  replay: (opts: CliRunLoopOptions) => AsyncGenerator<HarnessEvent>,
  model = "gemini-3.7-flash-high",
): Promise<HarnessEvent[]> {
  const adapter = createCursorAdapter({
    nativeAuthOk: async () => ({ kind: "authenticated" }) as const,
    cursorApiKey: () => null,
    runCliHarness: replay,
  });
  const spec = HarnessRunSpec.parse({
    session_id: "ses-cursor-limit",
    intent: "implement",
    cwd: tmpdir(),
    prompt: "x",
    model_hint: model,
    auth_preference: "subscription",
    // Unified account model (D-U3): every native cursor identity is a registry
    // row — a profile-less subscription run has nothing routable, so the
    // adapter-real replay runs under a row (whose file-store probe the injected
    // nativeAuthOk passes; the locator must live inside the Claudexor-owned
    // root the profile fence enforces).
    credential_profile: {
      profile_id: "cursor-fixture",
      harness_id: "cursor",
      display_name: "Cursor fixture",
      credential_kind: "config_dir_login",
      isolation_locator: join(claudexorOwnedRoot(), "profiles", "cursor-fixture"),
      secret_ref: null,
      enabled: true,
      created_at: null,
    },
  });
  const events: HarnessEvent[] = [];
  for await (const event of adapter.run(spec)) events.push(event);
  return events;
}

function stderrEvents(message: string, model?: string) {
  return adapterEvents(async function* (opts) {
    const event = opts.parseStderrFailure?.(message, opts.spec.session_id);
    if (event) yield event;
  }, model);
}

describe("cursor rate-limit ingestion with adapter-real events (route stamping)", () => {
  it("a vendor-limit STREAM error frame lands a cursor_rate_limit cooldown snapshot", async () => {
    const events = await adapterEvents(async function* (opts) {
      for (const frame of [
        { type: "system", subtype: "init", model: "Gemini 3.7 Flash High", chatId: "chat-1" },
        { type: "error", message: INCIDENT },
      ]) {
        const out = opts.parseEvent(frame, opts.spec.session_id);
        if (out) yield* out;
      }
    });
    const limited = events.find((event) => event.rate_limit !== undefined);
    expect(limited?.type).toBe("error");
    // EVERY emitted event carries the route (harness-claude parity), the
    // error branch included — not only the `started` frame.
    for (const event of events) {
      expect(event.credential_route).toBe("vendor_native");
      expect(event.credential_source).toBe("native_session");
    }
    const registry = beforeReset();
    for (const event of events) registry.ingest("cursor", event);
    const snapshots = registry.read().snapshots;
    const cooldown = snapshots.find((snapshot) => snapshot.source === "cursor_rate_limit");
    expect(cooldown).toBeTruthy();
    expect(cooldown?.subject).toMatchObject({
      harness: "cursor",
      credential_route: "vendor_native",
    });
    expect(cooldown?.constraints.some((constraint) => constraint.cooldown_until !== null)).toBe(
      true,
    );
  });

  it("the STDERR-only fatal (sawError=false path) lands the same cooldown snapshot", async () => {
    const events = await stderrEvents(INCIDENT);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "error",
      credential_route: "vendor_native",
      credential_source: "native_session",
    });
    expect(events[0]?.rate_limit).toBeTruthy();
    const registry = beforeReset();
    for (const event of events) registry.ingest("cursor", event);
    const cooldown = registry
      .read()
      .snapshots.find((snapshot) => snapshot.source === "cursor_rate_limit");
    expect(cooldown).toBeTruthy();
    expect(cooldown?.subject.credential_route).toBe("vendor_native");
    expect(cooldown?.constraints[0]?.label).toBe("Cooldown");
  });
});

describe("per-member Cursor cooldowns: producer, registry and both readers (W2 item 4)", () => {
  const limitedOn = (model: string) => stderrEvents(INCIDENT, model);

  it("High's and Low's limits on one account both survive; High-Fast and Medium stay healthy", async () => {
    const high = await limitedOn("grok-4.7-high");
    const low = await limitedOn("grok-4.7-low");
    expect(high[0]?.rate_limit?.applies_to_models).toEqual(["grok-4.7-high"]);
    const registry = beforeReset();
    for (const event of [...high, ...low]) registry.ingest("cursor", event);
    const snapshot = registry
      .read()
      .snapshots.find((candidate) => candidate.source === "cursor_rate_limit");
    const cooling = (snapshot?.constraints ?? []).filter((c) => c.cooldown_until !== null);
    // Low's later limit did not replace High's: one constraint per member scope.
    expect(cooling.map((c) => c.applies_to_models)).toEqual(
      expect.arrayContaining([["grok-4.7-high"], ["grok-4.7-low"]]),
    );
    expect(new Set(cooling.map((c) => c.id)).size).toBe(cooling.length);
    const verdict = (model: string) => ({
      // Read before the incident's own reset day (9/12/2026, its cooldown_until).
      accounts: quotaSnapshotAvailability(snapshot!, { model, now: new Date("2026-09-01") }).state,
      router: cooling.some((c) => quotaConstraintAppliesToModel(c, model)),
    });
    expect(verdict("grok-4.7-high")).toEqual({ accounts: "cooldown", router: true });
    expect(verdict("grok-4.7-low")).toEqual({ accounts: "cooldown", router: true });
    // A different listed variant at the same level, and a healthy sibling.
    expect(verdict("grok-4.7-high-fast")).toEqual({ accounts: "available", router: false });
    expect(verdict("grok-4.7-medium")).toEqual({ accounts: "available", router: false });
  });
});

describe("billing refusals in the quota registry (#318)", () => {
  it("keeps a Cursor invoice refusal through a dashboard read until the profile recheck", async () => {
    const events = await stderrEvents(invoice);
    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event).toMatchObject({
      type: "error",
      credential_source: "native_session",
      credential_route: "vendor_native",
      payload: { cursor_billing_refusal: true },
    });
    const target = { harness: "cursor", profile_id: "cursor-fixture" };
    let now = new Date(event.ts);
    const recheck = now.getTime() + 5 * 60_000;
    const registry = new QuotaRegistry(
      openJournal(),
      [
        {
          vendor: "cursor",
          refresh: async () => ({
            snapshots: [],
            resources: [{ target, balances: observedResourceFacet([], "cursor_dashboard", now) }],
          }),
        },
      ],
      () => now,
    );
    registry.ingest("cursor", event);
    const [snap] = registry.read().snapshots;
    expect(snap).toMatchObject({
      source: "cursor_rate_limit",
      subject: {
        harness: "cursor",
        credential_route: "vendor_native",
        subject_id: target.profile_id,
      },
      constraints: [
        {
          id: REOPENING_UNKNOWN_COOLDOWN_ID,
          label: "Profile recheck (prior Cursor invoice refusal)",
          used_ratio: null,
          resets_at: null,
          cooldown_until: new Date(recheck).toISOString(),
        },
      ],
    });
    expect(snap!.constraints[0]?.applies_to_models).toBeUndefined();
    const original = structuredClone(snap);
    now = new Date(now.getTime() + 60_000);
    const later: QuotaSnapshot = { ...snap!, constraints: [], observed_at: now.toISOString() };
    expect(withoutSupersededQuotaConstraints(snap!, later, now)).toEqual(original);
    const refreshed = await registry.refreshResources(target);
    expect(refreshed.resources[0]?.balances).toMatchObject({ freshness: "fresh", value: [] });
    expect(refreshed.snapshots).toEqual([original]);
    const readAt = (ms: number) => {
      now = new Date(ms);
      return quotaSnapshotAvailability(registry.readAdmission().snapshots[0]!, { now });
    };
    expect(readAt(recheck - 1)).toMatchObject({ state: "cooldown", resets_at: null });
    expect(readAt(recheck).state).toBe("available");
  });

  it.each(["cursor", "codex"])(
    "keeps the ordinary %s cooldown label without a typed invoice flag",
    (harness) => {
      const registry = beforeReset();
      const cursor = harness === "cursor";
      registry.ingest(harness, {
        type: "error",
        session_id: "ses-inv",
        ts: "2026-09-01T00:00:00.000Z",
        error: invoice,
        credential_profile_id: harness + "/account-a",
        credential_route: "vendor_native",
        rate_limit: {
          resets_at: null,
          retry_delay_ms: null,
          ...(cursor ? { applies_to_models: ["gemini-3.7-flash-high"] } : { reopening: "unknown" }),
        },
        status: { kind: "api_retry", error_category: cursor ? "rate_limit" : "billing_error" },
        payload: cursor ? { cursor_vendor_limit: true } : {},
      });
      const expected = cursor
        ? "cooldown:model:gemini-3.7-flash-high"
        : REOPENING_UNKNOWN_COOLDOWN_ID;
      expect(registry.read().snapshots[0]?.constraints).toMatchObject([
        { id: expected, label: "Cooldown" },
      ]);
    },
  );
});

describe("an expired member cooldown leaves the renewed Cursor snapshot (reactive scoped expiry)", () => {
  const T0 = Date.parse("2026-09-01T00:00:00.000Z");
  const at = (minutes: number) => new Date(T0 + minutes * 60_000);
  const limit = (
    minutes: number,
    rateLimit: NonNullable<HarnessEvent["rate_limit"]>,
  ): HarnessEvent =>
    ({
      type: "status",
      ts: at(minutes).toISOString(),
      session_id: "ses",
      credential_profile_id: "a",
      rate_limit: rateLimit,
    }) as HarnessEvent;
  const member = (model: string) => ({
    resets_at: null,
    retry_delay_ms: null,
    applies_to_models: [model],
  });
  const ingest = (events: Array<[number, HarnessEvent]>) => {
    let current: QuotaSnapshot[] = [];
    for (const [minutes, event] of events)
      current = [
        reactiveCooldownSnapshot(
          {
            harness: "cursor",
            credentialRoute: "vendor_native",
            event,
            source: "cursor_rate_limit",
            current,
          },
          at(minutes),
        ),
      ];
    return current[0]!.constraints;
  };

  it("a still-active sibling, a live cooldown past its reset and an unknown reopening are kept", () => {
    const kept = ingest([
      [0, limit(0, member("grok-4.7-high"))],
      [0, limit(0, { ...member("grok-4.7-medium"), reopening: "unknown" })],
      [0, limit(0, { resets_at: null, retry_delay_ms: null, reopening: "unknown" })],
      [1, limit(1, { ...member("grok-4.7-xhigh"), retry_delay_ms: 60 * 60_000 })],
      [2, limit(2, member("grok-4.7-low"))],
      [20, limit(20, { ...member("grok-4.7-max"), resets_at: at(21).toISOString() })],
    ]);
    // High (ended at 5) is gone; xhigh's hour and max's own reset are live; both
    // scoped and account-wide unknown-reopening refusals keep their evidence; Low (ended at 7) is gone.
    expect(kept.map((c) => c.id).sort()).toEqual(
      [
        "cooldown:model:grok-4.7-max",
        "cooldown:model:grok-4.7-xhigh",
        "cooldown:reopening_unknown",
        "cooldown:reopening_unknown:model:grok-4.7-medium",
      ].sort(),
    );
  });

  it("a passed reset never ends a cooldown whose own end is still ahead", () => {
    const kept = ingest([
      [0, limit(0, member("grok-4.7-high"))],
      [10, limit(10, member("grok-4.7-low"))],
    ]);
    expect(kept.map((c) => c.applies_to_models)).toEqual([["grok-4.7-low"]]);
    const live = {
      id: "cooldown:model:grok-4.7-xhigh",
      label: "Cooldown",
      applies_to_models: ["grok-4.7-xhigh"],
      used_ratio: null,
      window_seconds: null,
      resets_at: at(5).toISOString(),
      cooldown_until: at(30).toISOString(),
    };
    const renewed = reactiveCooldownSnapshot(
      {
        harness: "cursor",
        credentialRoute: "vendor_native",
        event: limit(12, member("grok-4.7-medium")),
        source: "cursor_rate_limit",
        current: [
          {
            subject: {
              harness: "cursor",
              credential_route: "vendor_native",
              plan_label: null,
              subject_id: "a",
            },
            source: "cursor_rate_limit",
            observed_at: at(10).toISOString(),
            freshness: "fresh",
            constraints: [...kept, live],
          } as QuotaSnapshot,
        ],
      },
      at(12),
    );
    expect(renewed.constraints.map((c) => c.id)).toContain(live.id);
  });
});
