import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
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
  type HarnessRequestRefusal,
  type HarnessRunSpec,
  type RunEvent,
} from "@claudexor/schema";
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

type Lane = {
  id: string;
  inputs?: AttachmentInputClass[];
  sources?: AuthSourceReadiness[];
  fail?: (spec: HarnessRunSpec) => HarnessRequestRefusal | "transient" | undefined;
};
const roots: string[] = [];
afterEach(() => {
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
            capabilities: { explain: true, plan: true, synthesize: true, read_files: true },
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
    // For the late branch, stop on the Council merge event, after the failed merge settled.
    if (stage === "late council merge")
      lane.fail = (spec) => (spec.intent === "synthesize" ? unknown : undefined);
    const run = await runTest(lanes, {
      council: stage !== "solo",
      signal: controller.signal,
      attachments: [doc],
      harnesses: lanes.map((l) => l.id),
      ...(stage === "late council merge"
        ? {
            onEvent: (ev) => {
              if (ev.type === "council.merged") controller.abort();
            },
          }
        : {}),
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
