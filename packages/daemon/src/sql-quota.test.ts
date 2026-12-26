import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DurableJournal } from "./store/test-support/fixtures/legacy/journal/index.js";
import {
  ControlQuotaResponse,
  POLL_REPEATED_AT,
  QuotaSnapshot,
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
import { decodeJournalCursor } from "./store/cursors.js";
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
});
