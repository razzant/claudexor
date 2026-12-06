import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { selectModelFamilyVariant, type HarnessAdapter } from "@claudexor/core";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  isModelFamilySelector,
  type HarnessModel,
  type QuotaSnapshot,
} from "@claudexor/schema";
import { Orchestrator } from "./orchestrator.js";
import { movableStore } from "./continuation-chain.test-support.js";

/**
 * W1 residuals 1 and 4 through a real `Orchestrator.run`: a `family/<key>`
 * request is resolved by the ONE resolver (`selectModelFamilyVariant`) on each
 * account's own list, and that account's quota judges the member it resolved
 * to. Accounts a, b, c list different levels of `grok-4.7`, so "high" is
 * `grok-4.7-high` on a, `grok-4.7-medium` on b (strongest below) and the floor
 * `grok-4.7-low` on c. The adapter records every native send.
 */
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous cleanup: no deadline (#376, see vitest.setup.ts)

const CATALOGS: Record<string, string[]> = {
  a: ["grok-4.7-low", "grok-4.7-high", "grok-4.7-high-fast"],
  b: [
    "grok-4.7-low",
    "grok-4.7-medium",
    "grok-4.7-low-fast",
    "grok-4.7-medium-fast",
    // Only b lists family grok-5 (a and c lack it entirely).
    "grok-5-low",
    "grok-5-high",
  ],
  c: ["grok-4.7-low", "grok-4.7-xhigh"],
  // The engine-default credentials of a profile-less install.
  default: ["grok-4.7-low", "grok-4.7-high"],
};

function rows(profileId: string): HarnessModel[] {
  return (CATALOGS[profileId] ?? []).map((id) => ({ id, label: null, origin: "live" }) as never);
}

/** A cooldown on `profileId`: on `models` only, or on the whole account when
 * `models` is null; `until` is its end, `unknown` a refusal with no reopening. */
function cooled(
  profileId: string | null,
  models: string[] | null,
  until: string | "unknown" = "2099-01-01T00:00:00.000Z",
): QuotaSnapshot {
  return {
    subject: {
      harness: "carrier",
      credential_route: "vendor_native",
      subject_id: profileId,
      plan_label: null,
    },
    constraints: [
      {
        id:
          until === "unknown"
            ? REOPENING_UNKNOWN_COOLDOWN_ID
            : `cooldown-${profileId ?? "default"}`,
        label: "model cooldown",
        used_ratio: null,
        window_seconds: null,
        resets_at: null,
        cooldown_until: until === "unknown" ? "2099-01-01T00:00:00.000Z" : until,
        applies_to_models: models,
      },
    ],
    source: "cursor_rate_limit",
    observed_at: new Date().toISOString(),
    freshness: "fresh",
  } as QuotaSnapshot;
}

function setup(pin?: string, profiled = true) {
  const root = mkdtempSync(join(tmpdir(), "family-account-quota-"));
  roots.push(root);
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "f"],
    { cwd: root, stdio: "pipe" },
  );
  const homes = join(root, "homes");
  const profiles = ["a", "b", "c"].map((id) => {
    mkdirSync(join(homes, id), { recursive: true });
    return CredentialProfile.parse({
      profile_id: id,
      harness_id: "carrier",
      display_name: id,
      credential_kind: "config_dir_login",
      isolation_locator: join(homes, id),
    });
  });
  writeFileSync(
    join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
    JSON.stringify({
      credential_profiles: profiled ? profiles : [],
      harnesses: { carrier: { profile_policy: { limit_action: "rotate" } } },
    }),
  );
  return { root, pin };
}

interface Sent {
  profile: string | null;
  native: string | null;
}

type ReadHook = (
  profile: string,
  spec: Parameters<NonNullable<HarnessAdapter["prepareProcessing"]>>[0],
) => Promise<HarnessModel[] | void>;

function carrier(
  sent: Sent[],
  reads: string[],
  id = "carrier",
  hooks: { probes?: string[]; onRead?: ReadHook; models?: HarnessAdapter["models"] } = {},
): HarnessAdapter {
  return {
    id,
    // The model-truth inventory the run's own gates read (absent unless a case adds it).
    ...(hooks.models ? { models: hooks.models } : {}),
    effortParameter: "--model",
    discover: async () =>
      HarnessManifest.parse({
        id: id,
        display_name: id,
        kind: "local_cli",
        provider_family: "cursor",
        capabilities: {
          explain: true,
          read_files: true,
          known_models: [],
          model_inventory_absence: "advisory",
          effort_levels: [],
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write"],
      }),
    doctor: async () =>
      ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: ["explain"],
        auth_sources: [
          { source: "native_session", availability: "unavailable", verification: "not_run" },
        ],
      }),
    async probeCredentialProfile(profile) {
      hooks.probes?.push(profile.profile_id);
      return {
        profile_id: profile.profile_id,
        harness_id: id,
        availability: "available",
        verification: "passed",
        verification_source: "local_store",
        last_verified_at: new Date().toISOString(),
      };
    },
    // The account's own list read (counted) and the one resolver on it.
    prepareProcessing: async (spec) => {
      const profile = spec.credentialProfile?.profile_id ?? "default";
      const family = isModelFamilySelector(spec.model) ? spec.model : null;
      if (family) reads.push(profile);
      const listed = (family && (await hooks.onRead?.(profile, spec))) || rows(profile);
      const level = family
        ? selectModelFamilyVariant(spec.effort, family, listed, "unread")
        : { model: spec.model, effort: undefined };
      return {
        model: level.model,
        receipt: {
          requested: null,
          submitted: null,
          submittedNative: level.model,
          observed: "unknown",
          observedNative: [],
          reason: null,
          source: "fixture",
        },
        costBasis: { nativeMode: null, kind: "unknown", source: "fixture" },
        ...(level.effort ? { effort: level.effort } : {}),
      };
    },
    async *run(spec) {
      sent.push({
        profile: spec.credential_profile?.profile_id ?? null,
        native: spec.processing?.submittedNative ?? spec.model_hint ?? null,
      });
      const common = { session_id: spec.session_id, ts: new Date().toISOString() };
      yield { ...common, type: "started" };
      yield { ...common, type: "message", text: "done", final: true };
      yield { ...common, type: "completed" };
    },
  };
}

async function ask(args: {
  model: string;
  effort: string;
  /** `gate`: account a's list was read again, by a spawn gate after admission. */
  snapshots: (phase: { gate: boolean }) => QuotaSnapshot[];
  pin?: string;
  /** No credential profile at all: the engine-default credentials serve. */
  profileless?: boolean;
  /** No harness named: the Auto pool, with a healthy native `sibling` in it. */
  implicit?: boolean;
  /** The run's Stop, and a hook inside each account's family list read. */
  signal?: AbortSignal;
  onRead?: ReadHook;
  probes?: string[];
  models?: HarnessAdapter["models"];
  /** Wraps the carrier (e.g. a first try that acts, then dies). */
  adapt?: (adapter: HarnessAdapter) => HarnessAdapter;
}) {
  const { root } = setup(args.pin, !args.profileless);
  const sent: Sent[] = [];
  const siblingSent: Sent[] = [];
  const reads: string[] = [];
  const probes: string[] = args.probes ?? [];
  const base = carrier(sent, reads, "carrier", {
    probes,
    onRead: args.onRead,
    models: args.models,
  });
  const adapter = args.adapt ? args.adapt(base) : base;
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const result = await new Orchestrator({
    registry: new Map([
      ["carrier", adapter],
      ...(args.implicit ? [["sibling", carrier(siblingSent, [], "sibling")] as const] : []),
    ]),
    reviewers: [],
    quotaSnapshots: () => args.snapshots({ gate: reads.filter((id) => id === "a").length > 1 }),
  }).run({
    repoRoot: root,
    mode: "ask",
    prompt: "fixture",
    ...(args.implicit ? {} : { harnesses: ["carrier"] }),
    models: { carrier: args.model },
    effort: args.effort,
    authPreference: "subscription",
    review: false,
    web: "off",
    ...(args.pin ? { credentialProfileId: args.pin } : {}),
    ...(args.signal ? { signal: args.signal } : {}),
    onEvent: (event) =>
      events.push({ type: event.type, payload: (event.payload ?? {}) as Record<string, unknown> }),
  });
  const failure = () =>
    new ArtifactStore(root).readYaml<Record<string, unknown>>(
      join(result.runDir, "final", "failure.yaml"),
    );
  // No family send ever carries a selector or an id its account does not list.
  for (const send of isModelFamilySelector(args.model) ? sent : []) {
    expect(isModelFamilySelector(send.native)).toBe(false);
    expect(CATALOGS[send.profile ?? ""] ?? []).toContain(send.native);
  }
  return { result, sent, siblingSent, reads, probes, events, failure };
}

describe("a family request is judged by the member each account resolves (W1 residual 1)", () => {
  it("high resolves differently on a and b: a's spent High moves the request to b's Medium", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high"])],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([{ profile: "b", native: "grok-4.7-medium" }]);
  });

  it("b's own resolved member (Medium) blocks b; a High-only cooldown on c does not block c's Low", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [
        cooled("a", ["grok-4.7-high"]),
        cooled("b", ["grok-4.7-medium"]),
        // c lists no High: its High window never judges the Low it actually runs.
        cooled("c", ["grok-4.7-high"]),
      ],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([{ profile: "c", native: "grok-4.7-low" }]);
    // Each account's list was read for its own preparation; none twice at admission.
    expect(run.reads.slice(0, 3)).toEqual(["a", "b", "c"]);
  });

  it("the member resolved on a pinned account cannot bypass its own cooldown", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      pin: "a",
      snapshots: () => [cooled("a", ["grok-4.7-high"])],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({ code: "subscription_window_exhausted" });
  });

  it("a Fast member's window never cools the Standard member at the same level", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high-fast"])],
    });
    expect(run.sent).toEqual([{ profile: "a", native: "grok-4.7-high" }]);
  });

  it("Fast stays Fast: a's spent High-Fast moves to b's Medium-Fast, never a Standard id", async () => {
    const run = await ask({
      model: "family/grok-4.7-fast",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high-fast"])],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([{ profile: "b", native: "grok-4.7-medium-fast" }]);
  });

  it("a cooldown that appears after admission is refused by the spawn gate and rotates", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: ({ gate }) => (gate ? [cooled("a", ["grok-4.7-high"])] : []),
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([{ profile: "b", native: "grok-4.7-medium" }]);
    expect(run.events.find((e) => e.type === "route.profile.rotated")?.payload).toMatchObject({
      from_profile_id: "a",
      to_profile_id: "b",
    });
    // A spent member is quota, never a verdict on a's credential: no
    // `capability_refused` record that would keep a's Low off for an hour.
    expect(run.events.map((e) => e.type)).not.toContain("route.profile.credential_unusable");
  });

  it("a member spent after the first try acted stops the attempt: no same-account transport retry", async () => {
    const tries: string[] = [];
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      // a's High cools once the first try ran: the next try's spawn gate judges it.
      snapshots: () => (tries.length > 0 ? [cooled("a", ["grok-4.7-high"])] : []),
      adapt: (base) => ({
        ...base,
        // A native session the same account could resume (`afterTransport`).
        continuity: movableStore(),
        async *run(spec, ...rest) {
          tries.push(spec.credential_profile?.profile_id ?? "default");
          if (tries.length > 1) return yield* base.run(spec, ...rest);
          // The first try opens a session and acts, then its stream ends in an untyped error.
          const store = join(spec.credential_profile!.isolation_locator!, "sessions");
          mkdirSync(store, { recursive: true });
          writeFileSync(join(store, "sid-a.jsonl"), "{}\n");
          const common = { session_id: spec.session_id, ts: new Date().toISOString() };
          yield { ...common, type: "started", payload: { native_session_id: "sid-a" } };
          yield { ...common, type: "thinking", text: "reading the repository" };
          yield { ...common, type: "error", error: "stream ended unexpectedly" };
        },
      }),
    });
    // a's next try is refused before any send; no backoff retry on a, no other try.
    expect(tries).toEqual(["a"]);
    expect(run.reads.filter((id) => id === "a")).toHaveLength(3);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({ code: "subscription_window_exhausted" });
    // A typed stop, as for any typed refusal after progress; never a transport death.
    const failed = run.events.find((e) => e.type === "run.failed")?.payload;
    expect(failed?.["resumable"]).toMatchObject({ cause: "other" });
  });

  it("a native id keeps its semantics: judged as requested, never re-resolved", async () => {
    const run = await ask({
      model: "grok-4.7-high",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high"])],
    });
    expect(run.reads).toEqual([]);
    expect(run.sent.map((send) => send.native)).toEqual(["grok-4.7-high"]);
    expect(run.sent[0]!.profile).not.toBe("a");
  });
});

describe("a family absent from one account's read list moves on (W1 residual 4)", () => {
  it("c lists no Fast family: a and b spent, c refused, no send and a typed failure", async () => {
    const run = await ask({
      model: "family/grok-4.7-fast",
      effort: "high",
      snapshots: () => [cooled("a", ["grok-4.7-high-fast"]), cooled("b", ["grok-4.7-medium-fast"])],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    // Two spent members and one absent family: the pool verdict, whose causes
    // count only the spent members (an absent family is no quota evidence).
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted" });
    expect(run.result.summary).toContain("active quota limit");
    expect(new Set(run.reads)).toEqual(new Set(["a", "b", "c"]));
    expect(run.events.map((e) => e.type)).not.toContain("route.profile.credential_unusable");
  });

  it("the first chosen account lacks the family: the next account that lists it serves it", async () => {
    const run = await ask({ model: "family/grok-5", effort: "high", snapshots: () => [] });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    // a's own read refused the family; b's own read resolved it. No default,
    // native or other-family id was ever sent (asserted for every send in ask()).
    expect(run.reads.slice(0, 2)).toEqual(["a", "b"]);
    expect(run.sent).toEqual([{ profile: "b", native: "grok-5-high" }]);
    expect(run.events.map((e) => e.type)).not.toContain("route.profile.credential_unusable");
  });

  it("a request error (an effort outside the order) stays terminal: no account is probed or read", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "bogus",
      snapshots: () => [],
    });
    expect(run.sent).toEqual([]);
    // Refused before any readiness, account or catalog read (docs/ARCHITECTURE.md).
    expect(run.reads).toEqual([]);
    expect(run.probes).toEqual([]);
    expect(run.failure()).toMatchObject({ code: "model_selection_required" });
    expect(run.result.summary).toContain('effort "bogus" is outside the shared preference order');
  });

  it("the same request with a placeable effort still probes and reads its account (control)", async () => {
    const run = await ask({ model: "family/grok-4.7", effort: "high", snapshots: () => [] });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.probes.length).toBeGreaterThan(0);
    expect(run.reads[0]).toBe("a");
  });
});

describe("Stop during a family lane's account preparation (#805 release review)", () => {
  it("a pending list read receives the run's Stop and ends now; no next account, no send", async () => {
    const stop = new AbortController();
    let readSignal: AbortSignal | undefined;
    let ended: "stop" | "own limit" | undefined;
    const run = await ask({
      model: "family/grok-5",
      effort: "high",
      snapshots: () => [],
      signal: stop.signal,
      onRead: async (profile, spec) => {
        if (profile !== "a" || readSignal) return;
        readSignal = spec.abortSignal;
        setTimeout(() => stop.abort(), 10);
        // A vendor list that answers only when its process is ended (or its own 5 s limit).
        await new Promise<void>((resolve) => {
          const limit = setTimeout(() => ((ended = "own limit"), resolve()), 5_000);
          spec.abortSignal?.addEventListener("abort", () => {
            clearTimeout(limit);
            ended = "stop";
            resolve();
          });
        });
        // A read ended by Stop is unknown: the adapter returns no rows.
        return spec.abortSignal?.aborted ? ([] as HarnessModel[]) : undefined;
      },
    });
    expect(readSignal?.aborted).toBe(true);
    expect(ended).toBe("stop");
    expect(run.reads.filter((id) => id !== "a")).toEqual([]);
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
  });

  it("Stop while the first account's list lacks the family: the rotation visits no other account", async () => {
    const stop = new AbortController();
    let probesAtStop: string[] | undefined;
    const probes: string[] = [];
    const run = await ask({
      probes,
      model: "family/grok-5",
      effort: "high",
      snapshots: () => [],
      signal: stop.signal,
      onRead: async (profile) => {
        // The list was printed (a lacks grok-5) as Stop arrived.
        if (profile !== "a" || stop.signal.aborted) return;
        probesAtStop = [...probes];
        stop.abort();
      },
    });
    // No account is re-admitted (probed) or read after the Stop.
    expect(run.reads.filter((id) => id !== "a")).toEqual([]);
    expect(run.probes.slice(0, probesAtStop?.length)).toEqual(probesAtStop);
    expect(run.probes.slice(probesAtStop?.length ?? 0).filter((id) => id !== "a")).toEqual([]);
    expect(run.sent).toEqual([]);
    // Stop wins over the verdict a's refusal alone would have given.
    expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
    expect(run.result.summary).not.toContain("model_selection_required");
  });

  it("Stop beats the pool verdict over the accounts tried before it (a's member spent)", async () => {
    const stop = new AbortController();
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      // Only b and c could still serve High; the Stop arrives during a's read.
      snapshots: () => [cooled("a", ["grok-4.7-high"])],
      signal: stop.signal,
      onRead: async (profile) => {
        if (profile === "a") stop.abort();
      },
    });
    expect(run.reads.filter((id) => id !== "a")).toEqual([]);
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
    expect(run.result.summary).not.toMatch(/credential pool exhausted|model_selection_required/);
  });

  it("Stop after two accounts refused records no pool verdict event for the Stopped lane", async () => {
    const stop = new AbortController();
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      // a's High and b's Medium are spent; Stop arrives during b's read, before c.
      snapshots: () => [cooled("a", ["grok-4.7-high"]), cooled("b", ["grok-4.7-medium"])],
      signal: stop.signal,
      onRead: async (profile) => {
        if (profile === "b") stop.abort();
      },
    });
    expect(run.reads.filter((id) => id === "c")).toEqual([]);
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
    expect(run.events.filter((e) => e.type === "route.account.pool_exhausted")).toEqual([]);
  });

  it("a pending model-truth read of the run's own gate receives the Stop; nothing else is read or sent", async () => {
    const stop = new AbortController();
    const truth: Array<AbortSignal | undefined> = [];
    let ended: "stop" | "own limit" | undefined;
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [],
      signal: stop.signal,
      models: async (spec) => {
        truth.push(spec?.abortSignal);
        setTimeout(() => stop.abort(), 10);
        await new Promise<void>((resolve) => {
          const limit = setTimeout(() => ((ended = "own limit"), resolve()), 5_000);
          spec?.abortSignal?.addEventListener("abort", () => {
            clearTimeout(limit);
            ended = "stop";
            resolve();
          });
        });
        return spec?.abortSignal?.aborted ? [] : rows(spec?.credentialProfile?.profile_id ?? "");
      },
    });
    expect(truth).toHaveLength(1);
    expect(truth[0]?.aborted).toBe(true);
    expect(ended).toBe("stop");
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle, run.result.summary).toBe("cancelled");
  });

  it("the same gate without a Stop reads once and serves (control)", async () => {
    let reads = 0;
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [],
      models: async (spec) => {
        reads++;
        return rows(spec?.credentialProfile?.profile_id ?? "");
      },
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(reads).toBeGreaterThan(0);
    expect(run.sent).toHaveLength(1);
  });
});

describe("the accounts a family lane tried decide its refusal, with no second policy (W2 item 2)", () => {
  it("a profile-less install: the default credentials' spent member keeps its own code and reset", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      profileless: true,
      snapshots: () => [cooled(null, ["grok-4.7-high"])],
    });
    expect(run.reads).toEqual(["default"]);
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: "2099-01-01T00:00:00.000Z",
    });
  });

  it("an implicit Auto pool omits the family lane every account refuses; a healthy sibling runs", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      implicit: true,
      snapshots: () => [
        cooled("a", ["grok-4.7-high"]),
        cooled("b", ["grok-4.7-medium"]),
        cooled("c", ["grok-4.7-low"]),
      ],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toHaveLength(1);
  });

  it("an absent family on a and c, a spent member on b: the pool verdict with b's reset, quota only", async () => {
    const run = await ask({
      model: "family/grok-5",
      effort: "high",
      snapshots: () => [cooled("b", ["grok-5-high"])],
    });
    expect(run.sent).toEqual([]);
    expect(run.result.lifecycle).toBe("failed");
    expect(run.failure()).toMatchObject({
      code: "credential_pool_exhausted",
      resetsAt: "2099-01-01T00:00:00.000Z",
    });
    // Only b's spent member is cause evidence; a and c are model-incompatible.
    expect(run.result.summary).toContain("the available accounts have an active quota limit");
  });
});

describe("an account-wide refusal of the rest of the pool joins the family verdict (Astra 16, Carbon S1/S2)", () => {
  const SOON = "2098-01-01T00:00:00.000Z";
  const LATER = "2098-06-01T00:00:00.000Z";
  const TOMORROW = "2099-06-01T00:00:00.000Z";

  it("a and c lack the family, b's whole account cools: Auto omits the lane, a healthy sibling runs", async () => {
    const run = await ask({
      model: "family/grok-5",
      effort: "high",
      implicit: true,
      snapshots: () => [cooled("b", null, SOON)],
    });
    expect(run.result.lifecycle, run.result.summary).toBe("succeeded");
    expect(run.sent).toEqual([]);
    expect(run.siblingSent).toHaveLength(1);
  });

  it("the same pool on one named harness: the pool verdict with b's reset, never a's catalog refusal", async () => {
    const run = await ask({
      model: "family/grok-5",
      effort: "high",
      snapshots: () => [cooled("b", null, SOON)],
    });
    expect(run.sent).toEqual([]);
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: SOON });
    expect(run.result.summary).toContain("the available accounts have an active quota limit");
  });

  it("a's High member opens tomorrow, b's and c's accounts sooner: the pool's earliest reopening", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [
        cooled("a", ["grok-4.7-high"], TOMORROW),
        cooled("b", null, SOON),
        cooled("c", null, LATER),
      ],
    });
    expect(run.sent).toEqual([]);
    expect(run.reads).toEqual(["a"]);
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: SOON });
  });

  it("an account refused with no reopening leaves the pool's reset unknown", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      snapshots: () => [
        cooled("a", ["grok-4.7-high"], TOMORROW),
        cooled("b", null, SOON),
        cooled("c", null, "unknown"),
      ],
    });
    expect(run.sent).toEqual([]);
    expect(run.failure()).toMatchObject({ code: "credential_pool_exhausted", resetsAt: null });
  });

  it("a pinned account never folds the pool it cannot use: its own member refusal stands", async () => {
    const run = await ask({
      model: "family/grok-4.7",
      effort: "high",
      pin: "a",
      snapshots: () => [cooled("a", ["grok-4.7-high"], TOMORROW), cooled("b", null, SOON)],
    });
    expect(run.sent).toEqual([]);
    expect(run.failure()).toMatchObject({
      code: "subscription_window_exhausted",
      resetsAt: TOMORROW,
    });
  });
});
