import { describe, expect, it } from "vitest";
import {
  parseReviewerEffortMap,
  parseReviewerModelMap,
  parseReviewerPanel,
} from "./reviewer-options.js";

/**
 * Parse-time disambiguation set: what the harnesses ADVERTISE (in production
 * the snapshot union from run-options). There is no rank table — membership in
 * this set is the only thing that decides whether a `:token` is an effort.
 */
const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);

describe("reviewer option parsing", () => {
  it("rejects unknown reviewer effort provider keys", () => {
    expect(() => parseReviewerEffortMap("banana=max")).toThrow(
      /invalid reviewer provider 'banana'/,
    );
  });

  it("fails loudly on malformed reviewer-effort pairs", () => {
    expect(() => parseReviewerEffortMap("openai=")).toThrow(/invalid --reviewer-effort entry/);
    expect(() => parseReviewerEffortMap("gpt-5.5")).toThrow(/invalid --reviewer-effort entry/);
    expect(() => parseReviewerEffortMap("openai=max=ignored")).toThrow(
      /invalid --reviewer-effort entry/,
    );
  });

  it("fails loudly on empty reviewer-effort comma entries", () => {
    expect(() => parseReviewerEffortMap(",openai=max")).toThrow(/empty comma-separated entry/);
    expect(() => parseReviewerEffortMap("openai=max,,anthropic=high")).toThrow(
      /empty comma-separated entry/,
    );
    expect(() => parseReviewerEffortMap("openai=max,")).toThrow(/empty comma-separated entry/);
  });

  it("fails loudly on a malformed reviewer-model pair instead of silently dropping it", () => {
    expect(() => parseReviewerModelMap("openai=")).toThrow(/invalid --reviewer-model entry/);
    expect(() => parseReviewerModelMap("gpt-4o-mini")).toThrow(/invalid --reviewer-model entry/);
    expect(() => parseReviewerModelMap("banana=some-model")).toThrow(
      /invalid reviewer provider 'banana'/,
    );
  });

  it("fails loudly on empty reviewer-model comma entries", () => {
    expect(() => parseReviewerModelMap(",openai=gpt-5.5")).toThrow(/empty comma-separated entry/);
    expect(() => parseReviewerModelMap("openai=gpt-5.5,,anthropic=claude")).toThrow(
      /empty comma-separated entry/,
    );
    expect(() => parseReviewerModelMap("openai=gpt-5.5,")).toThrow(/empty comma-separated entry/);
  });

  it("preserves a model id that itself contains '='", () => {
    expect(parseReviewerModelMap("openai=org/model=v2")).toEqual({ openai: "org/model=v2" });
  });

  it("allows harness-only reviewer panel entries for default reviewer models", () => {
    expect(parseReviewerPanel("claude,cursor=gpt-5.5", EFFORTS)).toEqual([
      { harness: "claude" },
      { harness: "cursor", model: "gpt-5.5" },
    ]);
  });

  it("allows reviewer effort without an explicit model using harness-only spelling", () => {
    expect(parseReviewerPanel("claude:max,cursor:xhigh,cursor=gemini-3.1-pro", EFFORTS)).toEqual([
      { harness: "claude", effort: "max" },
      { harness: "cursor", effort: "xhigh" },
      { harness: "cursor", model: "gemini-3.1-pro" },
    ]);
  });

  it("keeps colons inside model ids unless the suffix is a valid effort", () => {
    expect(parseReviewerPanel("cursor=org:model:v2,claude=vendor:opus:max", EFFORTS)).toEqual([
      { harness: "cursor", model: "org:model:v2" },
      { harness: "claude", model: "vendor:opus", effort: "max" },
    ]);
  });

  it("fails loudly on malformed explicit reviewer panel entries", () => {
    expect(() => parseReviewerPanel(" , ", EFFORTS)).toThrow(/empty entries are not allowed/);
    expect(() => parseReviewerPanel("claude,,cursor=gpt-5.5", EFFORTS)).toThrow(
      /empty entries are not allowed/,
    );
    expect(() => parseReviewerPanel("claude,cursor=gpt-5.5,", EFFORTS)).toThrow(
      /empty entries are not allowed/,
    );
    expect(() => parseReviewerPanel("=gpt-5.5", EFFORTS)).toThrow(/invalid --reviewer-panel entry/);
    expect(() => parseReviewerPanel("cursor=", EFFORTS)).toThrow(/missing model after '='/);
    expect(() => parseReviewerPanel("cursor=:max", EFFORTS)).toThrow(/missing model after '='/);
    expect(() => parseReviewerPanel("claude:turbo", EFFORTS)).toThrow(
      /expected harness\[:effort\]/,
    );
  });

  it("splits a NEW advertised vendor level ('hyper') once the set carries it — no code change", () => {
    // Generalization proof for the parse layer: disambiguation is membership in
    // the advertised set, so the day a vendor ships `hyper` the same spelling
    // starts working with an updated snapshot and nothing else.
    const withHyper = new Set([...EFFORTS, "hyper"]);
    expect(parseReviewerPanel("codex=gpt-9:hyper", EFFORTS)).toEqual([
      { harness: "codex", model: "gpt-9:hyper" },
    ]);
    expect(parseReviewerPanel("codex=gpt-9:hyper", withHyper)).toEqual([
      { harness: "codex", model: "gpt-9", effort: "hyper" },
    ]);
  });
});
