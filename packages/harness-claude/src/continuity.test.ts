import { afterEach, describe, expect, it } from "vitest";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CONTINUITY_PROFILE_LOCATOR_ENV, RESUME_SESSION_MISSING } from "@claudexor/core";
import { HarnessEvent, HarnessRunSpec } from "@claudexor/schema";
import {
  claudeContinuity,
  claudeProjectDirName,
  claudeStoreDir,
  typeMissingClaudeSession,
} from "./continuity.js";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })), 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function store(root: string, name: string): string {
  // Registered profile stores live under the Claudexor-owned root (the test
  // sandbox CLAUDEXOR_CONFIG_DIR), so the canonicalizer admits them.
  const dir = join(root, "profiles", `claude-${name}`);
  mkdirSync(dir, { recursive: true });
  roots.push(dir);
  // The store canonicalizer resolves symlinks (macOS /var → /private/var).
  return realpathSync(dir);
}

function seed(storeDir: string, cwd: string, sid: string, withSidecar: boolean): string {
  const projectDir = join(storeDir, "projects", claudeProjectDirName(cwd));
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, `${sid}.jsonl`);
  writeFileSync(file, `{"type":"user","session_id":"${sid}"}\n`);
  if (withSidecar) {
    mkdirSync(join(projectDir, sid, "tool-results"), { recursive: true });
    writeFileSync(join(projectDir, sid, "tool-results", "big.txt"), "spilled output\n");
  }
  return file;
}

describe("claude continuity", () => {
  it("encodes the cwd like Claude Code and resolves the store from the engine's locator key", () => {
    expect(claudeProjectDirName("/Users/anton/work.dir/x_y")).toBe("-Users-anton-work-dir-x-y");
    const root = process.env.CLAUDEXOR_CONFIG_DIR!;
    const a = store(root, "a");
    expect(claudeStoreDir({ [CONTINUITY_PROFILE_LOCATOR_ENV]: a })).toBe(a);
  });

  it("locates the unique transcript and its tool-results even after a change of cwd", async () => {
    const root = process.env.CLAUDEXOR_CONFIG_DIR!;
    const a = store(root, "a");
    const env = { [CONTINUITY_PROFILE_LOCATOR_ENV]: a };
    expect(await claudeContinuity.locate({ nativeSessionId: "sid-1", cwd: "/w" }, env)).toEqual({
      found: false,
    });
    const file = seed(a, "/w", "sid-1", true);
    const located = await claudeContinuity.locate({ nativeSessionId: "sid-1", cwd: "/w" }, env);
    expect(located).toMatchObject({
      found: true,
      file,
      sidecars: [join(a, "projects", claudeProjectDirName("/w"), "sid-1")],
    });
    // The same session resumed under ANOTHER cwd: found by scanning project dirs.
    const other = await claudeContinuity.locate(
      { nativeSessionId: "sid-1", cwd: "/elsewhere" },
      env,
    );
    expect(other).toMatchObject({ found: true, file });
    const newer = seed(a, "/other", "sid-1", false);
    utimesSync(file, 1000, 1000);
    utimesSync(newer, 2000, 2000);
    expect(
      await claudeContinuity.locate({ nativeSessionId: "sid-1", cwd: "/w" }, env),
    ).toMatchObject({
      found: true,
      file: newer,
      sidecars: [],
    });
  });

  it("fix7 A4a: a cwd change keeps the newest owned history for ordinary resume but not for transfer", async () => {
    const a = store(process.env.CLAUDEXOR_CONFIG_DIR!, "ambiguous");
    const b = store(process.env.CLAUDEXOR_CONFIG_DIR!, "ambiguous-target");
    const env = { [CONTINUITY_PROFILE_LOCATOR_ENV]: a };
    const old = seed(a, "/w", "ambiguous", false);
    const latest = seed(a, "/other", "ambiguous", true);
    utimesSync(old, 100, 100);
    const located = await claudeContinuity.locate({ nativeSessionId: "ambiguous", cwd: "/w" }, env);
    expect(located).toMatchObject({ found: true, file: latest });
    if (!located.found) throw new Error("fixture not located");
    expect(
      await claudeContinuity.move(located, env, { [CONTINUITY_PROFILE_LOCATOR_ENV]: b }, "/w"),
    ).toMatchObject({ ok: false });
    expect(existsSync(old)).toBe(true);
    expect(existsSync(latest)).toBe(true);
    expect(existsSync(join(b, "projects"))).toBe(false);
  });

  it("moves the transcript and its sidecar into the target store at the target cwd, then retires the source", async () => {
    const root = process.env.CLAUDEXOR_CONFIG_DIR!;
    const a = store(root, "a");
    const b = store(root, "b");
    const file = seed(a, "/w", "sid-2", true);
    writeFileSync(join(a, ".claude.json"), '{"oauthAccount":"never-copied"}');
    const envA = { [CONTINUITY_PROFILE_LOCATOR_ENV]: a };
    const envB = { [CONTINUITY_PROFILE_LOCATOR_ENV]: b };
    const located = await claudeContinuity.locate({ nativeSessionId: "sid-2", cwd: "/w" }, envA);
    if (!located.found) throw new Error("fixture not located");
    const moved = await claudeContinuity.move(
      { file: located.file, sidecars: located.sidecars, nativeSessionId: "sid-2" },
      envA,
      envB,
      "/w2",
    );
    expect(moved).toMatchObject({ ok: true, resumeRef: { nativeSessionId: "sid-2" } });
    if (!moved.ok || !moved.custody) throw new Error("missing move custody");
    const { custody } = moved;
    const { sourceBackup } = custody.recoveryPaths;
    const original = '{"type":"user","session_id":"sid-2"}\n';
    const appended = '{"type":"assistant"}\n';
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(sourceBackup, "utf8")).toBe(original);
    const targetDir = join(b, "projects", claudeProjectDirName("/w2"));
    const checkCopy = (text: string) => {
      expect(readFileSync(join(targetDir, "sid-2.jsonl"), "utf8")).toBe(text);
      expect(readFileSync(join(targetDir, "sid-2", "tool-results", "big.txt"), "utf8")).toBe(
        "spilled output\n",
      );
      expect(existsSync(join(b, ".claude.json"))).toBe(false);
    };
    checkCopy(original);
    expect(custody.targetContinued()).toBe(false);
    expect(custody.target.file).toBe(join(targetDir, "sid-2.jsonl"));
    appendFileSync(custody.target.file, appended);
    expect(custody.targetContinued()).toBe(true);
    expect(await custody.retire()).toBeNull();
    checkCopy(original + appended);
    expect(existsSync(sourceBackup)).toBe(false);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(a, "projects", claudeProjectDirName("/w"), "sid-2"))).toBe(false);
    // The target resume now locates it; a → b → a would move it back the same way.
    expect(
      await claudeContinuity.locate({ nativeSessionId: "sid-2", cwd: "/w2" }, envB),
    ).toMatchObject({
      found: true,
      file: join(targetDir, "sid-2.jsonl"),
    });
  });

  it("types the vendor's rejection of carried state as an API 400 on the resumed request", () => {
    const reject = claudeContinuity.rejectsCarriedState!;
    const base = { session_id: "s", ts: "t" } as const;
    expect(reject({ ...base, type: "error", error: "x", payload: { api_error_status: 400 } })).toBe(
      true,
    );
    expect(reject({ ...base, type: "error", error: "x", payload: { api_error_status: 529 } })).toBe(
      false,
    );
    expect(reject({ ...base, type: "message", text: "400" })).toBe(false);
  });

  it("recognizes the missing-session diagnostic on the failed native exit, not the generic error", () => {
    const events = readFileSync(
      new URL("../fixtures/signals/missing-resume-session.jsonl", import.meta.url),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => HarnessEvent.parse(JSON.parse(line)));
    expect(events.map((event) => claudeContinuity.rejectsCarriedState!(event))).toEqual([
      false,
      true,
    ]);
  });

  it.each([
    {
      type: "message",
      text: "No conversation found with session ID: 00000000-0000-4000-8000-000000000001",
    },
    { type: "error", error: "result subtype: error_during_execution" },
    { type: "completed", payload: { exit_code: 1, stderr_tail: "connection reset" } },
    {
      type: "completed",
      payload: {
        exit_code: 0,
        stderr_tail: "No conversation found with session ID: 00000000-0000-4000-8000-000000000001",
      },
    },
    {
      type: "completed",
      payload: {
        exit_code: 1,
        stderr_tail:
          "Example: No conversation found with session ID: 00000000-0000-4000-8000-000000000001",
      },
    },
  ])("does not abandon usable native history for unrelated output ($type)", (event) => {
    expect(
      claudeContinuity.rejectsCarriedState!(
        HarnessEvent.parse({ session_id: "s", ts: "t", ...event }),
      ),
    ).toBe(false);
  });
});

describe("the exit of a resume whose conversation is gone", () => {
  const sid = "00000000-0000-4000-8000-000000000001";
  const line = `No conversation found with session ID: ${sid}`;
  const typed = (
    dir: string,
    payload: Record<string, unknown> = {},
    resume_session_id: string | null = sid,
  ) => {
    const ev = HarnessEvent.parse({
      type: "completed",
      session_id: "s",
      ts: "t",
      ...(payload["aborted"] ? { aborted: true } : {}),
      payload: { exit_code: 1, stderr_tail: line, ...payload },
    });
    const spec = HarnessRunSpec.parse({
      session_id: "s",
      intent: "explain",
      prompt: "q",
      access: "readonly",
      cwd: "/w",
      resume_session_id,
      credential_profile: {
        profile_id: "a",
        harness_id: "claude",
        display_name: "a",
        credential_kind: "config_dir_login",
        isolation_locator: dir,
      },
    });
    const out = typeMissingClaudeSession(ev, spec, dir);
    if (out !== ev)
      expect(out).toEqual({
        ...ev,
        credential_route: "vendor_native",
        credential_profile_id: "a",
        payload: { ...ev.payload, code: RESUME_SESSION_MISSING, native_session_id: sid },
      });
    return out !== ev;
  };
  const empty = () => {
    const dir = store(process.env.CLAUDEXOR_CONFIG_DIR!, "gone");
    seed(dir, "/w", "another-session", false);
    return dir;
  };

  it.each([
    [{}],
    [{ harness_reported_error: true, process_exit_observed: true }],
    [{ stderr_tail: `a warning\r\n${line}\r\n` }],
  ])("is typed once the store holds no transcript of that id (%j)", (payload) => {
    expect(typed(empty(), payload)).toBe(true);
  });

  it.each([
    ["another id", { stderr_tail: line.replace(/1$/, "2") }],
    ["words inside other text", { stderr_tail: `Example: ${line}` }],
    ["a clean exit", { exit_code: 0 }],
    ["a kill", { exit_code: undefined, exit_signal: "SIGKILL" }],
    ["a Stop", { aborted: true }],
    ["output cut short", { output_drain: "truncated" }],
    ["output that was not all understood", { dropped_unparsed_lines: 2 }],
    ["an unconfirmed process tree", { termination_unconfirmed: { survivors: [], unresolved: [] } }],
  ])("is not typed from %s", (_, payload) => {
    expect(typed(empty(), payload)).toBe(false);
  });

  it("is not typed for a fresh launch", () => {
    expect(typed(empty(), {}, null)).toBe(false);
  });

  it.each([
    ["under this project", ["/w"]],
    ["under the folder's former name", ["/former"]],
    ["twice", ["/former", "/copy"]],
  ])("is not typed while the store still holds the conversation %s", (_, folders) => {
    const dir = empty();
    for (const cwd of folders) seed(dir, cwd, sid, false);
    expect(typed(dir)).toBe(false);
  });

  it("is not typed while the store, or a linked folder in it, may only be out of reach", () => {
    const away = empty();
    renameSync(join(away, "projects"), join(away, "elsewhere"));
    expect(typed(away)).toBe(false);
    writeFileSync(join(away, "projects"), "not a folder");
    expect(typed(away)).toBe(false);
    rmSync(join(away, "projects"));
    renameSync(join(away, "elsewhere"), join(away, "projects"));
    expect(typed(away)).toBe(true);
    symlinkSync(join(away, "nowhere"), join(away, "projects", "-former"), "junction");
    expect(typed(away)).toBe(false);
  });

  it("is not typed when the store cannot be read whole", () => {
    const dir = store(process.env.CLAUDEXOR_CONFIG_DIR!, "linked");
    const target = store(process.env.CLAUDEXOR_CONFIG_DIR!, "elsewhere");
    symlinkSync(target, join(dir, "projects"), "junction");
    expect(typed(dir)).toBe(false);
  });
});

it("refuses a foreign sidecar before transfer and preserves the source files", async () => {
  const a = store(process.env.CLAUDEXOR_CONFIG_DIR!, "failed-a");
  const b = store(process.env.CLAUDEXOR_CONFIG_DIR!, "failed-b");
  const file = seed(a, "/w", "sid-failed", true);
  const projectDir = join(a, "projects", claudeProjectDirName("/w"));
  const expectedSidecar = join(projectDir, "sid-failed");
  const foreignSidecar = join(projectDir, "other-session");
  mkdirSync(foreignSidecar);
  const moved = await claudeContinuity.move(
    { file, sidecars: [foreignSidecar] },
    { [CONTINUITY_PROFILE_LOCATOR_ENV]: a },
    { [CONTINUITY_PROFILE_LOCATOR_ENV]: b },
    "/w",
  );
  expect(moved).toEqual({
    ok: false,
    reason: `The located Claude sidecar no longer matches ${expectedSidecar}`,
  });
  expect(readFileSync(file, "utf8")).toBe('{"type":"user","session_id":"sid-failed"}\n');
  expect(readFileSync(join(expectedSidecar, "tool-results", "big.txt"), "utf8")).toBe(
    "spilled output\n",
  );
  expect(existsSync(join(b, "projects"))).toBe(false);
});
