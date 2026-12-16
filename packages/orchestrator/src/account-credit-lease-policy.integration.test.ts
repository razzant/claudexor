import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { HarnessAdapter } from "@claudexor/core";
import { readRunEvents } from "@claudexor/event-log";
import {
  ConformanceReport,
  CredentialProfile,
  HarnessManifest,
  RuntimeConcurrencyCaps,
  RunTelemetry,
  type HarnessEvent,
  type HarnessRunSpec,
  type Intent,
  type PaidFallback,
  type QuotaAbsence,
  type QuotaAdmissionSnapshot,
  type RunEvent,
} from "@claudexor/schema";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { limit, tempStoreRoot } from "./inrun-continuity.test-support.js";
import { Orchestrator, type RunInput } from "./orchestrator.js";

type Harness = "codex" | "claude";
type Send = [Harness, string | null, string | null, Intent, boolean];
type PolicyPhase = "readmission" | "billing_probe" | "native_send";
const MODEL = { codex: "fixture-codex", claude: "fixture-claude" };
const INTENTS: Intent[] = ["implement", "repair", "audit", "explain", "synthesize", "plan"];
const STORE = "fixture-codex-store";
const REPAIR_GATE =
  "process.exit(require('node:fs').readFileSync('repair.txt','utf8') === 'fixed' ? 0 : 3)";
const REPAIR = {
  mode: "agent",
  attempts: 2,
  inPlace: true,
  review: false,
  tests: [{ program: process.execPath, args: ["-e", REPAIR_GATE], envAllowlist: [] }],
} satisfies Partial<RunInput>;

const telemetryFor = (runDir: string) =>
  RunTelemetry.parse(parse(readFileSync(join(runDir, "final", "telemetry.yaml"), "utf8")));
const creditReceipts = (attempts: ReturnType<typeof telemetryFor>["attempts"]) =>
  attempts.flatMap(({ attempt_id, credit_admissions }) =>
    (credit_admissions ?? []).map((credit) => ({ attempt_id, ...credit })),
  );
const receipt = (attempt_id: string, profile_id: string) => ({
  attempt_id,
  client: "fixture",
  harness_id: "codex",
  profile_id,
  payer_id: `payer-${profile_id}`,
});

function fixture({
  primary = null,
  recover = false,
  alternative = "vendor",
  ordered = ["codex", "claude"],
  rotation,
  tightenAt,
}: {
  primary?: Harness | null;
  recover?: boolean;
  alternative?: "vendor" | "local_store" | "spent" | "default_off" | "revoked" | "recovered";
  ordered?: Harness[];
  rotation?: "included_alternative" | "recover_after_paid" | "included_sibling";
  tightenAt?: PolicyPhase;
} = {}) {
  const repoRoot = tempStoreRoot();
  const stores = tempStoreRoot();
  writeFileSync(join(repoRoot, "README.md"), "Fixture project\n");
  const scriptedPoll = alternative === "revoked" || alternative === "recovered";
  // Strictly ordered observations, exposed to the engine only in their assigned phase.
  const pollBase = Date.now() - 2_000;
  let paidFallback: PaidFallback = tightenAt ? "allowed_within_cap" : "when_unavailable";
  let policyChangedAt: PolicyPhase | undefined;
  const saveConfig = () =>
    writeFileSync(
      join(process.env.CLAUDEXOR_CONFIG_DIR!, "config.yaml"),
      JSON.stringify({
        routing: { goal: "auto", paid_fallback: paidFallback, primary_harness: primary },
        runtime: { transient_retry: { max_retries: 0 } },
        ...((alternative === "default_off" || scriptedPoll) && {
          harnesses: { claude: { native_credentials_enabled: false } },
        }),
        credential_profiles: (
          [
            ["codex", "c"],
            ["codex", "b"],
            ["claude", "a"],
            ...(rotation === "recover_after_paid" ? ([["codex", "d"]] as const) : []),
          ] as const
        ).map(([harness, profile]) =>
          CredentialProfile.parse({
            profile_id: profile,
            harness_id: harness,
            display_name: profile,
            credential_kind: "config_dir_login",
            isolation_locator: join(stores, profile),
          }),
        ),
      }),
    );
  saveConfig();
  const tighten = (phase: PolicyPhase) => {
    if (tightenAt !== phase || paidFallback !== "allowed_within_cap") return;
    paidFallback = "when_unavailable";
    policyChangedAt = phase;
    saveConfig();
  };
  let afterFirst = false;
  let afterPaidLimit = false;
  const reset = new Date(Date.now() + 60_000).toISOString();
  const includedSiblingRecovers = recover || rotation === "included_sibling";
  const sends: Send[] = [];
  const events: RunEvent[] = [];
  const quota = (
    harness: Harness,
    profile: string,
    ratio: number,
    observedAt?: number,
  ): QuotaAdmissionSnapshot => {
    const now = Date.now();
    return {
      subject: {
        harness,
        credential_route: "vendor_native",
        subject_id: profile,
        plan_label: null,
      },
      source: harness === "codex" ? "codex_app_server" : "claude_oauth_usage",
      freshness: "fresh",
      observed_at: new Date(observedAt ?? now).toISOString(),
      constraints: [
        {
          id: harness === "codex" ? "codex:primary" : "fixture:included",
          label: "Included",
          used_ratio: ratio,
          window_seconds: 3600,
          resets_at: new Date(now + 3_600_000).toISOString(),
          cooldown_until: null,
          applies_to_request_kinds: ["text"],
        },
      ],
      ...(harness === "codex" && ratio === 1 ? { includedUsageDenied: true } : {}),
    };
  };
  const liveEvents = () =>
    events[0]
      ? readRunEvents(new ArtifactStore(repoRoot).runPaths(events[0].run_id).eventsPath).events
      : events;
  // Read stamped events, including queued writes not yet visible to the onEvent observer.
  const a02Started = (rows = liveEvents()) =>
    rows.some(
      ({ type, payload }) =>
        type === "harness.started" &&
        payload["attempt_id"] === "a02" &&
        payload["harness_id"] === "codex",
    );
  const adapter = (id: Harness): HarnessAdapter => ({
    id,
    async discover() {
      return HarnessManifest.parse({
        id,
        display_name: id,
        kind: "local_cli",
        provider_family: id === "codex" ? "openai" : "anthropic",
        capabilities: {
          implement: true,
          repair: true,
          plan: true,
          audit: true,
          explain: true,
          synthesize: true,
          read_files: true,
          known_models: [MODEL[id]],
        },
        auth_modes: ["local_session"],
        access_profiles_supported: ["workspace_write", "readonly"],
      });
    },
    async doctor() {
      return ConformanceReport.parse({
        harness_id: id,
        status: "ok",
        enabled_intents: INTENTS,
        auth_sources: [
          { source: "native_session", availability: "available", verification: "passed" },
        ],
      });
    },
    async probeCredentialProfile(profile) {
      await Promise.resolve();
      if (id === "codex" && tightenAt && afterFirst) {
        const rows = liveEvents();
        if (rows.some(({ type }) => type === "gate.completed")) {
          if (!a02Started(rows)) tighten("readmission");
          else if (profile.profile_id === "c") tighten("billing_probe");
        }
      }
      return {
        harness_id: id,
        profile_id: profile.profile_id,
        availability: "available",
        verification: "passed",
        verification_source:
          id === "claude" && alternative === "local_store" ? "local_store" : "vendor",
        last_verified_at: new Date().toISOString(),
      };
    },
    async models() {
      return [{ id: MODEL[id], label: null, context_window: null, routes: null }];
    },
    async *run(spec) {
      const credit = spec.extra["beforeAccountCreditSend"] as
        ((fingerprint: string, model: string | null) => void) | undefined;
      const model = spec.model_hint ?? null;
      if (credit) {
        // The billing probe returned, but the adapter has not crossed the native send barrier.
        if (tightenAt === "native_send" && a02Started()) tighten("native_send");
        credit(STORE, model);
      } else {
        if (rotation) {
          const check = spec.extra["assertNativeSendQuota"] as
            ((actual: HarnessRunSpec) => void) | undefined;
          check?.(spec);
        }
        (spec.extra["markPhysicalDispatchStarted"] as () => void)();
      }
      const profile = spec.credential_profile?.profile_id ?? null;
      const first = sends.length === 0;
      sends.push([id, profile, model, spec.intent, Boolean(credit)]);
      const event = {
        session_id: spec.session_id,
        ts: new Date().toISOString(),
        credential_route: "vendor_native" as const,
        ...(profile === null ? {} : { credential_profile_id: profile }),
      };
      yield { ...event, type: "started" };
      if (
        rotation &&
        id === "codex" &&
        (profile === "c" || (profile === "b" && rotation === "recover_after_paid"))
      ) {
        yield { ...event, type: "thinking", text: "Work before the vendor limit." };
        // Make updated quota evidence visible before the typed limit ends the try.
        if (profile === "c") afterFirst = true;
        else afterPaidLimit = true;
        yield* limit(
          (fields: Partial<HarnessEvent>) => ({ ...event, ...fields }) as HarnessEvent,
          reset,
        );
        return;
      }
      if (spec.intent === "implement" || spec.intent === "repair")
        writeFileSync(join(spec.cwd, "repair.txt"), first ? "needs repair" : "fixed");
      yield { ...event, type: "message", text: `Result from ${id}.`, final: true };
      if (first) afterFirst = true;
      yield { ...event, type: "completed" };
    },
  });
  const orchestrator = new Orchestrator({
    registry: new Map(ordered.map((id) => [id, adapter(id)])),
    reviewers: [],
    runtimeConcurrencyCaps: RuntimeConcurrencyCaps.parse({ max_parallel_candidates: 1 }),
    accountCreditHarnesses: ["codex"],
    accountCredits: (profile, model, _config, store) => {
      const id = profile.profile_id;
      const granted = rotation ? id === "b" || (id === "d" && afterPaidLimit) : id === "c";
      return afterFirst &&
        granted &&
        profile.harness_id === "codex" &&
        model === MODEL.codex &&
        (store === undefined || store === STORE)
        ? { client: "fixture", harnessId: "codex", profileId: id, payerId: `payer-${id}` }
        : undefined;
    },
    quotaAbsences: (): QuotaAbsence[] =>
      scriptedPoll && afterFirst
        ? [
            {
              subject: quota("claude", "a", 0).subject,
              reason: "auth_revoked",
              detail: "Fixture usage poll rejected the named login.",
              observed_at: new Date(pollBase + 1).toISOString(),
            },
          ]
        : [],
    quotaSnapshots: () => [
      quota("codex", "c", afterFirst ? 1 : 0.4),
      quota(
        "codex",
        "b",
        rotation && !afterFirst ? 0.9 : afterFirst && includedSiblingRecovers ? 0.2 : 1,
      ),
      ...(rotation === "recover_after_paid" ? [quota("codex", "d", 1)] : []),
      // A fresh Claude usage row would supply vendor proof to the local-store case.
      ...(alternative === "local_store" || (alternative === "revoked" && afterFirst)
        ? []
        : [
            quota(
              "claude",
              "a",
              afterFirst &&
                (alternative === "spent" || (rotation === "recover_after_paid" && !afterPaidLimit))
                ? 1
                : ordered[0] === "claude"
                  ? 0.1
                  : 0.5,
              scriptedPoll ? pollBase + (afterFirst ? 2 : 0) : undefined,
            ),
          ]),
    ],
  });
  return {
    repoRoot,
    sends,
    events,
    paidFallback: () => paidFallback,
    policyChangedAt: () => policyChangedAt,
    run: (input: Pick<RunInput, "mode"> & Partial<RunInput>) =>
      orchestrator.run({
        repoRoot,
        workspaceKind: "directory",
        prompt: "Repair the fixture and verify the result.",
        harnesses: ordered,
        models: Object.fromEntries(ordered.map((id) => [id, MODEL[id]])),
        paidBudget: { kind: "unlimited" },
        authPreference: "auto",
        web: "off",
        ...input,
        onEvent: (event) => events.push(event),
      }),
  };
}

it.each([
  ["verified ordinary alternative", null, undefined, "vendor", false, "claude", "a", false],
  [
    "disabled CLI login with a verified named alternative",
    null,
    undefined,
    "default_off",
    false,
    "claude",
    "a",
    false,
  ],
  [
    "disabled CLI login with an explicit primary",
    null,
    "codex",
    "default_off",
    false,
    "codex",
    "c",
    true,
  ],
  [
    "paid policy tightens during re-admission",
    null,
    undefined,
    "vendor",
    false,
    "claude",
    "a",
    false,
    true,
  ],
  [
    "paid policy tightens during re-admission with explicit primary",
    null,
    "codex",
    "vendor",
    false,
    "codex",
    "c",
    true,
    true,
  ],
  ["explicit primary", null, "codex", "vendor", false, "codex", "c", true],
  ["configured primary", "codex", undefined, "vendor", false, "codex", "c", true],
  ["recovered same-model allowance", null, undefined, "vendor", true, "codex", "b", false],
  ["spent alternative", null, undefined, "spent", false, "codex", "c", true],
  ["unverified alternative", null, undefined, "local_store", false, "codex", "c", true],
  ["revoked named login", null, undefined, "revoked", false, "codex", "c", true],
  ["newer positive poll", null, undefined, "recovered", false, "claude", "a", false],
] as const)(
  "applies when_unavailable to a fresh repair: %s",
  async (
    _,
    primary,
    explicit,
    alternative,
    recover,
    harness,
    profile,
    paid,
    tightenDuringProbe: boolean = false,
  ) => {
    const f = fixture({
      primary,
      recover,
      alternative,
      tightenAt: tightenDuringProbe ? "readmission" : undefined,
    });
    const result = await f.run({
      ...REPAIR,
      ...(explicit ? { primaryHarness: explicit } : {}),
    });
    expect(f.paidFallback()).toBe("when_unavailable");
    expect(f.policyChangedAt()).toBe(tightenDuringProbe ? "readmission" : undefined);
    expect(f.sends, result.summary).toEqual([
      ["codex", "c", MODEL.codex, "repair", false],
      [harness, profile, MODEL[harness], "repair", paid],
    ]);
    expect(f.events.filter(({ type }) => type === "route.fallback.started")).toEqual(
      harness === "claude"
        ? [
            expect.objectContaining({
              payload: expect.objectContaining({ from_harness: "codex", to_harness: "claude" }),
            }),
          ]
        : [],
    );
    expect(
      f.events
        .filter(({ type }) => type === "gate.completed")
        .map(({ payload }) => payload["passed"]),
    ).toEqual([false, true]);
    expect(readFileSync(join(f.repoRoot, "repair.txt"), "utf8")).toBe("fixed");
    const { attempts } = telemetryFor(result.runDir);
    expect(creditReceipts(attempts)).toEqual(paid ? [receipt("a02", "c")] : []);
    expect(result.facts).toMatchObject({ lifecycle: "succeeded", checks: "passed" });
  },
);

it.each([
  ["billing_probe", {}],
  ["native_send", {}],
  ["native_send", { primaryHarness: "codex" }],
  ["native_send", { primaryHarness: "codex", credentialProfileId: "c" }],
] as const)("rechecks the paid repair at %s with %j", async (tightenAt, selection) => {
  const allowed = "primaryHarness" in selection;
  const f = fixture({
    tightenAt,
    ...("credentialProfileId" in selection && { ordered: ["codex"] }),
  });
  const result = await f.run({ ...REPAIR, ...selection });
  expect(f.policyChangedAt(), result.summary).toBe(tightenAt);
  expect(f.sends, result.summary).toEqual([
    ["codex", "c", MODEL.codex, "repair", false],
    ...(allowed ? [["codex", "c", MODEL.codex, "repair", true]] : []),
  ]);
  const { attempts, routing_rationale: ranking } = telemetryFor(result.runDir);
  if (!allowed) expect(ranking?.order).toEqual(["codex", "claude"]);
  expect(creditReceipts(attempts)).toEqual(allowed ? [receipt("a02", "c")] : []);
  expect(readFileSync(join(f.repoRoot, "repair.txt"), "utf8")).toBe(
    allowed ? "fixed" : "needs repair",
  );
  if (allowed) expect(result.facts).toMatchObject({ lifecycle: "succeeded", checks: "passed" });
});

it.each(["Best-of", "Deep Scan"] as const)(
  "does not convert a queued %s slot to credits while an ordinary lane remains",
  async (strategy) => {
    const f = fixture({ ordered: ["claude", "codex"] });
    const result = await f.run(
      strategy === "Best-of"
        ? { mode: "agent", n: 2, inPlace: false, review: true, synthesis: "never" }
        : { mode: "ask", n: 2, deepScan: true, synthesis: "never" },
    );
    const workSends = f.sends.filter(([, , , intent]) => intent !== "synthesize");
    expect(workSends, result.summary).toEqual([
      ["claude", "a", MODEL.claude, strategy === "Best-of" ? "implement" : "audit", false],
    ]);
    expect(result.candidates).toContainEqual(
      expect.objectContaining({
        harnessId: "codex",
        status: strategy === "Best-of" ? "red" : "failed",
      }),
    );
  },
);

it.each([
  { mode: "ask", route: "Auto", rotation: "included_alternative", allowed: false },
  { mode: "ask", route: "explicit Codex primary", rotation: "included_alternative", allowed: true },
  {
    mode: "ask",
    route: "Auto with a verified named alternative and disabled CLI login",
    rotation: "included_alternative",
    alternative: "default_off",
    allowed: false,
  },
  {
    mode: "ask",
    route: "explicit Codex primary with a verified named alternative and disabled CLI login",
    rotation: "included_alternative",
    alternative: "default_off",
    allowed: true,
  },
  {
    mode: "ask",
    route: "Auto after named Claude poll rejection",
    rotation: "included_alternative",
    alternative: "revoked",
    allowed: false,
  },
  {
    mode: "ask",
    route: "Auto with a newer positive Claude poll",
    rotation: "included_alternative",
    alternative: "recovered",
    allowed: false,
  },
  { mode: "agent", route: "Auto", rotation: "included_alternative", allowed: false },
  {
    mode: "agent",
    route: "explicit Codex primary",
    rotation: "included_alternative",
    allowed: true,
  },
  {
    mode: "ask",
    route: "Auto after Claude recovers",
    rotation: "recover_after_paid",
    allowed: false,
  },
  {
    mode: "ask",
    route: "Auto with an included Codex sibling",
    rotation: "included_sibling",
    allowed: false,
  },
] as const)("applies when_unavailable to reactive $mode rotation: $route", async (row) => {
  const { mode, rotation, allowed } = row;
  const f = fixture({ rotation, ...("alternative" in row && { alternative: row.alternative }) });
  const result = await f.run({
    mode,
    ...(mode === "agent" ? { attempts: 1, inPlace: true, review: false } : {}),
    ...(allowed ? { primaryHarness: "codex" } : {}),
  });
  const { attempts, routing_rationale: ranking } = telemetryFor(result.runDir);
  if (!allowed) {
    // Ranking is saved before strategy width can drop the ordinary alternative.
    expect(ranking).toMatchObject({
      goal: "auto",
      paid_fallback: "when_unavailable",
      order: ["codex", "claude"],
      entries: expect.arrayContaining([
        expect.objectContaining({
          harness_id: "claude",
          billing_knowledge: "subscription_entitlement",
          eligible: true,
        }),
      ]),
    });
  }
  const revoked = "alternative" in row && row.alternative === "revoked";
  const paidB = allowed || revoked || rotation === "recover_after_paid";
  const rotatesToB = paidB || rotation === "included_sibling";
  const intent = mode === "ask" ? "explain" : "repair";
  const expected: Send[] = [["codex", "c", MODEL.codex, intent, false]];
  if (rotatesToB) expected.push(["codex", "b", MODEL.codex, intent, paidB]);
  expect(f.sends[0], result.summary).toEqual(expected[0]);
  expect(
    f.sends.filter(([id]) => id === "codex"),
    result.summary,
  ).toEqual(expected);
  expect(f.sends.filter(([, , , , paid]) => paid)).toEqual(paidB ? [expected[1]] : []);
  expect(
    f.events.filter(({ type }) => type === "route.profile.rotated").map(({ payload }) => payload),
  ).toEqual(
    rotatesToB
      ? [
          expect.objectContaining({
            harness_id: "codex",
            attempt_id: "a01",
            from_profile_id: "c",
            to_profile_id: "b",
            reason: "vendor_limit_rejected",
          }),
        ]
      : [],
  );
  expect(attempts[0]).toMatchObject({ attempt_id: "a01", harness_id: "codex" });
  expect(creditReceipts(attempts)).toEqual(paidB ? [receipt("a01", "b")] : []);
  if (allowed || revoked || rotation === "included_sibling") {
    expect(attempts).toHaveLength(1);
    expect(f.sends).toEqual(expected);
    expect(result.lifecycle).toBe("succeeded");
  }
});
