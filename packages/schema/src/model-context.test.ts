import { describe, expect, it } from "vitest";
import {
  isModelContextNativeId,
  isModelContextSelectorForHarness,
  parseModelContextSelector,
  parseModelContextSelectorForHarness,
} from "./model-context.js";
import { quotaSnapshotAvailability, withQuotaAvailability } from "./quota-availability.js";
import type { QuotaSnapshot } from "./quota.js";

const SELECTOR = "context/1m/gemini-4-neon-xhigh";
const NATIVE = "gemini-4-neon[context=1m,reasoning_effort=xhigh]";
const MALFORMED = "context/1m/gemini 4 neon-xhigh";

it("recognizes only the exact native expansions of the selector codec", () => {
  for (const selector of [SELECTOR, "context/300k/gemini-4-neon-low", "context/2m/future-max"])
    expect(isModelContextNativeId(parseModelContextSelector(selector)?.nativeId)).toBe(true);
  for (const model of [
    SELECTOR,
    "gemini-4-neon-xhigh",
    "gemini-4-neon[reasoning_effort=xhigh,context=1m]",
    "gemini-4-neon[context=1m,reasoning_effort=vendor-only]",
    "gemini-4-neon-high[context=1m,reasoning_effort=xhigh]",
    "gemini-4-neon[context=1M,reasoning_effort=xhigh]",
    "gemini-4-neon[context=1m,reasoning_effort=xhigh,extra=1]",
    ` ${NATIVE}`,
    `${NATIVE}\n`,
    `${NATIVE}-fast`,
    null,
  ])
    expect(isModelContextNativeId(model)).toBe(false);
});

describe("a context selector read without an adapter", () => {
  it("is one only on the harness that expands it; elsewhere it is a manual id", () => {
    expect(isModelContextSelectorForHarness("cursor", SELECTOR)).toBe(true);
    expect(parseModelContextSelectorForHarness("cursor", ` ${SELECTOR} `)?.nativeId).toBe(NATIVE);
    // A malformed one stays in the namespace there, to be refused, never sent.
    expect(isModelContextSelectorForHarness("cursor", MALFORMED)).toBe(true);
    expect(parseModelContextSelectorForHarness("cursor", MALFORMED)).toBeNull();
    for (const harness of ["codex", "claude", "agy", "fake-success"]) {
      expect(isModelContextSelectorForHarness(harness, SELECTOR)).toBe(false);
      expect(parseModelContextSelectorForHarness(harness, SELECTOR)).toBeNull();
    }
    for (const model of ["gemini-4-neon-xhigh", NATIVE, "family/gemini-4-neon", "", null]) {
      expect(isModelContextSelectorForHarness("cursor", model)).toBe(false);
      expect(parseModelContextSelectorForHarness("cursor", model)).toBeNull();
    }
  });
});

/** A live reactive Cursor cooldown on exactly `model` (the id a run sent). */
const cooling = (model: string, harness = "cursor"): QuotaSnapshot => ({
  subject: {
    harness,
    credential_route: "vendor_native",
    plan_label: null,
    subject_id: null,
  },
  source: "cursor_rate_limit",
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

describe("the quota projection judges a context selector by the id it sends", () => {
  it("cools the selector whose expansion the vendor limited, as the router does", () => {
    const spent = cooling(NATIVE);
    expect(quotaSnapshotAvailability(spent, { model: SELECTOR }).state).toBe("cooldown");
    expect(quotaSnapshotAvailability(spent, { model: ` ${SELECTOR} ` }).state).toBe("cooldown");
    // The native id itself is judged as before.
    expect(quotaSnapshotAvailability(spent, { model: NATIVE }).state).toBe("cooldown");
    // The /v2/quota and Accounts boundary reads the same verdict.
    const response = withQuotaAvailability(
      { snapshots: [spent], absences: [], refreshed_at: null },
      { model: SELECTOR },
    );
    expect(response.snapshots[0]?.availability?.state).toBe("cooldown");
  });

  it("keeps every other window and reader where it was", () => {
    // The same level without that context, another context or level: not this send.
    for (const window of [
      "gemini-4-neon-xhigh",
      "gemini-4-neon[context=300k,reasoning_effort=xhigh]",
    ])
      expect(quotaSnapshotAvailability(cooling(window), { model: SELECTOR }).state).toBe(
        "available",
      );
    // Without the subject (a caller that names only the windows) the string is
    // judged as given, exactly as before.
    const { constraints, source } = cooling(NATIVE);
    expect(quotaSnapshotAvailability({ constraints, source }, { model: SELECTOR }).state).toBe(
      "available",
    );
    // On a harness that sends the string as a manual id, only that id is held.
    expect(quotaSnapshotAvailability(cooling(NATIVE, "codex"), { model: SELECTOR }).state).toBe(
      "available",
    );
    expect(quotaSnapshotAvailability(cooling(SELECTOR, "codex"), { model: SELECTOR }).state).toBe(
      "cooldown",
    );
    // A malformed selector sends nothing, so no expansion's window holds it.
    expect(quotaSnapshotAvailability(cooling(NATIVE), { model: MALFORMED }).state).toBe(
      "available",
    );
  });
});
