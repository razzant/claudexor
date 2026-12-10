// Offline, synthetic directory artifacts, using the built bulk projection and file streamer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { arch, platform, tmpdir, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getHeapStatistics } from "node:v8";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

const script = fileURLToPath(import.meta.url);
const manifestPath = "final/files/manifest.json";
const decisionPath = "arbitration/operator_decision.yaml";
const decidedAt = "2026-12-01T00:00:00.000Z";
const digest = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;
const fromBuild = (build, path) => import(pathToFileURL(join(build, "packages", path)).href);

function writeRun(root, id, count, extraPathBytes) {
  const runDir = join(root, id);
  mkdirSync(join(runDir, "final/files/content"), { recursive: true });
  mkdirSync(join(runDir, "arbitration"));
  const metadata = {
    version: 1,
    sourceRoot: `/synthetic/${id}/source`,
    executionRoot: `/synthetic/${id}/execution`,
    isolation: "envelope",
    scopePaths: ["."],
    complete: true,
  };
  const hash = createHash("sha256");
  const fd = openSync(join(runDir, manifestPath), "w");
  const write = (text) => {
    hash.update(text);
    const bytes = Buffer.from(text);
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
  };
  const samples = [];
  const padding = extraPathBytes ? `/${"x".repeat(extraPathBytes)}` : "";
  try {
    write(`${JSON.stringify(metadata).slice(0, -1)},"entries":[`);
    let lines = [];
    for (let index = 0; index < count; index++) {
      const state = (side) => {
        const payload = Buffer.from(`synthetic ${id} ${index} ${side}\0\n`);
        const sha256 = digest(payload);
        const artifactPath = `final/files/content${padding}/${sha256.slice(7)}`;
        if (index === count - 1) {
          mkdirSync(dirname(join(runDir, artifactPath)), { recursive: true });
          writeFileSync(join(runDir, artifactPath), payload);
          samples.push({ path: artifactPath, sha256, bytes: payload.byteLength });
        }
        return { kind: "file", sha256, sizeBytes: payload.byteLength, mode: 0o644, artifactPath };
      };
      const after = state("after");
      const before = index % 10 === (count - 1) % 10 ? state("before") : after;
      lines.push(
        (index === 0 ? "" : ",") +
          JSON.stringify({
            path: `synthetic/results/section-${index % 977}/collection/files/retained-inputs/report-${index}.json`,
            before,
            after,
          }),
      );
      if (lines.length === 1024) {
        write(lines.join(""));
        lines = [];
      }
    }
    write(lines.join("") + "]}");
  } finally {
    closeSync(fd);
  }
  const sha256 = `sha256:${hash.digest("hex")}`;
  writeFileSync(
    join(runDir, "final/work_product.yaml"),
    JSON.stringify({
      id: `wp-${id}`,
      kind: "files",
      source_task_id: `task-${id}`,
      producer_attempt_id: "a01",
      files: { manifest: manifestPath },
      meta: { manifest_sha256: sha256 },
    }),
  );
  // The bulk worker receives the saved decision from its caller, as on a detail request.
  writeFileSync(
    join(runDir, decisionPath),
    JSON.stringify({
      action: "accept_risk",
      decided_at: decidedAt,
      finding_ids: [],
      accepted_risks: [],
      patch_sha256: sha256,
      manifest_sha256: sha256,
    }),
  );
  return {
    runDir,
    id,
    sha256,
    manifestBytes: statSync(join(runDir, manifestPath)).size,
    entries: count,
    uniquePaths: count + Math.ceil(count / 10),
    accountedBytes: (count + Math.ceil(count / 10)) * (2 * (84 + padding.length + 71) + 96),
    samples,
  };
}

function memory() {
  const { heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { heapUsed, external, arrayBuffers };
}

async function workerMain() {
  const { build } = workerData;
  const { WorkspaceFilesManifest } = await fromBuild(build, "schema/dist/index.js");
  const { projectBulkJob } = await fromBuild(build, "control-api/dist/bulk-worker.js");
  const parse = WorkspaceFilesManifest.parse;
  let samples = [];
  WorkspaceFilesManifest.parse = (...args) => {
    samples.push({ phase: "before-schema", ...memory() });
    const manifest = parse.apply(WorkspaceFilesManifest, args);
    samples.push({ phase: "after-schema", ...memory() });
    return manifest;
  };
  parentPort.on("message", async (job) => {
    try {
      if (job === "collect") {
        globalThis.gc();
        globalThis.gc();
        parentPort.postMessage({ ...memory(), heapLimit: getHeapStatistics().heap_size_limit });
        return;
      }
      samples = [{ phase: "before-job", ...memory() }];
      const start = performance.now();
      const value = await projectBulkJob(job, async () => null);
      const ms = performance.now() - start;
      samples.push({ phase: "after-job", ...memory() });
      parentPort.postMessage({ value, ms, samples });
    } catch (error) {
      parentPort.postMessage({ error: error.stack });
    }
  });
}

function request(worker, job) {
  return new Promise((resolve, reject) => {
    const fail = (error) => {
      worker.off("message", completed);
      reject(error);
    };
    const completed = (response) => {
      worker.off("error", fail);
      if (response.error) reject(new Error(response.error));
      else resolve(response);
    };
    worker.once("error", fail);
    worker.once("message", completed);
    worker.postMessage(job);
  });
}

async function runCase(build, fixture, scenario) {
  // Establish the main isolate's trace identity before starting the worker.
  globalThis.gc();
  const worker = new Worker(script, { workerData: { build } });
  const { streamFilesArtifact } = await fromBuild(
    build,
    "control-api/dist/files-artifact-stream.js",
  );
  const stages = [];
  const initialWorker = await request(worker, "collect");

  async function artifact(label, run, sample) {
    const { value, ms, samples } = await request(worker, {
      kind: "artifact",
      input: { kind: "fetch", root: run.runDir, relative: sample.path, runArtifact: true },
    });
    assert.equal(value.kind, "files");
    assert.equal(value.transfer.expectedHash, sample.sha256);
    assert.equal(value.transfer.expectedSize, sample.bytes);
    const hash = createHash("sha256");
    let bytes = 0;
    let etag;
    const response = new Writable({
      write(chunk, _encoding, callback) {
        hash.update(chunk);
        bytes += chunk.length;
        callback();
      },
    });
    response.writeHead = (status, headers) => {
      assert.equal(status, 200);
      etag = headers.ETag;
    };
    await streamFilesArtifact(value.transfer, response);
    const actual = `sha256:${hash.digest("hex")}`;
    assert.equal(bytes, sample.bytes);
    assert.equal(actual, sample.sha256);
    assert.equal(etag, `"${actual}"`);
    stages.push({ label, ms, samples, proof: { bytes, sha256: actual, etag } });
  }

  async function detail(run) {
    const saved = JSON.parse(readFileSync(join(run.runDir, decisionPath), "utf8"));
    const operator = {
      action: saved.action,
      decidedAt: saved.decided_at,
      findingIds: saved.finding_ids,
      acceptedRisks: saved.accepted_risks,
      patchSha256: saved.patch_sha256,
    };
    const { value, ms, samples } = await request(worker, {
      kind: "detail",
      input: {
        record: {
          id: `job-${run.id}`,
          runId: `run-${run.id}`,
          taskId: `task-${run.id}`,
          runDir: run.runDir,
          state: "succeeded",
          params: { mode: "agent", scope: { kind: "project", root: run.runDir } },
        },
        cursor: 0,
        pending: [],
        children: [],
        operator,
      },
    });
    const parsed = JSON.parse(value);
    assert.deepEqual(parsed.operatorDecision, { action: "accept_risk", decidedAt });
    assert.equal(parsed.workProduct.meta.manifest_sha256, run.sha256);
    assert.ok(samples.some(({ phase }) => phase === "after-schema"));
    stages.push({ label: "B detail with saved decision", ms, samples, proof: digest(value) });
  }

  try {
    const [a, b] = fixture;
    await artifact("A cold before", a, a.samples[1]);
    await artifact("A warm after", a, a.samples[0]);
    let retainedAfterWarm;
    if (scenario === "sequential") {
      for (let i = 0; i < 5; i++) await artifact(`A repeat ${i + 1}`, a, a.samples[i % 2]);
      retainedAfterWarm = await request(worker, "collect");
    } else {
      await artifact("B after A", b, b.samples[0]);
      await artifact("A after B", a, a.samples[1]);
      await detail(b);
    }
    const retainedWorker = retainedAfterWarm ?? (await request(worker, "collect"));
    return {
      scenario,
      initialWorker,
      retainedWorker,
      stages,
      maxProcessRssBytes: process.resourceUsage().maxRSS * 1024,
    };
  } finally {
    await worker.terminate();
  }
}

function gcEvidence(stdout) {
  const peak = new Map();
  for (const match of stdout.matchAll(
    /\[\d+:(0x[\da-f]+)(?::\d+)?\].*?(?:start_object_size|total_size_before)=(\d+)/gi,
  )) {
    const [, isolate, bytes] = match;
    peak.set(isolate, Math.max(peak.get(isolate) ?? 0, Number(bytes)));
  }
  assert.equal(peak.size, 2, "expected main and bulk worker isolate GC traces");
  return [...peak.values()][1];
}

function compare(base, candidate, count, oldSpaceMiB, oversize) {
  const root = mkdtempSync(join(tmpdir(), "cx-files-artifact-bench-"));
  try {
    const fixture = ["A", "B"].map((id) => writeRun(root, id, count, oversize ? 180 : 0));
    const fixtureFile = join(root, "fixture.json");
    writeFileSync(fixtureFile, JSON.stringify(fixture));
    console.log(
      JSON.stringify({
        node: process.version,
        platform: platform(),
        arch: arch(),
        physicalMemoryBytes: totalmem(),
        oldSpaceMiB,
        oversizedPaths: oversize,
        fixtures: fixture.map(
          ({ runDir: _root, samples: _samples, ...description }) => description,
        ),
      }),
    );
    for (const scenario of ["sequential", "mixed"]) {
      const reports = [base, candidate].map((build) => {
        const env = { ...process.env };
        delete env.NODE_OPTIONS;
        const child = spawnSync(
          process.execPath,
          [
            "--expose-gc",
            "--trace-gc-nvp",
            `--max-old-space-size=${oldSpaceMiB}`,
            script,
            "--case",
            build,
            fixtureFile,
            scenario,
          ],
          { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        );
        if (child.error || child.status !== 0) {
          process.stderr.write(child.stdout ?? "");
          process.stderr.write(child.stderr ?? "");
          throw new Error(`Benchmark child failed (${child.status ?? child.signal})`, {
            cause: child.error,
          });
        }
        const reportLine = child.stdout.split("\n").find((line) => line.startsWith("BENCH "));
        assert.ok(reportLine);
        if (process.env.MANIFEST_BENCH_GC_LOG_DIR) {
          const name = build === base ? "base" : "candidate";
          writeFileSync(
            join(process.env.MANIFEST_BENCH_GC_LOG_DIR, `${scenario}-${name}.log`),
            child.stdout,
          );
        }
        return {
          ...JSON.parse(reportLine.slice(6)),
          peakWorkerHeapAtGcBytes: gcEvidence(child.stdout),
        };
      });
      assert.deepEqual(
        reports[0].stages.map(({ proof }) => proof),
        reports[1].stages.map(({ proof }) => proof),
      );
      console.log(
        JSON.stringify({
          scenario,
          baseline: reports[0],
          candidate: reports[1],
          proofsEqual: true,
        }),
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (!isMainThread) {
  await workerMain();
} else if (process.argv[2] === "--case") {
  const [, , , build, fixtureFile, scenario] = process.argv;
  const report = await runCase(build, JSON.parse(readFileSync(fixtureFile, "utf8")), scenario);
  console.log("BENCH " + JSON.stringify(report));
} else {
  const [, , base, candidate, rawCount = "346322", rawHeap = "2048", flag] = process.argv;
  assert.ok(
    base && candidate && (flag === undefined || flag === "--oversize"),
    "usage: node scripts/benchmark-files-artifacts.mjs BASE_BUILD CANDIDATE_BUILD [ENTRIES] [OLD_SPACE_MIB] [--oversize]",
  );
  const count = Number(rawCount);
  const oldSpaceMiB = Number(rawHeap);
  assert.ok(Number.isSafeInteger(count) && count > 0);
  assert.ok(Number.isSafeInteger(oldSpaceMiB) && oldSpaceMiB > 0);
  compare(resolve(base), resolve(candidate), count, oldSpaceMiB, flag === "--oversize");
}
