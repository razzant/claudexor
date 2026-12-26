/**
 * Claude on an API key and a setup token with no account row: each credential keeps its own
 * sessions, and a launch must not take the other one's store or session id (INV-034, INV-137).
 * Two ways a turn planned on one credential can reach the CLI with the other: an Auto thread turn
 * whose send elects a different credential than its admission, and a `continueFrom` successor of
 * an API-key run. The budget reads the same admission: Auto on the API key is paid work (INV-061).
 *
 * Real: the Orchestrator, public Continue admission, Claude's route choice (`createClaudeAdapter`)
 * and session custody (`claudeContinuity`). Synthetic: the auth readers and their smokes, the
 * model catalog, and the CLI process, which keeps a transcript under the `CLAUDE_CONFIG_DIR` it is
 * given, refuses to resume one that directory does not hold, and stamps the route and source of
 * the credential it was handed, as the adapter's parser does.
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { recordHarnessMetric } from "@claudexor/budget";
import {
  invalidateDoctorCache,
  type CliRunLoopOptions,
  type HarnessAdapter,
} from "@claudexor/core";
import {
  ControlRunStartRequest,
  HarnessModel,
  type HarnessEvent,
  type RunEvent,
  type RunResumable,
} from "@claudexor/schema";
import { retainedEnvelopeOfRun, WorkspaceManager } from "@claudexor/workspace";
import { continuationForRun } from "../../cli/src/continue-from-run.js";
import { oneShotRunInput } from "../../cli/src/one-shot-run-input.js";
import { claudeProjectDirName } from "../../harness-claude/src/continuity.js";
import { createClaudeAdapter } from "../../harness-claude/src/index.js";
import { Orchestrator } from "./orchestrator.js";

const roots: string[] = [];

beforeEach(() => {
  // The default login's store is empty and private to the test; the operator's is never read.
  const defaultStore = join(process.env.CLAUDEXOR_CONFIG_DIR!, "default-login");
  vi.stubEnv("CLAUDEXOR_CLAUDE_NATIVE_DIR", defaultStore);
  invalidateDoctorCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const transcript = (store: string, cwd: string, session: string) =>
  join(store, "projects", claudeProjectDirName(cwd), `${session}.jsonl`);

/** What the adapter's parser stamps on the events of a process holding each credential. */
const STAMPS = {
  api_key: { credential_route: "managed_api_key", credential_source: "api_key_env" },
  setup_token: { credential_route: "vendor_native", credential_source: "oauth_token_env" },
  login: { credential_route: "vendor_native", credential_source: "native_session" },
} as const;

/** One Claude process: what it was started with and the session it kept. */
interface Launch {
  store: string;
  cwd: string;
  credential: keyof typeof STAMPS;
  model: string | null;
  resume: string | null;
  prompt: string;
  /** Null when the process failed or was stopped before Claude started. */
  session: string | null;
}

function project(claude: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cx-claude-isolation-")));
  roots.push(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  git("add", "README.md");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base");
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({ runtime: { transient_retry: { max_retries: 0 } }, harnesses: { claude } }),
  );
  return root;
}

function claudeHarness() {
  /** The credentials on this machine, and whether the setup token passes its smoke. */
  const auth = { key: true, token: true, tokenSmokes: true };
  const next: {
    /** Runs after admission, before the adapter picks the credential it launches with. */
    atDispatch: (() => void) | null;
    failures: number;
    /** Cancel the next process, before Claude starts or after it has edited the tree. */
    stop: { at: "before_init" | "after_edit"; run: AbortController } | null;
  } = { atDispatch: null, failures: 0, stop: null };
  const launches: Launch[] = [];
  const real = createClaudeAdapter({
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
    anthropicApiKey: () => (auth.key ? "fixture-not-a-real-key" : null),
    claudeOAuthToken: () => (auth.token ? "fixture-not-a-real-token" : null),
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture smoke" }),
    smokeIsolatedOAuthToken: async () => ({ ok: auth.tokenSmokes, detail: "fixture smoke" }),
    runCliHarness: async function* ({
      args,
      env,
      spec,
    }: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
      const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : null);
      const launch: Launch = {
        store: String(env!.CLAUDE_CONFIG_DIR),
        cwd: spec.cwd,
        credential: env!.ANTHROPIC_API_KEY
          ? "api_key"
          : env!.CLAUDE_CODE_OAUTH_TOKEN
            ? "setup_token"
            : "login",
        model: flag("--model"),
        resume: flag("--resume"),
        prompt: spec.prompt,
        session: null,
      };
      launches.push(launch);
      const stop = next.stop;
      next.stop = null;
      if (stop?.at === "before_init") {
        stop.run.abort("user_cancelled");
        return;
      }
      const event = {
        session_id: spec.session_id,
        ts: new Date().toISOString(),
        ...STAMPS[launch.credential],
      };
      let error: string | null = null;
      if (launch.resume && !existsSync(transcript(launch.store, spec.cwd, launch.resume))) {
        error = `No conversation found with session ID: ${launch.resume}`;
      } else if (next.failures > 0) {
        next.failures -= 1;
        error = "fixture model failure";
      }
      if (error) {
        yield { ...event, type: "error", error };
        yield { ...event, type: "completed" };
        return;
      }
      launch.session = launch.resume ?? `fixture-session-${launches.length}`;
      const file = transcript(launch.store, spec.cwd, launch.session);
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(spec.prompt)}\n`);
      yield { ...event, type: "started", payload: { native_session_id: launch.session } };
      if (stop) {
        writeFileSync(join(spec.cwd, "part1.txt"), "first half\n");
        yield { ...event, type: "file_change", payload: { path: "part1.txt" } };
        yield { ...event, type: "message", text: "Half done; the code word is ORCHID." };
        stop.run.abort("user_cancelled");
        return;
      }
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
  const adapter: HarnessAdapter = {
    ...real,
    run: (spec) => {
      next.atDispatch?.();
      return real.run(spec);
    },
    runWithContext: (spec, context) => {
      next.atDispatch?.();
      return real.runWithContext!(spec, context);
    },
  };
  return { adapter, auth, next, launches };
}

const orchestrator = (harness: ReturnType<typeof claudeHarness>) =>
  new Orchestrator({ registry: new Map([["claude", harness.adapter]]), reviewers: [] });

/** Auto Ask turns of one thread, and the directory each credential's turns are planned in. */
function thread(harness: ReturnType<typeof claudeHarness>, repoRoot: string, threadId: string) {
  const turns: { id: string; prompt: string; runId: string }[] = [];
  let recorded: { sessionId: string; profileId: string | null } | null = null;
  const store = (credential: "api_key" | "oauth_token") =>
    new WorkspaceManager(repoRoot).laneHomeEnv(threadId, "claude", null, credential).env
      .CLAUDE_CONFIG_DIR!;
  const stores = { api_key: store("api_key"), setup_token: store("oauth_token") };
  const ask = async (prompt: string, atDispatch: (() => void) | null = null) => {
    Object.assign(harness.auth, { key: true, token: true });
    harness.next.atDispatch = atDispatch;
    const id = `turn-${turns.length + 1}`;
    const head = turns.at(-1)?.id;
    const before = harness.launches.length;
    const events: RunEvent[] = [];
    const result = await orchestrator(harness).run({
      repoRoot,
      mode: "ask",
      prompt,
      harnesses: ["claude"],
      review: false,
      web: "off",
      authPreference: "auto",
      threadId,
      ...(recorded ? { resumeSessions: { claude: recorded } } : {}),
      threadContinuity: {
        turnId: id,
        profileId: null,
        priorTurns: [...turns],
        laneCheckpoints: head ? [{ harness: "claude", profileId: null, turnId: head }] : [],
      },
      onSessionObserved: (_harness, sessionId, _model, profileId) =>
        void (recorded = { sessionId, profileId: profileId ?? null }),
      onEvent: (event) => void events.push(event),
    });
    turns.push({ id, prompt, runId: result.runId });
    return { result, events, launches: harness.launches.slice(before) };
  };
  return { ask, stores };
}

/** One-shot Agent runs, admitted and continued the way the daemon hands them to the engine. */
function oneShots(harness: ReturnType<typeof claudeHarness>, root: string) {
  const records: { runId: string; runDir: string; state: string; params: unknown }[] = [];
  return async (fields: Record<string, unknown>, stop?: AbortController) => {
    const request = ControlRunStartRequest.parse({
      mode: "agent",
      scope: { kind: "project", root },
      execution: { isolation: "envelope" },
      harnesses: ["claude"],
      review: false,
      web: "off",
      ...fields,
    });
    const before = harness.launches.length;
    const events: RunEvent[] = [];
    const result = await orchestrator(harness).run({
      ...oneShotRunInput(request),
      continuation: continuationForRun(request, {
        getByRunId: (id) => records.find((record) => record.runId === id),
      }),
      ...(stop ? { signal: stop.signal } : {}),
      onEvent: (event) => void events.push(event),
    });
    const { runId, runDir, lifecycle } = result;
    records.push({ runId, runDir, state: lifecycle, params: request });
    const terminal = events.find((event) =>
      ["run.completed", "run.failed", "run.blocked"].includes(event.type),
    );
    return {
      result,
      launches: harness.launches.slice(before),
      receipts: events
        .filter((event) => event.type === "run.continuity")
        .map((event) => event.payload["receipt"]),
      resumable: terminal?.payload["resumable"] as RunResumable | undefined,
    };
  };
}

/** An API-key run cancelled after it edited its isolated workspace, which is kept. */
async function stoppedKeyRun(
  harness: ReturnType<typeof claudeHarness>,
  run: ReturnType<typeof oneShots>,
) {
  const stop = new AbortController();
  harness.next.stop = { at: "after_edit", run: stop };
  const stopped = await run({ prompt: "Write both halves.", authPreference: "api_key" }, stop);
  const { result, launches } = stopped;
  expect(result.lifecycle, result.summary).toBe("cancelled");
  expect(launches).toMatchObject([{ credential: "api_key", resume: null }]);
  expect(retainedEnvelopeOfRun(result.runDir, result.runId)).not.toBeNull();
  return { runId: result.runId, key: launches[0]! };
}

it("never launches a turn admitted on the setup token with the API key in the token's store", async () => {
  const harness = claudeHarness();
  const { ask, stores } = thread(harness, project(), "th-token-lost");

  const first = await ask("Remember the code word ORCHID.");
  expect(first.result.lifecycle, first.result.summary).toBe("succeeded");
  expect(first.launches).toMatchObject([
    { credential: "setup_token", store: stores.setup_token, resume: null },
  ]);
  const session = first.launches[0]!.session;

  // Losing the credential the turn does not run on changes nothing.
  const keyLost = await ask("Say it again.", () => void (harness.auth.key = false));
  expect(keyLost.launches).toMatchObject([
    { credential: "setup_token", store: stores.setup_token, resume: session },
  ]);
  expect(keyLost.result.lifecycle, keyLost.result.summary).toBe("succeeded");

  // The token disappears between admission and Claude's own choice of a credential. A typed
  // refusal before launch is correct; so is running the key in the key's own store without the
  // session.
  const tokenLost = await ask("And once more.", () => void (harness.auth.token = false));
  for (const launch of tokenLost.launches) {
    expect(launch.store).toBe(
      launch.credential === "api_key" ? stores.api_key : stores.setup_token,
    );
    if (launch.credential === "api_key") expect(launch.resume).toBeNull();
  }
  if (tokenLost.launches.length === 0) {
    expect(tokenLost.result.lifecycle).not.toBe("succeeded");
    expect(JSON.stringify([tokenLost.events, tokenLost.result.summary])).toContain(
      "admitted_auth_source_unavailable",
    );
  }
});

it("keeps a key-admitted turn's fallback model on the key when the setup token fails its smoke", async () => {
  const harness = claudeHarness();
  harness.auth.tokenSmokes = false;
  harness.next.failures = 1;
  const root = project({ default_model: "sonnet", fallback_model: "opus" });
  const { ask, stores } = thread(harness, root, "th-token-unusable");

  const turn = await ask("Remember the code word ORCHID.");

  expect(turn.events).toContainEqual(
    expect.objectContaining({
      type: "route.fallback.started",
      payload: expect.objectContaining({ fallback_model: "opus" }),
    }),
  );
  expect(turn.launches).toMatchObject([
    { model: "sonnet", credential: "api_key", store: stores.api_key },
    { model: "opus", credential: "api_key", store: stores.api_key, resume: null },
  ]);
  expect(turn.result.lifecycle, turn.result.summary).toBe("succeeded");
});

it("continues a stopped API-key run on the setup token from its evidence, not its session", async () => {
  const harness = claudeHarness();
  const run = oneShots(harness, project());
  const { runId, key } = await stoppedKeyRun(harness, run);

  const successor = await run({ prompt: "Finish it.", continueFrom: runId });

  // Same adopted workspace, so the key's transcript is within reach of the token process.
  expect(successor.launches).toMatchObject([
    { credential: "setup_token", cwd: key.cwd, resume: null },
  ]);
  expect(successor.receipts).toMatchObject([{ carrier: "packet" }]);
  expect(successor.launches[0]!.prompt).toContain("part1.txt");
  expect(successor.launches[0]!.prompt).toContain("ORCHID");
  expect(successor.result.lifecycle, successor.result.summary).toBe("succeeded");
});

it("resumes a stopped API-key run natively when the successor runs on the same key", async () => {
  const harness = claudeHarness();
  const run = oneShots(harness, project());
  const { runId, key } = await stoppedKeyRun(harness, run);

  const successor = await run({
    prompt: "Finish it.",
    continueFrom: runId,
    authPreference: "api_key",
  });

  expect(successor.launches).toMatchObject([
    { credential: "api_key", store: key.store, cwd: key.cwd, resume: key.session },
  ]);
  expect(successor.receipts).toMatchObject([{ carrier: "native" }]);
  expect(successor.result.lifecycle, successor.result.summary).toBe("succeeded");
});

it.each(["auto", "api_key"] as const)(
  "continues an unnamed setup-token run with %s only on its own credential",
  async (authPreference) => {
    const harness = claudeHarness();
    const run = oneShots(harness, project());
    const stop = new AbortController();
    harness.next.stop = { at: "after_edit", run: stop };
    const first = await run({ prompt: "Write both halves." }, stop);
    expect(first.result.lifecycle).toBe("cancelled");
    expect(first.launches).toMatchObject([{ credential: "setup_token", resume: null }]);
    const token = first.launches[0]!;
    expect(token.session).toBeTruthy();
    const next = await run({
      prompt: "Finish it.",
      continueFrom: first.result.runId,
      authPreference,
    });
    const same = authPreference === "auto";
    expect(next.launches).toMatchObject([
      {
        credential: same ? "setup_token" : "api_key",
        cwd: token.cwd,
        resume: same ? token.session : null,
      },
    ]);
    expect(next.receipts).toMatchObject([{ carrier: same ? "native" : "packet" }]);
    if (!same) expect(next.launches[0]!.prompt).toContain("ORCHID");
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  },
);

it.each(["api_key", "auto"] as const)(
  "offers no account move after a same-key successor stopped before Claude started, then continues it with %s",
  async (authPreference) => {
    const harness = claudeHarness();
    const run = oneShots(harness, project());
    const { runId, key } = await stoppedKeyRun(harness, run);
    const stop = new AbortController();
    harness.next.stop = { at: "before_init", run: stop };

    const halted = await run(
      { prompt: "Finish it.", continueFrom: runId, authPreference: "api_key" },
      stop,
    );

    expect(halted.launches).toMatchObject([
      { credential: "api_key", resume: key.session, session: null },
    ]);
    expect(halted.result.lifecycle, halted.result.summary).toBe("cancelled");
    // Only the predecessor's `started` showed that an API key holds this session.
    expect(halted.resumable?.carriers).toContain("native");
    expect(halted.resumable?.carriers).not.toContain("native_moved");
    // It is the run to continue: it says the chain acted and keeps the adopted workspace.
    expect(halted.resumable?.carriers).toContain("packet");
    expect(retainedEnvelopeOfRun(halted.result.runDir, halted.result.runId)).not.toBeNull();

    const next = await run({
      prompt: "Finish it.",
      continueFrom: halted.result.runId,
      authPreference,
    });

    const same = authPreference === "api_key";
    expect(next.launches).toMatchObject([
      same
        ? {
            credential: "api_key",
            store: key.store,
            cwd: key.cwd,
            resume: key.session,
            session: key.session,
          }
        : { credential: "setup_token", cwd: key.cwd, resume: null },
    ]);
    expect(next.receipts).toMatchObject([
      {
        carrier: same ? "native" : "packet",
        from: { runId: halted.result.runId },
        workspace: "same_root",
      },
    ]);
    if (!same) {
      // The halted run did nothing itself: the work comes from the run before it.
      expect(next.launches[0]!.prompt).toContain("part1.txt");
      expect(next.launches[0]!.prompt).toContain("ORCHID");
    }
    expect(next.result.lifecycle, next.result.summary).toBe("succeeded");
  },
);

// Auto stays on the wire of a lane admitted on the API key, so only that admission says who pays:
// here the harness's last attempt ran on a subscription.
it.each([
  { token: false, maxUsd: 0, launched: [] },
  { token: false, maxUsd: 5, launched: ["api_key"] },
  { token: true, maxUsd: 0, launched: ["setup_token"] },
])(
  "budgets an Auto Agent run by its admitted credential (setup token=$token, cap=$maxUsd)",
  async ({ token, maxUsd, launched }) => {
    const harness = claudeHarness();
    harness.auth.token = token;
    const run = oneShots(harness, project());
    recordHarnessMetric(process.env.CLAUDEXOR_CONFIG_DIR!, "claude", { authMode: "local_session" });

    const { result, launches } = await run({
      prompt: "Say hello.",
      paidBudget: { kind: "finite", maxUsd },
    });

    expect(
      launches.map((launch) => launch.credential),
      result.summary,
    ).toEqual(launched);
    if (token) expect(result.lifecycle, result.summary).toBe("succeeded");
    if (launched.length === 0)
      expect(
        new ArtifactStore(result.runDir).readYaml(join(result.runDir, "final", "failure.yaml")),
      ).toMatchObject({ category: "budget", code: "finite_zero" });
  },
);
