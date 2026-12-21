import { chmodSync, mkdirSync, statSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectRuntimeDir } from "@claudexor/util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { RunFailure, type HarnessEvent } from "@claudexor/schema";
import { InRunContinuity } from "./inrun-continuity.js";
import { run } from "./inrun-continuity.test-support.js";

// An Ask attempt (the sequential chain or a deep-scan explorer) owns its tries'
// account rows from launch, as an Agent slot does: a throw after its tries
// settled and before its record joins the run (rotation's next lane home,
// finishing the attempt) still names every actual try on the run's terminal,
// once. A try that was cancelled or never ran still has no row.

const OUT_OF_USAGE = "You're out of usage. Switch to Auto.";
type Emit = (ev: Partial<HarnessEvent>) => HarnessEvent;
type Outcome = Awaited<ReturnType<typeof run>>;
const A0 = {
  row: { profileId: "a", attemptId: "a01", tryIndex: 0, phase: "pre_progress" },
  line: `- fake/a · m1 · a01 try 1 · pre progress · unknown_harness_error: ${OUT_OF_USAGE}`,
};
const B1 = {
  row: { profileId: "b", attemptId: "a01", tryIndex: 1, phase: "pre_progress" },
  line: `- fake/b · m1 · a01 try 2 · pre progress · unknown_harness_error: ${OUT_OF_USAGE}`,
};

afterEach(() => vi.restoreAllMocks());

function* refuse(emit: Emit): Generator<HarnessEvent> {
  yield emit({ type: "started" });
  yield emit({ type: "error", error: OUT_OF_USAGE });
  yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
}
function* answer(emit: Emit): Generator<HarnessEvent> {
  yield emit({ type: "started" });
  yield emit({ type: "message", text: "answer from b", final: true });
  yield emit({ type: "completed" });
}
/** Finishing the first attempt rejects once, after every one of its tries settled. */
function failFinishOnce(): () => boolean {
  const finish = InRunContinuity.prototype.finish;
  let thrown = false;
  vi.spyOn(InRunContinuity.prototype, "finish").mockImplementation(async function (
    this: InRunContinuity,
    ...args
  ) {
    if (thrown) return finish.apply(this, args);
    thrown = true;
    throw Object.assign(new Error("fixture: finishing the attempt failed"), { code: "EIO" });
  });
  return () => thrown;
}

/** The failure terminal names exactly `expected`, once, beside its own cause on every surface. */
function expectNamed(o: Outcome, expected: readonly (typeof A0)[], ...causes: RegExp[]) {
  expect(o.result.lifecycle).toBe("failed");
  const failure = RunFailure.parse(
    new ArtifactStore(o.root).readYaml(join(o.result.runDir, "final", "failure.yaml")),
  );
  const event = o.events.find((e) => e.type === "run.failed");
  expect(failure.poolAttempts).toMatchObject(expected.map(({ row }) => row));
  expect(event?.payload["pool_attempts"]).toEqual(failure.poolAttempts);
  const summaryMd = readFileSync(join(o.result.runDir, "final", "summary.md"), "utf8");
  const lines = expected.map(({ line }) => line);
  const error = event?.payload["error"];
  expect(error).toBeTypeOf("string");
  for (const text of [failure.safeMessage, summaryMd, o.result.summary, String(error)]) {
    for (const cause of causes) expect(text).toMatch(cause);
    expect(text.split("\n").filter((line) => line.startsWith("- fake/"))).toEqual(lines);
  }
  return failure;
}

describe("an Ask attempt whose post-try step throws keeps its tries' accounts", () => {
  it.each([
    { name: "chain with a successful second try", input: {}, answerFromB: true, expected: [A0] },
    { name: "chain with two refusals", input: {}, answerFromB: false, expected: [A0, B1] },
    {
      name: "one scout with two refusals",
      input: { deepScan: true, n: 1 },
      answerFromB: false,
      expected: [A0, B1],
    },
  ])(
    "retains the accounts after finish fails in a $name",
    async ({ input, answerFromB, expected }) => {
      const thrown = failFinishOnce();
      const o = await run({
        mode: "ask",
        profiles: ["a", "b"],
        maxRetries: 0,
        input,
        script: function* ({ profile, emit }) {
          if (profile === "b" && answerFromB) yield* answer(emit);
          else yield* refuse(emit);
        },
      });
      expect(thrown()).toBe(true);
      expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
      expectNamed(o, expected, /continuity finish failed: fixture: finishing the attempt failed/);
      if ("deepScan" in input)
        expect(o.result.summary).toContain("a01/fake: continuity finish failed");
    },
  );

  it("chain: an in-stream budget stop and a finish error both reach the terminal", async () => {
    const thrown = failFinishOnce();
    const o = await run({
      mode: "ask",
      profiles: ["a", "b", "c"],
      maxRetries: 0,
      input: {
        // The processing receipt enables the real stream hold; no budget mock.
        processingPreference: "standard",
        paidBudget: { kind: "finite", maxUsd: 1 },
      },
      script: function* ({ profile, emit }) {
        if (profile === "a") return yield* refuse(emit);
        yield emit({ type: "started" });
        yield emit({
          type: "usage",
          usage: { cost_usd: 2, cost_basis: { kind: "cash", source: "fixture" } },
        });
      },
    });
    expect(thrown()).toBe(true);
    expect(o.spawns.map((s) => s.profile)).toEqual(["a", "b"]);
    expect(o.result.facts.reason).toBe("budget_exhausted");
    const budget = /paid budget cap was reached during processing/;
    const finish = /continuity finish failed: fixture: finishing the attempt failed/;
    const failure = expectNamed(o, [A0], budget, finish);
    expect(failure).toMatchObject({ phase: "budget", category: "budget", code: "hard_cap" });
    expect(failure.nextActions[0]).toContain("Raise the per-run budget cap");
  });
});

describe("a thread Ask whose rotation cannot provision the next account's lane home", () => {
  /** While a's refused try runs, `obstruct` acts on the thread's lanes dir. */
  async function rotateInto(obstruct: (threadLanes: string) => void) {
    let threadLanes: string | null = null;
    const o = await run({
      mode: "ask",
      profiles: ["a", "b"],
      maxRetries: 0,
      input: { threadId: "th-lanes" },
      script: function* ({ profile, emit, spec }) {
        if (profile === "a" && threadLanes === null) {
          const lanes = join(projectRuntimeDir(spec.cwd), "lanes", "th-lanes");
          if (spec.env?.["HOME"] !== join(lanes, "fake-a", "home"))
            throw new Error("unexpected lane home before obstruction");
          threadLanes = lanes;
          obstruct(lanes);
        }
        yield* refuse(emit);
      },
    });
    expect(threadLanes).toBe(join(projectRuntimeDir(o.root), "lanes", "th-lanes"));
    expect(o.spawns.map((s) => s.profile)).toEqual(["a"]);
    return o;
  }

  it("a file where b's lane home goes (EEXIST)", async () => {
    const o = await rotateInto((lanes) => {
      mkdirSync(join(lanes, "fake-b", "home"), { recursive: true });
      writeFileSync(join(lanes, "fake-b", "home", ".codex"), "not a directory\n");
    });
    expectNamed(o, [A0], /EEXIST/);
  });

  // Permission bits bind neither root nor Windows directories: skipped there, never passed.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a lanes dir made read-only (EACCES)",
    async () => {
      let locked: string | null = null;
      let mode = 0;
      try {
        const o = await rotateInto((lanes) => {
          mode = statSync(lanes).mode & 0o7777;
          locked = lanes;
          chmodSync(lanes, 0o555);
        });
        expectNamed(o, [A0], /EACCES/);
      } finally {
        if (locked) chmodSync(locked, mode);
      }
    },
  );
});

describe("controls", () => {
  it("an explorer whose record joined before its findings write failed is named once", async () => {
    // The findings file is written by the awaited run-end writer (#688).
    const writeTextAsync = ArtifactStore.prototype.writeTextAsync;
    vi.spyOn(ArtifactStore.prototype, "writeTextAsync").mockImplementation(async function (
      this: ArtifactStore,
      path: string,
      text: string,
    ) {
      if (path.endsWith("a01-error.md"))
        throw Object.assign(new Error("fixture: findings write failed"), { code: "EIO" });
      return writeTextAsync.call(this, path, text);
    });
    const o = await run({
      mode: "ask",
      profiles: ["a", "b"],
      maxRetries: 0,
      input: { deepScan: true, n: 1 },
      script: function* ({ emit }) {
        yield* refuse(emit);
      },
    });
    expectNamed(o, [A0, B1], /fixture: findings write failed/);
  });

  it("a cancelled try whose attempt then fails finishing names no row", async () => {
    const thrown = failFinishOnce();
    const controller = new AbortController();
    const o = await run({
      mode: "ask",
      profiles: ["a", "b"],
      maxRetries: 0,
      input: { signal: controller.signal },
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        yield emit({ type: "error", error: OUT_OF_USAGE });
        controller.abort();
        yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
      },
    });
    expect(thrown()).toBe(true);
    expect(o.spawns.map((s) => s.profile)).toEqual(["a"]);
    expect(o.result.lifecycle).toBe("cancelled");
    const terminal = o.events.find((e) => e.type === "run.failed");
    expect(terminal?.payload).toMatchObject({ lifecycle: "cancelled", pool_attempts: [] });
  });
});
