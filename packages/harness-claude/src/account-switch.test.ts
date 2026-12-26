import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runCliHarness, type CliRunLoopOptions } from "@claudexor/core";
import {
  GlobalConfig,
  HarnessRunSpec,
  CredentialProfile,
  type HarnessEvent,
} from "@claudexor/schema";
import { createClaudeAdapter, claudeArgsForSpec } from "./index.js";
import { claudeHelpAdvertisesAccountSwitch, prepareMovedInvocation } from "./account-switch.js";
import { canonicalProfileConfigDir } from "./profile.js";

describe("Claude Code account-switch consent", () => {
  it("is read from the help text as a whole token", () => {
    expect(claudeHelpAdvertisesAccountSwitch("--allow-account-switch  When resuming")).toBe(true);
    expect(claudeHelpAdvertisesAccountSwitch("--bare, --allow-account-switch,\n--resume")).toBe(
      true,
    );
    expect(claudeHelpAdvertisesAccountSwitch("--allow-account-switch-extra")).toBe(false);
    expect(claudeHelpAdvertisesAccountSwitch("--resume --bare")).toBe(false);
  });

  it.each([
    "allowed",
    "old CLI",
    "disabled",
    "no move context",
    "paid API",
    "paid API ordinary",
    "paid API moved",
    "spawn failed",
    "spawned with no output before abort",
    "foreign success after prompt lifecycle completed",
    "unnamed success with identified prompt queued",
    "current prompt's own success",
    "late duplicate transcript",
    "late ordinary duplicate with consent off",
    "OAuth",
  ])("actual adapter argv and typed launch receipt: %s", async (kind) => {
    const root = process.env.CLAUDEXOR_CONFIG_DIR!;
    const profile = CredentialProfile.parse({
      profile_id: "b",
      harness_id: "claude",
      display_name: "Fixture B",
      ...(kind.startsWith("paid API")
        ? { credential_kind: "api_key", secret_ref: "anthropic:b" }
        : kind === "OAuth"
          ? { credential_kind: "oauth_token", secret_ref: "claude_oauth:b" }
          : {
              credential_kind: "config_dir_login",
              isolation_locator: `${root}/profiles/claude-fixture-b`,
            }),
    });
    const args: string[][] = [];
    const launched: boolean[] = [];
    const envs: Array<CliRunLoopOptions["env"]> = [];
    const stores: Array<string | undefined> = [];
    const adapter = createClaudeAdapter({
      probeEffortLevels: async () => ({ levels: [], live: true }),
      probeAuthStatus: async () => ({
        authed: true,
        loggedIn: true,
        authMethod: "oauth",
        probeError: null,
      }),
      probeAccountSwitch: async () => (kind === "old CLI" ? "omitted" : "passed"),
      resolveProfileSecret: () => "fixture-credential",
      runCliHarness: async function* (opts) {
        if (kind.startsWith("late ")) {
          for (const project of ["first", "second"]) {
            const transcript = join(
              String(opts.env?.CLAUDE_CONFIG_DIR),
              "projects",
              project,
              "sess-1.jsonl",
            );
            mkdirSync(dirname(transcript), { recursive: true });
            writeFileSync(transcript, "fixture history\n");
          }
        }
        opts.beforeSpawn?.();
        args.push([...opts.args]);
        envs.push(opts.env);
        if (kind !== "spawn failed") {
          launched.push(true);
          opts.onLaunched?.();
          if (kind !== "spawned with no output before abort")
            yield* (
              opts.parseEvent(
                { type: "system", subtype: "init", session_id: "sess-1" },
                opts.spec.session_id,
              ) ?? []
            );
          if (
            [
              "foreign success after prompt lifecycle completed",
              "unnamed success with identified prompt queued",
              "current prompt's own success",
            ].includes(kind)
          ) {
            const session = opts.session!;
            const prompt = session
              .initialStdin!.trim()
              .split("\n")
              .map((line) => JSON.parse(line))
              .find((row) => row.type === "user");
            expect(prompt?.uuid).toBeTruthy();
            session.onIo?.(
              { write() {}, end() {}, closed: Promise.resolve() },
              opts.spec.session_id,
            );
            for (const frame of [
              {
                type: "command_lifecycle",
                command_uuid: prompt.uuid,
                state: kind.startsWith("unnamed") ? "queued" : "completed",
              },
              {
                type: "result",
                subtype: "success",
                is_error: false,
                result: "prior turn",
                ...(kind.startsWith("unnamed")
                  ? {}
                  : {
                      user_message_uuids: [kind.startsWith("current") ? prompt.uuid : "prior-turn"],
                    }),
              },
            ])
              yield* opts.parseEvent(frame, opts.spec.session_id) ?? [];
          }
        }
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: new Date().toISOString(),
          payload:
            kind === "spawn failed"
              ? { spawn_failed: true }
              : kind === "spawned with no output before abort"
                ? { aborted: true }
                : { exit_code: 0 },
        };
      },
    });
    const spec = HarnessRunSpec.parse({
      session_id: "s1",
      intent: "implement",
      prompt: "do it",
      cwd: root,
      access: "workspace_write",
      auth_preference: "auto",
      resume_session_id: "sess-1",
      credential_profile: profile,
      env: {
        CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "fixture-preserve",
        ...(kind === "paid API moved" ? {} : { CLAUDE_CONFIG_DIR: `${root}/scoped-oauth` }),
      },
      extra: { claude_allow_account_switch: true, engine_moved_resume: true },
    });
    expect(claudeArgsForSpec(spec)).not.toContain("--allow-account-switch");
    const collect = async () => {
      const events: HarnessEvent[] = [];
      for await (const event of adapter.runWithContext!(
        spec,
        kind === "no move context"
          ? {}
          : kind === "late ordinary duplicate with consent off"
            ? { mayConsentToAccountSwitch: () => false }
            : kind === "paid API ordinary"
              ? // An ordinary resume can consult policy but has no transfer to verify.
                { mayConsentToAccountSwitch: () => true }
              : {
                  mayConsentToAccountSwitch: () => kind !== "disabled",
                  beforeMovedResume: (_env, store) => {
                    stores.push(store);
                  },
                },
      ))
        events.push(event);
      return events;
    };
    if (kind === "paid API moved") {
      // No scoped store: the custody callback may not assume the subscription default.
      await expect(collect()).rejects.toThrow("Claude moved resume has no verified spawn store");
      expect({ args, launched, stores }).toEqual({ args: [], launched: [], stores: [] });
      return;
    }
    if (kind.startsWith("late ") && kind !== "late ordinary duplicate with consent off") {
      await expect(collect()).rejects.toThrow("Ambiguous Claude transcript");
      expect(launched).toEqual([]);
      return;
    }
    const events = await collect();
    const eligible = [
      "allowed",
      "spawn failed",
      "spawned with no output before abort",
      "foreign success after prompt lifecycle completed",
      "unnamed success with identified prompt queued",
      "current prompt's own success",
      "OAuth",
    ].includes(kind);
    expect(args[0]?.includes("--allow-account-switch")).toBe(eligible);
    expect(args[0]).not.toContain("--fork-session");
    // A moved resume hands custody the exact store its process uses; other launches hand none.
    const profileStore = canonicalProfileConfigDir(`${root}/profiles/claude-fixture-b`);
    expect(stores).toEqual(
      ["no move context", "paid API ordinary", "late ordinary duplicate with consent off"].includes(
        kind,
      )
        ? []
        : [kind === "OAuth" || kind === "paid API" ? `${root}/scoped-oauth` : profileStore],
    );
    if (kind.startsWith("paid API")) {
      expect(args[0]![args[0]!.indexOf("--resume") + 1]).toBe("sess-1");
      expect(envs[0]).toMatchObject({
        ANTHROPIC_API_KEY: "fixture-credential",
        CLAUDE_CONFIG_DIR: `${root}/scoped-oauth`,
      });
    }
    if (kind === "foreign success after prompt lifecycle completed") {
      expect(events.some((e) => e.payload?.["code"] === "foreign_result")).toBe(true);
      expect(events.some((e) => e.payload?.["claude_result_success"] === true)).toBe(false);
      expect(events.some((e) => e.final && e.text === "prior turn")).toBe(false);
    }
    if (kind.startsWith("unnamed") || kind.startsWith("current"))
      expect(events.some((e) => e.payload?.["claude_result_success"] === true)).toBe(
        kind.startsWith("current"),
      );
    const consent = events.filter(
      (event) => event.payload?.["account_switch_consent"] === "passed",
    );
    expect(consent.map((event) => event.type)).toEqual(
      eligible && launched.length ? ["status"] : [],
    );
  });

  it("accepts the global key only on Claude and does not materialize the default", () => {
    expect(
      GlobalConfig.parse({ harnesses: { claude: {}, codex: {} } }).harnesses.claude,
    ).not.toHaveProperty("allow_account_switch");
    expect(
      GlobalConfig.parse({ harnesses: { claude: { allow_account_switch: false } } }).harnesses
        .claude?.allow_account_switch,
    ).toBe(false);
    expect(
      GlobalConfig.safeParse({ harnesses: { codex: { allow_account_switch: true } } }).success,
    ).toBe(false);
  });

  const movedSpec = () =>
    HarnessRunSpec.parse({
      session_id: "moved-try",
      intent: "implement",
      prompt: "do it",
      cwd: process.env.CLAUDEXOR_CONFIG_DIR!,
      access: "workspace_write",
      auth_preference: "subscription",
      resume_session_id: "moved-session",
      env: { CLAUDE_CONFIG_DIR: join(process.env.CLAUDEXOR_CONFIG_DIR!, "profiles", "claude-b") },
    });

  /** The real run loop; `spawn` stands in for a process and its termination proof. */
  async function movedRun(run: Partial<CliRunLoopOptions>, stopAt?: HarnessEvent["type"]) {
    const custody: string[] = [];
    const adapter = createClaudeAdapter({
      probeEffortLevels: async () => ({ levels: [], live: true }),
      probeAuthStatus: async () => ({
        authed: true,
        loggedIn: true,
        authMethod: "oauth",
        probeError: null,
      }),
      probeAccountSwitch: async () => "passed",
      runCliHarness: (opts) => runCliHarness({ ...opts, program: undefined, ...run }),
    });
    const events: HarnessEvent[] = [];
    for await (const event of adapter.runWithContext!(movedSpec(), {
      mayConsentToAccountSwitch: () => true,
      beforeMovedResume: () => custody.push("launched"),
      movedResumeWriterGone: () => custody.push("writer gone"),
      movedResumeConsentPassed: () => custody.push("consent"),
    })) {
      events.push(event);
      if (event.type === stopAt) break;
    }
    return { custody, events };
  }

  const initFrame = JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "moved-session",
  });

  it("tells custody that no process holds the session when Claude could not be started", async () => {
    const { custody, events } = await movedRun({
      bin: join(process.env.CLAUDEXOR_CONFIG_DIR!, "no-such-claude"),
    });
    expect(events.at(-1)?.payload).toMatchObject({ spawn_failed: true });
    expect(custody).toEqual(["launched", "writer gone"]);
    expect(events.some((e) => e.payload?.["account_switch_consent"] === "passed")).toBe(false);
  });

  it("records consent at actual launch and never treats a later stream throw as no spawn", async () => {
    const { custody, events } = await movedRun({
      spawn: async function* (_bin, _args, opts) {
        opts?.onLaunched?.();
        throw new Error("fixture: output reader failed after OS launch");
      },
    });
    expect(events.at(-1)?.payload).toMatchObject({ spawn_failed: true });
    expect(custody).toEqual(["launched", "consent"]);
    expect(events.filter((e) => e.payload?.["account_switch_consent"] === "passed")).toHaveLength(
      1,
    );
  });

  it.each([
    ["confirmed", ["launched", "consent", "writer gone"]],
    ["unconfirmed", ["launched", "consent"]],
  ])(
    "after an early end of the stream, %s termination reaches custody",
    async (proof, expected) => {
      const { custody } = await movedRun(
        {
          spawn: async function* (_bin, _args, opts) {
            opts?.onLaunched?.();
            try {
              yield { type: "stdout", line: initFrame };
              yield { type: "stdout", line: initFrame };
            } finally {
              if (proof === "confirmed") opts?.onTerminationConfirmed?.();
              else opts?.onTerminationUnconfirmed?.({ rootPid: 1, survivors: [1], unresolved: [] });
            }
          },
        },
        "started",
      );
      expect(custody).toEqual(expected);
    },
  );

  it.each(["first", "second"])(
    "launches without consent when the policy is unreadable at the %s check, never after the launch mark",
    async (failing) => {
      const order: string[] = [];
      const invocation = await prepareMovedInvocation(
        movedSpec(),
        {
          mayConsentToAccountSwitch: vi
            .fn(() => {
              order.push("policy");
              return true;
            })
            .mockImplementationOnce(() => {
              order.push("policy");
              if (failing === "first") throw new Error("fixture: unreadable config");
              return true;
            })
            .mockImplementationOnce(() => {
              order.push("policy");
              throw new Error("fixture: unreadable config");
            }),
          beforeMovedResume: () => order.push("launched"),
        },
        true,
        async () => "passed",
        "prompt-id",
      );
      const launch = invocation.launch(["-p"], process.env.CLAUDEXOR_CONFIG_DIR!);
      expect(() => launch.beforeSpawn?.()).not.toThrow();
      expect(launch.args).toEqual(["-p"]);
      expect(order).toEqual(
        failing === "first" ? ["policy", "launched"] : ["policy", "policy", "launched"],
      );
      const events: HarnessEvent[] = [];
      for await (const event of invocation.disclose((async function* () {})())) events.push(event);
      expect(events).toMatchObject([
        { payload: { code: "claude_move_proof_unavailable", account_switch_consent: "omitted" } },
      ]);
    },
  );

  it("reports an unavailable later grant and leaves the ordinary dispatch intact", async () => {
    const spec = HarnessRunSpec.parse({
      cwd: process.env.CLAUDEXOR_CONFIG_DIR!,
      session_id: "spawn",
      resume_session_id: "some-old-session",
      intent: "implement",
      prompt: "fixture",
    });
    const invocation = await prepareMovedInvocation(
      spec,
      { mayConsentToAccountSwitch: () => true },
      true,
      async () => "passed",
      "prompt-id",
    );
    const launch = invocation.launch(["-p"]); // no effective owned Claude store
    expect(() => launch.beforeSpawn?.()).not.toThrow();
    expect(launch.args).toEqual(["-p"]);
    const events: HarnessEvent[] = [];
    for await (const event of invocation.disclose((async function* () {})())) events.push(event);
    expect(events).toMatchObject([
      { payload: { code: "claude_move_proof_unavailable", account_switch_consent: "omitted" } },
    ]);
  });
});
