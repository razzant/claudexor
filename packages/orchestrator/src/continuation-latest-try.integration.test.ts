/**
 * Both checkpoint and final-answer packets keep the earlier native try's
 * evidence, including when the last try sends its own narration before the
 * final. Each block belongs to its physical session, even across a resume.
 */
import { describe, expect, it, vi } from "vitest";
vi.mock("@claudexor/schema", () => import("../../schema/src/index.js"));
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  WORK_ORDER,
  chainFixture,
  continuing,
  crash,
  limitStop,
  runLabelled,
} from "./continuation-chain.test-support.js";
import { CONTINUATION_PACKET_SENTINEL } from "./continuation.js";

const count = (text: string, needle: string) => text.split(needle).length - 1;

function expectEarlierTry(evidence: string, session: string, marker: string) {
  expect(session).toMatch(/^ses-.+/);
  const section = evidence
    .split("## Attempt ")
    .find((block) => block.startsWith(`a01 · fake\n\nSession: \`${session}\`\n`));
  expect(section).toBeDefined();
  expect(section).toContain(marker);
}

// Supported sequence: a continued Ask retains one native retry, then the
// retry exhausts context and triggers D16's fresh checkpoint continuation.
// Every fixture and fake session store is under this test's isolated tmp root.
describe("D16 checkpoint keeps evidence from earlier tries of the exhausted attempt", () => {
  it.each([false, true])(
    "retains the earlier native try's report beside the checkpoint (last try narrated: %s)",
    async (narrated) => {
      let earlierSession = "";
      const f = chainFixture({ profiles: ["a"], maxRetries: 1 }, function* (ctx) {
        if (ctx.label === "A") {
          ctx.seed("sid-A");
          yield ctx.emit({ type: "started", payload: { native_session_id: "sid-A" } });
          writeFileSync(join(ctx.cwd, "part1.txt"), "existing predecessor work\n");
          yield ctx.emit({ type: "file_change", payload: { path: "part1.txt" } });
          return yield* limitStop(ctx.emit);
        }
        yield ctx.emit({
          type: "started",
          payload: { native_session_id: ctx.resume ?? "sid-CHECKPOINT" },
        });
        if (ctx.nth === 1) {
          earlierSession = ctx.spec.session_id;
          yield ctx.emit({
            type: "tool_call",
            tool: { name: "Read", kind: "file", target: "auth.ts", use_id: "read-auth" },
          });
          yield ctx.emit({
            type: "tool_result",
            tool: { name: "Read", kind: "file", use_id: "read-auth", status: "ok" },
          });
          yield ctx.emit({
            type: "message",
            text: "EARLIER-TRY-DISCOVERY-712: preserve the old key until migration commits.",
          });
          return yield* crash(ctx.emit);
        }
        if (ctx.nth === 2) {
          if (narrated)
            yield ctx.emit({
              type: "message",
              text: "LAST-TRY-DISCOVERY-921: the cache must be invalidated after migration.",
            });
          yield ctx.emit({
            type: "message",
            text: "EXHAUSTED-TRY-OUTPUT-903: I checked the second module.",
            final: true,
          });
          yield ctx.emit({
            type: "context",
            context: {
              kind: "capacity_exhausted",
              cause: "repeated_refill",
              native_code: null,
              trigger: null,
              pre_tokens: null,
            },
          });
          return yield ctx.emit({ type: "completed" });
        }
        yield ctx.emit({ type: "message", text: "Done", final: true });
        yield ctx.emit({ type: "completed" });
      });
      const a = await runLabelled(f, "A", { inPlace: true, continuation: { retain: true } });
      const b = await runLabelled(f, "B", {
        mode: "ask",
        access: "readonly",
        prompt: "Explain remaining work",
        continuation: continuing(a, WORK_ORDER),
      });
      const spawns = f.spawns.filter((s) => s.label === "B");
      expect(spawns.map((s) => s.resume)).toEqual(["sid-A", "sid-A", null]);
      expect(b.events.some((e) => e.type === "run.continuation")).toBe(true);
      const checkpoint = spawns[2]!.prompt;
      expect(checkpoint).toContain(CONTINUATION_PACKET_SENTINEL);
      expect(checkpoint).toContain(WORK_ORDER);
      expect(count(checkpoint, "EARLIER-TRY-DISCOVERY-712")).toBe(1);
      expect(count(checkpoint, "EXHAUSTED-TRY-OUTPUT-903")).toBe(1);
      const index = checkpoint.indexOf("# Evidence index");
      expect(checkpoint.indexOf("EXHAUSTED-TRY-OUTPUT-903")).toBeLessThan(index);
      expectEarlierTry(checkpoint.slice(index), earlierSession, "EARLIER-TRY-DISCOVERY-712");
      if (narrated) {
        expect(count(checkpoint, "LAST-TRY-DISCOVERY-921")).toBe(1);
        expect(checkpoint.indexOf("LAST-TRY-DISCOVERY-921")).toBeGreaterThan(index);
      }
    },
  );
});

it.each([false, true])(
  "a packet successor preserves the winning attempt's earlier native try output (last try narrated: %s)",
  async (narrated) => {
    let earlierSession = "";
    const f = chainFixture({ profiles: ["a"], maxRetries: 1 }, function* (ctx) {
      if (ctx.label === "A") {
        ctx.seed("sid-A");
        yield ctx.emit({ type: "started", payload: { native_session_id: "sid-A" } });
        yield ctx.emit({
          type: "tool_call",
          tool: { name: "Read", kind: "file", use_id: "read-initial", target: "README.md" },
        });
        return yield* limitStop(ctx.emit);
      }
      yield ctx.emit({ type: "started", payload: { native_session_id: ctx.resume ?? "sid-C" } });
      if (ctx.label === "B" && ctx.nth === 1) {
        earlierSession = ctx.spec.session_id;
        yield ctx.emit({
          type: "tool_call",
          tool: { name: "Read", kind: "file", target: "auth.ts", use_id: "read-auth" },
        });
        yield ctx.emit({
          type: "tool_result",
          tool: { name: "Read", kind: "file", use_id: "read-auth", status: "ok" },
        });
        yield ctx.emit({
          type: "message",
          text: "WINNING-ATTEMPT-EARLY-FACT-477: migration must retain the old authentication key.",
        });
        return yield* crash(ctx.emit);
      }
      if (ctx.label === "B" && narrated)
        yield ctx.emit({
          type: "message",
          text: "LAST-TRY-DISCOVERY-922: the cache must be invalidated after migration.",
        });
      yield ctx.emit({
        type: "message",
        text: ctx.label === "B" ? "WINNING-ATTEMPT-FINAL-738: tests passed." : "Done",
        final: true,
      });
      yield ctx.emit({ type: "completed" });
    });
    const a = await runLabelled(f, "A", { inPlace: true, continuation: { retain: true } });
    const b = await runLabelled(f, "B", {
      mode: "ask",
      access: "readonly",
      prompt: "Explain remaining work",
      continuation: continuing(a, WORK_ORDER),
    });
    expect(b.result.lifecycle).toBe("succeeded");
    expect(f.spawns.filter((s) => s.label === "B").map((s) => s.resume)).toEqual([
      "sid-A",
      "sid-A",
    ]);
    await runLabelled(f, "C", {
      mode: "ask",
      access: "readonly",
      prompt: "Continue by packet",
      continuation: continuing(b, WORK_ORDER, [a], { preference: "packet" }),
    });
    const packet = f.spawns.find((s) => s.label === "C")!;
    expect(packet.resume).toBeNull();
    expect(count(packet.prompt, "WINNING-ATTEMPT-FINAL-738")).toBe(1);
    expect(count(packet.prompt, "WINNING-ATTEMPT-EARLY-FACT-477")).toBe(1);
    const authority = packet.prompt.indexOf("Final answer (final/answer.md, attempt a01):");
    expect(authority).toBeGreaterThan(-1);
    expectEarlierTry(
      packet.prompt.slice(authority),
      earlierSession,
      "WINNING-ATTEMPT-EARLY-FACT-477",
    );
    if (narrated) {
      expect(count(packet.prompt, "LAST-TRY-DISCOVERY-922")).toBe(1);
      expect(authority).toBeLessThan(packet.prompt.indexOf("LAST-TRY-DISCOVERY-922"));
    }
  },
);
