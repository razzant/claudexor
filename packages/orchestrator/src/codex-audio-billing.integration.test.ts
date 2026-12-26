/**
 * Who pays for a Codex run that carries a recording, through the real Codex adapter. Its
 * `run` elects the payer from the send it receives. The adapter refuses an API key under Auto
 * for a send with audio; a long thread's summary and the Deep Scan reducer carry none. Observe
 * budget decisions separately from the payer selected at the app-server boundary.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BudgetLedger, recordHarnessMetric } from "@claudexor/budget";
import type { spawnProcess } from "@claudexor/core";
import type { Attachment, HarnessRunSpec } from "@claudexor/schema";
import { runCodexAppServer } from "../../harness-codex/src/app-server-run.js";
import { readModelListEfforts } from "../../harness-codex/src/effort-probe.js";
import { clearCodexEffortCache, createCodexAdapter } from "../../harness-codex/src/index.js";
import { wav } from "../../harness-codex/src/test-support/wav.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";

type Frame = Record<string, unknown>;
type Send = "turn" | "summary" | "reducer" | "review";
const MODEL = "fixture-model";
const THREAD = "native-thread";
const ANSWER = "# Plan\n\nReady.\n\n## Open Questions\n- (none)";

const roots: string[] = [];
let priorConfigDir: string | undefined;
function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
beforeEach(() => {
  priorConfigDir = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = scratch("codex-audio-billing-config-");
});
afterEach(() => {
  clearCodexEffortCache();
  vi.restoreAllMocks();
  if (priorConfigDir === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
  else process.env.CLAUDEXOR_CONFIG_DIR = priorConfigDir;
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function repository(): string {
  const root = scratch("codex-audio-billing-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base");
  return root;
}

function recording(): Attachment {
  const bytes = wav();
  const path = join(scratch("codex-audio-billing-blob-"), "recording");
  writeFileSync(path, bytes);
  return {
    kind: "file",
    resource_id: "recording",
    name: "recording.wav",
    mime: "audio/wav",
    size_bytes: bytes.length,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    path,
  };
}

/** The vendor process: one app-server that answers every turn. */
const spawn: typeof spawnProcess = async function* (_bin, _args, options = {}) {
  const queue: Frame[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  let close!: () => void;
  const closed = new Promise<void>((resolve) => (close = resolve));
  options.onSpawn?.({
    write(line) {
      const { id, method, params } = JSON.parse(line) as {
        id?: number;
        method: string;
        params: Frame | null;
      };
      if (id === undefined) return; // `initialized` expects no reply.
      const turn = { id: "turn-1", status: "inProgress" };
      const replies: Record<string, Frame> = {
        initialize: { userAgent: "codex_app_server/0.156.1" },
        "config/read": { config: { model_context_window: 1000 } },
        "model/list": {
          data: [{ id: MODEL, model: MODEL, inputModalities: ["text", "image", "audio"] }],
          nextCursor: null,
        },
        "thread/start": {
          thread: { id: THREAD },
          model: MODEL,
          sandbox: { type: "workspaceWrite", writableRoots: [] },
        },
        "thread/read": { thread: { id: THREAD, status: { type: "idle" } } },
        "thread/goal/get": { goal: null },
        "thread/backgroundTerminals/list": { data: [], nextCursor: null },
        "turn/start": { turn },
      };
      const result = replies[method];
      queue.push(
        result ? { id, result } : { id, error: { code: -32601, message: "unknown method" } },
      );
      if (method === "turn/start") {
        const text = params?.["outputSchema"]
          ? JSON.stringify({
              work_report: { state: "completed", required_inputs: [] },
              output: ANSWER,
            })
          : ANSWER;
        queue.push(
          { method: "turn/started", params: { threadId: THREAD, turn } },
          {
            method: "item/completed",
            params: {
              threadId: THREAD,
              turnId: turn.id,
              item: { id: "answer", type: "agentMessage", text },
            },
          },
          {
            method: "turn/completed",
            params: { threadId: THREAD, turn: { ...turn, status: "completed" } },
          },
        );
      }
      wake?.();
    },
    end() {
      ended = true;
      close();
      wake?.();
    },
    closed,
  });
  while (!ended || queue.length) {
    const frame = queue.shift();
    if (frame) yield { type: "stdout", line: JSON.stringify(frame) };
    else await new Promise<void>((resolve) => (wake = resolve));
  }
  yield { type: "exit", code: 0, signal: null, durationMs: 0 };
};

function sendOf(spec: Pick<HarnessRunSpec, "prompt" | "intent">): Send {
  if (spec.prompt.includes("successor agent")) return "summary";
  if (spec.intent === "review") return "review";
  return spec.intent === "synthesize" ? "reducer" : "turn";
}

/**
 * One run without a named account. The login normally answers admission, then disappears at the
 * named send (`always`: gone throughout). `nativeProof` lets the aggregate doctor still report
 * capability while its exact-source receipt lacks positive login evidence.
 */
async function codexRun(
  input: Partial<RunInput>,
  loginGoneFor?: Send | "always",
  nativeProof?: "unknown" | "available",
  paidFallback?: "never",
) {
  const sends: Array<[Send, string | null | undefined]> = [];
  const launches: Array<[Send, "subscription" | "api_key"]> = [];
  const errors: string[] = [];
  const reserve = vi.spyOn(BudgetLedger.prototype, "reserve");
  const reprice = vi.spyOn(BudgetLedger.prototype, "repriceReservedLease");
  let keyReads = 0;
  let unverifiedReports = 0;
  let sending: Send | undefined;
  const reviewSpecs: Array<Pick<HarnessRunSpec, "attachments" | "processing_allow_paid">> = [];
  if (paidFallback)
    writeFileSync(
      join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
      `routing:\n  paid_fallback: ${paidFallback}\n`,
    );
  const adapter = createCodexAdapter({
    detectVersion: async () => "codex-cli 0.156.1",
    brokenInstallAdvisory: () => null,
    hasApiKey: () => true,
    codexApiKey: () => {
      keyReads += 1;
      return "fixture-key";
    },
    resolveProfileSecret: () => null,
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture smoke" }),
    probeLogin: async () => {
      if (sending !== undefined && nativeProof === "unknown")
        return { authed: false, method: "unknown", probeError: "fixture status timeout" };
      if (sending !== undefined && nativeProof === "available")
        return { authed: true, method: "access_token", probeError: null };
      return loginGoneFor === "always" || (sending !== undefined && sending === loginGoneFor)
        ? { authed: false, method: "logged_out", probeError: null }
        : { authed: true, method: "chatgpt", probeError: null };
    },
    probeEfforts: async () =>
      readModelListEfforts([
        { id: MODEL, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
      ]),
    runAppServer: (native) => {
      launches.push([sendOf(native.spec), native.managedSubscription ? "subscription" : "api_key"]);
      if (input.review && native.spec.intent === "implement")
        writeFileSync(join(native.spec.cwd, "review-me.txt"), "candidate change\n");
      return runCodexAppServer({ ...native, spawn, pollIntervalMs: 5 });
    },
  });
  if (nativeProof) {
    const doctor = adapter.doctor.bind(adapter);
    adapter.doctor = async (spec) => {
      const capability = await doctor(spec);
      unverifiedReports += 1;
      return {
        ...capability,
        // Same capability/intent report, without any proved source for the lane.
        auth_sources: [
          { source: "native_session", availability: nativeProof, verification: "not_run" },
        ],
      };
    };
  }
  // The premise: nothing hands this adapter the admitted source.
  expect(adapter.runWithContext).toBeUndefined();
  const observe = (run: typeof adapter.run): typeof adapter.run =>
    async function* (spec) {
      sending = sendOf(spec);
      sends.push([sending, spec.auth_preference]);
      if (sending === "review")
        reviewSpecs.push({
          attachments: spec.attachments,
          processing_allow_paid: spec.processing_allow_paid,
        });
      try {
        for await (const event of run(spec)) {
          if (spec.intent === "review" && event.type === "error" && event.error)
            errors.push(event.error);
          yield event;
        }
      } finally {
        sending = undefined;
      }
    };
  adapter.run = observe(adapter.run.bind(adapter));
  adapter.review = observe(adapter.review!.bind(adapter));
  // Prior auth telemetry is separate from this admission's proof and policy.
  recordHarnessMetric(process.env.CLAUDEXOR_CONFIG_DIR!, "codex", {
    authMode: input.review ? "local_session" : "api_key",
  });
  const result = await new Orchestrator({
    registry: new Map([["codex", adapter]]),
    ...(input.review ? {} : { reviewers: [] }),
  }).run({
    repoRoot: repository(),
    prompt: "Listen to the recording",
    mode: "ask",
    harnesses: ["codex"],
    authPreference: "auto",
    review: false,
    web: "auto",
    ...input,
    onHarnessEvent: (event) => {
      if (event.type === "error" && event.error) errors.push(event.error);
    },
  });
  return {
    result,
    sends,
    launches,
    errors,
    reviewSpecs,
    keyReads: () => keyReads,
    unverifiedReports,
    leaseBilling: reserve.mock.calls.map(([request]) => request.cost?.billing),
    dispatchBilling: reprice.mock.calls.map(([, cost]) => cost.billing),
  };
}

/** Prior turns past the packet budget, so the lane summarises them before its own turn. */
const longThread = {
  threadId: "thread-audio",
  threadContinuity: {
    turnId: "t9",
    profileId: null,
    laneCheckpoints: [],
    priorTurns: Array.from({ length: 8 }, (_, i) => ({
      id: `t${i}`,
      prompt: "prior task ".repeat(700),
      runId: null,
    })),
  },
} satisfies Partial<RunInput>;

const strategies: Array<{
  name: string;
  request: Partial<RunInput>;
  sends: Send[];
}> = [
  { name: "Ask", request: { mode: "ask" }, sends: ["turn"] },
  { name: "Plan", request: { mode: "plan" }, sends: ["turn"] },
  { name: "Agent", request: { mode: "agent", inPlace: true }, sends: ["turn"] },
  {
    name: "Deep Scan",
    request: { mode: "ask", deepScan: true, n: 2 },
    sends: ["turn", "turn", "reducer"],
  },
];

describe.each(strategies)("$name with Codex audio after an API-key attempt", (strategy) => {
  it.each([undefined, "standard"] as const)(
    "is admitted at $0 on the ready login (processing=%s)",
    async (processingPreference) => {
      const run = await codexRun({
        ...strategy.request,
        attachments: [recording()],
        paidBudget: { kind: "finite", maxUsd: 0 },
        ...(processingPreference ? { processingPreference } : {}),
      });
      expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
      expect(run.sends.map(([send]) => send)).toEqual(strategy.sends);
      expect(run.launches).toEqual(strategy.sends.map((send) => [send, "subscription"]));
      expect(run.keyReads()).toBe(0);
    },
  );
});

describe("a login that disappears before one send of a Codex audio run", () => {
  it("keeps a built-in Auto reviewer off the key after the candidate sent audio", async () => {
    const run = await codexRun(
      {
        mode: "agent",
        review: true,
        attachments: [recording()],
        paidBudget: { kind: "finite", maxUsd: 20 },
      },
      "review",
      undefined,
      "never",
    );
    expect(run.sends, run.result.summary).toContainEqual(["review", "auto"]);
    expect(run.reviewSpecs).toEqual([{ attachments: [], processing_allow_paid: false }]);
    expect(run.launches).toEqual([["turn", "subscription"]]);
    expect(run.keyReads()).toBe(0);
    expect(run.errors).toContainEqual(expect.stringContaining("disallows API-key fallback"));
  });

  it("skips the long thread's summary instead of paying for it with the key", async () => {
    const run = await codexRun(
      { ...longThread, attachments: [recording()], paidBudget: { kind: "unlimited" } },
      "summary",
    );
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sends.map(([send]) => send)).toEqual(["summary", "turn"]);
    expect(run.sends).toContainEqual(["summary", "subscription"]);
    expect(run.launches).toEqual([["turn", "subscription"]]);
    expect(run.keyReads()).toBe(0);
  });

  it("leaves the Deep Scan reports unmerged instead of paying for the reducer", async () => {
    const run = await codexRun(
      {
        deepScan: true,
        n: 2,
        attachments: [recording()],
        paidBudget: { kind: "unlimited" },
      },
      "reducer",
    );
    expect(run.sends, run.result.summary).toContainEqual(["reducer", "subscription"]);
    expect(run.launches).toEqual([
      ["turn", "subscription"],
      ["turn", "subscription"],
    ]);
    expect(run.keyReads()).toBe(0);
  });

  it("refuses the send with the recording when the native login disappears", async () => {
    const run = await codexRun(
      { attachments: [recording()], paidBudget: { kind: "unlimited" } },
      "turn",
    );
    expect(run.result.lifecycle, run.result.summary).toBe("failed");
    expect(run.errors.join("\n")).toContain("ChatGPT");
    expect(run.launches).toEqual([]);
    expect(run.keyReads()).toBe(0);
  });
});

describe("Auto keeps billing proof separate from permission to send", () => {
  it.each(["unknown", "available"] as const)(
    "never prices audio as included from %s / not_run login evidence",
    async (nativeProof) => {
      const run = await codexRun(
        {
          mode: "plan",
          attachments: [recording()],
          processingPreference: "standard",
          paidBudget: { kind: "unlimited" },
        },
        undefined,
        nativeProof,
      );
      expect(run.unverifiedReports).toBeGreaterThan(0);
      expect(run.result.lifecycle, run.result.summary).toBe("failed");
      expect(run.launches).toEqual([]);
      expect(run.keyReads()).toBe(0);
      // Earlier refusal is also valid: if it tries to lease or send, it must never mark it free.
      const billing = [...run.leaseBilling, ...run.dispatchBilling];
      expect(billing).not.toContain("subscription_entitlement");
      expect(billing).not.toContain("proven_zero");
    },
  );

  it.each([undefined, "turn"] as const)(
    "holds an ordinary Standard Plan at $0 to the fresh login (login lost at %s)",
    async (loginGoneFor) => {
      const run = await codexRun(
        {
          mode: "plan",
          processingPreference: "standard",
          paidBudget: { kind: "finite", maxUsd: 0 },
        },
        loginGoneFor,
      );
      expect(run.result.lifecycle, run.result.summary).toBe(loginGoneFor ? "failed" : "succeeded");
      expect(run.leaseBilling).toEqual(["subscription_entitlement"]);
      expect(run.launches).toEqual(loginGoneFor ? [] : [["turn", "subscription"]]);
      expect(run.keyReads()).toBe(0);
    },
  );
});

describe("the API key stays available where it may pay", () => {
  it.each([false, true])(
    "preserves an ordinary Auto review without audio (never=%s)",
    async (never) => {
      const run = await codexRun(
        { mode: "agent", review: true, paidBudget: { kind: "finite", maxUsd: 20 } },
        never ? undefined : "review",
        undefined,
        never ? "never" : undefined,
      );
      expect(run.sends, run.result.summary).toContainEqual(["review", "auto"]);
      expect(run.launches).toEqual([
        ["turn", "subscription"],
        ["review", never ? "subscription" : "api_key"],
      ]);
      expect(run.keyReads()).toBe(never ? 0 : 1);
    },
  );

  it("pays for the summary and the recording when it was chosen explicitly", async () => {
    const run = await codexRun(
      {
        ...longThread,
        authPreference: "api_key",
        attachments: [recording()],
        paidBudget: { kind: "unlimited" },
      },
      "always",
    );
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.launches).toEqual([
      ["summary", "api_key"],
      ["turn", "api_key"],
    ]);
  });

  it("still serves an Auto request without audio when the login is gone", async () => {
    const run = await codexRun(
      { ...longThread, paidBudget: { kind: "finite", maxUsd: 20 } },
      "summary",
    );
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    // The same summary, elected by the adapter: this is what audio must never do.
    expect(run.launches).toEqual([
      ["summary", "api_key"],
      ["turn", "subscription"],
    ]);
    expect(run.keyReads()).toBeGreaterThan(0);
  });

  it("refuses Auto audio before any send when only the key is ready", async () => {
    const run = await codexRun(
      { attachments: [recording()], paidBudget: { kind: "unlimited" } },
      "always",
    );
    expect(run.result.lifecycle).toBe("failed");
    expect(run.sends).toEqual([]);
    expect(run.launches).toEqual([]);
    expect(run.keyReads()).toBe(0);
  });
});
