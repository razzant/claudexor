import { describe, expect, it } from "vitest";
import { AnswerAssembly } from "@claudexor/core";
import { refusedBeforeOwnWork } from "./rotation-predicate.js";
import type { ContinuedTry } from "./inrun-continuity-carrier.js";
import type { TransientFailureObservation } from "./transientClassify.js";

const exit: TransientFailureObservation = {
  kind: "unknown",
  category: "unknown_harness_error",
  retryable: false,
  retryDelayMs: null,
  httpStatus: null,
  signal: null,
  adapterCode: null,
};
const held: TransientFailureObservation = {
  ...exit,
  category: "capability_refused",
  entitlementDenied: true,
};
const hop: ContinuedTry = {
  carrier: "native_moved",
  cause: "vendor_limit",
  fromProfileId: "a",
  toProfileId: "b",
  memory: "full",
  inputDelivery: "confirmed",
  summarized: false,
};
const quiet = { sawAgentProgress: false, fileChanges: 0, sawSessionStart: true };
const facts = (over: Partial<Parameters<typeof refusedBeforeOwnWork>[0]> = {}) => ({
  newTransients: [held, exit],
  markers: quiet,
  answer: new AnswerAssembly(),
  harnessErrored: true,
  ...over,
});

describe("refusedBeforeOwnWork", () => {
  it.each<[string, Parameters<typeof refusedBeforeOwnWork>]>([
    ["the attempt's first try or a fresh replay", [facts(), null, undefined]],
    [
      "a successor's or later attempt's first try",
      [facts(), { ...hop, from: { runId: "run-1", attemptId: "a01" } }, undefined],
    ],
    ["no typed refusal (an untyped exit)", [facts({ newTransients: [exit] }), hop, undefined]],
    ["a disclosed file change", [facts({ markers: { ...quiet, fileChanges: 1 } }), hop, undefined]],
    ["an unknown tree after the try", [facts({ workspaceIdentity: null }), hop, "tree-1"]],
    ["an unknown tree before the try", [facts({ workspaceIdentity: "tree-1" }), hop, null]],
    ["a tree with no earlier capture", [facts({ workspaceIdentity: "tree-1" }), hop, undefined]],
  ])("never holds for %s", (_name, args) => {
    expect(refusedBeforeOwnWork(...args)).toBe(false);
  });
});
