import { describe, expect, it } from "vitest";
import { unrenderedResultNotice } from "./resultNotice.js";
import { resultSummaryLines } from "./secretDiff.js";

const result = {
  schema: "git_objects/v1" as const,
  object_format: "sha1" as const,
  base_tree: "1".repeat(40),
  candidate_tree: "2".repeat(40),
  base_commit: null,
  store_boundary_commit: null,
  digest: `sha256:${"a".repeat(64)}`,
};
const view = (reason: "exceeds_view_limit" | "render_failed") => ({
  reason,
  limitBytes: 100,
  estimatedBytes: 10,
});

describe("what a result with no patch view says about why", () => {
  it("is too large only when it exceeded the limit", () => {
    const run = { attemptId: "a01", result, patchViewUnavailable: view("exceeds_view_limit") };
    expect(unrenderedResultNotice(run)).toContain("too large to render as one patch");
    expect(resultSummaryLines(run)).toContain("too large to show as one patch");
  });

  it("failed to render when that is what happened, and stays exact and deliverable", () => {
    const run = { attemptId: "a01", result, patchViewUnavailable: view("render_failed") };
    const notice = unrenderedResultNotice(run);
    expect(notice).toContain("could not be rendered");
    expect(notice).not.toContain("too large");
    const summary = resultSummaryLines(run);
    expect(summary).toContain("its patch view could not be rendered");
    expect(summary).not.toContain("too large");
    expect(summary).toContain(
      "Verification, Apply and Revert use the saved objects when available.",
    );
  });
});
