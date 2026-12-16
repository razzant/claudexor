import { describe, expect, it } from "vitest";
import {
  parseProtectedPathApprovalFlags,
  parseReviewerEffortFlags,
  parseReviewerModelFlags,
  parseReviewerPanelFlags,
  parseReviewFlags,
  parseTestCommandFlags,
} from "./run-options.js";

describe("run option parsing", () => {
  it("preserves explicit review false and best-of intent independently of width", () => {
    expect(parseReviewFlags([], [])).toBeUndefined();
    expect(parseReviewFlags([true], [])).toBe(true);
    expect(parseReviewFlags(["false"], [])).toBe(false);
    expect(parseReviewFlags([], [true])).toBe(false);
    expect(parseReviewFlags([], ["false"])).toBe(true);
    expect(parseReviewFlags([], [], true)).toBe(true);
    expect(() => parseReviewFlags([], [true], true)).toThrow(/Best-of includes review/);
    expect(() => parseReviewFlags([true], [true])).toThrow(/cannot be combined/);
    expect(() => parseReviewFlags(["yes"], [])).toThrow(/only true or false/);
  });

  it("aggregates repeated protected-path approval flags", () => {
    expect(
      parseProtectedPathApprovalFlags(["packages/**/*.test.ts", "apps/macos/**,docs/**"]),
    ).toEqual([
      { path: "packages/**/*.test.ts", reason: "explicit CLI --allow-protected-path" },
      { path: "apps/macos/**", reason: "explicit CLI --allow-protected-path" },
      { path: "docs/**", reason: "explicit CLI --allow-protected-path" },
    ]);
  });

  it("fails loudly when protected-path approval is provided without a value", () => {
    expect(() => parseProtectedPathApprovalFlags([true])).toThrow(
      /invalid --allow-protected-path value/,
    );
  });

  it("fails loudly on empty comma-separated protected-path approval entries", () => {
    expect(() => parseProtectedPathApprovalFlags(["packages/**,"])).toThrow(
      /empty comma-separated entry/,
    );
    expect(() => parseProtectedPathApprovalFlags(["packages/**,,docs/**"])).toThrow(
      /empty comma-separated entry/,
    );
  });

  it("parses repeated JSON argv deterministic test commands", () => {
    expect(parseTestCommandFlags(['["pnpm","build"]', '["pnpm","test"]', "true"])).toEqual([
      { program: "pnpm", args: ["build"], envAllowlist: [] },
      { program: "pnpm", args: ["test"], envAllowlist: [] },
      { program: "true", args: [], envAllowlist: [] },
    ]);
  });

  it("fails loudly on implicit shell syntax", () => {
    expect(() => parseTestCommandFlags(["pnpm test"])).toThrow(/implicit shell syntax/);
    expect(() => parseTestCommandFlags(["pnpm test;;pnpm build"])).toThrow(/implicit shell syntax/);
    expect(() => parseTestCommandFlags(["true;;false"])).toThrow(/implicit shell syntax/);
    expect(() => parseTestCommandFlags(["[]"])).toThrow(/non-empty JSON/);
  });

  it("aggregates repeated reviewer-panel flags in order", () => {
    expect(
      parseReviewerPanelFlags([
        "claude=claude-opus-4-8:max,cursor=gemini-3.1-pro,cursor=gemini-3.5-flash,cursor=gpt-5.5-extra-high",
      ]),
    ).toEqual([
      { harness: "claude", model: "claude-opus-4-8", effort: "max" },
      { harness: "cursor", model: "gemini-3.1-pro" },
      { harness: "cursor", model: "gemini-3.5-flash" },
      { harness: "cursor", model: "gpt-5.5-extra-high" },
    ]);
    expect(
      parseReviewerPanelFlags([
        "claude=claude-opus-4-8:max",
        "cursor=gemini-3.1-pro,cursor=gpt-5.5-extra-high",
      ]),
    ).toEqual([
      { harness: "claude", model: "claude-opus-4-8", effort: "max" },
      { harness: "cursor", model: "gemini-3.1-pro" },
      { harness: "cursor", model: "gpt-5.5-extra-high" },
    ]);
  });

  it("fails loudly when reviewer-panel is provided without a value", () => {
    expect(() => parseReviewerPanelFlags([true])).toThrow(/invalid --reviewer-panel value/);
  });

  it("accepts a structured pinned panel and rejects mixed spellings", () => {
    expect(
      parseReviewerPanelFlags(
        [],
        ['[{"harness":"claude","model":"opus","credentialProfileId":"review-a"}]'],
      ),
    ).toEqual([{ harness: "claude", model: "opus", credentialProfileId: "review-a" }]);
    expect(
      parseReviewerPanelFlags(
        [],
        [
          '[{"harness":"cursor","model":"grok-4.6","credentialProfileId":"review-cursor"},{"harness":"claude","effort":"high"}]',
        ],
      ),
    ).toEqual([
      { harness: "cursor", model: "grok-4.6", credentialProfileId: "review-cursor" },
      { harness: "claude", effort: "high" },
    ]);
    expect(() => parseReviewerPanelFlags([], ["not-json"])).toThrow(/expected a JSON array/);
    expect(() => parseReviewerPanelFlags([], ["[]"])).toThrow(/at least one reviewer/);
    expect(() => parseReviewerPanelFlags(["claude"], ['[{"harness":"cursor"}]'])).toThrow(
      /cannot be used together/,
    );
    expect(() => parseReviewerPanelFlags([], [true])).toThrow(
      /invalid --reviewer-panel-json value/,
    );
  });

  it("parses omitted, comma-separated and repeated reviewer overrides", () => {
    expect(parseReviewerModelFlags([])).toBeUndefined();
    expect(parseReviewerModelFlags(["openai=gpt-4o-mini,anthropic=claude-haiku"])).toEqual({
      openai: "gpt-4o-mini",
      anthropic: "claude-haiku",
    });
    expect(parseReviewerEffortFlags(["openai=xhigh,anthropic=high"])).toEqual({
      openai: "xhigh",
      anthropic: "high",
    });
    expect(parseReviewerModelFlags(["openai=gpt-4o", "anthropic=claude-haiku"])).toEqual({
      openai: "gpt-4o",
      anthropic: "claude-haiku",
    });
    expect(parseReviewerEffortFlags(["openai=xhigh", "anthropic=max"])).toEqual({
      openai: "xhigh",
      anthropic: "max",
    });
  });

  it("fails loudly when reviewer model or effort is provided without a value", () => {
    expect(() => parseReviewerModelFlags([true])).toThrow(/invalid --reviewer-model value/);
    expect(() => parseReviewerEffortFlags([true])).toThrow(/invalid --reviewer-effort value/);
  });
});
