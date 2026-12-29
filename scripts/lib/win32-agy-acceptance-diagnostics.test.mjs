import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FIXTURE_SIGN_IN_URL as oauthUrl,
  loginSidecarFacts,
  loginSidecarPaths,
  openResultFile,
  readLoginSidecars,
  signInUrlFacts,
} from "./win32-agy-acceptance-diagnostics.mjs";
import * as loginUrl from "../../packages/cli/src/setup-login-url.ts";

const vocabulary = {
  errorCodes: ["spawn_failed", "terminal_transport_failed"],
  flows: ["device_code", "oauth_url_input"],
  stages: ["awaiting_permit", "running"],
};
const oneShot = "one-shot-win32-code-77";
const read = (value) => ({ exists: true, value });
const missing = { exists: false, value: null };
let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claudexor-agy-diagnostics-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
}, 0);

describe("Win32 agy acceptance sidecar facts", () => {
  it("keep only allowlisted, typed facts of every sidecar", () => {
    const facts = loginSidecarFacts(
      {
        disclosure: read({ flow: oauthUrl, verificationUrl: 7, userCode: oneShot }),
        input: read({ value: oneShot, consumed: "yes" }),
        state: read({ stage: oauthUrl, processGroup: { pgid: 7 } }),
        receipt: read({
          commandStarted: "yes",
          exitCode: 1.5,
          signal: `SIGTERM ${oauthUrl}`,
          errorCode: `${oauthUrl}&code=${oneShot}`,
          outputTail: `CODE: ${oneShot}`,
        }),
      },
      vocabulary,
    );
    expect(facts).toEqual({
      disclosure: {
        exists: true,
        readable: true,
        flow: "unrecognized",
        url: "other",
        userCodeEmpty: false,
      },
      input: { exists: true, readable: true, consumed: false, valueRetained: true },
      state: { exists: true, readable: true, stage: "unrecognized" },
      receipt: {
        exists: true,
        readable: true,
        commandStarted: null,
        exitCode: null,
        signal: "unrecognized",
        errorCode: "unrecognized",
      },
    });
    expect(JSON.stringify(facts)).not.toContain(oneShot);
    expect(JSON.stringify(facts)).not.toContain("accounts.google.com");
  });

  it("pass recognized values and treat non-object JSON as unreadable", () => {
    const facts = loginSidecarFacts(
      {
        disclosure: read([oauthUrl]),
        input: read([oneShot]),
        state: read({ stage: "running" }),
        receipt: read({
          commandStarted: true,
          exitCode: 0,
          signal: "SIGTERM",
          errorCode: "terminal_transport_failed",
        }),
      },
      vocabulary,
    );
    expect(facts.disclosure).toEqual({
      exists: true,
      readable: false,
      flow: null,
      url: null,
      userCodeEmpty: null,
    });
    expect(facts.input).toEqual({
      exists: true,
      readable: false,
      consumed: false,
      valueRetained: false,
    });
    expect(facts.state.stage).toBe("running");
    expect(facts.receipt).toMatchObject({
      commandStarted: true,
      exitCode: 0,
      signal: "SIGTERM",
      errorCode: "terminal_transport_failed",
    });
    expect(
      loginSidecarFacts(
        { disclosure: missing, input: missing, state: read(null), receipt: missing },
        vocabulary,
      ),
    ).toMatchObject({
      disclosure: { exists: false, readable: false, flow: null },
      input: { exists: false, readable: false },
      state: { exists: true, readable: false, stage: null },
      receipt: { exists: false, readable: false, errorCode: null },
    });
  });

  it.each([
    ["complete", oauthUrl],
    ["truncated", oauthUrl.slice(0, -1)],
    ["other", `${oauthUrl}&code=${oneShot}`],
    ["other", ""],
  ])("say that the sign-in link is %s without repeating it", (url, verificationUrl) => {
    const { disclosure } = loginSidecarFacts(
      {
        disclosure: read({ flow: "oauth_url_input", verificationUrl, userCode: "" }),
        input: missing,
        state: missing,
        receipt: missing,
      },
      vocabulary,
    );
    expect(disclosure).toEqual({
      exists: true,
      readable: true,
      flow: "oauth_url_input",
      url,
      userCodeEmpty: true,
    });
  });

  it("read missing, malformed and valid sidecars without throwing", () => {
    writeFileSync(join(dir, "runner-devicecode.json"), '{"flow":"device_code"}');
    writeFileSync(join(dir, "runner-state.json"), '{"stage":"run');
    writeFileSync(join(dir, "runner-result.json"), '{"exitCode":1}');
    expect(readLoginSidecars(loginSidecarPaths(dir))).toEqual({
      disclosure: { exists: true, value: { flow: "device_code" } },
      input: { exists: false, value: null },
      state: { exists: true, value: null },
      receipt: { exists: true, value: { exitCode: 1 } },
    });
  });
});

describe("Win32 agy acceptance sign-in link facts", () => {
  const start = oauthUrl.slice(0, oauthUrl.lastIndexOf("/") + 1);
  const ending = oauthUrl.slice(start.length);
  const colored = ending.slice(0, 5) + "\u001b[32m" + ending.slice(5);

  it.each([
    ["no link yet", "Sign in", false, null],
    ["an ending that never came", start, false, "truncated"],
    ["a line break inside the link", start + "\r\n" + ending, true, "truncated"],
    ["a CSI inside the ending", start + colored, true, "complete"],
    ["a colored ending after a line break", start + "\r\n" + colored, true, "truncated"],
    ["the whole link", oauthUrl, true, "complete"],
  ])("classifies %s on the outer pipe", (_case, stdout, urlEndingObserved, stdoutUrl) => {
    expect(signInUrlFacts(stdout, loginUrl)).toEqual({ urlEndingObserved, stdoutUrl });
  });
});

describe("Win32 agy acceptance result file", () => {
  it("keeps the first outcome through later progress and a second failure", () => {
    const path = join(dir, "worker-result.json");
    const resultFile = openResultFile(path);
    resultFile.update({ ok: false, stage: "in_app_awaiting_permit" });
    resultFile.close({ ok: false, stage: "in_app_awaiting_permit", error: "first failure" });
    const stored = readFileSync(path, "utf8");
    expect(JSON.parse(stored)).toMatchObject({ error: "first failure" });
    resultFile.update({ ok: false, stage: "in_app_runner_exited" });
    resultFile.close({ ok: false, error: "caused by the first" });
    expect(readFileSync(path, "utf8")).toBe(stored);
  });

  it("stores the first outcome even when its first write failed", () => {
    const path = join(dir, "not-there-yet", "worker-result.json");
    const resultFile = openResultFile(path);
    expect(() => resultFile.close({ ok: false, error: "first failure" })).toThrow("ENOENT");
    mkdirSync(join(dir, "not-there-yet"));
    resultFile.close({ ok: false, error: "the first failure could not be stored" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ok: false, error: "first failure" });
  });
});
