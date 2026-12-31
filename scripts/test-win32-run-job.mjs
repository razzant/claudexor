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

function prepare(root) {
  const [repo, config, home, temp] = ["repo", "c", "h", "temp"].map((name) => join(root, name));
  for (const dir of [repo, config, home, temp]) mkdirSync(dir);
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
  const git = (...args) =>
    execFileSync(join(gitBin, "git.exe"), args, {
      cwd: repo,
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
  return { repo, config, env };
}

function connect(config) {
  const dir = join(config, "daemon");
  const { host, port, tokenPath } = JSON.parse(read(join(dir, "control-api.json")));
  assert.equal(host, "127.0.0.1");
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  assert.equal(tokenPath, join(dir, "token"));
  const token = read(tokenPath).trim();
  assert(token.length > 0);
  return async (path, body) => {
    const response = await fetch(`http://${host}:${port}/v2${path}`, {
      method: body ? "POST" : "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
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
    assert(response.ok, `${path} ${response.status}: ${text}`);
    return JSON.parse(text);
  };
}

async function exercise(root) {
  let sandbox;
  try {
    sandbox = prepare(root);
  } catch (error) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw error;
  }
  const { repo, config, env } = sandbox;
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
      const turn = await api(`/threads/${thread.id}/turns`, {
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
      });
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
        }
      }
      console.log(
        `${scenario}: ${expected}, checks=${result.runFacts?.outcome.checks ?? "unknown"}, both gone, bytes=${read(target)}`,
      );
      originals = [];
    }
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
} else {
  for (const entry of [daemonEntry, observer]) assert(existsSync(entry), `Build missing: ${entry}`);
  await exercise(mkdtempSync(join(realpathSync.native(tmpdir()), "cx-wj-")));
}
