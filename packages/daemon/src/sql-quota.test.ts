import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bindCredentialMutationWindow } from "@claudexor/core";
import { DurableJournal } from "./store/test-support/fixtures/legacy/journal/index.js";
import {
  ControlQuotaResponse,
  CredentialProfile,
  POLL_REPEATED_AT,
  QuotaSnapshot,
  USAGE_CONFIRMED_AT,
  emptyResourceFacet,
  observedResourceFacet,
  type QuotaFreshness,
} from "@claudexor/schema";
import { QuotaRegistry } from "./quota-registry.js";
import { codexCreditCoverageProblem } from "./codex-credit-admission.js";
import type { QuotaRefreshResult } from "./quota-poll-lanes.js";
import { quotaSnapshotRecords } from "./quota-registry-support.js";
import { BlobFiles } from "./store/blob-files.js";
import { SqlEventLedger } from "./store/event-store.js";
import { EngineStore } from "./store/store.js";
import { createPartition, currentGeneration } from "./store/partitions.js";
import { insertEventInTx, restoreEventSequenceInTx } from "./store/retention.js";
import { decodeJournalCursor, readJournalEvents } from "./store/cursors.js";
import { POLICY_POLL } from "./account-policy-polls.js";
import {
  parseCodexAccountResources,
  parseCodexRateLimitsResponse,
} from "../../harness-codex/src/quota.js";
import { AccountRules } from "../../orchestrator/src/account-policy.js";
import { afterEachClosed } from "../../cli/src/test-support/after-each-closed.js";

const START = Date.parse("2026-10-10T12:00:00.000Z");
const at = (delta = 0) => new Date(START + delta).toISOString();
const TYPES = [
  "quota.resources.observed",
  "quota.resources.invalidated",
  "quota.snapshot.scoped_prepared",
  "quota.snapshot.upserted",
  "quota.window.observed",
  "quota.window.superseded",
  "quota.subject.removed",
  "quota.projection.updated",
];
let root: string;
let time: number;
const opened: EngineStore[] = [];
const journals: DurableJournal[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "sql-quota-")));
  time = START;
});
afterEachClosed(async () => {
  vi.restoreAllMocks();
  for (const j of journals.splice(0)) j.close();
  for (const store of opened.splice(0)) await store.close();
  return () => {
    rmSync(root, { recursive: true, force: true });
  };
});

function snapshot(freshness: QuotaFreshness = "fresh"): QuotaSnapshot {
  return {
    subject: {
      harness: "claude",
      subject_id: "fixture",
      credential_route: "vendor_native",
      plan_label: null,
    },
    source: "claude_oauth_usage",
    observed_at: at(),
    freshness,
    constraints: [
      {
        id: "five_hour",
        label: "5h",
        used_ratio: 1,
        window_seconds: 18000,
        resets_at: at(30_000),
        cooldown_until: null,
      },
      {
        id: "weekly",
        label: "weekly",
        used_ratio: 0.5,
        window_seconds: 604800,
        resets_at: at(86400_000),
        cooldown_until: null,
        applies_to_models: ["fable"],
      },
    ],
  };
}

async function fixture() {
  const store = await EngineStore.open({
    daemonDir: join(root, "sql"),
    workerEntry: resolve(import.meta.dirname, "../dist/store/flusher-worker.js"),
    flusherHooks: { manualTick: true },
    now: () => new Date(time),
  });
  opened.push(store);
  const generation =
    currentGeneration(store, "global") ?? store.transaction(() => createPartition(store, "global"));
  const ledger = new SqlEventLedger(store, new BlobFiles(store), generation);
  return { store, generation, ledger };
}

const CODEX_PAYER = "a".repeat(64);
const OTHER_PAYER = "b".repeat(64);
const CODEX_TARGET = { harness: "codex", profile_id: "work" };

function codexPoll(
  usedRatio: number,
  ordinaryUsageAllowed: boolean | null,
  observedAt = new Date(time),
): QuotaRefreshResult {
  return {
    snapshots: [
      {
        subject: {
          harness: CODEX_TARGET.harness,
          subject_id: CODEX_TARGET.profile_id,
          credential_route: "vendor_native",
          plan_label: null,
        },
        source: "codex_app_server",
        observed_at: observedAt.toISOString(),
        freshness: ordinaryUsageAllowed === null ? "unknown" : "fresh",
        constraints: [
          {
            id: "codex:primary",
            label: "Codex primary",
            window_seconds: 18000,
            used_ratio: usedRatio,
            resets_at: at(120_000),
            cooldown_until: null,
            applies_to_request_kinds: ["text"],
          },
        ],
      },
    ],
    resources: [
      {
        target: CODEX_TARGET,
        balances: observedResourceFacet(
          [
            {
              id: "codex:credits",
              label: "Credits",
              unit: "credits",
              amount: "7.50",
              currency: null,
              decimal_places: null,
              has_balance: true,
              unlimited: false,
            },
          ],
          "codex_app_server",
          observedAt,
        ),
      },
    ],
    ...(ordinaryUsageAllowed !== null
      ? {
          codexCreditPayers: [
            {
              profileId: CODEX_TARGET.profile_id,
              payerId: CODEX_PAYER,
              observedAt: observedAt.toISOString(),
              ordinaryUsageAllowed,
            },
          ],
        }
      : {}),
  };
}

describe("account policy observations", () => {
  const clock = () => new Date(time);
  const alias = { harness: "codex", profile_id: "alias" };
  const ids = ["work", "alias", "other", "legacy"];
  function poll(): Required<QuotaRefreshResult> {
    const credit = {
      status: "available",
      resetType: "codexRateLimits",
      expiresAt: START / 1000 + 90,
    };
    const response = {
      rateLimits: {
        planType: "same plan",
        primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: START / 1000 + 300 },
        secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: START / 1000 + 86400 },
      },
      rateLimitResetCredits: {
        availableCount: 3,
        credits: [
          { ...credit, id: "redeemed", status: "redeemed", expiresAt: START / 1000 + 1 },
          { ...credit, id: "unknown", resetType: "other", expiresAt: START / 1000 + 2 },
          { ...credit, id: "not-yet", grantedAt: START / 1000 + 30, expiresAt: START / 1000 + 45 },
          { ...credit, id: "active" },
        ],
      },
    };
    return {
      snapshots: ids.flatMap((id) => parseCodexRateLimitsResponse(response, clock(), id)),
      resources: ids.map((id) => parseCodexAccountResources(response, id, clock())),
      codexCreditPayers: ids.slice(0, 3).map((profileId) => ({
        profileId,
        payerId: profileId === "other" ? OTHER_PAYER : CODEX_PAYER,
        observedAt: clock().toISOString(),
        ordinaryUsageAllowed: true,
      })),
      absences: [],
    };
  }
  const facts = (owner: QuotaRegistry) =>
    Object.fromEntries(owner.readAccountPolicyFacts().map((row) => [row.profile_id, row]));

  it("pairs only same-poll user and workspace proof, privately, through SQL reopen", async () => {
    const { ledger, store } = await fixture();
    const result = poll();
    const registry = new QuotaRegistry(ledger, [async () => result], clock);
    await registry.refresh();
    const rows = facts(registry);
    expect(rows.work).toMatchObject({
      bonus_expires_at: at(90_000),
      shared_key: expect.any(String),
    });
    expect(rows.alias?.shared_key).toBe(rows.work?.shared_key);
    expect(rows.other?.shared_key).not.toBe(rows.work?.shared_key);
    expect(rows.legacy).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain(CODEX_PAYER);
    expect(JSON.stringify(ledger.records(0, [POLICY_POLL]))).not.toContain(CODEX_PAYER);
    expect(
      readJournalEvents(store, "global")
        .filter((e) => e.type === POLICY_POLL)
        .map((e) => e.payload),
    ).toEqual([null, null, null]);
    expect(registry.read()).not.toHaveProperty("accountFacts");
    await store.close();
    const reopened = (await fixture()).ledger;
    const replay = new QuotaRegistry(reopened, [async () => result], clock);
    expect(facts(replay)).toEqual(rows);
    expect(replay.codexCredits.read("work")).toBeUndefined();
    result.codexCreditPayers[0]!.observedAt = at(-1);
    await replay.refresh(CODEX_TARGET);
    expect(facts(replay).work).toBeUndefined();
    expect(facts(replay).alias).toEqual(rows.alias);
    replay.removeSubject("codex", "alias");
    expect(facts(new QuotaRegistry(reopened, [], clock)).alias).toBeUndefined();
    expect(reopened.records(0, [POLICY_POLL])).toHaveLength(2);
  });

  it("never reuses an old allowance on a failed login or a changed precheck", async () => {
    const { ledger } = await fixture();
    const original = "sha256:" + CODEX_PAYER;
    const replacement = "sha256:" + OTHER_PAYER;
    const full = poll();
    for (const proof of full.codexCreditPayers) proof.payerId = "sha256:" + proof.payerId;
    const failed = (digest: string): QuotaRefreshResult => ({
      snapshots: [],
      resources: [
        {
          target: CODEX_TARGET,
          codex_precheck_digest: digest,
          resets: {
            ...emptyResourceFacet(),
            last_attempt_at: clock().toISOString(),
            last_error: "refresh_failed",
          },
        },
      ],
    });
    let answer: QuotaRefreshResult | Promise<QuotaRefreshResult> = full;
    const registry = new QuotaRegistry(ledger, [async () => answer], clock);
    await registry.refresh();
    const prior = facts(registry).work;
    expect(prior?.shared_key).toBeDefined();
    answer = failed(original);
    await registry.refresh(CODEX_TARGET);
    expect(facts(registry).work).toEqual(prior);
    answer = failed(replacement);
    await registry.refresh(CODEX_TARGET);
    expect(facts(registry).work).toBeUndefined();
    expect(JSON.stringify(registry.readResources())).not.toContain(replacement);
    expect(facts(new QuotaRegistry(ledger, [], clock)).work).toBeUndefined();

    answer = full;
    await registry.refresh();
    const scope = { harnessId: "codex", profileId: "work" };
    bindCredentialMutationWindow((h, id) => (!h || h === "codex") && (!id || id === "work"));
    try {
      registry.noteCredentialChange(undefined, scope);
      await registry.refresh(CODEX_TARGET);
      expect(facts(registry).work).toBeUndefined();
      expect(facts(registry).alias?.bonus_expires_at).toBeUndefined();
    } finally {
      bindCredentialMutationWindow(null);
    }
    expect(facts(new QuotaRegistry(ledger, [], clock)).work).toBeUndefined();
    let release!: (r: QuotaRefreshResult) => void;
    answer = new Promise((done) => (release = done));
    const delayed = registry.refresh(CODEX_TARGET);
    registry.noteCredentialChange(undefined, scope);
    answer = failed(original);
    release(full);
    await delayed;
    expect(facts(new QuotaRegistry(ledger, [], clock)).work).toBeUndefined();
    full.codexCreditPayers[0]!.payerId = replacement;
    answer = full;
    await registry.refresh(CODEX_TARGET);
    const next = facts(registry);
    expect(next.work?.shared_key).toBe(next.other?.shared_key);
    expect(next.work?.shared_key).not.toBe(next.alias?.shared_key);
    expect(JSON.stringify(next)).not.toContain(replacement);
  });

  it("fences both aliases on reset, including delayed replies and same-tick readback", async () => {
    const { ledger, store } = await fixture();
    let resolve!: (result: QuotaRefreshResult) => void;
    let wait = false;
    const registry = new QuotaRegistry(
      ledger,
      [async () => (wait ? new Promise<QuotaRefreshResult>((done) => (resolve = done)) : poll())],
      clock,
    );
    await registry.refresh();
    wait = true;
    const delayed = registry.refresh();
    time += 100;
    registry.invalidateAccountResources(CODEX_TARGET);
    resolve(poll()); // result stamped at delivery
    await delayed;
    for (const owner of [registry, new QuotaRegistry(ledger, [], clock)]) {
      const rows = facts(owner);
      expect(
        owner
          .readAdmission()
          .snapshots.filter((s) => ["work", "alias"].includes(s.subject.subject_id!))
          .map((s) => s.freshness),
      ).toEqual(["unknown", "unknown"]);
      expect(rows.work?.shared_key).toBe(rows.alias?.shared_key);
      expect(rows.work?.bonus_expires_at).toBeUndefined();
      expect(rows.alias?.bonus_expires_at).toBeUndefined();
      expect(rows.other?.bonus_expires_at).toBe(at(90_000));
    }
    wait = false;
    await registry.refresh(alias);
    expect(facts(registry).alias?.bonus_expires_at).toBe(at(90_000));
    await store.close();
    const reopened = (await fixture()).ledger;
    const replay = new QuotaRegistry(reopened, [], clock);
    expect(facts(replay)).toEqual(facts(registry));
    replay.noteCredentialChange(undefined, { harnessId: "codex", profileId: "work" });
    const loggedIn = facts(new QuotaRegistry(reopened, [], clock));
    expect(loggedIn.work).toBeUndefined();
    expect(loggedIn.alias?.bonus_expires_at).toBeUndefined();
    expect(loggedIn.alias?.shared_key).toBeDefined();
    expect(loggedIn.other).toEqual(facts(registry).other);
  });

  it("keeps a newly proved alias but retires its in-flight readings on a shared reset", async () => {
    const { ledger, store } = await fixture();
    let release!: (result: QuotaRefreshResult) => void;
    let wait = false;
    const registry = new QuotaRegistry(
      ledger,
      [async () => (wait ? new Promise<QuotaRefreshResult>((done) => (release = done)) : poll())],
      clock,
    );
    await registry.refresh(CODEX_TARGET);
    wait = true;
    const delayed = registry.refresh();
    time += 10;
    registry.invalidateAccountResources(CODEX_TARGET);
    const batch = poll(); // First answer for alias. The source dates it on delivery.
    for (const resource of batch.resources) {
      resource.balances = codexPoll(1, false).resources![0]!.balances;
    }
    release(batch);
    await delayed;
    const check = (owner: QuotaRegistry) => {
      const rows = facts(owner);
      expect(rows.alias?.shared_key).toBe(rows.work?.shared_key);
      expect(rows.alias?.bonus_expires_at).toBeUndefined();
      expect(rows.other?.bonus_expires_at).toBe(at(90_000));
      const usage = owner.readAdmission().snapshots;
      const resources = owner.readResources();
      expect(usage.find((s) => s.subject.subject_id === "alias")?.freshness).toBe("unknown");
      expect(usage.find((s) => s.subject.subject_id === "other")?.freshness).toBe("fresh");
      const balances = (id: string) =>
        resources.find((r) => r.target.profile_id === id)?.balances.freshness;
      expect(balances("alias")).toBe("stale");
      expect(balances("other")).toBe("fresh");
      expect(owner.codexCredits.read("alias")).toBeUndefined();
    };
    check(registry);
    expect(registry.codexCredits.read("other")).toBeDefined();
    await store.close();
    const reopened = (await fixture()).ledger;
    const replay = new QuotaRegistry(reopened, [async () => poll()], clock);
    check(replay);
    await replay.refresh(alias);
    expect(facts(replay).alias?.bonus_expires_at).toBe(at(90_000));
    expect(replay.codexCredits.read("alias")).toBeDefined();
  });

  it("keeps the alias's own usage confirmation through a peer login and SQL reopen", async () => {
    const { ledger, store } = await fixture();
    const registry = new QuotaRegistry(ledger, [async () => poll()], clock);
    await registry.refresh();
    time += 350_000;
    await registry.refresh();
    time += 10;
    registry.noteCredentialChange(undefined, { harnessId: "codex", profileId: "work" });
    await store.close();
    const replay = new QuotaRegistry((await fixture()).ledger, [], clock);
    const confirmation = (id: string) =>
      replay.readAdmission().snapshots.find((s) => s.subject.subject_id === id)?.[
        USAGE_CONFIRMED_AT
      ];
    expect(confirmation("work")).toBeUndefined();
    expect(confirmation("alias")).toBe(at(350_000));
    time += 300_000;
    expect(confirmation("alias")).toBeUndefined();
  });

  it("retries a login marker without a balance and forgets a removed peer before retry", async () => {
    const { ledger, store } = await fixture();
    const registry = new QuotaRegistry(ledger, [async () => poll()], clock);
    await registry.refresh();
    const append = ledger.appendBatch.bind(ledger);
    let failed = false;
    vi.spyOn(ledger, "appendBatch").mockImplementation((rows) => {
      if (!failed && rows.some((row) => row.type === POLICY_POLL)) {
        failed = true;
        throw new Error("Synthetic policy write failure");
      }
      return append(rows);
    });
    registry.noteCredentialChange(undefined, { harnessId: "codex", profileId: "work" });
    expect(failed).toBe(true);
    expect(facts(registry).work).toBeUndefined();
    expect(facts(registry).alias?.bonus_expires_at).toBeUndefined();
    registry.removeSubject("codex", "alias");
    await store.close();
    const replay = new QuotaRegistry((await fixture()).ledger, [], clock);
    expect(facts(replay)).toEqual({ other: facts(registry).other });
  });

  it.each(["missing", "incomplete", "partial", "legacy", "failed"] as const)(
    "a peer's %s reset inventory leaves the confirmed bonus until a proven spend",
    async (kind) => {
      const { ledger } = await fixture();
      const full = () => {
        const batch = poll();
        for (const payer of batch.codexCreditPayers) payer.payerId = "sha256:" + payer.payerId;
        return batch;
      };
      let batch = full();
      const registry = new QuotaRegistry(ledger, [async () => batch], clock);
      await registry.refresh();
      time += 10;
      batch = full();
      const aliasRow = batch.resources[1]!;
      const resets = aliasRow.resets!;
      if (kind === "missing") delete aliasRow.resets;
      if (kind === "incomplete") resets.value![0]!.grants = null;
      if (kind === "partial") {
        const offer = resets.value![0]!;
        offer.grants = [{ ...offer.grants!.at(-1)!, expires_at: at(120_000) }];
      }
      if (kind === "failed") resets.last_error = "refresh_failed";
      if (kind === "legacy") {
        aliasRow.codex_precheck_digest = "sha256:" + CODEX_PAYER;
        batch.codexCreditPayers.splice(1, 1);
        resets.value![0]!.available_count = 0;
      }
      await registry.refresh(alias);
      for (const owner of [registry, new QuotaRegistry(ledger, [], clock)]) {
        const rows = facts(owner);
        expect(rows.alias?.shared_key).toBe(rows.work?.shared_key);
        expect(rows.work?.bonus_expires_at).toBe(at(90_000));
        if (kind === "partial") expect(rows.alias?.bonus_expires_at).toBe(at(120_000));
      }
      time += 10;
      batch = full();
      batch.resources[1]!.resets!.value = [];
      await registry.refresh(alias);
      expect(facts(registry).work?.bonus_expires_at).toBeUndefined();
      expect(facts(new QuotaRegistry(ledger, [], clock)).work?.bonus_expires_at).toBeUndefined();
    },
  );

  it("retires older shared deadlines on an observed spend and ignores a late old poll", async () => {
    const { ledger } = await fixture();
    const initial = poll();
    let result = initial;
    const registry = new QuotaRegistry(ledger, [async () => result], clock);
    await registry.refresh();
    time += 10;
    result = poll();
    result.resources[0]!.resets!.value![0]!.available_count = 0;
    await registry.refresh(CODEX_TARGET);
    expect(facts(registry).work?.bonus_expires_at).toBeUndefined();
    expect(facts(registry).alias?.bonus_expires_at).toBeUndefined();
    result = initial;
    await registry.refresh(alias);
    expect(facts(registry).alias?.bonus_expires_at).toBeUndefined();
    registry.removeSubject("codex", "work");
    const replay = new QuotaRegistry(ledger, [], clock);
    expect(facts(replay).alias?.bonus_expires_at).toBeUndefined();
    expect(facts(replay).other?.bonus_expires_at).toBe(at(90_000));
  });

  const week = (used_ratio: number | null, resets_at: string | null) => ({
    id: "weekly",
    label: "Weekly",
    used_ratio,
    window_seconds: 604_800,
    resets_at,
    cooldown_until: null,
  });
  const gemini = { applies_to_model_prefixes: ["gemini-"], applies_to_unspecified_model: true };
  /** One poll of three logins: a started week, and two that nobody used, so they have no reset. */
  const usagePolls = () =>
    [
      { harness: "claude", subject_id: "used", window: week(0.11, at(4 * 86_400_000)) },
      { harness: "claude", subject_id: "unused", window: week(0, null) },
      { harness: "agy", subject_id: "agy", window: { ...week(0, null), ...gemini } },
    ].map(({ harness, subject_id, window }) =>
      QuotaSnapshot.parse({
        subject: { harness, subject_id, credential_route: "vendor_native", plan_label: null },
        source: harness === "agy" ? "agy_command_usage" : "claude_oauth_usage",
        observed_at: clock().toISOString(),
        freshness: "fresh",
        constraints: [window],
      }),
    );
  /** The accounts a 20% weekly reserve, or a live refusal, keeps from new work. */
  const held = (owner: QuotaRegistry) =>
    usagePolls().flatMap(({ subject: { harness, subject_id } }) => {
      const profile = CredentialProfile.parse({
        profile_id: subject_id,
        harness_id: harness,
        display_name: subject_id,
        credential_kind: "config_dir_login",
        isolation_locator: "/tmp/fixture",
      });
      const { breach, block } = new AccountRules({
        registry: [profile],
        harnessId: harness,
        policy: { accounts: { [profile.profile_id]: { weekly_keep_percent: 20 } } },
      }).limits({ ...owner.readAdmission(), profile, headroomThreshold: 1, now: time });
      return breach || block ? [profile.profile_id] : [];
    });

  it("lets a weekly reserve count polls that repeat the journaled figures, through SQL reopen", async () => {
    const { ledger, store } = await fixture();
    const registry = new QuotaRegistry(ledger, [async () => ({ snapshots: usagePolls() })], clock);
    for (const delta of [0, 361_200, 25 * 3_600_000]) {
      time = START + delta;
      await registry.refresh();
    }
    await store.close();
    const replay = new QuotaRegistry((await fixture()).ledger, [], clock);
    for (const owner of [registry, replay]) expect(held(owner)).toEqual([]);
    // The journal has only the first poll in full, and by that one every other reader ages it.
    const first = { observed_at: at(), freshness: "stale" };
    expect(replay.readAdmission().snapshots).toMatchObject([first, first, first]);
    // Without another poll the week is unknown again five minutes later, as in the daemon.
    time += 300_000;
    for (const owner of [registry, replay]) expect(held(owner)).toEqual([]);
    time += 1;
    for (const owner of [registry, replay]) expect(held(owner)).toEqual(["used", "unused", "agy"]);
  });

  const used = { harness: "claude", profile_id: "used" };
  type Poll = (result: QuotaRefreshResult) => Promise<unknown>;
  it.each<[string, (owner: QuotaRegistry, poll: Poll) => unknown, boolean?]>([
    [
      "a login",
      (owner) => owner.noteCredentialChange(undefined, { harnessId: "claude", profileId: "used" }),
    ],
    ["a reset", (owner) => owner.invalidateAccountResources(used)],
    [
      "a poll without a usable answer",
      (_owner, poll) => poll({ snapshots: [{ ...usagePolls()[0]!, freshness: "unknown" }] }),
    ],
    [
      "polls of other accounts alone",
      (_owner, poll) => {
        time += 361_200;
        return poll({ snapshots: usagePolls().slice(1) });
      },
    ],
    [
      "a provider's refusal",
      (owner) => {
        const until = { window_seconds: null, cooldown_until: at(86_400_000) };
        const constraints = [{ ...week(null, null), ...until, id: "cooldown" }];
        owner.upsert({ ...usagePolls()[0]!, source: "claude_api_retry", constraints });
      },
    ],
    // The daemon still has its last reading in memory. After a restart the next poll must bring it.
    [
      "a reply about paid usage alone",
      (_owner, poll) =>
        poll({
          snapshots: [],
          resources: [
            { target: used, spending: observedResourceFacet([], "claude_oauth_usage", clock()) },
          ],
        }),
      false,
    ],
  ])("no longer counts a repeated poll after %s", async (_name, event, daemonHolds = true) => {
    const { ledger } = await fixture();
    let answer: QuotaRefreshResult;
    const registry = new QuotaRegistry(ledger, [async () => answer], clock);
    const poll: Poll = (result) => {
      answer = result;
      return registry.refresh();
    };
    const holds = (owner: QuotaRegistry) => held(owner).includes("used");
    await poll({ snapshots: usagePolls() });
    time += 361_200;
    await poll({ snapshots: usagePolls() });
    expect(holds(new QuotaRegistry(ledger, [], clock))).toBe(false);
    time += 1000;
    await event(registry, poll);
    expect([registry, new QuotaRegistry(ledger, [], clock)].map(holds)).toEqual([
      daemonHolds,
      true,
    ]);
  });
});

describe("native Codex quota evidence", () => {
  it("keeps a confirmed 90% ordinary denial through SQL reopen, without reviving credit proof", async () => {
    const first = await fixture();
    let ordinaryUsageAllowed: boolean | null = false;
    let currentPayer = CODEX_PAYER;
    const refresh = vi.fn(async () => codexPoll(0.9, ordinaryUsageAllowed));
    const bindings = { currentPayer: () => currentPayer };
    const clock = () => new Date(time);
    const before = new QuotaRegistry(
      first.ledger,
      [refresh],
      clock,
      undefined,
      undefined,
      bindings,
    );
    await before.refresh();
    expect(before.readAdmission().snapshots[0]?.includedUsageDenied).toBe(true);
    before.invalidateAccountResources(CODEX_TARGET);
    expect(before.readAdmission().snapshots[0]?.includedUsageDenied).toBe(true);
    await first.store.close();
    // The measured reset elapses. It does not open independently denied usage.
    time += 120_000;
    const { ledger } = await fixture();
    const replayed = new QuotaRegistry(ledger, [refresh], clock, undefined, undefined, bindings);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(replayed.readAdmission().snapshots[0]?.includedUsageDenied).toBe(true);
    expect(replayed.codexCredits.facts(CODEX_TARGET.profile_id).payer).toBeUndefined();
    expect(replayed.read().snapshots[0]?.constraints[0]?.used_ratio).toBe(0.9);
    expect(replayed.read().snapshots[0]).not.toHaveProperty("includedUsageDenied");
    expect(ControlQuotaResponse.safeParse(replayed.read()).success).toBe(true);

    currentPayer = OTHER_PAYER;
    expect(replayed.readAdmission().snapshots[0]?.includedUsageDenied).toBeUndefined();
    currentPayer = CODEX_PAYER;
    ordinaryUsageAllowed = null;
    await replayed.refresh();
    expect(replayed.readAdmission().snapshots[0]?.includedUsageDenied).toBe(true);
    expect(
      replayed.readAdmission(START + 300_001).snapshots[0]?.includedUsageDenied,
    ).toBeUndefined();

    ordinaryUsageAllowed = true;
    time += 1;
    await replayed.refresh();
    // The original still-fresh denial must not revive after another restart.
    const recovered = new QuotaRegistry(ledger, [], clock, undefined, undefined, bindings);
    expect(recovered.readAdmission().snapshots[0]?.includedUsageDenied).toBeUndefined();
    expect(recovered.codexCredits.facts(CODEX_TARGET.profile_id).payer).toBeUndefined();
  });

  it("tells a poll before a reset from one after it in the same millisecond, through SQL reopen (INV-135)", async () => {
    const { store, ledger } = await fixture();
    const clock = () => new Date(time);
    const registry = new QuotaRegistry(ledger, [], clock);
    const [poll] = codexPoll(0.5, true).snapshots;
    const seen = (owner: QuotaRegistry) => [
      owner.readAdmission().snapshots[0]!.freshness,
      owner.read().snapshots[0]!.freshness,
    ];
    registry.upsert(poll!);
    registry.invalidateAccountResources(CODEX_TARGET);
    for (const owner of [registry, new QuotaRegistry(ledger, [], clock)])
      expect(seen(owner)).toEqual(["unknown", "stale"]);
    // The same answer, read again on the same tick, is evidence about the account after its reset.
    registry.upsert(poll!);
    expect(seen(registry)).toEqual(["fresh", "fresh"]);
    await store.close();
    const reopened = new QuotaRegistry((await fixture()).ledger, [], clock);
    expect(seen(reopened)).toEqual(["fresh", "fresh"]);
    // Once it has only aged it is stale to routing too, and a stale poll may date a week.
    time += 300_001;
    for (const owner of [registry, reopened]) expect(seen(owner)).toEqual(["stale", "stale"]);
  });

  it("keeps only the matching balance historical after depletion, a delayed poll and SQL reopen", async () => {
    const { store, ledger, generation } = await fixture();
    const sibling = { ...CODEX_TARGET, profile_id: "sibling" };
    const poll = () => {
      const batch = codexPoll(1, false);
      const resource = batch.resources![0]!;
      batch.resources = [
        {
          ...resource,
          spending: observedResourceFacet([], "codex_app_server", new Date(time)),
          resets: observedResourceFacet([], "codex_app_server", new Date(time)),
          diagnostics: observedResourceFacet([], "codex_app_server", new Date(time)),
        },
        { ...resource, target: sibling },
      ];
      return batch;
    };
    let refresh = async () => poll();
    const clock = () => new Date(time);
    const bindingOptions = {
      currentPayer: (id: string) => (id === sibling.profile_id ? OTHER_PAYER : CODEX_PAYER),
    };
    const registry = new QuotaRegistry(
      ledger,
      [() => refresh()],
      clock,
      undefined,
      undefined,
      bindingOptions,
    );
    const coverage = (owner = registry) => {
      const { snapshots, resources, payer, now } = owner.codexCredits.facts(
        CODEX_TARGET.profile_id,
      );
      return payer && codexCreditCoverageProblem(snapshots, resources, payer, null, now);
    };
    const depletion = (payer?: string, profileId = CODEX_TARGET.profile_id) =>
      registry.ingest(
        "codex",
        {
          type: "status",
          session_id: "fixture-session",
          ts: at(time - START),
          credential_route: "vendor_native",
          credential_profile_id: profileId,
          payload: { codex_credits_depleted: true },
        },
        payer,
      );

    await registry.refresh();
    expect(coverage()).toBeNull();
    const readRow = (owner = registry) =>
      owner.readResources().find((row) => row.target.profile_id === CODEX_TARGET.profile_id)!;
    const readSibling = () =>
      registry.readResources().find((row) => row.target.profile_id === sibling.profile_id);
    const positive = readRow();
    const untouchedSibling = readSibling();
    const initialQuota = registry.read();
    const initialSeq = currentGeneration(store, "global")!.nextSeq;
    expect(positive.balances).toMatchObject({ freshness: "fresh", value: [{ amount: "7.50" }] });
    depletion(CODEX_PAYER); // equally dated is not a newer observation
    time += 10;
    depletion(); // profile stamp is not proof of a payer
    depletion(OTHER_PAYER);
    depletion(CODEX_PAYER, "sibling");
    expect(coverage()).toBeNull();
    expect(readRow()).toEqual(positive);
    expect(readSibling()).toEqual(untouchedSibling);
    expect(currentGeneration(store, "global")!.nextSeq).toBe(initialSeq);

    let finishPoll!: (result: QuotaRefreshResult) => void;
    const olderPoll = poll();
    refresh = () => new Promise((resolve) => (finishPoll = resolve));
    const pending = registry.refreshWithCursor();
    await vi.waitFor(() => expect(finishPoll).toBeTypeOf("function"));
    time += 10;
    depletion(CODEX_PAYER);
    const immediate = coverage();
    const publicImmediately = readRow();
    const afterDepletionSeq = currentGeneration(store, "global")!.nextSeq;
    depletion(CODEX_PAYER);
    expect(currentGeneration(store, "global")!.nextSeq).toBe(afterDepletionSeq);
    const replayedImmediately = readRow(new QuotaRegistry(ledger, [], clock));
    const directWrites = ledger.records(initialSeq - 1, TYPES);
    const quotaImmediately = registry.read();
    const siblingImmediately = readSibling();
    finishPoll(olderPoll);
    const refreshed = await pending;
    expect(immediate).toBe("credits_unavailable");
    expect(coverage()).toBe("credits_unavailable");
    expect(publicImmediately).toEqual({
      ...positive,
      balances: { ...positive.balances, freshness: "stale" },
    });
    expect(replayedImmediately).toEqual(publicImmediately);
    expect(quotaImmediately).toEqual(initialQuota);
    expect(siblingImmediately).toEqual(untouchedSibling);
    expect(directWrites.map((row) => row.type)).toEqual([
      "quota.resources.observed",
      "quota.projection.updated",
    ]);
    expect(readRow()).toEqual({
      ...olderPoll.resources![0],
      balances: { ...olderPoll.resources![0]!.balances, freshness: "stale" },
    });
    expect(refreshed.resources).toEqual(registry.readResources());
    expect(registry.read().snapshots[0]?.constraints[0]?.used_ratio).toBe(1);
    const sequence = decodeJournalCursor(
      refreshed.quotaEventCursor,
      "global",
      generation.epoch,
      currentGeneration(store, "global")!.nextSeq,
    );
    expect(ledger.records(sequence - 1, ["quota.projection.updated"])[0]?.seq).toBe(sequence);
    const rowsBeforeClose = registry.readResources();
    const retainedBeforeClose = ledger.records(0, TYPES);
    expect(retainedBeforeClose.filter((r) => r.type === "quota.resources.observed")).toHaveLength(
      2,
    );
    await store.close();
    const reopened = await fixture();
    const recovered = new QuotaRegistry(
      reopened.ledger,
      [() => refresh()],
      clock,
      undefined,
      undefined,
      bindingOptions,
    );
    expect(recovered.readResources()).toEqual(rowsBeforeClose);
    expect(coverage(recovered)).toBeUndefined();
    expect(reopened.ledger.records(0, TYPES)).toEqual(retainedBeforeClose);

    time += 10;
    refresh = async () => poll();
    await recovered.refresh();
    expect(coverage(recovered)).toBeNull();
    expect(readRow(recovered).balances).toMatchObject({
      freshness: "fresh",
      observed_at: at(time - START),
    });
  });
});

describe("what the weekly order alone keeps of a poll (INV-135)", () => {
  const [MARK, UPSERTED] = ["quota.poll.undated", "quota.snapshot.upserted"];
  const target = { harness: "claude", profile_id: "fixture" };
  const clock = () => new Date(time);
  const poll = () => ({ ...snapshot(), observed_at: clock().toISOString() });
  const marks = (ledger: SqlEventLedger) => ledger.records(0, [MARK]).map((row) => row.payload);
  const claude = (registry: QuotaRegistry) =>
    registry.readAdmission().snapshots.find((s) => s.source === "claude_oauth_usage")!;
  /** For which requests each source's stored reading dates no week. */
  const undated = (registry: QuotaRegistry) =>
    Object.fromEntries(registry.readAdmission().snapshots.map((s) => [s.source, s.datesNoWeek]));

  it("keeps one mark a row through SQL reopen, until the row's next poll or its removal", async () => {
    const first = await fixture();
    const registry = new QuotaRegistry(first.ledger, [], clock);
    registry.upsert(codexPoll(0.5, true).snapshots[0]!);
    // A login that names the row, then one that may have changed every row of its harness.
    for (const profileId of ["fixture", null]) {
      time += 1000;
      registry.upsert(poll());
      expect(undated(registry)).toEqual({});
      // The login window opens and closes.
      for (let edge = 0; edge < 2; edge += 1)
        registry.noteCredentialChange(undefined, { harnessId: "claude", profileId });
    }
    expect(marks(first.ledger)).toEqual([
      { version: 1, target, scope: "any_request", observed_at: at(2000) },
    ]);
    expect(undated(registry)).toEqual({ claude_oauth_usage: "any_request" });

    await first.store.close();
    const { ledger } = await fixture();
    const reopened = new QuotaRegistry(ledger, [], clock);
    expect(undated(reopened)).toEqual({ claude_oauth_usage: "any_request" });
    // The mark changes nothing that is shown, so it leaves no projection to publish again.
    const saved = ledger.records(0, TYPES);
    reopened.recoverAfterStartup();
    expect(ledger.records(0, TYPES)).toEqual(saved);

    time += 1000;
    reopened.upsert(poll());
    expect(undated(reopened)).toEqual({});
    reopened.noteCredentialChange(undefined, { harnessId: "claude" });
    expect(marks(ledger)).toHaveLength(1);
    reopened.removeSubject("claude", "fixture");
    expect(marks(ledger)).toEqual([]);
    // The same name added again, read in the same millisecond.
    reopened.upsert(poll());
    expect(undated(reopened)).toEqual({});
  });

  it("keeps when a repeated poll dated the week again, beside the poll the reading ages by", async () => {
    const { store, ledger } = await fixture();
    const registry = new QuotaRegistry(ledger, [], clock);
    registry.upsert(poll());
    registry.noteCredentialChange(undefined, { harnessId: "claude" });
    const polls = () => ledger.records(0, ["quota.snapshot.scoped_prepared", UPSERTED]);
    const stored = polls();
    time += 1000;
    registry.upsert(poll());
    // The same figures as before the login: no poll is written, with or without the order.
    expect(polls()).toEqual(stored);
    expect(marks(ledger)).toEqual([{ version: 1, target, scope: null, observed_at: at(1000) }]);
    time += 1000;
    registry.upsert(poll());
    // One more says nothing new to the order.
    expect(marks(ledger)).toHaveLength(1);
    expect(claude(registry)[POLL_REPEATED_AT]).toBeUndefined();

    await store.close();
    const row = claude(new QuotaRegistry((await fixture()).ledger, [], clock));
    expect(row).toEqual({ ...snapshot(), [POLL_REPEATED_AT]: at(1000) });
    // The key stays inside the process.
    expect(QuotaSnapshot.parse(row)).toEqual(snapshot());
    expect(JSON.parse(JSON.stringify(row))).toEqual(snapshot());
  });

  it("does not take a poll from before the login for a new one when it is journaled again", async () => {
    const { store, ledger } = await fixture();
    const registry = new QuotaRegistry(ledger, [], clock);
    const [stored] = codexPoll(0.5, true).snapshots;
    registry.upsert(stored!);
    registry.noteCredentialChange(undefined, { harnessId: "codex", profileId: "work" });
    // A run's log brings an older reading of the same window, and the poll that outdates it is
    // written again: after the mark in the journal, and still from before the login.
    registry.upsert({ ...stored!, source: "codex_rollout", observed_at: at(-1000) });
    const saved = ledger.records(0, [MARK, UPSERTED]);
    expect(saved.map((row) => (row.payload as Partial<QuotaSnapshot>).source ?? row.type)).toEqual([
      MARK,
      "codex_app_server",
      "codex_rollout",
    ]);
    await store.close();
    const reopened = new QuotaRegistry((await fixture()).ledger, [], clock);
    for (const owner of [registry, reopened])
      expect(undated(owner)).toEqual({ codex_app_server: "any_request" });
  });

  it.each([
    ["writes it once the journal takes it", false],
    ["drops it with an account that is removed first", true],
  ])("holds a mark that could not be written, and %s", async (_outcome, removed) => {
    const { store, ledger } = await fixture();
    const log = vi.fn();
    const registry = new QuotaRegistry(ledger, [], clock, undefined, undefined, { log });
    const loginEdge = () => registry.noteCredentialChange(undefined, { harnessId: "claude" });
    registry.upsert(poll());
    const disk = vi.spyOn(ledger, "appendBatch").mockImplementation(() => {
      throw new Error("disk full");
    });
    loginEdge();
    expect(log.mock.calls).toEqual([
      ["Could not save what the weekly order must know after a restart; will retry."],
    ]);
    // In memory the login counts at once.
    expect(undated(registry)).toEqual({ claude_oauth_usage: "any_request" });
    disk.mockRestore();
    if (removed) {
      registry.removeSubject("claude", "fixture");
      expect(marks(ledger)).toEqual([]);
      return;
    }
    loginEdge();
    expect(marks(ledger)).toHaveLength(1);
    await store.close();
    const reopened = new QuotaRegistry((await fixture()).ledger, [], clock);
    expect(undated(reopened)).toEqual({ claude_oauth_usage: "any_request" });
  });
});

describe("QuotaRegistry over SQL EventLedger", () => {
  it.each(["fresh", "stale", "unknown"] as const)(
    "T-QUOTA-1 preserves #436 %s evidence on restart and passive reads",
    async (freshness) => {
      const first = await fixture();
      const raw = snapshot(freshness);
      new QuotaRegistry(first.ledger, [], () => new Date(time)).upsert(raw);
      await first.store.close();
      time += 60_000;
      const { store, ledger } = await fixture();
      const refresh = vi.fn(async () => ({ snapshots: [] }));
      const registry = new QuotaRegistry(ledger, [refresh], () => new Date(time));
      const rows = ledger.records(0, TYPES);
      const seq = currentGeneration(store, "global")!.nextSeq;
      const legacy = registry.read();
      const projected = registry.readConstraintFreshness();
      expect(projected.snapshots[0]!.constraints.map((c) => c.freshness)).toEqual(
        freshness === "fresh" ? ["stale", "fresh"] : [freshness, freshness],
      );
      expect(projected.snapshots[0]!.observed_at).toBe(raw.observed_at);
      expect(ControlQuotaResponse.parse(legacy)).toEqual(legacy);
      expect(() => ControlQuotaResponse.parse(projected)).toThrow();
      expect(() => QuotaSnapshot.parse(projected.snapshots[0])).toThrow();
      projected.snapshots[0]!.constraints[1]!.applies_to_models!.push("other");
      projected.snapshots[0]!.constraints[0]!.used_ratio = 0;
      expect(registry.read()).toEqual(legacy);
      time = START + 300_001;
      const aged = registry.readConstraintFreshness();
      expect(aged.snapshots[0]!.constraints[1]!.freshness).toBe(
        freshness === "unknown" ? "unknown" : "stale",
      );
      expect(aged.snapshots[0]!.constraints[0]!.used_ratio).toBe(1);
      expect(aged.snapshots[0]!.observed_at).toBe(raw.observed_at);
      expect(refresh).not.toHaveBeenCalled();
      expect(ledger.records(0, TYPES)).toEqual(rows);
      expect(currentGeneration(store, "global")!.nextSeq).toBe(seq);
    },
  );

  it("rolls back a real mid-batch SQLite failure before quota maps or cursor advance", async () => {
    const { store, ledger } = await fixture();
    const registry = new QuotaRegistry(ledger, [], () => new Date(time));
    registry.upsert(snapshot());
    const before = registry.read();
    const records = ledger.records(0, TYPES);
    const next = currentGeneration(store, "global")!.nextSeq;
    store.transaction(() =>
      store
        .prepare(
          "CREATE TEMP TRIGGER fail_quota BEFORE INSERT ON event WHEN NEW.type = 'quota.snapshot.upserted' BEGIN SELECT RAISE(ABORT, 'quota rollback probe'); END",
        )
        .run(),
    );
    const update = {
      ...snapshot(),
      observed_at: at(1000),
      constraints: snapshot().constraints.map((c) => ({ ...c, used_ratio: 0.2 })),
    };
    expect(() => registry.upsert(update)).toThrow(/quota rollback probe/);
    expect(registry.read()).toEqual(before);
    expect(ledger.records(0, TYPES)).toEqual(records);
    expect(currentGeneration(store, "global")!.nextSeq).toBe(next);
    expect(store.inTransaction).toBe(false);
    store.transaction(() => store.prepare("DROP TRIGGER fail_quota").run());
    registry.upsert(update);
    expect(registry.read().snapshots[0]!.constraints.every((c) => c.used_ratio === 0.2)).toBe(true);
    const saved = ledger.records(0, TYPES);
    const prepare = saved.find((r) => r.type === "quota.snapshot.scoped_prepared")!;
    const upsert = saved.find((r) => r.type === "quota.snapshot.upserted")!;
    expect(upsert.seq).toBe(prepare.seq + 1);
    expect(new QuotaRegistry(ledger, [], () => new Date(time)).read()).toEqual(registry.read());
  });

  it("imports sparse original sequences without turning an interrupted scoped pair into an adjacent pair", async () => {
    const { store, ledger, generation } = await fixture();
    const gap = snapshot();
    const adjacent = { ...snapshot(), subject: { ...snapshot().subject, subject_id: "adjacent" } };
    const missingPair = quotaSnapshotRecords(gap);
    const validPair = quotaSnapshotRecords(adjacent);
    expect(missingPair).toHaveLength(2);
    store.transaction(() => {
      insertEventInTx(store, generation.pid, { ...missingPair[0]!, seq: 5, time: at(5) });
      insertEventInTx(store, generation.pid, {
        type: "thread.entities_upserted",
        payload: {},
        seq: 6,
        time: at(6),
      });
      insertEventInTx(store, generation.pid, { ...missingPair[1]!, seq: 7, time: at(7) });
      insertEventInTx(store, generation.pid, { ...validPair[0]!, seq: 20, time: at(20) });
      insertEventInTx(store, generation.pid, { ...validPair[1]!, seq: 21, time: at(21) });
      restoreEventSequenceInTx(store, generation.pid, 100);
    });
    expect(ledger.records(0, TYPES).map((r) => [r.seq, r.time])).toEqual([
      [5, at(5)],
      [7, at(7)],
      [20, at(20)],
      [21, at(21)],
    ]);
    const registry = new QuotaRegistry(ledger, [], () => new Date(time));
    const rows = registry.read().snapshots;
    expect(
      rows.find((r) => r.subject.subject_id === "fixture")!.constraints[1]!.applies_to_models,
    ).toBeUndefined();
    expect(
      rows.find((r) => r.subject.subject_id === "adjacent")!.constraints[1]!.applies_to_models,
    ).toEqual(["fable"]);
    registry.recoverAfterStartup();
    expect(ledger.records(99, ["quota.projection.updated"])[0]?.seq).toBe(100);
  });

  it("retains all eight event kinds, supersession, resource cutoffs and the exact response marker", async () => {
    const { store, ledger, generation } = await fixture();
    const legacy = new DurableJournal({
      rootDir: join(root, "legacy"),
      partition: "global",
      now: () => new Date(time),
    });
    journals.push(legacy);
    const resources = () => ({
      target: { harness: "claude", profile_id: "fixture" },
      spending: observedResourceFacet([], "claude_oauth_usage", new Date(time)),
    });
    const refresh = async () => ({ snapshots: [] as QuotaSnapshot[], resources: [resources()] });
    const sql = new QuotaRegistry(ledger, [refresh], () => new Date(time));
    const old = new QuotaRegistry(legacy, [refresh], () => new Date(time));
    const seen = new Set<string>();
    // Later mutations intentionally fold out earlier events. Sample the retained SQL rows at each step.
    const remember = () => {
      const rows = store.prepare("SELECT DISTINCT type FROM event WHERE pid=?").all(generation.pid);
      for (const row of rows) seen.add(String(row["type"]));
    };
    const compare = () => {
      remember();
      expect(sql.read()).toEqual(old.read());
      expect(sql.readResources()).toEqual(old.readResources());
      expect(sql.readConstraintFreshness()).toEqual(old.readConstraintFreshness());
    };
    for (const registry of [sql, old]) registry.upsert(snapshot());
    compare();
    time += 1000;
    const partial: QuotaSnapshot = {
      ...snapshot(),
      source: "claude_rate_limit_event",
      observed_at: at(1000),
      constraints: [{ ...snapshot().constraints[0]!, resets_at: at(86400_000), used_ratio: 1 }],
    };
    for (const registry of [sql, old]) registry.upsert(partial);
    compare();
    time += 1000;
    const renewed = {
      ...snapshot(),
      observed_at: at(2000),
      constraints: snapshot().constraints.map((c) => ({
        ...c,
        resets_at: at(86400_000),
        used_ratio: 0.1,
      })),
    };
    for (const registry of [sql, old]) registry.upsert(renewed);
    compare();
    await sql.refresh();
    await old.refresh();
    compare();
    time += 60_000;
    for (const registry of [sql, old])
      registry.invalidateAccountResources({ harness: "claude", profile_id: "fixture" });
    compare();
    const cutoff = new QuotaRegistry(ledger, [], () => new Date(time));
    expect(cutoff.readResources()).toEqual(sql.readResources());
    expect(cutoff.readResources()).toMatchObject([{ spending: { value: [], freshness: "stale" } }]);
    expect(cutoff.readConstraintFreshness()).toEqual(sql.readConstraintFreshness());
    expect(sql.readConstraintFreshness().snapshots).toMatchObject([
      {
        constraints: [
          { id: "five_hour", freshness: "stale" },
          { id: "weekly", freshness: "stale" },
        ],
      },
    ]);
    const response = await sql.refreshWithCursor();
    const sequence = decodeJournalCursor(
      response.quotaEventCursor,
      "global",
      generation.epoch,
      currentGeneration(store, "global")!.nextSeq,
    );
    expect(ledger.records(sequence - 1, ["quota.projection.updated"])[0]?.seq).toBe(sequence);
    expect(response.response.snapshots).toEqual(sql.read().snapshots);
    const replay = new QuotaRegistry(ledger, [], () => new Date(time));
    expect(replay.read()).toEqual(sql.read());
    expect(replay.readResources()).toEqual(sql.readResources());
    for (const registry of [sql, old]) registry.removeSubject("claude", "fixture");
    remember();
    expect([...seen].sort()).toEqual([...TYPES].sort());
    expect(sql.read().snapshots).toEqual([]);
    expect(new QuotaRegistry(ledger, [], () => new Date(time)).read().snapshots).toEqual([]);
  });

  it("skips setup history when an undated poll already retired legacy spending", async () => {
    const { ledger } = await fixture();
    const target = { harness: "claude", profile_id: "legacy-paid" };
    ledger.append("quota.resources.observed", {
      version: 1,
      observation: {
        target,
        spending: observedResourceFacet(
          [
            {
              id: "extra_usage",
              label: "Extra",
              enabled: true,
              used: null,
              limit: null,
              unit: "credits",
              currency: null,
              decimal_places: null,
              resets_at: null,
              reason: null,
            },
          ],
          "claude_oauth_usage",
          new Date(time),
        ),
      },
    });
    const replay = () =>
      new QuotaRegistry(ledger, [], () => new Date(time)).readAccountPolicyFacts();
    const spy = vi.spyOn(ledger, "records");
    expect(replay()).toEqual([
      { harness_id: "claude", profile_id: target.profile_id, extra_usage_enabled: true },
    ]);
    expect(spy).toHaveBeenCalledWith(0, ["setup.job.saved"]);
    time += 300;
    ledger.append("quota.poll.undated", {
      version: 1,
      target,
      scope: "any_request",
      observed_at: at(300),
    });
    spy.mockClear();
    expect(replay()).toEqual([]);
    expect(spy.mock.calls.some(([, types]) => types.includes("setup.job.saved"))).toBe(false);
  });
});
