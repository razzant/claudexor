import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as yieldToAdmission } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";
import { CredentialProfile, SessionCapsule, RunResumable } from "@claudexor/schema";
import { createCodexAdapter, defaultNativeCodexHome } from "@claudexor/harness-codex";
import { writeContinuationSources } from "@claudexor/workspace";
import { ArtifactStore } from "@claudexor/artifact-store";
import { sqlFixture } from "../../daemon/src/store/test-support/sql-fixture.js";
import { createNativeHomeRetention } from "./native-home-retention.js";
import { createRetentionRunner } from "./retention-service.js";
import { buildRegistry } from "./registry.js";
import { recordLastRetention, readLastRetention } from "./retention-last-pass.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";
let root: string;
let before: string | undefined;
let sql: Awaited<ReturnType<typeof sqlFixture>>;
const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const header = (n: number, base?: number) => {
  const payload =
    base === undefined ? { id: id(n) } : { id: id(n), history_base: { thread_id: id(base) } };
  return `${JSON.stringify({ type: "session_meta", payload })}\n`;
};
const ROLLOUT_BYTES = Buffer.byteLength(header(0));
const old = new Date("2020-01-01");
let busy = false;
beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "cx-native-retention-")));
  before = process.env.CLAUDEXOR_CONFIG_DIR;
  process.env.CLAUDEXOR_CONFIG_DIR = join(root, "engine");
  mkdirSync(process.env.CLAUDEXOR_CONFIG_DIR);
  sql = await sqlFixture(join(root, "sql"));
  busy = false;
});
afterEachClosed(async () => {
  vi.restoreAllMocks();
  await sql?.close();
  return () => {
    if (before === undefined) delete process.env.CLAUDEXOR_CONFIG_DIR;
    else process.env.CLAUDEXOR_CONFIG_DIR = before;
    rmSync(root, { recursive: true, force: true });
  };
});
function profile() {
  return CredentialProfile.parse({
    profile_id: "disabled",
    display_name: "Disabled fixture",
    harness_id: "codex",
    credential_kind: "config_dir_login",
    isolation_locator: join(root, "engine", "profiles", "disabled"),
    enabled: false,
  });
}
function seed(n: number, base?: number, home = profile().isolation_locator!) {
  const file = join(
    home,
    "sessions",
    "2020",
    "01",
    "01",
    `rollout-2020-01-01T00-00-00-${id(n)}.jsonl`,
  );
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, header(n, base));
  utimesSync(file, old, old);
  return file;
}
function capsule(n: number) {
  const path = join(runDir(n), "attempts", "a01", "session-capsule.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      SessionCapsule.parse({
        harness: "codex",
        nativeSessionId: id(n),
        holderProfileId: "disabled",
        file: null,
        mtimeMs: null,
        cwd: root,
        requestedModel: null,
      }),
    ),
  );
  return path;
}
const request = (dryRun = false) => ({
  dryRun,
  olderThan: Date.now() - 30 * 86400000,
  ignoredRunIds: new Set<string>(),
  ignoredThreadIds: new Set<string>(),
});
function native(duringProfileScan?: () => void) {
  const adapter = createCodexAdapter();
  const lifetime = adapter.nativeHomeLifetime!;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  adapter.nativeHomeLifetime = {
    ...lifetime,
    prune: async (input) => {
      const pending = lifetime.prune(input);
      if (input.home === profile().isolation_locator && duringProfileScan) {
        await yieldToAdmission();
        duringProfileScan();
      }
      return pending;
    },
  };
  return createNativeHomeRetention({
    threads: sql.graph.threads,
    isBusy: () => busy,
    registry: () => new Map([["codex", adapter]]),
    profiles: () => [profile()],
  });
}
function recordedNative(
  nativeHomes = createNativeHomeRetention({ threads: sql.graph.threads, isBusy: () => false }),
) {
  return recordLastRetention(
    createRetentionRunner({
      projects: () => sql.graph.projects,
      threads: sql.graph.threads,
      daemonJobs: () => [],
      purgeThread: async () => {},
      hasPurgeLeftovers: () => false,
      nativeHomes,
    }),
    sql.store,
  );
}
it("protects archived SQL sessions, retained run capsules and resumable pins, and prunes an idle disabled home", async () => {
  const repo = join(root, "repo");
  mkdirSync(repo);
  const project = sql.graph.projects.register({
    root: repo,
    clientId: "test",
    idempotencyKey: "p",
  }).project;
  const thread = sql.graph.threads.createThread({
    title: "session",
    repoRoot: repo,
    workspace: "in_place",
  });
  sql.graph.threads.recordSession(thread.id, "codex", id(1), null, "disabled");
  sql.graph.projects.unregister(project.id);
  const held = seed(1);
  const heldRun = seed(2);
  capsule(2);
  const pinned = seed(3);
  const final = join(new ArtifactStore(repo).runsDir(), "stopped", "final", "resumable.yaml");
  mkdirSync(dirname(final), { recursive: true });
  writeFileSync(
    final,
    JSON.stringify(
      RunResumable.parse({
        cause: "cancelled",
        resetsAt: null,
        limitWindow: null,
        limitEvidence: null,
        carriers: [],
        limitCode: null,
        session: { harness: "codex", nativeSessionId: id(3), holderProfileId: "disabled" },
        workspace: { kind: "none", root: null },
      }),
    ),
  );
  const discard = seed(4);
  const gc = native();
  expect(
    (await gc(request(true))).reports.find((row) => row.profile_id === "disabled")!.deleted_files,
  ).toEqual([discard]);
  expect(existsSync(discard)).toBe(true);
  const result = await gc(request());
  expect(result.errors).toEqual([]);
  expect(result.freedBytes).toBe(ROLLOUT_BYTES);
  expect(existsSync(discard)).toBe(false);
  for (const file of [held, heldRun, pinned]) expect(existsSync(file)).toBe(true);
});
it("keeps all homes on unreadable capsule/session references; valid proof permits retirement", async () => {
  const cold = seed(4);
  const home = defaultNativeCodexHome();
  expect(home).toBe(join(root, "engine", "native", "codex"));
  const other = seed(6, undefined, home);
  const path = capsule(2);
  writeFileSync(path, "torn");
  const gc = native();
  const torn = await gc(request());
  expect(torn.errors).toContainEqual(
    expect.stringContaining(`native retention: native references ${path}`),
  );
  expect(existsSync(cold)).toBe(true);
  expect(existsSync(other)).toBe(true);
  rmSync(path);
  const thread = sql.graph.threads.createThread({ title: "broken", workspace: "in_place" });
  sql.graph.threads.recordSession(thread.id, "codex", id(1));
  const session = sql.store
    .prepare("SELECT id,pid FROM session WHERE thread_id=?")
    .get(thread.id) as { id: string; pid: number };
  sql.store
    .prepare("UPDATE session SET body=? WHERE thread_id=?")
    .run(Buffer.from("bad"), thread.id);
  const corrupt = await gc(request());
  expect(corrupt.errors).toContainEqual(
    expect.stringContaining(`retention session ${session.id} in partition ${session.pid}`),
  );
  expect(existsSync(cold)).toBe(true);
  expect(existsSync(other)).toBe(true);
  sql.store.prepare("DELETE FROM session WHERE thread_id=?").run(thread.id);
  expect((await gc(request())).errors).toEqual([]);
  expect(existsSync(cold)).toBe(false);
  expect(existsSync(other)).toBe(false);
});
it("keeps homes during setup work, then retires after setup settles", async () => {
  const cold = seed(4);
  const gc = native();
  busy = true;
  const blocked = await gc(request());
  expect(blocked.reports.map((row) => [row.profile_id, row.status])).toEqual([
    [null, "not_pruned"],
    ["disabled", "not_pruned"],
  ]);
  expect(existsSync(cold)).toBe(true);
  busy = false;
  expect((await gc(request())).freedBytes).toBe(ROLLOUT_BYTES);
  expect(existsSync(cold)).toBe(false);
});

it.each(["SQL session", "new project session", "completed run capsule", "active setup"])(
  "keeps newly owned rollouts when %s appears during an asynchronous profile scan",
  async (kind) => {
    const held = seed(4);
    const neighbor = seed(5);
    let admitted = false;
    const gc = native(() => {
      admitted = true;
      if (kind === "active setup") busy = true;
      else {
        const repoRoot = kind === "new project session" ? join(root, "late-project") : undefined;
        if (repoRoot) mkdirSync(repoRoot);
        const thread = sql.graph.threads.createThread({
          ...(repoRoot ? { repoRoot } : {}),
          title: "Concurrent admission",
          workspace: "in_place",
        });
        if (kind === "SQL session" || kind === "new project session")
          sql.graph.threads.recordSession(thread.id, "codex", id(4));
        else {
          capsule(4);
          command(4, "succeeded");
        }
        // The completed producer is already terminal at the unlink check.
        busy = false;
      }
    });
    const interrupted = await gc(request());
    expect(admitted).toBe(true);
    if (kind === "active setup") expect(interrupted.errors.join()).toContain("changed");
    else expect(interrupted.errors).toEqual([]);
    expect(interrupted.freedBytes).toBe(kind === "active setup" ? 0 : ROLLOUT_BYTES);
    expect(existsSync(held)).toBe(true);
    expect(existsSync(neighbor)).toBe(kind === "active setup");
    busy = false;
    const resumed = await native()(request());
    expect(resumed.errors).toEqual([]);
    expect(existsSync(neighbor)).toBe(false);
    expect(existsSync(held)).toBe(kind !== "active setup");
  },
);
it("integrates native cleanup with GC even without opt-in and discloses it only when requested", async () => {
  const make = () =>
    createRetentionRunner({
      projects: () => sql.graph.projects,
      threads: sql.graph.threads,
      daemonJobs: () => [],
      purgeThread: async () => {},
      hasPurgeLeftovers: () => false,
      nativeHomes: native(),
    });
  const cold = seed(4);
  const preview = await make()({ dry_run: true, native_home_report: true });
  expect(preview.native_homes?.find((row) => row.profile_id === "disabled")?.deleted_files).toEqual(
    [cold],
  );
  expect(existsSync(cold)).toBe(true);
  const result = await make()({ dry_run: false });
  expect(result.freed_bytes).toBe(ROLLOUT_BYTES);
  expect(result).not.toHaveProperty("native_homes");
  expect(existsSync(cold)).toBe(false);
});
it("declares unsupported vendor contracts instead of guessing database ownership", () => {
  const adapters = buildRegistry({ includeFakes: false });
  for (const name of ["claude", "cursor", "agy", "opencode", "copilot"]) {
    const adapter = adapters.get(name);
    expect(adapter, name).toBeDefined();
    expect(adapter!.nativeHomeLifetime).toMatchObject({
      status: "not_pruned",
      reason: expect.stringMatching(/contract|expiry/),
    });
  }
});

it("completes with zero holds using the production default native registry and no projects", async () => {
  // The real default Codex home follows this fixture's CLAUDEXOR_CONFIG_DIR.
  const home = defaultNativeCodexHome();
  expect(home.startsWith(root + "/")).toBe(true);
  mkdirSync(home, { recursive: true });
  const read = sql.graph.threads.retentionReferences.bind(sql.graph.threads);
  const closed: ReturnType<typeof vi.fn>[] = [];
  const inventory = vi
    .spyOn(sql.graph.threads, "retentionReferences")
    .mockImplementation(async (...args) => {
      const proof = await read(...args);
      const close = vi.fn(proof.close);
      closed.push(close);
      return { ...proof, close };
    });
  const nativeHomes = createNativeHomeRetention({
    threads: sql.graph.threads,
    isBusy: () => false,
  });
  const run = recordedNative(nativeHomes);
  const receipt = await run({ dry_run: false, native_home_report: true });
  expect(receipt.errors).toEqual([]);
  expect(inventory).toHaveBeenCalledTimes(1);
  expect(closed[0]).toHaveBeenCalledTimes(1);
  expect(receipt.native_homes ?? []).toContainEqual(
    expect.objectContaining({ harness_id: "codex", home, status: "checked" }),
  );
  expect(
    receipt.native_homes?.filter((home) => home.status === "not_pruned").length,
  ).toBeGreaterThan(0);
  expect(receipt.holds).toEqual([]);
  expect(receipt.held).toEqual({ roots: 0, native_homes: 0 });
  expect(readLastRetention(sql.store)).toMatchObject({
    outcome: "completed",
    holds: [],
    held: { roots: 0, native_homes: 0 },
  });
  // A standalone pass must acquire and release its own proof.
  const standalone = await nativeHomes(request());
  expect(standalone.errors).toEqual([]);
  expect(standalone.reports).toContainEqual(
    expect.objectContaining({ harness_id: "codex", home, status: "checked" }),
  );
  expect(inventory).toHaveBeenCalledTimes(2);
  expect(closed[0]).toHaveBeenCalledTimes(1);
  expect(closed[1]).toHaveBeenCalledTimes(1);
});

it("keeps foreign Codex entries informational across repeated passes", async () => {
  const sessions = join(defaultNativeCodexHome(), "sessions");
  expect(sessions.startsWith(root + "/")).toBe(true);
  mkdirSync(sessions, { recursive: true });
  const foreign = join(sessions, ".DS_Store");
  writeFileSync(foreign, "foreign metadata");
  utimesSync(foreign, old, old);
  const run = recordedNative();
  for (let pass = 0; pass < 2; pass++) {
    const receipt = await run({ dry_run: false, native_home_report: true });
    expect(receipt.native_homes?.find((home) => home.harness_id === "codex")).toMatchObject({
      status: "checked",
      kept_unknown: 1,
      deleted_files: [],
      errors: [],
    });
    expect(receipt.holds).toEqual([]);
    expect(receipt.held).toEqual({ roots: 0, native_homes: 0 });
    expect(readLastRetention(sql.store)).toMatchObject({
      outcome: "completed",
      holds: [],
      held: { roots: 0, native_homes: 0 },
    });
    expect(existsSync(foreign)).toBe(true);
  }
  const standalone = createNativeHomeRetention({
    threads: sql.graph.threads,
    isBusy: () => busy,
    registry: () => new Map([["codex", createCodexAdapter()]]),
    profiles: () => [],
  });
  const unknown = await standalone(request());
  expect(unknown.heldHomes).toBe(0);
  expect(unknown.holds).toEqual([]);
  expect(unknown.reports[0]?.kept_unknown).toBe(1);
  busy = true;
  const vetoed = await standalone(request());
  expect(vetoed.heldHomes).toBe(1);
  expect(vetoed.holds).toEqual([
    { class: "native_home_veto", count: 1, example: expect.any(String) },
  ]);
});

it("records an unreadable retained header as a home veto until the header is complete", async () => {
  const cold = seed(1);
  const fork = seed(2);
  const line = JSON.stringify({
    type: "session_meta",
    payload: { id: id(2), history_base: { thread_id: id(1) } },
  });
  writeFileSync(fork, line);
  const other = seed(3);
  const run = recordedNative(native());
  const request = { dry_run: false, native_home_report: true };
  const receipt = await run(request);
  const profileReport = receipt.native_homes!.find((home) => home.profile_id === "disabled")!;
  expect(profileReport.reason).toContain("no complete first line");
  expect(profileReport.reason).toContain(fork);
  expect(profileReport).toMatchObject({ deleted_files: [], freed_bytes: 0, truncated: false });
  expect(receipt.held.native_homes).toBe(1);
  expect(receipt.holds).toEqual([
    { class: "native_home_veto", count: 1, example: profileReport.reason },
  ]);
  expect(readLastRetention(sql.store)).toMatchObject({
    outcome: "held",
    held: { native_homes: 1 },
    holds: [
      {
        class: "native_home_veto",
        count: 1,
        example: expect.stringContaining("no complete first line"),
      },
    ],
  });
  expect([cold, fork, other].every(existsSync)).toBe(true);
  writeFileSync(fork, line + "\n");
  const released = await run(request);
  expect(released.native_homes!.find((home) => home.profile_id === "disabled")).toMatchObject({
    errors: [],
    deleted_files: [other],
    freed_bytes: ROLLOUT_BYTES,
  });
  expect(released.holds).toEqual([]);
  expect(readLastRetention(sql.store)).toMatchObject({
    outcome: "completed",
    held: { native_homes: 0 },
    holds: [],
  });
  expect([cold, fork].every(existsSync)).toBe(true);
  expect(existsSync(other)).toBe(false);
});

it.each([false, true])(
  "records a referenced fork and its unreadable base (unrelated cold file: %s)",
  async (deferred) => {
    const base = seed(1);
    writeFileSync(base, "torn");
    utimesSync(base, old, old);
    const fork = seed(2);
    const payload = { id: id(2), history_base: { thread_id: id(1) } };
    writeFileSync(fork, JSON.stringify({ type: "session_meta", payload }) + "\n");
    const thread = sql.graph.threads.createThread({ title: "Fork", workspace: "in_place" });
    sql.graph.threads.recordSession(thread.id, "codex", id(2), null, "disabled");
    const other = deferred ? seed(3) : undefined;
    const receipt = await recordedNative(native())({ dry_run: false, native_home_report: true });
    const report = receipt.native_homes!.find((home) => home.profile_id === "disabled")!;
    expect(report).toMatchObject({
      deleted_files: [],
      kept_referenced: 2,
      freed_bytes: 0,
      truncated: false,
      errors: deferred ? [expect.stringContaining(base)] : [],
    });
    expect(readLastRetention(sql.store)).toMatchObject({
      outcome: deferred ? "held" : "completed",
      held: { native_homes: deferred ? 1 : 0 },
    });
    expect(receipt.holds).toEqual(
      deferred ? [{ class: "native_home_veto", count: 1, example: report.reason }] : [],
    );
    if (other) {
      expect(report.reason).toContain(base);
      expect(existsSync(other)).toBe(true);
    }
    expect([base, fork].every(existsSync)).toBe(true);
  },
);

it.each([false, true])(
  "records the sole unreadable candidate's bytes and outcome (another candidate deferred: %s)",
  async (deferred) => {
    const bad = seed(1);
    writeFileSync(bad, "bad\n");
    utimesSync(bad, old, old);
    const other = deferred ? seed(2) : undefined;
    const run = recordedNative(native());
    const held = { native_homes: deferred ? 1 : 0 };
    const holds = deferred
      ? [{ class: "native_home_veto", count: 1, example: expect.stringContaining(bad) }]
      : [];
    for (const dry_run of [true, false]) {
      const receipt = await run({ dry_run, native_home_report: true });
      expect(receipt).toMatchObject({ held, truncated: deferred, freed_bytes: 4, errors: [] });
      expect(receipt.holds).toEqual(holds);
      expect(receipt.native_homes!.find((home) => home.profile_id === "disabled")).toMatchObject({
        deleted_files: [bad],
        freed_bytes: 4,
        truncated: deferred,
      });
      expect(existsSync(bad)).toBe(dry_run);
      if (other) expect(existsSync(other)).toBe(true);
    }
    expect(readLastRetention(sql.store)).toMatchObject({
      outcome: deferred ? "truncated" : "completed",
      freed_bytes: 4,
      held,
      holds: deferred ? [{ class: "native_home_veto", count: 1 }] : [],
    });
  },
);

it("preserves native hold history when cancelled as native evaluation starts", async () => {
  const repo = join(root, "repo");
  mkdirSync(repo);
  const project = sql.graph.projects.register({
    root: repo,
    clientId: "test",
    idempotencyKey: "p",
  }).project;
  const binding = sql.store
    .prepare("SELECT current_pid FROM project WHERE id=?")
    .get(project.id) as { current_pid: number };
  sql.store.transaction(() =>
    sql.store.prepare("UPDATE project SET current_pid=999999 WHERE id=?").run(project.id),
  );
  const nativeHomes = createNativeHomeRetention({
    threads: sql.graph.threads,
    isBusy: () => false,
  });
  let cancel = false;
  let drain: Promise<void> | undefined;
  const run: ReturnType<typeof recordedNative> = recordedNative(async (request) => {
    if (cancel) drain = run.cancel!();
    return nativeHomes(request);
  });
  await run({ dry_run: false });
  const first = readLastRetention(sql.store)!;
  expect(first.held).toEqual({ roots: 1, native_homes: 1 });
  expect(first.holds.map((hold) => hold.class).sort()).toEqual([
    "missing_partition",
    "native_home_veto",
  ]);
  cancel = true;
  const interrupted = await run({ dry_run: false, native_home_report: true });
  await drain;
  expect(interrupted.truncated).toBe(true);
  expect(interrupted.native_homes).toEqual([]);
  expect(interrupted.holds.map((hold) => hold.class)).toEqual(["missing_partition"]);
  expect(readLastRetention(sql.store)).toMatchObject({
    outcome: "truncated",
    holds: first.holds,
    held: first.held,
  });
  cancel = false;
  await run({ dry_run: false });
  expect(readLastRetention(sql.store)?.holds).toEqual(first.holds);
  sql.store.transaction(() =>
    sql.store
      .prepare("UPDATE project SET current_pid=? WHERE id=?")
      .run(binding.current_pid, project.id),
  );
  await run({ dry_run: false });
  expect(readLastRetention(sql.store)).toMatchObject({
    outcome: "completed",
    holds: [],
    held: { roots: 0, native_homes: 0 },
  });
});

it("prunes under unrelated thread metadata writes and unbound queued work", async () => {
  const thread = sql.graph.threads.createThread({ title: "Unrelated", workspace: "in_place" });
  for (const stage of ["idle", "queued", "failed"]) {
    if (stage === "queued")
      sql.graph.commands.current().accept({
        id: "queued",
        params: { prompt: "queued" },
        idempotencyKey: "queued",
        clientId: "fixture",
      });
    if (stage === "failed")
      sql.graph.commands
        .current()
        .update("queued", { state: "failed", finishedAt: new Date().toISOString() });
    const cold = seed(4);
    const gc = native(() => sql.graph.threads.updateThread(thread.id, { title: stage }));
    expect((await gc(request())).errors).toEqual([]);
    expect(sql.graph.threads.getThread(thread.id)?.title).toBe(stage);
    expect(existsSync(cold)).toBe(false);
  }
});

function runDir(n: number) {
  return join(new ArtifactStore(join(root, "unregistered")).runsDir(), `run-${n}`);
}
function command(n: number, state: "running" | "succeeded" | "failed", extra = {}) {
  const commands = sql.graph.commands.current();
  commands.accept({
    id: `command-${n}`,
    params: { prompt: "Work", ...extra },
    idempotencyKey: `command-${n}`,
    clientId: "fixture",
  });
  commands.update(`command-${n}`, {
    state,
    runId: `run-${n}`,
    runDir: runDir(n),
    ...(state === "running" ? {} : { finishedAt: new Date().toISOString() }),
  });
}
it("tidies the homes once all of them are pruned, counts what that gave back and names a failure", async () => {
  const adapter = createCodexAdapter();
  const lifetime = adapter.nativeHomeLifetime!;
  if (lifetime.status !== "managed") throw new Error("missing native owner");
  const steps: string[] = [];
  const prune = (input: Parameters<typeof lifetime.prune>[0]) => {
    steps.push("prune");
    return lifetime.prune(input);
  };
  const tidy = async (home: string) => {
    steps.push("tidy");
    if (home === profile().isolation_locator) throw new Error("unreadable index");
    return { freedBytes: 5, more: true };
  };
  const gc = createNativeHomeRetention({
    threads: sql.graph.threads,
    isBusy: () => false,
    registry: () =>
      new Map([["codex", { ...adapter, nativeHomeLifetime: { ...lifetime, prune, tidy } }]]),
    profiles: () => [profile()],
  });
  await gc(request(true));
  expect(steps.splice(0)).toEqual(["prune", "prune"]);
  const result = await gc(request());
  expect(steps).toEqual(["prune", "prune", "tidy", "tidy"]);
  expect(result).toMatchObject({ freedBytes: 5, truncated: true });
  expect(result.errors).toEqual([expect.stringContaining("unreadable index")]);
  expect(result.reports.map((report) => [report.freed_bytes, report.truncated])).toEqual([
    [5, true],
    [0, false],
  ]);
});

it("prunes unrelated cold rollouts while active output and a queued continuation chain stay protected", async () => {
  const held = [seed(1), seed(2), seed(3)];
  for (const n of [1, 2, 3]) capsule(n);
  command(1, "running");
  command(3, "failed");
  command(2, "failed", { continueFrom: "run-3" });
  sql.graph.commands.current().accept({
    id: "queued-successor",
    params: { prompt: "Continue", continueFrom: "run-2" },
    idempotencyKey: "queued-successor",
    clientId: "fixture",
  });
  const cold = seed(4);
  const recent = seed(5);
  utimesSync(recent, new Date(), new Date());
  const receipt = await native()(request());
  expect(receipt.errors).toEqual([]);
  expect(receipt.reports.flatMap((home) => home.deleted_files)).toEqual([cold]);
  expect(existsSync(cold)).toBe(false);
  for (const file of [...held, recent]) expect(existsSync(file)).toBe(true);
});
it.each(["active capsule", "completed command", "SQL session"] as const)(
  "rechecks a late %s and keeps the fork and its history while reclaiming its neighbor",
  async (kind) => {
    const base = seed(3);
    const held = seed(4, 3);
    const cold = seed(5);
    if (kind === "active capsule") command(4, "running");
    let wrote = false;
    const gc = native(() => {
      wrote = true;
      if (kind === "SQL session") {
        const thread = sql.graph.threads.createThread({
          title: "Late native owner",
          workspace: "in_place",
        });
        sql.graph.threads.recordSession(thread.id, "codex", id(4));
      } else {
        capsule(4);
        if (kind === "completed command") command(4, "succeeded");
      }
    });
    const receipt = await gc(request());
    expect(wrote).toBe(true);
    expect(receipt.errors).toEqual([]);
    expect([held, base].every(existsSync)).toBe(true);
    expect(existsSync(cold)).toBe(false);
  },
);
it("lets running work before its run directory hold nothing and names an unrecognized state", async () => {
  const cold = seed(4);
  const commands = sql.graph.commands.current();
  commands.accept({
    id: "unlocated-work",
    params: { prompt: "Work" },
    idempotencyKey: "unlocated-work",
    clientId: "fixture",
  });
  commands.update("unlocated-work", { state: "running" });
  expect((await native()(request())).errors).toEqual([]);
  expect(existsSync(cold)).toBe(false);
  const held = seed(5);
  sql.store.transaction(() =>
    sql.store.prepare("UPDATE command SET state='unrecognized' WHERE id='unlocated-work'").run(),
  );
  const receipt = await native()(request());
  expect(receipt.errors).toContainEqual(expect.stringMatching(/unlocated-work .*unrecognized/));
  expect(existsSync(held)).toBe(true);
});

it("follows active continuation addresses outside the hashed layout through their ancestors", async () => {
  const held = [seed(2), seed(3)];
  const cold = seed(4);
  for (const n of [2, 3]) {
    capsule(n);
    renameSync(runDir(n), join(root, `legacy-${n}`));
  }
  command(1, "running");
  writeContinuationSources(runDir(1), [
    { runId: "run-2", runDir: join(root, "legacy-2"), state: "failed" },
  ]);
  writeContinuationSources(join(root, "legacy-2"), [
    { runId: "run-3", runDir: join(root, "legacy-3"), state: "failed" },
  ]);
  const receipt = await native()(request());
  expect(receipt.errors).toEqual([]);
  expect(receipt.reports.flatMap((home) => home.deleted_files)).toEqual([cold]);
  for (const file of held) expect(existsSync(file)).toBe(true);
});
it("names a corrupt late active capsule and releases the hold after repair", async () => {
  const held = seed(4),
    cold = seed(5);
  command(4, "running");
  const file = join(runDir(4), "attempts", "a01", "session-capsule.json");
  const receipt = await native(() => {
    capsule(4);
    writeFileSync(file, "broken JSON");
  })(request());
  expect(receipt.errors.join()).toContain(file);
  expect(existsSync(held)).toBe(true);
  expect(existsSync(cold)).toBe(true);
  capsule(4);
  expect((await native()(request())).errors).toEqual([]);
  expect(existsSync(held)).toBe(true);
  expect(existsSync(cold)).toBe(false);
});
