import { describe, expect, expectTypeOf, it } from "vitest";
import {
  IO_WORK_CLASSES,
  LatencyHistogram,
  ProcessTiming,
  measureSync,
  processTiming,
} from "./process-timing.js";

describe("bounded process timing", () => {
  it("records every worker kind without an attention kind in its input contract", () => {
    const kinds = ["cursor", "detail", "summary", "event-replay", "artifact"] as const;
    expectTypeOf<Parameters<ProcessTiming["recordBulk"]>[0]>().toEqualTypeOf<
      (typeof kinds)[number]
    >();
    const timing = new ProcessTiming();
    for (const kind of kinds) timing.recordBulk(kind, 1, 2);
    expect(timing.facts().bulk.map((entry) => entry.kind)).toEqual(kinds);
  });

  it("keeps approximate percentiles and exact count/max without storing samples", () => {
    const latency = new LatencyHistogram();
    expect(latency.facts()).toEqual({ count: 0, p50Ms: null, p99Ms: null, maxMs: null });
    for (let i = 1; i <= 100; i++) latency.record(i);
    expect(latency.facts()).toMatchObject({ count: 100, maxMs: 100 });
    expect(latency.facts().p50Ms!).toBeCloseTo(50, 0);
    expect(latency.facts().p99Ms!).toBeCloseTo(99, 0);
    latency.reset();
    latency.record(0);
    expect(latency.facts()).toEqual({ count: 1, p50Ms: 0, p99Ms: 0, maxMs: 0 });
  });

  it("preserves lifetime totals while closing independent windows, including empty ones", () => {
    const timing = new ProcessTiming();
    timing.recordRequest("GET", "/v2/runs/:id", 4);
    expect(timing.facts().routes[0]!.window).toBeNull();
    timing.roll(10_000, "2026-10-20T00:00:00.000Z");
    timing.recordRequest("GET", "/v2/runs/:id", 12);
    timing.recordRequest("POST", "/v2/runs", 8);
    const first = timing.facts();
    expect(first.routes[0]).toMatchObject({
      lifetime: { count: 2, maxMs: 12 },
      window: { count: 1, maxMs: 4 },
    });
    expect(first.routes[1]!.window).toMatchObject({ count: 0, maxMs: null });
    timing.roll(10_100, "2026-10-20T00:00:10.100Z");
    expect(timing.facts().routes[0]!.window).toMatchObject({ count: 1, maxMs: 12 });
    timing.roll(10_000, "2026-10-20T00:00:20.100Z");
    expect(timing.facts().routes[0]).toMatchObject({
      lifetime: { count: 2 },
      window: { count: 0, p99Ms: null },
    });
    expect(first.routes[0]!.window!.maxMs).toBe(4);
  });

  it("caps route cardinality and retains only the 32 worst sections as independent snapshots", () => {
    const timing = new ProcessTiming();
    for (let i = 0; i < 1_000; i++) {
      timing.recordRequest("GET", `/template-${i}`, i);
      timing.recordSync("store.commit", i);
    }
    const facts = timing.facts();
    expect(facts.routes).toHaveLength(256);
    expect(facts.routes.at(-1)).toMatchObject({
      method: "OTHER",
      route: "<unmatched>",
      lifetime: { count: 745 },
    });
    expect(facts.worstSync).toHaveLength(32);
    expect(facts.worstSync.map((s) => s.durationMs)).toEqual(
      Array.from({ length: 32 }, (_, i) => 999 - i),
    );
    facts.worstSync[0]!.durationMs = 0;
    expect(timing.facts().worstSync[0]!.durationMs).toBe(999);
  });

  it("reports whether a section became one of the 32 worst", () => {
    const timing = new ProcessTiming();
    for (let i = 0; i < 32; i++) expect(timing.recordSync("store.commit", 100 + i)).toBe(true);
    expect(timing.recordSync("store.external_write", 99)).toBe(false);
    expect(timing.recordSync("store.external_write", 100)).toBe(true);
    expect(timing.recordSync("store.external_write", Number.NaN)).toBe(false);
    expect(timing.facts().worstSync.at(-1)).toMatchObject({
      operation: "store.external_write",
      durationMs: 100,
    });
  });

  it("names a window's own longest sections when the lifetime list is full of longer ones", () => {
    const timing = new ProcessTiming();
    for (let i = 0; i < 32; i++) timing.recordSync("store.commit", 5_000 + i);
    timing.recordWork("run.stream", 7, "codex");
    timing.roll(10_000, "2026-12-23T00:00:10.000Z");
    for (const durationMs of [900, 1_200, 10, 1_100]) {
      expect(timing.recordSync("retention.inventory", durationMs)).toBe(false);
      timing.recordWork("retention.inventory", durationMs);
    }
    timing.recordWork("run.stream", 40, "codex");
    timing.roll(10_000, "2026-12-23T00:00:20.000Z");
    const closed = timing.windowSections();
    expect(closed.longest.map((s) => [s.operation, s.durationMs])).toEqual([
      ["retention.inventory", 1_200],
      ["retention.inventory", 1_100],
      ["retention.inventory", 900],
    ]);
    expect(closed.work).toEqual({
      "retention.inventory": { count: 4, totalMs: 3_210, maxMs: 1_200 },
      "run.stream:codex": { count: 1, totalMs: 40, maxMs: 40 },
    });
    // Nine classes measured: the line carries the eight largest.
    for (const [index, kind] of (
      [
        "control.handler",
        "run.stream",
        "journal.append",
        "store.commit",
        "catalog.read",
        "process.launch",
        "retention.inventory",
        "retention.candidate",
        "prune.terminal",
      ] as const
    ).entries())
      timing.recordWork(kind, index + 1);
    timing.roll(10_000, "2026-12-23T00:00:25.000Z");
    const named = Object.keys(timing.windowSections().work);
    expect(named).toHaveLength(8);
    expect(named).not.toContain("control.handler");
    // A quiet window names nothing: an old hold never sticks to a later one.
    timing.roll(10_000, "2026-12-23T00:00:30.000Z");
    expect(timing.windowSections()).toEqual({
      longest: [],
      longestDisk: [],
      work: {},
      ioWork: {},
      longestCodexMessage: null,
      longestCodexMapping: null,
      longestMaintenance: null,
      activeMaintenance: null,
    });
  });

  it("keeps the worker's elapsed time across windows and consumes a queued reply once", () => {
    const timing = new ProcessTiming();
    const clock = new BigInt64Array(new SharedArrayBuffer(16));

    timing.trackMaintenance(clock, "thread_closure");
    timing.roll(10_000, "first", 310_000_000_000n);
    expect(timing.windowSections().activeMaintenance).toBeNull(); // still starting up
    clock[0] = 317_000_000_000n;
    timing.roll(10_000, "started", 320_000_000_000n);
    expect(timing.windowSections().activeMaintenance?.ageMs).toBe(3000);
    timing.roll(10_000, "later", 620_000_000_000n);
    expect(timing.windowSections().activeMaintenance).toEqual({
      kind: "thread_closure",
      ageMs: 303_000,
    });
    clock[1] = 621_000_000_000n;
    timing.roll(10_000, "reply pending", 630_000_000_000n);
    expect(timing.windowSections()).toMatchObject({
      longestMaintenance: { kind: "thread_closure", durationMs: 304_000 },
      activeMaintenance: null,
    });
    timing.finishMaintenance(clock);
    timing.roll(10_000, "reply read");
    expect(timing.windowSections().longestMaintenance).toBeNull();
    for (const [kind, ms] of [
      ["vacuum_into", 4],
      ["integrity_check", 1],
    ] as const) {
      timing.trackMaintenance(clock, kind);
      clock.set([1n, 1n + BigInt(ms) * 1_000_000n]);
      timing.finishMaintenance(clock);
    }
    timing.roll(10_000, "two replies");
    expect(timing.windowSections().longestMaintenance).toEqual({
      kind: "vacuum_into",
      durationMs: 4,
    });
    expect(timing.facts()).not.toHaveProperty("longestMaintenance");
  });

  it("chooses the oldest and longest maintenance requests before rounding", () => {
    const timing = new ProcessTiming();
    const first = new BigInt64Array(new SharedArrayBuffer(16));
    const second = new BigInt64Array(new SharedArrayBuffer(16));
    timing.trackMaintenance(first, "vacuum_into");
    timing.trackMaintenance(second, "integrity_check");
    first[0] = 100n;
    second[0] = 400n;
    timing.roll(1, "active", 1_000_500n);
    expect(timing.windowSections().activeMaintenance).toEqual({ kind: "vacuum_into", ageMs: 1 });
    first[1] = second[1] = 2_000_500n;
    timing.roll(2, "completed", 3_000_000n);
    expect(timing.windowSections().longestMaintenance).toEqual({
      kind: "vacuum_into",
      durationMs: 2,
    });
  });

  it("keeps later disk ties and copies only named prune facts", () => {
    const timing = new ProcessTiming();
    const path = "private";
    const phasesMs = { product: 1, receipts: 2, uploads: 3, events: 4, claims: 5, path };
    const detail = { phasesMs, path };
    timing.recordSync("prune.terminal", 15, detail);
    phasesMs.claims = 99;
    for (const site of ["unowned", "rollout", "deadline", "patch"] as const)
      timing.recordIo({ operation: "store.unlink", site }, 2);
    timing.recordIo({ operation: "store.unlink", site: "terminal" }, 1);
    timing.roll(24, new Date(0).toISOString());
    const facts = timing.windowSections();
    expect(facts.longestDisk.map((call) => call.site)).toEqual(["patch", "deadline", "rollout"]);
    expect(facts.ioWork["store.unlink"]).toEqual({ count: 5, totalMs: 9, maxMs: 2 });
    expect(facts.longest[0]?.phasesMs?.claims).toBe(5);
    expect(JSON.stringify(facts)).not.toContain(path);
  });

  it("keeps all eight work slots and the harness limit independent of I/O", () => {
    const withIo = new ProcessTiming();
    const withoutIo = new ProcessTiming();
    for (const kind of IO_WORK_CLASSES) withIo.recordIo(kind, 500);
    for (const timing of [withIo, withoutIo]) {
      timing.recordWork("control.handler", 10);
      for (let i = 0; i < 53; i++) timing.recordWork("run.stream", 1, `lane-${i}`);
      timing.roll(10_000, new Date(0).toISOString());
    }
    expect(withIo.facts()).toEqual(withoutIo.facts());
    const { work, ioWork } = withIo.windowSections();
    expect(work).toEqual(withoutIo.windowSections().work);
    expect(Object.keys(work)).toHaveLength(8);
    expect(Object.keys(ioWork)).toEqual([...IO_WORK_CLASSES]);
  });

  it("preserves return values and thrown errors, recording both synchronous outcomes", () => {
    const result = {};
    expect(measureSync("scope.persist", () => result)).toBe(result);
    const failure = new Error("fixture");
    expect(() =>
      measureSync("control.run_detail", () => {
        throw failure;
      }),
    ).toThrow(failure);
    expect(processTiming.facts().worstSync.map((s) => s.operation)).toEqual(
      expect.arrayContaining(["scope.persist", "control.run_detail"]),
    );
  });
});

it("keeps queue residence separate from worker projection and route outcomes", () => {
  const timing = new ProcessTiming();
  timing.recordRequest("GET", "/v2/runs/:id", 2, "not_found");
  timing.recordRequest("GET", "/v2/runs/:id", 100, "served");
  timing.recordBulk("detail", 75, 25);
  expect(timing.facts().routes).toMatchObject([
    {
      lifetime: { count: 2 },
      outcomes: [
        { outcome: "not_found", lifetime: { count: 1, maxMs: 2 } },
        { outcome: "served", lifetime: { count: 1, maxMs: 100 } },
      ],
    },
  ]);
  expect(timing.facts().bulk).toMatchObject([
    { kind: "detail", queue: { count: 1, maxMs: 75 }, projection: { count: 1, maxMs: 25 } },
  ]);
  expect(timing.facts().worstSync).toEqual([]);
});
