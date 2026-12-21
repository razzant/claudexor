import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { HarnessAdapter } from "@claudexor/core";
import { RETAINED_OUTPUT_PATH } from "@claudexor/event-log";
import {
  ConformanceReport,
  FINAL_MESSAGES_PATH,
  FinalMessagesHeader,
  HarnessManifest,
  type HarnessRunSpec,
  type QuotaSnapshot,
  type RunEvent,
} from "@claudexor/schema";
import { orderedAppender, redactSecrets } from "@claudexor/util";
import { AcpServer } from "../../acp-server/src/index.js";
import { detailFor } from "../../control-api/src/run-projection.js";
import { readRunEventsWithIntegrity } from "../../control-api/src/run-timeline.js";
import { codexNativeWarningEvents } from "../../harness-codex/src/app-server-warnings.js";
import { Orchestrator } from "./orchestrator.js";

/**
 * Two boundaries of an explicit Stop that a stream-level test cannot see, run
 * through the real `Orchestrator.run`, the real directory capture and the real
 * ACP projection (#337):
 *  - the harness callback for an answer that itself presses Stop must not
 *    leave that same answer published live, and
 *  - a file written before Stop stays in the captured result bytes when its
 *    file-change event is only read after Stop.
 */
type Frame = Record<string, any>;

const EARLY = "VISIBLE_BEFORE_STOP";
const TRIGGER = "STOP_TRIGGER_ANSWER";
const LATER = "AFTER_STOP_ANSWER";
const WRITES_DONE = "WRITES_FINISHED";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function run(opts: {
  mode: "ask" | "agent" | "plan";
  stopText: string;
  inPlace?: boolean;
  scopePaths?: string[];
  stream: (spec: HarnessRunSpec, abort: AbortSignal) => AsyncIterable<Frame>;
}) {
  const stop = new AbortController();
  let rootOfRun = "";
  const callbacks: Frame[] = [];
  const acp: Frame[] = [];
  const projector = new AcpServer({} as never);
  const projections: Promise<void>[] = [];
  const root = mkdtempSync(join(tmpdir(), "stop-publication-capture-"));
  roots.push(root);
  writeFileSync(join(root, "README.md"), "fixture\n");
  const config = process.env.CLAUDEXOR_CONFIG_DIR!;
  const profile = {
    profile_id: "a",
    harness_id: "codex",
    display_name: "a",
    credential_kind: "config_dir_login",
    isolation_locator: join(config, "profiles", "a"),
  };
  mkdirSync(profile.isolation_locator, { recursive: true });
  writeFileSync(
    join(config, "config.yaml"),
    JSON.stringify({
      credential_profiles: [profile],
      harnesses: { codex: { default_model: "fixture-model" } },
    }),
  );
  const adapter: HarnessAdapter = {
    id: "codex",
    async *run(spec) {
      for await (const event of opts.stream(spec, stop.signal)) {
        // The journal is queued. Observe a real pre-Stop message before sending the trigger.
        if (event.text === TRIGGER) await orderedAppender.settledUnder(rootOfRun);

        yield {
          ...event,
          credential_route: "vendor_native",
          credential_profile_id: spec.credential_profile?.profile_id,
        } as never;
      }
    },
    discover: async () =>
      HarnessManifest.parse({
        id: "codex",
        display_name: "fixture codex",
        kind: "local_cli",
        provider_family: "local",
        capabilities: {
          implement: true,
          explain: true,
          plan: true,
          read_files: true,
          json_schema_output: true,
          work_report_transport: "constrained",
          structured_output_channel: "final_message",
          known_models: ["fixture-model"],
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write", "full"],
      }),
    doctor: async () =>
      ConformanceReport.parse({
        harness_id: "codex",
        status: "ok",
        enabled_intents: ["implement", "explain", "plan"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      }),
    probeCredentialProfile: async (p) => ({
      profile_id: p.profile_id,
      harness_id: "codex",
      availability: "available",
      verification: "passed",
      verification_source: "local_store",
      last_verified_at: new Date().toISOString(),
    }),
  };
  const snapshots: QuotaSnapshot[] = [
    {
      subject: {
        harness: "codex",
        credential_route: "vendor_native",
        plan_label: null,
        subject_id: "a",
      },
      constraints: [],
      source: "codex_app_server",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
    },
  ];
  const result = await new Orchestrator({
    registry: new Map([[adapter.id, adapter]]),
    reviewers: [],
    quotaSnapshots: () => snapshots,
  }).run({
    repoRoot: root,
    workspaceKind: "directory",
    inPlace: opts.inPlace,
    scopePaths: opts.scopePaths,
    signal: stop.signal,
    onRunStart: ({ runDir }) => {
      rootOfRun = runDir;
    },
    onEvent: (event) => {
      projections.push(
        (projector as any).forwardRunEvent(
          {
            notify: async (_method: string, value: Frame) => {
              acp.push({ aborted: stop.signal.aborted, ...value });
            },
          },
          "fixture-session",
          event,
        ),
      );
    },
    onHarnessEvent: (event: { type: string; text?: string }) => {
      callbacks.push({ aborted: stop.signal.aborted, event });
      if (event.text === opts.stopText) stop.abort();
    },
    mode: opts.mode,
    prompt: "Explain the fixture.",
    harnesses: ["codex"],
    models: { codex: "fixture-model" },
    authPreference: "subscription",
    review: false,
    web: "off",
  });
  await Promise.all(projections);
  const stored = readRunEventsWithIntegrity({ runDir: result.runDir })
    .events.filter((row) => row["type"] === "harness.event")
    .map((row) => row["payload"] as Frame);
  // The bytes the saved result actually holds, read back from every manifest.
  const captured = readdirSync(result.runDir, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith(join("files", "manifest.json")))
    .map((name) => {
      const manifest = JSON.parse(readFileSync(join(result.runDir, name), "utf8"));
      const base = join(
        result.runDir,
        name.slice(0, -join("final", "files", "manifest.json").length),
      );
      return {
        name,
        files: Object.fromEntries(
          manifest.entries
            .filter((entry: any) => entry.after?.kind === "file")
            .map((entry: any) => [
              entry.path,
              readFileSync(join(base, entry.after.artifactPath), "utf8"),
            ]),
        ) as Record<string, string>,
      };
    });
  const messages = acp.filter((n) => typeof n.update?.content?.text === "string");
  return { result, root, callbacks, acp, stored, captured, messages };
}

describe("Stop pressed by the callback of the answer being published (#337)", () => {
  it.each(["ask", "plan"] as const)(
    "%s stores that answer and the later one but publishes neither after Stop",
    async (mode) => {
      const out = await run({
        mode,
        stopText: TRIGGER,
        async *stream(spec) {
          const common = { session_id: spec.session_id, ts: new Date().toISOString() };
          yield { ...common, type: "started" };
          yield { ...common, type: "message", text: EARLY, final: false };
          yield { ...common, type: "message", text: TRIGGER, final: true };
          yield { ...common, type: "message", text: LATER, final: true };
          yield { ...common, type: "completed" };
        },
      });
      expect(out.result.lifecycle).toBe("cancelled");
      // The trigger really was delivered live, before Stop; Stop came from its callback.
      expect(out.callbacks.some((c) => !c.aborted && c.event.text === TRIGGER)).toBe(true);
      expect(out.callbacks.some((c) => c.event.text === LATER)).toBe(false);
      // Both stay as durable evidence.
      expect(out.stored.map((row) => row["text"])).toEqual(
        expect.arrayContaining([TRIGGER, LATER]),
      );
      // Neither reaches an ACP client as an answer chunk once the run is stopped.
      expect(
        out.messages.map((n) => [n.aborted, n.update.sessionUpdate, n.update.content.text]),
      ).toEqual([[false, "agent_message_chunk", EARLY]]);
    },
  );
});

// What a stopping run still reports is journaled like any other read (INV-146):
// its working text exact, its diagnostics masked, while none of it is
// published live or becomes the cancelled attempt's answer. Synthetic
// token-shaped values only, assembled at runtime.
const DRAINED_TOKEN = ["ghp", "Dr4inedWorkingText7Lm2Xv9Rk4Tz8Nw3Bp6H"].join("_");
const DRAINED_WORKING = `Fixture for the auth test: const token = "${DRAINED_TOKEN}";`;
const DRAINED_VENDOR = [
  "sk-proj",
  "Dr4inedVendorDiagnostic",
  "q7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0Y",
].join("-");
const DRAINED_WARNING = ["sk-ant-api03", "Dr4inedNativeWarning7Lm2Xv9Rk4Tz8Nw3Bp6Hs1Jd5Gf0"].join(
  "-",
);
const inJson = (text: string) => JSON.stringify(text).slice(1, -1);

describe("Events read after Stop are exact evidence with masked diagnostics (INV-146, #337)", () => {
  it.each(["ask", "plan", "agent"] as const)(
    "%s retains exact drained finals as evidence, not as the cancelled run's answer",
    async (mode) => {
      // The working text is one the diagnostic masking would change.
      expect(redactSecrets(DRAINED_WORKING)).not.toBe(DRAINED_WORKING);
      const out = await run({
        mode,
        stopText: TRIGGER,
        async *stream(spec) {
          const common = { session_id: spec.session_id, ts: new Date().toISOString() };
          yield { ...common, type: "started" };
          yield { ...common, type: "message", text: EARLY, final: false };
          yield { ...common, type: "message", text: TRIGGER, final: true };
          yield { ...common, type: "message", text: DRAINED_WORKING, final: true };
          // The real Codex producer for a native runtime warning.
          yield* codexNativeWarningEvents(
            "warning",
            { threadId: null, message: `sandbox setup quoted ${DRAINED_WARNING}` },
            spec.session_id,
          )!;
          yield { ...common, type: "error", error: `upstream rejected ${DRAINED_VENDOR}` };
          yield { ...common, type: "completed" };
        },
      });
      expect(out.result.lifecycle).toBe("cancelled");
      expect(out.result.facts.reason).toBe("user_cancelled");
      expect(out.callbacks.some((c) => !c.aborted && c.event.text === TRIGGER)).toBe(true);
      // Nothing read after Stop reaches the live callback or an ACP client.
      expect(out.callbacks.filter((c) => c.aborted)).toEqual([]);
      expect(out.stored.find((p) => p.text === TRIGGER)).toMatchObject({
        final: true,
        after_stop: false,
      });
      expect(out.stored.find((p) => p.text === DRAINED_WORKING)).toMatchObject({
        final: true,
        after_stop: true,
      });
      expect(JSON.stringify(out.acp)).not.toContain(inJson(DRAINED_WORKING));
      expect(out.messages).toContainEqual(
        expect.objectContaining({
          aborted: false,
          update: expect.objectContaining({
            sessionUpdate: "agent_message_chunk",
            content: expect.objectContaining({ text: EARLY }),
          }),
        }),
      );
      for (const n of out.messages)
        expect([EARLY, ...(mode === "agent" ? [TRIGGER] : [])]).toContain(n.update.content.text);
      const { runDir, runId, taskId } = out.result;
      const files = readdirSync(runDir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name));
      const journals = files.filter((file) => file.endsWith("events.jsonl"));
      // The run journal always; ask and plan also keep an attempt journal.
      expect(journals.length).toBeGreaterThanOrEqual(mode === "agent" ? 1 : 2);
      for (const file of journals) {
        const text = readFileSync(file, "utf8");
        expect(text, file).toContain(inJson(DRAINED_WORKING));
        expect(text, file).toContain("upstream rejected");
        expect(text, file).toContain("sandbox setup quoted");
        expect(text, file).not.toContain(DRAINED_VENDOR);
        expect(text, file).not.toContain(DRAINED_WARNING);
      }
      // #307 keeps both complete final events in journal order, with timing and
      // provenance untouched. Other drained events do not become finals.
      const journal = readFileSync(join(runDir, "events.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ line, event: JSON.parse(line) as RunEvent }));
      const finals = journal.filter(({ event }) => {
        const text = event.payload["text"];
        return event.type === "harness.event" && (text === TRIGGER || text === DRAINED_WORKING);
      });
      expect(finals.map(({ event }) => event.payload["text"])).toEqual([TRIGGER, DRAINED_WORKING]);
      const finalMessagesPath = join(runDir, FINAL_MESSAGES_PATH);
      const bytes = readFileSync(finalMessagesPath);
      const [first, ...records] = bytes.toString("utf8").split("\n");
      const header = FinalMessagesHeader.parse(JSON.parse(first!));
      expect(header).toMatchObject({ runId, state: "complete", count: 2 });
      expect(records).toEqual([...finals.map(({ line }) => line), ""]);
      const terminal = journal.find(({ event }) => event.type === "run.failed")!.event;
      expect(header.throughEventSeq).toBeGreaterThanOrEqual(finals[1]!.event.seq!);
      expect(header.throughEventSeq).toBeLessThan(terminal.seq!);
      expect(terminal.payload["final_messages"]).toEqual({
        path: FINAL_MESSAGES_PATH,
        state: "complete",
        count: 2,
        throughEventSeq: header.throughEventSeq,
        bytes: bytes.length,
        sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      });

      const outputPaths = journal
        .filter(({ event }) => event.type === "output.ready")
        .map(({ event }) => event.payload["path"]);
      expect(outputPaths).not.toContain(FINAL_MESSAGES_PATH);
      const record = {
        id: "stop-fixture",
        state: "cancelled",
        runId,
        taskId,
        runDir,
        params: { mode },
      };
      const ordinary = detailFor(record);
      const withEvidence = detailFor(record, [], undefined, null, [], {
        includeFinalMessages: true,
      });
      expect(ordinary).not.toHaveProperty("finalMessages");
      expect(withEvidence.finalMessages).toEqual(terminal.payload["final_messages"]);
      expect(withEvidence.primaryOutput).toEqual(ordinary.primaryOutput);
      expect(withEvidence.summary.outputReadyState).toBe("diagnostic");
      expect(withEvidence.primaryOutput?.path).not.toBe(FINAL_MESSAGES_PATH);

      // The pre-existing retained report is diagnostic too. No other file,
      // including any answer, summary or plan, may contain the drained text.
      const retainedPath = join(runDir, RETAINED_OUTPUT_PATH);
      expect(readFileSync(retainedPath, "utf8")).toContain(DRAINED_WORKING);
      const others = files.filter(
        (file) => !journals.includes(file) && file !== retainedPath && file !== finalMessagesPath,
      );
      expect(others.filter((file) => readFileSync(file, "utf8").includes(DRAINED_TOKEN))).toEqual(
        [],
      );
    },
  );
});

describe("Files written before Stop stay in the captured result (#337)", () => {
  it.each([
    { name: "in-place with a selected scope", inPlace: true, scopePaths: ["README.md"] },
    { name: "in-place over the whole tree", inPlace: true, scopePaths: ["."] },
    { name: "copied with a selected scope", inPlace: false, scopePaths: ["README.md"] },
  ])("$name keeps both files whose events are read only after Stop", async (scope) => {
    const order: Frame[] = [];
    const out = await run({
      mode: "agent",
      stopText: WRITES_DONE,
      inPlace: scope.inPlace,
      scopePaths: scope.scopePaths,
      async *stream(spec, abort) {
        const common = { session_id: spec.session_id, ts: new Date().toISOString() };
        yield { ...common, type: "started" };
        for (const file of ["first.txt", "second.txt"]) {
          writeFileSync(join(spec.cwd, file), `already produced ${file}\n`);
          order.push({ kind: "write", file, aborted: abort.aborted });
        }
        // The callback for this status presses Stop; the file events follow it.
        yield { ...common, type: "status", text: WRITES_DONE };
        for (const file of ["first.txt", "second.txt"]) {
          order.push({ kind: "event", file, aborted: abort.aborted });
          yield { ...common, type: "file_change", payload: { path: file } };
        }
        yield { ...common, type: "completed" };
      },
    });
    expect(out.result.lifecycle).toBe("cancelled");
    // Written before Stop, reported only after it: this is the case under test.
    expect(order).toEqual([
      { kind: "write", file: "first.txt", aborted: false },
      { kind: "write", file: "second.txt", aborted: false },
      { kind: "event", file: "first.txt", aborted: true },
      { kind: "event", file: "second.txt", aborted: true },
    ]);
    expect(out.stored.filter((row) => row["type"] === "file_change")).toHaveLength(2);
    expect(out.captured.map((item) => item.name).sort()).toEqual([
      join("attempts", "a01", "final", "files", "manifest.json"),
      join("final", "files", "manifest.json"),
    ]);
    for (const manifest of out.captured)
      expect(manifest.files, manifest.name).toMatchObject({
        "first.txt": "already produced first.txt\n",
        "second.txt": "already produced second.txt\n",
      });
    if (scope.inPlace)
      for (const file of ["first.txt", "second.txt"])
        expect(existsSync(join(out.root, file))).toBe(true);
  });
});
