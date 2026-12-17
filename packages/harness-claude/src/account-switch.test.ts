import { describe, expect, it } from "vitest";
import { HarnessRunSpec, CredentialProfile, type HarnessEvent } from "@claudexor/schema";
import { createClaudeAdapter, claudeArgsForSpec } from "./index.js";
import { claudeHelpAdvertisesAccountSwitch } from "./account-switch.js";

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
        opts.beforeSpawn?.();
        args.push([...opts.args]);
        if (kind !== "spawn failed") {
          launched.push(true);
          yield* (
            opts.parseEvent(
              { type: "system", subtype: "init", session_id: "sess-1" },
              opts.spec.session_id,
            ) ?? []
          );
        }
        yield {
          type: "completed",
          session_id: opts.spec.session_id,
          ts: new Date().toISOString(),
          payload: kind === "spawn failed" ? { spawn_failed: true } : { exit_code: 0 },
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
      env: { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "fixture-preserve" },
      extra: { claude_allow_account_switch: true, engine_moved_resume: true },
    });
    expect(claudeArgsForSpec(spec)).not.toContain("--allow-account-switch");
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
    const eligible = ["allowed", "spawn failed", "OAuth"].includes(kind);
    expect(args[0]?.includes("--allow-account-switch")).toBe(eligible);
    expect(args[0]).not.toContain("--fork-session");
    const consent = events.filter(
      (event) => event.payload?.["account_switch_consent"] === "passed",
    );
    expect(consent.map((event) => event.type)).toEqual(
      eligible && launched.length ? ["status"] : [],
    );
  });
});
