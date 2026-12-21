/**
 * Review repair controls for the continuation evidence contract, on the
 * scripted fake harness (no vendor calls): the usable native carrier is a
 * separate question from the evidence a successor must still receive; a
 * concurrent predecessor's declared terminal source stays authoritative;
 * distinct attempt output survives a winning final answer; a route that
 * cannot read files still receives its complete work order.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
import { readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import { HarnessRunSpec } from "@claudexor/schema";
import {
  WORK_ORDER,
  chainFixture,
  continuing,
  crash,
  limitStop,
  runLabelled,
  type ChainRun,
  type ChainScript,
} from "./continuation-chain.test-support.js";
import { readContinuationEvidence } from "../../workspace/src/continuation-evidence.js";
import { openContinuity } from "./continue-from.js";
import type { InRunContinuityDeps } from "./inrun-continuity-types.js";

const FB_PROSE = "FB-PROSE-7c1: the bug is in parser.ts line 40";
const STEER = "STEER-FB-31: keep the parser.ts public API";

/** Steering the live-message route recorded: admitted, then delivered to one attempt. */
function deliverSteering(run: ChainRun, attemptId: string, text: string): void {
  const file = join(run.result.runDir, "events.jsonl");
  const rows = readFileSync(file, "utf8").trim().split("\n");
  const at = rows.findIndex((line) => /"type":"run\.(failed|completed|blocked)"/.test(line));
  expect(at).toBeGreaterThan(-1);
  const row = (type: string, extra: Record<string, unknown>) =>
    JSON.stringify({
      seq: 0,
      ts: new Date().toISOString(),
      run_id: run.result.runId,
      task_id: "t",
      type,
      payload: { message_id: "m-steer", text, ...extra },
    });
  rows.splice(
    at,
    0,
    row("message.accepted", {}),
    row("message.delivered", { attempt_id: attemptId }),
  );
  writeFileSync(file, rows.join("\n") + "\n");
}

/** A's Agent run: starts `sid-A`, edits, stops on a typed limit. */
const predecessorA: ChainScript = function* ({ label, spec, emit, seed }) {
  if (label !== "A") return;
  seed("sid-A");
  yield emit({ type: "started", observed_model: "m1", payload: { native_session_id: "sid-A" } });
  writeFileSync(join(spec.cwd, "part1.txt"), "first half\n");
  yield emit({ type: "file_change", payload: { path: "part1.txt" } });
  yield* limitStop(emit);
};

/** An attempt that works (a tool call and its result), says something, then dies. */
function* worked(ctx: Parameters<ChainScript>[0], sid: string, prose: string) {
  ctx.seed(sid);
  yield ctx.emit({ type: "started", observed_model: "m1", payload: { native_session_id: sid } });
  yield ctx.emit({
    type: "tool_call",
    tool: { name: "Read", kind: "file", use_id: "r1", target: "parser.ts" },
  });
  yield ctx.emit({
    type: "tool_result",
    tool: { name: "Read", kind: "file", use_id: "r1", status: "ok" },
  });
  yield ctx.emit({ type: "message", text: prose });
  return yield* crash(ctx.emit);
}

const finish: ChainScript = function* (ctx) {
  yield ctx.emit({ type: "started", payload: { native_session_id: ctx.resume ?? "sid-next" } });
  yield ctx.emit({ type: "message", text: "Next run done.", final: true });
  yield ctx.emit({ type: "completed" });
};

describe("a native carrier never hides the evidence it does not hold", () => {
  it("an ordinary Ask fallback's prose and the steering it received reach the successor resuming the worked session", async () => {
    const f = chainFixture({ profiles: ["a"], fallbackModel: "m2" }, function* (ctx) {
      if (ctx.label === "B" && ctx.nth === 1)
        return yield* worked(ctx, "sid-A1", "A1-PARTIAL-PROSE");
      if (ctx.label === "B") {
        ctx.seed("sid-FB");
        yield ctx.emit({
          type: "started",
          observed_model: "m2",
          payload: { native_session_id: "sid-FB" },
        });
        yield ctx.emit({ type: "message", text: FB_PROSE });
        return yield* crash(ctx.emit);
      }
      yield* finish(ctx);
    });
    const b = await runLabelled(f, "B", { mode: "ask", access: "readonly" });
    expect(b.result.lifecycle).toBe("failed");
    deliverSteering(b, "a01-fb", STEER);
    await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Continue",
      continuation: continuing(b, WORK_ORDER),
    });
    const c = f.spawns.find((s) => s.label === "C")!;
    // The worked session stays the legitimate native carrier...
    expect(c.resume).toBe("sid-A1");
    // ...and the facts it never saw arrive as labelled evidence, once, never as a command.
    expect(c.prompt).toContain(FB_PROSE);
    expect(c.prompt.match(/STEER-FB-31/g)).toHaveLength(1);
    expect(c.prompt).toContain("not part of the resumed session");
    // The resumed session already holds its own work: no duplicate.
    expect(c.prompt).not.toContain("A1-PARTIAL-PROSE");
  });

  it("a fallback that never started adds nothing to the resumed session", async () => {
    const f = chainFixture({ profiles: ["a"], fallbackModel: "m2" }, function* (ctx) {
      if (ctx.label === "B" && ctx.nth === 1)
        return yield* worked(ctx, "sid-A1", "A1-PARTIAL-PROSE");
      if (ctx.label === "B") return yield* crash(ctx.emit);
      yield* finish(ctx);
    });
    const b = await runLabelled(f, "B", { mode: "ask", access: "readonly" });
    await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Continue",
      continuation: continuing(b, WORK_ORDER),
    });
    const c = f.spawns.find((s) => s.label === "C")!;
    expect(f.spawns.filter((s) => s.label === "B").map((s) => s.model)).toEqual(["m1", "m2"]);
    expect(
      b.events
        .filter((e) => e.type === "harness.event" && e.payload["type"] === "started")
        .map((e) => e.payload["attempt_id"]),
    ).toEqual(["a01"]);
    expect(c.resume).toBe("sid-A1");
    expect(c.prompt).not.toContain("not part of the resumed session");
  });

  it("a continued run's prose-only fallback is not lost to an older carrier (A -> B(a01, fallback) -> C)", async () => {
    const f = chainFixture({ profiles: ["a"], fallbackModel: "m2" }, function* (ctx) {
      if (ctx.label === "A") return yield* predecessorA(ctx);
      if (ctx.label === "B" && ctx.nth === 1) return yield* worked(ctx, "sid-A", "B-A01-PROSE");
      if (ctx.label === "B") {
        ctx.seed("sid-FB");
        yield ctx.emit({
          type: "started",
          observed_model: "m2",
          payload: { native_session_id: "sid-FB" },
        });
        yield ctx.emit({ type: "message", text: FB_PROSE });
        return yield* crash(ctx.emit);
      }
      yield* finish(ctx);
    });
    const a = await runLabelled(f, "A", { inPlace: true, continuation: { retain: true } });
    const b = await runLabelled(f, "B", {
      mode: "ask",
      access: "readonly",
      prompt: "Explain what is left",
      continuation: continuing(a, WORK_ORDER),
    });
    deliverSteering(b, "a01-fb", STEER);
    await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Continue",
      continuation: continuing(b, `${WORK_ORDER}\n\nExplain what is left`, [a]),
    });
    const c = f.spawns.find((s) => s.label === "C")!;
    // The fallback's own record is narration only: its inherited `acted` does not
    // make it the carrier, so B's block keeps the worked native session.
    expect(b.resumable).toMatchObject({ session: { nativeSessionId: "sid-A" } });
    expect(c.resume).toBe("sid-A");
    const outside = c.prompt.slice(c.prompt.indexOf("not part of the resumed session"));
    expect(outside).toContain(FB_PROSE);
    expect(c.prompt.match(/STEER-FB-31/g)).toHaveLength(1);
    expect(outside).toContain(STEER);
    expect(c.prompt).not.toContain("B-A01-PROSE");
  });

  it("a continued run's idle fallback that received steering never evicts the worked session", async () => {
    const f = chainFixture({ profiles: ["a"], fallbackModel: "m2" }, function* (ctx) {
      if (ctx.label === "A") return yield* predecessorA(ctx);
      if (ctx.label === "B" && ctx.nth === 1) return yield* worked(ctx, "sid-A", "B-A01-PROSE");
      if (ctx.label === "B") {
        ctx.seed("sid-FB");
        yield ctx.emit({ type: "started", payload: { native_session_id: "sid-FB" } });
        return yield* crash(ctx.emit);
      }
      yield* finish(ctx);
    });
    const a = await runLabelled(f, "A", { inPlace: true, continuation: { retain: true } });
    const b = await runLabelled(f, "B", {
      mode: "ask",
      access: "readonly",
      prompt: "Explain what is left",
      continuation: continuing(a, WORK_ORDER),
    });
    expect(b.result.lifecycle).toBe("failed");
    // The fallback's block still offers `packet`: the chain acted, so a re-brief stays possible.
    expect(b.resumable).toMatchObject({
      carriers: expect.arrayContaining(["native", "packet"]),
      session: { nativeSessionId: "sid-A" },
    });
    deliverSteering(b, "a01-fb", STEER);
    const c = await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Continue",
      continuation: continuing(b, `${WORK_ORDER}\n\nExplain what is left`, [a]),
    });
    const spawn = f.spawns.find((s) => s.label === "C")!;
    expect(spawn.resume).toBe("sid-A");
    expect(c.receipts[0]).toMatchObject({
      carrier: "native",
      from: { runId: b.result.runId, attemptId: "a01" },
    });
    expect(spawn.prompt.match(/STEER-FB-31/g)).toHaveLength(1);
    expect(spawn.prompt.slice(spawn.prompt.indexOf("not part of the resumed session"))).toContain(
      STEER,
    );
    expect(spawn.prompt).not.toContain("may not have been delivered");
  });
});

describe("a packet keeps every attempt's output once and labels the final answer", () => {
  it("a winning fallback answer does not erase the earlier attempt's distinct output", async () => {
    const f = chainFixture({ profiles: ["a"], fallbackModel: "m2" }, function* (ctx) {
      if (ctx.label === "A") return yield* predecessorA(ctx);
      if (ctx.label === "B" && ctx.nth === 1)
        return yield* worked(ctx, "sid-A", "B-A01-DISTINCT-PROSE");
      if (ctx.label === "B") {
        ctx.seed("sid-FB");
        yield ctx.emit({
          type: "started",
          observed_model: "m2",
          payload: { native_session_id: "sid-FB" },
        });
        yield ctx.emit({ type: "message", text: "FB-FINAL-ANSWER-9d", final: true });
        return yield ctx.emit({ type: "completed" });
      }
      yield* finish(ctx);
    });
    const a = await runLabelled(f, "A", { inPlace: true, continuation: { retain: true } });
    const b = await runLabelled(f, "B", {
      mode: "ask",
      access: "readonly",
      prompt: "Explain what is left",
      continuation: continuing(a, WORK_ORDER),
    });
    expect(b.result.lifecycle).toBe("succeeded");
    await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Packet please",
      continuation: continuing(b, `${WORK_ORDER}\n\nExplain what is left`, [a], {
        preference: "packet",
      }),
    });
    const c = f.spawns.find((s) => s.label === "C")!;
    expect(c.resume).toBeNull();
    expect(c.prompt).toContain("B-A01-DISTINCT-PROSE");
    expect(c.prompt.match(/FB-FINAL-ANSWER-9d/g)).toHaveLength(1);
    expect(c.prompt).toContain("Final answer (final/answer.md");
  });
});

// Also exercise the case where the second candidate emits no events until
// the first ends. That delay never establishes serial lineage.
async function raceA(
  delayed: boolean,
): Promise<{ f: ReturnType<typeof chainFixture>; a: ChainRun }> {
  const f = chainFixture({ profiles: ["a"] }, function* (ctx) {
    if (ctx.label === "C") return yield* finish(ctx);
    const second = ctx.cwd.includes(`${sep}a02${sep}`);
    const sid = second ? "sid-independent-two" : "sid-independent-one";
    ctx.seed(sid);
    yield ctx.emit({ type: "started", payload: { native_session_id: sid } });
    yield ctx.emit({
      type: "tool_call",
      tool: { name: "Read", kind: "file", use_id: "r", target: second ? "two.ts" : "one.ts" },
    });
    yield ctx.emit({
      type: "message",
      text: second ? "INDEPENDENT-ALTERNATIVE-TWO" : "DECLARED-CANDIDATE-ONE",
    });
    yield* crash(ctx.emit);
  });
  if (delayed) {
    let release!: () => void;
    const firstEnded = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = f.adapter.run.bind(f.adapter);
    f.adapter.run = async function* (spec) {
      const second = spec.cwd.includes(`${sep}a02${sep}`);
      if (second && f.label.current === "A") await firstEnded;
      try {
        yield* original(spec);
      } finally {
        if (!second) release();
      }
    };
  }
  const a = await runLabelled(f, "A", { n: 2, review: undefined });
  return { f, a };
}

describe("a concurrent predecessor's other candidate is separate evidence, never inferred lineage", () => {
  it.each([true, false])(
    "the successor resumes the declared session and receives the other candidate as attributed evidence (delayed peer: %s)",
    async (delayed) => {
      const { f, a } = await raceA(delayed);
      // A terminal's declared session decides what is carried. Candidate timing
      // cannot hide the peer's separate evidence.
      expect(a.result.lifecycle).toBe("failed");
      expect(a.resumable).toMatchObject({ session: { nativeSessionId: "sid-independent-one" } });
      const evidence = readContinuationEvidence(a.result.runDir);
      expect(evidence.held?.capsule.nativeSessionId).toBe("sid-independent-one");
      expect([...evidence.attempts].sort()).toEqual(["a01", "a02"]);
      expect(evidence.uncovered).toEqual(["a02"]);
      await runLabelled(f, "C", { continuation: continuing(a, WORK_ORDER), inPlace: true });
      const c = f.spawns.find((s) => s.label === "C")!;
      expect(c.resume).toBe("sid-independent-one");
      const at = c.prompt.indexOf("It is not part of the resumed session's history");
      expect(at).toBeGreaterThan(-1);
      const outside = c.prompt.slice(at);
      expect(outside).toContain("## Attempt a02");
      expect(outside).toContain("INDEPENDENT-ALTERNATIVE-TWO");
      expect(outside).toContain("- Read — two.ts (unresolved: no result recorded) · attempt a02");
      expect(c.prompt.match(/INDEPENDENT-ALTERNATIVE-TWO/g)).toHaveLength(1);
      // The resumed session holds its own work: nothing of it is replayed.
      expect(c.prompt).not.toContain("DECLARED-CANDIDATE-ONE");
      expect(c.prompt).not.toContain("one.ts");
    },
  );

  it("a packet successor keeps both candidates, each attributed to its attempt", async () => {
    const { f, a } = await raceA(true);
    await runLabelled(f, "C", {
      continuation: continuing(a, WORK_ORDER, [], { preference: "packet" }),
      inPlace: true,
    });
    const c = f.spawns.find((s) => s.label === "C")!;
    expect(c.resume).toBeNull();
    const sections = c.prompt.split("## Attempt ");
    expect(sections.find((block) => block.startsWith("a01 · fake\n"))).toContain(
      "DECLARED-CANDIDATE-ONE",
    );
    expect(sections.find((block) => block.startsWith("a02 · fake\n"))).toContain(
      "INDEPENDENT-ALTERNATIVE-TWO",
    );
    expect(c.prompt).toContain("- Read — one.ts (unresolved: no result recorded) · attempt a01");
    expect(c.prompt).toContain("- Read — two.ts (unresolved: no result recorded) · attempt a02");
  });
});

describe("a concurrent predecessor keeps its declared terminal source", () => {
  it("an n=1 successor of a failed n=2 Agent race resumes the session its terminal block names", async () => {
    const f = chainFixture({ profiles: ["a"] }, function* (ctx) {
      if (ctx.label === "A") {
        const second = ctx.cwd.includes(`${sep}a02${sep}`);
        const sid = second ? "sid-R2" : "sid-R1";
        ctx.seed(sid);
        yield ctx.emit({ type: "started", payload: { native_session_id: sid } });
        if (second) {
          yield ctx.emit({
            type: "tool_call",
            tool: { name: "Read", kind: "file", use_id: "x", target: "a" },
          });
          yield ctx.emit({
            type: "tool_result",
            tool: { name: "Read", kind: "file", use_id: "x", status: "ok" },
          });
        }
        return yield* crash(ctx.emit);
      }
      yield* finish(ctx);
    });
    // best-of needs the review stage enabled (run-strategy); both candidates die before it.
    const a = await runLabelled(f, "A", { n: 2, review: undefined });
    expect(a.result.lifecycle).toBe("failed");
    const declared = (a.resumable?.["session"] as { nativeSessionId: string } | null)
      ?.nativeSessionId;
    expect(declared).toBe("sid-R1");
    await runLabelled(f, "C", { continuation: continuing(a, WORK_ORDER), inPlace: true });
    expect(f.spawns.find((s) => s.label === "C")!.resume).toBe(declared);
  });
});

describe("a route that cannot read files receives the complete work order", () => {
  it("a raw-context-packet successor gets the whole work order inline, not only a path", async () => {
    const long = `${WORK_ORDER}\n${"Requirement line. ".repeat(600)}\nREQUIRED-TAIL-OF-THE-WORK-ORDER`;
    const f = chainFixture({ profiles: ["a"] }, predecessorA);
    const a = await runLabelled(f, "A", {
      inPlace: true,
      prompt: long,
      continuation: { retain: true },
    });
    const plan = async (implementationTransport: "workspace" | "git_patch_envelope") => {
      const runDir = join(f.root, `.successor-${implementationTransport}`);
      const deps = {
        adapter: { id: "raw" },
        runId: "run-successor",
        attemptId: "a01",
        runDir,
        attemptDir: join(runDir, "attempts", "a01"),
        cwd: f.root,
        workspace: { kind: "in_place", root: f.root },
        workOrder: "Finish",
        firstPrompt: "Finish",
        registry: [],
        route: { adapter: { id: "raw" }, knownModels: [], implementationTransport },
        newSessionId: () => "ses-y",
        emit: () => {},
        thread: null,
      } as unknown as InRunContinuityDeps;
      const opened = await openContinuity(deps, {
        spec: HarnessRunSpec.parse({
          session_id: "ses-x",
          intent: "implement",
          prompt: "Finish",
          cwd: f.root,
          access: "workspace_write",
        }),
        continuation: continuing(a, long),
        store: new ArtifactStore(f.root),
        telemetry: { requestedModel: null },
      });
      return opened.spec.prompt;
    };
    // A file-capable route keeps the bounded index plus the readable path.
    const workspace = await plan("workspace");
    expect(workspace).not.toContain("REQUIRED-TAIL-OF-THE-WORK-ORDER");
    const path = join(f.root, ".successor-workspace", "context", "work-order.md");
    expect(workspace).toContain(`- Complete work order: ${path}`);
    expect(readFileSync(path, "utf8")).toContain(long);
    const readless = await plan("git_patch_envelope");
    expect(readless).toContain(long);
    expect(readless.match(/REQUIRED-TAIL-OF-THE-WORK-ORDER/g)).toHaveLength(1);
  });
});

// On this path a Read started but never returned a result. That still counts
// as work, independent of the later fallback's own text and steering.
it.each(["report", "steering", "answer"] as const)(
  "preserves %s across a fallback after an unfinished Read",
  async (kind) => {
    const answer = kind === "answer";
    const partial = "FALLBACK-ONLY-FACT: the auth failure comes from the expired token.";
    const instruction =
      "STEER-ONLY-TO-FALLBACK: preserve the old authentication key until migration completes";
    const first = "B-FIRST-DISTINCT-FACT: settings use the persisted migration version.";
    const second = "B-SECOND-DISTINCT-FACT: tests are ready.";
    const f = chainFixture({ profiles: ["a"], fallbackModel: "m2" }, function* (ctx) {
      if (ctx.label === "A") {
        ctx.seed("sid-A");
        yield ctx.emit({ type: "started", payload: { native_session_id: "sid-A" } });
        yield ctx.emit({
          type: "tool_call",
          tool: { name: "Read", kind: "file", use_id: "r1", target: "README.md" },
        });
        return yield* limitStop(ctx.emit);
      }
      if (ctx.label === "B" && ctx.nth === 1) {
        yield ctx.emit({ type: "started", payload: { native_session_id: "sid-A" } });
        yield ctx.emit({
          type: "tool_call",
          tool: { name: "Read", kind: "file", use_id: "r2", target: "README.md" },
        });
        if (answer) yield ctx.emit({ type: "message", text: first });
        return yield* crash(ctx.emit);
      }
      if (ctx.label === "B") {
        ctx.seed("sid-FB");
        yield ctx.emit({ type: "started", payload: { native_session_id: "sid-FB" } });
        if (answer) {
          yield ctx.emit({ type: "message", text: second, final: true });
          return yield ctx.emit({ type: "completed" });
        }
        if (kind === "report") yield ctx.emit({ type: "message", text: partial });
        return yield* crash(ctx.emit);
      }
      yield ctx.emit({ type: "started", payload: { native_session_id: ctx.resume ?? "sid-C" } });
      yield ctx.emit({ type: "message", final: true, text: "done" });
      yield ctx.emit({ type: "completed" });
    });
    const a = await runLabelled(f, "A", { inPlace: true, continuation: { retain: true } });
    const b = await runLabelled(f, "B", {
      mode: "ask",
      access: "readonly",
      prompt: "Explain what remains",
      continuation: continuing(a, WORK_ORDER),
    });
    expect(f.spawns.filter((s) => s.label === "B").map((s) => s.model)).toEqual(["m1", "m2"]);
    expect(
      b.events
        .filter((e) => e.type === "harness.event" && e.payload["type"] === "started")
        .map((e) => e.payload["attempt_id"]),
    ).toEqual(["a01", "a01-fb"]);
    expect(b.result.lifecycle).toBe(answer ? "succeeded" : "failed");
    if (kind === "steering") deliverSteering(b, "a01-fb", instruction);
    await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Continue",
      continuation: continuing(b, WORK_ORDER, [a], answer ? { preference: "packet" } : {}),
    });
    const c = f.spawns.find((s) => s.label === "C")!;
    if (answer) {
      expect(c.resume).toBeNull();
      expect(c.prompt).toContain("Final answer (final/answer.md, attempt a01-fb):");
      expect(c.prompt.split(first)).toHaveLength(2);
      expect(c.prompt.split(second)).toHaveLength(2);
    } else {
      expect(c.resume).toBe("sid-A");
      const fact = kind === "report" ? partial : instruction;
      expect(c.prompt.split(fact)).toHaveLength(2);
      expect(c.prompt).toContain("not part of the resumed session");
    }
  },
);
