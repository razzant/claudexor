import { describe, expect, it } from "vitest";
import type { RunTelemetry } from "@claudexor/schema";
import { controlRoute } from "./run-card-facts.js";

// Fictional receipts only. Each attempt is the minimal shape controlRoute reads.
type Native = {
  submitted: string | null;
  observed: string | null;
  model_fallback?: boolean | null;
  fallback_from?: string | null;
  native?: string;
};
const tryOn = (
  attempt_id: string,
  harness_id: string,
  native: Native | null,
  observed_model: string | null = null,
  fallback_from_harness?: string | null,
) => ({ attempt_id, harness_id, observed_model, last_native_model: native, fallback_from_harness });
const handed = (submitted: string, observed: string | null, extra: Partial<Native> = {}) => ({
  submitted,
  observed,
  model_fallback: false,
  ...extra,
});
// A receipt written before the per-try handoff existed: the field is absent.
const legacy = (attempt_id: string, harness_id: string, observed_model: string | null) => ({
  attempt_id,
  harness_id,
  observed_model,
  observed_model_catalog_match: null,
});

const tele = (attempts: unknown[], extra: Record<string, unknown> = {}) =>
  ({ mode: "ask", final_attempt_id: null, attempts, ...extra }) as unknown as RunTelemetry;

describe("controlRoute deciding try when the run left no final answer", () => {
  it("binds the attempt a failure names (failed strict Ask that reached the adapter)", () => {
    const t = tele([tryOn("a1", "codex", handed("asked", "served"), null, null)]);
    expect(
      controlRoute(t, { primaryHarness: "codex", model: "asked" }, { attemptId: "a1" }),
    ).toMatchObject({
      harnessId: "codex",
      submittedModel: "asked",
      observedModel: "served",
      verified: true,
      adapterHandoff: true,
      harnessFallback: false,
      soleHarness: null,
    });
  });

  it("a pre-dispatch refusal reads adapter_handoff=false, not unknown", () => {
    const t = tele([tryOn("a1", "codex", null)]);
    expect(controlRoute(t, { primaryHarness: "codex" }, { attemptId: "a1" })).toMatchObject({
      adapterHandoff: false,
      harnessId: "codex",
      observedModel: null,
      verified: false,
    });
  });

  it("a cancelled run names its one lane but never a deciding route or model", () => {
    const t = tele([
      tryOn("a1", "codex", handed("asked", "first")),
      tryOn("a2", "codex", handed("asked", "second")),
    ]);
    expect(controlRoute(t, { harnesses: ["codex"] })).toMatchObject({
      harnessId: null,
      soleHarness: "codex",
      observedModel: null,
      harnessFallback: null,
      verified: false,
    });
  });

  it("a recorded final id the journal lacks binds nothing, not the failure or the last try", () => {
    const t = tele([tryOn("a1", "codex", handed("asked", "served"))], {
      final_attempt_id: "lost",
    });
    expect(controlRoute(t, { primaryHarness: "codex" }, { attemptId: "a1" })).toMatchObject({
      harnessId: null,
      observedModel: null,
      verified: false,
    });
  });

  it("binds the successful deep-scan reducer, not the scouts", () => {
    const t = tele(
      [
        tryOn("scout", "codex", handed("s", "scout-model")),
        tryOn("reducer", "claude", handed("r", "merged"), null, null),
      ],
      { deep_scan_synthesis: { status: "succeeded", reducer_attempt_id: "reducer", reason: null } },
    );
    expect(controlRoute(t, { harnesses: ["codex", "claude"], deepScan: true })).toMatchObject({
      harnessId: "claude",
      observedModel: "merged",
      verified: true,
      // A requested pool member producing the synthesis is not a substitution.
      harnessFallback: false,
    });
  });

  it("only credits the recorded deep-scan report producer when synthesis was skipped", () => {
    const scouts = ["first", "second"].map((id) => ({
      ...tryOn(id, id, handed(id, `${id}-observed`)),
      outcome: { status: "success_with_warnings", deliverable_present: true },
    }));
    const ended = { deep_scan_synthesis: { status: "skipped", reducer_attempt_id: null } };
    expect(controlRoute(tele(scouts, ended), {}, null, "second")).toMatchObject({
      harnessId: "second",
      observedModel: "second-observed",
    });
    // A retained-but-incomplete scout can look successful even if it was the only one.
    expect(controlRoute(tele(scouts.slice(0, 1), ended), {})).toMatchObject({
      harnessId: null,
      observedModel: null,
    });
  });

  it("keeps the historical reducer's sole stream observation without claiming a handoff", () => {
    const old = tele([legacy("a01", "scout", "other"), legacy("synth", "merger", "merged")], {
      deep_scan_synthesis: { status: "succeeded", reducer_attempt_id: "synth" },
    });
    expect(controlRoute(old, {})).toMatchObject({
      harnessId: "merger",
      observedModel: "merged",
      adapterHandoff: null,
      modelFallback: null,
    });
  });

  it("keeps an unattributable multi-lane bundle unknown (never borrows a model)", () => {
    const t = tele([
      tryOn("a1", "codex", handed("x", "one")),
      tryOn("a2", "claude", handed("y", "two")),
    ]);
    expect(controlRoute(t, { harnesses: ["codex", "claude"], n: 2 })).toMatchObject({
      harnessId: null,
      soleHarness: null,
      observedModel: null,
      verified: false,
    });
  });
});

describe("controlRoute harness substitution follows the router, not the pool size", () => {
  it("a requested pool member winning a race is not a substitution", () => {
    const t = tele(
      [
        tryOn("a1", "codex", handed("c", "codex-model")),
        tryOn("a2", "claude", handed("l", "claude-model"), null, null),
      ],
      { final_attempt_id: "a2" },
    );
    expect(
      controlRoute(t, { harnesses: ["codex", "claude"], primaryHarness: "codex", n: 2 }),
    ).toMatchObject({
      harnessId: "claude",
      harnessFallback: false,
      fallbackFromHarness: null,
      observedModel: "claude-model",
    });
  });

  it("reads a winner's requested map entry in a race with no single requested harness", () => {
    const t = tele([tryOn("a2", "lane-b", handed("b-resolved", "r"), null, null)], {
      final_attempt_id: "a2",
    });
    expect(
      controlRoute(t, {
        harnesses: ["lane-a", "lane-b"],
        models: { "lane-a": "a", "lane-b": "b" },
        n: 2,
      }),
    ).toMatchObject({
      requestedHarness: null,
      requestedModel: "b",
      harnessId: "lane-b",
      harnessFallback: false,
    });
  });

  it("membership alone cannot prove a harness substitution", () => {
    const t = tele([tryOn("a1", "other", handed("o", "other-model"))], { final_attempt_id: "a1" });
    expect(
      controlRoute(t, { harnesses: ["codex", "claude"], primaryHarness: "codex", n: 2 }),
    ).toMatchObject({ harnessFallback: null, fallbackFromHarness: null });
  });

  it("an explicit pool of two at n=1 is a single lane: its next member is a real fallback", () => {
    const t = tele(
      [
        tryOn("a1", "codex", handed("c", null)),
        tryOn("a2", "claude", handed("l", "claude-model"), null, "codex"),
      ],
      { final_attempt_id: "a2" },
    );
    expect(controlRoute(t, { harnesses: ["codex", "claude"] })).toMatchObject({
      requestedHarness: null,
      harnessId: "claude",
      harnessFallback: true,
      fallbackFromHarness: "codex",
    });
  });

  it("Auto with no explicit primary names the router's first choice it replaced", () => {
    const t = tele(
      [
        tryOn("a1", "codex", handed("c", null)),
        tryOn("a2", "claude", handed("l", "claude-model"), null, "codex"),
      ],
      {
        final_attempt_id: "a2",
        // A drop can leave only the answering member in the ranked pool.
        routing_rationale: { order: ["claude"], dropped: ["codex"], entries: [] },
      },
    );
    expect(controlRoute(t, {})).toMatchObject({
      requestedHarness: null,
      harnessFallback: true,
      fallbackFromHarness: "codex",
      observedModel: "claude-model",
    });
  });

  it("Auto served by its first choice is no substitution", () => {
    const t = tele([tryOn("a1", "claude", handed("l", "claude-model"), null, null)], {
      final_attempt_id: "a1",
      routing_rationale: { order: ["claude", "codex"], dropped: [], entries: [] },
    });
    expect(controlRoute(t, {})).toMatchObject({
      harnessFallback: false,
      fallbackFromHarness: null,
    });
  });

  it("a same-harness configured fallback model is a model, not a harness, substitution", () => {
    const t = tele(
      [
        tryOn("a1", "claude", handed("chosen", null)),
        tryOn(
          "a2",
          "claude",
          handed("reserve", "reserve-reported", { model_fallback: true, fallback_from: "chosen" }),
          null,
          null,
        ),
      ],
      { final_attempt_id: "a2" },
    );
    expect(controlRoute(t, { primaryHarness: "claude", model: "chosen" })).toMatchObject({
      harnessFallback: false,
      modelFallback: true,
      fallbackFromModel: "chosen",
      submittedModel: "reserve",
    });
  });

  it("an override no live row explains stays unproven while the sent id stays visible", () => {
    const t = tele(
      [
        tryOn(
          "a1",
          "claude",
          handed("reserve-spelling", null, { model_fallback: null, fallback_from: "chosen" }),
        ),
      ],
      { final_attempt_id: "a1" },
    );
    expect(controlRoute(t, { primaryHarness: "claude", model: "chosen" })).toMatchObject({
      adapterHandoff: true,
      modelFallback: null,
      fallbackFromModel: "chosen",
      submittedModel: "reserve-spelling",
    });
  });

  it("a proven alias of an earlier spelling is no model substitution", () => {
    const alias = handed("alias", null, { model_fallback: false, fallback_from: "full" });
    const t = tele([tryOn("a1", "claude", alias)], { final_attempt_id: "a1" });
    expect(controlRoute(t, { primaryHarness: "claude" })).toMatchObject({
      modelFallback: false,
      fallbackFromModel: "full",
    });
  });

  it("a model-id effort carrier keeps the hint and the id it prepared", () => {
    const carried = handed("family", "family-high", { native: "family-high" });
    const t = tele([tryOn("a1", "cursor", carried)], { final_attempt_id: "a1" });
    expect(controlRoute(t, { primaryHarness: "cursor", model: "family" })).toMatchObject({
      submittedModel: "family",
      submittedNativeModel: "family-high",
      observedModel: "family-high",
    });
  });
});

describe("controlRoute native retries inside one attempt", () => {
  it("a silent final try never borrows the attempt's earlier observation", () => {
    // The attempt's first-wins label came from an earlier native try; the last
    // try reached the adapter and reported nothing.
    const t = tele([tryOn("a1", "codex", handed("asked", null), "earlier-try-model")], {
      final_attempt_id: "a1",
    });
    expect(controlRoute(t, { primaryHarness: "codex", model: "asked" })).toMatchObject({
      adapterHandoff: true,
      submittedModel: "asked",
      observedModel: null,
      verified: false,
    });
  });

  it("a final try that never reached the adapter keeps no model at all", () => {
    const t = tele([tryOn("a1", "codex", null, "earlier-try-model")], { final_attempt_id: "a1" });
    expect(controlRoute(t, { primaryHarness: "codex" })).toMatchObject({
      adapterHandoff: false,
      submittedModel: null,
      observedModel: null,
      harnessFallback: null,
      verified: false,
    });
  });
});

describe("controlRoute legacy receipts without a per-try handoff", () => {
  it("preserves the only observation of a solo Plan planner (one physical call per attempt)", () => {
    const t = tele([legacy("p01", "claude", "claude-sonnet-5")], {
      mode: "plan",
      final_attempt_id: "p01",
    });
    expect(controlRoute(t, { harnesses: ["claude"], model: "sonnet" })).toMatchObject({
      observedModel: "claude-sonnet-5",
      verified: true,
      adapterHandoff: null,
      submittedModel: null,
    });
  });

  it("a legacy Plan reads its answering planner but does not invent a transition", () => {
    const t = tele([legacy("p01", "claude", null), legacy("p02", "codex", "gpt-5.5")], {
      mode: "plan",
      final_attempt_id: "p02",
    });
    expect(controlRoute(t, { harnesses: ["claude", "codex"] })).toMatchObject({
      harnessId: "codex",
      observedModel: "gpt-5.5",
      harnessFallback: null,
      fallbackFromHarness: null,
    });
  });

  it("one legacy Ask attempt may hide native retries: its first-wins label stays unknown", () => {
    const t = tele([legacy("a1", "claude", "first-try-model")], { final_attempt_id: "a1" });
    expect(controlRoute(t, { harnesses: ["claude"] })).toMatchObject({
      observedModel: null,
      verified: false,
    });
  });

  it("several legacy attempts on one harness with no final id choose no author", () => {
    const t = tele([legacy("a1", "claude", "first"), legacy("a2", "claude", "second")]);
    expect(controlRoute(t, { harnesses: ["claude"] })).toMatchObject({
      harnessId: null,
      soleHarness: "claude",
      observedModel: null,
      verified: false,
    });
  });

  it("a retained catalog proof still vouches for a legacy label", () => {
    const t = tele(
      [
        {
          attempt_id: "a1",
          harness_id: "codex",
          observed_model: "GPT-5.5",
          observed_model_catalog_match: { label: "GPT-5.5", id: "gpt-5.5" },
        },
      ],
      { final_attempt_id: "a1" },
    );
    expect(controlRoute(t, { harnesses: ["codex"] })).toMatchObject({
      observedModel: "GPT-5.5",
      verified: true,
    });
  });
});

describe("controlRoute binds a failure's attempt only to its proven author", () => {
  const race = [
    tryOn("a01", "codex", handed("asked", "first served")),
    tryOn("a02", "claude", handed("asked", "second served")),
  ];

  it("a recorded author binds even after an earlier fallback try (Ask chain)", () => {
    const t = tele(race);
    expect(controlRoute(t, {}, { attemptId: "a02", attemptIsAuthor: true })).toMatchObject({
      harnessId: "claude",
      observedModel: "second served",
      adapterHandoff: true,
      soleHarness: null,
    });
  });

  it("an older record naming the first of several failed candidates binds nothing", () => {
    // Written before authorship was recorded: a01 may only be the diagnostic link.
    const route = controlRoute(tele(race), { n: 2 }, { attemptId: "a01" });
    expect(route).toMatchObject({
      harnessId: null,
      observedModel: null,
      adapterHandoff: null,
      soleHarness: null,
      verified: false,
    });
  });

  it("an older record of a run with one recorded attempt keeps its real route", () => {
    const t = tele([tryOn("a01", "codex", handed("asked", "served"))]);
    expect(controlRoute(t, {}, { attemptId: "a01" })).toMatchObject({
      harnessId: "codex",
      observedModel: "served",
      adapterHandoff: true,
      verified: true,
    });
  });

  it("a mixed failure naming no author reports only the lane the candidates shared", () => {
    const t = tele([
      tryOn("a01", "codex", handed("asked", "x")),
      tryOn("a02", "codex", handed("asked", "y")),
    ]);
    expect(controlRoute(t, { n: 2 }, { attemptId: null })).toMatchObject({
      harnessId: null,
      soleHarness: "codex",
      observedModel: null,
      verified: false,
    });
  });
});
