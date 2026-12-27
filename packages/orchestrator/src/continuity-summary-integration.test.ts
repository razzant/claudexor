/**
 * V9c end-to-end: a lane-switch turn whose delta exceeds the packet budget runs
 * a bounded inline summary pass on the switched-to lane, injects the summary
 * into `context/THREAD.md` in place of the one-line collapse, and reuses the
 * cached summary on a later identical collapse — all through the REAL
 * Orchestrator + resolveContinuity seam (the daemon-side facts wired as the
 * daemon wires them).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareHarnessProcessing, runCapture } from "@claudexor/core";
import type { HarnessAdapter, ProcessingAdmission } from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  HarnessRunSpec,
  type HarnessEvent,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { readThreadSummary } from "@claudexor/workspace";
import { clearCodexEffortCache, createCodexAdapter } from "../../harness-codex/src/index.js";
import { readModelListEfforts } from "../../harness-codex/src/effort-probe.js";
import { Orchestrator } from "./orchestrator.js";
import type { ThreadContinuityContext } from "./orchestrator.js";
import { summaryKey, type ContinuityDisclosureResult } from "./continuity.js";
import { summarizeThreadPrefix } from "./continuity-summary.js";
import { runModelGovernedRoute } from "./modelGovernance.js";
import { rmSync as __rmSyncReap } from "node:fs";
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

let prevConfigDir: string | undefined;

beforeEach(() => {
  prevConfigDir = process.env["CLAUDEXOR_CONFIG_DIR"];
  process.env["CLAUDEXOR_CONFIG_DIR"] = reapMk(join(tmpdir(), "claudexor-v9c-cfg-"));
});

afterEach(() => {
  if (prevConfigDir === undefined) delete process.env["CLAUDEXOR_CONFIG_DIR"];
  else process.env["CLAUDEXOR_CONFIG_DIR"] = prevConfigDir;
}, 0);

async function initRepo(): Promise<string> {
  const repo = reapMk(join(tmpdir(), "claudexor-v9c-"));
  await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  await runCapture("git", ["-C", repo, "add", "-A"]);
  await runCapture("git", [
    "-C",
    repo,
    "-c",
    "user.email=t@t.dev",
    "-c",
    "user.name=t",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  ]);
  return repo;
}

const SUMMARY_MARKER = "CACHED-SUMMARY-PROSE-MARKER";
/** The run-owned input directory each summary pass was handed (#653). */
const summaryInputDirs: (string | null)[] = [];

/**
 * A lane that (a) answers a normal turn with a big body (so prior-turn outputs
 * blow the packet budget and force a collapse) and (b) recognises the bounded
 * summary pass by its instruction and returns prose.
 */
function bigAnswerLane(id: string, nativeSessionId: string): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "openai",
        capabilities: { plan: true, review: true, read_files: true, web_policy: "none" },
        access_profiles_supported: ["readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain", "audit", "plan", "review"],
      });
    },
    async *run(spec) {
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        payload: { native_session_id: nativeSessionId },
      } as never;
      const isSummaryPass = spec.prompt.includes("successor agent");
      if (isSummaryPass) summaryInputDirs.push(spec.input_file_dir);
      const text = isSummaryPass
        ? `${SUMMARY_MARKER}: decisions taken, current state, open items.`
        : `verbose answer from ${id} `.repeat(400); // ~8 KiB body
      yield { type: "message", session_id: spec.session_id, ts, text, final: true } as never;
      yield { type: "completed", session_id: spec.session_id, ts } as never;
    },
  };
}

describe("[INV-137] V9c cached summary replaces the one-line collapse in the packet", () => {
  it("summarises the collapsed prefix inline, injects it, and reuses the cache", async () => {
    const repo = await initRepo();
    const laneA = bigAnswerLane("lane-a", "native-a");
    const laneB = bigAnswerLane("lane-b", "native-b");
    const registry = new Map<string, HarnessAdapter>([
      ["lane-a", laneA],
      ["lane-b", laneB],
    ]);
    const orch = () => new Orchestrator({ registry, reviewers: [] });

    const sessions: Record<string, { sessionId: string; profileId: string | null }> = {};
    const checkpoints: Array<{ harness: string; profileId: string | null; turnId: string }> = [];
    const priorTurns: Array<{ id: string; prompt: string; runId: string | null }> = [];
    const disclosures: Record<string, ContinuityDisclosureResult> = {};
    const resumeMap = (profileId: string | null) => {
      const out: Record<string, { sessionId: string; profileId: string | null }> = {};
      for (const [h, s] of Object.entries(sessions)) {
        if ((s.profileId ?? null) === profileId) out[h] = s;
      }
      return out;
    };

    const history = () => ({
      priorTurns: [...priorTurns],
      laneCheckpoints: checkpoints.map((c) => ({ ...c })),
      resumeSessions: resumeMap(null),
    });
    async function turn(
      turnId: string,
      harness: string,
      prompt: string,
      snapshot = history(),
    ): Promise<string> {
      const { resumeSessions, ...prior } = snapshot;
      const context: ThreadContinuityContext = { turnId, profileId: null, ...prior };
      const result = await orch().run({
        repoRoot: repo,
        prompt,
        mode: "ask",
        harnesses: [harness],
        threadId: "th-v9c",
        resumeSessions,
        onSessionObserved: (h, nid, _model, profileId) => {
          sessions[h] = { sessionId: nid, profileId: profileId ?? null };
        },
        onSessionAnswered: (h, _nid, _model, profileId) => {
          const idx = checkpoints.findIndex(
            (c) => c.harness === h && (c.profileId ?? null) === (profileId ?? null),
          );
          const row = { harness: h, profileId: profileId ?? null, turnId };
          if (idx < 0) checkpoints.push(row);
          else checkpoints[idx] = row;
        },
        threadContinuity: context,
        onContinuityResolved: (tid, disclosure) => {
          disclosures[tid] = disclosure;
        },
      });
      priorTurns.push({ id: turnId, prompt, runId: result.runId });
      return result.runDir;
    }

    // Build a long conversation on lane A (each native-resumes; big answers).
    for (let i = 1; i <= 6; i += 1) await turn(`t${i}`, "lane-a", `alpha turn ${i}`);

    // Switch to lane B: it has never seen the thread, so the whole 6-turn delta
    // must be carried — that blows the 24 KiB budget and forces a collapse, so
    // the engine summarises the collapsed prefix inline on lane B.
    summaryInputDirs.length = 0;
    const beforeSwitch = history();
    const bDir = await turn("t7", "lane-b", "beta: switch lanes", beforeSwitch);
    expect(disclosures["t7"].kind).toBe("packet");
    expect(disclosures["t7"].summarized).toBe(true);
    // The pass may deliver its transcript in the enclosing run's own context/.
    expect(summaryInputDirs).toEqual([join(bDir, "context")]);
    const packet = readFileSync(join(bDir, "context", "THREAD.md"), "utf8");
    expect(packet).toContain("## Earlier conversation (summary)");
    expect(packet).toContain(SUMMARY_MARKER);
    expect(packet).toContain("cached conversation summary below");

    expect(readThreadSummary(repo, "th-v9c", summaryKey([{ id: "t1" }]))).toContain(SUMMARY_MARKER);
    // Another orchestrator sees the same six prior turns before B's checkpoint advances.
    const again = await turn("t7-retry", "lane-b", "beta: switch lanes", beforeSwitch);
    expect(summaryInputDirs).toEqual([join(bDir, "context")]);
    expect(readFileSync(join(again, "context", "THREAD.md"), "utf8")).toBe(packet);
  });

  it("runs a fresh summary with the captured processing receipt and the enclosing lease admission", async () => {
    const seen: unknown[] = [];
    const base = bigAnswerLane("lane-processing", "native-processing");
    const adapter: HarnessAdapter = {
      ...base,
      async *run(spec) {
        seen.push({ step: "run", cost: spec.processing_cost_basis?.kind });
        yield* base.run(spec);
      },
    };
    const processingAdmission: ProcessingAdmission = async (spec) => {
      seen.push({
        step: "admit",
        preference: spec.processing_preference,
        requested: spec.processing?.requested,
      });
    };
    const summary = await summarizeThreadPrefix({
      adapter,
      turns: [{ id: "t1", prompt: "decision", outputText: "state" }],
      cwd: "/tmp",
      env: {},
      credentialProfile: null,
      authPreference: "auto",
      envInheritance: "clean",
      processing: {
        processing_preference: "standard",
        processing: {
          requested: "standard",
          submitted: "standard",
          submittedNative: "standard",
          observed: "unknown",
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        processing_cost_basis: { nativeMode: "standard", kind: "included", source: "fixture" },
        processing_allow_paid: false,
      },
      processingAdmission,
      physicalDispatchStarted: () => void seen.push({ step: "dispatch" }),
    });
    expect(summary).toContain(SUMMARY_MARKER);
    expect(seen).toEqual([
      { step: "admit", preference: "standard", requested: "standard" },
      { step: "dispatch" },
      { step: "run", cost: "included" },
    ]);
  });
});

describe("[INV-137] a Codex summary pass names no model and keeps ordinary service (#806)", () => {
  afterEach(() => clearCodexEffortCache(), 0);

  type Tiers = { id: string }[];
  /** Service tiers of the lane's named model `one` and of the account's default
   * model `two`; `configModel` is a model the account's own `config.toml` starts
   * instead, which the catalog does not list. */
  interface Account {
    one: Tiers;
    two: Tiers;
    configModel?: string;
  }

  /** A registered sign-in account whose CLI records each launch. */
  function codexLane(account: Account) {
    const launches: HarnessRunSpec[] = [];
    const args: string[][] = [];
    const home = join(process.env["CLAUDEXOR_CONFIG_DIR"]!, "acct");
    if (account.configModel) {
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "config.toml"), `model = "${account.configModel}"\n`);
    }
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex-cli 0.156.1",
      hasApiKey: () => false,
      codexApiKey: () => {
        throw new Error("API fallback forbidden");
      },
      resolveProfileSecret: () => {
        throw new Error("API secrets forbidden");
      },
      probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
      probeEfforts: async () =>
        readModelListEfforts(
          [
            { id: "one", serviceTiers: account.one },
            { id: "two", isDefault: true, serviceTiers: account.two },
          ].map((model) => ({
            ...model,
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          })),
        ),
      runCliHarness: async function* (options): AsyncGenerator<HarnessEvent> {
        launches.push(options.spec);
        args.push(options.args);
        const ts = new Date().toISOString();
        const sessionId = options.spec.session_id;
        yield { type: "message", session_id: sessionId, ts, text: SUMMARY_MARKER, final: true };
        yield { type: "completed", session_id: sessionId, ts };
      },
    });
    const profile = CredentialProfile.parse({
      profile_id: "acct",
      harness_id: "codex",
      display_name: "acct",
      credential_kind: "config_dir_login",
      isolation_locator: home,
    });
    return { adapter, profile, launches, args };
  }
  type Lane = ReturnType<typeof codexLane>;
  type SummaryProcessing = NonNullable<Parameters<typeof summarizeThreadPrefix>[0]["processing"]>;

  /** The lane's own turn names model `one` and runs through the per-spawn gate; the
   * receipt routing captures for it is what `resolveContinuity` hands the summary. */
  async function laneTurn(
    lane: Lane,
    preference: "ultrafast" | "fast",
    allowPaid: boolean,
  ): Promise<SummaryProcessing> {
    for await (const _ of runModelGovernedRoute(
      {
        adapter: lane.adapter,
        knownModels: [],
        modelInventory: {
          model_inventory_routes: ["local_session"],
          model_inventory_absence: "advisory",
        },
        authRouteEstimate: "local_session",
        quotaAdmission: { profile: lane.profile },
        settings: null,
        paidFallback: "allowed_within_cap",
      },
      HarnessRunSpec.parse({
        session_id: "lane",
        intent: "explain",
        prompt: "lane turn",
        cwd: "/fixture",
        model_hint: "one",
        effort_hint: "high",
        credential_profile: lane.profile,
        processing_preference: preference,
        processing_allow_paid: allowPaid,
      }),
    )) {
      /* the lane's dispatch */
    }
    const captured = await prepareHarnessProcessing(lane.adapter, {
      preference,
      model: "one",
      effort: "high",
      cwd: "/fixture",
      credentialProfile: lane.profile,
      allowPaid,
    });
    return {
      processing_preference: preference,
      processing: captured.receipt,
      processing_cost_basis: captured.costBasis,
      processing_allow_paid: allowPaid,
    };
  }

  async function summary(
    lane: Lane,
    processing: SummaryProcessing,
    options: { adapter?: HarnessAdapter; signal?: AbortSignal; model?: string } = {},
  ) {
    const admitted: Pick<HarnessRunSpec, "model_hint" | "processing" | "processing_cost_basis">[] =
      [];
    let dispatched = 0;
    const text = await summarizeThreadPrefix({
      adapter: options.adapter ?? lane.adapter,
      turns: [{ id: "t1", prompt: "decision", outputText: "state" }],
      cwd: "/fixture",
      env: {},
      ...(options.model ? { model: options.model } : {}),
      credentialProfile: lane.profile,
      authPreference: "auto",
      envInheritance: "clean",
      ...(options.signal ? { signal: options.signal } : {}),
      processing,
      processingAdmission: (spec) => {
        admitted.push({
          model_hint: spec.model_hint,
          processing: spec.processing,
          processing_cost_basis: spec.processing_cost_basis,
        });
      },
      physicalDispatchStarted: () => {
        dispatched += 1;
      },
    });
    return { text, admitted, dispatched };
  }

  const fastOnly: Account = { one: [{ id: "priority" }], two: [] };
  const premium = [{ id: "ultrafast" }, { id: "priority" }];
  const ultrafastCases: {
    name: string;
    account: Account;
    allowPaid: boolean;
    laneReason: string;
  }[] = [
    {
      name: "the account's default model lists no accelerated tier",
      account: fastOnly,
      allowPaid: true,
      laneReason: "ultrafast_unavailable; fast_selected",
    },
    {
      name: "the default model lists Ultrafast and config.toml starts another model",
      account: { one: [{ id: "priority" }], two: premium, configModel: "three" },
      allowPaid: true,
      laneReason: "ultrafast_unavailable; fast_selected",
    },
    {
      name: "paid processing is off and both models list Ultrafast",
      account: { one: premium, two: premium },
      allowPaid: false,
      laneReason: "paid_processing_disallowed; fast_selected",
    },
  ];

  it.each(ultrafastCases)(
    "Ultrafast, $name: the lane's model takes Fast; the summary keeps ordinary service",
    async ({ account, allowPaid, laneReason }) => {
      const lane = codexLane(account);
      const captured = await laneTurn(lane, "ultrafast", allowPaid);
      expect(lane.args[0]![lane.args[0]!.indexOf("-m") + 1]).toBe("one");
      expect(lane.args[0]).toContain('service_tier="priority"');
      expect(captured.processing).toMatchObject({
        requested: "ultrafast",
        submitted: "fast",
        reason: laneReason,
      });
      const { text, admitted } = await summary(lane, captured);
      expect(text).toContain(SUMMARY_MARKER);
      expect(admitted[0]?.processing?.submittedNative).toBe("default");
      expect(admitted).toEqual([
        {
          model_hint: null,
          processing: {
            requested: "ultrafast",
            submitted: "standard",
            submittedNative: "default",
            observed: "unknown",
            observedNative: [],
            reason: "model_unnamed; ordinary_service_requested",
            source: "codex.service_tier",
          },
          processing_cost_basis: expect.objectContaining({
            nativeMode: "default",
            kind: "included",
          }),
        },
      ]);
      expect(lane.launches).toHaveLength(2);
      expect(lane.args[1]).not.toContain("-m");
      expect(lane.args[1]).toContain('service_tier="default"');
      expect(lane.args[1]!.join(" ")).not.toMatch(/priority|ultrafast/);
    },
  );

  it("exact Fast and an explicit native tier: the summary keeps the captured receipt, as before", async () => {
    const lane = codexLane(fastOnly);
    const captured = await laneTurn(lane, "fast", true);
    expect(captured.processing).toMatchObject({ requested: "fast", submittedNative: "priority" });
    const exact = await summary(lane, captured);
    expect(exact.admitted[0]!.processing).toEqual(captured.processing);
    expect(lane.args[1]).toContain('service_tier="priority"');
    // A deliberate native choice under an Ultrafast request, as a named native Fast
    // model records it, is not the named-model step: it is kept too.
    const explicit = {
      ...captured.processing!,
      requested: "ultrafast" as const,
      reason: "native_explicit",
    };
    const kept = await summary(lane, {
      ...captured,
      processing_preference: "ultrafast",
      processing: explicit,
    });
    expect(kept.admitted[0]!.processing).toEqual(explicit);
    expect(lane.args[2]).toContain('service_tier="priority"');
  });

  it("exact Ultrafast: the summary keeps the captured receipt, as before", async () => {
    const lane = codexLane({ one: premium, two: [] });
    const captured = await laneTurn(lane, "ultrafast", true);
    expect(captured.processing).toMatchObject({
      requested: "ultrafast",
      submitted: "ultrafast",
      submittedNative: "ultrafast",
    });
    const { admitted } = await summary(lane, captured);
    expect(admitted[0]!.processing).toEqual(captured.processing);
    expect(lane.args[1]).toContain('service_tier="ultrafast"');
  });

  it("a summary that names its model keeps the receipt prepared for that model", async () => {
    // A Codex pass names no model today; one that did would keep its lane's step.
    const lane = codexLane(fastOnly);
    const captured = await laneTurn(lane, "ultrafast", true);
    const { admitted } = await summary(lane, captured, { model: "one" });
    expect(admitted).toEqual([
      expect.objectContaining({ model_hint: "one", processing: captured.processing }),
    ]);
    expect(lane.args[1]![lane.args[1]!.indexOf("-m") + 1]).toBe("one");
    expect(lane.args[1]).toContain('service_tier="priority"');
  });

  it("a cancellation while the summary prepares its service admits and dispatches nothing", async () => {
    const lane = codexLane(fastOnly);
    const captured = await laneTurn(lane, "ultrafast", true);
    const run = new AbortController();
    let prepared = 0;
    const adapter: HarnessAdapter = {
      ...lane.adapter,
      prepareProcessing: async (spec) => {
        const result = await lane.adapter.prepareProcessing!(spec);
        prepared += 1;
        run.abort();
        return result;
      },
    };
    const cancelled = await summary(lane, captured, { adapter, signal: run.signal });
    expect(prepared).toBe(1);
    expect(cancelled).toEqual({ text: null, admitted: [], dispatched: 0 });
    expect(lane.launches).toHaveLength(1);
  });

  it("a cancellation during the send's own account admission marks and dispatches nothing", async () => {
    const lane = codexLane(fastOnly);
    const captured = await laneTurn(lane, "ultrafast", true);
    const run = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let verifying = 0;
    let dispatched = 0;
    const pending = summarizeThreadPrefix({
      adapter: lane.adapter,
      turns: [{ id: "t1", prompt: "decision", outputText: "state" }],
      cwd: "/fixture",
      env: {},
      credentialProfile: lane.profile,
      authPreference: "auto",
      envInheritance: "clean",
      signal: run.signal,
      processing: captured,
      billingVerificationForProfile: async () => {
        verifying += 1;
        await held;
        return "passed" as const;
      },
      physicalDispatchStarted: () => {
        dispatched += 1;
      },
    });
    await vi.waitFor(() => expect(verifying).toBe(1));
    run.abort();
    release();
    expect(await pending).toBeNull();
    expect(dispatched).toBe(0);
    expect(lane.launches).toHaveLength(1);
    // Control: the same admission, not cancelled, marks its one send and sends it.
    const sent = await summary(lane, captured);
    expect(sent.dispatched).toBe(1);
    expect(lane.launches).toHaveLength(2);
  });
});

describe("[INV-137] a Plan or Agent turn's summary judges its family member on the lane's own route", () => {
  /** A family carrier on its native session: its member's only window is a cooldown
   * on the API-key route, which this lane's sends never ride. */
  function familyLane(id: string, summaries: string[]): HarnessAdapter {
    return {
      id,
      effortParameter: "--model",
      async discover() {
        return HarnessManifest.parse({
          id,
          display_name: id,
          kind: "local_cli",
          provider_family: "cursor",
          capabilities: {
            implement: true,
            plan: true,
            read_files: true,
            explain: true,
            audit: true,
            model_inventory_absence: "advisory",
            effort_levels: [],
          },
          auth_modes: ["local_session"],
          access_profiles_supported: ["readonly", "workspace_write"],
        });
      },
      async doctor() {
        return ConformanceReport.parse({
          harness_id: id,
          status: "ok",
          enabled_intents: ["implement", "plan", "explain", "audit"],
          auth_sources: [
            { source: "native_session", availability: "available", verification: "passed" },
          ],
        });
      },
      prepareProcessing: async () => ({
        model: "grok-4.7-high",
        receipt: {
          requested: null,
          submitted: null,
          submittedNative: "grok-4.7-high",
          observed: "unknown",
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
      }),
      async *run(spec) {
        const ts = new Date().toISOString();
        const summary = spec.prompt.includes("successor agent");
        if (summary) summaries.push(String(spec.model_hint));
        const text = summary ? SUMMARY_MARKER : "carrier answer";
        yield { type: "message", session_id: spec.session_id, ts, text, final: true } as never;
        yield { type: "completed", session_id: spec.session_id, ts } as never;
      },
    };
  }
  const keyCooldown: QuotaSnapshot = {
    subject: {
      harness: "carrier",
      credential_route: "managed_api_key",
      plan_label: null,
      subject_id: null,
    },
    source: "codex_app_server",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
    constraints: [
      {
        id: "cooldown",
        label: "Cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: new Date(Date.now() + 3_600_000).toISOString(),
        applies_to_models: ["grok-4.7-high"],
      },
    ],
  };

  it.each(["plan", "agent"] as const)(
    "%s: the key route's cooldown does not withhold a native lane's summary",
    async (mode) => {
      const repo = await initRepo();
      const summaries: string[] = [];
      const registry = new Map<string, HarnessAdapter>([
        ["lane-a", bigAnswerLane("lane-a", "native-a")],
        ["carrier", familyLane("carrier", summaries)],
      ]);
      const priorTurns: Array<{ id: string; prompt: string; runId: string | null }> = [];
      const checkpoints: Array<{ harness: string; profileId: string | null; turnId: string }> = [];
      const disclosures: Record<string, ContinuityDisclosureResult> = {};
      const turn = async (turnId: string, harness: string, turnMode: "ask" | typeof mode) => {
        const result = await new Orchestrator({
          registry,
          reviewers: [],
          quotaSnapshots: () => [keyCooldown],
        }).run({
          repoRoot: repo,
          prompt: `${turnId} prompt`,
          mode: turnMode,
          harnesses: [harness],
          ...(harness === "carrier" ? { models: { carrier: "family/grok-4.7" } } : {}),
          effort: "high",
          review: false,
          threadId: "th-route",
          threadContinuity: {
            turnId,
            profileId: null,
            priorTurns: [...priorTurns],
            laneCheckpoints: checkpoints.map((c) => ({ ...c })),
          },
          onSessionObserved: () => {},
          onSessionAnswered: (h, _nid, _model, profileId) => {
            checkpoints.push({ harness: h, profileId: profileId ?? null, turnId });
          },
          onContinuityResolved: (tid, disclosure) => {
            disclosures[tid] = disclosure;
          },
        });
        priorTurns.push({ id: turnId, prompt: `${turnId} prompt`, runId: result.runId });
        return result;
      };
      for (let i = 1; i <= 6; i += 1) await turn(`t${i}`, "lane-a", "ask");
      const switched = await turn("t7", "carrier", mode);
      // The switched lane collapses the long delta under a summary its own route allows.
      expect(disclosures["t7"]?.kind, switched.summary).toBe("packet");
      expect(disclosures["t7"]?.summarized, switched.summary).toBe(true);
      expect(summaries).toEqual(["family/grok-4.7"]);
    },
  );
});
