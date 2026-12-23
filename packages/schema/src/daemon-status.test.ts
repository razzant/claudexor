import { describe, expect, it } from "vitest";
import { DaemonTimingFacts } from "./daemon-status.js";

const latency = { count: 1, p50Ms: 1, p99Ms: 1, maxMs: 1 };
const timing = { windowMs: null, windowEndedAt: null, routes: [], worstSync: [] };

describe("daemon timing contract", () => {
  it("accepts every bulk worker kind", () => {
    const facts = {
      ...timing,
      bulk: ["cursor", "detail", "summary", "event-replay", "artifact"].map((kind) => ({
        kind,
        queue: latency,
        projection: latency,
      })),
    };
    expect(DaemonTimingFacts.parse(facts)).toEqual(facts);
  });

  it("accepts main-thread work by class and harness, and no unknown class", () => {
    const totals = { count: 2, totalMs: 3.5, maxMs: 2 };
    const facts = {
      ...timing,
      work: [
        { kind: "control.handler", lifetime: totals, window: null },
        { kind: "run.stream", harness: "codex", lifetime: totals, window: totals },
        ...[
          "journal.append",
          "store.commit",
          "catalog.read",
          "process.launch",
          "retention.inventory",
          "retention.candidate",
          "retention.lanes",
          "retention.anchors",
          "retention.runtime",
          "retention.native",
          "prune.terminal",
        ].map((kind) => ({
          kind,
          lifetime: totals,
          window: totals,
        })),
      ],
    };
    expect(DaemonTimingFacts.parse(facts)).toEqual(facts);
    expect(
      DaemonTimingFacts.safeParse({
        ...timing,
        work: [{ kind: "gc", lifetime: totals, window: null }],
      }).success,
    ).toBe(false);
  });

  it("rejects the unshipped attention bulk kind", () => {
    expect(
      DaemonTimingFacts.safeParse({
        ...timing,
        bulk: [{ kind: "attention", queue: latency, projection: latency }],
      }).success,
    ).toBe(false);
  });

  it("accepts the labels of synchronous work that deliberately stays, and no unknown label (#688)", () => {
    const sample = (operation: string) => ({
      operation,
      durationMs: 1,
      at: "2026-11-12T00:00:00.000Z",
    });
    const facts = {
      ...timing,
      worstSync: [
        "process.identity_capture",
        "run.telemetry_write",
        "metrics.harness_write",
        "file.write_text",
        "file.capture_write",
        "daemon.log_line",
        "retention.inventory",
        "retention.candidate",
        "retention.lanes",
        "retention.anchors",
        "retention.runtime",
        "retention.native",
        "prune.terminal",
      ].map(sample),
    };
    expect(DaemonTimingFacts.parse(facts)).toEqual(facts);
    expect(
      DaemonTimingFacts.safeParse({ ...timing, worstSync: [sample("file.write_json")] }).success,
    ).toBe(false);
  });

  it("accepts control.run_* synchronous labels from older engines", () => {
    const facts = {
      ...timing,
      worstSync: ["control.run_detail", "control.run_summary"].map((operation) => ({
        operation,
        durationMs: 1,
        at: "2026-10-28T00:00:00.000Z",
      })),
    };
    expect(DaemonTimingFacts.parse(facts)).toEqual(facts);
  });
});
