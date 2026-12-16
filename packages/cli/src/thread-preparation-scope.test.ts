/** run-deadline/1: the warden takes over a thread preparation's scope before its first Git child. */
import { describe, expect, it } from "vitest";
import { onChildProcessRegistered, runCaptureRaw } from "@claudexor/core";
import type { DaemonRunScopeIndex } from "./run-scope-index.js";
import {
  preparationGitCapability,
  threadPreparationScope,
  withinPreparationScope,
} from "./thread-preparation-scope.js";

const MARKER = `CLAUDEXOR_RUN_SCOPE_${"f".repeat(32)}`;

function index(log: string[]): DaemonRunScopeIndex {
  return {
    open: async () => {
      log.push("open");
      return { marker: MARKER };
    },
    settle: async () => {
      log.push("settle");
      return { settled: true } as never;
    },
    list: () => [],
  } as unknown as DaemonRunScopeIndex;
}

describe("threadPreparationScope deadline hand-off", () => {
  it("refuses the preparation when the hand-off fails, and settles what it opened", async () => {
    const log: string[] = [];
    const scope = threadPreparationScope(index(log), "job-1", async () => {
      throw Object.assign(new Error("deadline passed"), { code: "run_deadline_expired" });
    });
    await expect(
      withinPreparationScope(scope, true, async () => {
        log.push("work");
      }),
    ).rejects.toMatchObject({ code: "run_deadline_expired" });
    expect(log).toEqual(["open", "settle"]);
  });
});

describe("a thread turn's Git preflight", () => {
  it("opens the preparation scope once, hands it over, then launches the probe child inside it", async () => {
    const log: string[] = [];
    const scope = threadPreparationScope(index(log), "job-1", async (marker) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      log.push(`attach ${marker}`);
    });
    const registered: Array<string | undefined> = [];
    const stop = onChildProcessRegistered((child) => {
      log.push("launch");
      registered.push(child.scopeMarker);
    });
    try {
      const signal = new AbortController().signal;
      const capability = preparationGitCapability(scope, signal, async (deps) => {
        expect(log).toEqual(["open", `attach ${MARKER}`]);
        expect(deps?.abortSignal).toBe(signal);
        // The probe's own launch, as `probeGitCapability` makes it (no marker in its env).
        await runCaptureRaw(process.execPath, ["-e", ""], { timeoutMs: 10_000 });
        return { status: "available", version: "git version x", detail: null, remediation: null };
      });
      await capability();
      // The worktree preparation that follows reuses the same scope.
      await expect(scope.openScope()).resolves.toEqual({ marker: MARKER });
    } finally {
      stop();
    }
    expect(log).toEqual(["open", `attach ${MARKER}`, "launch"]);
    expect(registered).toEqual([MARKER]);
  });
});
