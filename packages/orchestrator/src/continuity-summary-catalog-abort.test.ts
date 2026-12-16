/**
 * A Stop during a continuity summary's catalog read on Cursor (a model-id
 * effort carrier) ends that read's `--list-models` process at once, not at its
 * own 30 s limit, and nothing is marked or sent. Composed from the real summary
 * pass and the real Cursor adapter with its default lister
 * (`queryCursorModels` → `runCapture`); only the Cursor CLI is a task-owned script.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CredentialProfile } from "@claudexor/schema";
import { createCursorAdapter } from "../../harness-cursor/src/index.js";
import { summarizeThreadPrefix } from "./continuity-summary.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

function summaryLane(slow: boolean) {
  const root = mkdtempSync(join(tmpdir(), "claudexor-summary-abort-"));
  roots.push(root);
  const bin = join(root, "cursor");
  const log = join(root, "args");
  const started = join(root, "listing");
  const frames = [
    { type: "system", subtype: "init", chatId: "chat-1" },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "S" }] } },
    { type: "result", subtype: "success", is_error: false, result: "S" },
  ]
    .map((frame) => `echo '${JSON.stringify(frame)}'`)
    .join("\n    ");
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
[ "$1" = "--disable-auto-update" ] && shift
case "$1" in
  --version) echo 2026.08.11-e8db854 ;;
  --list-models) touch '${started}'; ${slow ? "sleep 20;" : ""} echo "grok-4.7-low - Grok 4.7 Low"; echo "grok-4.7-high - Grok 4.7 High" ;;
  *) cat > /dev/null
    ${frames} ;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("CLAUDEXOR_CURSOR_BIN", bin);
  const adapter = createCursorAdapter({
    detectVersion: async () => "fixture",
    nativeAuthOk: async () => ({ kind: "authenticated" }),
    cursorApiKey: () => null,
    smokeIsolatedApiKey: async () => ({ ok: false, detail: "not needed" }),
  });
  const home = join(process.env["CLAUDEXOR_CONFIG_DIR"]!, "profiles", "cursor-summary-abort");
  mkdirSync(home, { recursive: true });
  const credentialProfile = CredentialProfile.parse({
    profile_id: "work",
    harness_id: "cursor",
    display_name: "Work",
    credential_kind: "config_dir_login",
    isolation_locator: home,
  });
  const marks: string[] = [];
  const params = (signal: AbortSignal) => ({
    adapter,
    turns: ["t1", "t2"].map((id) => ({ id, prompt: `p-${id}`, outputText: `o-${id}` })),
    cwd: root,
    env: {},
    model: "grok-4.7-high",
    effort: "high",
    credentialProfile,
    authPreference: "auto" as const,
    envInheritance: "clean" as const,
    signal,
    physicalDispatchStarted: () => marks.push("marked"),
  });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const sends = () => calls().filter((call) => call.split(" ").includes("-p"));
  return { started, params, calls, sends, marks };
}

describe("a Stop during a summary's Cursor catalog read", () => {
  it("ends --list-models promptly; no marker, no summary send", async () => {
    const lane = summaryLane(true);
    const stop = new AbortController();
    const pending = summarizeThreadPrefix(lane.params(stop.signal));
    try {
      await vi.waitFor(() => expect(existsSync(lane.started)).toBe(true), {
        timeout: 30_000,
        interval: 20,
      });
    } catch (error) {
      stop.abort();
      await pending;
      throw error;
    }
    const t0 = Date.now();
    stop.abort();
    expect(await pending).toBeNull();
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(lane.calls()).toEqual(["--disable-auto-update --list-models"]);
    expect(lane.sends()).toEqual([]);
    expect(lane.marks).toEqual([]);
  }, 45_000);

  it("control: without a Stop the same pass reads, marks and sends the prepared member", async () => {
    const lane = summaryLane(false);
    expect(await summarizeThreadPrefix(lane.params(new AbortController().signal))).toBe("S");
    const sends = lane.sends();
    expect(sends).toHaveLength(1);
    expect(
      lane.calls().filter((call) => call.includes("--list-models") || sends.includes(call)),
    ).toEqual(["--disable-auto-update --list-models", sends[0]]);
    expect(sends[0]).toContain("--model grok-4.7-high");
    expect(lane.marks).toEqual(["marked"]);
  });
});
