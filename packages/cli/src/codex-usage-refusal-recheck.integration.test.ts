import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { QuotaRegistry, createAccountEvidence } from "@claudexor/daemon";
import { createCursorAdapter } from "@claudexor/harness-cursor";
import { Orchestrator } from "@claudexor/orchestrator";
import { claudexorOwnedRoot } from "@claudexor/util";
import {
  ConformanceReport,
  CredentialProfile,
  GlobalConfig,
  HarnessManifest,
  REOPENING_UNKNOWN_COOLDOWN_ID,
  RunFailure,
  type HarnessEvent,
} from "@claudexor/schema";
import { enumerateAccountCatalogs } from "./account-catalog.js";
import {
  bustCredentialStatusCaches,
  setupLoginObserver,
} from "./credential-status-invalidation.js";
import { buildRunOrchestrator } from "./run-orchestrator.js";
import { memoryEventLedger } from "./test-support/memory-event-ledger.js";

/**
 * #318: demand that meets a Codex usage refusal with no reopening time, before
 * and at the refusal's own bounded recheck. The daemon's real quota registry
 * and run-orchestrator account evidence feed the real Orchestrator and the
 * model-service account catalog, all reading one moved clock. The only fake is
 * the vendor process. It counts real starts and holds every started try at an
 * offline barrier until the whole burst has started (or a short real-time
 * bound passes), so no try can record the refusal again before another demand
 * is admitted: the burst is the simultaneous case, reported as observed.
 */
const CREDITS =
  "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.";
const INVOICE = "ActionRequiredError: You have an unpaid invoice. Pay it to continue using Cursor.";
const T0 = Date.parse("2026-11-09T12:00:00.000Z");
const RECHECK = 5 * 60_000;
/** The managed registration stamp `registerConfigDirProfile` writes. */
const REGISTERED = "2026-11-01T00:00:00.000Z";
const HOLD = "Profile recheck (prior Cursor invoice refusal)";
const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "cx-codex-recheck-"));
  roots.push(root);
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: root });
  execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "base"],
    { cwd: root, stdio: "pipe" },
  );
  return root;
}

function fixture(
  ids: string[],
  vendor: { refuses: boolean; beforeInvoice?: () => void },
  harnessId: "codex" | "cursor" = "codex",
  fallbackModel?: string,
  stamp: string | null = REGISTERED,
) {
  const homesRoot = harnessId === "cursor" ? join(claudexorOwnedRoot(), "profiles") : tmpdir();
  if (harnessId === "cursor") mkdirSync(homesRoot, { recursive: true });
  const homes = Object.fromEntries(
    ids.map((id) => {
      const home = mkdtempSync(join(homesRoot, `cx-${harnessId}-recheck-home-${id}-`));
      roots.push(home);
      return [id, home];
    }),
  );
  const profiles = ids.map((id) => ({
    profile_id: id,
    harness_id: harnessId,
    display_name: id,
    credential_kind: "config_dir_login",
    isolation_locator: homes[id],
    created_at: stamp,
  }));
  const writeConfig = () =>
    writeFileSync(
      join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
      JSON.stringify({
        runtime: { transient_retry: { max_retries: 2, initial_delay_ms: 1, max_delay_ms: 2 } },
        credential_profiles: profiles,
        harnesses: {
          [harnessId]: { default_model: "fixture-model", fallback_model: fallbackModel },
        },
      }),
    );
  writeConfig();
  const starts: Array<{ profile: string; intent: string }> = [];
  let barrier = {
    expected: 0,
    arrived: 0,
    timedOut: false,
    open: () => {},
    opened: Promise.resolve(),
  };
  const atBarrier = async () => {
    barrier.arrived += 1;
    if (barrier.arrived >= barrier.expected) barrier.open();
    // A real-time bound, so a burst smaller than expected is observed, not hung.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<"bound">((resolve) => (timer = setTimeout(resolve, 3000, "bound")));
    const first = await Promise.race([barrier.opened.then(() => "opened" as const), bound]);
    clearTimeout(timer);
    if (first === "bound") barrier.timedOut = true;
  };
  // The real Cursor adapter translates and stamps the refusal. Only its CLI
  // I/O and local readiness are supplied by the fixture.
  const cursor =
    harnessId === "cursor"
      ? createCursorAdapter({
          nativeAuthOk: async () => ({ kind: "authenticated" }) as const,
          cursorApiKey: () => null,
          listCursorModels: async () => [],
          runCliHarness: async function* (opts): AsyncGenerator<HarnessEvent> {
            const session = opts.spec.session_id;
            const ts = new Date().toISOString();
            if (vendor.refuses) {
              yield { type: "started", session_id: session, ts };
              // A nonempty thinking frame marks real work in the rotation predicate.
              yield { type: "thinking", session_id: session, ts, text: "Checking the fixture" };
              vendor.beforeInvoice?.();
              const error = opts.parseStderrFailure?.(INVOICE, session);
              if (error) yield error;
              yield {
                type: "completed",
                session_id: session,
                ts,
                payload: { exit_code: 1, harness_reported_error: true },
              };
              return;
            }
            yield { type: "started", session_id: session, ts };
            yield { type: "message", session_id: session, ts, text: "done", final: true };
            yield { type: "completed", session_id: session, ts };
          },
        })
      : null;
  const adapter: HarnessAdapter = {
    id: harnessId,
    async *run(spec) {
      const profile = spec.credential_profile!.profile_id;
      starts.push({ profile, intent: spec.intent });
      await atBarrier();
      if (cursor) {
        yield* cursor.run(spec);
        return;
      }
      const emit = (event: Partial<HarnessEvent>): HarnessEvent =>
        ({
          session_id: spec.session_id,
          ts: new Date().toISOString(),
          credential_route: "vendor_native",
          credential_profile_id: profile,
          ...event,
        }) as HarnessEvent;
      yield emit({ type: "started" });
      if (vendor.refuses) {
        // The Codex adapter's typed refusal (#558): no reset, no window.
        yield emit({
          type: "status",
          text: "usage_limit_exceeded",
          rate_limit: {
            applies_to_request_kinds: ["text"],
            resets_at: null,
            retry_delay_ms: null,
            reopening: "unknown",
          },
        });
        yield emit({ type: "error", error: CREDITS });
        yield emit({ type: "completed", payload: { exit_code: 1, harness_reported_error: true } });
        return;
      }
      yield emit({ type: "message", text: "done", final: true });
      yield emit({ type: "completed" });
    },
    discover: async () =>
      HarnessManifest.parse({
        id: harnessId,
        display_name: `fixture ${harnessId}`,
        kind: "local_cli",
        provider_family: "local",
        capabilities: {
          implement: true,
          explain: true,
          read_files: true,
          known_models: ["fixture-model"],
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["readonly", "workspace_write"],
      }),
    doctor: async () =>
      ConformanceReport.parse({
        harness_id: harnessId,
        status: "ok",
        enabled_intents: ["implement", "explain"],
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      }),
    probeCredentialProfile: async (profile) => ({
      profile_id: profile.profile_id,
      harness_id: harnessId,
      availability: "available",
      verification: "passed",
      verification_source: "local_store",
      last_verified_at: new Date().toISOString(),
    }),
    async models() {
      return ["fixture-model", ...(fallbackModel ? [fallbackModel] : [])].map((id) => ({
        id,
        label: null,
        context_window: null,
        routes: null,
      }));
    },
  };
  const quota = new QuotaRegistry(memoryEventLedger(new Date().toISOString()));
  const accounts = createAccountEvidence();
  const daemon = buildRunOrchestrator({
    accounts,
    p: {} as Parameters<typeof buildRunOrchestrator>[0]["p"],
    delegationBudgetAuthority: undefined,
    quotaStore: () => quota,
  }) as unknown as { deps: ConstructorParameters<typeof Orchestrator>[0] };
  const orchestrator = new Orchestrator({
    registry: new Map([[harnessId, adapter]]),
    reviewers: [],
    quotaSnapshots: daemon.deps.quotaSnapshots,
    quotaAbsences: daemon.deps.quotaAbsences,
    credentialObserverFactory: daemon.deps.credentialObserverFactory,
    credentialUnusable: daemon.deps.credentialUnusable,
    credentialEvidence: daemon.deps.credentialEvidence,
    preProgressRefusals: daemon.deps.preProgressRefusals,
  });
  type Demand = { mode: "agent" | "ask"; pinned?: string };
  const demand = async ({ mode, pinned }: Demand) => {
    const root = repo();
    const result = await orchestrator.run({
      repoRoot: root,
      ...(mode === "agent" ? { inPlace: true } : {}),
      mode,
      prompt: "Fix the fixture.",
      harnesses: [harnessId],
      models: { [harnessId]: "fixture-model" },
      authPreference: "subscription",
      review: false,
      web: "off",
      ...(pinned ? { credentialProfileId: pinned } : {}),
    });
    const failure = RunFailure.nullable().parse(
      new ArtifactStore(root).readYaml(join(result.runDir, "final", "failure.yaml")),
    );
    return { lifecycle: result.lifecycle, failure };
  };
  /** Every demand at once, at the current (moved) clock. */
  const burst = async (demands: Demand[], expectedStarts: number) => {
    let open = () => {};
    const opened = new Promise<void>((resolve) => (open = resolve));
    barrier = { expected: expectedStarts, arrived: 0, timedOut: false, open, opened };
    if (expectedStarts === 0) open();
    const before = starts.length;
    const outcomes = await Promise.all(demands.map(demand));
    // `held` is true when every start waited at the barrier for the whole burst.
    return { outcomes, starts: starts.slice(before), held: !barrier.timedOut };
  };
  /** The Codex adapter's typed refusal, through the daemon's own ingest. */
  const refuse = (profile: string) =>
    quota.ingest("codex", {
      type: "status",
      session_id: "earlier-run",
      ts: new Date().toISOString(),
      credential_route: "vendor_native",
      credential_profile_id: profile,
      rate_limit: {
        applies_to_request_kinds: ["text"],
        resets_at: null,
        retry_delay_ms: null,
        reopening: "unknown",
      },
    });
  const refusals = (profile: string) =>
    quota
      .read()
      .snapshots.filter((s) => s.subject.harness === harnessId && s.subject.subject_id === profile)
      .flatMap((s) => s.constraints)
      .filter((c) => c.id === REOPENING_UNKNOWN_COOLDOWN_ID);
  /** A Refresh's newer recognized read that measured nothing (#318: it retires nothing). */
  const refresh = (profile: string) =>
    quota.upsert({
      subject: {
        harness: "codex",
        credential_route: "vendor_native",
        plan_label: null,
        subject_id: profile,
      },
      constraints: [],
      source: "codex_app_server",
      observed_at: new Date().toISOString(),
      freshness: "fresh",
    });
  /** The model-service entrance's account catalog, from the same registry read. */
  const catalog = async (profile: string) => {
    const config = GlobalConfig.parse({ credential_profiles: profiles });
    const [row] = await enumerateAccountCatalogs({
      context: { config, quota: quota.read() },
      adapter,
      profiles: [CredentialProfile.parse(profiles.find((p) => p.profile_id === profile))],
      read: async () => null,
      observationKey: "codex-usage-refusal-recheck",
    });
    return row;
  };
  /** The daemon's own invalidations: a profile mutation (one slot) or a login
   * lifecycle (every generation, whichever harness logged in). Neither names
   * the billing principal now behind the slot. */
  const login = setupLoginObserver({ quota, accounts }, { invalidate() {} }, () => {});
  const reconnect = (scope: "slot" | "login", profile: string) =>
    scope === "slot"
      ? bustCredentialStatusCaches(() => quota, accounts, { harnessId, profileId: profile })
      : login("cursor", "cursor-billing-b", true);
  /** A managed registry change of one row, as the daemon's own mutation ends
   * it: removed (null) or re-created under the same id with a new stamp. */
  const reregister = (profile: string, created: string | null) => {
    const index = profiles.findIndex((row) => row.profile_id === profile);
    if (created === null) profiles.splice(index, 1);
    else profiles[index] = { ...profiles[index]!, created_at: created };
    writeConfig();
    reconnect("slot", profile);
  };
  return { burst, refuse, refusals, refresh, catalog, quota, reconnect, reregister };
}

it("a recorded Cursor billing refusal keeps the next Auto Ask off that account and sends no pinned Ask (#318)", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  const vendor = { refuses: true };
  const f = fixture(["cursor-billing-a", "cursor-billing-b"], vendor, "cursor", "fixture-other");
  const pinned = [{ mode: "ask" as const, pinned: "cursor-billing-a" }];
  const first = await f.burst([{ mode: "ask" }], 1);
  expect(first.starts.map(({ profile }) => profile)).toEqual(["cursor-billing-a"]);
  expect(first.outcomes[0]).toMatchObject({
    lifecycle: "failed",
    failure: { safeMessage: expect.stringContaining("unpaid invoice"), resetsAt: null },
  });
  expect(first.outcomes[0]?.failure?.quotaRefusal).toBeUndefined();
  expect(f.refusals("cursor-billing-a")).toMatchObject([
    {
      label: HOLD,
      resets_at: null,
      cooldown_until: new Date(T0 + RECHECK).toISOString(),
    },
  ]);
  expect(f.refusals("cursor-billing-b")).toEqual([]);

  vendor.refuses = false;
  vi.setSystemTime(T0 + 60_000);
  const auto = await f.burst([{ mode: "ask" }], 1);
  expect(auto.starts.map(({ profile }) => profile)).toEqual(["cursor-billing-b"]);
  expect(auto.outcomes[0]?.lifecycle).toBe("succeeded");
  const held = await f.burst(pinned, 0);
  expect(held.starts).toEqual([]);
  expect(held.outcomes[0]).toMatchObject({
    lifecycle: "failed",
    failure: { resetsAt: null, quotaRefusal: { constraintId: REOPENING_UNKNOWN_COOLDOWN_ID } },
  });
});

// #318 account ownership. A credential change names no billing principal (no
// authoritative account identity is captured for the invoice or the slot), so
// it neither retires a recorded hold nor skips a late invoice on the SAME local
// registration (same creation stamp and binding coordinates). The label says
// what happened on the profile, not that whoever is signed in now owes it.
// Its own bounded recheck alone admits the next try.
describe.each<[string, "slot" | "login"]>([
  ["a reconnect of the refused slot", "slot"],
  ["another account's login lifecycle", "login"],
])("an unpaid Cursor invoice across %s (#318)", (_label, scope) => {
  it("a late invoice on the same registration still holds that profile until its own recheck", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const id = "cursor-billing-a";
    const vendor: { refuses: boolean; beforeInvoice?: () => void } = { refuses: true };
    const f = fixture([id, "cursor-billing-b"], vendor, "cursor", "fixture-other");
    vendor.beforeInvoice = () => f.reconnect(scope, id);
    const first = await f.burst([{ mode: "ask", pinned: id }], 1);
    expect(first.outcomes[0]).toMatchObject({
      lifecycle: "failed",
      failure: { safeMessage: expect.stringContaining("unpaid invoice") },
    });
    expect(f.refusals(id)).toMatchObject([
      { label: HOLD, resets_at: null, cooldown_until: new Date(T0 + RECHECK).toISOString() },
    ]);
    expect(f.refusals("cursor-billing-b")).toEqual([]);

    vendor.refuses = false;
    vi.setSystemTime(T0 + 60_000);
    const held = await f.burst([{ mode: "ask", pinned: id }], 0);
    expect(held.starts).toEqual([]);
    expect(held.outcomes[0]).toMatchObject({
      lifecycle: "failed",
      failure: { resetsAt: null, quotaRefusal: { constraintId: REOPENING_UNKNOWN_COOLDOWN_ID } },
    });
    // An independent account keeps serving.
    const other = await f.burst([{ mode: "ask", pinned: "cursor-billing-b" }], 1);
    expect(other.outcomes[0]?.lifecycle).toBe("succeeded");

    vi.setSystemTime(T0 + RECHECK);
    const due = await f.burst([{ mode: "ask", pinned: id }], 1);
    expect(due.starts.map(({ profile }) => profile)).toEqual([id]);
    expect(due.outcomes[0]?.lifecycle).toBe("succeeded");
  });

  it("a recorded invoice survives the change and keeps only its own slot off", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const id = "cursor-billing-a";
    const vendor = { refuses: true };
    const f = fixture([id, "cursor-billing-b"], vendor, "cursor", "fixture-other");
    await f.burst([{ mode: "ask", pinned: id }], 1);
    const [hold] = f.refusals(id);
    expect(hold).toMatchObject({ label: HOLD });

    vendor.refuses = false;
    vi.setSystemTime(T0 + 60_000);
    f.reconnect(scope, id);
    expect(f.refusals(id)).toEqual([hold]);
    const held = await f.burst([{ mode: "ask", pinned: id }], 0);
    expect(held.starts).toEqual([]);
    expect(held.outcomes[0]).toMatchObject({
      failure: { quotaRefusal: { constraintId: REOPENING_UNKNOWN_COOLDOWN_ID } },
    });
    const auto = await f.burst([{ mode: "ask" }], 1);
    expect(auto.starts.map(({ profile }) => profile)).toEqual(["cursor-billing-b"]);
    expect(f.refusals(id)).toEqual([hold]);
  });

  it("a late invoice on a row without a registration stamp proves nothing and records no hold", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const id = "cursor-billing-a";
    const vendor: { refuses: boolean; beforeInvoice?: () => void } = { refuses: true };
    const f = fixture([id, "cursor-billing-b"], vendor, "cursor", "fixture-other", null);
    vendor.beforeInvoice = () => f.reconnect(scope, id);
    const first = await f.burst([{ mode: "ask", pinned: id }], 1);
    // The refused attempt keeps its own vendor diagnostic.
    expect(first.outcomes[0]).toMatchObject({
      lifecycle: "failed",
      failure: { safeMessage: expect.stringContaining("unpaid invoice") },
    });
    expect(f.refusals(id)).toEqual([]);
  });
});

// A removed or re-created row is not the registration the refused try was
// dispatched on: a late invoice leaves the attempt's diagnostic and no hold,
// so the replacement under the same id inherits nothing.
describe.each<[string, string | null]>([
  ["removed", null],
  ["re-created under the same id", "2026-11-09T11:59:00.000Z"],
])("a late unpaid Cursor invoice after its row was %s (#318)", (_label, created) => {
  it("keeps the attempt's own diagnostic and installs no hold", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const id = "cursor-billing-a";
    const vendor: { refuses: boolean; beforeInvoice?: () => void } = { refuses: true };
    const f = fixture([id, "cursor-billing-b"], vendor, "cursor", "fixture-other");
    vendor.beforeInvoice = () => f.reregister(id, created);
    const first = await f.burst([{ mode: "ask", pinned: id }], 1);
    expect(first.outcomes[0]).toMatchObject({
      lifecycle: "failed",
      failure: { safeMessage: expect.stringContaining("unpaid invoice") },
    });
    expect(f.refusals(id)).toEqual([]);
    if (created === null) return;

    vendor.refuses = false;
    vi.setSystemTime(T0 + 60_000);
    const next = await f.burst([{ mode: "ask", pinned: id }], 1);
    expect(next.starts.map(({ profile }) => profile)).toEqual([id]);
    expect(next.outcomes[0]?.lifecycle).toBe("succeeded");
  });
});

describe("demand at a Codex usage refusal's own recheck (#318)", () => {
  it("pinned Agent and Ask demand starts nothing before the recheck and all of it at the recheck; a refusal met again records a new one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0, shouldAdvanceTime: true });
    const f = fixture(["a"], { refuses: true });
    f.refuse("a");
    const [refusal] = f.refusals("a");
    expect(refusal).toMatchObject({ cooldown_until: new Date(T0 + RECHECK).toISOString() });
    const demands = [
      { mode: "agent" as const, pinned: "a" },
      { mode: "ask" as const, pinned: "a" },
      { mode: "agent" as const, pinned: "a" },
    ];

    vi.setSystemTime(T0 + RECHECK - 60_000);
    f.refresh("a");
    const early = await f.burst(demands, 0);
    expect(early.starts).toEqual([]);
    for (const { failure } of early.outcomes)
      expect(failure).toMatchObject({
        code: null,
        resetsAt: null,
        quotaRefusal: { constraintId: REOPENING_UNKNOWN_COOLDOWN_ID },
      });
    expect(await f.catalog("a")).toMatchObject({ availability: "unavailable" });
    expect(f.refusals("a")).toEqual([refusal]);

    vi.setSystemTime(T0 + RECHECK);
    expect(await f.catalog("a")).not.toMatchObject({ availability: "unavailable" });
    const due = await f.burst(demands, demands.length);
    // Observed: nothing serializes demand at the recheck, each demand starts.
    expect(due.starts.map((start) => start.profile)).toEqual(["a", "a", "a"]);
    expect(due.held).toBe(true);
    expect(due.outcomes.map((outcome) => outcome.lifecycle)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    const [renewed] = f.refusals("a");
    expect(Date.parse(renewed!.cooldown_until!)).toBeGreaterThanOrEqual(T0 + 2 * RECHECK);
    const after = await f.burst([{ mode: "agent", pinned: "a" }], 0);
    expect(after.starts).toEqual([]);
  }, 120_000);

  it("unpinned demand on a pool of that one account is refused typed with no other route, and starts all at once at the recheck", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0, shouldAdvanceTime: true });
    const vendor = { refuses: false };
    const f = fixture(["a"], vendor);
    f.refuse("a");
    const demands = [{ mode: "agent" as const }, { mode: "ask" as const }];

    vi.setSystemTime(T0 + RECHECK - 60_000);
    f.refresh("a");
    const early = await f.burst(demands, 0);
    expect(early.starts).toEqual([]);
    for (const { failure } of early.outcomes)
      expect(failure).toMatchObject({ code: "credential_pool_exhausted", resetsAt: null });

    vi.setSystemTime(T0 + RECHECK);
    const due = await f.burst(demands, demands.length);
    expect(due.starts.map((start) => start.profile)).toEqual(["a", "a"]);
    expect(due.held).toBe(true);
    expect(due.outcomes.map((outcome) => outcome.lifecycle)).toEqual(["succeeded", "succeeded"]);
  }, 120_000);
});
