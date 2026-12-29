import { describe, expect, it } from "vitest";
import { createFakeHarness } from "@claudexor/harness-fake";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "./inrun-continuity.test-support.js";
import { harnessFailureNextActions } from "./harnessFailure.js";
import { classifyPermissionDenial } from "./transientClassify.js";

describe("typed permission refusal across real attempt/continuity owner", () => {
  it("does not repeat possible command effects on a second harness after unread input", async () => {
    const backup = createFakeHarness("fake-implement");
    const outcome = await run({
      mode: "agent",
      profiles: ["a", "b"],
      input: {
        attempts: 3,
        harnesses: ["fake", backup.id],
        authPreference: "auto",
        effort: undefined,
      },
      others: [backup],
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        yield emit({ type: "tool_call", tool: { name: "read_file", kind: "file" } });
        yield emit({ type: "tool_call", tool: { name: "run_command", kind: "command" } });
        yield emit({
          type: "error",
          error: "Input unavailable",
          payload: { own_input_unread: true },
        });
        yield emit({ type: "completed", payload: { exit_code: 0 } });
      },
    });
    expect(outcome.spawns).toHaveLength(1);
    expect(outcome.rotated).toHaveLength(0);
    expect(outcome.result.lifecycle).toBe("failed");
  });

  it.each([true, false])(
    "suggests checking prior actions before restarting (read refusal reported: %s)",
    (reported) => {
      const failure = classifyPermissionDenial({
        type: "error",
        session_id: "s",
        ts: "",
        payload: { own_input_unread: true },
        permission_denial: reported
          ? { permission: "read_file", source: "agy_result_denied_actions" }
          : undefined,
      });
      const advice = "Before restarting, check which commands ran and what changed";
      expect(harnessFailureNextActions(failure.category, [failure])[0]).toBe(advice);
      expect(harnessFailureNextActions(failure.category, [failure], true)).not.toContain(advice);
    },
  );

  it.each(["ask", "agent"] as const)(
    "does not replay or raise rights after %s permission denial, and retains partial output",
    async (mode) => {
      const outcome = await run({
        mode,
        profiles: ["a", "b"],
        maxRetries: 2,
        script: function* ({ spec, emit }) {
          expect(spec.access).toBe(mode === "ask" ? "readonly" : "workspace_write");
          yield emit({ type: "started", payload: { native_session_id: "fixture-session" } });
          yield emit({ type: "message", text: "Useful partial observation" });
          yield emit({
            type: "error",
            error: "Native read_file permission was auto-denied",
            permission_denial: { permission: "read_file", source: "agy_native_stderr" },
          });
          yield emit({ type: "completed", payload: { exit_code: 0 } });
        },
      });
      expect(outcome.spawns).toHaveLength(1);
      expect(outcome.rotated).toHaveLength(0);
      expect(outcome.resumable).toMatchObject({ cause: "permission_denied" });
      expect(outcome.result.lifecycle).toBe("failed");
      expect(outcome.result.summary).toContain("capability_refused");
      const final = join(outcome.result.runDir, "final");
      expect(readFileSync(join(final, "retained-output.md"), "utf8")).toContain(
        "Useful partial observation",
      );
      expect(existsSync(join(final, "answer.md"))).toBe(false);
    },
  );

  it.each([
    ["a tool", {}, ["m1", "m2"]],
    ["the run's own input", { own_input_unread: true }, ["m1"]],
  ])("a refusal of %s decides whether fallback_model is tried", async (_what, payload, models) => {
    const outcome = await run({
      mode: "ask",
      profiles: ["a"],
      harnessSettings: { fallback_model: "m2" },
      models: async () =>
        ["m1", "m2"].map((id) => ({ id, label: null, context_window: null, routes: null })),
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        yield emit({
          type: "error",
          error: "A read was refused",
          permission_denial: { permission: "read_file", source: "fixture" },
          payload,
        });
        yield emit({ type: "completed", payload: { exit_code: 0 } });
      },
    });
    expect(outcome.result.lifecycle).toBe("failed");
    expect(outcome.spawns.map((spawn) => spawn.model)).toEqual(models);
  });

  it.each([
    ["a tool", {}, 2],
    ["the run's own input", { own_input_unread: true }, 1],
  ])("a refusal of %s decides whether another repair round starts", async (_w, payload, rounds) => {
    const outcome = await run({
      mode: "agent",
      profiles: ["a"],
      input: { attempts: 2 },
      script: function* ({ emit }) {
        yield emit({ type: "started" });
        yield emit({ type: "tool_call", tool: { name: "read_file", kind: "file" } });
        yield emit({
          type: "error",
          error: "A read was refused",
          permission_denial: { permission: "read_file", source: "fixture" },
          payload,
        });
        yield emit({ type: "completed", payload: { exit_code: 0 } });
      },
    });
    expect(outcome.result.lifecycle).toBe("failed");
    expect(outcome.spawns).toHaveLength(rounds);
  });
});
