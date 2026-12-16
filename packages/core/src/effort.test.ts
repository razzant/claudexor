import { describe, expect, it } from "vitest";
import { mergeEffortLadders } from "@claudexor/schema";
import { effortRankLadder, normalizeEffort, resolveEffort } from "./effort.js";

/**
 * There is NO static rank table: rank is a level's position in the ladder the
 * VENDOR advertised. `advertised` is what the resolved target accepts;
 * `ladder` (optional) is the harness's merged vendor order, which is what lets
 * a sibling model's level clamp onto this model's ceiling.
 */
describe("normalizeEffort against vendor-ordered ladders", () => {
  it("passes an exactly-supported level through unchanged", () => {
    expect(normalizeEffort("high", ["low", "medium", "high"])).toBe("high");
    expect(normalizeEffort("low", ["low", "medium", "high"])).toBe("low");
  });

  it("clamps a too-strong request DOWN inside the merged vendor order", () => {
    const MERGED = ["low", "medium", "high", "xhigh", "max", "ultra"];
    // ultra on a model that stops at xhigh -> xhigh, because the merged codex
    // ladder places ultra above it (the codex ultra->xhigh behavior).
    expect(normalizeEffort("ultra", ["low", "medium", "high", "xhigh"], MERGED)).toBe("xhigh");
    expect(normalizeEffort("max", ["low", "medium", "high", "xhigh"], MERGED)).toBe("xhigh");
  });

  it("clamps a too-weak request UP to the weakest supported level", () => {
    const MERGED = ["low", "medium", "high", "xhigh"];
    expect(normalizeEffort("low", ["high", "xhigh"], MERGED)).toBe("high");
    expect(resolveEffort("none", ["high", "max"], ["none", "low", "high", "max"])).toMatchObject({
      status: "ok",
      effort: "high",
      clamped: true,
      placedBy: "vendor",
    });
    expect(resolveEffort("none", ["high", "unranked"], ["none", "low", "high"]).status).toBe(
      "rejected",
    );
  });

  it("resolves an interior gap downward inside the vendor order", () => {
    const MERGED = ["low", "medium", "high", "xhigh", "max"];
    // medium is equidistant from low and high in the merged order -> the lower wins.
    expect(normalizeEffort("medium", ["low", "high"], MERGED)).toBe("low");
    // xhigh between high and max is a tie -> high (cheaper).
    expect(normalizeEffort("xhigh", ["high", "max"], MERGED)).toBe("high");
    // Even when max is nearer, the lower supported level wins.
    expect(resolveEffort("xhigh", ["low", "max"], MERGED)).toMatchObject({
      status: "ok",
      effort: "low",
      clamped: true,
      placedBy: "vendor",
    });
  });

  it("returns null when effort is not a tunable surface (empty supported)", () => {
    expect(normalizeEffort("high", [])).toBeNull();
    expect(normalizeEffort("max", [])).toBeNull();
  });

  it("distinguishes an omitted effort from the explicit level none", () => {
    for (const effort of [null, "none"]) {
      expect(resolveEffort(effort, ["none", "high"])).toMatchObject({
        status: "ok",
        effort,
        clamped: false,
        placedBy: null,
      });
    }
    expect(normalizeEffort(null, ["low", "medium", "high"])).toBeNull();
    expect(normalizeEffort(undefined, ["low", "medium", "high"])).toBeNull();
  });
});

describe("merged-order derivation from vendor lists", () => {
  it("merges subset/prefix lists into the longest vendor ladder", () => {
    const merged = mergeEffortLadders([
      ["low", "medium", "high", "xhigh"],
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      ["low", "medium", "high"],
    ]);
    expect(merged.consistent).toBe(true);
    expect(merged.order).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  });

  it("a brand-new vendor level ('hyper') sorts by its VENDOR position, not a table", () => {
    // The generalization proof: no code here knows `hyper`, yet it lands where
    // the vendor put it — between xhigh and max — because position in the
    // advertised list IS the rank.
    const merged = mergeEffortLadders([
      ["low", "medium", "high", "xhigh", "max", "ultra"],
      ["low", "medium", "high", "xhigh", "hyper", "max"],
    ]);
    expect(merged.consistent).toBe(true);
    expect(merged.order).toEqual(["low", "medium", "high", "xhigh", "hyper", "max", "ultra"]);
    // ...and it passes through verbatim where advertised, and hosts clamps.
    expect(normalizeEffort("hyper", ["low", "xhigh", "hyper", "max"], merged.order)).toBe("hyper");
    expect(normalizeEffort("hyper", ["low", "medium", "high", "xhigh"], merged.order)).toBe(
      "xhigh",
    );
  });

  it("flags genuinely contradictory vendor orders instead of inventing one", () => {
    const merged = mergeEffortLadders([
      ["low", "high"],
      ["high", "low"],
    ]);
    expect(merged.consistent).toBe(false);
    // First-seen fallback is a display set only; clamping against it is the
    // caller's responsibility to REFUSE (pass advertised as its own ladder).
    expect(merged.order).toEqual(["low", "high"]);
  });

  it("merges the empty and trivial cases without noise", () => {
    expect(mergeEffortLadders([])).toEqual({ order: [], unconstrained: [], consistent: true });
    // A lone single-level list carries NO ordering constraint: the level is
    // advertised but unrankable, so it lands in `unconstrained`, not `order`.
    expect(mergeEffortLadders([[], ["low"]])).toEqual({
      order: [],
      unconstrained: ["low"],
      consistent: true,
    });
  });

  it("an unconstrained level's position is UNKNOWN, not maximal (the exact reported case)", () => {
    // A plain topological tail used to park `medium` AFTER `high`, silently
    // making the unconstrained level the strongest rank of the merge. The
    // honest semantics: `medium` stays advertised (membership, pickers) but is
    // EXCLUDED from the rank order, so clamping to or from it refuses with
    // disclosure — exactly like the inconsistent-orders case.
    const merged = mergeEffortLadders([["low", "high"], ["medium"]]);
    expect(merged).toEqual({
      order: ["low", "high"],
      unconstrained: ["medium"],
      consistent: true,
    });
    // Clamping FROM medium: the rank order cannot place it -> refuse, no guess.
    expect(normalizeEffort("medium", ["low", "high"], merged.order)).toBeNull();
    expect(resolveEffort("medium", ["low", "high"], merged.order).status).toBe("rejected");
    // Clamping TO medium: it is not rankable, so it can never host a clamp...
    expect(normalizeEffort("high", ["medium"], merged.order)).toBeNull();
    // ...but exact advertised membership still passes through verbatim.
    expect(normalizeEffort("medium", ["medium"], merged.order)).toBe("medium");
  });
});

describe("open vocabulary: levels no ladder places", () => {
  it("passes an ADVERTISED but never-seen vendor level through untouched", () => {
    // The whole point of the design: codex types ReasoningEffort as any non-empty
    // advertised string, so a level newer than this repo must work with NO code
    // change here. It must not be clamped to a neighbour we merely guessed at.
    const FUTURE = ["low", "medium", "high", "hyper"] as const;
    expect(normalizeEffort("hyper", FUTURE)).toBe("hyper");
    for (const [effort, advertised] of [
      ["hyper", FUTURE],
      ["future", ["future"]],
    ] as const) {
      expect(resolveEffort(effort, advertised)).toMatchObject({
        status: "ok",
        effort,
        clamped: false,
        placedBy: null,
      });
    }
  });

  it("REFUSES a level the ladder cannot place, naming what IS advertised", () => {
    const CODEX_54 = ["low", "medium", "high", "xhigh"] as const;
    const check = resolveEffort("turbo", CODEX_54);
    expect(check.status).toBe("rejected");
    if (check.status !== "rejected") throw new Error("expected a rejection");
    expect(check.message).toContain("turbo");
    expect(check.message).toContain("(advertised: low, medium, high, xhigh)");
    expect(normalizeEffort("turbo", ["low", "medium", "high"])).toBeNull();
  });

  it("refuses to clamp when the ladder places the request but none of the advertised levels", () => {
    // Defensive shape: a ladder that knows the request but not the targets has
    // no honest landing spot either.
    const check = resolveEffort("high", ["hyper", "turbo"], ["low", "high"]);
    expect(check.status).toBe("rejected");
  });
});

it("does not turn display tie-breaking between unrelated ladders into effort ranks", () => {
  const ladder = effortRankLadder([
    ["low", "high"],
    ["mild", "strong"],
  ]);
  expect(resolveEffort("strong", ["low", "high"], ladder).status).toBe("rejected");
  expect(resolveEffort("strong", ["strong"], ladder)).toMatchObject({
    status: "ok",
    effort: "strong",
    clamped: false,
  });
});
