import { describe, expect, it, vi } from "vitest";
import type { PreparedHarnessProcessing } from "@claudexor/core";
import type { ReviewCandidateInput, ReviewerSpec } from "@claudexor/review";
import { BudgetLedger, usageAmountKind } from "@claudexor/budget";
import {
  GlobalConfig,
  HarnessRunSpec,
  type CredentialProfile,
  type HarnessEvent,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { prepareCursorProcessing } from "../../harness-cursor/src/processing.js";
import { rankAccountPool } from "./account-pool.js";
import {
  emitRotationExhausted,
  nextEligibleProfile,
  profileHeadroomBreach,
} from "./credential-profile-rotation.js";
import { continuationModel } from "./continue-from.js";
import { familyMemberBlock, withReviewerFamilyGate } from "./family-account-admission.js";
import {
  accountPreparedSelector,
  composedSendMismatch,
  selectorSentModel,
} from "./selector-sent-model.js";
import {
  TryModels,
  continuityComparedModel,
  continuityReceipt,
} from "./inrun-continuity-receipt.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";
import type { RoutedAdapter, RunInput } from "./orchestrator.js";
import {
  laneModelRefusal,
  prepareRoutedProcessing,
  processingCostEvidence,
  quotaJudgedModel,
} from "./processing-routing.js";
import { familySelectionRefused } from "./routing-failure.js";

const SELECTOR = "context/1m/gemini-4-neon-xhigh";
const NATIVE = "gemini-4-neon[context=1m,reasoning_effort=xhigh]";

describe("a context selector across the run's carriers", () => {
  it("is judged by its exact expansion only when that is what was prepared", () => {
    expect(quotaJudgedModel(SELECTOR, NATIVE)).toBe(NATIVE);
    expect(continuityComparedModel(SELECTOR, NATIVE)).toBe(NATIVE);
    // Anything else keeps the earlier rule: the requested string itself.
    expect(quotaJudgedModel(SELECTOR, `${NATIVE}-fast`)).toBe(SELECTOR);
    expect(continuityComparedModel(SELECTOR, null)).toBe(SELECTOR);
    expect(quotaJudgedModel("gemini-4-neon-xhigh", NATIVE)).toBe("gemini-4-neon-xhigh");
  });

  it("stays unpinned in a successor only where the adapter resolves it", async () => {
    const listed = async () => true;
    const inherit = { explicitModel: false, inheritModel: true, observed: NATIVE, listed };
    expect(
      await continuationModel({ ...inherit, requested: SELECTOR, contextSelectors: true }),
    ).toBe(SELECTOR);
    // Elsewhere it is a manual id, pinned to what the stream observed as before.
    expect(await continuationModel({ ...inherit, requested: SELECTOR })).toBe(NATIVE);
  });

  it("names a pooled lane its own effort or grammar refuses, before any account read", () => {
    const cursor = { id: "cursor", modelContexts: async () => [] };
    const saved = GlobalConfig.parse({ harnesses: { cursor: { default_model: SELECTOR } } })
      .harnesses["cursor"];
    // The run's effort contradicts the level the saved selector names.
    expect(laneModelRefusal("cursor", cursor, { efforts: { cursor: "high" } }, saved)).toBe(
      `cursor (model context selector "${SELECTOR}" was refused before the task was sent: ` +
        `effort "high" contradicts the level "xhigh" the selector names, which is never changed silently)`,
    );
    expect(
      laneModelRefusal(
        "cursor",
        cursor,
        { models: { cursor: "context/1m/gemini 4 neon-xhigh" } },
        saved,
      ),
    ).toContain("the grammar is `context/<context>/<level id>`");
    // Its own level, no effort, or a lane effort that wins over a scalar: sent as before.
    for (const input of [{ effort: "xhigh" }, {}, { effort: "low", efforts: { cursor: "xhigh" } }])
      expect(laneModelRefusal("cursor", cursor, input, saved)).toBeNull();
    // Where the adapter does not expand selectors the string is a manual id;
    // an ordinary id, and a lane without a model, keep the earlier answer.
    expect(
      laneModelRefusal("other", { id: "other" }, { models: { other: SELECTOR } }, undefined),
    ).toBeNull();
    expect(laneModelRefusal("cursor", cursor, { models: { cursor: "gpt-5.5" } }, saved)).toBeNull();
    const required = { id: "raw", modelRequirement: { instanceChoice: null } };
    expect(laneModelRefusal("raw", required, {}, undefined)).toContain("needs a model");
  });

  it("ends only its own lane as a selection refusal on an adapter that resolves it", () => {
    const failure = { code: "model_selection_required" };
    const cursor = { adapter: { id: "cursor", modelContexts: async () => [] } };
    const other = { adapter: { id: "other" } };
    expect(familySelectionRefused(failure, { cursor: SELECTOR }, cursor)).toBe(true);
    expect(familySelectionRefused(failure, { other: SELECTOR }, other)).toBe(false);
    expect(familySelectionRefused({ code: "auth_required" }, { cursor: SELECTOR }, cursor)).toBe(
      false,
    );
  });
});

/** A fresh vendor cooldown on exactly `model` for the default subject. */
const cooled = (model: string): QuotaSnapshot => ({
  subject: {
    harness: "cursor",
    credential_route: "vendor_native",
    plan_label: null,
    subject_id: null,
  },
  source: "codex_app_server",
  observed_at: new Date().toISOString(),
  freshness: "fresh",
  constraints: [
    {
      id: "cooldown",
      label: "Cooldown",
      used_ratio: null,
      window_seconds: null,
      resets_at: null,
      cooldown_until: new Date(Date.now() + 60_000).toISOString(),
      applies_to_models: [model],
    },
  ],
});
/** Cursor (it declares context selectors) or an adapter that does not. */
const adapter = (contexts: boolean) => ({
  id: "cursor",
  ...(contexts ? { modelContexts: async () => [] } : {}),
  prepareProcessing: vi.fn(async (): Promise<PreparedHarnessProcessing> => ({
    model: NATIVE,
    receipt: {
      requested: null,
      submitted: null,
      submittedNative: NATIVE,
      observed: "unknown",
      observedNative: [],
      reason: "native_explicit",
      source: "fixture",
    },
    costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
  })),
});

describe("a context selector's quota is judged by the id it sends", () => {
  it("names the sent id: a family member, a context expansion, nothing else", () => {
    expect(selectorSentModel(SELECTOR, NATIVE)).toBe(NATIVE);
    expect(selectorSentModel(SELECTOR, "gemini-4-neon-xhigh")).toBeNull();
    expect(selectorSentModel("family/x", "x-high")).toBe("x-high");
    expect(selectorSentModel("family/x", "family/x")).toBeNull();
    expect(selectorSentModel("x-high", "x-high")).toBeNull();
    expect(accountPreparedSelector(adapter(true), SELECTOR)).toBe(true);
    expect(accountPreparedSelector(adapter(false), SELECTOR)).toBe(false);
    expect(accountPreparedSelector(adapter(false), "family/x")).toBe(true);
  });

  const lane = async (contexts: boolean, window: string) => {
    const snapshots = [cooled(window)];
    const route = {
      adapter: adapter(contexts),
      quotaAdmission: { model: SELECTOR, profile: null },
      authRouteEstimate: null,
      settings: null,
    } as unknown as RoutedAdapter;
    const seam = {
      memberBlock: (h: string, d: "local_session" | "api_key" | null) =>
        familyMemberBlock(() => snapshots, h, d),
      reselect: async () => null,
      subject: async () => ({}),
    } as never;
    const refused = await prepareRoutedProcessing(
      [route],
      { repoRoot: "/fixture", effort: "xhigh" } as unknown as RunInput,
      "/f",
      GlobalConfig.parse({}),
      { kind: "finite", maxUsd: 1 },
      undefined,
      "allowed",
      seam,
    );
    return { refused, route };
  };

  it("at admission: a window spent on the expansion refuses the lane's account", async () => {
    const spent = await lane(true, NATIVE);
    expect(spent.refused).toHaveLength(1);
    expect(spent.route.processing).toBeUndefined();
    // The same level without that context, or a harness that sends the string
    // as a manual id, is not held by it (the earlier rule).
    for (const [contexts, window] of [
      [true, "gemini-4-neon-xhigh"],
      [false, NATIVE],
    ] as const) {
      const served = await lane(contexts, window);
      expect(served.refused).toEqual([]);
      expect(served.route.processing?.receipt.submittedNative).toBe(NATIVE);
    }
  });

  it("at a reviewer's dispatch: the expansion is judged even without a receipt", async () => {
    const dispatch = (contexts: boolean) => {
      const reviewer = {
        adapter: adapter(contexts),
        authModes: undefined,
      } as unknown as ReviewerSpec;
      const panel: Pick<ReviewCandidateInput, "reviewers" | "onBeforeDispatch"> = {
        reviewers: [reviewer],
      };
      const gated = withReviewerFamilyGate(panel, () => [cooled(NATIVE)]);
      const actual = HarnessRunSpec.parse({
        session_id: "review",
        intent: "explain",
        cwd: "/fixture",
        prompt: "fixture",
        model_hint: SELECTOR,
      });
      return gated.onBeforeDispatch!(0, actual);
    };
    await expect(dispatch(true)).rejects.toThrow(`cannot send "${NATIVE}"`);
    await expect(dispatch(false)).resolves.toBeUndefined();
  });
});

describe("every account reader judges a context selector by the id it sends", () => {
  const profile = (id: string): CredentialProfile => ({
    profile_id: id,
    harness_id: "cursor",
    display_name: id,
    credential_kind: "config_dir_login",
    isolation_locator: `/tmp/claudexor-test/profiles/cursor-${id}`,
    secret_ref: null,
    enabled: true,
    created_at: null,
  });
  /** Account `id`'s window on exactly `model`: a live vendor cooldown, or a fresh spent ratio. */
  const limitOn = (
    id: string,
    model: string,
    usedRatio: number | null = null,
    harness = "cursor",
  ): QuotaSnapshot => ({
    subject: { harness, credential_route: "vendor_native", plan_label: null, subject_id: id },
    source: "cursor_rate_limit",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
    constraints: [
      {
        id: "cooldown",
        label: "Cooldown",
        used_ratio: usedRatio,
        window_seconds: null,
        resets_at: usedRatio === null ? null : new Date(Date.now() + 3_600_000).toISOString(),
        cooldown_until: usedRatio === null ? new Date(Date.now() + 60_000).toISOString() : null,
        applies_to_models: [model],
      },
    ],
  });
  const registry = ["a", "b", "c", "d"].map(profile);
  const ready = new Set(["a", "b", "c", "d"]);
  const policy = {
    limit_action: "rotate" as const,
    rotation_eligible: [],
    headroom_threshold: 0.9,
  };

  it("ranks the pool (next_up) by the expansion, keeping the selector as its service key", () => {
    // a: its expansion is cooling; b: a fresh half-spent window on the expansion.
    const snapshots = [limitOn("a", NATIVE), limitOn("b", NATIVE, 0.5)];
    const orders = vi.fn(() => new Map<string, number>());
    const ranked = rankAccountPool({
      registry,
      harnessId: "cursor",
      snapshots,
      readyProfileIds: ready,
      headroomThreshold: 0.9,
      model: SELECTOR,
      lastService: { orders },
    });
    expect(
      ranked.map((candidate) => [candidate.profile.profile_id, candidate.verdict.kind]),
    ).toEqual([
      ["b", "fresh_headroom"],
      ["c", "unknown"],
      ["d", "unknown"],
      ["a", "exhausted"],
    ]);
    expect(orders).toHaveBeenCalledWith("cursor", SELECTOR, [registry[2], registry[3]]);
    // The same level without that context is another send: it holds nothing here.
    const other = rankAccountPool({
      registry,
      harnessId: "cursor",
      snapshots: [limitOn("a", "gemini-4-neon-xhigh")],
      readyProfileIds: ready,
      headroomThreshold: 0.9,
      model: SELECTOR,
    });
    expect(other.every((candidate) => candidate.verdict.kind === "unknown")).toBe(true);
  });

  it("rotates past an account whose expansion is spent or cooling", () => {
    const spent = [limitOn("a", NATIVE), limitOn("b", NATIVE, 0.95)];
    const next = (model: string) =>
      nextEligibleProfile(registry, "cursor", policy, registry[3]!, spent, ready, new Set(), model);
    expect(next(SELECTOR)?.profile_id).toBe("c");
    expect(next(NATIVE)?.profile_id).toBe("c");
    // A manual id that names neither window keeps the first account, as before.
    expect(next("gemini-4-neon-xhigh")?.profile_id).toBe("a");
    expect(profileHeadroomBreach(spent, "cursor", "b", 0.9, SELECTOR)).toMatchObject({
      used_ratio: 0.95,
    });
    // Where the string is a manual id, a window on the expansion is another id's.
    const manual = [limitOn("b", NATIVE, 0.95, "codex")];
    expect(profileHeadroomBreach(manual, "codex", "b", 0.9, SELECTOR)).toBeNull();
  });

  it("keeps the current account's own limit in an exhausted rotation's evidence", () => {
    const spent = [limitOn("a", NATIVE), limitOn("b", NATIVE, 0.95)];
    const emit = vi.fn();
    const exhausted = (model: string) =>
      emitRotationExhausted({
        current: registry[0]!,
        harnessId: "cursor",
        policy,
        registry,
        snapshots: spent,
        readyProfileIds: new Set(["a", "b"]),
        model,
        reason: "vendor_limit_rejected",
        emit,
      });
    const rows = exhausted(SELECTOR);
    expect(rows.map((row) => [row.profile_id, row.rejected])).toEqual([
      ["a", "current"],
      ["b", "headroom_exceeded"],
      ["c", "not_ready"],
      ["d", "not_ready"],
    ]);
    // The pool terminal's reset fold reads these rows: the cooling expansion stays the
    // current account's evidence, with its release instant.
    expect(rows[0]?.cooldown).toMatchObject({ blocked: true, kind: "cooldown" });
    expect(rows[0]?.cooldown?.resets_at).toEqual(expect.any(String));
    expect(rows[1]?.headroom?.resets_at).toEqual(expect.any(String));
    expect(emit).toHaveBeenCalledWith(
      "route.profile.rotation_exhausted",
      expect.objectContaining({ candidates: rows }),
    );
    // The level id alone names neither window.
    expect(exhausted("gemini-4-neon-xhigh")[0]?.cooldown).toBeNull();
  });
});

describe("a context pair's price is unknown, never the account's ordinary included service", () => {
  const reserve = (ledger: BudgetLedger, cost?: ReturnType<typeof processingCostEvidence>) =>
    ledger.reserve({ taskId: "t", intent: "audit", harnessId: "cursor", cost });

  it.each([
    [SELECTOR, undefined],
    [NATIVE, undefined],
    [SELECTOR, "standard"],
    [NATIVE, "standard"],
  ] as const)(
    "%s with preference %s, on a subscription account, at a zero and a positive cap",
    (model, preference) => {
      const pair = prepareCursorProcessing(preference, model, []);
      const cost = processingCostEvidence(pair, "subscription_entitlement", ["fixture"]);
      expect(cost).toMatchObject({ billing: "unknown", knowledge: "unknown" });
      // finite(0) admits only proven-zero or included work.
      expect(reserve(new BudgetLedger({ kind: "finite", maxUsd: 0 }), cost).denied).toBe(
        "finite_zero",
      );
      // A positive cap admits it as the one unknown-paid unit in flight.
      const positive = new BudgetLedger({ kind: "finite", maxUsd: 1 });
      expect(reserve(positive, cost).granted).toBe(true);
      expect(reserve(positive).denied).toBe("unknown_paid_in_flight");
      // Its settlement stays unknown as well, never a subscription valuation.
      expect(usageAmountKind("local_session", undefined, pair.receipt, pair.costBasis)).toBe(
        "unknown",
      );
    },
  );

  it("leaves an ordinary id without a preference on the account's billing, as before", () => {
    const ordinary = prepareCursorProcessing(undefined, "gemini-4-neon-xhigh", []);
    expect(
      processingCostEvidence(ordinary, "subscription_entitlement", ["fixture"]),
    ).toBeUndefined();
    expect(usageAmountKind("local_session", undefined, ordinary.receipt, ordinary.costBasis)).toBe(
      "valuation",
    );
  });
});

describe("the vendor's answer to a context pair is judged by what it proves", () => {
  // Cursor's stream answers the 1M pair with this label (a recorded `--print` run).
  const LABEL = "Gemini 4 Neon 1M Extra High";
  const proof = (label: string, id: string) =>
    ({ label, id, source: "account_catalog", profile_id: "b" }) as const;

  it("matches only an echo and differs only by a proof of another listed id", () => {
    expect(composedSendMismatch(SELECTOR, NATIVE, LABEL)).toBeNull();
    expect(composedSendMismatch(SELECTOR, NATIVE, "Gemini 4 Neon 300K Extra High")).toBeNull();
    // A proof of the selector's own level names the model, never the window.
    expect(
      composedSendMismatch(SELECTOR, NATIVE, "Gemini 4 Neon Extra High", "gemini-4-neon-xhigh"),
    ).toBeNull();
    expect(composedSendMismatch(SELECTOR, NATIVE, "GPT-5.5 High", "gpt-5.5-high")).toBe(true);
    expect(composedSendMismatch(SELECTOR, NATIVE, NATIVE)).toBe(false);
    expect(composedSendMismatch(SELECTOR, NATIVE, null)).toBeNull();
    // Nothing else is a composed send; its reader compares as before.
    expect(composedSendMismatch(SELECTOR, null, LABEL)).toBeUndefined();
    expect(composedSendMismatch(SELECTOR, SELECTOR, LABEL)).toBeUndefined();
    expect(composedSendMismatch("context/1m/gemini-4-neon-high", NATIVE, LABEL)).toBeUndefined();
    expect(
      composedSendMismatch("gemini-4-neon-xhigh", "gemini-4-neon-xhigh", LABEL),
    ).toBeUndefined();
  });

  it("decides a continued try's receipt, never the expansion against a label", () => {
    const receipt = (
      requested: string,
      submitted: string,
      ...observed: Partial<HarnessEvent>[]
    ) => {
      const ev = (fields: Partial<HarnessEvent>) => fields as HarnessEvent;
      const models = new TryModels();
      models.begin(requested);
      const processing = { submittedNative: submitted } as HarnessEvent["processing"];
      models.observe(ev({ processing }));
      for (const event of observed) models.observe(ev(event));
      return continuityReceipt({
        deps: { runId: "run-1", attemptId: "att-1" } as unknown as InRunContinuityDeps,
        continued: {
          carrier: "native_moved",
          cause: "vendor_limit",
          fromProfileId: "a",
          toProfileId: "b",
          memory: "full",
          inputDelivery: "confirmed",
          summarized: false,
        },
        tryIndex: 1,
        requestedModel: models.compared,
        observedModel: models.observed,
        observedCatalogId: models.observedCatalogId,
        composed: models.composed,
        nativeRejected: false,
        identity: "matched_before_effects",
        reingestedTokens: null,
      });
    };
    // The label is kept as reported, and is neither a match nor a conflict.
    expect(receipt(SELECTOR, NATIVE, { observed_model: LABEL })).toMatchObject({
      observedModel: LABEL,
      modelMismatch: null,
    });
    const listed = (label: string, id: string) => ({
      observed_model: label,
      observed_model_catalog_match: proof(label, id),
    });
    expect(
      receipt(SELECTOR, NATIVE, listed("Gemini 4 Neon Extra High", "gemini-4-neon-xhigh"))
        .modelMismatch,
    ).toBeNull();
    expect(receipt(SELECTOR, NATIVE, listed("GPT-5.5 High", "gpt-5.5-high")).modelMismatch).toBe(
      true,
    );
    expect(receipt(SELECTOR, NATIVE, { observed_model: NATIVE }).modelMismatch).toBe(false);
    expect(receipt(SELECTOR, NATIVE).modelMismatch).toBeNull();
    // An ordinary listed id keeps its comparison: the raw label, or the label's proof.
    const LEVEL = "gemini-4-neon-xhigh";
    const raw = receipt(LEVEL, LEVEL, { observed_model: "Gemini 4 Neon Extra High" });
    expect(raw.modelMismatch).toBe(true);
    expect(receipt(LEVEL, LEVEL, listed("Gemini 4 Neon Extra High", LEVEL)).modelMismatch).toBe(
      false,
    );
  });
});
