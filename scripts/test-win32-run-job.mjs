/** [INV-144] Native Windows acceptance over the built daemon, no vendor programs or login.
 * After pnpm build and pnpm --filter @claudexor/core build:win32-fixtures:
 *   node scripts/test-win32-run-job.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  expectProcessesAlive,
  expectProcessesGone,
  observeProcesses,
  processBirthReader,
} from "./lib/win32-observed-processes.mjs";
import { jobTicketName } from "../packages/core/dist/windows-job-ticket.js";
import { helperPath } from "../packages/core/dist/windows-run-job.js";
import {
  mintRunScopeMarker,
  openWindowsJobs,
  pendingWindowsJobs,
  runCaptureRaw,
  settleWindowsJobs,
  spawnRunOwned,
  withinRunScope,
} from "../packages/core/dist/index.js";

const daemonEntry = resolve(import.meta.dirname, "../packages/cli/dist/claudexord.js");
const observer = resolve(
  import.meta.dirname,
  "../packages/core/dist/native-test/claudexor-conpty-test-child.exe",
);
const change = "FAKE_CHANGE.txt";
const read = (file) => readFileSync(file, "utf8");
const evidence = (dir) => `job-${basename(dir)}.txt`;

async function until(label, probe, ms = 180_000) {
  const deadline = performance.now() + ms;
  do {
    const answer = await probe();
    if (answer) return answer;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

// The gate and its detached writer run this same script. Neither depends on pipe
// closure, a launcher staying alive, or a marker sweep to exit a failed test.
async function fixture(role, dir) {
  const file = (name) => join(dir, name);
  const target = evidence(dir);
  const gate = role === "gate";
  const ready = file(`${role}.json`);
  const marker = Object.keys(process.env).find((key) => key.startsWith("CLAUDEXOR_RUN_SCOPE_"));
  assert(marker && process.env[marker] === "1", "missing run scope");
  if (gate) {
    assert.equal(read(change), "fake-implement deterministic change\n");
    writeFileSync(target, "A", { flag: "wx" });
  }
  writeFileSync(
    `${ready}.tmp`,
    JSON.stringify({ pid: process.pid, parent: process.ppid, cwd: process.cwd(), marker }),
  );
  renameSync(`${ready}.tmp`, ready);
  if (gate) {
    spawn(process.execPath, [import.meta.filename, "writer", dir], {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    }).unref();
  }
  const release = file(gate ? "finish" : "write");
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    if (!existsSync(dir) || existsSync(file("cleanup"))) return;
    if (existsSync(release)) {
      if (!gate) appendFileSync(target, "B");
      return;
    }
    await delay(25);
  }
  writeFileSync(file(`${role}.timeout`), "watchdog");
  process.exitCode = 1;
}

async function editB(dir) {
  const file = (name) => join(dir, name);
  assert.equal(read(change), "fake-implement deterministic change\n");
  writeFileSync("B_EDITED_MARKER.txt", "edited-before-crash");
  writeFileSync(
    file("ready.json.tmp"),
    JSON.stringify({ pid: process.pid, parent: process.ppid, cwd: process.cwd() }),
  );
  renameSync(file("ready.json.tmp"), file("ready.json"));
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    if (!existsSync(dir) || existsSync(file("cleanup")) || existsSync(file("finish"))) return;
    await delay(25);
  }
  writeFileSync(file("edit-b.timeout"), "watchdog");
  process.exitCode = 1;
}

function verifyB(dir) {
  const content = read("B_EDITED_MARKER.txt");
  assert.equal(content, "edited-before-crash");
  appendFileSync(
    join(dir, "observed.jsonl"),
    `${JSON.stringify({ cwd: realpathSync.native(process.cwd()), content })}\n`,
  );
}

function prepare(root) {
  const [repo, repoB, config, home, temp] = ["repo", "repo-b", "c", "h", "temp"].map((name) =>
    join(root, name),
  );
  for (const dir of [repo, repoB, config, home, temp]) mkdirSync(dir);
  const gitBin = process.env.PATH.split(delimiter).find(
    (dir) => dir && existsSync(join(dir, "git.exe")),
  );
  assert(gitBin, "git.exe must be on PATH");
  const system = join(process.env.SystemRoot, "System32");
  const env = {
    ...Object.fromEntries(
      ["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT"].map((name) => [
        name,
        process.env[name],
      ]),
    ),
    PATH: [
      dirname(process.execPath),
      system,
      join(system, "WindowsPowerShell", "v1.0"),
      gitBin,
    ].join(delimiter),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "Roaming"),
    LOCALAPPDATA: join(home, "Local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    CLAUDEXOR_CONFIG_DIR: config,
    CLAUDEXOR_CONTROL_PORT: "0",
    CLAUDEXOR_DISABLE_STORED_SECRETS: "1",
  };
  const vendors = [
    "codex",
    "claude",
    "cursor",
    "agy",
    "opencode",
    "grok",
    "copilot",
    "raw-api",
    "openrouter",
  ];
  const harnesses = Object.fromEntries(vendors.map((name) => [name, { enabled: false }]));
  writeFileSync(
    join(config, "config.yaml"),
    JSON.stringify({ harnesses, credential_profiles: [] }),
  );
  const initGit = (cwd) => {
    const git = (...args) =>
      execFileSync(join(gitBin, "git.exe"), args, {
        cwd,
        env,
        windowsHide: true,
        timeout: 15_000,
      });
    git("init", "-q");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
  };
  initGit(repo);
  initGit(repoB);
  return { repo, repoB, config, env };
}

// Server waitForRunStart observes for up to 30s before answering 202 queued; allow margin.
const HTTP_TIMEOUT_MS = 45_000;

function connect(config) {
  const dir = join(config, "daemon");
  const { host, port, tokenPath } = JSON.parse(read(join(dir, "control-api.json")));
  assert.equal(host, "127.0.0.1");
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  assert.equal(tokenPath, join(dir, "token"));
  const token = read(tokenPath).trim();
  assert(token.length > 0);
  const raw = async (path, body) => {
    const response = await fetch(`http://${host}:${port}/v2${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      headers: {
        authorization: `Bearer ${token}`,
        "x-claudexor-protocol-major": "3",
        "x-claudexor-store-identity": "1",
        "idempotency-key": randomUUID(),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, ok: response.ok, text, body: text ? JSON.parse(text) : null };
  };
  const api = async (path, body) => {
    const result = await raw(path, body);
    assert(result.ok, `${path} ${result.status}: ${result.text}`);
    return result.body;
  };
  api.raw = raw;
  return api;
}

/** Accept either an immediately bound 200 handle or a valid queued 202 handle,
 * resolving jobId to runId via GET /v2/runs/:jobId when queued. */
async function startRun(api, path, body, label) {
  const result = await api.raw(path, body);
  assert(
    result.status === 200 || result.status === 202,
    `${label}: ${path} ${result.status}: ${result.text}`,
  );
  const accepted = result.body;
  assert(accepted && typeof accepted === "object", `${label}: empty start response`);
  if (accepted.runId) return accepted;
  assert(accepted.jobId, `${label}: missing jobId on ${result.status} response: ${result.text}`);
  return until(`${label}: bind runId for ${accepted.jobId}`, async () => {
    const detail = await api(`/runs/${encodeURIComponent(accepted.jobId)}`);
    const summary = detail?.summary;
    if (summary?.runId && summary.runId !== accepted.jobId)
      return { ...accepted, runId: summary.runId, runDir: summary.runDir };
    if (["succeeded", "failed", "cancelled", "interrupted"].includes(summary?.state)) {
      throw new Error(
        `${label}: job ${accepted.jobId} ended (${summary.state}) before binding a runId: ${JSON.stringify(summary)}`,
      );
    }
    return null;
  });
}

/** Stop racing a settled command must still be writable until the reader closes. */
async function checkFinalFrameHandoff(root, env) {
  const ticket = join(root, jobTicketName(mintRunScopeMarker()));
  const helper = spawn(
    helperPath(),
    ["--run-job", String(process.pid), ticket, "hidden", process.execPath, "-e", "process.exit(0)"],
    { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "pipe"] },
  );
  helper.stdout.resume();
  helper.stderr.resume();
  const control = helper.stdio[3];
  let frames = "",
    failure;
  helper.once("error", (error) => {
    failure = error;
  });
  control.on("error", (error) => {
    failure = error;
  });
  control.setEncoding("ascii").on("data", (chunk) => {
    frames += chunk;
  });
  const wait = (label, pattern) =>
    until(
      label,
      () => {
        if (failure) throw failure;
        assert.equal(helper.exitCode, null, `helper exited early; frames: ${frames}`);
        return pattern.test(frames);
      },
      5000,
    );
  try {
    await wait("helper ready", /^ready\n/m);
    control.write("G");
    await wait("protected process created", /^started \d+\n/m);
    control.write("R");
    await wait("command exit and Job empty", /^exit 0\nempty\n/m);
    assert(!existsSync(ticket));
    await delay(150);
    await wait("helper remains connected", /^empty\n/m);
    await new Promise((ok, fail) => control.write("S", (error) => (error ? fail(error) : ok())));
  } finally {
    control.destroy();
    await until(
      "helper exits after reader closes",
      () => !helper.pid || helper.exitCode !== null,
      5000,
    );
  }
}

async function exercise(root) {
  let sandbox;
  try {
    sandbox = prepare(root);
  } catch (error) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw error;
  }
  const { repo, repoB, config, env } = sandbox;
  const births = processBirthReader(observer, Infinity, (file, args, opts) =>
    spawnSync(file, args, { ...opts, cwd: root, env }),
  );
  const pointer = join(config, "daemon", "control-api.json");
  const modified = () => statSync(pointer, { bigint: true, throwIfNoEntry: false })?.mtimeNs;
  let daemon, api, storeId;
  const start = async () => {
    const stale = modified();
    daemon = spawn(process.execPath, [daemonEntry], {
      cwd: repo,
      env,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let error = "";
    daemon.stderr.setEncoding("utf8").on("data", (text) => {
      error = (error + text).slice(-4096);
    });
    daemon.on("error", (e) => {
      error = e.message;
    });
    const handshake = await until("daemon admission", async () => {
      assert(
        daemon.pid && daemon.exitCode === null && daemon.signalCode === null,
        `daemon exited ${daemon.exitCode}: ${error}`,
      );
      if (modified() === stale || !existsSync(pointer) || !read(pointer).trim()) return;
      api = connect(config);
      const answer = await api("/handshake", { protocolMajor: 3, client: "canary" });
      return answer.servingMode === "normal" && answer;
    });
    assert.equal(handshake.compatible, true);
    assert.equal(realpathSync.native(handshake.engine.entry), realpathSync.native(daemonEntry));
    assert(handshake.storeId);
    if (storeId) assert.equal(handshake.storeId, storeId);
    storeId = handshake.storeId;
    console.log(`Serving: pid=${daemon.pid} store=${storeId}`);
  };
  const killDaemon = async () => {
    assert(daemon.kill("SIGKILL"), "failed to kill the fixture daemon");
    await until(
      "fixture daemon exit",
      () => daemon.exitCode !== null || daemon.signalCode !== null,
      10_000,
    );
  };
  const dirs = [];
  let originals = [];
  try {
    await checkFinalFrameHandoff(root, env);
    await start();
    const thread = await api("/threads", {
      scope: { kind: "project", root: repo },
      mode: "agent",
      workspace: "in_place",
      primaryHarness: "fake-implement",
      eligibleHarnesses: ["fake-implement"],
    });
    for (const scenario of ["positive", "success", "cancel", "crash", "successor"]) {
      const dir = join(root, scenario);
      mkdirSync(dir);
      dirs.push(dir);
      const file = (name) => join(dir, name);
      const target = join(repo, evidence(dir));
      // Make fake-implement produce a fresh, observable edit on every turn.
      rmSync(join(repo, change), { force: true });
      const turn = await startRun(
        api,
        `/threads/${thread.id}/turns`,
        {
          prompt: `Create the deterministic fixture change (${scenario})`,
          mode: "agent",
          review: false,
          attempts: 1,
          tests: [
            {
              program: process.execPath,
              args: [import.meta.filename, "gate", dir],
              envAllowlist: [],
            },
          ],
        },
        `${scenario} turn`,
      );
      assert.equal(turn.threadId, thread.id);
      assert(turn.runId, `No run bound to ${turn.jobId}`);
      const path = `/runs/${turn.runId}`;
      const detail = async () => {
        const result = await api(path);
        assert.equal(result.summary.runId, turn.runId);
        return result;
      };
      const terminal = async () => {
        const result = await detail();
        return (
          ["succeeded", "failed", "cancelled", "interrupted"].includes(result.summary.state) &&
          result
        );
      };
      await until(`${scenario}: gate and writer ready`, async () => {
        if (existsSync(file("writer.json"))) return true;
        const early = await terminal();
        if (early) throw new Error(`Gate not reached: ${JSON.stringify(early.summary)}`);
      });
      const [gate, writer] = ["gate", "writer"].map((role) => ({
        ...JSON.parse(read(file(`${role}.json`))),
        role,
      }));
      originals = observeProcesses([gate, writer], births);
      assert.equal(writer.parent, gate.pid);
      assert.equal(writer.marker, gate.marker);
      for (const child of [gate, writer]) assert.equal(realpathSync.native(child.cwd), repo);
      assert.equal(read(target), "A");
      assert.equal((await detail()).summary.state, "running");
      expectProcessesAlive(originals, births, `${scenario}: not alive before action`);
      console.log(
        `${scenario}: run=${turn.runId} gate/writer=${originals.map(({ pid, birth }) => `${pid}/${birth}`).join(",")}`,
      );
      const healthy = scenario === "positive" || scenario === "successor";
      if (healthy) {
        writeFileSync(file("write"), "");
        await expectProcessesGone([originals[1]], births, 10_000, "writer did not finish");
        assert.equal(read(target), "AB");
      }
      if (scenario === "crash") {
        // Use the live gate's ticket, not a second call to the OS probe.
        // Simulate an interrupted launch from an earlier boot in this store.
        const tickets = join(config, "daemon", "windows-jobs");
        const active = readdirSync(tickets).find(
          (name) => name.startsWith(`${gate.marker}.`) && name.endsWith(".pending"),
        );
        assert(active, "no native ticket for the running gate");
        const stamp = active.split(".")[2];
        assert.match(stamp, /^b1-[0-9a-f]{32}-[0-9a-f]{8}-[0-9a-f]{16}$/);
        const [, place, sequence, birth] = stamp.split("-");
        const previous = parseInt(sequence, 16) - 1;
        const fixture =
          previous > 0 &&
          jobTicketName(
            gate.marker,
            `b1-${place}-${previous.toString(16).padStart(8, "0")}-${(BigInt(`0x${birth}`) - 1n).toString(16).padStart(16, "0")}`,
          );
        if (fixture) writeFileSync(join(tickets, fixture), "", { flag: "wx" });
        await killDaemon();
        // Start immediately, not after giving the old helper time to clean up.
        await start();
        if (fixture) {
          assert(!existsSync(join(tickets, fixture)));
          assert(
            readdirSync(tickets).some(
              (entry) =>
                entry.startsWith("previous-boot-") && existsSync(join(tickets, entry, fixture)),
            ),
          );
          console.log("archived simulated earlier boot at daemon startup");
        } else console.log("first observed boot: no positive earlier sequence to simulate");
        await expectProcessesGone(originals, births, 10_000, "survived daemon crash and restart");
      } else if (scenario === "cancel") {
        const receipt = await api(`${path}/control`, {
          control: { kind: "cancel", reason_code: "user_cancelled" },
        });
        assert.equal(receipt.accepted, true);
        assert.equal(receipt.status, "applied");
      } else {
        writeFileSync(file("finish"), "");
      }
      const result = await until(`${scenario}: terminal`, terminal);
      // Take the sample BEFORE opening the latch. A writer that exits by
      // itself after appending B must not pass as killed by the daemon.
      const sample = births(originals.map(({ pid }) => pid));
      if (!healthy) writeFileSync(file("write"), "");
      try {
        await expectProcessesGone(
          originals,
          () => sample,
          0,
          `${scenario}: still present at terminal`,
        );
      } catch (error) {
        // On a regression, show the effect as well as the identity failure.
        await delay(500);
        throw new Error(`${scenario}: bytes after release=${read(target)}`, { cause: error });
      }
      for (const { role } of originals)
        assert(!existsSync(file(`${role}.timeout`)), `${role} expired`);
      assert.equal(read(target), healthy ? "AB" : "A");
      const expected =
        scenario === "crash" ? "interrupted" : scenario === "cancel" ? "cancelled" : "succeeded";
      assert.equal(result.summary.state, expected);
      if (expected === "succeeded") {
        assert.equal(result.runFacts.outcome.lifecycle, expected);
        assert.equal(result.runFacts.outcome.checks, "passed");
        assert.equal(result.summary.processScope.completeness, "not_provable");
        if (scenario === "success") {
          const record = read(join(result.summary.runDir, "final", "process_scope.yaml"));
          assert.match(record, /work may be partial/);
          assert(
            result.timeline.some(
              (row) =>
                row.type === "harness.event" &&
                row.harnessId === null &&
                row.attemptId === null &&
                row.severity === "warning" &&
                row.title === "Background processes force-stopped after command exit" &&
                /may be partial/i.test(row.detail ?? ""),
            ),
            `success: missing pruned-descendants warning in timeline`,
          );
        }
      }
      console.log(
        `${scenario}: ${expected}, checks=${result.runFacts?.outcome.checks ?? "unknown"}, both gone, bytes=${read(target)}`,
      );
      originals = [];
    }

    // Neighboring projects A/B on the same Windows boot: a pending ticket for A must
    // refuse A (409) without blocking first isolated thread creation in B (ENOENT before
    // creation), direct work in B, or Continue on B adopting B's previously edited copy.
    await api("/projects", { root: repo });
    await api("/projects", { root: repoB });
    const waitTerminal = (runId, label) =>
      until(`${label}: terminal`, async () => {
        const result = await api(`/runs/${runId}`);
        return (
          ["succeeded", "failed", "cancelled", "interrupted"].includes(result.summary.state) &&
          result
        );
      });
    const aDir = join(root, "neighbor-a");
    const bDir = join(root, "neighbor-b");
    const verifyDir = join(root, "neighbor-b-verify");
    for (const d of [aDir, bDir, verifyDir]) {
      mkdirSync(d);
      dirs.push(d);
    }
    rmSync(join(repo, change), { force: true });
    const runB = await startRun(
      api,
      "/runs",
      {
        prompt: "Create interrupted edited copy in project B",
        scope: { kind: "project", root: repoB },
        mode: "agent",
        review: false,
        harnesses: ["fake-implement"],
        primaryHarness: "fake-implement",
        tests: [
          {
            program: process.execPath,
            args: [import.meta.filename, "edit-b", bDir],
            envAllowlist: [],
          },
        ],
      },
      "neighbor-b isolated run",
    );
    assert(runB.runId, "project B isolated run did not start");
    const turnA = await startRun(
      api,
      `/threads/${thread.id}/turns`,
      {
        prompt: "Hold project A on same boot",
        mode: "agent",
        review: false,
        attempts: 1,
        tests: [
          {
            program: process.execPath,
            args: [import.meta.filename, "gate", aDir],
            envAllowlist: [],
          },
        ],
      },
      "neighbor-a turn",
    );
    assert(turnA.runId, "project A turn did not start");
    await until("neighbor-a and neighbor-b ready", async () => {
      if (existsSync(join(aDir, "writer.json")) && existsSync(join(bDir, "ready.json")))
        return true;
      for (const id of [runB.runId, turnA.runId]) {
        const st = (await api(`/runs/${id}`)).summary.state;
        if (["succeeded", "failed", "cancelled", "interrupted"].includes(st))
          throw new Error(`Neighbor run ${id} ended early: ${st}`);
      }
    });
    const aGate = { ...JSON.parse(read(join(aDir, "gate.json"))), role: "gate" };
    const aWriter = { ...JSON.parse(read(join(aDir, "writer.json"))), role: "writer" };
    const bReady = { ...JSON.parse(read(join(bDir, "ready.json"))), role: "edit-b" };
    const bCopyPath = realpathSync.native(bReady.cwd);
    assert.notEqual(
      bCopyPath,
      realpathSync.native(repoB),
      "runB must run in an isolated copy, not live repoB",
    );
    assert.equal(
      existsSync(join(repoB, "B_EDITED_MARKER.txt")),
      false,
      "B_EDITED_MARKER.txt must not appear in live repoB",
    );
    originals = observeProcesses([aGate, aWriter, bReady], births);
    const tickets = join(config, "daemon", "windows-jobs");
    const liveTicketA = readdirSync(tickets).find(
      (name) => name.startsWith(`${aGate.marker}.`) && name.endsWith(".pending"),
    );
    assert(liveTicketA, "missing live native ticket for project A");
    await killDaemon();
    await expectProcessesGone(originals, births, 10_000, "neighbor processes survived crash");
    originals = [];
    // Wait for both killed helpers to clear their live tickets before planting the
    // simulated same-boot pending ticket for project A (already placed on repo in run-scopes.json).
    await until(
      "old helpers cleared tickets",
      () => readdirSync(tickets).every((name) => !name.endsWith(".pending")),
      10_000,
    );
    writeFileSync(join(tickets, liveTicketA), "");
    await start();
    assert(existsSync(join(tickets, liveTicketA)), "same-boot ticket for A must stay pending");

    const refusedA = await api.raw("/runs", {
      prompt: "Live reuse of project A while ticket pending",
      scope: { kind: "project", root: repo },
      execution: { isolation: "live" },
      mode: "agent",
      review: false,
      attempts: 1,
      harnesses: ["fake-implement"],
      primaryHarness: "fake-implement",
    });
    assert.equal(
      refusedA.status,
      409,
      `expected 409 on project A, got ${refusedA.status}: ${refusedA.text}`,
    );
    assert.equal(refusedA.body?.code, "workspace_still_in_use");

    // First isolated thread in project B (tree does not exist yet -> ENOENT before creation).
    const threadB = await api("/threads", {
      scope: { kind: "project", root: repoB },
      mode: "agent",
      workspace: "isolated",
      primaryHarness: "fake-implement",
      eligibleHarnesses: ["fake-implement"],
    });
    const turnB = await startRun(
      api,
      `/threads/${threadB.id}/turns`,
      {
        prompt: "First isolated thread turn in project B",
        mode: "agent",
        review: false,
        attempts: 1,
      },
      "project B first isolated thread",
    );
    assert(turnB.runId, "first isolated thread turn in B did not start");
    const turnBResult = await waitTerminal(turnB.runId, "project B first isolated thread");
    assert.equal(turnBResult.summary.state, "succeeded");

    // Direct work in project B succeeds while A's ticket is pending.
    const liveB = await startRun(
      api,
      "/runs",
      {
        prompt: "Live work in project B",
        scope: { kind: "project", root: repoB },
        execution: { isolation: "live" },
        mode: "agent",
        review: false,
        attempts: 1,
        harnesses: ["fake-implement"],
        primaryHarness: "fake-implement",
      },
      "project B live work",
    );
    assert(liveB.runId, "live run in B did not start");
    const liveBResult = await waitTerminal(liveB.runId, "project B live work");
    assert.equal(liveBResult.summary.state, "succeeded");

    // Continue on project B adopts B's previously edited copy over HTTP on the same boot.
    const interrupted = (await api(`/runs/${runB.runId}`)).summary;
    assert.equal(interrupted.state, "interrupted");
    const retained = join(interrupted.runDir, "final", "retained-envelope.json");
    const saved = read(retained);
    writeFileSync(retained, "{");
    try {
      const refused = await api.raw("/runs", {
        prompt: "Continue project B edited copy",
        continueFrom: runB.runId,
        review: false,
      });
      assert.equal(refused.status, 409, refused.text);
      assert.equal(refused.body.code, "continuation_evidence_unavailable");
      assert.equal(refused.body.retryable, true);
      assert.equal(refused.body.context.state, "failed");
      assert.equal(read(join(bCopyPath, "B_EDITED_MARKER.txt")), "edited-before-crash");
    } finally {
      writeFileSync(retained, saved);
    }
    const continuedB = await startRun(
      api,
      "/runs",
      {
        prompt: "Continue project B edited copy",
        continueFrom: runB.runId,
        review: false,
        tests: [
          {
            program: process.execPath,
            args: [import.meta.filename, "verify-b", verifyDir],
            envAllowlist: [],
          },
        ],
      },
      "project B Continue",
    );
    assert(continuedB.runId, "Continue on project B did not start");
    const continuedBResult = await waitTerminal(continuedB.runId, "project B Continue");
    assert.equal(continuedBResult.summary.state, "succeeded");
    assert.equal(continuedBResult.runFacts.outcome.checks, "passed");
    const verifiedB = read(join(verifyDir, "observed.jsonl"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert(verifiedB.length >= 1, "verify-b gate did not run");
    for (const entry of verifiedB) assert.equal(entry.content, "edited-before-crash");
    assert.equal(
      verifiedB[0].cwd,
      bCopyPath,
      "Continue candidate gate must run in runB's original edited copy",
    );
    console.log(
      "neighbor-a/b: A refused (409), B isolated thread + live + Continue with edited copy succeeded",
    );

    // Clean up A's simulated ticket and prove A unblocks.
    rmSync(join(tickets, liveTicketA), { force: true });
    rmSync(join(repo, change), { force: true });
    const unblockedA = await startRun(
      api,
      "/runs",
      {
        prompt: "Project A after ticket cleared",
        scope: { kind: "project", root: repo },
        execution: { isolation: "live" },
        mode: "agent",
        review: false,
        attempts: 1,
        harnesses: ["fake-implement"],
        primaryHarness: "fake-implement",
      },
      "project A unblocked",
    );
    const unblockedResult = await waitTerminal(unblockedA.runId, "project A unblocked");
    assert.equal(unblockedResult.summary.state, "succeeded");

    // Helper releases its own cwd immediately after creating the child so temp
    // trees can be removed even while detached descendants keep the helper alive.
    const cwdJobs = join(root, "cwd-jobs");
    const tempCwd = join(root, "cwd-release-tree");
    const otherCwd = join(root, "cwd-release-other");
    for (const d of [cwdJobs, tempCwd, otherCwd]) mkdirSync(d);
    const cwdMarker = mintRunScopeMarker();
    await openWindowsJobs(cwdMarker, cwdJobs);
    try {
      const script = [
        `const { spawn } = require("node:child_process");`,
        `const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {`,
        `  cwd: ${JSON.stringify(otherCwd)}, stdio: "ignore", detached: true, windowsHide: true`,
        `});`,
        `child.unref();`,
        `process.stdout.write(JSON.stringify({ cwd: process.cwd(), childPid: child.pid }));`,
      ].join("\n");
      const child = withinRunScope(
        cwdMarker,
        () =>
          spawnRunOwned(process.execPath, ["-e", script], {
            cwd: tempCwd,
            env,
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          }).child,
      );
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        out += chunk;
      });
      await new Promise((res, rej) => {
        child.once("error", rej);
        child.once("close", (code) =>
          code === 0 ? res() : rej(new Error(`cwd release fixture exited ${code}`)),
        );
      });
      const observed = JSON.parse(out);
      assert.equal(realpathSync.native(observed.cwd), realpathSync.native(tempCwd));
      assert.equal(process.kill(observed.childPid, 0), true);
      assert((await pendingWindowsJobs(cwdJobs)).has(cwdMarker), "helper must still be alive");
      rmSync(tempCwd, { recursive: true });
      assert.equal(existsSync(tempCwd), false, "tempCwd must be removable while helper lives");
      assert.equal(await settleWindowsJobs(cwdMarker, 5000), true);
      assert.throws(() => process.kill(observed.childPid, 0));
      console.log("cwd-release: temp directory removed while live helper supervised descendant");
    } finally {
      await settleWindowsJobs(cwdMarker, 5000);
    }

    // Refusal before launch without uncontained fallback when Job ticket creation fails.
    const blockedJobs = join(root, "blocked-jobs");
    const refusalProof = join(root, "refused-proof.txt");
    const refusalMarker = mintRunScopeMarker();
    await openWindowsJobs(refusalMarker, blockedJobs);
    rmSync(blockedJobs, { recursive: true, force: true });
    writeFileSync(blockedJobs, "block ticket directory");
    try {
      await assert.rejects(
        withinRunScope(refusalMarker, () =>
          runCaptureRaw(process.execPath, [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(refusalProof)}, "RAN")`,
          ]),
        ),
      );
      assert.equal(
        existsSync(refusalProof),
        false,
        "command must not start outside Job protection",
      );
      console.log("refusal-before-launch: target never started, zero bytes written");
    } finally {
      await settleWindowsJobs(refusalMarker, 5000);
    }
  } catch (error) {
    const log = join(config, "daemon", "claudexord.log");
    if (existsSync(log))
      for (const line of read(log).split("\n")) {
        const detail =
          /Windows Job supervision: (native fault \d+|control protocol failure|control I\/O failure before empty|control closed before empty)/.exec(
            line,
          );
        if (detail) console.error(detail[0]);
      }
    throw error;
  } finally {
    if (daemon?.pid && daemon.exitCode === null && daemon.signalCode === null) await killDaemon();
    for (const dir of dirs) writeFileSync(join(dir, "cleanup"), "");
    await expectProcessesGone(originals, births, 10_000, `cleanup failed, retained ${root}`);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (process.platform !== "win32") throw new Error("This test requires native Windows");
if (["gate", "writer"].includes(process.argv[2])) {
  await fixture(process.argv[2], process.argv[3]);
} else if (process.argv[2] === "edit-b") {
  await editB(process.argv[3]);
} else if (process.argv[2] === "verify-b") {
  verifyB(process.argv[3]);
} else {
  for (const entry of [daemonEntry, observer]) assert(existsSync(entry), `Build missing: ${entry}`);
  await exercise(mkdtempSync(join(realpathSync.native(tmpdir()), "cx-wj-")));
}
