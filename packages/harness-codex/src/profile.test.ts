import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialProfile, HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import type { CliRunLoopOptions } from "@claudexor/core";
import { createCodexAdapter } from "./index.js";
import { canonicalCodexProfileHome } from "./profile.js";
import { defaultNativeCodexHome, probeLogin } from "./auth.js";
import type { CodexAppServerRunInput } from "./app-server-run.js";

function spec(over: Partial<HarnessRunSpec> = {}): HarnessRunSpec {
  return {
    session_id: "s1",
    intent: "implement",
    prompt: "do it",
    cwd: "/repo",
    access: "workspace_write",
    external_context_policy: "auto",
    tool_permission_policy: { web: "auto", allow: [], deny: [] },
    model_hint: null,
    effort_hint: null,
    max_turns: null,
    auth_preference: "auto",
    resume_session_id: null,
    env: {},
    extra: {},
    ...over,
  } as HarnessRunSpec;
}

function profile(over: Partial<CredentialProfile> = {}): CredentialProfile {
  return {
    profile_id: "acc2",
    harness_id: "codex",
    display_name: "Second",
    credential_kind: "config_dir_login",
    isolation_locator: "/tmp/claudexor-test-codex-home",
    secret_ref: null,
    enabled: true,
    created_at: null,
    ...over,
  } as CredentialProfile;
}

// Under the vitest CLAUDEXOR_CONFIG_DIR sandbox the override IS the owned
// profile-storage root (round-18 #4).
const ownedTmp = join(process.env.CLAUDEXOR_CONFIG_DIR as string, "test-tmp");
mkdirSync(ownedTmp, { recursive: true });

const dirs: string[] = [];
beforeEach(() => {
  vi.stubEnv("CLAUDEXOR_CODEX_NATIVE_HOME", undefined);
  vi.stubEnv("CLAUDEXOR_CODEX_BIN", join(ownedTmp, "not-installed"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

/**
 * Effort discovery is probed in the RUN's resolved env, so an unstubbed adapter
 * would spawn a real `codex app-server` into this test's temp CODEX_HOME and
 * litter it while `afterEach` is removing it. These tests are about routing; a
 * null probe means the recorded snapshot answers, which is all they need.
 */
const NO_EFFORT_PROBE = { probeEfforts: async () => null } as const;

describe("canonicalCodexProfileHome (INV-135, unified account model)", () => {
  it("refuses relative paths and paths outside the Claudexor-owned root", () => {
    expect(() => canonicalCodexProfileHome("relative/home")).toThrow(/absolute/);
    expect(() => canonicalCodexProfileHome("/tmp/anywhere")).toThrow(/must live under/);
  });

  it("accepts the Claudexor-owned legacy native home — the codex-default row locator", () => {
    // The startup migration auto-registers the legacy default store as the
    // `codex-default` row without moving bytes, so its exact dir is a legal
    // locator now. The owned-storage rule is unchanged: the operator's
    // ordinary ~/.codex stays refused (out-of-tree case above).
    const home = defaultNativeCodexHome();
    const expected = join(realpathSync(process.env.CLAUDEXOR_CONFIG_DIR!), "native", "codex");
    expect(canonicalCodexProfileHome(home)).toBe(expected);
    expect(canonicalCodexProfileHome(`${home}/`)).toBe(expected);
  });
});

// Compare the profile chosen by the caller with the home the actual login command sees.
function observedLogin() {
  const requested: unknown[] = [];
  const child: unknown[] = [];
  const probe: typeof probeLogin = (bin, options) => {
    requested.push(options?.env?.CODEX_HOME);
    return probeLogin(bin, {
      ...options,
      runCapture: async (_cmd, _args, opts) => {
        child.push(opts?.env?.CODEX_HOME);
        return { code: 0, signal: null, stdout: "Logged in using ChatGPT\n", stderr: "" };
      },
    });
  };
  return { probe, requested, child };
}

describe("the REAL login probe inspects the profile's own store (round-17 BLOCK)", () => {
  it("a config_dir_login profile probe reaches the child with the PROFILE home, not the default", async () => {
    const home = mkdtempSync(join(ownedTmp, "claudexor-codex-profile-"));
    dirs.push(home);
    const { probe, child } = observedLogin();
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: probe,
      resolveProfileSecret: () => null,
    });
    const status = await adapter.probeCredentialProfile!(profile({ isolation_locator: home }));
    expect(status).toMatchObject({ availability: "available", verification: "passed" });
    expect(child).toEqual([realpathSync(home)]);
  });

  it("without an explicit codexHome the probe still normalizes to the DEFAULT native home", async () => {
    const { probe, child } = observedLogin();
    await probe("codex-test-bin", { env: { SOME_VAR: "x" } });
    expect(child).toEqual([defaultNativeCodexHome()]);
  });
});

describe("Codex strict profile routing (INV-135)", () => {
  it("config_dir_login runs with CODEX_HOME = the profile home and stamps the profile on events", async () => {
    const home = mkdtempSync(join(ownedTmp, "claudexor-codex-profile-"));
    dirs.push(home);
    const { probe, requested, child } = observedLogin();
    let runEnv: Record<string, string | null | undefined> | undefined;
    let stamped: HarnessEvent | undefined;
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: probe,
      codexApiKey: () => {
        throw new Error("default key ladder must not run under a profile");
      },
      resolveProfileSecret: () => null,
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        runEnv = options.env;
        const out = options.parseEvent?.({ type: "thread.started", thread_id: "t1" }, "s1");
        for (const ev of out ?? []) {
          stamped = ev;
          yield ev;
        }
        yield { type: "completed", session_id: "s1", ts: new Date().toISOString() };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({ credential_profile: profile({ isolation_locator: home }) }),
    ))
      events.push(ev);
    expect(events.some((e) => e.type === "error")).toBe(false);
    const expected = realpathSync(home);
    expect(requested).toEqual([expected]);
    expect(child).toEqual([expected]);
    expect(runEnv?.CODEX_HOME).toBe(expected);
    expect(stamped?.credential_profile_id).toBe("acc2");
    expect(stamped?.credential_route).toBe("vendor_native");
  });

  it("a profiled run's quota windows are stamped with THE PROFILE subject (round-17 #2)", async () => {
    const home = mkdtempSync(join(ownedTmp, "claudexor-codex-profile-"));
    dirs.push(home);
    // Rollout fixture in the PROFILE home: the vendor record carries no
    // subject of its own, so an unstamped attach would register the windows
    // under the engine-default subject.
    const threadId = "0199aaaa-bbbb-cccc-dddd-eeeeffff0001";
    const day = join(home, "sessions", "2026", "07", "17");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, `rollout-2026-07-17T00-00-00-${threadId}.jsonl`),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 55, window_minutes: 300, resets_at: 1782368577 },
          },
        },
      }) + "\n",
    );
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
      resolveProfileSecret: () => null,
      runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
        for (const raw of [
          { type: "thread.started", thread_id: threadId },
          { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
        ]) {
          for (const ev of options.parseEvent?.(raw, "s1") ?? []) yield ev;
        }
        yield { type: "completed", session_id: "s1", ts: new Date().toISOString() };
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({ credential_profile: profile({ isolation_locator: home }) }),
    ))
      events.push(ev);
    const usage = events.find((e) => e.type === "usage");
    expect(usage?.quota?.source).toBe("codex_rollout");
    expect(usage?.quota?.subject_id).toBe("acc2");
  });

  it("config_dir_login without a ChatGPT login refuses typed — no fallback", async () => {
    const home = mkdtempSync(join(ownedTmp, "claudexor-codex-profile-"));
    dirs.push(home);
    let launches = 0;
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: async () => ({ authed: false, method: "logged_out", probeError: null }),
      codexApiKey: () => {
        throw new Error("default key ladder must not run under a profile");
      },
      resolveProfileSecret: () => null,
      runCliHarness: async function* (): AsyncGenerator<HarnessEvent> {
        launches += 1;
      },
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({ credential_profile: profile({ isolation_locator: home }) }),
    ))
      events.push(ev);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect((events[0] as { error?: string }).error).toContain('credential profile "acc2"');
    expect(launches).toBe(0);
  });

  it("oauth_token profiles are a typed refusal — codex has no such transport", async () => {
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: async () => {
        throw new Error("no login probe for an unsupported transport");
      },
      resolveProfileSecret: () => "never-used",
      runCliHarness: async function* (): AsyncGenerator<HarnessEvent> {},
    });
    const events: HarnessEvent[] = [];
    for await (const ev of adapter.run(
      spec({
        credential_profile: profile({
          credential_kind: "oauth_token",
          isolation_locator: null,
          secret_ref: "openai:acc2",
        }),
      }),
    ))
      events.push(ev);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect((events[0] as { error?: string }).error).toContain("does not support the oauth_token");
  });

  it("a foreign or bare slot is unavailable at PROBE time — never admitted then refused at run (round-15 #4)", async () => {
    const reads: string[] = [];
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: async () => {
        throw new Error("no native probe for a key profile");
      },
      resolveProfileSecret: (ref) => {
        reads.push(ref);
        return "stored-anyway";
      },
    });
    for (const secret_ref of ["anthropic:acc2", "openai"]) {
      const status = await adapter.probeCredentialProfile!(
        profile({ credential_kind: "api_key", isolation_locator: null, secret_ref }),
      );
      expect(status).toMatchObject({ availability: "unavailable", verification: "failed" });
      expect(status.detail).toContain("openai slot");
    }
    // The mis-bound slots are never even read.
    expect(reads).toEqual([]);
  });

  it.each([false, true])(
    "api_key profile seeds a scoped auth.json from its own secret (app-server=%s)",
    async (appServer) => {
      const launches: { transport: string; home: string; auth: unknown }[] = [];
      function observe(transport: string, home: string | null | undefined) {
        // Only open a scratch home on the orphan sweep allowlist (round-21 #3).
        if (
          !home ||
          dirname(home) !== tmpdir() ||
          !basename(home).startsWith("claudexor-ro-codex-auth-")
        )
          throw new Error("expected a disposable profile home");
        dirs.push(home);
        launches.push({
          transport,
          home,
          auth: JSON.parse(readFileSync(join(home, "auth.json"), "utf8")),
        });
      }
      const reads: string[] = [];
      const adapter = createCodexAdapter({
        detectVersion: async () => "codex 0.1-test",
        ...NO_EFFORT_PROBE,
        probeLogin: async () => {
          throw new Error("no native probe for a key profile");
        },
        codexApiKey: () => {
          throw new Error("default key ladder must not run under a profile");
        },
        resolveProfileSecret: (ref) => {
          reads.push(ref);
          return ref === "openai:acc2" ? "sk-profile-key" : null;
        },
        ...(appServer
          ? {
              async *runAppServer(input: CodexAppServerRunInput): AsyncGenerator<HarnessEvent> {
                expect(input.managedSubscription).toBe(false);
                observe("app-server", input.env.CODEX_HOME);
                yield { type: "completed", session_id: "s1", ts: new Date().toISOString() };
              },
            }
          : {}),
        runCliHarness: async function* (options: CliRunLoopOptions): AsyncGenerator<HarnessEvent> {
          observe("exec", options.env?.CODEX_HOME);
          yield { type: "completed", session_id: "s1", ts: new Date().toISOString() };
        },
      });
      const events: HarnessEvent[] = [];
      for await (const ev of adapter.run(
        spec({
          credential_profile: profile({
            credential_kind: "api_key",
            isolation_locator: null,
            secret_ref: "openai:acc2",
          }),
        }),
      ))
        events.push(ev);
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(reads).toEqual(["openai:acc2"]);
      expect(launches).toEqual([
        {
          home: expect.any(String),
          transport: appServer ? "app-server" : "exec",
          auth: { auth_mode: "apikey", OPENAI_API_KEY: "sk-profile-key" },
        },
      ]);
      const { home } = launches[0]!;
      expect(home).not.toBe(defaultNativeCodexHome());
      expect(existsSync(home)).toBe(false);
    },
  );
});

describe("Codex config-dir readiness edges (round-20 contract)", () => {
  const mk = (login: {
    authed: boolean;
    method: "chatgpt" | "api_key" | "access_token" | "logged_out" | "unknown";
    probeError: string | null;
  }) =>
    createCodexAdapter({
      detectVersion: async () => "codex 0.1-test",
      ...NO_EFFORT_PROBE,
      probeLogin: async () => login,
      resolveProfileSecret: () => null,
    });

  it("maps logged-out / probe-error / wrong-method to the documented edges", async () => {
    const home = mkdtempSync(join(ownedTmp, "claudexor-codex-edge-"));
    dirs.push(home);
    const p = () => profile({ isolation_locator: home });
    // Cleanly logged out = absent → unavailable + NOT_RUN.
    expect(
      await mk({ authed: false, method: "logged_out", probeError: null }).probeCredentialProfile!(
        p(),
      ),
    ).toMatchObject({ availability: "unavailable", verification: "not_run" });
    // Probe could not decide → unknown + not_run.
    expect(
      await mk({ authed: false, method: "logged_out", probeError: "toml blew up" })
        .probeCredentialProfile!(p()),
    ).toMatchObject({ availability: "unknown", verification: "not_run" });
    // Logged in via a NON-ChatGPT method (api_key) = present-but-wrong →
    // available + failed.
    expect(
      await mk({ authed: true, method: "api_key", probeError: null }).probeCredentialProfile!(p()),
    ).toMatchObject({ availability: "available", verification: "failed" });
  });
});
