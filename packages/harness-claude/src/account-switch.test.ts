import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  GlobalConfig,
  HarnessRunSpec,
  CredentialProfile,
  type HarnessEvent,
} from "@claudexor/schema";
import { createClaudeAdapter, claudeArgsForSpec } from "./index.js";
import { claudeHelpAdvertisesAccountSwitch, prepareMovedInvocation } from "./account-switch.js";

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
    "spawn failed",
    "spawned with no output before abort",
    "foreign success after prompt lifecycle completed",
    "unnamed success with identified prompt queued",
    "current prompt's own success",
    "late duplicate transcript",
    "OAuth",
  ])("actual adapter argv and typed launch receipt: %s", async (kind) => {
    const root = process.env.CLAUDEXOR_CONFIG_DIR!;
    const profile = CredentialProfile.parse({
      profile_id: "b",
      harness_id: "claude",
      display_name: "Fixture B",
      ...(kind === "paid API"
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
        if (kind === "late duplicate transcript") {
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
        CLAUDE_CONFIG_DIR: `${root}/scoped-oauth`,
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
          : {
              mayConsentToAccountSwitch: () => kind !== "disabled",
              beforeMovedResume: () => {},
            },
      ))
        events.push(event);
      return events;
    };
    if (kind === "late duplicate transcript") {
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
