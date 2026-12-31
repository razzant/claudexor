import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  RunFailure,
  RunTelemetry,
  type Attachment,
  type AttachmentInputClass,
  type AuthSourceReadiness,
  type HarnessEvent,
  type HarnessRequestRefusal,
  type HarnessRunSpec,
  type RunEvent,
} from "@claudexor/schema";
import { watchAgyAttachments } from "../../harness-agy/src/attachments.js";
import {
  runAgyWithPermissionContinuation,
  type AgyProcessLaunch,
} from "../../harness-agy/src/permission-continuation.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";
import { AdmissionProfileProbes } from "./account-admission-probes.js";
import { admitLaneAccount, type LaneAdmissionContext } from "./lane-admission.js";

const MiB = 1024 * 1024;
const bound = 20 * MiB;
const pdf: AttachmentInputClass = {
  kind: "file",
  mime_types: ["application/pdf"],
  max_bytes: bound,
  max_count: 10,
  transport: "base64_stream",
};
const audio: AttachmentInputClass = {
  kind: "file",
  mime_types: ["audio/wav", "audio/ogg"],
  max_bytes: bound,
  max_count: 20,
  transport: "base64_inline",
  max_total_bytes: bound,
};
const offered: AttachmentInputClass[] = [{ ...pdf, transport: "file_path" }];
const native = {
  source: "native_session",
  availability: "available",
  verification: "passed",
} as const;
const key = {
  source: "provider_auth_file",
  availability: "available",
  verification: "passed",
} as const;
function file(mime: string, bytes: number, id: string): Attachment {
  return {
    kind: "file",
    resource_id: id,
    name: id,
    mime,
    size_bytes: bytes,
    sha256: `sha256:${"1".repeat(64)}`,
    path: `/synthetic/${id}`,
  };
}
const doc = file("application/pdf", 12 * MiB, "doc");
const wave = file("audio/wav", 64, "wave");
const unknown: HarnessRequestRefusal = {
  kind: "delivery_unknown",
  source: "claude_stream_json",
  reason: "aborted",
};
const unavailable: HarnessRequestRefusal = {
  kind: "native_attachment_unavailable",
  source: "claude_stream_json",
  reason: "version",
};
const refused = {
  kind: "vendor_not_retryable",
  source: "agy_stderr",
  error_id: "fx-1",
} as const;
const vendorWords = "fixture vendor refusal words";

type Lane = {
  id: string;
  inputs?: AttachmentInputClass[];
  sources?: AuthSourceReadiness[];
  fail?: (spec: HarnessRunSpec) => HarnessRequestRefusal | "transient" | undefined;
  run?: (spec: HarnessRunSpec) => AsyncIterable<HarnessEvent>;
};
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
}, 0);

it("an explicit API-key profile stays the elected Codex audio payer", async () => {
  const profile = CredentialProfile.parse({
    profile_id: "fixture-key",
    harness_id: "codex",
    display_name: "Synthetic key profile",
    credential_kind: "api_key",
    secret_ref: "openai:fixture-key",
  });
  const ctx: LaneAdmissionContext = {
    input: {
      repoRoot: "/unused",
      prompt: "read",
      mode: "ask",
      credentialProfileId: profile.profile_id,
      attachments: [wave],
    },
    credentials: {
      preflightProfile: async () => profile,
      poolApiKeyRoute: () => false,
      assertRecentAskDispatch: async () => {},
      selectedProfileBillingVerification: async () => "passed",
    },
    probes: new AdmissionProfileProbes(),
    diagnosticGeneration: "allowed",
    authSources: () => [native],
    authPreference: () => "auto",
    paidFallback: "when_unavailable",
  };
  const adapter = {
    id: "codex",
    async discover() {
      throw new Error("unused");
    },
    async doctor() {
      throw new Error("unused");
    },
    async *run() {
      throw new Error("unused");
    },
  } satisfies HarnessAdapter;
  const selected = await admitLaneAccount(
    ctx,
    { adapter, authRouteEstimate: "local_session" },
    null,
    profile,
  );
  expect(selected.quotaAdmission).toMatchObject({ route: "managed_api_key", profile });
});

async function runTest(lanes: Lane[], input: Partial<RunInput> = {}) {
  const root = mkdtempSync(join(tmpdir(), "cx-media-admission-"));
  roots.push(root);
  const specs: { id: string; spec: HarnessRunSpec }[] = [];
  const events: RunEvent[] = [];
  const registry = new Map<string, HarnessAdapter>(
    lanes.map((lane) => [
      lane.id,
      {
        id: lane.id,
        async discover() {
          return HarnessManifest.parse({
            id: lane.id,
            display_name: lane.id,
            kind: "local_cli",
            provider_family: "local",
            capabilities: {
              explain: true,
              plan: true,
              synthesize: true,
              read_files: true,
              ...(lane.run ? { known_models: ["target", "fallback"] } : {}),
            },
            capability_profile: { attachment_inputs: lane.inputs ?? [pdf] },
            access_profiles_supported: ["readonly"],
            auth_modes: ["local_session", "api_key"],
          });
        },
        async doctor() {
          return ConformanceReport.parse({
            harness_id: lane.id,
            status: "ok",
            enabled_intents: ["explain", "plan", "synthesize"],
            auth_sources: lane.sources ?? [native],
          });
        },
        async *run(spec) {
          specs.push({ id: lane.id, spec });
          if (lane.run) return yield* lane.run(spec);
          const stamp = { session_id: spec.session_id, ts: new Date().toISOString() };
          yield {
            ...stamp,
            type: "started",
            credential_route:
              spec.auth_preference === "api_key" ? "managed_api_key" : "vendor_native",
          };
          const failure = lane.fail?.(spec);
          if (failure) {
            yield {
              ...stamp,
              type: "error",
              error: "fixture planner refusal",
              ...(failure === "transient" ? {} : { request_refusal: failure }),
            };
          } else {
            yield {
              ...stamp,
              type: "message",
              final: true,
              text: "# Plan\n\nReady.\n\n## Open Questions\n- (none)",
            };
          }
          yield { ...stamp, type: "completed" };
        },
      },
    ]),
  );
  const result = await new Orchestrator({ registry, reviewers: [] }).run({
    repoRoot: root,
    prompt: "Read the original files",
    mode: "plan",
    paidBudget: { kind: "unlimited" },
    primaryHarness: lanes[0]?.id,
    ...input,
    onEvent(event) {
      events.push(event);
      input.onEvent?.(event);
    },
  });
  const store = new ArtifactStore(root);
  return {
    result,
    specs,
    events,
    exists: (path: string) => existsSync(join(result.runDir, path)),
    failure: () => RunFailure.parse(store.readYaml(join(result.runDir, "final/failure.yaml"))),
    telemetry: () =>
      RunTelemetry.parse(store.readYaml(join(result.runDir, "final/telemetry.yaml"))),
  };
}

/** A synthetic operator config for this test only. */
function stubConfig(config: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "cx-media-config-"));
  roots.push(dir);
  vi.stubEnv("CLAUDEXOR_CONFIG_DIR", dir);
  writeFileSync(join(dir, "config.yaml"), JSON.stringify(config));
}

/** One AGY run over a synthetic vendor process: the real turn loop, parser and attachment watch. */
function agyRun(
  spec: HarnessRunSpec,
  turn: { conversation: string; resultConversation?: string; read: boolean; refuse?: boolean },
): AsyncIterable<HarnessEvent> {
  const watch = watchAgyAttachments(spec.attachments ?? []);
  async function* vendorFrames(vendor: AgyProcessLaunch): AsyncGenerator<HarnessEvent> {
    const parse = watch.parser(vendor.parseEvent);
    const frame = (obj: unknown) => parse(obj, spec.session_id) ?? [];
    const conversation_id = turn.conversation;
    watch.started();
    yield* frame({ event: "init", conversation_id, init: { model: "target" } });
    for (const state of turn.read ? ["ACTIVE", "DONE"] : []) {
      yield* frame({
        event: "step_update",
        step_update: {
          conversation_id,
          step_index: 1,
          state,
          step_type: "tool",
          tool_info: {
            name: "read_file",
            parameters: { Path: doc.path },
            ...(state === "DONE" ? { output: "read" } : {}),
          },
        },
      });
    }
    yield* frame({
      event: "result",
      result: {
        conversation_id: turn.resultConversation ?? conversation_id,
        ...(turn.refuse
          ? { status: "ERROR", error: vendorWords }
          : { status: "SUCCESS", response: "Wrong conversation" }),
      },
    });
    if (turn.refuse) {
      const record = { short_error: vendorWords, retryable: false, error_id: refused.error_id };
      vendor.observeStderr(`AGY_ERROR: ${JSON.stringify(record)}`);
    }
    yield {
      type: "completed",
      session_id: spec.session_id,
      ts: new Date().toISOString(),
      payload: turn.refuse ? { exit_code: 3, harness_reported_error: true } : { exit_code: 0 },
    };
  }
  return watch.delivery(
    runAgyWithPermissionContinuation({
      spec,
      args: spec.resume_session_id ? ["--conversation", spec.resume_session_id] : [],
      input: spec.prompt,
      launch: (vendor) => watch.launch(vendorFrames(vendor)),
    }),
  );
}

it.each([false, true])(
  "keeps explicit pools atomic and projects Auto aggregate omissions (explicit=%s)",
  async (explicit) => {
    const lanes = [{ id: "claude", inputs: [{ ...pdf, max_turn_bytes: bound }] }, { id: "other" }];
    const b = file("application/pdf", 12 * MiB, "doc2");
    const run = await runTest(lanes, {
      attachments: [doc, b],
      ...(explicit ? { harnesses: lanes.map((lane) => lane.id) } : {}),
    });
    expect(run.result.lifecycle, run.result.summary).toBe(explicit ? "failed" : "succeeded");
    expect(run.specs.map((call) => call.id)).toEqual(explicit ? [] : ["other"]);
    if (explicit) expect(run.failure().safeMessage).toContain("25165824 bytes combined");
    else expect(run.specs[0]?.spec.attachments).toEqual([doc, b]);
  },
);

it("lets Auto choose the compatible sibling when the old CLI manifest advertises no PDF", async () => {
  const run = await runTest([{ id: "claude", inputs: [] }, { id: "other" }], {
    attachments: [doc],
  });
  expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
  expect(run.specs.map((call) => call.id)).toEqual(["other"]);
  expect(run.specs[0]?.spec.attachments).toEqual([doc]);
});

it.each([true, false])(
  "Ask uses fallback_model after an AGY resume mismatch only without possible exposure (read=%s)",
  async (read) => {
    stubConfig({
      harnesses: { first: { default_model: "target", fallback_model: "fallback" } },
    });
    const lane: Lane = {
      id: "first",
      inputs: offered,
      async *run(spec) {
        if (spec.model_hint !== "fallback")
          return yield* agyRun(spec, { conversation: "conv-other", read });
        const stamp = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...stamp, type: "message", final: true, text: "Fallback answer" };
        yield { ...stamp, type: "completed" };
      },
    };
    const run = await runTest([lane], {
      mode: "ask",
      web: "off",
      attachments: [doc],
      resumeSessions: { first: { sessionId: "conv-requested", profileId: null } },
    });
    expect(run.specs[0]?.spec.resume_session_id).toBe("conv-requested");
    expect(run.specs.map(({ spec }) => spec.model_hint)).toEqual(
      read ? ["target"] : ["target", "fallback"],
    );
    expect(run.result.lifecycle, run.result.summary).toBe(read ? "failed" : "succeeded");
    expect(run.events.some((ev) => ev.type === "route.fallback.started")).toBe(!read);
    if (read) {
      expect(run.failure()).toMatchObject({
        code: "delivery_unknown",
        requestRefusal: {
          kind: "delivery_unknown",
          source: "agy_print",
          reason: "unreadable_response",
        },
      });
      expect(run.failure().safeMessage).toContain(
        "conv-other, not requested conversation conv-requested",
      );
    }
  },
);

it.each([
  { read: true, late: false },
  { read: false, late: false },
  // The try works in its own conversation, and only the result names another one.
  { read: true, late: true },
])(
  "records whether a continued AGY try could act before its conversation mismatch: %j",
  async ({ read, late }) => {
    // One retry is left in the late case, so only the refusal stops a packet.
    const max_retries = late ? 2 : 1;
    stubConfig({
      runtime: { transient_retry: { max_retries, initial_delay_ms: 1, max_delay_ms: 2 } },
    });
    const lane: Lane = {
      id: "first",
      inputs: offered,
      async *run(spec) {
        if (spec.resume_session_id)
          return yield* agyRun(spec, {
            conversation: late ? "conv-requested" : "conv-other",
            resultConversation: "conv-other",
            read,
          });
        const stamp = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield {
          ...stamp,
          type: "started",
          credential_route: "vendor_native",
          payload: { native_session_id: "conv-requested" },
        };
        yield { ...stamp, type: "tool_call", tool: { name: "Read", kind: "file" } };
        yield {
          ...stamp,
          type: "error",
          error: "connection reset",
          transient: { kind: "network", retry_delay_ms: 0 },
        };
        yield { ...stamp, type: "completed" };
      },
    };
    const run = await runTest([lane], { mode: "ask", web: "off", attachments: [doc] });
    expect(run.specs.map(({ spec }) => spec.resume_session_id)).toEqual([null, "conv-requested"]);
    expect(run.result.lifecycle, run.result.summary).toBe("failed");
    const receipts = run.events.filter((ev) => ev.type === "run.continuity");
    expect(receipts.map((ev) => ev.payload["receipt"])).toMatchObject([
      {
        carrier: "native",
        identityCheck: read ? "mismatch_after_possible_effects" : "mismatch_before_effects",
      },
    ]);
    // Only the late case shows the resumed try's work to the engine.
    expect(
      run.events.some((ev) => ev.type === "harness.event" && ev.payload["type"] === "tool_result"),
    ).toBe(late);
    if (late) expect(run.failure()).toMatchObject({ code: "delivery_unknown" });
  },
);

// A possible read forbids another automatic send; without one, Plan keeps its next harness.
it.each([
  { mode: "plan", council: false, read: true, sent: ["first"] },
  { mode: "plan", council: false, read: false, sent: ["first", "second"] },
  { mode: "plan", council: true, read: true, sent: ["first", "second", "second"] },
  { mode: "ask", council: false, read: true, sent: ["first"] },
  { mode: "ask", council: false, read: false, sent: ["first"] },
] as const)(
  "keeps AGY's not-retryable refusal together with a possible read: %j",
  async ({ mode, council, read, sent }) => {
    const lanes: Lane[] = [
      {
        id: "first",
        inputs: offered,
        run: (spec) => agyRun(spec, { conversation: "conv-1", read, refuse: true }),
      },
      { id: "second" },
    ];
    const run = await runTest(lanes, {
      mode,
      council,
      web: "off",
      harnesses: ["first", "second"],
      attachments: [doc],
    });
    const kept = read
      ? {
          kind: "delivery_unknown",
          source: "agy_print",
          reason: "provider_error",
          vendor_refusal: refused,
        }
      : refused;
    expect(run.specs.map((call) => call.id).sort()).toEqual(sent);
    expect(run.telemetry().attempts.find((a) => a.harness_id === "first")).toMatchObject({
      request_refusal: kept,
    });
    const answered = sent.length > 1;
    expect(run.events.some((ev) => ev.type === "route.fallback.started")).toBe(
      answered && !council,
    );
    expect(run.result.lifecycle, run.result.summary).toBe(answered ? "succeeded" : "failed");
    if (answered) return;
    const failure = run.failure();
    expect(failure).toMatchObject({
      category: "harness_error",
      code: kept.kind,
      requestRefusal: kept,
      vendorFailure: { message: vendorWords },
    });
    expect(failure.safeMessage).toContain(vendorWords);
    expect(failure.safeMessage.includes("may have opened them")).toBe(read);
    expect(failure.nextActions.join("\n")).toContain("not retryable (error id fx-1)");
    expect(failure.nextActions.some((step) => step.includes("activity log"))).toBe(read);
  },
);

it.each([unknown, unavailable, "transient"] as const)(
  "preserves a planner refusal before considering another send: %j",
  async (fault) => {
    const run = await runTest([{ id: "first", fail: () => fault }, { id: "second" }], {
      harnesses: ["first", "second"],
      attachments: [doc],
    });
    if (fault === "transient") {
      expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
      expect(run.specs.map((call) => call.id)).toEqual(["first", "second"]);
    } else {
      expect(run.result.lifecycle, run.result.summary).toBe("failed");
      expect(run.specs.map((call) => call.id)).toEqual(["first"]);
      expect(run.failure()).toMatchObject({ code: fault.kind, requestRefusal: fault });
      expect(run.events.some((ev) => ev.type === "route.fallback.started")).toBe(false);
    }
  },
);

it.each(["solo", "council draft", "council merge", "late council merge"] as const)(
  "keeps media evidence on Stop (%s)",
  async (stage) => {
    const controller = new AbortController();
    const lane: Lane = {
      id: "first",
      fail(spec) {
        if ((spec.intent === "synthesize") !== stage.endsWith("merge")) return undefined;
        controller.abort();
        return unknown;
      },
    };
    const lanes = stage === "solo" ? [lane] : [lane, { id: "second" }];
    // For the late branch, stop once the failed merge has settled: at the Council's membership
    // write, which the run waits for before it looks for a Stop (its event lands on its own).
    if (stage === "late council merge") {
      lane.fail = (spec) => (spec.intent === "synthesize" ? unknown : undefined);
      const write = ArtifactStore.prototype.writeYamlAsync;
      vi.spyOn(ArtifactStore.prototype, "writeYamlAsync").mockImplementation(function (
        this: ArtifactStore,
        ...args: Parameters<typeof write>
      ) {
        if (args[0].endsWith(join("council", "membership.yaml"))) controller.abort();
        return write.apply(this, args);
      });
    }
    const run = await runTest(lanes, {
      council: stage !== "solo",
      signal: controller.signal,
      attachments: [doc],
      harnesses: lanes.map((l) => l.id),
    });
    expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
    expect(run.result.summary).toMatch(/billed/i);
    expect(run.failure()).toMatchObject({
      category: "cancelled",
      code: "delivery_unknown",
      requestRefusal: unknown,
    });
    expect(
      run.telemetry().attempts.some((a) => a.request_refusal?.kind === "delivery_unknown"),
    ).toBe(true);
    expect(run.exists("final/plan.md")).toBe(false);
  },
);

it("does not invent a billing warning when Stop precedes the first planner dispatch", async () => {
  const controller = new AbortController();
  const run = await runTest([{ id: "first" }], {
    signal: controller.signal,
    attachments: [doc],
    onEvent: (ev) => {
      if (ev.type === "task.contract.created") controller.abort();
    },
  });
  expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
  expect(run.result.summary).not.toMatch(/billed/i);
  expect(run.specs).toEqual([]);
  expect(run.exists("final/failure.yaml")).toBe(false);
});

it.each([
  { auth: "auto", sources: [key], success: false },
  { auth: "api_key", sources: [key], success: true },
  { auth: "auto", sources: [native, key], success: true },
] as const)(
  "keeps Codex audio payer separate from the doctor estimate: %j",
  async ({ auth, sources, success }) => {
    const run = await runTest([{ id: "codex", sources: [...sources], inputs: [audio] }], {
      mode: "ask",
      harnesses: ["codex"],
      authPreference: auth,
      attachments: [wave],
    });
    expect(run.result.lifecycle, run.result.summary).toBe(success ? "succeeded" : "failed");
    if (!success) {
      expect(run.specs).toHaveLength(0);
      expect(run.failure()).toMatchObject({
        code: "native_attachment_unavailable",
        safeMessage: expect.stringContaining("Choose the key explicitly"),
      });
    } else {
      expect(run.specs.map(({ spec }) => spec.auth_preference)).toEqual([auth]);
    }
  },
);
