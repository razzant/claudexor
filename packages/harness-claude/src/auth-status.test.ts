import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindCredentialMutationWindow, type SpawnOptions } from "@claudexor/core";
import { probeAuthStatus } from "./index.js";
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

  it.each([
    { label: "a named provider", value: "bedrock", expected: { apiProvider: "bedrock" } },
    { label: "Anthropic's own API", value: "firstParty", expected: { apiProvider: "firstParty" } },
    { label: "a number", value: 42, expected: {} },
    { label: "an object", value: { name: "vertex" }, expected: {} },
    { label: "null", value: null, expected: {} },
    { label: "no field", value: undefined, expected: {} },
  ])("reports apiProvider only when the verdict names it as text: $label", async (row) => {
    const verdict = { loggedIn: true, authMethod: "claude.ai", apiProvider: row.value };
    const probe = await probeClaudeAuthStatus(
      "/bin/claude",
      options(async () => result(JSON.stringify(verdict))),
    );
    expect(probe).toEqual({
      loggedIn: true,
      authed: true,
      authMethod: "claude.ai",
      probeError: null,
      ...row.expected,
    });
  });

  it("never lets reads that may select different providers share a child", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const envs: Array<SpawnOptions["env"]> = [];
    const runCapture = async (_bin: string, _args: string[], opts?: SpawnOptions) => {
      envs.push(opts?.env);
      await gate;
      return result('{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}');
    };
    const read = (env: Record<string, string | null>) =>
      probeClaudeAuthStatus("/bin/claude", { ...options(runCapture), env });
    // Selector names AND values key the read: two values of one selector read
    // apart, while equal values, and reads differing only in a variable that
    // selects no provider, share one child.
    const reads = [
      read({ ANTHROPIC_PROFILE: "work" }),
      read({ ANTHROPIC_PROFILE: "other" }),
      read({ ANTHROPIC_PROFILE: "work" }),
      read({ ANTHROPIC_PROFILE: null }),
      read({ ANTHROPIC_PROFILE: null, DISABLE_AUTOUPDATER: "1" }),
    ];
    await vi.waitFor(() => expect(envs).toHaveLength(3));
    release();
    await Promise.all(reads);
    expect(envs).toHaveLength(3);
    expect(new Set(envs.map((env) => env?.ANTHROPIC_PROFILE))).toEqual(
      new Set(["work", "other", null]),
    );
  });

  it("never lets one selector value's last-known-good verdict grace another value", async () => {
    let calls = 0;
    const runCapture = async () => {
      calls += 1;
      return calls === 1
        ? result('{"loggedIn":true,"authMethod":"claude.ai"}')
        : result("", { code: null, signal: "SIGKILL" });
    };
    const read = (value: string) =>
      probeClaudeAuthStatus("/bin/claude", {
        ...options(runCapture),
        env: { ANTHROPIC_PROFILE: value },
      });
    expect((await read("work")).authed).toBe(true);
    const other = await read("other");
    expect(other.stale).toBeUndefined();
    expect(other).toMatchObject({ authed: false, probeError: expect.stringContaining("SIGKILL") });
    expect(await read("work")).toMatchObject({ authed: true, stale: true, probeError: null });
    expect(calls).toBe(5);
  });

  it("runs the child in the caller's cwd and shares it only within that cwd", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cwds: Array<string | undefined> = [];
    const runCapture = async (_bin: string, _args: string[], opts?: SpawnOptions) => {
      cwds.push(opts?.cwd);
      await gate;
      return result('{"loggedIn":true,"authMethod":"claude.ai"}');
    };
    const read = (cwd?: string) =>
      probeAuthStatus("/bin/claude", { ...options(runCapture), ...(cwd ? { cwd } : {}) });
    const reads = [read("/scratch/one"), read("/scratch/one"), read("/scratch/two"), read()];
    await vi.waitFor(() => expect(cwds).toHaveLength(3));
    release();
    await Promise.all(reads);
    expect(cwds).toHaveLength(3);
    expect(new Set(cwds)).toEqual(new Set(["/scratch/one", "/scratch/two", undefined]));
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

  it("starts no child for a caller that left while the program was observed", async () => {
    const controller = new AbortController();
    const capture = vi.fn(async () => result('{"loggedIn":true,"authMethod":"claude.ai"}'));
    const pending = probeClaudeAuthStatus("/bin/claude", {
      ...options(capture),
      abortSignal: controller.signal,
    });
    controller.abort();
    await expect(pending).resolves.toMatchObject({
      probeError: "claude auth status probe aborted",
    });
    expect(capture).not.toHaveBeenCalled();
  });

  it("stops the child when its last waiter leaves and keeps nothing from it", async () => {
    let childSignal: AbortSignal | undefined;
    let calls = 0;
    const runCapture = async (_bin: string, _args: string[], opts?: SpawnOptions) => {
      calls += 1;
      childSignal = opts?.abortSignal;
      await new Promise<void>((resolve) =>
        opts?.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      // A verdict that lands after the stop must not count.
      return result('{"loggedIn":true,"authMethod":"claude.ai"}');
    };
    const first = new AbortController();
    const second = new AbortController();
    const reads = [first, second].map((controller) =>
      probeClaudeAuthStatus("/bin/claude", {
        ...options(runCapture),
        abortSignal: controller.signal,
      }),
    );
    const aborted = { probeError: "claude auth status probe aborted" };
    await vi.waitFor(() => expect(childSignal).toBeDefined());
    first.abort();
    await expect(reads[0]).resolves.toMatchObject(aborted);
    expect(childSignal!.aborted).toBe(false); // another reader still waits
    second.abort();
    await expect(reads[1]).resolves.toMatchObject(aborted);
    expect(childSignal!.aborted).toBe(true);
    expect(calls).toBe(1);
    const failed = vi.fn(async () => result("", { code: null, signal: "SIGKILL" }));
    const next = await probeClaudeAuthStatus("/bin/claude", options(failed));
    expect(next.stale).toBeUndefined();
    expect(next.authed).toBe(false);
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

  it.each(["resolving", "capturing"])(
    "ends only the changed store's probe and grace while %s",
    async (phase) => {
      const authed = async () => result('{"loggedIn":true,"authMethod":"claude.ai"}');
      const other = { ...options(authed), configDir: "/owned/profiles/other" };
      // Both stores hold the positive verdict a transport failure may lean on.
      await probeClaudeAuthStatus("/bin/claude", options(authed));
      await probeClaudeAuthStatus("/bin/claude", other);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const capture = vi.fn(async () => {
        await gate;
        return authed();
      });
      const changed = probeClaudeAuthStatus("/bin/claude", { ...other, runCapture: capture });
      const kept = probeClaudeAuthStatus("/bin/claude", options(capture));
      try {
        if (phase === "capturing") await vi.waitFor(() => expect(capture).toHaveBeenCalledTimes(2));
        clearClaudeAuthStatusCache("/owned/profiles/other/");
      } finally {
        release();
      }
      expect((await changed).probeError).toBe("claude auth status probe aborted");
      expect(await kept).toEqual({
        loggedIn: true,
        authed: true,
        authMethod: "claude.ai",
        probeError: null,
      });
      const failed = vi.fn(async () => result("", { code: null, signal: "SIGKILL" }));
      const lost = await probeClaudeAuthStatus("/bin/claude", { ...other, runCapture: failed });
      expect(lost.stale).toBeUndefined();
      expect(await probeClaudeAuthStatus("/bin/claude", options(failed))).toMatchObject({
        stale: true,
        authed: true,
      });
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
