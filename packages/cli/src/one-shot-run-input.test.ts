import { describe, expect, it, vi } from "vitest";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
import { ControlRunStartRequest } from "@claudexor/schema";
import { oneShotRunInput } from "./one-shot-run-input.js";

// The first link of the exact mode's path: the orchestrator carries
// RunInput.reasoningMode into the harness spec (reasoning-mode-routing.test.ts),
// and the codex adapter proves it on its serving app-server
// (app-server-persistent.test.ts).
const strictRoute = {
  prompt: "work",
  mode: "ask",
  harnesses: ["codex"],
  primaryHarness: "codex",
  model: "model-a",
  strictModel: true,
} as const;

describe("oneShotRunInput", () => {
  it("carries a strict route's exact reasoning mode, and none without one", () => {
    const exact = oneShotRunInput(
      ControlRunStartRequest.parse({ ...strictRoute, reasoningMode: "persistent" }),
    );
    expect(exact).toMatchObject({
      harnesses: ["codex"],
      primaryHarness: "codex",
      model: "model-a",
      strictModel: true,
      reasoningMode: "persistent",
    });
    expect(exact.effort).toBeUndefined();
    expect(
      oneShotRunInput(ControlRunStartRequest.parse(strictRoute)).reasoningMode,
    ).toBeUndefined();
  });
});
