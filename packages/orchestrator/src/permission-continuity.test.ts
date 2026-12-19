import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "./inrun-continuity.test-support.js";

describe("typed permission refusal across real attempt/continuity owner", () => {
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
});
