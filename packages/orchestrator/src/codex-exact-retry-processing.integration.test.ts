import { describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DecisionRecord, RunProcessingIntent } from "@claudexor/schema";
import { codexProcessingFixture } from "../test-support/codex-processing.js";
import type { RunInput } from "./orchestrator.js";
import { retryProcessingIntent } from "./retry-processing-intent.js";

function fixture() {
  const accounts = codexProcessingFixture();
  const { store, run } = accounts;
  /** An Exact Retry of `source`, handed the intent the daemon runner reads. */
  const retry = (source: { runId: string; runDir: string }, extra: Partial<RunInput> = {}) =>
    run({
      retryOf: source.runId,
      processingIntent: retryProcessingIntent(store, source.runDir),
      ...extra,
    });
  const frozen = (runDir: string) =>
    RunProcessingIntent.parse(store.readYaml(join(runDir, "context", "processing_intent.yaml")))
      .harnesses["codex"];
  return { ...accounts, retry, frozen };
}

const fastIntent = { requested: null, submittedNative: "fast", source: "codex.managed_config" };

describe("Exact Retry keeps the speed its source run inherited", () => {
  it.each([
    {
      name: "initial Standard, account changed to Fast",
      initial: undefined,
      changed: "fast",
      tiers: ["priority"],
      native: "default",
      reason: "initial_processing_retained",
    },
    {
      name: "initial Fast, account changed to Standard",
      initial: "fast",
      changed: undefined,
      tiers: ["priority"],
      native: "priority",
      reason: "initial_processing_retained",
    },
    {
      name: "initial Fast, account no longer advertises Fast",
      initial: "fast",
      changed: undefined,
      tiers: [],
      native: "default",
      reason: "initial_processing_unavailable; ordinary_service_requested",
    },
  ])("$name", async ({ initial, changed, tiers, native, reason }) => {
    const { store, state, configure, launches, run, retry, frozen } = fixture();
    configure("first", initial);
    const source = await run();
    expect(launches[0]!.spec.processing).toMatchObject(
      initial
        ? { requested: null, submittedNative: initial, source: "codex.managed_config" }
        : { requested: null, submittedNative: "default" },
    );
    // The routing-time selection is frozen before any attempt.
    expect(frozen(source.runDir)).toEqual(launches[0]!.spec.processing);

    // F4: Codex subscription cash is unobserved, so the decision's total is
    // unknown while the cap-governed part stays an exact 0.
    const decision = DecisionRecord.parse(
      store.readYaml(join(source.runDir, "arbitration", "decision.yaml")),
    );
    expect(decision.budget_summary).toMatchObject({
      spend_usd: null,
      cash_usd: null,
      controllable_cash_usd: 0,
      estimated: true,
    });

    // The account's own setting and advertisement change before the retry.
    configure("first", changed);
    state.tiers.first = tiers;
    // An unadvertised inherited intent falls back like advisory Fast: never a refusal.
    await retry(source);
    const retried = launches.at(-1)!;
    expect(retried.args).toContain(`service_tier="${native}"`);
    expect(retried.spec.processing).toMatchObject({
      requested: null,
      submittedNative: native,
      reason,
      source: "codex.service_tier",
    });
    expect(retried.spec.processing_cost_basis).toMatchObject({
      kind: "included",
      debit: "unobserved",
    });
  });

  it("keeps the original Fast across a retry of a retry that fell back, without telemetry", async () => {
    const { state, configure, launches, run, retry, frozen } = fixture();
    configure("first", "fast");
    const source = await run();
    // The intent is the frozen routing-time record, not the terminal telemetry.
    rmSync(join(source.runDir, "final", "telemetry.yaml"));
    configure("first", undefined);
    state.tiers.first = [];
    const fellBack = await retry(source);
    expect(launches.at(-1)!.spec.processing).toMatchObject({
      submittedNative: "default",
      reason: "initial_processing_unavailable; ordinary_service_requested",
    });
    // The retry records the original it kept, with its provenance, not its fallback.
    expect(frozen(fellBack.runDir)).toMatchObject(fastIntent);
    state.tiers.first = ["priority"];
    const restored = await retry(fellBack);
    expect(launches.at(-1)!.spec.processing).toMatchObject({
      submittedNative: "priority",
      reason: "initial_processing_retained",
    });
    expect(frozen(restored.runDir)).toMatchObject(fastIntent);
  });

  it("keeps a rotated source's original Fast after its next account fell back", async () => {
    const { state, configure, launches, run, retry, frozen } = fixture();
    configure("first", "fast");
    state.tiers.second = [];
    state.exhausted.add("first");
    const source = await run();
    expect(launches.map((launch) => launch.spec.credential_profile?.profile_id)).toEqual([
      "first",
      "second",
    ]);
    expect(launches[1]!.spec.processing).toMatchObject({ submittedNative: "default" });
    expect(frozen(source.runDir)).toMatchObject(fastIntent);
    // Both accounts now advertise Fast while neither is configured for it.
    state.exhausted.clear();
    configure("first", undefined);
    state.tiers.second = ["priority"];
    await retry(source);
    expect(launches.at(-1)!.spec.processing).toMatchObject({
      submittedNative: "priority",
      reason: "initial_processing_retained",
    });
  });

  it("restores the original on an account rotation inside the retry", async () => {
    const { state, configure, launches, run, retry } = fixture();
    configure("first", "fast");
    const source = await run();
    // The retry's routing account can no longer serve Fast and then runs out.
    configure("first", undefined);
    state.tiers.first = [];
    state.exhausted.add("first");
    const before = launches.length;
    await retry(source);
    const tries = launches.slice(before);
    expect(tries.map((launch) => launch.spec.credential_profile?.profile_id)).toEqual([
      "first",
      "second",
    ]);
    expect(tries[0]!.spec.processing).toMatchObject({ submittedNative: "default" });
    expect(tries[1]!.args).toContain('service_tier="priority"');
    expect(tries[1]!.spec.processing).toMatchObject({
      submittedNative: "priority",
      reason: "initial_processing_retained",
    });
  });

  it.each([true, false])(
    "keeps fast when the account now uses priority (advertised=%s)",
    async (advertised) => {
      const { state, configure, launches, run, retry, frozen } = fixture();
      configure("first", "fast");
      const source = await run();
      configure("first", "priority");
      state.tiers.first = advertised ? ["priority"] : [];
      const next = await retry(source);
      // The alias is the same ordinary Fast: no silent drop to Standard.
      const spawned = launches.at(-1)!;
      expect(spawned.spec.processing).toMatchObject({
        submitted: "fast",
        submittedNative: "priority",
        reason: "native_explicit",
        source: "codex.managed_config",
      });
      expect(spawned.args).toContain('service_tier="priority"');
      expect(frozen(next.runDir)).toMatchObject(fastIntent);
    },
  );

  it("lets a frozen advisory preference outrank the inherited intent", async () => {
    const { configure, launches, run, retry } = fixture();
    configure("first", "fast");
    const source = await run();
    // The account still says Fast; the source's own preference (replayed by
    // Exact Retry from its TaskContract) decides instead.
    await retry(source, { processingPreference: "standard" });
    expect(launches.at(-1)!.spec.processing).toMatchObject({
      requested: "standard",
      submittedNative: "default",
    });
  });

  it("lets a new command choose a new initial intent", async () => {
    const { configure, launches, run } = fixture();
    configure("first", undefined);
    await run();
    expect(launches[0]!.spec.processing).toMatchObject({
      requested: null,
      submitted: "standard",
      submittedNative: "default",
      source: "codex.managed_config",
    });
    expect(launches[0]!.args).toContain('service_tier="default"');
    configure("first", "fast");
    // No Exact Retry intent: the current account setting is inherited afresh.
    await run();
    expect(launches).toHaveLength(2);
    expect(launches[1]!.args).toContain('service_tier="fast"');
    expect(launches.at(-1)!.spec.processing).toMatchObject({
      requested: null,
      submittedNative: "fast",
      source: "codex.managed_config",
    });
  });
});
