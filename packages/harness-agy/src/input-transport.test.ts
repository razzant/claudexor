import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HarnessRunSpec, type CredentialProfile, type HarnessEvent } from "@claudexor/schema";
import type { CliRunLoopOptions, SpawnOptions } from "@claudexor/core";
import { claudexorOwnedRoot } from "@claudexor/util";
import { createAgyAdapter } from "./index.js";
import { agyOwnInputRules } from "./own-input.js";
import { agySettingsPath } from "./read-grant.js";
import {
  AGY_WORKSPACE_WRITE_ASK_NOTE,
  AGY_WORKSPACE_WRITE_TERMINAL_NOTE,
} from "./session-policy.js";

const observed = vi.hoisted(() => ({
  version: "1.1.13",
  onGate: null as null | ((count: number) => void),
  /** What the next observations answer, one each, before `version` again. */
  sequence: [] as Array<string | null>,
  options: [] as CliRunLoopOptions[],
  frames: null as null | unknown[][],
  captures: [] as Array<SpawnOptions | undefined>,
  gates: [] as Array<
    { environment?: NodeJS.ProcessEnv; cwd?: string; windowsConsole?: string } | undefined
  >,
  /** Answers the account's `agy models` list in place of the vendor, when set. */
  models: null as null | (() => string),
}));
vi.mock("./print-command.js", async (original) => {
  const actual = await original<typeof import("./print-command.js")>();
  return {
    ...actual,
    runAgyPrintCommand: async (...args: Parameters<typeof actual.runAgyPrintCommand>) =>
      observed.models
        ? { kind: "completed", code: 0, signal: null, stdout: observed.models(), stderr: "" }
        : actual.runAgyPrintCommand(...args),
  };
});
vi.mock("@claudexor/core", async (original) => {
  const actual = await original<typeof import("@claudexor/core")>();
  return {
    ...actual,
    // The run's gate asks the core's observation with the run's own environment and directory.
    observeHarnessProgram: async (
      _program: unknown,
      _patch: unknown,
      _bin: unknown,
      options?: { environment?: NodeJS.ProcessEnv; cwd?: string; windowsConsole?: string },
    ) => {
      observed.gates.push(options);
      observed.onGate?.(observed.gates.length);
      const version = observed.sequence.length > 0 ? observed.sequence.shift()! : observed.version;
      // The core keys an observation by file identity and version.
      return { selection: { version }, program: null, key: `fixture:${version}` };
    },
    resolveSelectedProgramAsync: async (_program: unknown, options?: SpawnOptions) => {
      observed.captures.push(options);
      return {
        path: "/fixture/agy",
        realPath: "/fixture/agy",
        version: observed.version,
        versionOutput: observed.version,
        overrideEnv: null,
        overrideValue: null,
      };
    },
    runCliHarness: (options: CliRunLoopOptions) => {
      observed.options.push(options);
      const frames = observed.frames?.shift();
      if (frames)
        return (async function* () {
          const id = options.spec.session_id;
          for (const frame of frames) yield* options.parseEvent(frame, id) ?? [];
          yield { type: "completed" as const, session_id: id, ts: new Date().toISOString() };
        })();
      return actual.runCliHarness({
        ...options,
        bin: process.execPath,
        args: [
          "-e",
          `
      const fs = require('node:fs'); const crypto = require('node:crypto');
      const input = fs.readFileSync(0); const args = JSON.parse(process.argv[1]);
      // Like the vendor, keep only the first 192,000 bytes of piped input.
      const seen = input.length > 192000 ? input.subarray(0, 192000) : input;
      // Follow the bootstrap like a reader would: the directory, then each range in order.
      const lines = seen.toString('utf8').split('\\n');
      const dirAt = lines.findIndex((line) => line.endsWith('in this directory:'));
      const listed = {};
      if (dirAt >= 0) for (const line of lines.slice(dirAt + 2)) {
        const range = /^\\d+\\. (instructions|task)-(\\d+)\\.txt(?: to (?:instructions|task)-(\\d+)\\.txt)? \\(/.exec(line);
        if (!range) continue;
        const [, role, first, last = first] = range;
        for (let n = Number(first); n <= Number(last); n += 1)
          (listed[role] ??= []).push(require('node:path').join(lines[dirAt + 1], role + '-' + String(n).padStart(first.length, '0') + '.txt'));
      }
      const files = Object.fromEntries(Object.entries(listed).map(([role, paths]) => {
        const bytes = Buffer.concat(paths.map((path) => fs.readFileSync(path)));
        return [role, { bytes: bytes.length, hash: crypto.createHash('sha256').update(bytes).digest('hex') }];
      }));
      // The session settings exist while the child runs.
      const at = args.indexOf('--settings');
      const settings = at < 0 ? null : JSON.parse(fs.readFileSync(args[at + 1], 'utf8'));
      const cAt = args.indexOf('--conversation');
      const cid = cAt < 0 ? 'fixture' : args[cAt + 1];
      console.log(JSON.stringify({event:'init', conversation_id:cid, init:{
        model:'gemini-fixture', cwd:process.cwd(), tools:[], permission_mode:'plan'
      }}));
      console.log(JSON.stringify({event:'result', result:{status:'SUCCESS', response:JSON.stringify({
        bytes:input.length, hash:crypto.createHash('sha256').update(input).digest('hex'), args,
        files, settings
      }), usage:{input_tokens:1, output_tokens:1, cache_read_tokens:0}}}));
    `,
          JSON.stringify(options.args),
        ],
      });
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  observed.version = "1.1.13";
  observed.sequence.length = 0;
  observed.options.length = 0;
  observed.captures.length = 0;
  observed.gates.length = 0;
  observed.models = null;
  observed.frames = null;
  observed.onGate = null;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)
function spec(
  prompt: string,
  instructions?: string,
  access: HarnessRunSpec["access"] = "full",
  inputFileDir: string | null = null,
): HarnessRunSpec {
  const parent = join(claudexorOwnedRoot(), "profiles");
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "agy-input-"));
  roots.push(root);
  const profile: CredentialProfile = {
    profile_id: "fixture",
    harness_id: "agy",
    display_name: "Fixture",
    credential_kind: "config_dir_login",
    isolation_locator: root,
    secret_ref: null,
    enabled: true,
    created_at: null,
  };
  return HarnessRunSpec.parse({
    session_id: "agy-input",
    intent: "implement",
    cwd: root,
    prompt,
    instructions,
    access,
    model_hint: "gemini-fixture",
    resume_session_id: "previous-conversation",
    credential_profile: profile,
    input_file_dir: inputFileDir,
  });
}
const fileDigest = (text: string) => ({
  bytes: Buffer.byteLength(text),
  hash: createHash("sha256").update(text).digest("hex"),
});
const answerOf = (events: HarnessEvent[]) =>
  JSON.parse(events.find((event) => event.type === "message" && event.final)!.text!) as {
    bytes: number;
    hash: string;
    args: string[];
    files: Record<string, { bytes: number; hash: string }>;
    settings: unknown;
  };
async function collect(input: HarnessRunSpec): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of createAgyAdapter({ prepareProfileKeychain: () => undefined }).run(
    input,
  )) {
    events.push(event);
  }
  return events;
}

describe("AGY Windows console policy", () => {
  it.each(["1.1.13", "1.5.8"])(
    "keeps the %s version probe console-less and the historical model stamp separate",
    async (version) => {
      observed.version = version;
      const manifest = await createAgyAdapter({
        prepareProfileKeychain: () => undefined,
      }).discover();
      expect(manifest.version).toBe(version);
      expect(manifest.capabilities.known_models_verified_against).toBe("1.1.13");
      expect(observed.captures).toEqual([expect.objectContaining({ windowsConsole: "none" })]);
    },
  );
});

describe("AGY doctor minimum CLI versions (#653)", () => {
  it("accepts a newer installed program without comparing it with the fixture stamp", async () => {
    observed.version = "1.5.8";
    const report = await createAgyAdapter({ prepareProfileKeychain: () => undefined }).doctor(
      {} as never,
    );
    expect(report.checks.find((check) => check.id === "installed")).toMatchObject({
      status: "pass",
    });
    expect(report.checks.find((check) => check.id === "readonly_min_version")).toMatchObject({
      status: "pass",
    });
    expect(report.checks.find((check) => check.id === "workspace_write_min_version")).toMatchObject(
      {
        status: "pass",
      },
    );
    expect(report.reasons.join(" ")).not.toContain("differs from");
    expect(report.checks.some((check) => check.id === "version_pin")).toBe(false);
  });
  it("reports workspace_write_min_version fail on 1.5.3 while readonly passes", async () => {
    observed.version = "1.5.3";
    const report = await createAgyAdapter({ prepareProfileKeychain: () => undefined }).doctor(
      {} as never,
    );
    expect(report.checks.find((c) => c.id === "readonly_min_version")).toMatchObject({
      status: "pass",
    });
    const ww = report.checks.find((c) => c.id === "workspace_write_min_version");
    expect(ww).toMatchObject({ status: "fail" });
    expect(report.reasons).toContain(ww?.detail);
  });
  it("states that readonly runs on the probed 1.1.13 stop for an update", async () => {
    const report = await createAgyAdapter({ prepareProfileKeychain: () => undefined }).doctor(
      {} as Parameters<ReturnType<typeof createAgyAdapter>["doctor"]>[0],
    );
    const check = report.checks.find((c) => c.id === "readonly_min_version");
    expect(check).toMatchObject({ status: "fail" });
    expect(check?.detail).toContain("installed 1.1.13 stops readonly runs before the model");
    expect(report.reasons).toContain(check?.detail);
    const ww = report.checks.find((c) => c.id === "workspace_write_min_version");
    expect(ww).toMatchObject({ status: "fail" });
    expect(report.reasons).toContain(ww?.detail);
    // Fixture stamps do not restrict installed vendor versions.
    expect(report.checks.some((c) => c.id === "version_pin")).toBe(false);
  });
});

describe("AGY native raw stdin selection", () => {
  it.each(["short", "near-limit", "whitespace"])(
    "delivers %s prompt and instructions without a print flag",
    async (size) => {
      const unit = '  Русский 🙂 "quotes"\nline\t end  ';
      // Near the inline bound: still byte-identical stdin (prompt + instructions ~120 KiB).
      const prompt =
        size === "near-limit" ? unit.repeat(1_500) : size === "whitespace" ? " \n\t " : unit;
      const instructions = size === "whitespace" ? undefined : `instructions\n${prompt}\n`;
      const input = spec(prompt, instructions);
      const expected = instructions?.trim()
        ? `[SYSTEM INSTRUCTIONS]\n${instructions.trim()}\n[END SYSTEM INSTRUCTIONS]\n\n${prompt}`
        : prompt;
      const events = await collect(input);
      expect(observed.options).toHaveLength(1);
      const options = observed.options[0]!;
      expect(options.input).toBe(expected);
      expect(options.session).toBeUndefined();
      // An openable CONIN$ selects agy's interactive mode: runs stay console-less on Windows.
      expect(options.windowsConsole).toBe("none");
      for (const flag of ["-p", "--print", "--prompt"]) expect(options.args).not.toContain(flag);
      expect(options.args).not.toContain(expected);
      expect(options.args[options.args.indexOf("--conversation") + 1]).toBe(
        "previous-conversation",
      );
      expect(options.args).toContain("--dangerously-skip-permissions");
      expect(Buffer.byteLength(expected)).toBeLessThan(128 * 1024);
      expect(answerOf(events)).toEqual({
        bytes: Buffer.byteLength(expected),
        hash: createHash("sha256").update(expected).digest("hex"),
        args: options.args,
        files: {},
        settings: null,
      });
      expect(events.some((event) => event.type === "error")).toBe(false);
    },
  );

  it("delivers oversized input whole through run-owned files the child can read", async () => {
    const run = mkdtempSync(join(claudexorOwnedRoot(), "agy-run-"));
    roots.push(run);
    const dir = join(run, "context");
    const unit = '  Русский 🙂 "quotes"\nline\t end  ';
    const prompt = `${unit.repeat(9_000)}TAIL-NONCE-after-192000-bytes 🙂`;
    const instructions = `instructions\n${unit.repeat(200)}\n`;
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(192_000);
    const events = await collect(spec(prompt, instructions, "readonly", dir));
    expect(observed.options).toHaveLength(1);
    const stdin = observed.options[0]!.input!;
    expect(stdin).not.toContain("TAIL-NONCE");
    expect(Buffer.byteLength(stdin)).toBeLessThan(16_384);
    expect(stdin).toContain("ENGINE NOTE (read-only Antigravity run)");
    const answer = answerOf(events);
    // What the child could read is exactly the caller's bytes, per role.
    expect(answer.files).toEqual({
      instructions: {
        bytes: Buffer.byteLength(instructions.trim()),
        hash: createHash("sha256").update(instructions.trim()).digest("hex"),
      },
      task: {
        bytes: Buffer.byteLength(prompt),
        hash: createHash("sha256").update(prompt).digest("hex"),
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        payload: expect.objectContaining({ code: "agy_input_file_delivery" }),
      }),
    );
    // The files stay with the run after the child ends: a resumed conversation may read them again.
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/^agy-input-[0-9a-f]{64}$/)]);
  });

  it("refuses oversized input before spawning when no run-owned directory exists", async () => {
    const prompt = "p".repeat(128 * 1024 + 1);
    const events = await collect(spec(prompt, undefined, "full", null));
    expect(observed.options).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(["error", "completed"]);
    expect(events[0]).toMatchObject({
      payload: { code: "agy_input_file_delivery_unavailable" },
      error: expect.stringContaining("nothing was sent"),
    });
  });

  it("denies commands and writes for a readonly session while keeping profile rules", async () => {
    const input = spec("Review the attached screenshot.", "caller instructions", "readonly");
    const settingsPath = agySettingsPath(input.credential_profile!.isolation_locator!);
    mkdirSync(dirname(settingsPath), { recursive: true });
    const profileSettings = {
      toolPermission: "request-review",
      permissions: {
        allow: ["command(git status)"],
        deny: ["read_file(/secret/**)"],
        ask: ["mcp(*)"],
      },
    };
    writeFileSync(settingsPath, JSON.stringify(profileSettings));
    const events = await collect(input);
    const options = observed.options[0]!;
    expect(
      options.args.slice(options.args.indexOf("--mode"), options.args.indexOf("--mode") + 2),
    ).toEqual(["--mode", "plan"]);
    expect(options.args).not.toContain("--dangerously-skip-permissions");
    const settingsFile = options.args[options.args.indexOf("--settings") + 1]!;
    expect(answerOf(events).settings).toEqual({
      permissions: {
        allow: ["command(git status)", "read_file(*)"],
        deny: ["read_file(/secret/**)", "command(*)", "write_file(*)"],
        ask: ["mcp(*)"],
      },
    });
    // Session only: the profile keeps its own rules (plus the read grant) and the file is gone.
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      ...profileSettings,
      permissions: {
        ...profileSettings.permissions,
        allow: ["command(git status)", "read_file(*)"],
      },
    });
    expect(existsSync(settingsFile)).toBe(false);
    expect(options.input).toMatch(
      /^\[SYSTEM INSTRUCTIONS\]\ncaller instructions\n\nENGINE NOTE \(read-only Antigravity run\): Your file tools may read files and folders outside the workspace as well as inside it, except where the profile's own rules deny or ask about a read, its strict mode prompts for one, or an organization that manages the subscription does not allow it: such a read is refused, so do not retry it\. Shell commands and file writes are denied in this run: such a call returns a permission error instead of running, .+\n\[END SYSTEM INSTRUCTIONS\]\n\nReview the attached screenshot\.$/,
    );
    const codes = events.map((event) => event.payload?.["code"]);
    expect(codes).toContain("agy_readonly_access_note");
    expect(events.filter((e) => e.payload?.code === "agy_readonly_session_policy")).toMatchObject([
      {
        type: "status",
        session_id: input.session_id,
        payload: { deny: ["command(*)", "write_file(*)"] },
      },
    ]);
    expect(codes).not.toContain("agy_read_grant_unavailable");
  });

  it.each([
    ["{ not json", "settings.json is not valid JSON"],
    ["{ nope", "settings.json is not valid JSON"],
    [
      JSON.stringify({ permissions: { deny: "command(*)" } }),
      "settings.json permissions.deny is not a list of rules",
    ],
    [
      JSON.stringify({ permissions: { ask: [{ rule: 1 }] } }),
      "settings.json permissions.ask is not a list of rules",
    ],
    [
      JSON.stringify({ permissions: { allow: [7] } }),
      "settings.json permissions.allow is not a list of rules",
    ],
  ])("refuses readonly before spawning for invalid settings %s", async (saved, reason) => {
    const input = spec("Review.", undefined, "readonly");
    const settingsPath = saveProfile(input, saved);
    const events = await collect(input);
    // Unknown is not empty: no overlay that could replace rules agy may still
    // read, and no run without the denial the readonly note promises.
    expect(observed.options).toHaveLength(0);
    expect(events.map((event) => event.type)).toEqual(["error", "completed"]);
    expect(events[0]).toMatchObject({
      payload: { code: "agy_readonly_session_policy_unavailable" },
      error: `agy readonly cannot deny commands and writes for this run, so nothing was sent: ${reason}`,
    });
    expect(readFileSync(settingsPath, "utf8")).toBe(saved);
  });

  // Review rl-20261108T203611 (Astra): with valid rules and a grant that
  // cannot be saved (ENOSPC there; here a read-only settings directory), the
  // run used to start without the denials.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the readonly denial and the file delivery when the read grant cannot be saved",
    async () => {
      const run = mkdtempSync(join(claudexorOwnedRoot(), "agy-run-"));
      roots.push(run);
      const prompt = `${"plain ledger line\n".repeat(9_000)}TAIL-GRANT-UNSAVED`;
      const input = spec(prompt, undefined, "readonly", join(run, "context"));
      const settingsPath = agySettingsPath(input.credential_profile!.isolation_locator!);
      const profileSettings = JSON.stringify({
        permissions: { allow: ["command(git status)"], deny: ["read_file(/secret/**)"] },
      });
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, profileSettings);
      chmodSync(dirname(settingsPath), 0o500);
      try {
        const events = await collect(input);
        expect(observed.options).toHaveLength(1);
        expect(observed.options[0]!.args).toContain("--settings");
        const answer = answerOf(events);
        expect(answer.settings).toEqual({
          permissions: {
            allow: [
              "command(git status)",
              "read_file(*)",
              ...agyOwnInputRules(join(run, "context")),
            ],
            deny: ["read_file(/secret/**)", "command(*)", "write_file(*)"],
            ask: [],
          },
        });
        expect(answer.files.task).toEqual({
          bytes: Buffer.byteLength(prompt),
          hash: createHash("sha256").update(prompt).digest("hex"),
        });
        const grant = events.find(
          (event) => event.payload?.["code"] === "agy_read_grant_unavailable",
        );
        expect(grant?.text).toContain("only this readonly run's session settings grant reads");
        expect(events.map((event) => event.payload?.["code"])).toContain(
          "agy_readonly_session_policy",
        );
        expect(readFileSync(settingsPath, "utf8")).toBe(profileSettings);
      } finally {
        chmodSync(dirname(settingsPath), 0o700);
      }
    },
  );

  const TERMINAL = { enableTerminalSandbox: true, toolPermission: "proceed-in-sandbox" };
  const GRANT = "read_file(*)";
  function saveProfile(input: HarnessRunSpec, saved: unknown): string {
    const settingsPath = agySettingsPath(input.credential_profile!.isolation_locator!);
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, typeof saved === "string" ? saved : JSON.stringify(saved));
    return settingsPath;
  }
  const codesOf = (events: HarnessEvent[]) => events.map((event) => event.payload?.["code"]);
  const profileOf = (input: HarnessRunSpec): unknown =>
    JSON.parse(readFileSync(agySettingsPath(input.credential_profile!.isolation_locator!), "utf8"));
  const runDir = () => {
    const run = mkdtempSync(join(claudexorOwnedRoot(), "agy-run-"));
    roots.push(run);
    return join(run, "context");
  };
  const oversized = `${"plain ledger line\n".repeat(9_000)}TAIL-WORKSPACE-WRITE`;

  it("keeps interrupted reads only within the original attempt, not another round in the same conversation", async () => {
    const adapter = createAgyAdapter({ prepareProfileKeychain: () => undefined });
    const base = spec(oversized, "Rules", "readonly", runDir());
    const first = {},
      other = {};
    async function send(
      agyInputAttempt: object,
      prompt: string,
      frames: unknown[],
      fresh = false,
      continued?: unknown[],
    ) {
      const init = { event: "init", conversation_id: "thread" };
      observed.frames = [[init, ...frames], ...(continued ? [[init, ...continued]] : [])];
      const events: HarnessEvent[] = [];
      for await (const e of adapter.run({
        ...base,
        session_id: `s-${observed.options.length}`,
        prompt,
        extra: { agyInputAttempt },
        resume_session_id: fresh ? null : "thread",
      }))
        events.push(e);
      return events;
    }
    const read = (name: string, ok = false) => ({
      event: "step_update",
      step_update: {
        step_type: "tool",
        state: ok ? "DONE" : "ERROR",
        tool_info: {
          name: "read_file",
          parameters: { Path: join(dir, name) },
          ...(ok ? { output: "bytes" } : { error: "failed" }),
        },
      },
    });
    const done = { event: "result", result: { status: "SUCCESS", response: "done" } };
    const firstInput = await send(first, oversized, [], true);
    const dir = String(
      firstInput.find((e) => e.payload?.code === "agy_input_file_delivery")!.payload!.directory,
    );
    await send(first, "Continue", [read("task-001.txt")]);
    const second = await send(other, oversized, [read("task-001.txt", true), done]);
    expect(second.some((e) => e.final)).toBe(true);
    const interrupted = {};
    await send(interrupted, oversized, [read("instructions-001.txt"), read("task-001.txt")]);
    const resumed = await send(first, "Continue", [done]);
    expect(codesOf(resumed)).toContain("agy_own_input_unread");
    expect(observed.options.at(-1)!.input).toContain(dir);
    expect(observed.options.at(-1)!.input).not.toContain("instructions-001.txt");
    expect(codesOf(await send(other, "Continue", [done]))).not.toContain("agy_own_input_unread");
    const cut = {
      event: "result",
      result: { status: "SUCCESS", response: "", denied_actions: [{ action: "read_file" }] },
    };
    const rest = readdirSync(dir)
      .filter((name) => name.startsWith("task-"))
      .map((name) => read(name, true));
    const recovered = await send(interrupted, "Continue", [cut], false, [...rest, done]);
    expect(recovered.some((e) => e.final)).toBe(true);
    expect(observed.frames).toHaveLength(0);
  });

  it("requests the terminal sandbox via --settings on agy 1.5.8 or newer, naming no permission list", async () => {
    observed.version = "1.5.14";
    const input = spec("Fix it.", "caller instructions", "workspace_write");
    const saved = JSON.stringify({
      theme: "dark",
      permissions: {
        allow: ["command(git status)"],
        deny: ["command(rm -rf /)"],
        ask: ["mcp(*)"],
      },
    });
    const settingsPath = saveProfile(input, saved);
    const events = await collect(input);
    const options = observed.options[0]!;
    expect(options.input).toBe(
      `[SYSTEM INSTRUCTIONS]\ncaller instructions\n\n${AGY_WORKSPACE_WRITE_TERMINAL_NOTE}\n[END SYSTEM INSTRUCTIONS]\n\nFix it.`,
    );
    expect(codesOf(events)).toContain("agy_workspace_write_access_note");
    expect(
      options.args.slice(options.args.indexOf("--mode"), options.args.indexOf("--mode") + 2),
    ).toEqual(["--mode", "accept-edits"]);
    expect(options.args).not.toContain("--dangerously-skip-permissions");
    const settingsFile = options.args[options.args.indexOf("--settings") + 1]!;
    // Only the two terminal keys: the profile's lists stay the ones agy reads itself.
    expect(answerOf(events).settings).toEqual(TERMINAL);
    // Like every agy run, the profile keeps its rules and gains only the read grant.
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      theme: "dark",
      permissions: {
        allow: ["command(git status)", GRANT],
        deny: ["command(rm -rf /)"],
        ask: ["mcp(*)"],
      },
    });
    expect(existsSync(settingsFile)).toBe(false);
    const codes = codesOf(events);
    const policies = events.filter(
      (event) => event.payload?.code === "agy_workspace_write_session_policy",
    );
    expect(policies).toMatchObject([
      { type: "status", session_id: input.session_id, payload: { requested: TERMINAL } },
    ]);
    expect(policies[0]?.text).toContain("request agy's terminal sandbox");
    expect(policies[0]?.text).toContain("Requested, not observed");
    expect(policies[0]?.text).toContain("it is no isolation for untrusted code");
    expect(policies[0]?.text).toContain("on a personal account also outside the sandbox");
    expect(codes).not.toContain("agy_read_grant_unavailable");
    expect(codes).not.toContain("agy_readonly_access_note");
    expect(codes).not.toContain("agy_readonly_session_policy");
  });

  it.each(["missing", "null"])("keeps the read grant with %s permissions", async (state) => {
    observed.version = "1.5.14";
    const input = spec(oversized, undefined, "workspace_write", runDir());
    if (state === "null") saveProfile(input, { permissions: null });
    const events = await collect(input);
    expect(profileOf(input)).toEqual({ permissions: { allow: [GRANT] } });
    const answer = answerOf(events);
    // The input is read through that grant; the session file names no list.
    expect(answer.files.task).toEqual(fileDigest(oversized));
    expect(answer.settings).toEqual(TERMINAL);
    expect(codesOf(events)).not.toContain("agy_read_grant_unavailable");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "carries a read grant it could not save in the session file on agy 1.5.7 or newer",
    async () => {
      const dir = runDir();
      const input = spec("Fix it.", undefined, "workspace_write", dir);
      const lists = { allow: ["command(git status)"], deny: ["command(sudo)"], ask: ["mcp(*)"] };
      const saved = JSON.stringify({ toolPermission: "request-review", permissions: lists });
      const settingsPath = saveProfile(input, saved);
      chmodSync(dirname(settingsPath), 0o500);
      try {
        // The lists as read with the grant; no other rule, and the saved choice kept.
        const carried = { ...lists, allow: [...lists.allow, GRANT] };
        for (const version of ["1.5.7", "1.5.14"]) {
          observed.version = version;
          observed.options.length = 0;
          const small = await collect(input);
          expect(observed.options).toHaveLength(1);
          expect(answerOf(small).settings).toEqual({ permissions: carried });
          expect(
            small.find((event) => event.payload?.["code"] === "agy_read_grant_unavailable")?.text,
          ).toContain("only this workspace_write run's session settings grant reads");
          observed.options.length = 0;
          const large = await collect({ ...input, prompt: oversized });
          expect(observed.options).toHaveLength(1);
          const answer = answerOf(large);
          expect(answer.settings).toEqual({ permissions: carried });
          expect(answer.files.task?.bytes).toBe(Buffer.byteLength(oversized));
          expect(codesOf(large)).not.toContain("agy_workspace_write_session_policy");
        }
        expect(readFileSync(settingsPath, "utf8")).toBe(saved);
      } finally {
        chmodSync(dirname(settingsPath), 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "carries the grant beside the terminal request, and refuses only input it must read on an older or undetermined agy",
    async () => {
      const dir = runDir();
      const input = spec("Fix it.", undefined, "workspace_write", dir);
      const saved = JSON.stringify({ permissions: { allow: ["command(git status)"] } });
      const settingsPath = saveProfile(input, saved);
      chmodSync(dirname(settingsPath), 0o500);
      try {
        observed.version = "1.5.14";
        const both = await collect({ ...input, prompt: oversized });
        expect(answerOf(both).settings).toEqual({
          permissions: { allow: ["command(git status)", GRANT], deny: [], ask: [] },
          ...TERMINAL,
        });
        expect(codesOf(both)).toContain("agy_workspace_write_session_policy");
        for (const version of ["1.5.6", null]) {
          observed.version = version as string;
          observed.options.length = 0;
          const small = await collect(input);
          expect(observed.options).toHaveLength(1);
          expect(answerOf(small).settings).toBeNull();
          expect(
            small.find((event) => event.payload?.["code"] === "agy_read_grant_unavailable")?.text,
          ).toContain("agy may refuse reads outside the workspace without asking");
          const large = await collect({ ...input, prompt: oversized });
          expect(observed.options).toHaveLength(1);
          expect(large.slice(-2).map((event) => event.type)).toEqual(["error", "completed"]);
          expect(large.at(-2)).toMatchObject({
            payload: { code: "agy_input_file_delivery_unavailable" },
            error: expect.stringContaining("the profile read grant is unavailable"),
          });
        }
        expect(readFileSync(settingsPath, "utf8")).toBe(saved);
      } finally {
        chmodSync(dirname(settingsPath), 0o700);
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "refuses file input whose only grant is a session file it cannot write, and runs inline input without it",
    async () => {
      observed.version = "1.5.14";
      const input = spec("Fix it.", undefined, "workspace_write", runDir());
      const settingsPath = saveProfile(input, JSON.stringify({}));
      const blocked = mkdtempSync(join(claudexorOwnedRoot(), "agy-tmp-blocked-"));
      roots.push(blocked);
      chmodSync(dirname(settingsPath), 0o500);
      chmodSync(blocked, 0o500);
      const previous = process.env.TMPDIR;
      process.env.TMPDIR = blocked;
      try {
        const large = await collect({ ...input, prompt: oversized });
        expect(observed.options).toHaveLength(0);
        expect(large.slice(-2).map((event) => event.type)).toEqual(["error", "completed"]);
        expect(large.at(-2)).toMatchObject({
          payload: { code: "agy_workspace_write_session_policy_unwritable" },
          error: expect.stringContaining("nothing was sent"),
        });
        // Never announced: the request never reached a launch.
        expect(codesOf(large)).not.toContain("agy_workspace_write_session_policy");
        expect(codesOf(large)).not.toContain("agy_workspace_write_access_note");
        const small = await collect(input);
        expect(observed.options).toHaveLength(1);
        expect(observed.options[0]!.args).not.toContain("--settings");
        // Without --settings, stdin and access-note status must NOT claim the terminal sandbox.
        expect(observed.options[0]!.input).toContain(AGY_WORKSPACE_WRITE_ASK_NOTE);
        expect(observed.options[0]!.input).not.toContain(AGY_WORKSPACE_WRITE_TERMINAL_NOTE);
        expect(
          small.find((event) => event.payload?.["code"] === "agy_workspace_write_access_note")
            ?.payload?.["note"],
        ).toBe(AGY_WORKSPACE_WRITE_ASK_NOTE);
        const lacks = small.find(
          (event) => event.payload?.["code"] === "agy_workspace_write_session_policy_unwritable",
        );
        expect(lacks?.type).toBe("status");
        expect(lacks?.text).toContain("it requests no terminal sandbox");
        expect(lacks?.text).toContain("it carries no read grant in place of the one");
        expect(codesOf(small)).not.toContain("agy_workspace_write_session_policy");
      } finally {
        if (previous === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previous;
        chmodSync(blocked, 0o700);
        chmodSync(dirname(settingsPath), 0o700);
      }
    },
  );

  it("announces the terminal request only with a launch, never for refused input", async () => {
    observed.version = "1.5.14";
    // No run-owned directory for an input over the inline limit: refused.
    const refused = await collect(spec("p".repeat(128 * 1024 + 1), undefined, "workspace_write"));
    expect(observed.options).toHaveLength(0);
    expect(codesOf(refused)).toContain("agy_input_file_delivery_unavailable");
    expect(codesOf(refused)).not.toContain("agy_workspace_write_session_policy");
  });

  it.each(["allow", "ask", "deny"])(
    "checks the %s list before saving the grant or requesting the terminal mode",
    async (list) => {
      observed.version = "1.5.14";
      const input = spec("Fix it.", undefined, "workspace_write");
      const saved = JSON.stringify({
        permissions: { allow: ["command(git status)"], [list]: "command(sudo)" },
      });
      const settingsPath = saveProfile(input, saved);
      const events = await collect(input);
      // Ordinary inline work still runs, with neither the grant nor the request.
      expect(observed.options).toHaveLength(1);
      expect(observed.options[0]!.args).not.toContain("--settings");
      expect(observed.options[0]!.args).toContain("accept-edits");
      expect(readFileSync(settingsPath, "utf8")).toBe(saved);
      const unavailable = events.find(
        (event) => event.payload?.["code"] === "agy_workspace_write_session_policy_unavailable",
      );
      expect(
        unavailable?.text?.endsWith(`: settings.json permissions.${list} is not a list of rules`),
      ).toBe(true);
      expect(codesOf(events)).not.toContain("agy_workspace_write_terminal_kept");
      expect(codesOf(events)).toContain("agy_read_grant_unavailable");
      expect(codesOf(events)).not.toContain("agy_workspace_write_session_policy");
    },
  );

  function expectLimits(status: HarnessEvent | undefined) {
    expect(status?.text).toContain(
      "its file edits follow accept-edits within the profile's own settings",
    );
    expect(status?.text).toContain("a shell command agy would ask about is denied without asking");
    expect(status?.text).not.toContain("this run edits files");
  }
  function expectAdmission(events: HarnessEvent[]) {
    expect(codesOf(events)).not.toContain("agy_workspace_write_strict_unverified");
    expect(codesOf(events)).not.toContain("agy_workspace_write_admin_controls_unverified");
  }
  it.each([
    [{ toolPermission: "request-review" }, 'toolPermission is "request-review"'],
    [{ toolPermission: "strict" }, 'toolPermission is "strict"'],
    [{ toolPermission: "always-proceed" }, 'toolPermission is "always-proceed"'],
    [{ toolPermission: "ask-twice" }, "toolPermission has a value this engine does not recognize"],
    [{ enableTerminalSandbox: false }, "enableTerminalSandbox is false"],
    [{ toolPermission: null }, "toolPermission has a value this engine does not recognize"],
    [
      { enableTerminalSandbox: "on" },
      "enableTerminalSandbox has a value this engine does not recognize",
    ],
    [
      { toolPermission: "proceed-in-sandbox", enableTerminalSandbox: false },
      "enableTerminalSandbox is false",
    ],
  ])(
    "keeps the profile's own %j and sends a short workspace_write run no settings",
    async (saved, reason) => {
      observed.version = "1.5.14";
      const input = spec("Fix it.", undefined, "workspace_write");
      const settingsPath = saveProfile(input, saved);
      const events = await collect(input);
      expect(observed.options).toHaveLength(1);
      expect(observed.options[0]!.args).not.toContain("--settings");
      expect(observed.options[0]!.args).toContain("accept-edits");
      expect(answerOf(events).settings).toBeNull();
      const kept = events.find(
        (event) => event.payload?.["code"] === "agy_workspace_write_terminal_kept",
      );
      expect(kept).toMatchObject({
        type: "status",
        text: expect.stringContaining("requests no terminal sandbox"),
      });
      expectLimits(kept);
      expectAdmission(events);
      expect(kept!.text!.endsWith(`: the profile's ${reason}`)).toBe(true);
      expect(codesOf(events)).not.toContain("agy_workspace_write_session_policy");
      expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
        ...saved,
        permissions: { allow: [GRANT] },
      });
    },
  );

  it("starts a workspace_write run without session settings when the profile settings are unreadable", async () => {
    observed.version = "1.5.14";
    const input = spec("Fix.", undefined, "workspace_write");
    const settingsPath = saveProfile(input, "{ not json");
    const events = await collect(input);
    expect(observed.options).toHaveLength(1);
    expect(observed.options[0]!.args).not.toContain("--settings");
    expect(observed.options[0]!.args).toContain("accept-edits");
    expect(
      events.find(
        (event) => event.payload?.["code"] === "agy_workspace_write_session_policy_unavailable",
      ),
    ).toMatchObject({
      type: "status",
      text: expect.stringMatching(/headless turn: settings\.json is not valid JSON$/),
    });
    expectAdmission(events);
    expect(codesOf(events)).not.toContain("agy_workspace_write_terminal_kept");
    expect(codesOf(events)).not.toContain("agy_workspace_write_session_policy");
    expect(codesOf(events)).toContain("agy_read_grant_unavailable");
    expect(readFileSync(settingsPath, "utf8")).toBe("{ not json");
  });

  it.each(["1.1.13", "1.4.10", "1.5.7", "1.5.8-rc.1"] as const)(
    "runs a short workspace_write task on a known older agy %s without session settings",
    async (version) => {
      observed.version = version;
      const events = await collect(spec("Fix it.", undefined, "workspace_write"));
      expect(observed.options).toHaveLength(1);
      expect(observed.options[0]!.args).not.toContain("--settings");
      expect(observed.options[0]!.args).toContain("accept-edits");
      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(events.some((event) => event.type === "message" && event.final)).toBe(true);
      const status = events.find(
        (event) => event.payload?.code === "agy_workspace_write_version_unsupported",
      );
      expect(status).toMatchObject({
        type: "status",
        payload: { installed_version: version, min_version: "1.5.8" },
        text: expect.stringContaining("requests no terminal sandbox"),
      });
      expectLimits(status);
      expect(codesOf(events)).not.toContain("agy_workspace_write_session_policy");
    },
  );

  it.each([
    ["1.1.13", { toolPermission: "strict" }, 'the profile\'s toolPermission is "strict"'],
    ["1.5.6", { toolPermission: "strict" }, 'the profile\'s toolPermission is "strict"'],
    ["1.5.7-rc.1", { toolPermission: "strict" }, 'the profile\'s toolPermission is "strict"'],
    [null, { toolPermission: "strict" }, 'the profile\'s toolPermission is "strict"'],
    ["1.5.6", "{ not json", "so it is unknown whether they set toolPermission"],
    [null, "{ not json", "so it is unknown whether they set toolPermission"],
    // Saved rules that let commands run without asking do not lift the refusal.
    [
      "1.5.6",
      { toolPermission: "strict", permissions: { allow: ["command(*)", "command(npm test)"] } },
      'the profile\'s toolPermission is "strict"',
    ],
  ] as const)(
    "refuses workspace_write before spawning on agy %s for a profile whose strict accept-edits might loosen (%j)",
    async (version, saved, cause) => {
      observed.version = version as string;
      const input = spec("Fix it.", undefined, "workspace_write");
      const settingsPath = saveProfile(input, saved);
      const before = readFileSync(settingsPath, "utf8");
      const events = await collect(input);
      expect(observed.options).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual(["error", "completed"]);
      expect(events[0]).toMatchObject({
        payload: {
          code: "agy_workspace_write_strict_unverified",
          installed_version: version,
          min_version: "1.5.7",
        },
        error: expect.stringContaining(cause),
      });
      expect(events[0]!.error).toMatch(/^agy workspace_write did not start, so nothing was sent: /);
      expect(events[0]!.error!.endsWith("; update agy to 1.5.7 or newer")).toBe(true);
      expect(readFileSync(settingsPath, "utf8")).toBe(before);
    },
  );

  it("admits a strict profile on agy 1.5.7, where file edits still ask under strict", async () => {
    observed.version = "1.5.7";
    const input = spec("Fix it.", undefined, "workspace_write");
    saveProfile(input, { toolPermission: "strict" });
    const events = await collect(input);
    expect(observed.options).toHaveLength(1);
    expect(observed.options[0]!.args).toContain("accept-edits");
    expect(observed.options[0]!.args).not.toContain("--settings");
    expectAdmission(events);
  });

  it.each([
    ["1.1.13", { permissions: { allow: ["command(*)"] } }, "the profile's allow rule command(*)"],
    ["1.5.7", { permissions: { allow: ["command(*)"] } }, "the profile's allow rule command(*)"],
    [null, { permissions: { allow: ["command(*)"] } }, "the profile's allow rule command(*)"],
    [
      "1.5.7",
      { toolPermission: "always-proceed" },
      'the profile\'s toolPermission "always-proceed"',
    ],
    [
      "1.5.8-rc.1",
      { toolPermission: "always-proceed", permissions: { allow: ["command(*)"] } },
      'the profile\'s toolPermission "always-proceed"',
    ],
    // Strict is admitted from 1.5.7; a saved permission for every command is not.
    [
      "1.5.7",
      { toolPermission: "strict", permissions: { allow: ["command(*)"] } },
      "the profile's allow rule command(*)",
    ],
    ["1.5.7", "{ not json", "so it is unknown whether they let every shell command run"],
    [
      "1.5.7",
      { permissions: { allow: ["command(*)"], ask: "mcp(*)" } },
      "so it is unknown whether they let every shell command run",
    ],
  ] as const)(
    "refuses workspace_write before spawning on agy %s for a saved permission for every command (%j)",
    async (version, saved, cause) => {
      observed.version = version as string;
      const input = spec("Fix it.", undefined, "workspace_write");
      const settingsPath = saveProfile(input, saved);
      const before = readFileSync(settingsPath, "utf8");
      const events = await collect(input);
      expect(observed.options).toHaveLength(0);
      expect(events.map((event) => event.type)).toEqual(["error", "completed"]);
      expect(events[0]).toMatchObject({
        payload: {
          code: "agy_workspace_write_admin_controls_unverified",
          installed_version: version,
          min_version: "1.5.8",
        },
        error: expect.stringContaining(cause),
      });
      expect(events[0]!.error).toMatch(/^agy workspace_write did not start, so nothing was sent: /);
      expect(events[0]!.error).toContain("Gemini Enterprise admin controls");
      expect(events[0]!.error!.endsWith("; update agy to 1.5.8 or newer")).toBe(true);
      // The saved rules stay exactly as they were: no grant, no rewrite.
      expect(readFileSync(settingsPath, "utf8")).toBe(before);
    },
  );

  it("treats a settings file with a byte order mark as unreadable, never as empty", async () => {
    const saved = `\uFEFF${JSON.stringify({ toolPermission: "strict" })}`;
    observed.version = "1.5.14";
    const current = spec("Fix it.", undefined, "workspace_write");
    const currentPath = saveProfile(current, saved);
    const ran = await collect(current);
    expect(observed.options).toHaveLength(1);
    expect(observed.options[0]!.args).not.toContain("--settings");
    expect(codesOf(ran)).toContain("agy_workspace_write_session_policy_unavailable");
    expect(readFileSync(currentPath, "utf8")).toBe(saved);
    observed.options.length = 0;
    observed.version = "1.5.6";
    const older = spec("Fix it.", undefined, "workspace_write");
    saveProfile(older, saved);
    const refused = await collect(older);
    expect(observed.options).toHaveLength(0);
    expect(codesOf(refused)).toContain("agy_workspace_write_strict_unverified");
  });

  it("starts workspace_write without the terminal request when the agy version is undetermined", async () => {
    observed.version = null as unknown as string;
    const events = await collect(spec("Fix it.", undefined, "workspace_write"));
    expect(observed.options).toHaveLength(1);
    expect(observed.options[0]!.args).not.toContain("--settings");
    expect(observed.options[0]!.args).toContain("accept-edits");
    const codes = codesOf(events);
    const status = events.find(
      (event) => event.payload?.code === "agy_workspace_write_version_unknown",
    );
    expect(status).toMatchObject({ type: "status", payload: { min_version: "1.5.8" } });
    expectLimits(status);
    expect(codes).not.toContain("agy_workspace_write_version_unsupported");
    expect(codes).not.toContain("agy_workspace_write_session_policy");
  });

  it("sends the terminal request to a prerelease of a later agy", async () => {
    observed.version = "1.6.0-rc.1";
    const events = await collect(spec("Fix it.", undefined, "workspace_write"));
    expect(observed.options[0]!.args).toContain("--settings");
    expect(answerOf(events).settings).toEqual(TERMINAL);
  });

  it("delivers oversized workspace_write input whole through the read grant, naming no list", async () => {
    observed.version = "1.5.14";
    const dir = runDir();
    const input = spec(oversized, "caller instructions", "workspace_write", dir);
    const lists = {
      allow: ["command(git status)"],
      deny: ["read_file(/secret)", "command(sudo)"],
      ask: ["mcp(*)"],
    };
    saveProfile(input, { permissions: lists });
    const events = await collect(input);
    expect(observed.options).toHaveLength(1);
    expect(observed.options[0]!.input).not.toContain("TAIL-WORKSPACE-WRITE");
    const answer = answerOf(events);
    expect(answer.files).toEqual({
      task: fileDigest(oversized),
      instructions: fileDigest("caller instructions"),
    });
    expect(readdirSync(dir)).toEqual([expect.stringMatching(/^agy-input-[0-9a-f]{64}$/)]);
    expect(answer.settings).toEqual(TERMINAL);
    expect(profileOf(input)).toEqual({ permissions: { ...lists, allow: [...lists.allow, GRANT] } });
    const codes = codesOf(events);
    expect(codes).toContain("agy_input_file_delivery");
    expect(codes).toContain("agy_workspace_write_session_policy");
  });

  it.each(["1.1.13", "1.4.10", "1.5.7", null] as const)(
    "delivers oversized input whole on agy %s through the read grant, without session settings",
    async (version) => {
      observed.version = version as string;
      const input = spec(oversized, undefined, "workspace_write", runDir());
      const events = await collect(input);
      expect(observed.options).toHaveLength(1);
      expect(observed.options[0]!.args).not.toContain("--settings");
      const answer = answerOf(events);
      expect(answer.settings).toBeNull();
      expect(answer.files.task).toEqual(fileDigest(oversized));
      expect(profileOf(input)).toEqual({ permissions: { allow: [GRANT] } });
    },
  );

  const asks = "asks before every read, which a headless run cannot answer";
  it.each([
    ["readonly", { toolPermission: "strict" }, `the profile's toolPermission "strict" ${asks}`],
    [
      "workspace_write",
      { toolPermission: "strict" },
      `the profile's toolPermission "strict" ${asks}`,
    ],
    [
      "inherit_native",
      { permissions: { ask: ["read_file(*)"] } },
      `the profile's ask rule read_file(*) ${asks}`,
    ],
    [
      "readonly",
      { permissions: { deny: ["read_file(*)"] } },
      "the profile's deny rule read_file(*) refuses every read",
    ],
    [
      "full",
      { permissions: { deny: ["read_file(*)"] } },
      "the profile's deny rule read_file(*) refuses every read",
    ],
    // An unrelated malformed list does not hide the explicit denial.
    [
      "full",
      { permissions: { deny: ["read_file(*)"], ask: "mcp(*)" } },
      "the profile's deny rule read_file(*) refuses every read",
    ],
  ] as const)(
    "refuses %s input it must deliver as files when the profile's own settings hold every read (%j)",
    async (access, saved, reason) => {
      observed.version = "1.5.14";
      const dir = runDir();
      const input = spec(oversized, undefined, access, dir);
      saveProfile(input, saved);
      const events = await collect(input);
      expect(observed.options).toHaveLength(0);
      expect(events.slice(-2).map((event) => event.type)).toEqual(["error", "completed"]);
      expect(events.at(-2)).toMatchObject({
        payload: { code: "agy_input_file_delivery_unavailable" },
        error: expect.stringContaining(`-byte limit for its standard input, and ${reason}`),
      });
      expect(events.at(-2)!.error).toMatch(
        /so agy could refuse to read the input files; nothing was sent$/,
      );
      expect(existsSync(dir)).toBe(false);
      // Inline input needs no file read and still runs.
      const inline = await collect({ ...input, prompt: "Fix it." });
      expect(observed.options).toHaveLength(1);
      expect(codesOf(inline)).not.toContain("agy_input_file_delivery_unavailable");
    },
  );

  it("delivers files to a full run whose prompts it approves, under strict or an ask rule", async () => {
    const input = spec(oversized, undefined, "full", runDir());
    saveProfile(input, { toolPermission: "strict", permissions: { ask: ["read_file(*)"] } });
    const events = await collect(input);
    expect(observed.options).toHaveLength(1);
    expect(answerOf(events).files.task).toEqual(fileDigest(oversized));
  });

  it("refuses oversized workspace_write input before sending when the settings cannot be read", async () => {
    observed.version = "1.5.14";
    const dir = runDir();
    const input = spec(oversized, undefined, "workspace_write", dir);
    saveProfile(input, "{ not json");
    const events = await collect(input);
    expect(observed.options).toHaveLength(0);
    expect(events.slice(-2).map((event) => event.type)).toEqual(["error", "completed"]);
    expect(events.at(-2)).toMatchObject({
      payload: { code: "agy_input_file_delivery_unavailable" },
      error: expect.stringContaining("the profile read grant is unavailable"),
    });
    expect(existsSync(dir)).toBe(false);
  });

  it("gates on the program this run launches and ends cleanly when aborted meanwhile", async () => {
    observed.version = "1.5.14";
    const cwd = runDir();
    mkdirSync(cwd);
    const input = { ...spec("Fix it.", undefined, "workspace_write"), cwd };
    await collect(input);
    expect(observed.options).toHaveLength(1);
    // The decision and the pre-launch confirmation ask the same observation:
    // the profile's own HOME and the run's directory, as at launch.
    expect(observed.gates).toHaveLength(2);
    for (const gate of observed.gates) {
      expect(gate!.cwd).toBe(input.cwd);
      // Its version probe starts console-less on Windows, like the run.
      expect(gate!.windowsConsole).toBe("none");
      expect(gate!.environment?.["HOME"]).toBe(
        realpathSync(input.credential_profile!.isolation_locator!),
      );
    }

    // Before observation, after the version read, and during the final check.
    for (const phase of [0, 1, 2]) {
      observed.options.length = 0;
      observed.gates.length = 0;
      const controller = new AbortController();
      observed.onGate = (count) => {
        if (count === phase) controller.abort();
      };
      if (phase === 0) controller.abort();
      const events = await collect({ ...input, extra: { abortSignal: controller.signal } });
      expect(observed.gates).toHaveLength(phase);
      expect(observed.options).toHaveLength(0);
      expect(events).toMatchObject([{ type: "completed", aborted: true }]);
    }
  });

  it("decides workspace_write access from the settings as they are after model selection", async () => {
    observed.version = "1.5.14";
    const input = {
      ...spec("Fix it.", undefined, "workspace_write"),
      effort_hint: "high",
    } satisfies HarnessRunSpec;
    const settingsPath = saveProfile(input, {});
    const before = { gates: -1 };
    // While the account's model list is read, the user saves a benign preference.
    observed.models = () => {
      before.gates = observed.gates.length;
      writeFileSync(settingsPath, JSON.stringify({ toolPermission: "request-review" }));
      return "gemini-fixture-low\tLow\ngemini-fixture-high\tHigh\n";
    };
    const events = await collect(input);
    // The model was selected before any access decision was taken.
    expect(before.gates).toBe(0);
    expect(observed.options).toHaveLength(1);
    const args = observed.options[0]!.args;
    expect(args[args.indexOf("--model") + 1]).toBe("gemini-fixture-high");
    // The outgoing declaration follows the current preference: no terminal request.
    expect(args).not.toContain("--settings");
    expect(answerOf(events).settings).toBeNull();
    expect(
      events.find((event) => event.payload?.["code"] === "agy_workspace_write_terminal_kept")?.text,
    ).toMatch(/: the profile's toolPermission is "request-review"$/);
    expect(codesOf(events)).not.toContain("agy_workspace_write_session_policy");
    expect(codesOf(events)).not.toContain("agy_profile_settings_changed");
    expect(profileOf(input)).toEqual({
      toolPermission: "request-review",
      permissions: { allow: [GRANT] },
    });
  });

  it.each([
    ["1.5.14", "1.5.6", { toolPermission: "strict" }],
    ["1.5.14", null, {}],
    ["1.5.6", "1.5.14", {}],
  ] as const)(
    "refuses before sending when agy changes from %s to %s between its version read and the launch",
    async (decided, launch, saved) => {
      observed.sequence.push(decided, launch);
      const input = spec("Fix it.", undefined, "workspace_write");
      saveProfile(input, saved);
      const events = await collect(input);
      expect(observed.options).toHaveLength(0);
      expect(events.slice(-2).map((event) => event.type)).toEqual(["error", "completed"]);
      expect(events.at(-2)).toMatchObject({
        payload: {
          code: "agy_workspace_write_program_changed",
          installed_version: decided,
          launch_version: launch,
        },
        error: expect.stringContaining("nothing was sent"),
      });
      expect(codesOf(events)).not.toContain("agy_workspace_write_session_policy");
    },
  );

  it.each([
    { access: "full", unreadable: false },
    { access: "inherit_native", unreadable: false },
    { access: "full", unreadable: true },
  ] as const)(
    "keeps $access argv and input free of session settings policy (unreadable: $unreadable)",
    async ({ access, unreadable }) => {
      const input = spec("Fix it.", "caller instructions", access);
      if (unreadable) saveProfile(input, "{ not json");
      const events = await collect(input);
      expect(observed.options[0]!.input).toBe(
        "[SYSTEM INSTRUCTIONS]\ncaller instructions\n[END SYSTEM INSTRUCTIONS]\n\nFix it.",
      );
      expect(observed.options[0]!.args).not.toContain("--settings");
      expect(answerOf(events).settings).toBeNull();
      const codes = events.map((event) => event.payload?.["code"]);
      expect(codes).not.toContain("agy_readonly_access_note");
      expect(codes).not.toContain("agy_readonly_session_policy");
      expect(codes).not.toContain("agy_workspace_write_session_policy");
      expect(codes).not.toContain("agy_read_grant_unavailable");
    },
  );

  it("refuses only actual empty input before spawn, while instructions alone remain usable", async () => {
    const empty = await collect(spec(""));
    expect(observed.options).toHaveLength(0);
    expect(empty.map((event) => event.type)).toEqual(["error", "completed"]);
    expect(empty[0]?.error).toContain("nonempty input");
    const instructionsOnly = await collect(spec("", "system input"));
    expect(observed.options).toHaveLength(1);
    expect(instructionsOnly.some((event) => event.type === "message" && event.final)).toBe(true);
    const stdin = "[SYSTEM INSTRUCTIONS]\nsystem input\n[END SYSTEM INSTRUCTIONS]\n\n";
    expect(answerOf(instructionsOnly)).toMatchObject(fileDigest(stdin));
  });
});
