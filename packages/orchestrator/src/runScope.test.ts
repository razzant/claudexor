import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  allAlive,
  allEnded,
  endIdentified,
  identify,
  publishedPid,
  until,
  type Identity,
} from "../../core/src/test-support/process-fixtures.js";
import {
  HOME_SCOPED_ENV,
  isRunScopeMarkerName,
  mintRunScopeMarker,
  runCapture,
  spawnProcess,
  type HarnessAdapter,
  type ScopeReapOutcome,
  type ScopeReapOptions,
} from "@claudexor/core";
import {
  ConformanceReport,
  HarnessManifest,
  type RunProcessScopeOutcome,
  RuntimeConcurrencyCaps,
  type HarnessRunSpec,
  type ProviderFamily,
} from "@claudexor/schema";
import type { ReviewerSpec } from "@claudexor/review";
import { scopeFacts } from "../test-support/process-scope.js";
import { projectRuntimeDir } from "@claudexor/util";
import { Orchestrator } from "./orchestrator.js";
import { DelegationBudgetAuthority } from "./delegationBudgetAuthority.js";

import {
  type RunScopeCustodian,
  createInProcessRunScopeCustodian,
  failedScopeOutcome,
  inProcessRunScopeCustodian,
  scopedSpecEnv,
} from "./runScope.js";

const reapDirs: string[] = [];
afterAll(() => {
  for (const dir of reapDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

async function initRepo(): Promise<string> {
  const repo = mkdtempSync(join(tmpdir(), "claudexor-scope-"));
  reapDirs.push(repo);
  await runCapture("git", ["-C", repo, "init", "-b", "main"]);
  writeFileSync(join(repo, "README.md"), "# repo\n");
  await runCapture("git", ["-C", repo, "add", "-A"]);
  await runCapture("git", [
    "-C",
    repo,
    "-c",
    "user.email=t@t.dev",
    "-c",
    "user.name=t",
    "commit",
    "-m",
    "init",
  ]);
  return repo;
}

/** An implementer that records every spec env it was launched with. */
function recordingImplementer(
  id: string,
  seen: HarnessRunSpec["env"][],
  body?: (spec: HarnessRunSpec) => AsyncGenerator<void>,
): HarnessAdapter {
  return {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: "local",
        capabilities: { implement: true },
        access_profiles_supported: ["workspace_write", "full"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["implement"],
      });
    },
    async *run(spec) {
      seen.push(spec.env);
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        credential_route: "managed_api_key",
      };
      if (body) for await (const _ of body(spec)) void _;
      writeFileSync(join(spec.cwd, "CHANGED.txt"), "real change\n");
      yield { type: "message", session_id: spec.session_id, ts, text: "Implemented." };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
}

function recordingReviewer(
  id: string,
  family: ProviderFamily,
  seen: HarnessRunSpec["env"][],
): ReviewerSpec {
  const adapter: HarnessAdapter = {
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: family,
        capabilities: { review: true, read_files: true },
      });
    },
    async doctor() {
      return ConformanceReport.parse({ harness_id: id, status: "ok", enabled_intents: ["review"] });
    },
    async *run(spec) {
      seen.push(spec.env);
      const ts = new Date().toISOString();
      yield {
        type: "started",
        session_id: spec.session_id,
        ts,
        observed_model: `${id}-model`,
        credential_route: "managed_api_key",
      };
      yield { type: "message", session_id: spec.session_id, ts, text: "```json\n[]\n```" };
      yield { type: "completed", session_id: spec.session_id, ts };
    },
  };
  return { adapter, providerFamily: family };
}

function markerOf(env: HarnessRunSpec["env"] | undefined): string | undefined {
  return Object.keys(env ?? {}).find((key) => isRunScopeMarkerName(key) && env?.[key] === "1");
}

// The #449 orphan shape: no pipes or group tying it to the harness or gate.
// If publication fails it still leaves when the fixture goes away.
const helper =
  "const fs=require('node:fs');const root=process.argv[1];" +
  "setInterval(()=>{if(!fs.existsSync(root))process.exit(0)},250);setTimeout(()=>process.exit(0),180000).unref();";
const detach =
  "const c=require('node:child_process').spawn(process.execPath,['-e'," +
  JSON.stringify(helper) +
  ",process.argv[1]],{detached:true,stdio:'ignore'});c.unref();";

async function leave(spec: HarnessRunSpec, root: string, own: Identity[]) {
  const script = detach + "console.log('orphan:'+c.pid);";
  for await (const ev of spawnProcess(process.execPath, ["-e", script, root], {
    env: spec.env,
    cwd: spec.cwd,
  })) {
    if (ev.type === "stdout" && ev.line.startsWith("orphan:"))
      own.push(...(await identify([publishedPid(ev.line.slice(7), "harness")])));
  }
}

function recordAtTerminal(repo: string, runId: string) {
  const runDir = join(projectRuntimeDir(repo), "runs", runId);
  return existsSync(join(runDir, "final", "process_scope.yaml")) ? scopeFacts(repo, runDir) : null;
}

describe("scopedSpecEnv", () => {
  const source = { HOME: "/Users/op", PATH: "/usr/bin" };
  it("adds the marker last and the host facts only for a scoped HOME, never rewriting the patch", () => {
    const marker = mintRunScopeMarker();
    const base = { HOME: "/tmp/scoped", CODEX_HOME: "/x", [marker]: "overridden" };
    const scoped = scopedSpecEnv(marker, base, { source });
    expect(base[marker]).toBe("overridden");
    expect(scoped).toMatchObject({ HOME: "/tmp/scoped", CODEX_HOME: "/x", [marker]: "1" });
    expect(scoped?.[HOME_SCOPED_ENV]).toBe("1");
    const inPlace = scopedSpecEnv(marker, undefined, { source });
    expect(inPlace).toEqual({ [marker]: "1" });
    expect(scopedSpecEnv(undefined, { HOME: "/tmp/scoped" }, { source })).toEqual({
      HOME: "/tmp/scoped",
    });
  });
});

describe("Orchestrator run scope (item 1-2)", () => {
  it("mints ONE marker per run before the first launch, carries it in every candidate and reviewer env, and settles once at the end", async () => {
    const repo = await initRepo();
    const seen: HarnessRunSpec["env"][] = [];
    const reviewerSeen: HarnessRunSpec["env"][] = [];
    const calls: string[] = [];
    let opened: string | undefined;
    let settled: string | undefined;
    const custodian: RunScopeCustodian = {
      async open(runId) {
        calls.push(`open:${runId}`);
        const { marker } = await inProcessRunScopeCustodian.open(runId);
        opened = marker;
        return { marker };
      },
      async settle(runId, marker) {
        calls.push(`settle:${runId}`);
        settled = marker;
        return inProcessRunScopeCustodian.settle(runId, marker);
      },
    };
    const registry = new Map<string, HarnessAdapter>([
      [
        "impl",
        recordingImplementer("impl", seen, async function* () {
          calls.push("launch");
        }),
      ],
    ]);
    const res = await new Orchestrator({
      registry,
      runScopes: custodian,
      reviewers: [recordingReviewer("rev-a", "openai", reviewerSeen)],
    }).run({ repoRoot: repo, prompt: "do it", mode: "agent", harnesses: ["impl"], n: 2 });
    expect(res.lifecycle).toBe("succeeded");
    // Order: open, then every launch, then exactly one settle.
    expect(calls).toEqual([`open:${res.runId}`, "launch", "launch", `settle:${res.runId}`]);
    const markers = new Set(seen.map(markerOf));
    expect(markers.size).toBe(1);
    const [marker] = [...markers];
    expect(marker).toBeDefined();
    expect(marker).toBe(opened);
    expect(settled).toBe(opened);
    expect(reviewerSeen.length).toBeGreaterThan(0);
    for (const env of reviewerSeen) {
      expect(markerOf(env)).toBe(marker);
      // The reviewer runs under a scoped scratch HOME: it is told so.
      expect(env?.[HOME_SCOPED_ENV]).toBe("1");
    }
    const facts = scopeFacts(repo, res.runDir);
    expect(facts.marker).toBe(marker);
    expect(facts.coverage).toBe("marker");
  }, 60_000);

  it("settles the scope exactly once even when the strategy fails", async () => {
    const repo = await initRepo();
    const calls: string[] = [];
    const custodian: RunScopeCustodian = {
      async open(runId) {
        calls.push("open");
        return inProcessRunScopeCustodian.open(runId);
      },
      async settle(runId, marker) {
        calls.push("settle");
        return inProcessRunScopeCustodian.settle(runId, marker);
      },
    };
    const failing: HarnessAdapter = {
      ...recordingImplementer("boom", []),
      // eslint-disable-next-line require-yield
      async *run() {
        calls.push("boom");
        throw new Error("vendor exploded");
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["boom", failing]]),
      runScopes: custodian,
    }).run({ repoRoot: repo, prompt: "do it", mode: "agent", harnesses: ["boom"], n: 1 });
    expect(res.lifecycle).toBe("failed");
    expect(res.summary).toContain("vendor exploded");
    expect(calls).toEqual(["open", "boom", "settle"]);
  }, 60_000);

  it.runIf(process.platform !== "win32")(
    "ends a reparented grandchild the harness left behind at the whole-run barrier and records it as ended",
    async () => {
      const repo = await initRepo();
      const own: Identity[] = [];
      const outcomes: ScopeReapOutcome[] = [];
      const custodian: RunScopeCustodian = {
        open: (runId) => inProcessRunScopeCustodian.open(runId),
        async settle(runId, marker) {
          const outcome = await inProcessRunScopeCustodian.settle(runId, marker);
          outcomes.push(outcome);
          return outcome;
        },
      };
      const impl = recordingImplementer("impl", [], async function* (spec) {
        await leave(spec, repo, own);
        yield;
      });
      try {
        const res = await new Orchestrator({
          registry: new Map([["impl", impl]]),
          runScopes: custodian,
        }).run({ repoRoot: repo, prompt: "do it", mode: "agent", harnesses: ["impl"], n: 1 });
        expect(res.lifecycle).toBe("succeeded");
        expect(own).toHaveLength(1);
        const orphan = own[0]!.pid;
        expect(allEnded(own)).toBe(true);
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0]!.ended.map((m) => m.pid)).toContain(orphan);
        expect(outcomes[0]!.settled).toBe(true);
        const facts = scopeFacts(repo, res.runDir);
        expect(facts.ended.map((m) => m.pid)).toContain(orphan);
      } finally {
        await endIdentified(own);
      }
    },
    60_000,
  );
});

describe("Orchestrator run scope: deterministic gates", () => {
  it.runIf(process.platform !== "win32")(
    "ends what candidate gates and the winner's final verification leave running, at the whole-run barrier",
    async () => {
      const repo = await initRepo();
      const dir = mkdtempSync(join(tmpdir(), "claudexor-gate-leftover-"));
      reapDirs.push(dir);
      const ledger = join(dir, "leftovers.txt");
      // An ordinary configured gate that starts a background server and passes.
      const gate =
        detach +
        "require('node:fs').appendFileSync(process.argv[2],JSON.stringify([String(c.pid),process.cwd()])+'\\n');";
      const own: Identity[] = [];
      const directories: string[] = [];
      const outcomes: ScopeReapOutcome[] = [];
      const custodian: RunScopeCustodian = {
        open: (runId) => inProcessRunScopeCustodian.open(runId),
        async settle(runId, marker) {
          const pids = readFileSync(ledger, "utf8")
            .trim()
            .split("\n")
            .map((line) => {
              const [pid, cwd] = JSON.parse(line) as [string, string];
              directories.push(cwd);
              return publishedPid(pid, ledger);
            });
          own.push(...(await identify(pids)));
          const outcome = await inProcessRunScopeCustodian.settle(runId, marker);
          outcomes.push(outcome);
          return outcome;
        },
      };
      try {
        const res = await new Orchestrator({
          registry: new Map([["impl", recordingImplementer("impl", [])]]),
          runScopes: custodian,
          reviewers: [recordingReviewer("rev-a", "openai", [])],
        }).run({
          repoRoot: repo,
          prompt: "do it",
          mode: "agent",
          harnesses: ["impl"],
          n: 2,
          tests: [{ program: process.execPath, args: ["-e", gate, dir, ledger], envAllowlist: [] }],
        });
        expect(res.lifecycle).toBe("succeeded");
        expect(res.facts.checks).toBe("passed");
        // Two distinct candidate envelopes plus the winner's fresh verify tree.
        const slots = directories.map((path) => basename(dirname(path)));
        expect(slots).toEqual(
          expect.arrayContaining(["a01", "a02", expect.stringMatching(/^claudexor-verify-/)]),
        );
        expect(new Set(own.map((id) => id.pid)).size).toBe(directories.length);
        expect(outcomes).toHaveLength(1);
        expect(allEnded(own)).toBe(true);
        for (const { pid } of own) {
          expect(outcomes[0]!.ended.map((m) => m.pid)).toContain(pid);
        }
      } finally {
        await endIdentified(own);
      }
    },
    60_000,
  );
});

describe("Orchestrator run scope: cancel, Windows coverage, concurrency (item 8)", () => {
  it("settles the scope exactly once when the run is cancelled mid-flight", async () => {
    const repo = await initRepo();
    const calls: string[] = [];
    const custodian: RunScopeCustodian = {
      open: (runId) => inProcessRunScopeCustodian.open(runId),
      async settle(runId, marker) {
        calls.push("settle");
        return inProcessRunScopeCustodian.settle(runId, marker);
      },
    };
    const controller = new AbortController();
    const impl = recordingImplementer("slow", [], async function* () {
      controller.abort();
      yield;
    });
    const res = await new Orchestrator({
      registry: new Map([["slow", impl]]),
      runScopes: custodian,
    }).run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["slow"],
      n: 1,
      signal: controller.signal,
    });
    expect(res.lifecycle).toBe("cancelled");
    expect(calls).toEqual(["settle"]);
  }, 60_000);

  it("a tree_only (Windows) scope outcome is a disclosure: the succeeded run stays succeeded", async () => {
    const repo = await initRepo();
    const custodian: RunScopeCustodian = {
      open: (runId) => inProcessRunScopeCustodian.open(runId),
      async settle() {
        return {
          coverage: "tree_only",
          census: "unsupported",
          censusFailure: null,
          ended: [],
          survivors: [],
          unreadable: [],
          reusedGroups: [],
          settled: false,
          incomplete: false,
          completeness: "not_provable",
          completenessReason: "no environment census exists on this platform",
          restricted: false,
          durationMs: 0,
        };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["impl", recordingImplementer("impl", [])]]),
      runScopes: custodian,
    }).run({ repoRoot: repo, prompt: "do it", mode: "agent", harnesses: ["impl"], n: 1 });
    expect(res.lifecycle).toBe("succeeded");
    const facts = scopeFacts(repo, res.runDir);
    expect(facts).toMatchObject({ coverage: "tree_only", census: "unsupported", settled: false });
  }, 60_000);

  it.runIf(process.platform !== "win32")(
    "two concurrent runs: the first run's end leaves the second's leftover alive until the second ends",
    async () => {
      const repoA = await initRepo();
      const repoB = await initRepo();
      const ownA: Identity[] = [];
      const ownB: Identity[] = [];
      let releaseB!: () => void;
      const aFinished = new Promise<void>((resolve) => (releaseB = resolve));
      const implA = recordingImplementer("impl-a", [], async function* (spec) {
        await leave(spec, repoA, ownA);
        await until("the second run's helper", () => ownB.length > 0, 30_000);
        yield;
      });
      const implB = recordingImplementer("impl-b", [], async function* (spec) {
        await leave(spec, repoB, ownB);
        await aFinished; // B outlives A on purpose
        yield;
      });
      const runA = new Orchestrator({ registry: new Map([["impl-a", implA]]) }).run({
        repoRoot: repoA,
        prompt: "a",
        mode: "agent",
        harnesses: ["impl-a"],
        n: 1,
      });
      const runB = new Orchestrator({ registry: new Map([["impl-b", implB]]) }).run({
        repoRoot: repoB,
        prompt: "b",
        mode: "agent",
        harnesses: ["impl-b"],
        n: 1,
      });
      try {
        const resA = await runA;
        expect(resA.lifecycle).toBe("succeeded");
        expect(ownA).toHaveLength(1);
        expect(ownB).toHaveLength(1);
        expect(allEnded(ownA)).toBe(true);
        expect(await allAlive(ownB)).toBe(true);
        releaseB();
        const resB = await runB;
        expect(resB.lifecycle).toBe("succeeded");
        expect(allEnded(ownB)).toBe(true);
        expect(scopeFacts(repoA, resA.runDir).ended.map((m) => m.pid)).toEqual([ownA[0]!.pid]);
        expect(scopeFacts(repoB, resB.runDir).ended.map((m) => m.pid)).toEqual([ownB[0]!.pid]);
      } finally {
        releaseB();
        await Promise.allSettled([runA, runB]);
        await endIdentified([...ownA, ...ownB]);
      }
    },
    120_000,
  );
});

describe("Orchestrator run scope: terminal after cleanup (fix round 1 item 3)", () => {
  it("publishes the run terminal only after the scope is settled and its outcome recorded; survivors never change the verdict", async ({
    onTestFinished,
  }) => {
    const authority = new DelegationBudgetAuthority();
    const wait = vi.spyOn(authority, "waitForChildren");
    onTestFinished(() => {
      wait.mockRestore();
    });
    const repo = await initRepo();
    const observed: { terminalAtSettle: boolean; factsAtSettle: boolean }[] = [];
    const atTerminal: Array<RunProcessScopeOutcome | null> = [];
    const custodian: RunScopeCustodian = {
      open: (runId) => inProcessRunScopeCustodian.open(runId),
      async settle(runId, marker) {
        const runDir = join(projectRuntimeDir(repo), "runs", runId);
        const events = existsSync(join(runDir, "events.jsonl"))
          ? readFileSync(join(runDir, "events.jsonl"), "utf8")
          : "";
        observed.push({
          terminalAtSettle: /"type":"run\.(completed|failed|blocked)"/.test(events),
          factsAtSettle: existsSync(join(runDir, "final", "process_scope.yaml")),
        });
        const real = await inProcessRunScopeCustodian.settle(runId, marker);
        // A survivor the cleanup could not end is a DISCLOSURE, not a verdict.
        return { ...real, settled: false, survivors: [{ pid: 424242, startToken: "ps:x" }] };
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["impl", recordingImplementer("impl", [])]]),
      runScopes: custodian,
      delegationBudgetAuthority: authority,
    }).run({
      onEventPersist(event) {
        if (event.type === "run.completed") atTerminal.push(recordAtTerminal(repo, event.run_id));
      },
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
    });
    expect(res.lifecycle).toBe("succeeded");
    expect(wait).not.toHaveBeenCalled();
    expect(observed).toEqual([{ terminalAtSettle: false, factsAtSettle: false }]);
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"run.completed"');
    const facts = scopeFacts(repo, res.runDir);
    expect(atTerminal).toEqual([facts]);
    expect(facts.settled).toBe(false);
    expect(facts.survivors.map((m) => m.pid)).toEqual([424242]);
  }, 60_000);

  it("a refused run (announced, then failed before any launch) still settles its minted marker exactly once", async () => {
    // Every refusal that could precede the announcement happens BEFORE the
    // marker is minted (mode/secret/admission checks), so the reachable
    // property is: a run the engine refuses after announcing — here an
    // unknown harness — ends with one settle and a recorded outcome, never none.
    const repo = await initRepo();
    const calls: string[] = [];
    const custodian: RunScopeCustodian = {
      async open(runId) {
        calls.push("open");
        return inProcessRunScopeCustodian.open(runId);
      },
      async settle(runId, marker) {
        calls.push("settle");
        return inProcessRunScopeCustodian.settle(runId, marker);
      },
    };
    const res = await new Orchestrator({ registry: new Map(), runScopes: custodian }).run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["nope"],
      n: 1,
    });
    expect(res.lifecycle).toBe("failed");
    expect(calls).toEqual(["open", "settle"]);
    expect(existsSync(join(res.runDir, "final", "process_scope.yaml"))).toBe(true);
  }, 60_000);

  it.runIf(process.platform !== "win32")(
    "keeps the first candidate's helper alive through the next serial candidate and ends it at the barrier",
    async () => {
      const repo = await initRepo();
      const own: Identity[] = [];
      let aliveDuringSecond: boolean | null = null;
      let attempts = 0;
      const impl = recordingImplementer("impl", [], async function* (spec) {
        attempts += 1;
        if (attempts === 1) {
          await leave(spec, repo, own);
        } else {
          aliveDuringSecond = own.length === 1 && (await allAlive(own));
        }
        yield;
      });
      try {
        const res = await new Orchestrator({
          registry: new Map([["impl", impl]]),
          runtimeConcurrencyCaps: RuntimeConcurrencyCaps.parse({ max_parallel_candidates: 1 }),
        }).run({
          repoRoot: repo,
          prompt: "do it",
          mode: "agent",
          harnesses: ["impl"],
          n: 2,
        });
        expect(res.lifecycle).toBe("succeeded");
        expect(attempts).toBe(2);
        expect(own).toHaveLength(1);
        expect(aliveDuringSecond).toBe(true);
        expect(allEnded(own)).toBe(true);
        expect(scopeFacts(repo, res.runDir).ended.map((m) => m.pid)).toContain(own[0]!.pid);
      } finally {
        await endIdentified(own);
      }
    },
    90_000,
  );
});

describe("fix round 2: barrier finally and frozen cancellation", () => {
  it("records the scope before the typed failure a delegated child-drain rejection becomes (item 4)", async () => {
    const repo = await initRepo();
    const trace: string[] = [];
    const failures: Array<{ payload: unknown; record: RunProcessScopeOutcome | null }> = [];
    const custodian: RunScopeCustodian = {
      open: (runId) => inProcessRunScopeCustodian.open(runId),
      async settle(runId, marker) {
        const runDir = join(projectRuntimeDir(repo), "runs", runId);
        const events = existsSync(join(runDir, "events.jsonl"))
          ? readFileSync(join(runDir, "events.jsonl"), "utf8")
          : "";
        trace.push(`settle:terminal=${/"type":"run\.(completed|failed|blocked)"/.test(events)}`);
        return inProcessRunScopeCustodian.settle(runId, marker);
      },
    };
    const drainError = Object.assign(new Error("delegated children did not settle"), {
      code: "delegation_child_drain_timeout",
    });
    const authority = {
      hasParent: () => true,
      beginParentClose: () => trace.push("drain-begin"),
      waitForChildren: async () => {
        trace.push("drain-reject");
        throw drainError;
      },
      releaseRun: () => trace.push("released"),
      registerParent: () => {},
    } as unknown as NonNullable<
      ConstructorParameters<typeof Orchestrator>[0]["delegationBudgetAuthority"]
    >;
    const res = await new Orchestrator({
      registry: new Map([["impl", recordingImplementer("impl", [])]]),
      runScopes: custodian,
      delegationBudgetAuthority: authority,
    }).run({
      onEventPersist(event) {
        if (event.type === "run.failed") {
          trace.push(event.type);
          failures.push({ payload: event.payload, record: recordAtTerminal(repo, event.run_id) });
        }
      },
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
    });
    // The drain failure keeps its typed verdict; custody settled BEFORE it was published.
    expect(res.lifecycle).toBe("failed");
    expect(trace).toEqual([
      "drain-begin",
      "drain-reject",
      "settle:terminal=false",
      "run.failed",
      "released",
    ]);
    expect(failures).toMatchObject([
      {
        payload: { phase: "delegation_drain", error: drainError.message },
        record: scopeFacts(repo, res.runDir),
      },
    ]);
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"run.failed"');
    expect(events).toContain("delegation_drain");
  }, 60_000);

  it("the in-process custodian records each marker's opening time and hands it to its settle (round 5: the census skips older processes)", async () => {
    const calls: ScopeReapOptions[] = [];
    const custodian = createInProcessRunScopeCustodian(async (opts) => {
      calls.push(opts);
      return failedScopeOutcome("fake");
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const opened = "2026-08-01T01:02:03.000Z";
      vi.setSystemTime(new Date(opened));
      const { marker } = await custodian.open("run-1");
      vi.setSystemTime(new Date("2026-08-01T02:02:03.000Z"));
      await custodian.settle("run-1", marker);
      expect(calls).toMatchObject([{ marker, scopeStartAt: opened }]);
      // A marker this custodian never opened has no opening time: full census.
      await custodian.settle("run-x", mintRunScopeMarker());
      expect(calls[1]?.scopeStartAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an abort that arrives DURING the settlement barrier does not turn a completed run into cancelled (item 9)", async () => {
    const repo = await initRepo();
    const controller = new AbortController();
    const custodian: RunScopeCustodian = {
      open: (runId) => inProcessRunScopeCustodian.open(runId),
      async settle(runId, marker) {
        controller.abort("host_cancelled"); // the host cancels while cleanup runs
        return inProcessRunScopeCustodian.settle(runId, marker);
      },
    };
    const res = await new Orchestrator({
      registry: new Map([["impl", recordingImplementer("impl", [])]]),
      runScopes: custodian,
    }).run({
      repoRoot: repo,
      prompt: "do it",
      mode: "agent",
      harnesses: ["impl"],
      n: 1,
      signal: controller.signal,
    });
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe("host_cancelled");
    expect(res.lifecycle).toBe("succeeded");
    const events = readFileSync(join(res.runDir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"run.completed"');
    expect(events).not.toContain('"type":"run.failed"');
    // An abort that arrived BEFORE the strategy finished still cancels.
    const early = new AbortController();
    const impl = recordingImplementer("impl2", [], async function* () {
      early.abort("host_cancelled");
      yield;
    });
    const cancelled = await new Orchestrator({
      registry: new Map([["impl2", impl]]),
      runScopes: inProcessRunScopeCustodian,
    }).run({
      repoRoot: await initRepo(),
      prompt: "do it",
      mode: "agent",
      harnesses: ["impl2"],
      n: 1,
      signal: early.signal,
    });
    expect(cancelled.lifecycle).toBe("cancelled");
  }, 90_000);
});
