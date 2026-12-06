/**
 * Cancelling a Cursor catalog read ends `--list-models` itself. Every reader of
 * the adapter's lister (a pinned or unpinned `models()` and a run's own
 * preparation) hands its abort signal to the default lister, `queryCursorModels`,
 * and through it to `runCapture`, which ends the process it started. Only the
 * Cursor CLI is a task-owned script; nothing else is stubbed on that path.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCapture } from "@claudexor/core";
import { CredentialProfile, HarnessRunSpec, type HarnessEvent } from "@claudexor/schema";
import { createCursorAdapter } from "./index.js";
import { queryCursorModels } from "./models.js";

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0);

const ROWS = `echo "grok-4.7-low - Grok 4.7 Low"; echo "grok-4.7-high - Grok 4.7 High"`;
/** What `--list-models` does. `slow` sleeps 20 s (below its own 30 s limit);
 * `cooperative` prints one valid row, then exits 0 on its stop signal. */
const LISTING = {
  fast: ROWS,
  slow: `sleep 20; ${ROWS}`,
  empty: ":",
  cooperative: `echo "grok-4.7-low - Grok 4.7 Low"; trap 'kill $! 2>/dev/null; exit 0' INT TERM; sleep 20 >/dev/null 2>&1 & wait $!`,
};

/** `counted` wraps the same real reader to count inventory reads: a process
 * stopped at once may be killed before it logs its own argv. */
function scriptedCursor(slow: boolean | keyof typeof LISTING, options: { counted?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cursor-models-abort-"));
  roots.push(root);
  const bin = join(root, "cursor");
  const log = join(root, "args");
  const started = join(root, "listing");
  const mode = slow === true ? "slow" : slow === false ? "fast" : slow;
  // The cooperative CLI announces itself only once its row is out and its trap set.
  const listing =
    mode === "cooperative"
      ? LISTING.cooperative.replace("sleep", `touch '${started}'; sleep`)
      : `touch '${started}'; ${LISTING[mode]}`;
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
[ "$1" = "--disable-auto-update" ] && shift
case "$1" in
  --version) echo 2026.08.11-e8db854 ;;
  --list-models) ${listing} ;;
  *) exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  vi.stubEnv("CLAUDEXOR_CURSOR_BIN", bin);
  let reads = 0;
  const adapter = createCursorAdapter({
    detectVersion: async () => "fixture",
    nativeAuthOk: async () => ({ kind: "authenticated" }),
    cursorApiKey: () => "fixture-key",
    smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
    ...(options.counted
      ? {
          listCursorModels: (env, cwd, abortSignal) => {
            reads += 1;
            return queryCursorModels(bin, env, cwd, abortSignal);
          },
        }
      : {}),
  });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { root, bin, adapter, calls, started, reads: () => reads };
}

/** Abort once the listing is running; resolve with the elapsed wall time. */
async function abortWhileListing(
  started: string,
  read: (signal: AbortSignal) => Promise<unknown>,
): Promise<{ ms: number; outcome: unknown }> {
  const abort = new AbortController();
  const pending = read(abort.signal).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 20));
  const t0 = Date.now();
  abort.abort();
  const outcome = await pending;
  return { ms: Date.now() - t0, outcome };
}

describe("a cancelled Cursor catalog read ends its --list-models process", () => {
  it("a pinned account's models(): ends promptly, an unknown [] answer", async () => {
    const lane = scriptedCursor(true);
    const home = join(process.env["CLAUDEXOR_CONFIG_DIR"]!, "profiles", "cursor-abort");
    mkdirSync(home, { recursive: true });
    const credentialProfile = CredentialProfile.parse({
      profile_id: "work",
      harness_id: "cursor",
      display_name: "Work",
      credential_kind: "config_dir_login",
      isolation_locator: home,
    });
    const { ms, outcome } = await abortWhileListing(lane.started, (abortSignal) =>
      lane.adapter.models!({ cwd: lane.root, credentialProfile, abortSignal }),
    );
    expect(ms).toBeLessThan(10_000);
    expect(outcome).toEqual({ value: [] });
    expect(lane.calls()).toEqual(["--disable-auto-update --list-models"]);
  }, 45_000);

  it("an unpinned models() on the key route: ends promptly", async () => {
    const lane = scriptedCursor(true);
    const { ms, outcome } = await abortWhileListing(lane.started, (abortSignal) =>
      lane.adapter.models!({
        cwd: lane.root,
        env: { HOME: lane.root },
        authPreference: "api_key",
        abortSignal,
      }),
    );
    expect(ms).toBeLessThan(10_000);
    expect(outcome).toEqual({ value: [] });
  }, 45_000);

  it("a run's own family preparation: ends as a cancelled run, never a model-selection fault or a prompt", async () => {
    const lane = scriptedCursor(true);
    const { ms, outcome } = await abortWhileListing(lane.started, async (abortSignal) => {
      const run = lane.adapter.run(
        HarnessRunSpec.parse({
          session_id: "s",
          intent: "explain",
          prompt: "fixture",
          cwd: lane.root,
          auth_preference: "api_key",
          env: { HOME: lane.root },
          model_hint: "family/grok-4.7",
          effort_hint: "high",
          extra: { abortSignal },
        }),
      );
      const events: HarnessEvent[] = [];
      for await (const event of run) events.push(event);
      return events;
    });
    expect(ms).toBeLessThan(10_000);
    // The run loop's own cancellation shape: one terminal `completed`, aborted.
    expect(outcome).toEqual({
      value: [{ type: "completed", session_id: "s", ts: expect.any(String), aborted: true }],
    });
    expect(lane.calls().filter((call) => call.split(" ").includes("-p"))).toEqual([]);
  }, 45_000);

  it("control: an uncancelled empty catalog still refuses a family run before any spawn", async () => {
    let spawned = 0;
    const adapter = createCursorAdapter({
      cursorApiKey: () => "fixture-key",
      smokeIsolatedApiKey: async () => ({ ok: true, detail: "fixture" }),
      listCursorModels: async () => [],
      runCliHarness: async function* (opts): AsyncGenerator<HarnessEvent> {
        spawned += 1;
        yield { type: "completed", session_id: opts.spec.session_id, ts: "2026-12-06T00:00:00Z" };
      },
    });
    const spec = HarnessRunSpec.parse({
      session_id: "s",
      intent: "explain",
      prompt: "fixture",
      cwd: tmpdir(),
      auth_preference: "api_key",
      model_hint: "family/grok-4.7",
      effort_hint: "high",
      extra: { abortSignal: new AbortController().signal },
    });
    const consume = async () => {
      for await (const _event of adapter.run(spec));
    };
    await expect(consume()).rejects.toMatchObject({ code: "model_selection_required" });
    expect(spawned).toBe(0);
  });

  it("an unpinned models() on the default key route: a cancelled first read starts no second read", async () => {
    const lane = scriptedCursor(true, { counted: true });
    const { ms, outcome } = await abortWhileListing(lane.started, (abortSignal) =>
      lane.adapter.models!({ cwd: lane.root, abortSignal }),
    );
    expect(ms).toBeLessThan(10_000);
    expect(outcome).toEqual({ value: [] });
    expect(lane.reads()).toBe(1);
  }, 45_000);

  it("a signal already cancelled on entry starts no inventory read", async () => {
    const lane = scriptedCursor(true, { counted: true });
    const abort = new AbortController();
    abort.abort();
    expect(await lane.adapter.models!({ cwd: lane.root, abortSignal: abort.signal })).toEqual([]);
    expect(lane.reads()).toBe(0);
  }, 45_000);

  it("control: an uncancelled empty first read still falls back to the catalog read", async () => {
    const lane = scriptedCursor("empty", { counted: true });
    const models = await lane.adapter.models!({
      cwd: lane.root,
      abortSignal: new AbortController().signal,
    });
    expect(models).toEqual([]);
    expect(lane.reads()).toBe(2);
  });

  it("a listing that printed a row, then exits 0 on its stop, answers the unknown [], never a partial list", async () => {
    const lane = scriptedCursor("cooperative");
    const { ms, outcome } = await abortWhileListing(lane.started, (abortSignal) =>
      queryCursorModels(lane.bin, { HOME: lane.root }, lane.root, abortSignal),
    );
    expect(ms).toBeLessThan(10_000);
    expect(outcome).toEqual({ value: [] });
    // The case under test is real: the same stop ends that CLI on 0 after its row.
    const witness = scriptedCursor("cooperative");
    const { outcome: capture } = await abortWhileListing(witness.started, (abortSignal) =>
      runCapture(witness.bin, ["--disable-auto-update", "--list-models"], { abortSignal }),
    );
    expect(capture).toMatchObject({
      value: { code: 0, stdout: "grok-4.7-low - Grok 4.7 Low\n" },
    });
  }, 45_000);

  it("control: an uncancelled read of the same printing CLI answers its rows", async () => {
    const lane = scriptedCursor(false);
    const rows = await queryCursorModels(lane.bin, { HOME: lane.root }, lane.root);
    expect(rows.map((model) => model.id)).toEqual(["grok-4.7-low", "grok-4.7-high"]);
  });

  it("control: without a cancel the same read answers the listed models", async () => {
    const lane = scriptedCursor(false);
    const models = await lane.adapter.models!({
      cwd: lane.root,
      env: { HOME: lane.root },
      authPreference: "api_key",
      abortSignal: new AbortController().signal,
    });
    expect(models.map((model) => model.id)).toEqual(["grok-4.7-low", "grok-4.7-high"]);
  });
});
