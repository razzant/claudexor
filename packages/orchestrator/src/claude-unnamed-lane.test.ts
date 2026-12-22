/**
 * Claude thread turns on a working API key with no account row and no login: which store a
 * turn runs in, which native session it resumes, and when the thread packet carries the history
 * instead (INV-034, INV-137).
 *
 * Real: the Orchestrator, Claude's route choice (`createClaudeAdapter`) and session custody
 * (`claudeContinuity`). Synthetic: the auth readers and their smokes, the model catalog and the
 * CLI process, which keeps a transcript under the `CLAUDE_CONFIG_DIR` it is given and refuses to
 * resume a session that directory does not hold.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CliRunLoopOptions } from "@claudexor/core";
import { HarnessModel, type HarnessEvent, type RunEvent } from "@claudexor/schema";
import { claudeProjectDirName } from "../../harness-claude/src/continuity.js";
import { createClaudeAdapter } from "../../harness-claude/src/index.js";
import { Orchestrator } from "./orchestrator.js";

const roots: string[] = [];

beforeEach(() => {
  // The default login's store is empty and private to the test; the operator's is never read.
  const defaultStore = join(process.env.CLAUDEXOR_CONFIG_DIR!, "default-login");
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", defaultStore);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const transcript = (store: string, cwd: string, session: string) =>
  join(store, "projects", claudeProjectDirName(cwd), `${session}.jsonl`);

/** One Claude process: what it was started with and the session it kept. */
interface Launch {
  store: string;
  cwd: string;
  credential: "api_key" | "setup_token" | null;
  model: string | null;
  resume: string | null;
  prompt: string;
  /** The thread packet file written for this attempt. */
  packet: string | null;
  /** Null when the process failed or was refused. */
  session: string | null;
}

/** One project and thread; each turn is bound to the session the thread last observed. */
function claudeThread(options: {
  setupToken: boolean;
  /** The first process fails before it keeps a session. */
  failFirst?: boolean;
  settings?: Record<string, string>;
}) {
  const repoRoot = mkdtempSync(join(tmpdir(), "cx-claude-unnamed-"));
  roots.push(repoRoot);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(repoRoot, "README.md"), "fixture\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base");
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      runtime: { transient_retry: { max_retries: 0 } },
      harnesses: { claude: options.settings ?? {} },
    }),
  );
  const launches: Launch[] = [];
  const claude = createClaudeAdapter({
    detectVersion: async () => "2.1.261",
    installation: () => ({ path: null, advisory: null }),
    probeReadonlyProfile: async () => ({ supported: true, missingFlags: [], detail: "fixture" }),
    probeEffortLevels: async () => ({ levels: ["high"], live: false }),
    probeModels: async () => ["sonnet", "opus"].map((id) => HarnessModel.parse({ id })),
    probeAccountSwitch: async () => "omitted",
    probeAuthStatus: async () => ({
      loggedIn: false,
      authed: false,
      authMethod: null,
      probeError: null,
    }),
    anthropicApiKey: () => "fixture-not-a-real-key",
    claudeOAuthToken: () => (options.setupToken ? "fixture-not-a-real-token" : null),
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture smoke" }),
    smokeIsolatedOAuthToken: async () => ({ ok: true, detail: "fixture smoke" }),
    runCliHarness: async function* ({
      args,
      env,
      spec,
    }: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
      const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : null);
      const packet = join(spec.input_file_dir!, "THREAD.md");
      const launch: Launch = {
        store: String(env!.CLAUDE_CONFIG_DIR),
        cwd: spec.cwd,
        credential: env!.ANTHROPIC_API_KEY
          ? "api_key"
          : env!.CLAUDE_CODE_OAUTH_TOKEN
            ? "setup_token"
            : null,
        model: flag("--model"),
        resume: flag("--resume"),
        prompt: spec.prompt,
        packet: existsSync(packet) ? readFileSync(packet, "utf8") : null,
        session: null,
      };
      launches.push(launch);
      const event = { session_id: spec.session_id, ts: new Date().toISOString() };
      const missing =
        launch.resume !== null && !existsSync(transcript(launch.store, spec.cwd, launch.resume));
      if (missing || (options.failFirst && launches.length === 1)) {
        const error = missing
          ? `No conversation found with session ID: ${launch.resume}`
          : "fixture model failure";
        yield { ...event, type: "error", error };
        yield { ...event, type: "completed" };
        return;
      }
      launch.session = launch.resume ?? `fixture-session-${launches.length}`;
      const file = transcript(launch.store, spec.cwd, launch.session);
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(spec.prompt)}\n`);
      yield { ...event, type: "started", payload: { native_session_id: launch.session } };
      yield {
        ...event,
        type: "message",
        final: true,
        text: `answer ${launches.length}`,
        payload: { work_report_side_tool: { state: "completed", required_inputs: [] } },
      };
      yield { ...event, type: "completed" };
    },
  });
  const turns: { id: string; prompt: string; runId: string }[] = [];
  let recorded: { sessionId: string; profileId: string | null } | null = null;
  return async (
    prompt: string,
    authPreference: "api_key" | "auto",
    mode: "agent" | "ask" = "ask",
  ) => {
    const turnId = `turn-${turns.length + 1}`;
    const head = turns.at(-1)?.id;
    const before = launches.length;
    const events: RunEvent[] = [];
    const result = await new Orchestrator({
      registry: new Map([["claude", claude]]),
      reviewers: [],
    }).run({
      repoRoot,
      mode,
      ...(mode === "agent" ? { inPlace: true } : {}),
      prompt,
      harnesses: ["claude"],
      review: false,
      web: "off",
      authPreference,
      threadId: "th-claude-unnamed",
      ...(recorded ? { resumeSessions: { claude: recorded } } : {}),
      threadContinuity: {
        turnId,
        profileId: null,
        priorTurns: [...turns],
        laneCheckpoints: head ? [{ harness: "claude", profileId: null, turnId: head }] : [],
      },
      onSessionObserved: (_harness, sessionId, _model, profileId) =>
        void (recorded = { sessionId, profileId: profileId ?? null }),
      onEvent: (event) => void events.push(event),
    });
    turns.push({ id: turnId, prompt, runId: result.runId });
    return { result, events, launches: launches.slice(before), recorded };
  };
}

it("sends the setup-token Auto turn the thread packet, not the API-key turn's session", async () => {
  const ask = claudeThread({ setupToken: true });

  const keyed = await ask("Remember the code word ORCHID.", "api_key");
  expect(keyed.result.lifecycle, keyed.result.summary).toBe("succeeded");
  expect(keyed.launches).toMatchObject([{ credential: "api_key", resume: null }]);
  const key = keyed.launches[0]!;
  // Neither turn names an account, so the recorded id alone cannot tell the two stores apart.
  expect(keyed.recorded).toEqual({ sessionId: key.session, profileId: null });

  const auto = await ask("Which code word was it?", "auto");
  const token = auto.launches[0]!;
  // The key turn's transcript is not where this turn runs, so its id must not be passed.
  expect(existsSync(transcript(token.store, token.cwd, key.session!))).toBe(false);
  expect(auto.launches).toMatchObject([{ credential: "setup_token", resume: null }]);
  expect(auto.events).toContainEqual(
    expect.objectContaining({
      type: "session.continuity",
      payload: expect.objectContaining({ kind: "packet", packet_turns: 1 }),
    }),
  );
  expect(token.prompt).toContain("THREAD.md");
  expect(token.packet).toContain("ORCHID");
  expect(auto.result.lifecycle, auto.result.summary).toBe("succeeded");

  // The session the token turn wrote stays native on the same token.
  const followUp = await ask("Say it once more.", "auto");
  expect(followUp.launches).toMatchObject([
    { credential: "setup_token", store: token.store, resume: token.session, packet: null },
  ]);
  expect(followUp.result.lifecycle, followUp.result.summary).toBe("succeeded");
  const agent = await ask("Repeat the code word without edits.", "auto", "agent");
  expect(agent.launches).toMatchObject([
    { credential: "setup_token", store: token.store, resume: token.session },
  ]);
  expect(agent.result.lifecycle, agent.result.summary).toBe("succeeded");
});

it("resumes the fallback model's answer on the next Ask of a key-only Auto thread", async () => {
  const ask = claudeThread({
    setupToken: false,
    failFirst: true,
    settings: { default_model: "sonnet", fallback_model: "opus" },
  });

  const first = await ask("Remember the code word ORCHID.", "auto");
  expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
  expect(first.launches).toMatchObject([
    { model: "sonnet", credential: "api_key", session: null },
    { model: "opus", credential: "api_key", resume: null },
  ]);
  const answered = first.launches[1]!;
  expect(first.recorded).toEqual({ sessionId: answered.session, profileId: null });

  const next = await ask("Which code word was it?", "auto");
  expect(next.launches).toMatchObject([
    { model: "sonnet", credential: "api_key", store: answered.store, resume: answered.session },
  ]);
  expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
});
