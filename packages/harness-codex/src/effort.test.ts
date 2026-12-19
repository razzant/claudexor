import { describe, expect, it, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessEvent } from "@claudexor/schema";
import { HarnessRunSpec, effortLevelsForModel } from "@claudexor/schema";
import { resolveEffort } from "@claudexor/core";
import { CODEX_VENDOR_CLI_VERSION, clearCodexEffortCache, createCodexAdapter } from "./index.js";
import { codexExecArgs } from "./index.js";
import { emittedEffort } from "./test-support/effort-args.js";
import {
  codexEffortClampedEvent,
  codexEffortIgnoredEvent,
  codexRunEffortResolution,
  codexSnapshotTrustedForVersion,
} from "./effort-gate.js";
import {
  CODEX_EFFORT_SNAPSHOT,
  CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST,
  codexEffortCacheSize,
  codexEffortCapability,
  codexEffortsForEnv,
  probeCodexEfforts,
  codexEffortResolution,
  codexEffortFor,
  readModelListEfforts,
  unionEffortLevels,
  type CodexEffortCapability,
  type CodexEffortCatalog,
} from "./effort-probe.js";
import { rmSync as __rmSyncReap } from "node:fs";

/** Pass-through spawn recorder: the real children the probe started. */
const spawned = vi.hoisted(() => [] as ChildProcess[]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: ((...args: Parameters<typeof actual.spawn>) => {
      const child = actual.spawn(...args);
      spawned.push(child);
      return child;
    }) as typeof actual.spawn,
  };
});
import { afterAll as __afterAllReap } from "vitest";

// W-h: reap every temp dir this suite creates so the gate stops leaking tmpdirs.
const __reapDirs: string[] = [];
function reapMk(...args: Parameters<typeof mkdtempSync>): string {
  const dir = mkdtempSync(...args);
  __reapDirs.push(dir);
  return dir;
}
__afterAllReap(() => {
  for (const dir of __reapDirs.splice(0)) __rmSyncReap(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

// These cache tests inject the model/list transport; give the synthetic program
// a known identity too. Real program changes are covered by program-observation tests.
vi.mock("@claudexor/core", async (original) => ({
  ...(await original<typeof import("@claudexor/core")>()),
  observeHarnessProgram: vi.fn(async (_program, _env, bin) => ({
    selection: null,
    program: { path: bin ?? "/fixture/codex", version: "1.0.0" },
    key: `${bin ?? "codex"}:1.0.0`,
  })),
}));

const base = {
  access: "workspace_write" as const,
  model_hint: null,
  effort_hint: null,
  external_context_policy: "auto" as const,
  prompt: "hello",
  instructions: undefined,
  attachments: [],
  browser: null,
} satisfies Parameters<typeof codexExecArgs>[0];

describe("codex effort is resolved per MODEL, not per harness", () => {
  it.each([
    ["gpt-5.6-sol", "ultra", "ultra", null],
    ["gpt-5.6-sol", "max", "max", null],
    ["gpt-5.4", "ultra", "xhigh", null],
    ["gpt-5.4", "ultra", "xhigh", "s1"],
    ["gpt-5.6-luna", "max", "max", null],
    ["gpt-5.5", "max", "xhigh", null],
    ["gpt-brand-new", "ultra", "ultra", null],
    ["gpt-5.4", null, null, null],
  ] as const)(
    "exec resolves %s with %s to %s (resume %s)",
    (model_hint, effort_hint, expected, resume_session_id) => {
      const args = codexExecArgs({ ...base, model_hint, effort_hint, resume_session_id });
      if (resume_session_id)
        expect(args.slice(0, 3)).toEqual(["exec", "resume", resume_session_id]);
      expect(emittedEffort(args)).toBe(expected);
    },
  );

  it("names the advertised gpt-5.4 ladder when rejecting hyperdrive and accepts ultra on Sol", () => {
    const advertised = effortLevelsForModel(
      {
        effort_levels: unionEffortLevels(CODEX_EFFORT_SNAPSHOT.models),
        model_effort_levels: CODEX_EFFORT_SNAPSHOT.models,
      },
      "gpt-5.4",
    );
    expect([...advertised]).toEqual(["low", "medium", "high", "xhigh"]);
    const onSol = effortLevelsForModel(
      {
        effort_levels: unionEffortLevels(CODEX_EFFORT_SNAPSHOT.models),
        model_effort_levels: CODEX_EFFORT_SNAPSHOT.models,
      },
      "gpt-5.6-sol",
    );
    expect(resolveEffort("ultra", onSol)).toMatchObject({
      status: "ok",
      effort: "ultra",
      clamped: false,
    });
    const refusal = resolveEffort("hyperdrive", advertised);
    expect(refusal.status).toBe("rejected");
    if (refusal.status !== "rejected") throw new Error("expected a rejection");
    expect(refusal.message).toContain("(advertised: low, medium, high, xhigh)");
  });

  it("passes a level this repo has never heard of straight through when the model advertises it", () => {
    // A future codex release adding a level must work with NO change here.
    const future: CodexEffortCatalog = {
      models: { "gpt-9": { levels: ["low", "high", "hyperdrive"], default: "high" } },
      defaultModel: "gpt-9",
    };
    const args = codexExecArgs(
      { ...base, model_hint: "gpt-9", effort_hint: "hyperdrive" },
      { effortCatalog: future },
    );
    expect(emittedEffort(args)).toBe("hyperdrive");
  });
});

describe("codex effort probe degrades gracefully", () => {
  it("returns null instead of throwing when the binary does not exist", async () => {
    expect(await probeCodexEfforts("claudexor-no-such-codex-binary")).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "returns null when the app-server never answers, bounded by the timeout",
    async () => {
      // A silent child reads stdin, never writes and never exits, so only the
      // probe's own timer can end it (`sleep app-server --stdio` exits at once
      // and never reached that timer, #386).
      const dir = reapMk(join(tmpdir(), "claudexor-codex-silent-"));
      const bin = join(dir, "codex");
      writeFileSync(bin, "#!/bin/sh\nexec /bin/cat >/dev/null\n");
      chmodSync(bin, 0o755);
      let guard: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        probeCodexEfforts(bin, { timeoutMs: 250 }),
        new Promise<string>((resolve) => {
          guard = setTimeout(() => resolve("the probe did not settle within 5 s"), 5_000);
        }),
      ]);
      clearTimeout(guard);
      const child = spawned.find((candidate) => candidate.spawnfile === bin);
      const ended = () => child?.exitCode !== null || child?.signalCode !== null;
      try {
        expect(outcome).toBeNull();
        expect(child?.killed).toBe(true);
        await vi.waitFor(() => expect(child?.signalCode).toBe("SIGKILL"), { timeout: 2_000 });
      } finally {
        // A child the probe did not end is stopped here and its exit awaited,
        // so a failing run never leaves it alive past the test or its fixture.
        if (child && !ended()) {
          const exited = new Promise((resolve) => child.once("exit", resolve));
          child.kill("SIGKILL");
          let bound: NodeJS.Timeout | undefined;
          await Promise.race([
            exited,
            new Promise((resolve) => (bound = setTimeout(resolve, 5_000))),
          ]);
          clearTimeout(bound);
          if (!ended()) throw new Error(`silent child ${child.pid} still running after SIGKILL`);
        }
      }
    },
  );

  it("degrades to null without an uncaught error when the child exits after its greeting", async () => {
    // Reply and exit immediately. Whether a follow-up write actually sees EPIPE
    // depends on scheduling, so exercise the race repeatedly with a real child.
    const dir = reapMk(join(tmpdir(), "claudexor-codex-dies-"));
    const bin = join(dir, "codex");
    writeFileSync(bin, '#!/bin/sh\nprintf \'{"jsonrpc":"2.0","id":1,"result":{}}\\n\'\nexit 0\n');
    chmodSync(bin, 0o755);

    const escaped: unknown[] = [];
    const collect = (error: unknown): void => void escaped.push(error);
    process.on("uncaughtException", collect);
    try {
      for (let round = 0; round < 3; round++) {
        const before = spawned.length;
        expect(await probeCodexEfforts(bin, { timeoutMs: 5000 })).toBeNull();
        if (process.platform !== "win32") {
          const attempts = spawned.slice(before).filter((child) => child.spawnfile === bin);
          expect(attempts).toHaveLength(1);
          expect(attempts[0]?.pid).toBeGreaterThan(0);
        }
      }
      // The EPIPE surfaces a tick after the write, so let the loop turn over
      // before judging: settling first and crashing second is the whole bug.
      await new Promise((resolve) => setTimeout(resolve, 250));
    } finally {
      process.off("uncaughtException", collect);
    }
    expect(escaped).toEqual([]);
  }, 30_000);

  it("keeps the live catalog when the app-server answers and exits IMMEDIATELY", async () => {
    // The regression: the probe settled on the child's `exit`, which fires when
    // the process is reaped and can beat the buffered stdout reaching the `data`
    // handler. A well-behaved app-server that answers `model/list` and exits at
    // once was then recorded as a FAILED probe, silently degrading a good live
    // catalog to the recorded snapshot. `close` waits for the stdio streams.
    const dir = reapMk(join(tmpdir(), "claudexor-codex-fast-"));
    const bin = join(dir, "codex");
    const answer =
      '{"jsonrpc":"2.0","id":2,"result":{"data":[' +
      '{"id":"gpt-9","defaultReasoningEffort":"high",' +
      '"supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"high"}]}' +
      "]}}";
    // The stub accepts the handshake, hands the `model/list` answer to a writer
    // that INHERITS its stdout, and exits at once. `exit` therefore fires with the
    // answer still in flight — the hazard in its deterministic form.
    //
    // `exec 3<&0` first: POSIX sh points a background job's stdin at /dev/null,
    // which would drop the pipe's READ end the moment the parent exits and EPIPE
    // our follow-up frames, settling the probe through the stdin error path
    // instead. Holding a dup on fd 3 keeps this a pure exit-vs-output test; the
    // EPIPE shape has its own case above.
    writeFileSync(
      bin,
      `#!/bin/sh\nexec 3<&0\nprintf '{"jsonrpc":"2.0","id":1,"result":{}}\\n'\n` +
        `( sleep 0.3; printf '${answer}\\n' ) &\nexit 0\n`,
    );
    chmodSync(bin, 0o755);

    for (let round = 0; round < 3; round += 1) {
      const probed = await probeCodexEfforts(bin, { timeoutMs: 5_000 });
      expect(probed).not.toBeNull();
      expect(probed?.models["gpt-9"]?.levels).toEqual(["low", "high"]);
      expect(probed?.models["gpt-9"]?.default).toBe("high");
    }
  }, 30_000);

  it("the snapshot matches every visible model in the pinned CLI capture and keeps historical coverage", () => {
    const capture = JSON.parse(
      readFileSync(new URL("../fixtures/models-0.162.1.json", import.meta.url), "utf8"),
    ) as { data: Array<{ id: string; hidden?: boolean }> };
    const recorded = readModelListEfforts(capture.data);
    expect(recorded).not.toBeNull();
    expect(Object.keys(recorded!.models).sort()).toEqual(
      capture.data
        .filter((model) => !model.hidden)
        .map((model) => model.id)
        .sort(),
    );
    expect(CODEX_EFFORT_SNAPSHOT.defaultModel).toBe(recorded!.defaultModel);
    expect(CODEX_EFFORT_SNAPSHOT.models).toMatchObject(recorded!.models);
    // A model absent from this account's new capture retains its prior ladder.
    expect(CODEX_EFFORT_SNAPSHOT.models["gpt-5.2"]).toEqual({
      levels: ["low", "medium", "high", "xhigh"],
      default: "medium",
    });
    expect(unionEffortLevels(CODEX_EFFORT_SNAPSHOT.models)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
  });
});

describe("the effort probe is cached, not re-spawned per call", () => {
  /** Adapter wired to a stub vendor so discovery runs without a real codex. */
  function stubAdapter(probeEfforts: () => Promise<CodexEffortCatalog | null>, nowMs = () => 0) {
    let calls = 0;
    const adapter = createCodexAdapter({
      detectVersion: async () => "codex-cli 0.156.1",
      probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
      hasApiKey: () => false,
      probeEfforts: async () => {
        calls += 1;
        return await probeEfforts();
      },
      nowMs,
    });
    return { adapter, calls: () => calls };
  }

  it("probes once and serves later discoveries from the TTL cache", async () => {
    clearCodexEffortCache();
    const { adapter, calls } = stubAdapter(async () => ({
      models: { "gpt-9": { levels: ["low", "high"], default: "high" } },
      defaultModel: "gpt-9",
    }));
    const first = await adapter.discover();
    const second = await adapter.discover();
    expect(calls()).toBe(1);
    expect(first.capabilities.effort_levels).toEqual(["low", "high"]);
    expect(second.capabilities.model_effort_levels["gpt-9"]?.levels).toEqual(["low", "high"]);
    clearCodexEffortCache();
  });

  it("falls back to the snapshot WITHOUT failing discovery when the probe cannot answer", async () => {
    clearCodexEffortCache();
    const { adapter } = stubAdapter(async () => null);
    const manifest = await adapter.discover();
    // The run is fully usable: real ladders, and a stamp that says the snapshot
    // answered rather than the installed CLI, so the freshness gate can warn.
    expect(manifest.capabilities.model_effort_levels["gpt-5.6-sol"]?.levels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
    expect(manifest.capabilities.effort_levels_verified_against).toBe("0.162.1");
    expect(manifest.capabilities.known_models_verified_against).toBe(CODEX_VENDOR_CLI_VERSION);
    expect(manifest.capabilities.known_models).toEqual(
      expect.arrayContaining(Object.keys(CODEX_EFFORT_SNAPSHOT.models)),
    );
    clearCodexEffortCache();
  });

  it("stamps the INSTALLED version when the live probe answered", async () => {
    clearCodexEffortCache();
    const { adapter } = stubAdapter(async () => CODEX_EFFORT_SNAPSHOT);
    const manifest = await adapter.discover();
    expect(manifest.capabilities.effort_levels_verified_against).toBe("codex-cli 0.156.1");
    clearCodexEffortCache();
  });
});

describe("the effort cache is keyed by the codex IDENTITY, not just the binary", () => {
  /** Two accounts, one binary — exactly the credential-profile / api-key shape. */
  const CATALOGS: Record<string, CodexEffortCatalog> = {
    "/tmp/claudexor-profile-a": {
      models: { "gpt-9": { levels: ["low", "high"], default: "high" } },
      defaultModel: "gpt-9",
    },
    "/tmp/claudexor-profile-b": {
      models: { "gpt-9": { levels: ["low", "medium", "high", "ultra"], default: "low" } },
      defaultModel: "gpt-9",
    },
  };

  function envProbe() {
    const homes: Array<string | undefined> = [];
    const probeEfforts = async (_bin: string, env?: NodeJS.ProcessEnv) => {
      homes.push(env?.["CODEX_HOME"]);
      return CATALOGS[env?.["CODEX_HOME"] ?? ""] ?? null;
    };
    return { deps: { probeEfforts, nowMs: () => 0 }, homes };
  }

  it("keeps an independent cache entry per home, so neither profile evicts the other", async () => {
    clearCodexEffortCache();
    const { deps, homes } = envProbe();
    for (let round = 0; round < 2; round++) {
      const a = await codexEffortsForEnv(deps, { CODEX_HOME: "/tmp/claudexor-profile-a" });
      const b = await codexEffortsForEnv(deps, { CODEX_HOME: "/tmp/claudexor-profile-b" });
      expect(homes).toEqual(["/tmp/claudexor-profile-a", "/tmp/claudexor-profile-b"]);
      expect(a.catalog.models["gpt-9"]?.levels).toEqual(["low", "high"]);
      expect(b.catalog.models["gpt-9"]?.levels).toEqual(["low", "medium", "high", "ultra"]);
    }
    clearCodexEffortCache();
  });

  it("a home with no live answer falls back to the snapshot without poisoning another home", async () => {
    clearCodexEffortCache();
    const { deps } = envProbe();
    const unknown = await codexEffortsForEnv(deps, { CODEX_HOME: "/tmp/claudexor-profile-none" });
    expect(unknown.live).toBe(false);
    expect(unknown.catalog).toBe(CODEX_EFFORT_SNAPSHOT);
    const a = await codexEffortsForEnv(deps, { CODEX_HOME: "/tmp/claudexor-profile-a" });
    expect(a.live).toBe(true);
    expect(a.catalog.models["gpt-9"]?.levels).toEqual(["low", "high"]);
    clearCodexEffortCache();
  });

  it("stays bounded across repeated EPHEMERAL homes instead of leaking one entry per run", async () => {
    // The leak: an API-key route mints a fresh `mkdtemp` CODEX_HOME per run, so
    // every run inserts a key nothing will ever read again. Expiry cannot collect
    // them (it is only consulted on a later read of the SAME key), so in a
    // long-lived daemon the map grew for the life of the process.
    clearCodexEffortCache();
    const probe = async (): Promise<CodexEffortCatalog> => ({
      models: { "gpt-9": { levels: ["low", "high"], default: "high" } },
      defaultModel: "gpt-9",
    });
    // A FROZEN clock: nothing can expire, so only the entry cap can bound this.
    // Without it the map would hold all 500 keys.
    for (let run = 0; run < 500; run += 1) {
      await codexEffortCapability(probe, () => 0, "/fixture/codex", {
        CODEX_HOME: `/tmp/claudexor-ephemeral-${run}`,
      });
    }
    expect(codexEffortCacheSize()).toBeLessThanOrEqual(64);
    clearCodexEffortCache();
    expect(codexEffortCacheSize()).toBe(0);
  });

  it("still serves a stable home from cache while ephemeral homes churn past it", async () => {
    clearCodexEffortCache();
    let calls = 0;
    const probe = async (): Promise<CodexEffortCatalog> => {
      calls += 1;
      return {
        models: { "gpt-9": { levels: ["low", "high"], default: "high" } },
        defaultModel: null,
      };
    };
    const stable = { CODEX_HOME: "/tmp/claudexor-native-home" };
    await codexEffortCapability(probe, () => 0, "/fixture/codex", stable);
    expect(calls).toBe(1);
    // Well inside the cap: the stable entry must survive ordinary churn.
    for (let run = 0; run < 10; run += 1) {
      await codexEffortCapability(probe, () => 0, "/fixture/codex", {
        CODEX_HOME: `/tmp/claudexor-ephemeral-churn-${run}`,
      });
    }
    await codexEffortCapability(probe, () => 0, "/fixture/codex", stable);
    expect(calls).toBe(11); // 1 stable + 10 ephemeral; the stable read was cached.
    clearCodexEffortCache();
  });
});

describe("a malformed model/list is a FAILED probe, not a narrowed ladder", () => {
  /** One `model/list` payload; `fallback` omitted = no `defaultReasoningEffort` key. */
  const entry = (levels: unknown[], ...fallback: unknown[]) => [
    {
      id: "gpt-9",
      ...(fallback.length > 0 ? { defaultReasoningEffort: fallback[0] } : {}),
      supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
    },
  ];

  it("accepts a well-formed payload, including a level the rank table never heard of", () => {
    expect(readModelListEfforts(entry(["low", "high", "hyperdrive"], "low"))).toEqual({
      models: { "gpt-9": { levels: ["low", "high", "hyperdrive"], default: "low" } },
      defaultModel: null,
    });
  });

  it("refuses a level with invalid characters instead of publishing it as live", () => {
    // `HIGH!` passes "non-empty string" but fails the EffortHint contract, so it
    // would later blow up HarnessManifest.parse — breaking discovery rather than
    // degrading it. Returning null degrades to the snapshot, as promised.
    expect(readModelListEfforts(entry(["low", "HIGH!"]))).toBeNull();
    expect(readModelListEfforts(entry(["low", "very high"]))).toBeNull();
    expect(readModelListEfforts(entry(["low", "-low"]))).toBeNull();
  });

  it("refuses an over-long level rather than truncating or dropping it", () => {
    expect(readModelListEfforts(entry(["low", "x".repeat(33)]))).toBeNull();
    // One character under the bound is a legitimate (if odd) vendor level.
    expect(readModelListEfforts(entry(["low", "x".repeat(32)]))?.models["gpt-9"]?.levels).toEqual([
      "low",
      "x".repeat(32),
    ]);
  });

  it("refuses a malformed DEFAULT even when every level is fine", () => {
    expect(readModelListEfforts(entry(["low", "high"], "HIGH!"))).toBeNull();
    expect(readModelListEfforts(entry(["low", "high"], 3))).toBeNull();
    // An ABSENT default is ordinary vendor output, not malformed.
    expect(readModelListEfforts(entry(["low", "high"]))).toEqual({
      models: { "gpt-9": { levels: ["low", "high"], default: null } },
      defaultModel: null,
    });
    expect(readModelListEfforts(entry(["low", "high"], ""))?.models["gpt-9"]?.default).toBeNull();
  });

  it("discards the WHOLE catalog when one model is malformed — no half-live ladder", () => {
    const payload = [
      { id: "gpt-8", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { id: "gpt-9", supportedReasoningEfforts: [{ reasoningEffort: "ULTRA" }] },
    ];
    expect(readModelListEfforts(payload)).toBeNull();
  });

  it("keeps explicit empty effort arrays distinct from absent metadata", () => {
    const payload = [
      { id: "gpt-8" },
      { id: "", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { id: "gpt-9", supportedReasoningEfforts: [] },
      { id: "gpt-7", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ];
    expect(readModelListEfforts(payload)).toEqual({
      models: {
        "gpt-7": { levels: ["high"], default: null },
        "gpt-9": { levels: [], default: null },
      },
      defaultModel: null,
      unverifiedModels: ["gpt-8"],
    });
    expect(
      readModelListEfforts([
        { id: "partial", supportedReasoningEfforts: [{}, { reasoningEffort: "high" }] },
      ]),
    ).toBeNull();
  });

  it("records the vendor's default model from `isDefault: true`, and only from a literal true", () => {
    const payload = [
      { id: "gpt-8", isDefault: "yes", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { id: "gpt-9", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ];
    expect(readModelListEfforts(payload)?.defaultModel).toBe("gpt-9");
    // No entry flagged: the default is honestly unknown, never guessed.
    expect(
      readModelListEfforts([
        { id: "gpt-8", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      ])?.defaultModel,
    ).toBeNull();
  });

  it("keeps the default model's IDENTITY even when it advertises no effort surface", () => {
    // Two separate facts: a model with no effort surface contributes no ladder,
    // but `isDefault` is model identity — losing it with the (nonexistent)
    // ladder sent hint-less runs back to the harness-wide union.
    const flaggedNoSurface = readModelListEfforts([
      { id: "gpt-plain", isDefault: true },
      { id: "gpt-9", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ]);
    expect(flaggedNoSurface).toEqual({
      models: { "gpt-9": { levels: ["high"], default: null } },
      defaultModel: "gpt-plain",
      unverifiedModels: ["gpt-plain"],
    });
    // Same with an explicitly EMPTY advertised list.
    expect(
      readModelListEfforts([
        { id: "gpt-plain", isDefault: true, supportedReasoningEfforts: [] },
        { id: "gpt-9", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
      ])?.defaultModel,
    ).toBe("gpt-plain");
  });

  it("returns null for a non-array payload and for an all-empty one", () => {
    expect(readModelListEfforts(undefined)).toBeNull();
    expect(readModelListEfforts({ data: [] })).toBeNull();
    expect(readModelListEfforts([])).toBeNull();
  });
});

describe("the harness ladder is the positional MERGE of the vendor's own per-model orders", () => {
  it("merges subset lists into the longest vendor ladder (the real catalog shape)", () => {
    const capability: CodexEffortCapability = {
      "gpt-mid": { levels: ["low", "medium", "high", "xhigh"], default: "medium" },
      "gpt-top": { levels: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" },
      "gpt-small": { levels: ["low", "medium"], default: "low" },
    };
    expect(unionEffortLevels(capability)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultra",
    ]);
  });

  it("a new vendor level ('hyper') sorts by its vendor POSITION and hosts clamps there", () => {
    // The generalization proof end to end: nothing in this repo knows `hyper`,
    // yet it merges between xhigh and max because that is where the vendor put
    // it — and a model that lacks it clamps a `hyper` request onto its own
    // ceiling along that merged order.
    const capability: CodexEffortCapability = {
      "gpt-hyper": { levels: ["low", "medium", "high", "xhigh", "hyper", "max"], default: "low" },
      "gpt-plain": { levels: ["low", "medium", "high", "xhigh"], default: "medium" },
    };
    const catalog: CodexEffortCatalog = { models: capability, defaultModel: "gpt-hyper" };
    expect(unionEffortLevels(capability)).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "hyper",
      "max",
    ]);
    expect(
      emittedEffort(
        codexExecArgs(
          { ...base, model_hint: "gpt-hyper", effort_hint: "hyper" },
          { effortCatalog: catalog },
        ),
      ),
    ).toBe("hyper");
    expect(
      emittedEffort(
        codexExecArgs(
          { ...base, model_hint: "gpt-plain", effort_hint: "hyper" },
          { effortCatalog: catalog },
        ),
      ),
    ).toBe("xhigh");
  });

  it("REFUSES cross-model clamping when two vendor orders genuinely contradict each other", () => {
    // No vendor does this today. If one ever does, there is no honest merged
    // rank for the pair — so an unadvertised level sends NO flag (disclosed
    // upstream) instead of clamping along an order this repo would have had to
    // invent. Advertised levels still pass through verbatim.
    const catalog: CodexEffortCatalog = {
      models: {
        "gpt-a": { levels: ["low", "high"], default: "low" },
        "gpt-b": { levels: ["high", "low"], default: "high" },
      },
      defaultModel: "gpt-a",
    };
    for (const word of ["none", "medium", "high"]) {
      const expected = word === "high" ? "high" : null;
      const decision = codexEffortResolution(catalog, "gpt-a", word);
      expect(decision.resolution).toMatchObject({
        submitted: expected,
        resolution: expected === null ? "rejected" : "exact",
      });
      expect(codexEffortFor(catalog, "gpt-a", word)).toBe(expected);
      expect(
        emittedEffort(
          codexExecArgs(
            { ...base, model_hint: "gpt-a", effort_hint: word },
            { effortCatalog: catalog },
          ),
        ),
      ).toBe(expected);
    }
  });
});

describe("a hint-less run is held to the DEFAULT model's ladder, not the union", () => {
  /** Default model stops at xhigh; a sibling advertises max/ultra. */
  const catalog: CodexEffortCatalog = {
    models: {
      "gpt-def": { levels: ["low", "medium", "high", "xhigh"], default: "medium" },
      "gpt-sib": { levels: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" },
    },
    defaultModel: "gpt-def",
  };

  it("clamps a sibling-only level onto the default model's real ceiling with no model hint", () => {
    // The bug this pins: a null hint used to validate against the harness-wide
    // union, so `ultra` was sent while codex actually ran its default model —
    // which rejects it. The default model's ladder is the honest authority.
    const args = codexExecArgs(
      { ...base, model_hint: null, effort_hint: "ultra" },
      {
        effortCatalog: catalog,
      },
    );
    expect(emittedEffort(args)).toBe("xhigh");
  });

  it("omits a flag for an unplaceable level when the model hint is absent", () => {
    const args = codexExecArgs(
      { ...base, model_hint: null, effort_hint: "hyperdrive" },
      {
        effortCatalog: catalog,
      },
    );
    expect(emittedEffort(args)).toBeNull();
  });

  it.each([
    ["missing", "unverifiable"],
    ["empty", "omitted"],
  ] as const)(
    "prepares no flag when the default model has %s effort metadata",
    async (metadata, expected) => {
      const observed: CodexEffortCatalog = {
        models: { "gpt-sib": catalog.models["gpt-sib"]! },
        defaultModel: "gpt-plain",
      };
      if (metadata === "empty") observed.models["gpt-plain"] = { levels: [], default: null };
      const spec = { ...base, session_id: "s1", effort_hint: "ultra" };
      expect(emittedEffort(codexExecArgs(spec, { effortCatalog: observed }))).toBeNull();
      const disclosed = codexEffortIgnoredEvent(observed, spec);
      expect(disclosed?.payload?.["ignored_settings"]).toEqual([
        expect.stringContaining("effort=ultra"),
      ]);
      expect(disclosed?.text).toContain("gpt-plain");
      clearCodexEffortCache();
      const run = await codexRunEffortResolution(spec, {
        nowMs: () => 0,
        probeEfforts: async () => observed,
        detectVersion: async () => null,
      });
      expect(run.resolution).toMatchObject({ submitted: null, resolution: expected });
      expect(run.event?.effort_resolution).toMatchObject({ submitted: null, resolution: expected });
      expect(run.event?.payload?.["ignored_settings"]).toEqual([
        expect.stringContaining("effort=ultra"),
      ]);
      clearCodexEffortCache();
    },
  );

  it("keeps the union fallback only when the catalog recorded NO default model", () => {
    const unknownDefault: CodexEffortCatalog = { models: catalog.models, defaultModel: null };
    const args = codexExecArgs(
      { ...base, model_hint: null, effort_hint: "ultra" },
      {
        effortCatalog: unknownDefault,
      },
    );
    expect(emittedEffort(args)).toBe("ultra");
  });
});

async function captureEffortRun(
  model_hint: string | null,
  effort_hint: string,
  catalog: CodexEffortCatalog | null,
  installedVersion: string | null,
) {
  clearCodexEffortCache();
  const detectVersion = vi.fn(async () => installedVersion);
  const probeEfforts = vi.fn(async () => catalog);
  const calls: string[][] = [];
  const adapter = createCodexAdapter({
    detectVersion,
    probeEfforts,
    probeLogin: async () => ({ authed: true, method: "chatgpt", probeError: null }),
    hasApiKey: () => false,
    runCliHarness: async function* (options): AsyncGenerator<HarnessEvent> {
      calls.push(options.args);
      yield {
        type: "completed",
        session_id: options.spec.session_id,
        ts: "2026-01-01T00:00:00.000Z",
      };
    },
  });
  const spec = HarnessRunSpec.parse({
    session_id: "codex-effort-run",
    intent: "implement",
    prompt: "do it",
    cwd: "/repo",
    model_hint,
    effort_hint,
    auth_preference: "auto",
  });
  const events: HarnessEvent[] = [];
  try {
    for await (const ev of adapter.run(spec)) events.push(ev);
    expect(probeEfforts).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    return {
      args: calls[0]!,
      events,
      detectVersion,
      disclosures: events.filter((e) => Array.isArray(e.payload?.["ignored_settings"])),
    };
  } finally {
    clearCodexEffortCache();
  }
}

describe("the snapshot fallback drives arg emission ONLY on the version it was captured from (INV-105)", () => {
  it("snapshot trust is exact-version, and an unknown/unparseable version never vouches", () => {
    expect(codexSnapshotTrustedForVersion("0.162.1")).toBe(true);
    expect(codexSnapshotTrustedForVersion("codex-cli 0.162.1")).toBe(true);
    expect(codexSnapshotTrustedForVersion("codex-cli 0.156.1")).toBe(false);
    expect(codexSnapshotTrustedForVersion("codex-cli 0.98.0")).toBe(false);
    // A LONGER dotted token is a different version, not a prefix match.
    expect(codexSnapshotTrustedForVersion("0.156.1.1")).toBe(false);
    expect(codexSnapshotTrustedForVersion("0.156.10")).toBe(false);
    expect(codexSnapshotTrustedForVersion("0.162.1.1")).toBe(false);
    expect(codexSnapshotTrustedForVersion("0.162.10")).toBe(false);
    // A pre-release or build of the same triple is another binary, not the stamp.
    expect(
      codexSnapshotTrustedForVersion(`codex-cli ${CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST}-rc.1`),
    ).toBe(false);
    expect(
      codexSnapshotTrustedForVersion(`${CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST}+different`),
    ).toBe(false);
    expect(codexSnapshotTrustedForVersion(null)).toBe(false);
    expect(codexSnapshotTrustedForVersion("codex (version unknown)")).toBe(false);
  });

  it.each(["codex-cli 0.98.0", `codex-cli ${CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST}-rc.1`])(
    "discloses a dropped effort after a failed probe on %s",
    async (version) => {
      const { args, disclosures } = await captureEffortRun("gpt-5.6-sol", "ultra", null, version);
      expect(emittedEffort(args)).toBeNull();
      expect(disclosures).toHaveLength(1);
      const ignored = disclosures[0]?.payload?.["ignored_settings"];
      expect(ignored).toEqual([expect.stringContaining("effort=ultra")]);
      expect(ignored).toEqual([expect.stringContaining(CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST)]);
    },
  );

  it.each(["ultra", "max"])(
    "keeps %s after a failed probe on the exact snapshot version",
    async (effort) => {
      const { args, disclosures, events } = await captureEffortRun(
        "gpt-5.6-sol",
        effort,
        null,
        `codex-cli ${CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST}`,
      );
      expect(emittedEffort(args)).toBe(effort);
      expect(events[0]?.effort_resolution?.source).toBe("versioned_snapshot");
      expect(disclosures).toEqual([]);
    },
  );

  it.each(["codex-cli 9.9.9", null])(
    "uses a live probe without a separate version gate (%s)",
    async (version) => {
      for (const effort of ["high", "hyperdrive"]) {
        const live = {
          models: {
            "gpt-9": {
              levels: effort === "high" ? ["low", "high"] : ["low", "high", "hyperdrive"],
              default: "high",
            },
          },
          defaultModel: "gpt-9",
        };
        const { args, events, detectVersion, disclosures } = await captureEffortRun(
          "gpt-9",
          effort,
          live,
          version,
        );
        expect(detectVersion).not.toHaveBeenCalled();
        expect(events[0]?.effort_resolution).toMatchObject({
          source: "live_probe",
          resolution: "exact",
          submitted: effort,
        });
        expect(emittedEffort(args)).toBe(effort);
        expect(disclosures).toEqual([]);
      }
    },
  );

  it.each(["codex-cli 0.98.0", null, `codex-cli ${CODEX_EFFORT_SNAPSHOT_VERIFIED_AGAINST}`])(
    "checks the version of the probed profile before trusting a snapshot (%s)",
    async (version) => {
      clearCodexEffortCache();
      const home = "/tmp/claudexor-profile-gate";
      const probes: unknown[] = [];
      const versions: unknown[] = [];
      const result = await codexRunEffortResolution(
        { session_id: "s-profile", model_hint: "gpt-5.6-sol", effort_hint: "ultra" },
        {
          nowMs: () => 0,
          probeEfforts: async (_bin, env) => {
            probes.push(env?.CODEX_HOME);
            return null;
          },
          detectVersion: async (_signal, env) => {
            versions.push(env?.CODEX_HOME);
            return version;
          },
        },
        { CODEX_HOME: home },
      );
      expect(probes).toEqual([home]);
      expect(versions).toEqual([home]);
      if (version === "codex-cli 0.162.1") {
        expect(result.catalog).toEqual(CODEX_EFFORT_SNAPSHOT);
        expect(result.disclosure).toBeNull();
      } else {
        expect(result.catalog).toEqual({ models: {}, defaultModel: null });
        expect(result.disclosure?.payload?.["ignored_settings"]).toEqual([
          expect.stringContaining("effort=ultra"),
        ]);
      }
      clearCodexEffortCache();
    },
  );
});

describe("an effort the run CLAMPED is disclosed too (INV-105) — a moved level is a changed setting", () => {
  /** The B2 shape: the routed model stops at xhigh while a sibling advertises
   * ultra, so `ultra` clamps to `xhigh` inside the merged vendor order — which
   * used to happen with zero disclosure. */
  const catalog: CodexEffortCatalog = {
    models: {
      "gpt-cap": { levels: ["low", "medium", "high", "xhigh"], default: "medium" },
      "gpt-top": { levels: ["low", "medium", "high", "xhigh", "max", "ultra"], default: "low" },
    },
    defaultModel: "gpt-cap",
  };

  it.each([
    { model_hint: "gpt-cap", exact: "xhigh", observed: catalog },
    {
      model_hint: "gpt-9",
      exact: "high",
      observed: {
        models: { "gpt-9": { levels: ["low", "high"], default: "high" } },
        defaultModel: "gpt-9",
      },
    },
  ])("separates ignored and clamped levels on $model_hint", ({ observed, model_hint, exact }) => {
    const spec = { session_id: "s1", model_hint };
    for (const effort_hint of [exact, null]) {
      const input = { ...spec, effort_hint };
      expect(codexEffortClampedEvent(observed, input)).toBeNull();
      expect(codexEffortIgnoredEvent(observed, input)).toBeNull();
    }
    const unsupported = { ...spec, effort_hint: "hyperdrive" };
    expect(codexEffortClampedEvent(observed, unsupported)).toBeNull();
    const ignored = codexEffortIgnoredEvent(observed, unsupported);
    expect(ignored?.type).toBe("status");
    expect(ignored?.payload?.["ignored_settings"]).toEqual([
      expect.stringContaining("effort=hyperdrive"),
    ]);
  });

  it.each(["gpt-cap", null])(
    "names the deciding model and sends its clamped flag (hint %s)",
    async (model) => {
      const { args, disclosures } = await captureEffortRun(
        model,
        "ultra",
        catalog,
        "codex-cli 0.156.1",
      );
      expect(disclosures).toHaveLength(1);
      const [clamp] = disclosures;
      expect(clamp?.type).toBe("status");
      expect(clamp?.text).toContain("clamped");
      expect(clamp?.text).toContain("gpt-cap");
      expect(clamp?.text).toContain("xhigh");
      expect(clamp?.payload?.["ignored_settings"]).toEqual([
        expect.stringContaining("effort=ultra"),
      ]);
      expect(clamp?.payload?.["ignored_settings"]).toEqual([expect.stringContaining("xhigh")]);
      expect(emittedEffort(args)).toBe("xhigh");
      const direct = codexExecArgs(
        { ...base, model_hint: model, effort_hint: "ultra" },
        { effortCatalog: catalog },
      );
      expect(emittedEffort(direct)).toBe("xhigh");
    },
  );
});

it("describes effort preparation without claiming a dispatch or observed vendor use", () => {
  const catalog = {
    models: {
      fixture: { levels: ["low", "high"], default: "low" },
      sibling: { levels: ["low", "medium", "high"], default: "low" },
    },
    defaultModel: "fixture",
  };
  const spec = { session_id: "prepared", model_hint: "fixture", effort_hint: "medium" };
  expect(codexEffortClampedEvent(catalog, spec)?.text).toBe(
    "[effort] clamped: effort=medium (clamped to low: the requested level is not advertised by model fixture, so preparation selected low, the resolved supported level)",
  );
  expect(codexEffortIgnoredEvent({ models: {}, defaultModel: null }, spec)?.text).toContain(
    "no effort flag is prepared; the vendor default is left unspecified",
  );
});
