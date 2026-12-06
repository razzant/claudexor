/**
 * A summary pass after a configured model fallback sends the CURRENT attempt's
 * model, never the member an earlier routing-time receipt chose. Composed from
 * the real seams an attempt passes through (routeSpecKnobs → the captured
 * processing → continuitySummaryModel → resolveContinuitySummary) and the real
 * Cursor adapter; only cursor-agent's process is scripted, and its `--model`
 * argument is what the vendor would have received.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  prepareHarnessProcessing,
  runCliHarness,
  type CliRunLoopOptions,
  type HarnessAdapter,
} from "@claudexor/core";
import { CredentialProfile, HarnessModel, type ActiveTaskContract } from "@claudexor/schema";
import type { ContinuityRequest } from "./continuity.js";
import { createCursorAdapter } from "../../harness-cursor/src/index.js";
import { routeSpecKnobs } from "./route-spec-knobs.js";
import { continuitySummaryModel, resolveContinuitySummary } from "./continuity-facts.js";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const CATALOG = ["grok-4.7-low", "grok-4.7-low-fast", "grok-4.7-high", "grok-4.7-high-fast"].map(
  (id) => HarnessModel.parse({ id, label: id }),
);

function cursorLane() {
  const argv: string[][] = [];
  const spawn: NonNullable<CliRunLoopOptions["spawn"]> = async function* (_bin, args) {
    argv.push(args);
    const frames = [
      { type: "system", subtype: "init", chatId: "chat-1" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "S" }] } },
      { type: "result", subtype: "success", is_error: false, result: "S" },
    ];
    for (const frame of frames) yield { type: "stdout", line: JSON.stringify(frame) };
    yield { type: "exit", code: 0, signal: null };
  };
  const adapter = createCursorAdapter({
    detectVersion: async () => "cursor-fixture",
    nativeAuthOk: async () => ({ kind: "authenticated" }),
    cursorApiKey: () => null,
    smokeIsolatedApiKey: async () => ({ ok: false, detail: "not needed" }),
    listCursorModels: async () => CATALOG,
    runCliHarness: (opts) => runCliHarness({ ...opts, spawn }),
  });
  return { adapter, argv };
}

const filler = "f".repeat(5 * 1024);
const continuity = (): ContinuityRequest => ({
  lane: { harness: "cursor", profileId: null },
  priorTurns: ["t1", "t2", "t3", "t4"].map((id) => ({ id, prompt: filler, outputText: filler })),
  laneCheckpointTurnId: null,
  nativeResumeAvailable: false,
  priorHeadLane: { harness: "lane-a", profileId: null },
  activePlan: null,
  anchor: null,
});

/**
 * One attempt of a Cursor lane whose run requests `runModel` at High with the
 * Fast preference: routing prepared that request, the attempt runs `override`
 * (a configured fallback after a real run failure) or the request itself, and its
 * cache-miss summary is sent. Returns the `--model` cursor-agent received.
 */
async function summaryModelArg(
  runModel: string,
  override: string | undefined,
): Promise<{ summary: string | undefined; attempt: string | null }> {
  const lane = cursorLane();
  // A managed account home under the run's config dir (vitest.setup.ts isolates it).
  const home = join(process.env["CLAUDEXOR_CONFIG_DIR"]!, "profiles", "cursor-work");
  mkdirSync(home, { recursive: true });
  const profile = CredentialProfile.parse({
    profile_id: "work",
    harness_id: "cursor",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: home,
  });
  const routed = {
    adapter: lane.adapter as HarnessAdapter,
    settings: null,
    supportsMaxTurns: false,
    supportsToolLists: false,
    processingAllowPaid: true,
    processing: await prepareHarnessProcessing(lane.adapter, {
      preference: "fast",
      model: runModel,
      effort: "high",
      cwd: "/fixture",
      credentialProfile: profile,
      allowPaid: true,
    }),
  };
  const contract = {
    external_context: { policy: "off" },
    max_turns: null,
    routing_models: { cursor: runModel },
    routing_efforts: { cursor: "high" },
    strict_model: false,
    processing_preference: "fast",
  } as unknown as ActiveTaskContract;
  const knobs = routeSpecKnobs(routed, contract, override);
  // What an attempt hands its continuity owner (Orchestrator.harnessSpecKnobs).
  const captured = {
    model_hint: knobs.model,
    effort_hint: knobs.effort,
    processing_preference: contract.processing_preference,
    processing: knobs.processing?.receipt,
    processing_cost_basis: knobs.processing?.costBasis,
    processing_allow_paid: knobs.processingAllowPaid,
  };
  const projectRoot = mkdtempSync(join(tmpdir(), "claudexor-retry-summary-"));
  roots.push(projectRoot);
  const resolved = await resolveContinuitySummary({
    req: continuity(),
    threadId: "th-retry",
    projectRoot,
    cwd: projectRoot,
    adapter: lane.adapter,
    ...continuitySummaryModel(
      lane.adapter,
      { models: { cursor: runModel }, effort: "high" },
      "cursor",
      captured,
    ),
    credentialProfile: profile,
    authPreference: "auto",
    laneEnv: {},
    envInheritance: "clean",
    processing: captured,
  });
  expect(resolved?.text).toBe("S");
  expect(lane.argv).toHaveLength(1);
  const args = lane.argv[0]!;
  // What the attempt's own spawn gate prepares for its model on this account.
  const own = await prepareHarnessProcessing(lane.adapter, {
    preference: "fast",
    model: knobs.model,
    effort: knobs.effort,
    cwd: "/fixture",
    credentialProfile: profile,
    allowPaid: true,
  });
  return {
    summary: args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined,
    attempt: own.receipt.submittedNative,
  };
}

describe("a summary after a configured model fallback sends the current attempt's model", () => {
  it("family/grok-4.7 at High falls back to native gpt-5.5: what that attempt sends, never the family's member", async () => {
    expect(await summaryModelArg("family/grok-4.7", "gpt-5.5")).toEqual({
      summary: "gpt-5.5",
      attempt: "gpt-5.5",
    });
  });

  it("family/grok-4.7 at High falls back to grok-4.7-low: the attempt's own id at its frozen level", async () => {
    // Cursor carries the level in the id: the lane's frozen High places grok-4.7-low on
    // grok-4.7-high, for the attempt's own send and its summary alike.
    expect(await summaryModelArg("family/grok-4.7", "grok-4.7-low")).toEqual({
      summary: "grok-4.7-high-fast",
      attempt: "grok-4.7-high-fast",
    });
  });

  it("the inverse: native gpt-5.5 falls back to family/grok-4.7 at High", async () => {
    expect(await summaryModelArg("gpt-5.5", "family/grok-4.7")).toEqual({
      summary: "grok-4.7-high-fast",
      attempt: "grok-4.7-high-fast",
    });
  });

  it("the same attempt sends what its routing-time receipt chose (control, both kinds)", async () => {
    expect(await summaryModelArg("family/grok-4.7", undefined)).toEqual({
      summary: "grok-4.7-high-fast",
      attempt: "grok-4.7-high-fast",
    });
    expect(await summaryModelArg("gpt-5.5", undefined)).toEqual({
      summary: "gpt-5.5",
      attempt: "gpt-5.5",
    });
  });
});
