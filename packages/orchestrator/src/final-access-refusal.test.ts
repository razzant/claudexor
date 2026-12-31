/**
 * #318: the vendor's final failure is what ended a Claude try, whatever retry
 * notice came before it in that try. Synthetic frames (never a live refusal),
 * typed by the Claude adapter's own parser, through the real run loops.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import type { CredentialExecutionSubject, HarnessAdapter } from "@claudexor/core";
import { createFakeHarness, type FakeKind } from "@claudexor/harness-fake";
import { RunFailure, type HarnessEvent } from "@claudexor/schema";
import { CredentialUnusableLedger } from "../../daemon/src/credential-unusable-ledger.js";
import { createClaudeParser } from "../../harness-claude/src/parse.js";
import {
  withClaudeApiFailureParser,
  withClaudeVendorFailure,
} from "../../harness-claude/src/vendor-failure.js";
import { createAttemptTelemetry, observeAttemptTelemetry } from "./attemptTelemetry.js";
import type { CandidateRun } from "./candidateEvidence.js";
import { differentialSubjectVerdict } from "./credential-differential.js";
import { createCredentialExecutionObserver } from "./credential-execution.js";
import { dominantHarnessFailureCategory } from "./harnessFailure.js";
import {
  crash,
  limit,
  run,
  seedSession,
  tempStoreRoot,
  UNPINNED,
} from "./inrun-continuity.test-support.js";
import { beginNativeRetry } from "./native-retry-telemetry.js";
import { repairRotation } from "./orchestrator-route-ranking.js";
import { endsPendingLimit } from "./quota-refusal-scope.js";
import { loginEndsRepair } from "./routing-failure.js";
import { pickStallRotationIdx } from "./runSupport.js";
import { endingRefusal, retryableTry, tryFailures } from "./transientClassify.js";

type Ctx = Parameters<Parameters<typeof run>[0]["script"]>[0];
type Run = Awaited<ReturnType<typeof run>>;
/** A run's dependencies. Case tables name it: an inline `() => …` there gives `it.each` a cycle. */
type Deps = Parameters<typeof run>[0]["deps"];
type Frame = Record<string, unknown>;

/** The frames of an adapter fixture after its init. */
const signals = (name: string) =>
  readFileSync(
    new URL(`../../harness-claude/fixtures/signals/${name}.jsonl`, import.meta.url),
    "utf8",
  )
    .trim()
    .split("\n")
    .slice(1)
    .map((line) => JSON.parse(line) as Frame);
/** The scripted overload → 401 stream; every other shape here varies its frames.
 * SYNTHETIC is the CLI's own message for the refusal: some streams carry it, some do not. */
const [OVERLOAD, SYNTHETIC, REFUSED] = signals("scripted-overload-then-401") as [
  Frame,
  Frame,
  Frame,
];
/** An organization's final denial in the CLI's own words, with no HTTP status. */
const ORG_DISABLED = signals("org-disabled-subscription");
const FULL_CONTEXT = signals("terminal-prompt-too-long");
const TURN_CAP: Frame = {
  type: "result",
  subtype: "error_max_turns",
  is_error: true,
  num_turns: 3,
};
/** The same process begins its next native turn, for a message that was queued. */
const NEXT_TURN: Frame = { type: "system", subtype: "init", session_id: "sid", mcp_servers: [] };
const ANSWER: Frame = { type: "result", subtype: "success", is_error: false, result: "served" };
const notice = (error: string): Frame => ({ ...OVERLOAD, error_status: null, error });
const AUTH_NOTICE = notice("authentication_failed");
const LIMIT_NOTICE = notice("rate_limit");
const SPENT_WINDOW: Frame = {
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", resetsAt: 1_900_000_000, rateLimitType: "seven_day" },
};
/** The model began to act. */
const WORK: Frame = {
  type: "assistant",
  message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }] },
};
/** The CLI summarized the conversation: a turn of its own, with no tool in it. */
const COMPACTED: Frame = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { trigger: "auto", pre_tokens: 1000 },
};
const ORG_DENIED = "oauth_not_allowed_for_organization";
const words = (status: number) => `API Error: ${status} fixture words`;
const ended = (status: number, code?: string): Frame => ({
  ...REFUSED,
  api_error_status: status,
  ...(code ? { api_error_code: code } : {}),
  result: words(status),
});

/** One native Claude try as its adapter reports it: the frames, then exit 1, which the
 * process loop words itself (`core/src/runloop.ts`) when no frame voiced an error. */
const nativeTry = (sessionId: string, frames: readonly Frame[]) =>
  withClaudeVendorFailure(
    (async function* (): AsyncGenerator<HarnessEvent> {
      const parse = withClaudeApiFailureParser(createClaudeParser(), null);
      const own = { session_id: sessionId, ts: new Date().toISOString() };
      let voiced = false;
      for (const frame of frames)
        for (const event of parse(frame, sessionId) ?? []) {
          voiced ||= event.type === "error";
          yield event;
        }
      if (!voiced) yield { type: "error", ...own, error: "claude exited with code 1" };
      const payload = { exit_code: 1, ...(voiced ? { harness_reported_error: true } : {}) };
      yield { type: "completed", ...own, payload };
    })(),
  );
/** What an attempt records of such a try. */
const observed = async (...frames: Frame[]) => {
  const telemetry = createAttemptTelemetry("off", false);
  for await (const event of nativeTry("sid", frames)) observeAttemptTelemetry(telemetry, event);
  return telemetry;
};

const started = (ctx: Ctx) =>
  ctx.emit({ type: "started", payload: { native_session_id: `sid-${ctx.profile}` } });
async function* refused(ctx: Ctx, ...frames: Frame[]): AsyncGenerator<HarnessEvent> {
  yield started(ctx);
  for await (const event of nativeTry(ctx.spec.session_id, frames)) yield ctx.emit({ ...event });
}
function* served(ctx: Ctx): Generator<HarnessEvent> {
  yield started(ctx);
  if (ctx.spec.intent === "implement") {
    writeFileSync(join(ctx.spec.cwd, "served.txt"), "served\n");
    yield ctx.emit({ type: "file_change", payload: { path: "served.txt" } });
  }
  yield ctx.emit({ type: "message", text: "served", final: true });
  yield ctx.emit({ type: "completed" });
}

/** The daemon's own ledger of refused logins behind the run. */
function refusedLogins() {
  const ledger = new CredentialUnusableLedger(undefined, () => false);
  return {
    ledger,
    deps: {
      credentialObserverFactory: (subject: CredentialExecutionSubject) =>
        createCredentialExecutionObserver(ledger, ledger.bind(subject)),
      credentialUnusable: () => ledger.live(),
      credentialEvidence: ledger,
    },
  };
}
/** That ledger once a new sign-in dropped its rows: nothing in it speaks of a refusal. */
const emptiedLedger = (): Deps => ({
  ...refusedLogins().deps,
  credentialUnusable: () => [],
});
const withLedger = (): Deps => refusedLogins().deps;
const noLedger = (): Deps => undefined;
const listed = (...ids: string[]) =>
  ids.map((id) => ({ id, label: null, context_window: null, routes: null }));
const FALLBACK_MODEL = {
  harnessSettings: { fallback_model: "m2" },
  capabilities: { known_models: ["m1", "m2"], plan: true },
  models: async () => listed("m1", "m2"),
};
/** A conversation account `a` holds: its session there and the thread's binding. */
const HELD_BY_A = {
  resumeSessions: { fake: { sessionId: "sid-a", profileId: "a" } },
  threadAccountBindings: { fake: "a" },
};

const failureOf = (o: Run) =>
  RunFailure.parse(
    new ArtifactStore(o.root).readYaml(join(o.result.runDir, "final", "failure.yaml")),
  );
const payloads = (o: Run, type: string) =>
  o.events.filter((event) => event.type === type).map((event) => event.payload);
const called = (o: Run) => o.spawns.map((spawn) => [spawn.profile, spawn.model]);
const FAILING_GATE = {
  tests: [{ program: process.execPath, args: ["-e", "process.exit(1)"], envAllowlist: [] }],
};
const RELOGIN = expect.stringMatching(/^Re-authenticate this harness/);
const RATE_LIMITED = expect.stringMatching(/^The route was rate-limited/);
const OTHER_ROUTE = expect.stringMatching(/^The route refused the requested capability/);
/** A harness that leaves the same work unfinished every round. */
const STALLING = "fake-work-incomplete";
/** How a folder outside Git is captured: as a text patch, where events point, or whole. */
type Folder = { workspaceKind?: "directory"; scopePaths?: string[] };
const PATCHED: Folder = {};
const REPORTED: Folder = { workspaceKind: "directory" };
const WHOLE: Folder = { workspaceKind: "directory", scopePaths: ["."] };

/** An Agent on two harnesses without account rows, in Git or in a plain `folder`; `sent` is
 * who got each round. */
async function onTwoHarnesses(
  next: FakeKind,
  { folder, ...input }: { attempts: number; tests?: typeof FAILING_GATE.tests; folder?: Folder },
  first: HarnessAdapter["run"],
) {
  const sent: string[] = [];
  const harness = (kind: FakeKind, script?: HarnessAdapter["run"]): [string, HarnessAdapter] => {
    const fake = createFakeHarness(kind);
    const answer = script ?? fake.run.bind(fake);
    return [kind, { ...fake, run: (spec) => (sent.push(kind), answer(spec)) }];
  };
  const o = await run({
    mode: "agent",
    profiles: [],
    model: null,
    input: {
      ...input,
      ...(folder ? { repoRoot: tempStoreRoot(), ...folder } : {}),
      harnesses: ["fake-success", next],
      authPreference: "auto",
      effort: undefined,
    },
    deps: { registry: new Map([harness("fake-success", first), harness(next)]) },
    script: function* () {},
  });
  return { ...o, sent };
}

describe("Claude's final HTTP 401 after an overload ends the try as a refused login (#318)", () => {
  it.each([
    ["ask", "no", []],
    ["ask", "a", [SYNTHETIC]],
    ["agent", "no", []],
    ["agent", "a", [SYNTHETIC]],
  ] as const)(
    "%s, %s synthetic message: the pinned account is called once and named as refused",
    async (mode, _message, synthetic) => {
      const { ledger, deps } = refusedLogins();
      const o = await run({
        mode,
        profiles: ["a", "b"],
        pinned: "a",
        deps,
        script: (ctx) => refused(ctx, OVERLOAD, ...synthetic, ended(401)),
      });
      expect(called(o), o.result.summary).toEqual([["a", "m1"]]);
      expect(o.rotated).toEqual([]);
      expect(payloads(o, "route.transient.retry_scheduled")).toEqual([]);
      expect(payloads(o, "route.transient.exhausted")).toMatchObject([
        { category: "auth_failed", retries: 0 },
      ]);
      expect(o.resumable).toMatchObject({ cause: "other" });
      const failure = failureOf(o);
      expect(failure.safeMessage).toContain(words(401));
      expect(failure.nextActions).toContainEqual(RELOGIN);
      expect(failure.poolAttempts).toMatchObject([{ profileId: "a", category: "auth_failed" }]);
      expect(ledger.live()).toMatchObject([
        { profile_id: "a", model: null, code: "auth_revoked", detail: "authentication_failed" },
      ]);
    },
  );

  it("neither the run's own fallback model nor the next pinned run calls that login again", async () => {
    const { deps } = refusedLogins();
    const pinned = () =>
      run({
        mode: "ask",
        profiles: ["a", "b"],
        pinned: "a",
        deps,
        ...FALLBACK_MODEL,
        script: (ctx) => refused(ctx, OVERLOAD, ended(401)),
      });
    const first = await pinned();
    expect(called(first), first.result.summary).toEqual([["a", "m1"]]);
    expect(failureOf(first).nextActions).toContainEqual(RELOGIN);
    const next = await pinned();
    expect(called(next), next.result.summary).toEqual([]);
    expect(next.result.lifecycle).toBe("failed");
  }, 60_000);

  it.each([
    ["HTTP 401 and no ledger", noLedger, ended(401), 401],
    ["HTTP 401 and an emptied ledger", emptiedLedger, ended(401), 401],
    ["an organization's denial and no ledger", noLedger, ended(403, ORG_DENIED), 403],
  ] as const)(
    "%s: the fallback model never calls the only account again",
    async (_shape, deps, final, status) => {
      const o = await run({
        mode: "ask",
        profiles: ["a"],
        deps: deps(),
        ...FALLBACK_MODEL,
        script: (ctx) => refused(ctx, OVERLOAD, final),
      });
      expect(called(o), o.result.summary).toEqual([["a", "m1"]]);
      expect(payloads(o, "route.fallback.started")).toEqual([]);
      expect(failureOf(o).safeMessage).toContain(words(status));
    },
  );

  it.each([
    ["after its work began", {}, [WORK, OVERLOAD, ended(401)], "a"],
    ["after its context was compacted", {}, [COMPACTED, OVERLOAD, ended(401)], "a"],
    [
      "of an API key without an account row",
      { apiKeyReady: true, input: { authPreference: "api_key" as const } },
      [OVERLOAD, ended(401)],
      UNPINNED,
    ],
  ] as const)(
    "a refusal %s also ends the run's fallback model",
    async (_shape, scenario, frames, account) => {
      const o = await run({
        mode: "ask",
        profiles: ["a", "b"],
        deps: refusedLogins().deps,
        ...FALLBACK_MODEL,
        ...scenario,
        script: (ctx) => (ctx.profile === account ? refused(ctx, ...frames) : served(ctx)),
      });
      expect(called(o), o.result.summary).toEqual([[account, "m1"]]);
      expect(payloads(o, "route.fallback.started")).toEqual([]);
      expect(failureOf(o).nextActions).toContainEqual(RELOGIN);
    },
  );

  it.each([
    ["a first message", {}, null, withLedger],
    ["a first message, no ledger", {}, null, noLedger],
    ["a first message, an emptied ledger", {}, null, emptiedLedger],
    ["a conversation held by that account", HELD_BY_A, "sid-a", withLedger],
    ["a conversation held by that account, no ledger", HELD_BY_A, "sid-a", noLedger],
  ] as const)(
    "%s: a refusal before any work leaves the fallback model to another account that serves it",
    async (_shape, input, resume, deps) => {
      const storeRoot = tempStoreRoot();
      seedSession(storeRoot, "a", "sid-a");
      const o = await run({
        mode: "ask",
        profiles: ["a", "b"],
        storeRoot,
        deps: deps(),
        ...FALLBACK_MODEL,
        input,
        models: async (account) => (account === "b" ? listed("m2") : listed("m1", "m2")),
        script: (ctx) => (ctx.profile === "a" ? refused(ctx, OVERLOAD, ended(401)) : served(ctx)),
      });
      expect(
        o.spawns.map((spawn) => [spawn.profile, spawn.model, spawn.resume]),
        o.result.summary,
      ).toEqual([
        ["a", "m1", resume],
        ["b", "m2", null],
      ]);
      expect(o.result.lifecycle).toBe("succeeded");
    },
  );

  it.each([
    ["ask", [OVERLOAD, SYNTHETIC, ended(401)]],
    ["agent", [OVERLOAD, ended(401), NEXT_TURN, LIMIT_NOTICE]],
  ] as const)("an unpinned %s goes straight to the next account", async (mode, frames) => {
    const o = await run({
      mode,
      profiles: ["a", "b"],
      script: (ctx) => (ctx.profile === "a" ? refused(ctx, ...frames) : served(ctx)),
    });
    expect(called(o), o.result.summary).toEqual([
      ["a", "m1"],
      ["b", "m1"],
    ]);
    expect(o.rotated).toMatchObject([
      {
        from_profile_id: "a",
        to_profile_id: "b",
        reason: "structural_pre_progress_failure",
        retry_delay_ms: null,
      },
    ]);
    expect(o.result.lifecycle).toBe("succeeded");
  });

  it.each([
    ["no ledger", noLedger],
    ["an emptied ledger", emptiedLedger],
  ] as const)(
    "%s: a refused login stays out of the whole Ask while the others take their turns",
    async (_shape, deps) => {
      const o = await run({
        mode: "ask",
        profiles: ["a", "b", "c"],
        deps: deps(),
        ...FALLBACK_MODEL,
        script: async function* (ctx) {
          if (ctx.profile === "a") return yield* refused(ctx, OVERLOAD, ended(401));
          if (ctx.profile === "c" && ctx.model === "m2") return yield* served(ctx);
          yield started(ctx);
          yield* ctx.model === "m1" ? crash(ctx.emit) : limit(ctx.emit);
        },
      });
      expect(called(o), o.result.summary).toEqual([
        ["a", "m1"],
        ["b", "m1"],
        ["c", "m1"],
        ["b", "m2"],
        ["c", "m2"],
      ]);
      expect(o.result.lifecycle).toBe("succeeded");
    },
  );

  it("the next account's and the fallback model's own failures never speak of that login", async () => {
    const o = await run({
      mode: "ask",
      profiles: ["a", "b"],
      deps: refusedLogins().deps,
      ...FALLBACK_MODEL,
      script: async function* (ctx) {
        if (ctx.profile === "a") return yield* refused(ctx, OVERLOAD, ended(401));
        yield started(ctx);
        yield* crash(ctx.emit);
      },
    });
    expect(called(o), o.result.summary).toEqual([
      ["a", "m1"],
      ["b", "m1"],
      ["b", "m2"],
    ]);
    expect(payloads(o, "route.transient.exhausted")).toMatchObject([
      { attempt_id: "a01", category: "unknown_harness_error" },
      { attempt_id: "a01-fb", category: "unknown_harness_error" },
    ]);
    const failure = failureOf(o);
    expect(failure.nextActions.join("\n")).not.toMatch(/authenticate|login/i);
    expect(failure.poolAttempts).toMatchObject([
      { attemptId: "a01", profileId: "a", category: "auth_failed" },
      { attemptId: "a01", profileId: "b", category: "unknown_harness_error" },
      { attemptId: "a01-fb", profileId: "b", category: "unknown_harness_error" },
    ]);
  });

  it.each([
    ["agent", "alone", [ended(401)]],
    ["ask", "after an overload", [OVERLOAD, ended(401)]],
  ] as const)(
    "%s: a 401 %s after work began stops there, with no replay on any account",
    async (mode, _shape, frames) => {
      const o = await run({
        mode,
        profiles: ["a", "b"],
        script: (ctx) => refused(ctx, WORK, ...frames),
      });
      expect(called(o), o.result.summary).toEqual([["a", "m1"]]);
      expect(o.rotated).toEqual([]);
      expect(o.resumable).toMatchObject({ cause: "other" });
      expect(failureOf(o).nextActions).toContainEqual(RELOGIN);
    },
  );

  it.each([
    ["ask", "a final HTTP 500", [OVERLOAD, ended(500)]],
    ["agent", "a recovered 401 notice, then a final HTTP 529", [OVERLOAD, AUTH_NOTICE, ended(529)]],
  ] as const)("%s still retries %s on the same account", async (mode, _shape, frames) => {
    const o = await run({
      mode,
      profiles: ["a", "b"],
      pinned: "a",
      maxRetries: 1,
      script: (ctx) => (ctx.tryOfProfile === 1 ? refused(ctx, ...frames) : served(ctx)),
    });
    expect(called(o), o.result.summary).toEqual([
      ["a", "m1"],
      ["a", "m1"],
    ]);
    expect(payloads(o, "route.transient.retry_scheduled")).toHaveLength(1);
    expect(o.result.lifecycle).toBe("succeeded");
  });

  const LIMIT_AFTER_401 = [ended(401), NEXT_TURN, LIMIT_NOTICE];
  const LIMIT_BEFORE_ORG = [LIMIT_NOTICE, ...ORG_DISABLED];
  it.each([
    ["ask", "before the final 401", [LIMIT_NOTICE, ended(401)], RELOGIN],
    ["ask", "after the final 401", LIMIT_AFTER_401, RELOGIN],
    ["agent", "after the final 401", LIMIT_AFTER_401, RELOGIN],
    ["plan", "after the final 401", LIMIT_AFTER_401, RELOGIN],
    ["ask", "before an organization's denial with no HTTP status", LIMIT_BEFORE_ORG, OTHER_ROUTE],
    ["agent", "before an organization's denial with no HTTP status", LIMIT_BEFORE_ORG, OTHER_ROUTE],
    ["plan", "before an organization's denial with no HTTP status", LIMIT_BEFORE_ORG, OTHER_ROUTE],
  ] as const)(
    "%s: a rate-limit notice %s neither replays the login nor names a quota window",
    async (mode, _shape, frames, remedy) => {
      const o = await run({
        mode,
        profiles: ["a", "b"],
        pinned: "a",
        capabilities: { plan: true },
        script: (ctx) => refused(ctx, ...frames),
      });
      expect(called(o), o.result.summary).toEqual([["a", "m1"]]);
      if (mode !== "plan") expect(o.resumable).toMatchObject({ cause: "other" });
      const failure = failureOf(o);
      expect(failure.code).not.toBe("subscription_window_exhausted");
      expect(failure.quotaRefusal).toBeUndefined();
      expect(failure.nextActions).toContainEqual(remedy);
    },
  );

  it("Stop during the final 401 starts no further try", async () => {
    const stop = new AbortController();
    const o = await run({
      mode: "ask",
      profiles: ["a", "b"],
      input: { signal: stop.signal },
      script: async function* (ctx) {
        for await (const event of refused(ctx, OVERLOAD, ended(401))) {
          if (event.type === "error") stop.abort();
          yield event;
        }
      },
    });
    expect(called(o)).toEqual([["a", "m1"]]);
    expect(o.rotated).toEqual([]);
    expect(o.result.lifecycle).toBe("cancelled");
  });
});

describe("an Agent's further rounds never repeat what a refused login stopped (#318)", () => {
  it.each([
    ["before any work", [OVERLOAD, ended(401)]],
    ["after its work began", [WORK, ended(401)]],
  ] as const)("a pinned account refused %s gets no repair round", async (_when, frames) => {
    const o = await run({
      mode: "agent",
      profiles: ["a", "b"],
      pinned: "a",
      input: { attempts: 3 },
      script: (ctx) => refused(ctx, ...frames),
    });
    expect(called(o), o.result.summary).toEqual([["a", "m1"]]);
    expect(o.result.facts.reason).toBe("not_converged");
    const failure = failureOf(o);
    expect(failure.category).toBe("harness_error");
    expect(failure.nextActions).toContainEqual(RELOGIN);
  });

  it.each([
    ["before any work may go to the next harness", [ended(401)], false, "fake-implement", 1],
    ["before any work stays closed once that harness stalls", [ended(401)], false, STALLING, 2],
    ["after its work began goes to none", [WORK, ended(401)], false, "fake-implement", 0],
    ["after a compaction goes to none", [COMPACTED, ended(401)], false, "fake-implement", 0],
    ["after an edit no event told of goes to none", [ended(401)], true, "fake-implement", 0],
  ] as const)("a round refused %s", async (_case, frames, edits, next, rounds) => {
    const o = await onTwoHarnesses(next, { attempts: 4 }, (spec) => {
      if (edits) writeFileSync(join(spec.cwd, "edited.txt"), "half done\n");
      return nativeTry(spec.session_id, frames);
    });
    expect(o.sent, o.result.summary).toEqual(["fake-success", ...Array(rounds).fill(next)]);
    expect(o.result.lifecycle).toBe(rounds > 0 ? "succeeded" : "failed");
  });

  /** Round one leaves a file and, with no event, a binary; its check fails. Round two is refused,
   * and before that changed the binary's bytes (`edits`), also with no event. */
  const refusedInRoundTwo = (edits: boolean, folder?: Folder) => {
    let round = 0;
    return onTwoHarnesses("fake-implement", { attempts: 3, ...FAILING_GATE, folder }, (spec) => {
      round += 1;
      if (round === 1 || edits) writeFileSync(join(spec.cwd, "image.bin"), Buffer.from([0, round]));
      if (round === 1) return createFakeHarness("fake-implement").run(spec);
      return nativeTry(spec.session_id, [ended(401)]);
    });
  };

  it.each([
    ["found the last round's files as they were may go to the next harness", undefined, false, 1],
    ["changed them with no event goes to none", undefined, true, 0],
    ["found a whole folder as it was may go to the next harness", WHOLE, false, 1],
    ["changed a whole folder with no event goes to none", WHOLE, true, 0],
  ] as const)("a second round refused after it %s", async (_case, folder, edits, rounds) => {
    const o = await refusedInRoundTwo(edits, folder);
    expect(o.sent, o.result.summary).toEqual([
      "fake-success",
      "fake-success",
      ...Array(rounds).fill("fake-implement"),
    ]);
    expect(o.result.facts.checks).toBe("failed");
  });

  it.each([
    ["a folder captured only where events point", REPORTED, "final/files/manifest.json"],
    ["a text patch that only names a binary", PATCHED, "patch.diff"],
  ] as const)("a second round's change missed by %s goes to none", async (_case, folder, view) => {
    const o = await refusedInRoundTwo(true, folder);
    expect(o.sent, o.result.summary).toEqual(["fake-success", "fake-success"]);
    // The two rounds' captures read the same, so equality alone proves nothing here.
    const saved = (id: string) => readFileSync(join(o.result.runDir, "attempts", id, view), "utf8");
    expect(saved("a02")).toBe(saved("a01"));
  });

  const files = (isolation: string, scopePaths: string[], sha: string, same: boolean | null) => ({
    files: { manifestSha256: sha, noChanges: same, manifest: { isolation, scopePaths } },
  });
  const copy = (sha: string) => files("envelope", [], sha, false);
  const NO_PATCH = { diff: "" };
  const BINARY = { diff: "Binary files a/image.bin and b/image.bin differ\n" };
  const UNCAPTURED = { captureRefusal: {} };
  it.each([
    ["a whole folder as the run found it", false, undefined, files("live", ["."], "1", true)],
    ["a whole folder it changed", true, undefined, files("live", ["."], "1", false)],
    ["a folder captured only where events point", true, undefined, files("live", [], "1", null)],
    ["no text patch", false, undefined, NO_PATCH],
    ["a text patch that only names a binary", true, undefined, BINARY],
    ["no word on its own work", true, undefined, { ...NO_PATCH, worked: undefined }],
    ["the last round's isolated copy as it was", false, copy("1"), copy("1")],
    ["another isolated copy", true, copy("1"), copy("2")],
    ["no text patch, as the last round", false, NO_PATCH, NO_PATCH],
    ["no capture", true, copy("1"), UNCAPTURED],
    ["a copy after a round with no capture", true, UNCAPTURED, copy("1")],
  ] as const)("a refused round that left %s ends the work: %s", async (_case, ends, last, left) => {
    const telemetry = await observed(ended(401));
    const own = { diff: "", harnessId: "claude", worked: false, telemetry };
    const round = (capture: object) => ({ ...own, ...capture }) as unknown as CandidateRun;
    const denied = new Set<string>();
    expect(loginEndsRepair(round(left), last && round(last), denied)).toBe(ends);
    expect([...denied]).toEqual(["claude"]);
  });

  it.each([
    ["the ledger still holds goes to the other account", {}, withLedger, ["b"]],
    ["a newer sign-in cleared may use that login", {}, emptiedLedger, ["a"]],
    ["of its pinned login sends nothing", { pinned: "a" }, withLedger, []],
  ] as const)("a race's synthesis after a refusal %s", async (_case, pin, deps, accounts) => {
    const merged: string[] = [];
    const o = await run({
      mode: "agent",
      profiles: ["a", "b"],
      ...pin,
      capabilities: { synthesize: true },
      deps: deps(),
      input: { inPlace: false, n: 3, synthesis: "always", review: true },
      script: (ctx) => {
        if (ctx.spec.intent === "synthesize") merged.push(ctx.profile);
        // Of three candidates one is refused; no usage in the others' answers clears that.
        else if (ctx.profile === "a" && ctx.tryOfProfile === 1) return refused(ctx, ended(401));
        return served(ctx);
      },
    });
    expect(merged, o.result.summary).toEqual(accounts);
    expect(o.result.lifecycle).toBe("succeeded");
  });

  it("a failed synthesis never counts the ledger's excluded login as its own try", async () => {
    const merged: string[] = [];
    const o = await run({
      mode: "agent",
      profiles: ["a", "b"],
      rotationEligible: ["b"],
      capabilities: { synthesize: true },
      deps: withLedger(),
      input: {
        inPlace: false,
        n: 3,
        synthesis: "always",
        review: true,
        threadId: "thread",
        threadAccountBindings: { fake: "a" },
      },
      script: async function* (ctx) {
        if (ctx.spec.intent === "synthesize") {
          merged.push(ctx.profile);
          yield* limit(ctx.emit);
        } else if (ctx.profile === "a" && ctx.tryOfProfile === 1) yield* refused(ctx, ended(401));
        else yield* served(ctx);
      },
    });
    expect(merged, o.result.summary).toEqual(["b"]);
    const exhausted = o.events.find(
      (event) =>
        event.type === "route.profile.rotation_exhausted" &&
        event.payload["attempt_id"] === "synth",
    );
    expect(exhausted?.payload["candidates"]).toMatchObject([
      { profile_id: "a", rejected: "not_in_rotation_policy" },
      { profile_id: "b", rejected: "current" },
    ]);
  });

  it("a stalled repair with nowhere else to go never picks the refused harness", () => {
    const quota = {
      bindingPaceSlack: () => null,
      cooldownActive: (id: string) => id === "cooling",
    };
    const pick = (denied: readonly string[]) =>
      pickStallRotationIdx(
        ["refused", "stalled", "cooling"],
        1,
        repairRotation(quota, undefined, new Set(denied)),
        new Set(["refused", "stalled"]),
      );
    expect(pick([])).toBe(0);
    expect(pick(["refused"])).toBe(1);
  });

  it.each([
    ["the ledger", withLedger],
    ["no ledger", noLedger],
  ] as const)(
    "%s: a conversation refused at its start is repaired on the account that took over",
    async (_shape, deps) => {
      const storeRoot = tempStoreRoot();
      seedSession(storeRoot, "a", "sid-a");
      const o = await run({
        mode: "agent",
        profiles: ["a", "b"],
        storeRoot,
        deps: deps(),
        input: { attempts: 2, ...FAILING_GATE, ...HELD_BY_A },
        script: (ctx) => (ctx.profile === "a" ? refused(ctx, ended(401)) : served(ctx)),
      });
      expect(
        o.spawns.map((spawn) => [spawn.profile, spawn.resume]),
        o.result.summary,
      ).toEqual([
        ["a", "sid-a"],
        ["b", null],
        ["b", null],
      ]);
      expect(o.result.facts.checks).toBe("failed");
    },
  );

  it.each([
    ["no ledger", noLedger],
    ["an emptied ledger", emptiedLedger],
    // The harness has account credits, so each repair admits its account anew.
    ["no ledger, a fresh admission", (): Deps => ({ accountCredits: () => undefined })],
  ] as const)(
    "%s: a refused login stays out of the repairs and of their own account changes",
    async (_shape, deps) => {
      const probes: string[] = [];
      const o = await run({
        mode: "agent",
        profiles: ["a", "b", "c"],
        storeRoot: tempStoreRoot(),
        deps: deps(),
        input: { attempts: 2, ...FAILING_GATE },
        onProbe: (id) => {
          probes.push(id);
        },
        script: async function* (ctx) {
          if (ctx.profile === "a") return yield* refused(ctx, ended(401));
          if (ctx.profile === "c" || ctx.tryOfProfile === 1) return yield* served(ctx);
          // Count only the checks after B starts its repair and hits the limit.
          probes.length = 0;
          yield started(ctx);
          yield* limit(ctx.emit);
        },
      });
      expect(
        o.spawns.map((spawn) => spawn.profile),
        o.result.summary,
      ).toEqual(["a", "b", "b", "c"]);
      expect(probes).toContain("c");
      expect(probes).not.toContain("a");
      expect(o.result.facts.checks).toBe("failed");
    },
  );

  it.each([
    ["one candidate", {}, { phase: "arbitration", category: "harness_error" }],
    ["repair rounds", { attempts: 2 }, { category: "harness_error" }],
  ] as const)(
    "%s: a login refused after a file changed keeps the file and names the login",
    async (_lane, input, record) => {
      const o = await run({
        mode: "agent",
        profiles: ["a", "b"],
        input,
        script: async function* (ctx) {
          writeFileSync(join(ctx.spec.cwd, "edited.txt"), "half done\n");
          yield* refused(ctx, WORK, ended(401));
        },
      });
      expect(called(o), o.result.summary).toEqual([["a", "m1"]]);
      expect(readFileSync(join(o.root, "edited.txt"), "utf8")).toBe("half done\n");
      const failure = failureOf(o);
      expect(failure).toMatchObject(record);
      expect(failure.safeMessage).toContain(words(401));
      expect(failure.nextActions).toContainEqual(RELOGIN);
      expect(failure.poolAttempts).toMatchObject([{ profileId: "a", category: "auth_failed" }]);
    },
  );
});

it("keeps Claude's Opus reset in rotation, failure and resume before the registry sees it", async () => {
  const now = Math.floor(Date.now() / 1000);
  const at = (hours: number) => new Date((now + hours * 3600) * 1000).toISOString();
  const subject = {
    harness: "claude",
    credential_route: "vendor_native",
    plan_label: null,
  } as const;
  let working = false;
  const o = await run({
    mode: "ask",
    harnessId: "claude",
    model: null,
    profiles: ["a", "b"],
    headroomThreshold: 0.9,
    deps: {
      quotaAbsences: () => [
        {
          subject: { ...subject, subject_id: "b" },
          reason: "auth_revoked",
          observed_at: at(0),
          detail: "signed out",
        },
      ],
      quotaSnapshots: () =>
        working
          ? [
              {
                subject: { ...subject, subject_id: "a" },
                source: "claude_oauth_usage",
                observed_at: at(0),
                freshness: "fresh",
                constraints: [
                  {
                    id: "five_hour",
                    label: "5 hour",
                    used_ratio: 0.95,
                    window_seconds: 18000,
                    resets_at: at(1),
                    cooldown_until: null,
                  },
                ],
              },
            ]
          : [],
    },
    script: (ctx) => {
      working = true;
      return refused(
        ctx,
        WORK,
        {
          type: "rate_limit_event",
          rate_limit_info: {
            status: "rejected",
            resetsAt: now + 10800,
            rateLimitType: "seven_day_opus",
          },
        },
        ended(429),
      );
    },
  });
  expect(called(o), o.result.summary).toEqual([["a", null]]);
  expect.soft(payloads(o, "route.profile.rotation_exhausted")[0]?.candidates).toMatchObject([
    { profile_id: "a", resets_at: at(3) },
    { profile_id: "b", unusable: { code: "auth_revoked" } },
  ]);
  expect.soft(failureOf(o)).toMatchObject({ code: "credential_pool_exhausted", resetsAt: at(3) });
  expect(o.resumable).toMatchObject({ cause: "pool_exhausted", resetsAt: at(3) });
});

describe("a 401 Claude was still retrying never explains its final HTTP 500 (#318)", () => {
  const FAILED = [OVERLOAD, AUTH_NOTICE, ended(500)];

  it.each([
    ["ask", ["m1", "m1", "m2", "m2"]],
    ["agent", ["m1", "m1"]],
    ["plan", ["m1"]],
  ] as const)(
    "a pinned %s keeps every try a server error allows and blames no login",
    async (mode, models) => {
      const { ledger, deps } = refusedLogins();
      const o = await run({
        mode,
        profiles: ["a", "b"],
        pinned: "a",
        maxRetries: 1,
        deps,
        ...FALLBACK_MODEL,
        script: (ctx) => refused(ctx, ...FAILED),
      });
      expect(called(o), o.result.summary).toEqual(models.map((model) => ["a", model]));
      const failure = failureOf(o);
      expect(failure.safeMessage).toContain(words(500));
      expect(failure.nextActions).not.toContainEqual(RELOGIN);
      // A plan keeps no row per account try.
      expect(failure.poolAttempts.map((row) => row.category)).toEqual(
        mode === "plan" ? [] : models.map(() => "unknown_harness_error"),
      );
      expect(ledger.live()).toEqual([]);
    },
  );

  it.each(["ask", "agent"] as const)(
    "%s: a window spent before that 401 still explains the final HTTP 429",
    async (mode) => {
      const { ledger, deps } = refusedLogins();
      const o = await run({
        mode,
        profiles: ["a", "b"],
        deps,
        script: (ctx) => refused(ctx, SPENT_WINDOW, AUTH_NOTICE, ended(429)),
      });
      expect(called(o), o.result.summary).toEqual([
        ["a", "m1"],
        ["b", "m1"],
      ]);
      const failure = failureOf(o);
      expect(failure.code).toBe("credential_pool_exhausted");
      expect(failure.nextActions).toContainEqual(RATE_LIMITED);
      expect(failure.poolAttempts.map((row) => row.category)).toEqual([
        "rate_limited",
        "rate_limited",
      ]);
      expect(ledger.live()).toEqual([]);
    },
  );

  it.each(["ask", "agent"] as const)(
    "%s: work already begun goes on in its own session on the same account",
    async (mode) => {
      const storeRoot = tempStoreRoot();
      seedSession(storeRoot, "a", "sid-a");
      const o = await run({
        mode,
        profiles: ["a", "b"],
        storeRoot,
        deps: refusedLogins().deps,
        script: (ctx) => (ctx.tryOfProfile === 1 ? refused(ctx, WORK, ...FAILED) : served(ctx)),
      });
      expect(
        o.spawns.map((spawn) => [spawn.profile, spawn.resume]),
        o.result.summary,
      ).toEqual([
        ["a", null],
        ["a", "sid-a"],
      ]);
      expect(o.receipts).toMatchObject([{ carrier: "native", cause: "transport", memory: "full" }]);
      expect(o.result.lifecycle).toBe("succeeded");
    },
  );
});

describe("what ended a native try", () => {
  it.each([
    ["overload, final 401", [OVERLOAD, ended(401)], false, "auth_failed"],
    [
      "overload, synthetic message, final 401",
      [OVERLOAD, SYNTHETIC, ended(401)],
      false,
      "auth_failed",
    ],
    ["final 401 alone", [ended(401)], false, "auth_failed"],
    ["rate-limit notice, final 401", [LIMIT_NOTICE, ended(401)], false, "auth_failed"],
    [
      "overload, the organization's exact final denial",
      [OVERLOAD, ended(403, ORG_DENIED)],
      false,
      "capability_refused",
    ],
    [
      "overload, the exact final verification hold",
      [OVERLOAD, ended(403, "verification_required")],
      false,
      "capability_refused",
    ],
    ["overload, 401 notice", [OVERLOAD, AUTH_NOTICE], true, undefined],
    ["overload, 401 notice, final 500", [OVERLOAD, AUTH_NOTICE, ended(500)], true, undefined],
    ["401 notice alone", [AUTH_NOTICE], false, undefined],
    ["overload, final 400", [OVERLOAD, ended(400)], true, undefined],
    ["overload, final 403 with no code", [OVERLOAD, ended(403)], true, undefined],
    ["overload, final 500", [OVERLOAD, ended(500)], true, undefined],
    ["overload, final 529", [OVERLOAD, ended(529)], true, undefined],
    ["final 401, then a new overload", [ended(401), OVERLOAD], false, "auth_failed"],
  ] as const)("%s", async (_shape, frames, retryable, refusal) => {
    const failures = tryFailures(await observed(...frames));
    expect(retryableTry(failures)).toBe(retryable);
    expect(endingRefusal(failures)?.category).toBe(refusal);
  });

  it.each([
    ["401 notice, final 500", [AUTH_NOTICE, ended(500)], "unknown_harness_error", []],
    [
      "401 notice, spent window, final 429",
      [AUTH_NOTICE, SPENT_WINDOW, ended(429)],
      "rate_limited",
      [],
    ],
    [
      "spent window, 401 notice, final 429",
      [SPENT_WINDOW, AUTH_NOTICE, ended(429)],
      "rate_limited",
      [],
    ],
    [
      "spent window, 401 notice, final 500",
      [SPENT_WINDOW, AUTH_NOTICE, ended(500)],
      "unknown_harness_error",
      [],
    ],
    [
      "401 notice, final 403 with no code",
      [AUTH_NOTICE, ended(403)],
      "auth_failed",
      ["auth_revoked"],
    ],
    ["401 notice, exit", [AUTH_NOTICE], "auth_failed", ["auth_revoked"]],
    [
      "spent window, 401 notice, exit",
      [SPENT_WINDOW, AUTH_NOTICE],
      "auth_failed",
      ["auth_revoked"],
    ],
    [
      "401 notice, the organization's exact final denial",
      [AUTH_NOTICE, ended(403, ORG_DENIED)],
      "capability_refused",
      ["capability_refused"],
    ],
    [
      "organization notice, final 401",
      [notice("oauth_org_not_allowed"), ended(401)],
      "auth_failed",
      ["auth_revoked"],
    ],
    ["401 notice, work, exit", [AUTH_NOTICE, WORK], "process_crash", []],
    ["401 notice, the turn cap", [AUTH_NOTICE, TURN_CAP], "unknown_harness_error", []],
    ["401 notice, a full context", [AUTH_NOTICE, ...FULL_CONTEXT], "process_crash", []],
    [
      "final 401, 401 notice, final 500",
      [ended(401), AUTH_NOTICE, ended(500)],
      "auth_failed",
      ["auth_revoked"],
    ],
    ["final 401, a bare backoff", [ended(401), LIMIT_NOTICE], "auth_failed", ["auth_revoked"]],
    [
      "final 401, organization notice",
      [ended(401), notice("oauth_org_not_allowed")],
      "auth_failed",
      ["auth_revoked"],
    ],
    ["final 401, trailing work", [ended(401), WORK], "auth_failed", ["auth_revoked"]],
    [
      "final 401, another turn that gets no answer",
      [ended(401), NEXT_TURN, OVERLOAD],
      "auth_failed",
      ["auth_revoked"],
    ],
    [
      "final 401, another turn's answer",
      [ended(401), NEXT_TURN, ANSWER],
      "unknown_harness_error",
      [],
    ],
    [
      "final 401, spent window, final 429",
      [ended(401), SPENT_WINDOW, ended(429)],
      "rate_limited",
      [],
    ],
    ["final 500, 401 notice", [ended(500), AUTH_NOTICE], "auth_failed", ["auth_revoked"]],
    [
      "organization notice, 401 notice, final 500",
      [notice("oauth_org_not_allowed"), AUTH_NOTICE, ended(500)],
      "capability_refused",
      ["capability_refused"],
    ],
    [
      "billing notice, 401 notice, final 500",
      [notice("billing_error"), AUTH_NOTICE, ended(500)],
      "config_error",
      [],
    ],
  ] as const)(
    "%s: the record, the ledger and the differential name one cause",
    async (_shape, frames, category, codes) => {
      const failures = tryFailures(await observed(...frames));
      expect(dominantHarnessFailureCategory(failures)).toBe(category);
      const { ledger, deps } = refusedLogins();
      const subject = { harnessId: "claude", profileId: "a", requestedModel: "m1" };
      const observer = deps.credentialObserverFactory({ ...subject, route: "vendor_native" });
      for await (const event of nativeTry("sid", frames)) observer.observe(event);
      observer.finish();
      expect(ledger.live().map((row) => row.code)).toEqual(codes);
      const verdict = await differentialSubjectVerdict({
        harnessId: "claude",
        profile: null,
        model: "m1",
        route: "vendor_native",
        quota: { snapshots: [], absences: [] },
        transients: failures,
      });
      expect(verdict?.code).toBe(codes[0]);
    },
  );

  it.each([
    ["the final 401 ends", [ended(401)], true],
    ["an organization's denial with no HTTP status ends", ORG_DISABLED, true],
    ["a 401 notice keeps", [AUTH_NOTICE], false],
  ] as const)("%s a limit seen before it", async (_shape, frames, ends) => {
    const events: HarnessEvent[] = [];
    for await (const event of nativeTry("sid", frames)) events.push(event);
    expect(events.some(endsPendingLimit)).toBe(ends);
  });

  it("the next native try inherits neither the refusal nor its category", async () => {
    const telemetry = await observed(OVERLOAD, ended(401));
    expect(dominantHarnessFailureCategory(tryFailures(telemetry))).toBe("auth_failed");
    beginNativeRetry(telemetry);
    expect(tryFailures(telemetry)).toEqual([]);
    for await (const event of nativeTry("sid", [OVERLOAD, ended(500)]))
      observeAttemptTelemetry(telemetry, event);
    expect(retryableTry(tryFailures(telemetry))).toBe(true);
    expect(dominantHarnessFailureCategory(tryFailures(telemetry))).toBe("unknown_harness_error");
    // The attempt's record still holds both tries.
    expect(telemetry.transientFailures.map((f) => f.category)).toContain("auth_failed");
  });
});
