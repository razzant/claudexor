import { expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { newId } from "@claudexor/util";
import { CatalogInputLimit } from "@claudexor/schema";
import {
  catalogInputLimits,
  promptWithPointers,
  threadContextPointer,
  threadContinuity,
  turnPrompt,
} from "./prompt-framing.js";
import {
  buildContinuation,
  planContinuation,
  summaryKey,
  TOTAL_BUDGET_BYTES,
  type ContinuityRequest,
} from "./continuity.js";

it("uses actual runtime path and id producers for ordinary thread ASK framing, without creating a run", () => {
  const root = join(process.env.CLAUDEXOR_CONFIG_DIR!, "配置😀");
  process.env.CLAUDEXOR_CONFIG_DIR = root;
  const native = {
    scope: "turn_text",
    unit: "unicode_scalars",
    limit: 1048576,
    source: "fixture.rpc",
    verified_against: "fixture1",
  } as const;
  const observed = CatalogInputLimit.parse(catalogInputLimits([native])[0]);
  const paths = new ArtifactStore("/some/other/project").runPaths(newId("run"));
  const pointer = threadContextPointer(join(paths.contextDir, "THREAD.md"));
  const budget = observed.askPromptBudget!;
  expect(budget.shape).toBe("ordinary_initial_attempt");
  expect(budget.engineOverheadMax).toBe(Array.from(promptWithPointers("😀", pointer)).length - 1);
  const fits = "界".repeat(native.limit - budget.engineOverheadMax);
  expect(Array.from(promptWithPointers(fits, pointer))).toHaveLength(native.limit);
  expect(Array.from(promptWithPointers(fits + "😀", pointer))).toHaveLength(native.limit + 1);
  expect(promptWithPointers("tiny", null)).toBe("tiny");
  expect(existsSync(root)).toBe(false);
  expect(observed).toMatchObject(native);
});

it("gives a route whose process reads no path the thread packet before the named question, every other route its file after it", () => {
  const packet = "## Turn 1\n**The user asked:** what plays at the cut?\n";
  const inline = threadContinuity("/run/context/THREAD.md", packet, {
    implementationTransport: "git_patch_envelope",
  });
  const prompt = turnPrompt(inline, "and after it?", "continuation pointer");
  expect(prompt).toContain(packet.trim());
  expect(prompt.indexOf(packet.trim())).toBeLessThan(prompt.indexOf("and after it?"));
  expect(prompt).toMatch(
    /## The question to answer now\n\nand after it\?\n\ncontinuation pointer$/,
  );
  expect(prompt).toContain("Files attached to earlier turns are not attached again");
  expect(prompt).not.toContain("THREAD.md");
  for (const route of [{ implementationTransport: "workspace" }, undefined]) {
    const file = threadContinuity("/run/context/THREAD.md", packet, route);
    expect(turnPrompt(file, "and after it?")).toBe(
      "and after it?\n\nEarlier conversation context for this thread is at: /run/context/THREAD.md — read it before answering. Files attached to earlier turns are not attached again; only this text record of those turns is.",
    );
  }
});

it("leads a raw API question with the bounded copy of a summarized thread of failed turns, the question whole and last", () => {
  const request: ContinuityRequest = {
    lane: { harness: "raw-api", profileId: null },
    priorTurns: Array.from({ length: 120 }, (_, i) => ({
      id: `t${i + 1}`,
      prompt: `${i + 1} ${"q".repeat(200)}`,
      outputText: `${i + 1} ${"o".repeat(200)}`,
      noFinalAnswer: "ended" as const,
    })),
    laneCheckpointTurnId: null,
    nativeResumeAvailable: false,
    priorHeadLane: null,
    activePlan: null,
    anchor: null,
  };
  const key = summaryKey(planContinuation(request).collapsedPrefix);
  const r = buildContinuation({ ...request, cachedSummary: { key, text: "SUMMARY." } });
  const raw = { implementationTransport: "git_patch_envelope" };
  const question = `${"Ж".repeat(20_000)} QUESTION-END`;
  const prompt = turnPrompt(threadContinuity("/run/THREAD.md", r.inlineMarkdown!, raw), question);
  expect(prompt.endsWith(`\n\n## The question to answer now\n\n${question}`)).toBe(true);
  expect(prompt.split("## The question to answer now")).toHaveLength(2);
  const lead = prompt.slice(0, -question.length);
  expect(lead).toContain(r.inlineMarkdown!.trim());
  expect(lead).toContain("older turns without a final answer");
  expect(lead).not.toContain("**The assistant answered:**");
  expect(Buffer.byteLength(lead, "utf8")).toBeLessThan(TOTAL_BUDGET_BYTES + 2 * 1024);
  expect(Buffer.byteLength(r.packetMarkdown!, "utf8")).toBeGreaterThan(2 * TOTAL_BUDGET_BYTES);
});
