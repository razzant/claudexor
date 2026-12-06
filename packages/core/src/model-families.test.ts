import { describe, expect, it } from "vitest";
import {
  EffortResolution,
  HarnessModel,
  HarnessModelFamily,
  isModelFamilySelector,
  modelFamilySelectorKey,
} from "@claudexor/schema";
import { ModelFamilyUnresolvedError, ModelSelectionRequiredError } from "./errors.js";
import { selectEffortVariant } from "./effort-variants.js";
import { validateModel, validateModelOnUnreadCatalog } from "./model.js";
import {
  assertFamilyEffortPlaceable,
  assertSendableNativeModel,
  familyEffortRefusal,
  listModelFamilies,
  modelFamilyListed,
  selectModelFamilyVariant,
  supportsModelFamilySelectors,
} from "./model-families.js";

const row = (id: string, extra: Partial<HarnessModel> = {}): HarnessModel =>
  HarnessModel.parse({ id, ...extra });

/** Slice of a live Cursor list plus Antigravity-shaped labelled rows. */
const ROWS: HarnessModel[] = [
  row("grok-4.7-high"),
  row("grok-4.7-low"),
  row("grok-4.7-medium"),
  row("grok-4.7-xhigh"),
  row("grok-4.7-low-fast"),
  row("grok-4.7-high-fast"),
  row("gpt-5.5-extra-high"),
  row("gpt-5.5-extra-high-fast"),
  row("gpt-5.3-codex"),
  row("gpt-5.3-codex-low"),
  row("gpt-5.3-codex-high"),
  row("claude-opus-5-5-thinking-high"),
  row("claude-opus-5-5-thinking-medium"),
  row("gemini-4-neon-low", { label: "Gemini 4 Neon (Low)" }),
  row("gemini-4-neon-high", { label: "Gemini 4 Neon (High)" }),
  row("composer-2"),
];

function refusal(run: () => unknown): ModelFamilyUnresolvedError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ModelFamilyUnresolvedError);
    // Same typed code as any missing model: released strict readers already know it.
    expect(error).toBeInstanceOf(ModelSelectionRequiredError);
    expect((error as ModelFamilyUnresolvedError).code).toBe("model_selection_required");
    return error as ModelFamilyUnresolvedError;
  }
  throw new Error("expected a pre-spawn family refusal");
}

describe("family/<key> resolves to a listed member of the running account", () => {
  it("only a model-id effort carrier resolves selectors", () => {
    expect(supportsModelFamilySelectors({ effortParameter: "--model" })).toBe(true);
    expect(supportsModelFamilySelectors({ effortParameter: "-c model_reasoning_effort" })).toBe(
      false,
    );
    expect(supportsModelFamilySelectors({})).toBe(false);
    expect(supportsModelFamilySelectors(undefined)).toBe(false);
  });

  it.each([
    ["xhigh", "grok-4.7-xhigh", "exact"],
    ["medium", "grok-4.7-medium", "exact"],
    ["max", "grok-4.7-xhigh", "downward"],
    ["minimal", "grok-4.7-low", "floor"],
  ] as const)("family/grok-4.7 + %s → %s (%s), never a -fast sibling", (effort, id, resolution) => {
    const selected = selectModelFamilyVariant(effort, "family/grok-4.7", ROWS);
    expect(selected.model).toBe(id);
    expect(EffortResolution.parse(selected.effort)).toMatchObject({
      requested: effort,
      submitted: id.split("-").at(-1),
      resolution,
      parameter: "--model",
      source: "account_catalog",
    });
    expect(selected.effort.reason).toContain(`family selector "family/grok-4.7"`);
    expect(selected.effort.reason).toContain(`"${id}"`);
  });

  it("non-effort tokens stay in the key: fast, thinking and extra are separate families", () => {
    expect(selectModelFamilyVariant("low", "family/grok-4.7-fast", ROWS).model).toBe(
      "grok-4.7-low-fast",
    );
    expect(selectModelFamilyVariant("max", "family/claude-opus-5-5-thinking", ROWS).model).toBe(
      "claude-opus-5-5-thinking-high",
    );
    // `extra` is not an effort token: its family keeps it and has only `high`.
    const extra = selectModelFamilyVariant("low", "family/gpt-5.5-extra", ROWS);
    expect(extra.model).toBe("gpt-5.5-extra-high");
    expect(extra.effort).toMatchObject({
      requested: "low",
      submitted: "high",
      resolution: "floor",
    });
  });

  it("a family left with one listed level still resolves to it, disclosed", () => {
    const selected = selectModelFamilyVariant("xhigh", "family/gpt-5.5-extra-fast", ROWS);
    expect(selected.model).toBe("gpt-5.5-extra-high-fast");
    expect(selected.effort).toMatchObject({ submitted: "high", resolution: "downward" });
    expect(selected.effort.reason).toContain("listed levels: high");
  });

  it("a bare id never joins its family: family/gpt-5.3-codex picks only level ids", () => {
    expect(selectModelFamilyVariant("medium", "family/gpt-5.3-codex", ROWS).model).toBe(
      "gpt-5.3-codex-low",
    );
    expect(selectModelFamilyVariant("max", "family/gpt-5.3-codex", ROWS).model).toBe(
      "gpt-5.3-codex-high",
    );
    // A family whose only id is bare has no member.
    expect(
      refusal(() => selectModelFamilyVariant("high", "family/composer-2", ROWS)).message,
    ).toContain('lists no level variant of family "composer-2"');
  });

  it("agrees with the legacy native path wherever both choose", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max", "minimal"]) {
      expect(selectModelFamilyVariant(effort, "family/grok-4.7", ROWS).model).toBe(
        selectEffortVariant(
          effort,
          "grok-4.7-high",
          ROWS.map((r) => r.id),
        ).model,
      );
    }
  });
});

describe("family/<key> is refused before any spawn, never stripped or forwarded", () => {
  it.each([
    [null, "no effort was requested"],
    ["", "no effort was requested"],
    ["   ", "no effort was requested"],
  ])("effort %j → refusal", (effort, why) => {
    const error = refusal(() => selectModelFamilyVariant(effort, "family/grok-4.7", ROWS));
    expect(error.message).toContain(why);
    expect(error.message).toContain("never sent to the vendor or reduced to a bare id");
  });

  it("an unread list refuses with the reading failure; an empty one says so", () => {
    expect(
      refusal(() =>
        selectModelFamilyVariant(
          "high",
          "family/grok-4.7",
          [],
          "the account model list could not be read (timeout)",
        ),
      ).message,
    ).toContain("could not be read (timeout)");
    expect(
      refusal(() => selectModelFamilyVariant("high", "family/grok-4.7", [])).message,
    ).toContain("the account listed no models");
  });

  it("hint rows are never a resolution authority", () => {
    const hints = [
      row("grok-4.7-low", { origin: "hint" }),
      row("grok-4.7-high", { origin: "hint" }),
    ];
    refusal(() => selectModelFamilyVariant("high", "family/grok-4.7", hints));
    expect(listModelFamilies(hints)).toEqual([]);
    expect(modelFamilyListed("family/grok-4.7", hints)).toBe(false);
  });

  it.each(["family/", "family/ grok", "family/grok 4.7"])(
    "malformed selector %j → refusal",
    (s) => {
      expect(refusal(() => selectModelFamilyVariant("high", s, ROWS)).message).toContain(
        "names no family key",
      );
    },
  );

  it("an effort the shared order cannot place is refused, not adapted", () => {
    expect(
      refusal(() => selectModelFamilyVariant("turbo", "family/grok-4.7", ROWS)).message,
    ).toContain('effort "turbo" is outside the shared preference order');
  });

  it("two ids claiming the same family level are ambiguous", () => {
    const rows = [row("alpha-high-x"), row("alpha-x-high"), row("alpha-x-low")];
    // alpha-high-x → key alpha-x level high; alpha-x-high → key alpha-x level high.
    const error = refusal(() => selectModelFamilyVariant("high", "family/alpha-x", rows));
    expect(error.message).toContain("ambiguous");
    expect(error.message).toContain('"alpha-high-x" and "alpha-x-high"');
    expect(listModelFamilies(rows)).toEqual([]);
    expect(modelFamilyListed("family/alpha-x", rows)).toBe(false);
  });

  it("known unequal windows are a conflict; unknown windows are not", () => {
    const split = [
      row("grok-4.7-low", { context_window: 256_000 }),
      row("grok-4.7-high", { context_window: 500_000 }),
    ];
    expect(
      refusal(() => selectModelFamilyVariant("high", "family/grok-4.7", split)).message,
    ).toContain("disagree on the known context window");
    expect(listModelFamilies(split)).toEqual([]);
    const partial = [row("grok-4.7-low", { context_window: 256_000 }), row("grok-4.7-high")];
    expect(selectModelFamilyVariant("high", "family/grok-4.7", partial).model).toBe(
      "grok-4.7-high",
    );
  });

  it("known unequal credential routes are a conflict", () => {
    const rows = [
      row("gemini-4-neon-low", { routes: ["local_session"] }),
      row("gemini-4-neon-high", { routes: ["api_key"] }),
    ];
    expect(
      refusal(() => selectModelFamilyVariant("high", "family/gemini-4-neon", rows)).message,
    ).toContain("credential routes");
  });

  it("the last guard refuses a selector at the vendor command and passes native ids", () => {
    expect(() => assertSendableNativeModel("family/grok-4.7")).toThrow(ModelFamilyUnresolvedError);
    expect(() => assertSendableNativeModel("family/")).toThrow(ModelFamilyUnresolvedError);
    expect(() => assertSendableNativeModel("grok-4.7-high")).not.toThrow();
    expect(() => assertSendableNativeModel(null)).not.toThrow();
  });
});

describe("listModelFamilies publishes what a spawn can choose", () => {
  it("offers unambiguous families with two or more levels, ordered by key and level", () => {
    const families = listModelFamilies(ROWS);
    for (const family of families) HarnessModelFamily.parse(family);
    expect(families.map((f) => f.selector)).toEqual([
      "family/claude-opus-5-5-thinking",
      "family/gemini-4-neon",
      "family/gpt-5.3-codex",
      "family/grok-4.7",
      "family/grok-4.7-fast",
    ]);
    expect(families.find((f) => f.selector === "family/grok-4.7")).toEqual({
      selector: "family/grok-4.7",
      label: null,
      effortLevels: ["low", "medium", "high", "xhigh"],
      members: [
        { effort: "low", id: "grok-4.7-low" },
        { effort: "medium", id: "grok-4.7-medium" },
        { effort: "high", id: "grok-4.7-high" },
        { effort: "xhigh", id: "grok-4.7-xhigh" },
      ],
    });
  });

  it("derives a label only when every member label agrees without its level word", () => {
    expect(listModelFamilies(ROWS).find((f) => f.selector === "family/gemini-4-neon")?.label).toBe(
      "Gemini 4 Neon",
    );
    const mixed = [row("x-low", { label: "X (Low)" }), row("x-high", { label: "Other X (High)" })];
    expect(listModelFamilies(mixed)[0]?.label).toBeNull();
  });

  it("every published family resolves at spawn for every listed level", () => {
    for (const family of listModelFamilies(ROWS))
      for (const member of family.members) {
        expect(modelFamilyListed(family.selector, ROWS)).toBe(true);
        expect(selectModelFamilyVariant(member.effort, family.selector, ROWS).model).toBe(
          member.id,
        );
      }
  });
});

describe("one selector grammar at input, resolver and the last argv guard", () => {
  it("whitespace around family/ is ignored only in that namespace", () => {
    for (const spelled of [" family/grok-4.7", "family/grok-4.7 ", "\tfamily/grok-4.7\n"]) {
      expect(isModelFamilySelector(spelled)).toBe(true);
      expect(modelFamilySelectorKey(spelled)).toBe("grok-4.7");
      expect(selectModelFamilyVariant("low", spelled, ROWS).model).toBe("grok-4.7-low");
      // The last guard recognizes the same spelling: nothing reaches --model.
      expect(() => assertSendableNativeModel(spelled)).toThrow(ModelFamilyUnresolvedError);
    }
    // A manual native id is never trimmed or reinterpreted.
    expect(isModelFamilySelector(" grok-4.7-high")).toBe(false);
    expect(modelFamilySelectorKey(" grok-4.7-high")).toBeNull();
    expect(() => assertSendableNativeModel(" grok-4.7-high")).not.toThrow();
  });

  it("a malformed selector is refused at input on every truth source, before any lookup", () => {
    for (const malformed of ["family/", "family/a b", " family/ "]) {
      expect(isModelFamilySelector(malformed)).toBe(true);
      expect(modelFamilySelectorKey(malformed)).toBeNull();
      const detail = { familySelectors: true };
      for (const check of [
        validateModel(malformed, ["grok-4.7-low"], "api", "advisory", detail),
        validateModel(malformed, [], "manifest", "authoritative", detail),
        validateModelOnUnreadCatalog(
          malformed,
          { cause: "network" as const, httpStatus: null, detail: "offline" },
          "advisory",
          detail,
        ),
      ]) {
        expect(check.status).toBe("rejected");
        expect(check.message).toContain("names no family key");
      }
      expect(() => assertFamilyEffortPlaceable(malformed, "high")).toThrow("names no family key");
    }
    // A well-formed selector on an unread advisory catalog is still deferred, not refused.
    expect(
      validateModelOnUnreadCatalog(
        " family/grok-4.7",
        { cause: "network" as const, httpStatus: null, detail: "offline" },
        "advisory",
        {
          familySelectors: true,
        },
      ).status,
    ).toBe("ok");
  });

  it("an effort no account could place is refused before any catalog read", () => {
    expect(familyEffortRefusal(null)).toContain("no effort was requested");
    expect(familyEffortRefusal("   ")).toContain("no effort was requested");
    expect(familyEffortRefusal("turbo")).toContain("outside the shared preference order");
    expect(familyEffortRefusal(" high ")).toBeNull();
    expect(() => assertFamilyEffortPlaceable("family/grok-4.7", "  ")).toThrow(
      ModelFamilyUnresolvedError,
    );
    expect(() => assertFamilyEffortPlaceable("family/grok-4.7", "high")).not.toThrow();
    // A padded level word places as its word.
    expect(selectModelFamilyVariant(" low ", "family/grok-4.7", ROWS).model).toBe("grok-4.7-low");
  });

  it("member metadata is compared as (id, value) pairs: an id may contain '='", () => {
    const same = [
      row("vendor=x-low", { context_window: 128_000 }),
      row("vendor=x-high", { context_window: 128_000 }),
    ];
    // The earlier "id=value" string split read "x-low=128000" vs "x-high=128000" as a conflict.
    expect(selectModelFamilyVariant("high", "family/vendor=x", same).model).toBe("vendor=x-high");
    expect(listModelFamilies(same)).toHaveLength(1);
    const split = [
      row("vendor=x-low", { context_window: 128_000 }),
      row("vendor=x-high", { context_window: 256_000 }),
    ];
    const error = refusal(() => selectModelFamilyVariant("high", "family/vendor=x", split));
    expect(error.message).toContain("vendor=x-low=128000; vendor=x-high=256000");
  });
});
