import { describe, expect, it, vi } from "vitest";
import { HarnessModel, ProcessingPreference } from "@claudexor/schema";
import { cursorProcessingModels, prepareCursorProcessing } from "./processing.js";
import { createCursorAdapter } from "./index.js";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import type { CliRunLoopOptions } from "@claudexor/core";

const models = [
  "cursor-grok-4.6-xhigh",
  "cursor-grok-4.6-xhigh-fast",
  "cursor-grok-4.6-high-fast",
  "claude-fable-5-1-high",
].map((id) => HarnessModel.parse({ id }));

/** Frozen account catalog with standard and fast grok-4.7 families. */
const grok = [
  "grok-4.7-low",
  "grok-4.7-medium",
  "grok-4.7-high",
  "grok-4.7-xhigh",
  "grok-4.7-low-fast",
  "grok-4.7-medium-fast",
  "grok-4.7-high-fast",
  "grok-4.7-xhigh-fast",
].map((id) => HarnessModel.parse({ id }));

function adapterCapturing(
  listCursorModels: () => Promise<HarnessModel[]>,
  onRun: (opts: CliRunLoopOptions) => void,
) {
  return createCursorAdapter({
    cursorApiKey: () => "fixture-key",
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
    listCursorModels,
    runCliHarness: async function* (opts): AsyncGenerator<HarnessEvent> {
      onRun(opts);
      yield { type: "completed", session_id: opts.spec.session_id, ts: "2026-09-12T00:00:00Z" };
    },
  });
}

function request(model: string, effort?: string | null, overrides: Partial<HarnessRunSpec> = {}) {
  return HarnessRunSpec.parse({
    session_id: "s-family",
    intent: "implement",
    prompt: "test",
    cwd: "/repo",
    access: "workspace_write",
    auth_preference: "api_key",
    model_hint: model,
    ...(effort ? { effort_hint: effort } : {}),
    ...overrides,
  });
}

/** Check the single --model argument at dispatch, independently of the receipt. */
async function dispatch(spec: HarnessRunSpec, expected: string, catalog?: HarnessModel[]) {
  const sent: CliRunLoopOptions[] = [];
  const list = vi.fn(async () => catalog ?? []);
  const adapter = adapterCapturing(list, (opts) => sent.push(opts));
  const events: HarnessEvent[] = [];
  for await (const event of adapter.run(spec)) events.push(event);
  expect(events.map((e) => e.type)).toEqual(["completed"]);
  expect(list).toHaveBeenCalledTimes(catalog === undefined ? 0 : 1);
  expect(sent).toHaveLength(1);
  const call = sent[0]!;
  expect(call.args.filter((arg) => arg === "--model")).toHaveLength(1);
  expect(call.args[call.args.indexOf("--model") + 1]).toBe(expected);
  expect(call.args.some((arg) => arg.includes("family/"))).toBe(false);
  return call;
}

describe("Cursor processing uses listed same-effort variants", () => {
  it("dispatches prepared native variant without rewriting the requested cognitive model", async () => {
    const prepared = prepareCursorProcessing("fast", "cursor-grok-4.6-xhigh", models);
    expect(prepared).toMatchObject({
      model: "cursor-grok-4.6-xhigh-fast",
      receipt: { submitted: "fast", observed: "unknown" },
      costBasis: { kind: "unknown" },
    });
    const call = await dispatch(
      request("cursor-grok-4.6-xhigh", null, {
        processing: prepared.receipt,
        processing_cost_basis: prepared.costBasis,
      }),
      "cursor-grok-4.6-xhigh-fast",
    );
    expect(call.spec.model_hint).toBe("cursor-grok-4.6-xhigh");
  });
  it("honors no-paid policy on an existing Fast selection only through a real ordinary pair", () => {
    expect(
      prepareCursorProcessing(undefined, "cursor-grok-4.6-xhigh-fast", models, false),
    ).toMatchObject({
      model: "cursor-grok-4.6-xhigh",
      receipt: { requested: null, submitted: "standard" },
    });
    expect(
      prepareCursorProcessing(undefined, "cursor-grok-4.6-high-fast", models, false).model,
    ).toBe("cursor-grok-4.6-high-fast");
  });
  it("does not invent a suffix or borrow another effort's variant", () => {
    expect(prepareCursorProcessing("fast", "claude-fable-5-1-high", models).model).toBe(
      "claude-fable-5-1-high",
    );
    expect(
      prepareCursorProcessing(
        "fast",
        "cursor-grok-4.6-xhigh",
        models.filter((m) => m.id !== "cursor-grok-4.6-xhigh-fast"),
      ).model,
    ).toBe("cursor-grok-4.6-xhigh");
  });
  it("preserves deliberately selected native Fast while Economy never creates Fast", () => {
    expect(prepareCursorProcessing("standard", "cursor-grok-4.6-xhigh-fast", models)).toMatchObject(
      {
        model: "cursor-grok-4.6-xhigh-fast",
        receipt: {
          submitted: "fast",
          submittedNative: "cursor-grok-4.6-xhigh-fast",
          reason: "native_explicit",
        },
      },
    );
    expect(prepareCursorProcessing("economy", "cursor-grok-4.6-xhigh", models).model).toBe(
      "cursor-grok-4.6-xhigh",
    );
  });
  it("answers Ultrafast with the ordinary variant and its reason, never the Fast one", () => {
    for (const allowPaid of [true, false])
      expect(
        prepareCursorProcessing("ultrafast", "cursor-grok-4.6-xhigh", models, allowPaid),
      ).toMatchObject({
        model: "cursor-grok-4.6-xhigh",
        receipt: {
          requested: "ultrafast",
          submitted: "standard",
          submittedNative: "cursor-grok-4.6-xhigh",
          reason: "ultrafast_not_supported; ordinary_variant_selected",
        },
      });
    // A deliberately selected native Fast model stays the existing exact choice.
    expect(
      prepareCursorProcessing("ultrafast", "cursor-grok-4.6-xhigh-fast", models),
    ).toMatchObject({
      model: "cursor-grok-4.6-xhigh-fast",
      receipt: {
        submitted: "fast",
        submittedNative: "cursor-grok-4.6-xhigh-fast",
        reason: "native_explicit",
      },
    });
    expect(prepareCursorProcessing("ultrafast", "claude-fable-5-1-high", models)).toMatchObject({
      model: "claude-fable-5-1-high",
      receipt: {
        submitted: null,
        reason: "processing_variant_unconfirmed; selected_model_preserved",
      },
    });
  });
  it("declares every preference it answers with a receipt, not the service it provides", async () => {
    const manifest = await createCursorAdapter({
      detectVersion: async () => "2026.09.12-fixture",
      cursorApiKey: () => null,
    }).discover();
    const declared = manifest.capabilities.processing_preferences ?? [];
    expect([...declared].sort()).toEqual([...ProcessingPreference.options].sort());
    for (const preference of declared)
      expect(
        prepareCursorProcessing(preference, "cursor-grok-4.6-xhigh", models).receipt.requested,
      ).toBe(preference);
    // Listing Ultrafast does not make it a submitted mode.
    expect(
      prepareCursorProcessing("ultrafast", "cursor-grok-4.6-xhigh", models).receipt.submitted,
    ).toBe("standard");
  });
  it("does not turn catalog failure into a missing model or an invented capability", () => {
    expect(prepareCursorProcessing("fast", "cursor-grok-4.6-xhigh", []).model).toBe(
      "cursor-grok-4.6-xhigh",
    );
    const unpaired = cursorProcessingModels(models).find((m) => m.id === "claude-fable-5-1-high");
    expect(unpaired).toEqual(HarnessModel.parse({ id: "claude-fable-5-1-high" }));
    expect(unpaired?.processing).toBeUndefined();
  });
});

describe("Cursor effort selects the listed variant of the model's family (one prepared result)", () => {
  it("declares --model as its effort carrier", () => {
    expect(createCursorAdapter().effortParameter).toBe("--model");
  });

  it.each([
    {
      model: "grok-4.7-high",
      effort: "max",
      list: grok,
      id: "grok-4.7-xhigh",
      submitted: "xhigh",
      resolution: "downward",
      source: "account_catalog",
    },
    {
      model: "family/grok-4.7",
      effort: "max",
      list: grok,
      id: "grok-4.7-xhigh",
      submitted: "xhigh",
      resolution: "downward",
      source: "account_catalog",
    },
    {
      model: "grok-4.7-high",
      effort: null,
      list: grok,
      id: "grok-4.7-high",
      submitted: null,
      resolution: "omitted",
      source: "adapter",
    },
    {
      model: "grok-4.7-xhigh-fast",
      effort: "ulta",
      list: grok,
      id: "grok-4.7-xhigh-fast",
      submitted: null,
      resolution: "omitted",
      source: "account_catalog",
      note: "outside the shared preference order",
    },
    {
      model: "grok-4.7-high",
      effort: "max",
      list: [],
      id: "grok-4.7-high",
      submitted: null,
      resolution: "omitted",
      source: "adapter",
      note: "--list-models",
    },
  ])(
    "dispatches $model at $effort with the prepared $resolution receipt",
    async ({ model, effort, list, id, submitted, resolution, source, note }) => {
      const prepared = prepareCursorProcessing(undefined, model, list, true, effort);
      expect(prepared.model).toBe(id);
      expect(prepared.receipt.submittedNative).toBe(id);
      if (model === "family/grok-4.7") expect(prepared.receipt.submitted).toBe("standard");
      expect(prepared.effort).toMatchObject({
        requested: effort,
        submitted,
        resolution,
        source,
        parameter: "--model",
      });
      if (note) expect(prepared.effort.reason).toContain(note);
      const call = await dispatch(
        request(model, effort, {
          processing: prepared.receipt,
          processing_cost_basis: prepared.costBasis,
        }),
        id,
      );
      expect(call.spec.model_hint).toBe(model);
      expect(call.spec.processing?.submittedNative).toBe(id);
    },
  );

  it("applies the level first and the fast/standard pair after it", () => {
    expect(prepareCursorProcessing("fast", "grok-4.7-high", grok, true, "low")).toMatchObject({
      model: "grok-4.7-low-fast",
      receipt: { requested: "fast", submitted: "fast", submittedNative: "grok-4.7-low-fast" },
      effort: { requested: "low", submitted: "low", resolution: "exact" },
    });
    // none → floor onto the weakest listed level, still inside the fast family.
    expect(
      prepareCursorProcessing(undefined, "grok-4.7-xhigh-fast", grok, true, "none"),
    ).toMatchObject({
      model: "grok-4.7-low-fast",
      effort: { submitted: "low", resolution: "floor" },
    });
  });

  it("the paid policy still runs after the level choice: no-paid turns the chosen fast level into its ordinary twin", () => {
    expect(
      prepareCursorProcessing(undefined, "grok-4.7-xhigh-fast", grok, false, "low"),
    ).toMatchObject({
      model: "grok-4.7-low",
      receipt: {
        submitted: "standard",
        submittedNative: "grok-4.7-low",
        reason: "paid_processing_disallowed; ordinary_variant_selected",
      },
      effort: { submitted: "low", resolution: "exact" },
    });
  });

  it("a direct run with only an effort prepares itself from the live list and sends the selected id", async () => {
    const captured = await dispatch(request("grok-4.7-high", "max"), "grok-4.7-xhigh", grok);
    expect(captured.spec.processing).toMatchObject({
      requested: null,
      submittedNative: "grok-4.7-xhigh",
    });
  });
});

describe("Cursor preparation hands its own catalog read to the per-spawn gate", () => {
  it.each([
    {
      request: { model: "gpt-5.5-high", effort: null, authPreference: "api_key" as const },
      selected: "gpt-5.5-high",
      // Synthetic labels, independent of the family catalog below.
      rows: [
        HarnessModel.parse({ id: "gpt-5.5-high", label: "GPT-5.5 High" }),
        HarnessModel.parse({ id: "gpt-5.5-high-fast", label: "GPT-5.5 High Fast" }),
      ],
    },
    {
      request: { model: "family/grok-4.7", effort: "xhigh" },
      selected: "grok-4.7-xhigh",
      rows: grok,
    },
  ])("returns the entire single read for $request.model", async ({ request, selected, rows }) => {
    const snapshot = structuredClone(rows);
    const list = vi.fn(async () => rows);
    const adapter = adapterCapturing(list, () => undefined);
    const prepared = await adapter.prepareProcessing!({ cwd: "/repo", ...request });
    expect(list).toHaveBeenCalledTimes(1);
    expect(prepared.model).toBe(selected);
    expect(prepared.catalog).toEqual(snapshot);
  });
});

describe("Cursor family/<key> selectors choose a listed member, never the bare key", () => {
  it("the Processing policy runs on the chosen member exactly as for a native id", () => {
    expect(prepareCursorProcessing("fast", "family/grok-4.7", grok, true, "low").model).toBe(
      "grok-4.7-low-fast",
    );
    expect(prepareCursorProcessing("fast", "family/grok-4.7", grok, false, "low")).toMatchObject({
      model: "grok-4.7-low",
      receipt: { reason: "paid_processing_disallowed; ordinary_variant_selected" },
    });
    // An explicit native Fast family keeps its native intent.
    expect(
      prepareCursorProcessing("standard", "family/grok-4.7-fast", grok, true, "high"),
    ).toMatchObject({
      model: "grok-4.7-high-fast",
      receipt: { submitted: "fast", reason: "native_explicit" },
    });
  });

  it("refuses when the fast pair would change a KNOWN window; unknown windows stay allowed", () => {
    const windows = [
      HarnessModel.parse({ id: "grok-4.7-low", context_window: 256_000 }),
      HarnessModel.parse({ id: "grok-4.7-high", context_window: 256_000 }),
      HarnessModel.parse({ id: "grok-4.7-low-fast", context_window: 500_000 }),
      HarnessModel.parse({ id: "grok-4.7-high-fast", context_window: 500_000 }),
    ];
    expect(() => prepareCursorProcessing("fast", "family/grok-4.7", windows, true, "high")).toThrow(
      /context window 256000\) would run as the processing variant "grok-4.7-high-fast" \(context window 500000/,
    );
    expect(prepareCursorProcessing(undefined, "family/grok-4.7", windows, true, "high").model).toBe(
      "grok-4.7-high",
    );
    expect(prepareCursorProcessing("fast", "family/grok-4.7", grok, true, "high").model).toBe(
      "grok-4.7-high-fast",
    );
  });

  it("resolves the family selector from the live list on a direct run", async () => {
    const selector = "family/grok-4.7";
    const call = await dispatch(request(selector, "medium"), "grok-4.7-medium", grok);
    expect(call.spec.model_hint).toBe(selector);
  });

  it.each([
    { model: "family/grok-4.7", effort: "medium", id: "grok-4.7-medium", scope: "grok-4.7-medium" },
    { model: "grok-4.7-high", id: "grok-4.7-high", scope: "grok-4.7-high" },
    {
      model: "family/grok-4.7",
      effort: "low",
      fast: true,
      id: "grok-4.7-low-fast",
      scope: "grok-4.7-low-fast",
    },
    { model: "grok-4.7-low", fast: true, id: "grok-4.7-low-fast", scope: "grok-4.7-low" },
  ])(
    "scopes a vendor limit for $model sent as $id to $scope",
    async ({ model, effort, fast, id, scope }) => {
      const LIMIT =
        "ActionRequiredError: You've hit your usage limit. Switch to a different model or set a Spend Limit to continue.";
      const spec = request(model, effort, fast ? { processing_preference: "fast" } : {});
      const call = await dispatch(spec, id, effort || fast ? grok : undefined);
      const failure = call.parseStderrFailure?.(LIMIT, spec.session_id);
      expect(failure?.rate_limit?.applies_to_models).toEqual([scope]);
    },
  );

  it.each([
    { model: "family/grok-4.7", list: grok, why: "no effort was requested", reads: 0 },
    { model: "family/grok-4.7", list: [], effort: "high", why: "answer was empty", reads: 1 },
    {
      model: "family/grok-9",
      list: grok,
      effort: "high",
      why: 'lists no level variant of family "grok-9"',
      reads: 1,
    },
  ])("refuses $model before dispatch when $why", async ({ model, list, effort, why, reads }) => {
    const read = vi.fn(async () => list);
    const send = vi.fn();
    const adapter = adapterCapturing(read, send);
    const consume = async () => {
      for await (const _event of adapter.run(request(model, effort))) {
        /* consume */
      }
    };
    await expect(consume()).rejects.toMatchObject({
      code: "model_selection_required",
      message: expect.stringContaining(why),
    });
    expect(read).toHaveBeenCalledTimes(reads);
    expect(send).not.toHaveBeenCalled();
  });

  it("a blank or unplaceable effort refuses before the catalog is read", async () => {
    for (const effort of ["  ", "turbo"]) {
      let reads = 0;
      const adapter = adapterCapturing(
        async () => {
          reads += 1;
          return grok;
        },
        () => undefined,
      );
      await expect(
        adapter.prepareProcessing!({ cwd: "/repo", model: "family/grok-4.7", effort }),
      ).rejects.toMatchObject({ code: "model_selection_required" });
      const consume = async () => {
        for await (const _event of adapter.run(request("family/grok-4.7", effort))) {
          /* consume */
        }
      };
      // A run spec already refuses a blank effort by its own grammar; a word
      // outside the shared order reaches the adapter and is refused unread.
      if (effort.trim()) {
        await expect(consume()).rejects.toMatchObject({ code: "model_selection_required" });
      } else await expect(consume()).rejects.toThrow(/effort must be a lowercase slug/);
      expect(reads).toBe(0);
    }
  });
});
