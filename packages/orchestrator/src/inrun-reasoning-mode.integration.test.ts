/** Exercise both native try consumers, using the adapter's typed mode receipts. */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import {
  HarnessCapabilityProfile,
  RunFailure,
  RunTelemetry,
  type EffortResolution,
} from "@claudexor/schema";
import { crash, limit, run, seedSession, tempStoreRoot } from "./inrun-continuity.test-support.js";

type Scenario = Parameters<typeof run>[0];
type Try = Parameters<Scenario["script"]>[0];

const exact: Pick<Scenario, "input" | "adapterControls" | "harnessSettings"> = {
  input: { strictModel: true, reasoningMode: "persistent", effort: undefined },
  adapterControls: {
    capabilityProfile: HarnessCapabilityProfile.parse({ reasoning_modes: ["persistent"] }),
    effortParameter: "model_reasoning_effort",
  },
  harnessSettings: { effort: "max", fallback_model: "other" },
};
const confirmed: EffortResolution = {
  requested: "persistent",
  submitted: "persistent",
  observed: "persistent",
  observedSource: "codex.turn_context.effort",
  parameter: "model_reasoning_effort",
  resolution: "exact",
  source: "live_probe",
};
const refusalMessage = "serving model did not confirm persistent; no task was sent";
const refused: EffortResolution = {
  ...confirmed,
  submitted: null,
  observed: null,
  observedSource: null,
  resolution: "rejected",
  reason: refusalMessage,
};
const cleanup = { survivors: [42], unresolved: [] };

function* rejectMode({ emit }: Pick<Try, "emit">) {
  yield emit({
    type: "error",
    error: refusalMessage,
    effort_resolution: refused,
    payload: { code: "codex_reasoning_mode_unconfirmed" },
  });
  yield emit({
    type: "completed",
    payload: { harness_reported_error: true, termination_unconfirmed: cleanup },
  });
}

function* serveThenHitQuota({ emit }: Try, stores: string) {
  seedSession(stores, "a", "sid-A");
  yield emit({ type: "started", payload: { native_session_id: "sid-A" } });
  yield emit({ type: "thinking", text: "working", effort_resolution: confirmed });
  yield emit({ type: "usage", usage: { input_tokens: 17 } });
  yield* limit(emit, new Date(Date.now() + 60_000).toISOString());
}

const telemetry = (o: Awaited<ReturnType<typeof run>>) =>
  RunTelemetry.parse(
    new ArtifactStore(o.root).readYaml(join(o.result.runDir, "final", "telemetry.yaml")),
  );
const failure = (o: Awaited<ReturnType<typeof run>>) =>
  RunFailure.parse(
    new ArtifactStore(o.root).readYaml(join(o.result.runDir, "final", "failure.yaml")),
  );
const modeRemedy =
  "Check that the exact model and serving account support the requested mode before trying again";

describe.each(["agent", "ask"] as const)("exact reasoning mode in %s", (mode) => {
  it.each([false, true])("stops on a mode refusal (previous quota hop: %s)", async (hop) => {
    const stores = tempStoreRoot();
    const o = await run({
      ...exact,
      mode,
      profiles: ["a", "b", "c"],
      storeRoot: stores,
      script: function* (ctx) {
        expect(ctx.spec.reasoning_mode).toBe("persistent");
        expect(ctx.spec.effort_hint ?? null).toBeNull();
        if (hop && ctx.profile === "a") yield* serveThenHitQuota(ctx, stores);
        else yield* rejectMode(ctx);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("failed");
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual(
      hop
        ? [
            ["a", null],
            ["b", "sid-A"],
          ]
        : [["a", null]],
    );
    expect(o.rotated.map((r) => r["reason"])).toEqual(hop ? ["vendor_limit_rejected"] : []);
    expect(o.events.map((event) => event.type)).not.toContain("route.transient.retry_scheduled");
    expect(o.events.map((event) => event.type)).not.toContain("route.transient.exhausted");
    expect(o.events.filter((event) => event.type === "harness.event")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({
            type: "completed",
            payload: expect.objectContaining({ termination_unconfirmed: cleanup }),
          }),
        }),
      ]),
    );
    expect(telemetry(o).attempts[0]?.effort_resolution).toEqual(refused);
    expect(o.result.summary).toContain(refusalMessage);
    expect(failure(o)).toMatchObject({
      category: "config_error",
      resetsAt: null,
      nextActions: [modeRemedy],
    });
  });

  it("keeps earlier usage but no effort proof when the next try stops before reporting one", async () => {
    const stores = tempStoreRoot();
    const o = await run({
      ...exact,
      mode,
      profiles: ["a", "b"],
      maxRetries: 0,
      storeRoot: stores,
      script: function* (ctx) {
        if (ctx.profile === "a") yield* serveThenHitQuota(ctx, stores);
        else yield* crash(ctx.emit);
      },
    });
    expect(o.result.lifecycle, o.result.summary).toBe("failed");
    expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
    expect(telemetry(o).attempts[0]?.effort_resolution).toBeUndefined();
    expect(telemetry(o).attempts[0]?.usage.input_tokens).toBe(17);
  });

  it("records the new physical receipt during Stop drain without accepting late output", async () => {
    const stop = new AbortController();
    const live: string[] = [];
    const o = await run({
      ...exact,
      mode,
      profiles: ["a"],
      input: {
        ...exact.input,
        signal: stop.signal,
        onHarnessEvent(event) {
          if (event.text) live.push(event.text);
          if (event.text === "stop now") stop.abort("test Stop");
        },
      },
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        yield emit({ type: "status", effort_resolution: confirmed });
        yield emit({ type: "status", text: "stop now" });
        yield emit({ type: "message", text: "late answer" });
        yield emit({ type: "usage", usage: { input_tokens: 73 } });
        yield* rejectMode({ emit });
      },
    });
    expect(live).toContain("stop now");
    expect(live).not.toContain("late answer");
    expect(o.result.lifecycle).toBe("cancelled");
    const attempt = telemetry(o).attempts[0];
    expect(attempt?.effort_resolution).toEqual(refused);
    expect(attempt?.usage.input_tokens).toBeNull();
    expect(o.result.summary).not.toContain("late answer");
  });

  it("attributes the first receipt on a rotated account even when its callback presses Stop", async () => {
    const stop = new AbortController();
    const stores = tempStoreRoot();
    const live: string[] = [];
    let drained = false;
    const o = await run({
      ...exact,
      mode,
      profiles: ["a", "b"],
      storeRoot: stores,
      input: {
        ...exact.input,
        signal: stop.signal,
        onHarnessEvent(event) {
          if (event.text) live.push(event.text);
          if (event.type === "started" && event.credential_profile_id === "b")
            stop.abort("test Stop on B's first receipt");
        },
      },
      script: function* (ctx) {
        if (ctx.profile === "a") {
          yield* serveThenHitQuota(ctx, stores);
          return;
        }
        yield ctx.emit({ type: "started", effort_resolution: confirmed });
        yield ctx.emit({ type: "message", text: "late answer", final: true });
        yield ctx.emit({ type: "usage", usage: { input_tokens: 73, cost_usd: 0.25 } });
        drained = true;
        yield ctx.emit({ type: "completed" });
      },
    });
    expect(o.spawns.map((s) => [s.profile, s.resume])).toEqual([
      ["a", null],
      ["b", "sid-A"],
    ]);
    expect(drained).toBe(true);
    expect(o.result.lifecycle).toBe("cancelled");
    expect(telemetry(o).attempts[0]).toMatchObject({
      profile_id: "b",
      effort_resolution: confirmed,
      usage: { input_tokens: 17 },
    });
    expect(o.result.spendUsd).toBe(0);
    expect(live).not.toContain("late answer");
    expect(o.result.summary).not.toContain("late answer");
  });
});

it("reports exact-mode advice in convergence instead of prescribing more repair rounds", async () => {
  const stores = tempStoreRoot();
  const o = await run({
    ...exact,
    mode: "agent",
    profiles: ["a", "b"],
    storeRoot: stores,
    input: { ...exact.input, attempts: 2 },
    script: function* (ctx) {
      if (ctx.profile === "a") yield* serveThenHitQuota(ctx, stores);
      else yield* rejectMode(ctx);
    },
  });
  expect(o.result.lifecycle, o.result.summary).toBe("failed");
  expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
  expect(failure(o)).toMatchObject({
    phase: "convergence",
    category: "config_error",
    resetsAt: null,
    nextActions: [modeRemedy],
  });
});
