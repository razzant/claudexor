import { describe, expect, it } from "vitest";
import { HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { createCursorAdapter } from "./index.js";

/**
 * Claim-8 regression pin. Live probe evidence (2026-08-03, cursor-agent
 * 2026.07.23-e383d2b): under the PREVIOUS readonly argv
 * (`-p --output-format stream-json --sandbox enabled --trust`) the agent
 * CREATED a file on instruction — print mode "has access to all tools,
 * including write and shell" and `--sandbox` gates commands, not file edits.
 * Under the same argv plus `--mode ask` it refused: "I'm in Ask mode right
 * now, so I can't create or modify files." Ask mode is therefore the only
 * mechanism this CLI has that enforces readonly, and the `readonly` access
 * profile must dispatch onto it.
 */

const ask = "--force --sandbox enabled --trust --mode ask";
const webOff = "--sandbox enabled --trust --mode ask";
const write = "--force --sandbox enabled --trust";
const full = "--force --sandbox disabled --trust";
const prefix = ["--disable-auto-update", "-p", "--output-format", "stream-json"];

async function dispatch(overrides: Partial<HarnessRunSpec>, signedIn = true) {
  const spec = HarnessRunSpec.parse({
    session_id: "s-cursor-native-access",
    intent: "review",
    prompt: "go",
    cwd: "/repo",
    env: { AGENT_CLI_CREDENTIAL_STORE: "file" },
    ...overrides,
  });
  const calls: { args: string[]; input: string | undefined }[] = [];
  const cursor = createCursorAdapter({
    nativeAuthOk: async () => (signedIn ? { kind: "authenticated" } : { kind: "loggedOut" }),
    cursorApiKey: () => null,
    runCliHarness: async function* (opts) {
      calls.push({ args: [...opts.args], input: opts.input });
      yield { type: "completed", session_id: opts.spec.session_id, ts: "2026-01-01T00:00:00.000Z" };
    },
  });
  const disclosure = cursor.nativeAccess?.(spec);
  const events: HarnessEvent[] = [];
  for await (const event of cursor.run(spec)) events.push(event);
  return { calls, events, disclosure };
}

describe("cursor native access disclosure", () => {
  // #413: the receipt and the complete argument list must agree, including
  // flags which should be absent. Omitted options exercise the schema defaults.
  it.each([
    ["implement", "readonly", "auto", ask],
    ["implement", "readonly", "off", webOff],
    ["implement", "workspace_write", "auto", write],
    ["implement", "full", "live", full],
    ["implement", "inherit_native", "live", "--trust"],
    ["review", "readonly", "auto", ask],
    ["review", "readonly", "cached", ask],
    ["review", "readonly", "live", ask],
    ["review", "readonly", "off", webOff],
    ["review", "inherit_native", "live", "--trust"],
    ["review", "workspace_write", undefined, write],
    ["review", "full", undefined, full],
    ["plan", "workspace_write", "auto", ask],
    ["plan", "readonly", undefined, ask],
    ["plan", undefined, undefined, ask],
  ] as const)(
    "%s with access %s and web %s passes exactly what it discloses",
    async (intent, access, web, expected) => {
      const { calls, events, disclosure } = await dispatch({
        intent,
        ...(access ? { access } : {}),
        ...(web ? { external_context_policy: web } : {}),
      });
      expect(disclosure).toBe(expected);
      expect(events.map((e) => e.type)).toEqual(["completed"]);
      expect(calls.map((c) => c.args)).toEqual([[...prefix, ...expected.split(" ")]]);
    },
  );

  it("a pre-spawn refusal launches nothing and emits no native start", async () => {
    const { calls, events, disclosure } = await dispatch(
      { intent: "implement", access: "readonly", external_context_policy: "auto" },
      false,
    );
    expect(calls).toEqual([]);
    expect(events.map((e) => e.type)).toEqual(["error", "completed"]);
    expect(events[0]?.error).toContain("Cursor requires either a native session");
    expect(disclosure).toBe(ask);
  });

  it("keeps prompt bytes out of argv and composes instructions on stdin for resume", async () => {
    const prompt = "review the frozen packet";
    const { calls, events } = await dispatch({
      access: "readonly",
      prompt,
      instructions: "Return one verdict.",
      resume_session_id: "cursor-thread-1",
    });
    expect(events.map((e) => e.type)).toEqual(["completed"]);
    expect(calls).toEqual([
      {
        args: [...prefix, ...ask.split(" "), "--resume", "cursor-thread-1"],
        input: "[SYSTEM INSTRUCTIONS]\nReturn one verdict.\n[END SYSTEM INSTRUCTIONS]\n\n" + prompt,
      },
    ]);
  });

  it("declares ordinary full and no retired access in the manifest", async () => {
    const adapter = createCursorAdapter({
      detectVersion: async () => "cursor-test",
      nativeAuthOk: async () => ({ kind: "authenticated" }),
      cursorApiKey: () => null,
    });
    const manifest = await adapter.discover();
    expect(manifest.access_profiles_supported).toContain("full");
    expect(manifest.access_profiles_supported).not.toContain("external_sandbox_full");
  });
});
