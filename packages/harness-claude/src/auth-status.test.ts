import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindCredentialMutationWindow, type SpawnOptions } from "@claudexor/core";
import {
  CLAUDE_AUTH_STATUS_CACHE_TTL_MS,
  CLAUDE_AUTH_STATUS_TOTAL_TIMEOUT_MS,
  clearClaudeAuthStatusCache,
  probeClaudeAuthStatus,
} from "./auth-status.js";

function result(
  stdout: string,
  over: Partial<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> = {},
) {
  return {
    code: 0,
    signal: null,
    stdout,
    stderr: "",
    ...over,
  };
}

const options = (runCapture: Parameters<typeof probeClaudeAuthStatus>[1]["runCapture"]) => ({
  env: {},
  configDir: "/owned/profiles/work",
  runCapture,
});

describe("Claude auth-status resilience", () => {
  beforeEach(() => clearClaudeAuthStatusCache());
  afterEach(() => vi.restoreAllMocks());

  it("coalesces concurrent probes for one exact store", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      await gate;
      return result('{"loggedIn":true,"authMethod":"claude.ai"}');
    };

    const first = probeClaudeAuthStatus("/bin/claude", options(runCapture));
    const second = probeClaudeAuthStatus("/bin/claude", options(runCapture));
    await vi.waitFor(() => expect(calls).toBe(1));
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      { loggedIn: true, authed: true, authMethod: "claude.ai", probeError: null },
      { loggedIn: true, authed: true, authMethod: "claude.ai", probeError: null },
    ]);
  });

  it("does not coalesce different exact profile stores", async () => {
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      return result('{"loggedIn":true,"authMethod":"claude.ai"}');
    };
    const first = probeClaudeAuthStatus("/bin/claude", options(runCapture));
    const second = probeClaudeAuthStatus("/bin/claude", {
      ...options(runCapture),
      configDir: "/owned/profiles/other",
    });
    await Promise.all([first, second]);
    expect(calls).toBe(2);
  });

  it("retries once for a transport failure, then accepts a typed verdict", async () => {
    let clock = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let calls = 0;
    const timeouts: number[] = [];
    const runCapture = async () => {
      calls += 1;
      clock += 100;
      return calls === 1
        ? result("", { code: null, signal: "SIGKILL" })
        : result('{"loggedIn":true,"authMethod":"claude.ai"}');
    };
    const captureWithTimeout = async (_bin: string, _args: string[], opts?: SpawnOptions) => {
      timeouts.push(opts?.timeoutMs ?? -1);
      return runCapture();
    };
    const probe = await probeClaudeAuthStatus("/bin/claude", options(captureWithTimeout));
    expect(probe).toEqual({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
    });
    expect(calls).toBe(2);
    expect(CLAUDE_AUTH_STATUS_TOTAL_TIMEOUT_MS).toBe(10_000);
    expect(timeouts).toEqual([10_000, 9_900]);
  });

  it.each([false, true])(
    "does not retry or hide a vendor error (prior success %s)",
    async (warm) => {
      if (warm) {
        const first = await probeClaudeAuthStatus(
          "/bin/claude",
          options(async () => result('{"loggedIn":true,"authMethod":"claude.ai"}')),
        );
        expect(first.authed).toBe(true);
      }
      let calls = 0;
      const runCapture = async () => {
        calls += 1;
        return result("", { code: 1, stderr: "Error: authentication rejected (401)" });
      };
      const probe = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      expect(calls).toBe(1);
      expect(probe.authed).toBe(false);
      expect(probe.stale).toBeUndefined();
      expect(probe.probeError).toContain("authentication rejected (401)");
    },
  );

  it.each(["EFTYPE", "ENOEXEC"])(
    "treats a %s launch failure as structural: one attempt and no last-known-good",
    async (code) => {
      let calls = 0;
      const runCapture = async () => {
        calls += 1;
        if (calls === 1) return result('{"loggedIn":true,"authMethod":"claude.ai"}');
        throw Object.assign(new Error(`Cannot launch /bin/claude (${code})`), { code });
      };
      await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      const probe = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      expect(calls).toBe(2);
      expect(probe.stale).toBeUndefined();
      expect(probe).toMatchObject({
        authed: false,
        probeError: `Cannot launch /bin/claude (${code})`,
      });
    },
  );

  it.each(["EACCES", "EBUSY", "ENOENT", "UNKNOWN"])(
    "keeps a %s spawn failure transient: one retry, then last-known-good",
    async (code) => {
      let calls = 0;
      const runCapture = async () => {
        calls += 1;
        if (calls === 1) return result('{"loggedIn":true,"authMethod":"claude.ai"}');
        throw Object.assign(new Error(`spawn /bin/claude ${code}`), { code });
      };
      await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      const probe = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      expect(calls).toBe(3);
      expect(probe).toMatchObject({ authed: true, stale: true, probeError: null });
    },
  );

  it("does not accept a typed verdict flushed by a signaled child", async () => {
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      return result('{"loggedIn":true,"authMethod":"claude.ai"}', {
        code: null,
        signal: "SIGKILL",
      });
    };
    const probe = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(calls).toBe(2);
    expect(probe).toMatchObject({
      loggedIn: false,
      authed: false,
      probeError: expect.stringContaining('"loggedIn":true'),
    });
    expect(probe.stale).toBeUndefined();
  });

  it("uses the bounded last-known-good verdict only after transport retry fails", async () => {
    let clock = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      return calls === 1
        ? result('{"loggedIn":true,"authMethod":"claude.ai"}')
        : result("", { code: null, signal: "SIGKILL" });
    };
    await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    const stale = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(calls).toBe(3);
    expect(stale).toMatchObject({ loggedIn: true, authed: true, stale: true, probeError: null });
    expect(stale.staleAgeMs).toBe(0);
    // Stale observations must not extend the minute from the actual login.
    expect(CLAUDE_AUTH_STATUS_CACHE_TTL_MS).toBe(60_000);
    clock += 60_000;
    const last = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(last).toMatchObject({ stale: true, authed: true, staleAgeMs: 60_000 });
    expect(calls).toBe(5);
    clock++;
    const expired = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(expired.stale).toBeUndefined();
    expect(expired.authed).toBe(false);
    expect(expired.probeError).toContain("SIGKILL");
    expect(calls).toBe(7);
  });

  it("clears LKG on a clean logout, so a later transport error cannot resurrect it", async () => {
    let clock = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      if (calls === 1) return result('{"loggedIn":true,"authMethod":"claude.ai"}');
      if (calls === 2) return result('{"loggedIn":false,"authMethod":"none"}', { code: 1 });
      return result("", { code: null, signal: "SIGKILL" });
    };
    await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    const loggedOut = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(loggedOut).toMatchObject({ loggedIn: false, authed: false, probeError: null });
    const afterLogout = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(afterLogout.stale).toBeUndefined();
    expect(afterLogout.probeError).toBeTruthy();
  });

  it("does not retry an already-aborted transport probe", async () => {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      return result("", { code: null, signal: "SIGTERM" });
    };
    const probe = await probeClaudeAuthStatus("/bin/claude", {
      ...options(runCapture),
      abortSignal: controller.signal,
    });
    // An already-cancelled caller must not spawn a vendor process at all.
    expect(calls).toBe(0);
    expect(probe.stale).toBeUndefined();
    expect(probe.probeError).toBeTruthy();
  });

  it("does not let the first caller's abort cancel a shared probe", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const firstAbort = new AbortController();
    const secondAbort = new AbortController();
    const runCapture = async () => {
      calls += 1;
      await gate;
      return result('{"loggedIn":true,"authMethod":"claude.ai"}');
    };
    const first = probeClaudeAuthStatus("/bin/claude", {
      ...options(runCapture),
      abortSignal: firstAbort.signal,
    });
    const second = probeClaudeAuthStatus("/bin/claude", {
      ...options(runCapture),
      abortSignal: secondAbort.signal,
    });
    firstAbort.abort();
    await expect(first).resolves.toMatchObject({ probeError: "claude auth status probe aborted" });
    expect(calls).toBe(1);
    release();
    await expect(second).resolves.toMatchObject({ authed: true, probeError: null });
  });

  it.each(["immediately", "during the retry"])(
    "withholds stale login from a caller cancelling %s",
    async (when) => {
      let calls = 0;
      const controller = new AbortController();
      const runCapture = async () => {
        calls++;
        if (calls === 1) return result('{"loggedIn":true,"authMethod":"claude.ai"}');
        if (calls === 3 && when === "during the retry") controller.abort();
        return result("", { code: null, signal: "SIGKILL" });
      };
      await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      const aborted = probeClaudeAuthStatus("/bin/claude", {
        ...options(runCapture),
        abortSignal: controller.signal,
      });
      const waiting = probeClaudeAuthStatus("/bin/claude", options(runCapture));
      if (when === "immediately") controller.abort();
      const [cancelled, other] = await Promise.all([aborted, waiting]);
      expect(calls).toBe(3);
      expect(cancelled.stale).toBeUndefined();
      expect(cancelled.probeError).toBe("claude auth status probe aborted");
      expect(other).toMatchObject({ stale: true, authed: true, probeError: null });
    },
  );

  it("does not resurrect LKG after an explicit cache invalidation", async () => {
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      return calls === 1
        ? result('{"loggedIn":true,"authMethod":"claude.ai"}')
        : result("", { code: null, signal: "SIGTERM" });
    };
    await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    clearClaudeAuthStatusCache();
    const probe = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
    expect(probe.stale).toBeUndefined();
    expect(probe.probeError).toBeTruthy();
  });

  it.each(["resolving", "capturing"])(
    "cannot repopulate the last login after invalidation while %s",
    async (phase) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const capture = vi.fn(async () => {
        await gate;
        return result('{"loggedIn":true,"authMethod":"claude.ai"}');
      });
      const pending = probeClaudeAuthStatus("/bin/claude", options(capture));
      try {
        if (phase === "capturing") await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());
        clearClaudeAuthStatusCache();
      } finally {
        release();
      }
      const invalidated = await pending;
      expect(invalidated.stale).toBeUndefined();
      expect(invalidated.probeError).toBe("claude auth status probe aborted");
      expect(capture).toHaveBeenCalledTimes(phase === "capturing" ? 1 : 0);
      const failed = vi.fn(async () => result("", { code: null, signal: "SIGKILL" }));
      const next = await probeClaudeAuthStatus("/bin/claude", options(failed));
      expect(next.stale).toBeUndefined();
      expect(next.probeError).toContain("SIGKILL");
      expect(failed).toHaveBeenCalledTimes(2);
    },
  );

  it("neither seeds nor serves the LKG while a Claude login window is open (#363)", async () => {
    let open = false;
    bindCredentialMutationWindow((harness) => open && harness === "claude");
    try {
      let calls = 0;
      const answers = [
        result('{"loggedIn":true,"authMethod":"claude.ai"}'), // before the window
        result("", { code: null, signal: "SIGKILL" }),
        result("", { code: null, signal: "SIGKILL" }),
        result('{"loggedIn":true,"authMethod":"claude.ai"}'), // inside the window
        result("", { code: null, signal: "SIGKILL" }),
        result("", { code: null, signal: "SIGKILL" }),
      ];
      const runCapture = async () => answers[calls++]!;
      await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      open = true;
      // A pre-window positive is not leaned on inside the window, even before
      // the lifecycle's entry invalidation reached this cache...
      const inside = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      expect(inside.stale).toBeUndefined();
      expect(inside.probeError).toBeTruthy();
      clearClaudeAuthStatusCache(); // the entry invalidation
      // ...and a positive read inside the window is returned live, not kept:
      // once the window closes (no further invalidation) nothing stands in.
      expect(await probeClaudeAuthStatus("/bin/claude", options(runCapture))).toMatchObject({
        authed: true,
      });
      open = false;
      const after = await probeClaudeAuthStatus("/bin/claude", options(runCapture));
      expect(after.stale).toBeUndefined();
      expect(after.probeError).toBeTruthy();
      expect(calls).toBe(6);
    } finally {
      bindCredentialMutationWindow(null);
    }
  });
});
