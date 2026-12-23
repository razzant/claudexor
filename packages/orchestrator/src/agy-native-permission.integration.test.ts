/** Actual AGY parser -> CLI run loop -> adapter -> Orchestrator. Only the vendor
 * executable and admission probes are replaced; no normalized events are injected.
 * The vendor frames are a synthetic reconstruction, not the historical recording
 * (whose normalized seq 20-23 are retained under harness-agy/src/test-support/normalized). */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliRunLoopOptions, HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  type RunEvent,
} from "@claudexor/schema";
import { ArtifactStore } from "@claudexor/artifact-store";
import { createAgyAdapter } from "../../harness-agy/src/index.js";
import { Orchestrator } from "./orchestrator.js";

const fixture = vi.hoisted(() => ({
  frames: [] as unknown[],
  stderr: "",
  spawns: [] as CliRunLoopOptions[],
  /** Per-spawn witness files the synthetic vendor writes when it starts. */
  witnessDir: "",
}));
vi.mock("@claudexor/core", async (original) => {
  const actual = await original<typeof import("@claudexor/core")>();
  return {
    ...actual,
    // The adapter's workspace_write gate reads the core's observation of the program it launches.
    observeHarnessProgram: async () => ({
      selection: { version: "1.5.14" },
      program: null,
      key: "fixture",
    }),
    runCliHarness: (options: CliRunLoopOptions) => {
      const index = fixture.spawns.push(options) - 1;
      const at = options.args.indexOf("--settings");
      const settings = at === -1 ? null : (options.args[at + 1] ?? null);
      // The vendor stand-in records the session-settings bytes it could read at
      // its own start: the policy that process actually ran under.
      const witness = `${fixture.witnessDir}/${index}.json`;
      return actual.runCliHarness({
        ...options,
        bin: process.execPath,
        args: [
          "-e",
          `
      const fs = require('node:fs');
      fs.readFileSync(0);
      const settings = ${JSON.stringify(settings)};
      const bytes = settings !== null && fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
      fs.writeFileSync(${JSON.stringify(witness)}, JSON.stringify({ settings, bytes,home:process.env.HOME }));
      for (const frame of ${JSON.stringify(fixture.frames)}) console.log(JSON.stringify(frame));
      process.stderr.write(${JSON.stringify(fixture.stderr)});
    `,
        ],
      });
    },
  };
});

/** argv without its `--settings <file>` pair, plus what the vendor read from that file. */
function launched(index: number) {
  const args = [...fixture.spawns[index]!.args];
  const at = args.indexOf("--settings");
  if (at !== -1) args.splice(at, 2);
  const seen = JSON.parse(readFileSync(join(fixture.witnessDir, `${index}.json`), "utf8")) as {
    settings: string | null;
    bytes: string | null;
    home: string;
  };
  return { args, ...seen };
}

const narration = "I will read the requested file.";
const diagnostic =
  'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.';
// Evict the diagnostic from both the 40-line ring and 1000-character tail.
const longDiagnostic = diagnostic + "\r\n" + ("later stderr " + "x".repeat(80) + "\n").repeat(55);
const answer =
  'Verified fixture answer.\n\n```json\n{"work_report":{"state":"completed","required_inputs":[]}}\n```';
const roots: string[] = [];
afterEach(() => {
  fixture.spawns.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

async function run(
  mode: "ask" | "agent",
  final: "absent" | "empty" | "answer",
  denied: boolean | string = true,
) {
  const root = mkdtempSync(join(tmpdir(), "cx-agy-permission-"));
  roots.push(root);
  // Outside the repository: an in-place Agent turn must not see witness files in its diff.
  fixture.witnessDir = mkdtempSync(join(tmpdir(), "cx-agy-witness-"));
  roots.push(fixture.witnessDir);
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base"],
    { cwd: root, stdio: "pipe" },
  );
  const configDir = process.env.CLAUDEXOR_CONFIG_DIR!;
  const profiles = ["a", "b"].map((id) => {
    const home = join(configDir, "profiles", `agy-${id}`);
    mkdirSync(home, { recursive: true });
    return CredentialProfile.parse({
      profile_id: id,
      display_name: id,
      harness_id: "agy",
      credential_kind: "config_dir_login",
      isolation_locator: home,
    });
  });
  writeFileSync(
    join(configDir, "config.yaml"),
    JSON.stringify({
      runtime: { transient_retry: { max_retries: 2, initial_delay_ms: 1, max_delay_ms: 2 } },
      credential_profiles: profiles,
      harnesses: { agy: { profile_policy: { limit_action: "rotate" } } },
    }),
  );
  fixture.frames = [
    { event: "init", conversation_id: "fixture", init: { tools: [] } },
    { event: "step_update", step_update: { step_type: "agent_response", text_delta: narration } },
    ...["ACTIVE", "DONE"].map((state) => ({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state,
        tool_info: { name: "view_file", parameters: { TargetFile: "/fixture/input.md" } },
      },
    })),
    ...(final === "absent"
      ? []
      : [
          {
            event: "result",
            result: {
              status: "SUCCESS",
              response: final === "answer" ? answer : "",
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ]),
  ];
  fixture.stderr = typeof denied === "string" ? denied : denied ? diagnostic : "";
  const native = createAgyAdapter({ prepareProfileKeychain: () => undefined });
  const adapter: HarnessAdapter = {
    ...native,
    async discover() {
      return HarnessManifest.parse({
        id: "agy",
        display_name: "AGY fixture",
        kind: "local_cli",
        provider_family: "google",
        capabilities: {
          implement: true,
          explain: true,
          read_files: true,
          work_report_transport: "validated",
          web_policy: "uncontrolled",
        },
        capability_profile: native.capabilityProfile,
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: "agy",
        status: "ok",
        enabled_intents: ["implement", "explain"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      });
    },
    async probeCredentialProfile(profile) {
      return {
        profile_id: profile.profile_id,
        harness_id: "agy",
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        last_verified_at: new Date().toISOString(),
      };
    },
    async models() {
      return [];
    },
  };
  const events: RunEvent[] = [];
  const result = await new Orchestrator({
    registry: new Map([["agy", adapter]]),
    reviewers: [],
    quotaSnapshots: () => [],
  }).run({
    repoRoot: root,
    mode,
    ...(mode === "agent" ? { inPlace: true } : {}),
    prompt: "Read the fixture file and explain it.",
    harnesses: ["agy"],
    review: false,
    web: "auto",
    onEvent: (event) => events.push(event),
  });
  const terminal = events.find((event) =>
    ["run.failed", "run.completed", "run.blocked"].includes(event.type),
  );
  return {
    result,
    events,
    resumable: terminal?.payload["resumable"],
    finalDir: join(result.runDir, "final"),
  };
}

describe("AGY native permission at the actual consumer boundary", () => {
  it.each([
    ["ask", "absent", "short"],
    ["agent", "absent", "short"],
    ["ask", "empty", "short"],
    ["agent", "empty", "short"],
    ["ask", "absent", "evicted"],
    ["agent", "absent", "evicted"],
    ["ask", "empty", "evicted"],
    ["agent", "empty", "evicted"],
  ] as const)(
    "%s/%s/%s: narration + zero exit + native denial is not a final answer or a retry",
    async (mode, final, detail) => {
      const out = await run(mode, final, detail === "evicted" ? longDiagnostic : diagnostic);
      // #818: the adapter continues the same conversation twice (unchanged permissions,
      // the engine note as input), never a fresh replay; every turn is refused again.
      expect(fixture.spawns).toHaveLength(3);
      expect(fixture.spawns[0]!.args).not.toContain("--conversation");
      const first = launched(0);
      if (mode === "ask") expect(first.settings).not.toBeNull();
      // A settings file named on argv existed with content when its process started.
      if (first.settings !== null) expect(first.bytes).toBeTruthy();
      const settingsFiles = new Set([first.settings]);
      for (const [index, spawn] of fixture.spawns.entries()) {
        if (index === 0) continue;
        const next = launched(index);
        // Every other argument as before, in order, then the confirmed conversation.
        expect(next.args.slice(0, -2)).toEqual(first.args);
        expect(next.args.slice(-2)).toEqual(["--conversation", "fixture"]);
        // Equivalent permissions: exactly the bytes Turn 0 ran under, from a fresh
        // private file, never the previous child's (removed when that child exits).
        expect(next.settings === null).toBe(first.settings === null);
        expect(next.bytes).toBe(first.bytes);
        if (next.settings !== null) expect(settingsFiles.has(next.settings)).toBe(false);
        settingsFiles.add(next.settings);
        expect(spawn.input).toContain("ENGINE NOTE (Claudexor continuation");
      }
      // No session-settings file outlives the call.
      for (const file of settingsFiles) if (file !== null) expect(existsSync(file)).toBe(false);
      expect(fixture.spawns[0]!.spec.access).toBe(mode === "ask" ? "readonly" : "workspace_write");
      expect(out.events.filter((event) => event.type === "route.profile.rotated")).toEqual([]);
      expect(out.resumable).toMatchObject({ cause: "permission_denied" });
      expect(out.result.lifecycle).toBe("failed");
      expect(JSON.stringify(out.result)).toContain("capability_refused");
      expect(existsSync(join(out.finalDir, "answer.md"))).toBe(false);
      expect(readFileSync(join(out.finalDir, "summary.md"), "utf8")).not.toContain(narration);
      expect(
        out.events.some(
          (event) => event.type === "output.ready" && event.payload["kind"] === "answer",
        ),
      ).toBe(false);
      // The durable run stream retains the partial observation in both modes.
      const durable = readFileSync(join(out.result.runDir, "events.jsonl"), "utf8");
      expect(durable).toContain(narration);
      const denial = out.events.find((event) => event.payload["permission_denial"]);
      expect(out.events.filter((event) => event.payload["permission_denial"])).toHaveLength(1);
      expect(denial?.payload).toMatchObject({
        type: "error",
        permission_denial: { permission: "read_file", source: "agy_native_stderr" },
        payload: { code: "permission_denied", continuations: 2, continuation_stopped: "exhausted" },
      });
      expect(durable).toContain('"code":"agy_permission_denial_continued"');
      expect(durable).toContain(
        '"permission_denial":{"permission":"read_file","source":"agy_native_stderr"}',
      );
      if (final === "empty") expect(durable).not.toContain("cause unknown");
      expect(
        new Set(
          out.events
            .filter((event) => event.type === "harness.event")
            // Engine-authored status markers (e.g. workspace.release_started)
            // carry released_attempt_id instead of adapter identity fields.
            .filter((event) => event.payload["source"] !== "claudexor")
            .map((event) => event.payload["attempt_id"]),
        ),
      ).toEqual(new Set(["a01"]));
      if (detail === "evicted") {
        const completed = out.events.find((event) => event.payload["type"] === "completed");
        expect(JSON.stringify(completed?.payload["payload"])).not.toContain("jetski:");
      }
    },
  );
  it.each(["ask", "agent"] as const)(
    "%s: a typed final of a turn the native diagnostic says agy ended is not a success (#818)",
    async (mode) => {
      const out = await run(mode, "answer", longDiagnostic);
      expect(fixture.spawns).toHaveLength(3);
      expect(out.result.lifecycle).toBe("failed");
      expect(out.resumable).toMatchObject({ cause: "permission_denied" });
      expect(existsSync(join(out.finalDir, "answer.md"))).toBe(false);
      // The answer text is retained evidence, never the run's answer.
      const durable = readFileSync(join(out.result.runDir, "events.jsonl"), "utf8");
      expect(durable).toContain("Verified fixture answer.");
      expect(durable).toContain('"non_success_result":true');
      expect(out.events.filter((event) => event.payload["permission_denial"])).toHaveLength(1);
      expect(out.events.find((event) => event.payload["permission_denial"])?.payload).toMatchObject(
        {
          type: "error",
          permission_denial: { permission: "read_file", source: "agy_native_stderr" },
        },
      );
    },
  );
  it("generic empty SUCCESS without native evidence does not invent permission denial", async () => {
    const out = await run("ask", "empty", false);
    expect(fixture.spawns.length).toBeGreaterThan(0);
    expect(
      out.events.filter((e) => e.type === "harness.event").map((e) => e.payload),
    ).toContainEqual(
      expect.objectContaining({
        type: "error",
        payload: expect.objectContaining({ code: "agy_empty_success" }),
      }),
    );
    expect(JSON.stringify(out.events)).not.toContain('"permission_denial"');
    expect(out.resumable).not.toMatchObject({ cause: "permission_denied" });
    expect(out.result.lifecycle).toBe("failed");
  });
  it("records the profile HOME the agy child actually received, not the engine HOME", async () => {
    const out = await run("agent", "answer", false);
    expect(out.result.lifecycle).toBe("succeeded");
    const childHome = launched(0).home;
    expect(childHome).toBe(fixture.spawns[0]!.env?.["HOME"]);
    // The adapter resolves the locator: `os.tmpdir()` is a symlink on macOS.
    const profilesDir = realpathSync(join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles"));
    expect(["a", "b"].map((id) => join(profilesDir, `agy-${id}`))).toContain(childHome);
    const attempt = new ArtifactStore(out.result.runDir).readYaml<Record<string, unknown>>(
      join(out.result.runDir, "attempts", "a01", "attempt.yaml"),
    );
    expect(attempt).toMatchObject({ harness_home_isolated: true, harness_home_dir: childHome });
  });
  // The narration is a stream fragment, not a typed final: a stream that ended
  // without its terminal `result` is an honest failure (formerly an Ask success
  // answering with the narration), never an empty "(no output)" success.
  it.each(["ask", "agent"] as const)(
    "%s: no result and no denial is a missing-terminal failure with the narration retained",
    async (mode) => {
      const out = await run(mode, "absent", false);
      expect(out.result.lifecycle).toBe("failed");
      expect(fixture.spawns).toHaveLength(3);
      expect(existsSync(join(out.finalDir, "answer.md"))).toBe(false);
      expect(out.events.some((event) => event.payload["permission_denial"])).toBe(false);
      expect(
        out.events.filter(
          (event) =>
            event.type === "harness.event" &&
            String(event.payload["error"]).includes("agy ended without its terminal result"),
        ).length,
      ).toBe(fixture.spawns.length);
      // The tool step was progress: same-session continuations, never a fresh replay.
      expect(fixture.spawns[0]!.args).not.toContain("--conversation");
      for (const spawn of fixture.spawns.slice(1)) {
        expect(spawn.args).toContain("--conversation");
        expect(spawn.args[spawn.args.indexOf("--conversation") + 1]).toBe("fixture");
      }
      expect(out.resumable).toMatchObject({ cause: "transport" });
      expect(readFileSync(join(out.finalDir, "retained-output.md"), "utf8")).toContain(narration);
    },
  );
});
