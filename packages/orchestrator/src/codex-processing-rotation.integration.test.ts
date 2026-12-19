import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RunTelemetry } from "@claudexor/schema";
import { codexProcessingFixture } from "../test-support/codex-processing.js";

/** A rotation keeps the first account's speed; the next account's own native
 * Fast setting never speeds the same work up (owner decision, Processing rule). */
describe("Codex account rotation retains the initially chosen speed", () => {
  it.each([
    { firstTier: undefined, secondTier: "fast", expectedNative: "default" },
    { firstTier: "fast", secondTier: undefined, expectedNative: "priority" },
  ])(
    "first=$firstTier second=$secondTier sends $expectedNative after rotation",
    async ({ firstTier, secondTier, expectedNative }) => {
      const { state, configure, launches, run, store } = codexProcessingFixture();
      configure("first", firstTier);
      configure("second", secondTier);
      state.tiers.first = ["ultrafast", "priority"];
      state.tiers.second = ["ultrafast", "priority"];
      state.exhausted.add("first");
      const result = await run();
      expect(launches.map((launch) => launch.spec.credential_profile?.profile_id)).toEqual([
        "first",
        "second",
      ]);
      const rotated = launches[1]!;
      expect(rotated.args).toContain(`service_tier="${expectedNative}"`);
      expect(rotated.spec.processing).toMatchObject({
        requested: null,
        submittedNative: expectedNative,
        reason: "initial_processing_retained",
        source: "codex.service_tier",
      });
      expect(rotated.spec.processing_cost_basis).toMatchObject({
        kind: "included",
        debit: "unobserved",
      });
      // The first account's own choice and its provenance stay on its receipt.
      expect(launches[0]!.spec.processing).toMatchObject(
        firstTier
          ? { submittedNative: firstTier, source: "codex.managed_config" }
          : { submittedNative: "default", requested: null },
      );
      const telemetry = RunTelemetry.parse(
        store.readYaml(join(result.runDir, "final", "telemetry.yaml")),
      );
      expect(telemetry.auth_route?.profile_id).toBe("second");
      // The attempt record (projected as attemptExecution) discloses the retention.
      expect(telemetry.attempts[0]?.processing).toMatchObject({
        requested: null,
        submittedNative: expectedNative,
        reason: "initial_processing_retained",
      });
      const cash = readFileSync(join(result.runDir, "events.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> })
        .filter((event) => event.type === "budget.cash")
        .at(-1)?.payload;
      expect(cash).toMatchObject({
        cash_knowledge: "unknown",
        controllable_cash_knowledge: "exact",
      });
    },
  );
});
