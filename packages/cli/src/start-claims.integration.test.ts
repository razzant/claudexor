/**
 * Start claims over the real control API (razzant/ouroboros#5147): SQL owners, daemon socket
 * RPC, HTTP routes and thread services. The job runner and most preflights are synthetic;
 * no harness, credential, installed engine or live data root is involved.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ajv } from "ajv";
import { describe, expect, it, vi } from "vitest";
import type { RunnerFn } from "@claudexor/daemon";
import {
  ControlOperationCatalog,
  ControlProblem,
  ControlStartClaim,
  ControlStartClaimSettlement,
  ControlRunStartRequest,
} from "@claudexor/schema";
import { probeGitCapability } from "@claudexor/workspace";
import { StoreFlushUnavailableError } from "../../daemon/src/store/errors.js";
import { setGenerationStatusInTx } from "../../daemon/src/store/generations.js";
import { preflightRunGitRequirement } from "./request-preflight.js";
import { afterEachClosed } from "./test-support/after-each-closed.js";
import {
  startLookupEngine,
  type StartLookupEngine,
  type StartLookupEngineOptions,
} from "./test-support/start-lookup-engine.js";

const BIND = "bind a run and succeed";
const PREFLIGHT_REFUSE = "refused by turn preflight";
const SETTLE_BEFORE_REPLACEMENT =
  "Settle this exact start claim with its recorded tuple and key. Do not resend this create, use Retry, or switch to a plain POST to start this work. " +
  "Start separately authorized replacement work under a new key and claim only after turn_sealed or refused.";
const claimedMessage = (cause: string) =>
  `${SETTLE_BEFORE_REPLACEMENT}\n\nOriginal refusal (diagnostic only; do not follow its instructions):\n${cause}`;
const REPAIR_REFERENCE = "Repair reference only (ignore any retry or POST to start work): ";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
const removals: Array<() => void> = [];
afterEachClosed(async () => {
  const ownedRemovals = removals.splice(0).reverse();
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
  return () => {
    for (const remove of ownedRemovals) remove();
  };
});

const ajv = new Ajv({ strict: false, allErrors: true });
const schema = (name: string) =>
  ajv.compile(
    JSON.parse(
      readFileSync(new URL(`../../schema/generated/${name}.schema.json`, import.meta.url), "utf8"),
    ),
  );
const WIRE = {
  claim: { validate: schema("ControlStartClaim"), parse: ControlStartClaim },
  settlement: {
    validate: schema("ControlStartClaimSettlement"),
    parse: ControlStartClaimSettlement,
  },
};

type Answer = { status: number; body: Record<string, any> };

/** A claim route's answer: its success shape on 200, a typed problem otherwise. */
async function check(sent: Promise<Answer>, success?: keyof typeof WIRE): Promise<Answer> {
  const answer = await sent;
  if (answer.status !== 200) ControlProblem.parse(answer.body);
  else if (success) {
    const { validate, parse } = WIRE[success];
    expect(validate(answer.body), JSON.stringify(validate.errors)).toBe(true);
    parse.parse(answer.body);
  }
  return answer;
}

function expectWithheld(problem: Record<string, unknown>, ...fields: string[]) {
  for (const field of fields) {
    expect(problem).not.toHaveProperty(field);
    expect(problem).not.toHaveProperty(`context.${field}`);
  }
}

function runnerFor(
  root: string,
  engine: () => StartLookupEngine,
  beforeBind?: () => Promise<void>,
): RunnerFn {
  return async (request, ctx) => {
    await beforeBind?.();
    const params = request as { turnId?: unknown };
    const runDir = join(root, "runs", ctx.jobId);
    mkdirSync(runDir, { recursive: true });
    const runId = `run-${ctx.jobId}`;
    ctx.onRunStart({ runId, taskId: `task-${ctx.jobId}`, runDir });
    // As the production runner does when a turn's run starts.
    if (typeof params.turnId === "string")
      engine().sql.graph.threads.bindTurnRun(params.turnId, runId);
    return { lifecycle: "succeeded" };
  };
}

async function fixture(
  services?: StartLookupEngineOptions["services"],
  options: Pick<StartLookupEngineOptions, "storeId"> = {},
  beforeBind?: () => Promise<void>,
) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-start-claims-")));
  removals.push(() => rmSync(root, { recursive: true, force: true }));
  const engine: StartLookupEngine = await startLookupEngine({
    root,
    ...options,
    runner: runnerFor(root, () => engine, beforeBind),
    services:
      services ??
      ((real) => ({
        ...real,
        validateResources: async () => {},
        preflightRunRequirements: async () => {},
        preflightThreadRunRequirements: async (request: ControlRunStartRequest) => {
          if (request.prompt === PREFLIGHT_REFUSE)
            throw Object.assign(new Error("fixture turn preflight refused"), {
              code: "fixture_preflight_refusal",
              status: 400,
              retryable: false,
            });
        },
      })),
  });
  cleanups.push(() => engine.close());
  return engine;
}

const ask = (prompt: string) => ({ mode: "ask", prompt, scope: { kind: "none" } });
const count = (e: StartLookupEngine, table: string) =>
  (e.sql.store.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const settled = (e: StartLookupEngine, jobId: string, state: string) =>
  vi.waitFor(async () => expect((await e.client.status(jobId)).state).toBe(state), {
    timeout: 10_000,
    interval: 10,
  });
/** The settle a client sends: the claim's recorded tuple under its own key, never a body. */
const settle = (
  e: StartLookupEngine,
  claim: Record<string, any>,
  key: string,
  overrides: Record<string, unknown> = {},
) =>
  e.post(
    `/start-claims/${claim["claimId"]}/settle`,
    {
      storeId: claim["storeId"],
      operation: claim["operation"],
      threadId: claim["threadId"],
      requestDigest: claim["requestDigest"],
      ...overrides,
    },
    key,
  );
const unavailable = () => new StoreFlushUnavailableError(1, "the flusher worker exited");
function pausePreflight() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  cleanups.unshift(() => release());
  return {
    entered,
    release,
    wait: async () => {
      enter();
      await paused;
    },
  };
}

describe("start claims of one-shot runs", () => {
  it("scopes real missing-Git advice for a matched create without changing plain run advice", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-claim-git-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    const e = await fixture((real) => ({
      ...real,
      preflightRunRequirements: (request) =>
        preflightRunGitRequirement(request, {
          gitCapability: () => probeGitCapability({ resolveGit: () => null }),
        }),
    }));
    e.sql.graph.threads.registerProject({ root, idempotencyKey: "git-project", clientId: "test" });
    const body = {
      mode: "agent",
      prompt: BIND,
      access: "workspace_write",
      scope: { kind: "project", root },
    };
    const key = "git-refusal";
    const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
    const plain = await check(e.post("/runs", body, "git-refusal-plain"));
    const repair = "Install Git and make it available on PATH, then retry.";
    expect(plain).toMatchObject({
      status: 503,
      body: {
        code: "git_missing",
        message: "Git is not installed or is not available on this engine's PATH.",
        retryable: true,
        requiredActions: [repair],
        context: { capability: "git", capabilityStatus: "missing" },
      },
    });
    expect(await check(e.post(`/start-claims/${claim["claimId"]}/runs`, body, key))).toEqual({
      ...plain,
      body: {
        ...plain.body,
        message: claimedMessage(plain.body["message"]),
        requiredActions: [SETTLE_BEFORE_REPLACEMENT, REPAIR_REFERENCE + repair],
      },
    });
    expect(count(e, "command")).toBe(0);
  });

  it.each([false, true])(
    "advises settlement after one-shot preflight refuses, without deciding the claim (settle first: %s)",
    async (seal) => {
      const gate = pausePreflight();
      const repair = "Restore the preflight input.";
      const refusal = Object.assign(new Error("fixture run preflight refused"), {
        status: 409,
        code: "fixture_run_preflight_refusal",
        retryable: true,
        requiredActions: [repair],
      });
      const preflight = vi
        .fn(async (): Promise<void> => {
          throw refusal;
        })
        .mockImplementationOnce(gate.wait);
      const e = await fixture((real) => ({ ...real, preflightRunRequirements: preflight }));
      const body = ask(BIND);
      const key = "one-shot-preflight-refused";
      const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
      const path = `/start-claims/${claim["claimId"]}/runs`;
      const delayed = e.post(path, body, key);
      try {
        await gate.entered;
        const answer = await check(e.post(path, body, key));
        expect(answer).toMatchObject({
          status: 409,
          body: {
            code: refusal.code,
            message: claimedMessage(refusal.message),
            retryable: true,
            requiredActions: [SETTLE_BEFORE_REPLACEMENT, REPAIR_REFERENCE + repair],
          },
        });
        expect(answer.body).not.toHaveProperty("context.jobId");
        // The same exception is reused, so plain serialization also detects mutation.
        expect(await check(e.post("/runs", body, "plain-preflight-refused"))).toEqual({
          status: 409,
          body: { ...answer.body, message: refusal.message, requiredActions: [repair] },
        });
        expect(count(e, "command")).toBe(0);
        expect(await check(settle(e, claim, key, { observeOnly: true }))).toMatchObject({
          status: 409,
          body: { code: "start_claim_pending" },
        });
        if (seal) {
          expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
            status: 200,
            body: { status: "refused" },
          });
        }
        gate.release();
        const late = await delayed;
        if (seal) {
          expect(late).toMatchObject({
            status: 409,
            body: { code: "start_claim_settled", retryable: false },
          });
          expect(count(e, "command")).toBe(0);
        } else {
          expect(late.status, JSON.stringify(late.body)).toBe(200);
          expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
            status: 200,
            body: { status: "accepted", handle: { jobId: late.body["jobId"] } },
          });
          expect(count(e, "command")).toBe(1);
        }
      } finally {
        gate.release();
        await delayed;
      }
    },
  );

  it.each([403, 409, 429])(
    "does not infer refusal from HTTP %s on the accepted-command read",
    async (status) => {
      const e = await fixture();
      const body = ask(BIND);
      const key = "start-before-read-failure";
      const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
      const path = `/start-claims/${claim["claimId"]}/runs`;
      const first = await e.post(path, body, key);
      expect(first.status).toBe(200);
      const { jobId } = first.body;
      const read = vi.spyOn(e.client, "findAccepted").mockRejectedValueOnce(
        Object.assign(new Error("failed to observe admission"), {
          status,
          code: status === 409 ? "journal_recovery_required" : "fixture_read_failed",
        }),
      );
      expect(await check(e.post(path, body, key))).toMatchObject({
        status: 503,
        body: {
          code: "idempotency_status_unavailable",
          context: { stage: "lookup_before_preflight" },
          requiredActions: [expect.stringContaining("Settle this exact start claim")],
        },
      });
      expect(read).toHaveBeenCalledTimes(1);
      expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
        status: 200,
        body: { status: "accepted", handle: { jobId } },
      });
      expect(await check(e.post(path, ask("different request"), key))).toMatchObject({
        status: 409,
        body: { code: "start_claim_mismatch" },
      });
      expect(count(e, "command")).toBe(1);
    },
  );

  it("observes the old acceptance after preflight races a removed registration", async () => {
    const gate = pausePreflight();
    const preflight = vi.fn(async () => {});
    preflight.mockImplementationOnce(gate.wait);
    const e = await fixture((real) => ({ ...real, preflightRunRequirements: preflight }));
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-unserved-claim-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    const body = { ...ask(BIND), scope: { kind: "project", root } };
    const key = "unserved-generation";
    const issue = () => check(e.post("/start-claims/runs", body, key), "claim");
    expect(await issue()).toMatchObject({ status: 404, body: { code: "project_not_registered" } });
    const { project } = e.sql.graph.threads.registerProject({
      root,
      idempotencyKey: "p",
      clientId: "fixture",
    });
    const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
    const path = `/start-claims/${claim["claimId"]}/runs`;
    const delayed = e.post(path, body, key);
    try {
      await gate.entered;
      const first = await e.post(path, body, key);
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      const { jobId } = first.body;
      await settled(e, jobId, "succeeded");
      e.sql.graph.threads.removeProject(project.id, new Set());
      gate.release();
      const answer = await check(delayed);
      expect(answer).toMatchObject({
        status: 503,
        body: {
          context: { stage: "enqueue_run" },
          requiredActions: [expect.stringContaining("Settle this exact start claim")],
        },
      });
      expect(answer.body).not.toHaveProperty("context.jobId");
      // The early match is a different route; it must also keep the old custody.
      expect(await check(e.post(path, body, key))).toMatchObject({
        status: 503,
        body: { requiredActions: [expect.stringContaining("Settle")] },
      });
      expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
        status: 200,
        body: {
          status: "accepted_unavailable",
          reason: "generation_unavailable",
          acceptedAs: { kind: "job", id: jobId },
        },
      });
      expect(count(e, "command")).toBe(1);
    } finally {
      gate.release();
      await delayed;
    }
  });

  it("does not assume a pruned plain predecessor has a claim", async () => {
    const e = await fixture();
    const prior = await e.post("/runs", ask(BIND), "plain-predecessor");
    expect(prior.status).toBe(200);
    const { jobId, runId } = prior.body;
    await settled(e, jobId, "succeeded");
    const body = { prompt: "Continue", continueFrom: runId };
    e.sql.graph.commands.findById(jobId)!.prune([jobId]);
    expect(await check(e.post("/start-claims/runs", body, "first-issue"))).toMatchObject({
      status: 410,
      body: {
        code: "continuation_predecessor_not_retained",
        retryable: false,
        message: expect.stringContaining("serving store's run view"),
        requiredActions: [expect.stringContaining("if you have its recorded claim tuple and key")],
      },
    });
    expect(count(e, "start_claim")).toBe(0);
    expect(count(e, "command")).toBe(0);
  });

  it("withholds a claim tuple when the store changes during the issue barrier", async () => {
    let changed = false;
    const e = await fixture(
      (real) => ({
        ...real,
        startClaimsDurable: async () => {
          changed = true;
          throw Object.assign(new Error("old store closing"), {
            code: "store_closed",
            status: 503,
            retryable: false,
          });
        },
      }),
      { storeId: (real) => () => (changed ? "00000000-0000-4000-8000-000000000000" : real()) },
    );
    const result = await check(e.post("/start-claims/runs", ask(BIND), "issue-store-change"));
    expect(result).toMatchObject({
      status: 503,
      body: {
        code: "store_identity_unavailable",
        retryable: true,
        requiredActions: [expect.stringContaining("only claim issuance")],
      },
    });
    expectWithheld(result.body, "claimId", "requestDigest");
    expect(count(e, "start_claim")).toBe(1);
    expect(count(e, "command")).toBe(0);
  });

  it("withholds the exact accepted replay if its status cannot be read", async () => {
    const preflight = vi.fn(async () => {});
    const e = await fixture((real) => ({ ...real, preflightRunRequirements: preflight }));
    const body = ask(BIND);
    const key = "replay-status";
    const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
    const path = `/start-claims/${claim["claimId"]}/runs`;
    const first = await e.post(path, body, key);
    expect(first.status).toBe(200);
    const jobId = first.body["jobId"] as string;
    await settled(e, jobId, "succeeded");
    const status = vi
      .spyOn(e.client, "status")
      .mockRejectedValueOnce(new Error("status read failed"));
    const unreadable = await check(e.post(path, body, key));
    expect(unreadable).toMatchObject({
      status: 503,
      body: {
        code: "idempotency_status_unavailable",
        retryable: true,
        context: { stage: "observe_replay" },
      },
    });
    expect(status).toHaveBeenCalledWith(jobId);
    status.mockRejectedValueOnce(unavailable());
    const barrier = await check(e.post(path, body, key));
    expect(barrier).toMatchObject({ status: 503, body: { code: "store_flush_unavailable" } });
    for (const field of ["jobId", "runId", "context.jobId", "context.runId"]) {
      expect(unreadable.body).not.toHaveProperty(field);
      expect(barrier.body).not.toHaveProperty(field);
    }
    expect(await e.post(path, body, key)).toMatchObject({ status: 200, body: { jobId } });
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(count(e, "command")).toBe(1);
  });

  it("validates the submitted continuation before reading its predecessor, then uses inherited scope", async () => {
    const e = await fixture();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-claim-continue-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    e.sql.graph.threads.registerProject({
      root,
      idempotencyKey: "continue-project",
      clientId: "test",
    });
    const prior = await e.post(
      "/runs",
      { ...ask("prior"), scope: { kind: "project", root } },
      "prior",
    );
    expect(prior.status).toBe(200);
    await settled(e, prior.body["jobId"], "succeeded");
    const body = { prompt: "same conversation", continueFrom: prior.body["runId"] };
    const list = vi.spyOn(e.client, "list");
    list.mockRejectedValueOnce(new Error("backend read failed before issue"));
    const beforeIssue = await check(e.post("/start-claims/runs", body, "continue"));
    expect(beforeIssue).toMatchObject({
      status: 503,
      body: {
        code: "idempotency_status_unavailable",
        retryable: true,
        context: { stage: "continuation_predecessor" },
        requiredActions: [
          expect.stringContaining(
            "retry claim issuance only within the same store and project generation",
          ),
        ],
      },
    });
    expect(count(e, "start_claim")).toBe(0);
    expect(count(e, "command")).toBe(1);
    const claim = (await check(e.post("/start-claims/runs", body, "continue"), "claim")).body;
    const route = `/start-claims/${claim["claimId"]}/runs`;
    list.mockClear().mockRejectedValue(new Error("backend read failed"));
    expect(await check(e.post(route, { ...body, prompt: "changed" }, "continue"))).toMatchObject({
      status: 409,
      body: { code: "start_claim_mismatch", context: { field: "requestDigest" } },
    });
    expect(list).not.toHaveBeenCalled();
    expect(await check(e.post(route, body, "continue"))).toMatchObject({
      status: 503,
      body: {
        code: "idempotency_status_unavailable",
        requiredActions: [expect.stringContaining("Settle this exact start claim")],
      },
    });
    list.mockRestore();
    const next = await e.post(route, body, "continue");
    expect(next.status).toBe(200);
    const job = await e.client.status(next.body["jobId"]);
    expect(job.params).toMatchObject({ scope: { kind: "project", root } });
  });

  it("puts settlement first in the primary message after another key continued the predecessor", async () => {
    const e = await fixture();
    const prior = await e.post("/runs", ask(BIND), "prior");
    expect(prior.status).toBe(200);
    await settled(e, prior.body["jobId"], "succeeded");
    const runId = prior.body["runId"];
    const body = { prompt: BIND, continueFrom: runId };
    const key = "claimed-continuation";
    const issued = await check(e.post("/start-claims/runs", body, key), "claim");
    expect(issued.status).toBe(200);
    const claim = issued.body;
    const successor = await e.post("/runs", body, "other-continuation");
    expect(successor.status).toBe(200);
    await settled(e, successor.body["jobId"], "succeeded");
    const head = successor.body["runId"];
    const cause = `run ${runId} was already continued; continue its head ${head} instead`;
    const repair = `Continue ${head}, the newest run of this continuation chain.`;
    const plain = await check(e.post("/runs", body, "plain-superseded"));
    expect(plain).toMatchObject({
      status: 409,
      body: {
        code: "continuation_superseded",
        message: cause,
        retryable: false,
        requiredActions: [repair],
        context: { runId, head },
      },
    });
    expect(await check(e.post(`/start-claims/${claim["claimId"]}/runs`, body, key))).toEqual({
      ...plain,
      body: {
        ...plain.body,
        message: claimedMessage(cause),
        requiredActions: [SETTLE_BEFORE_REPLACEMENT, REPAIR_REFERENCE + repair],
      },
    });
    expect(count(e, "command")).toBe(2);
    expect((await check(settle(e, claim, key), "settlement")).body.status).toBe("refused");
  });

  it("puts settlement first in the primary message for server-owned retryOf", async () => {
    const e = await fixture();
    const body = { ...ask(BIND), retryOf: "run-source" };
    const key = "claimed-invalid-retry";
    const issued = await check(e.post("/start-claims/runs", body, key), "claim");
    expect(issued.status).toBe(200);
    const cause = "retryOf is server-owned; use POST /runs/:id/retry for Exact Retry";
    const plain = await check(e.post("/runs", body, "plain-invalid-retry"));
    expect(plain).toMatchObject({
      status: 400,
      body: { code: "http_400", message: cause, retryable: false, requiredActions: [] },
    });
    const route = `/start-claims/${issued.body["claimId"]}/runs`;
    expect(await check(e.post(route, body, key))).toEqual({
      ...plain,
      body: {
        ...plain.body,
        message: claimedMessage(cause),
        requiredActions: [SETTLE_BEFORE_REPLACEMENT],
      },
    });
    expect(count(e, "command")).toBe(0);
    expect((await check(settle(e, issued.body, key), "settlement")).body.status).toBe("refused");
  });

  it("does not issue a continuation claim until the predecessor binds its run", async () => {
    const e = await fixture();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-queued-claim-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    e.sql.graph.threads.registerProject({ root, idempotencyKey: "project", clientId: "test" });
    const params = { ...ask(BIND), scope: { kind: "project", root } };
    const commands = e.sql.graph.commands.forRequest(params);
    const id = "queued-predecessor";
    commands.accept({ id, params, idempotencyKey: id, clientId: "control-api" });
    const body = { prompt: "Continue", continueFrom: id };
    const issue = () => check(e.post("/start-claims/runs", body, "continuation"), "claim");
    expect(await issue()).toMatchObject({
      status: 409,
      body: { code: "continuation_predecessor_unbound", retryable: true },
    });
    expect(count(e, "start_claim")).toBe(0);
    expect(await e.post("/runs", body, "legacy")).toMatchObject({
      status: 409,
      body: { code: "predecessor_live" },
    });
    const unbound = "ended-without-run";
    commands.accept({ id: unbound, params, idempotencyKey: unbound, clientId: "control-api" });
    commands.update(unbound, { state: "failed", finishedAt: new Date().toISOString() });
    expect(
      await check(e.post("/start-claims/runs", { ...body, continueFrom: unbound }, "terminal")),
    ).toMatchObject({
      status: 409,
      body: {
        code: "continuation_predecessor_unbound",
        retryable: false,
        message: expect.stringContaining("ended without a run"),
      },
    });
    expect(count(e, "start_claim")).toBe(0);
    commands.update(id, {
      runId: "bound-predecessor",
      state: "succeeded",
      finishedAt: new Date().toISOString(),
    });
    const claim = (await issue()).body;
    expect((await issue()).body).toEqual(claim);
    const next = await e.post(`/start-claims/${claim["claimId"]}/runs`, body, "continuation");
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect((await e.client.status(next.body["jobId"])).params).toMatchObject({
      continueFrom: "bound-predecessor",
      scope: { kind: "project", root },
    });
  });

  it("qualifies a predecessor hidden by a real generation transition without forgetting its accepted continuation", async () => {
    const e = await fixture();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-unserved-predecessor-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    const { project } = e.sql.graph.threads.registerProject({
      root,
      idempotencyKey: "p",
      clientId: "test",
    });
    const prior = await e.post(
      "/runs",
      { ...ask(BIND), scope: { kind: "project", root } },
      "prior",
    );
    expect(prior.status).toBe(200);
    await settled(e, prior.body["jobId"], "succeeded");
    const body = { prompt: "Continue", continueFrom: prior.body["runId"] };
    const key = "next";
    const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
    const path = `/start-claims/${claim["claimId"]}/runs`;
    const first = await e.post(path, body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await settled(e, first.body["jobId"], "succeeded");
    const pid = e.sql.graph.commands.projects.partition(project.id)!.pid;
    e.sql.store.transaction(() => setGenerationStatusInTx(e.sql.store, pid, "recovery_required"));
    expect(count(e, "command")).toBe(2);
    expect(await e.client.list({ id: prior.body["runId"] })).toEqual([]);
    expect(await check(e.post("/start-claims/runs", body, "first-issue"))).toMatchObject({
      status: 410,
      body: { message: expect.stringContaining("serving store's run view") },
    });
    expect(await check(e.post(path, body, key))).toMatchObject({
      status: 410,
      body: { requiredActions: [expect.stringContaining("Settle this exact start claim")] },
    });
    expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
      status: 200,
      body: { status: "accepted_unavailable", acceptedAs: { id: first.body["jobId"] } },
    });
    expect(count(e, "start_claim")).toBe(1);
    expect(count(e, "command")).toBe(2);
  });

  it.each([false, true])(
    "late enqueue replay withholds its unreadable handle (claimed %s)",
    async (named) => {
      const gate = pausePreflight();
      let calls = 0;
      const e = await fixture((real) => ({
        ...real,
        preflightRunRequirements: async () => {
          if (++calls === 1) await gate.wait();
        },
      }));
      const body = ask(BIND);
      const key = "concurrent-create";
      const claim = named
        ? (await check(e.post("/start-claims/runs", body, key), "claim")).body
        : null;
      const path = claim ? `/start-claims/${claim["claimId"]}/runs` : "/runs";
      const late = e.post(path, body, key);
      try {
        await gate.entered;
        const first = await e.post(path, body, key);
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        const jobId = first.body["jobId"];
        await settled(e, jobId, "succeeded");
        const enqueue = vi.spyOn(e.client, "enqueue");
        const read = vi
          .spyOn(e.client, "status")
          .mockRejectedValueOnce(new Error("status unreadable"));
        gate.release();
        const answer = await check(late);
        expect(answer).toMatchObject({
          status: 503,
          body: {
            code: "idempotency_status_unavailable",
            context: { stage: "observe_replay" },
            requiredActions: [expect.stringContaining(named ? "Settle" : "do not create again")],
          },
        });
        expect(answer.body).not.toHaveProperty("context.jobId");
        expect(read).toHaveBeenCalledWith(jobId);
        expect(await enqueue.mock.results[0]?.value).toMatchObject({ id: jobId, reused: true });
        expect(count(e, "command")).toBe(1);
        expect(await e.post(path, body, key)).toMatchObject({ status: 200, body: { jobId } });
      } finally {
        gate.release();
        await late;
      }
    },
  );

  it.each([false, true])(
    "never replays another generation after preflight (preflight throws: %s)",
    async (fail) => {
      const gate = pausePreflight();
      let calls = 0;
      const e = await fixture((real) => ({
        ...real,
        preflightRunRequirements: async () => {
          if (++calls !== 1) return;
          await gate.wait();
          if (fail) throw Object.assign(new Error("old preflight failed"), { status: 400 });
        },
      }));
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-claim-generation-")));
      removals.push(() => rmSync(root, { recursive: true, force: true }));
      const register = (key: string) =>
        e.sql.graph.threads.registerProject({ root, idempotencyKey: key, clientId: "test" })
          .project;
      const first = register("project-a");
      const body = { ...ask(BIND), scope: { kind: "project", root } };
      const key = "same-key-and-body";
      const a = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
      const inFlight = e.post(`/start-claims/${a["claimId"]}/runs`, body, key);
      try {
        await gate.entered;
        expect((await settle(e, a, key)).body["status"]).toBe("refused");
        e.sql.graph.threads.removeProject(first.id, new Set());
        expect(register("project-b").id).not.toBe(first.id);
        const b = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
        const other = await e.post(`/start-claims/${b["claimId"]}/runs`, body, key);
        expect(other.status).toBe(200);
        gate.release();
        const late = await check(inFlight);
        expect(late).toMatchObject({
          status: 409,
          body: { code: "start_claim_mismatch", context: { field: "generation" } },
        });
        expect(late.body).not.toHaveProperty("context.jobId");
        expect(count(e, "command")).toBe(1);
      } finally {
        gate.release();
      }
    },
  );

  it("an aged then reissued key cannot answer or consume the replacement for an in-flight claim", async () => {
    const gate = pausePreflight();
    let calls = 0;
    const e = await fixture((real) => ({
      ...real,
      preflightRunRequirements: async () => {
        if (++calls === 1) await gate.wait();
      },
    }));
    const key = "aged-open";
    const body = ask(BIND);
    const a = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
    const inFlight = e.post(`/start-claims/${a["claimId"]}/runs`, body, key);
    try {
      await gate.entered;
      e.sql.graph.commands.pruneHistory(500, 30 * 86_400_000, Date.now() + 40 * 86_400_000);
      const b = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
      expect(b["claimId"]).not.toBe(a["claimId"]);
      gate.release();
      expect(await check(inFlight)).toMatchObject({
        status: 404,
        body: { code: "start_claim_not_found" },
      });
      expect(count(e, "command")).toBe(0);
      expect((await check(e.post("/start-claims/runs", body, key), "claim")).body).toEqual(b);
      expect((await e.post(`/start-claims/${b["claimId"]}/runs`, body, key)).status).toBe(200);
    } finally {
      gate.release();
    }
  });

  it("issues one claim per key and request, starts through it, and settles to that start", async () => {
    const preflight = vi.fn(async () => {});
    const e = await fixture((real) => ({ ...real, preflightRunRequirements: preflight }));
    const issued = await check(e.post("/start-claims/runs", ask(BIND), "k-1"), "claim");
    expect(issued.body).toEqual({
      claimId: expect.stringMatching(/^sc-[0-9a-f]{32}$/),
      storeId: e.storeId,
      operation: "run.create",
      threadId: null,
      requestDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      state: "open",
      issuedAt: expect.any(String),
    });
    // An issue repeated after a lost answer names the same claim; another request under the
    // key is a conflict, never a second claim.
    expect((await e.post("/start-claims/runs", ask(BIND), "k-1")).body).toEqual(issued.body);
    const other = await check(e.post("/start-claims/runs", ask("another request"), "k-1"));
    expect(other).toMatchObject({ status: 409, body: { code: "idempotency_conflict" } });

    const claim = issued.body;
    const created = await e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "k-1");
    expect(created.status).toBe(200);
    const jobId = created.body["jobId"] as string;
    await settled(e, jobId, "succeeded");
    const replay = await e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "k-1");
    expect(replay.body).toMatchObject({ jobId, runId: created.body["runId"] });
    expect(count(e, "command")).toBe(1);

    const decision = await check(settle(e, claim, "k-1"), "settlement");
    expect(decision.body).toEqual({
      status: "accepted",
      claimId: claim["claimId"],
      storeId: e.storeId,
      operation: "run.create",
      threadId: null,
      requestDigest: claim["requestDigest"],
      decidedAt: expect.any(String),
      handle: expect.objectContaining({
        jobId,
        runId: created.body["runId"],
        state: "succeeded",
      }),
    });
    expect((await settle(e, claim, "k-1")).body).toEqual(decision.body);
    expect((await e.post("/start-claims/runs", ask(BIND), "k-1")).body).toMatchObject({
      claimId: claim["claimId"],
      state: "consumed",
    });
    e.sql.graph.commands.findById(jobId)!.prune([jobId]);
    expect(
      await check(e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "k-1")),
    ).toMatchObject({
      status: 409,
      body: {
        code: "start_claim_consumed",
        requiredActions: [expect.stringContaining("Settle this exact start claim")],
      },
    });
    expect(await check(settle(e, claim, "k-1"), "settlement")).toMatchObject({
      status: 200,
      body: { status: "accepted_unretained", acceptedAs: { kind: "job", id: jobId } },
    });
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(count(e, "command")).toBe(0);
  });

  it("seals an unstarted claim, after which no create of that request is ever accepted", async () => {
    const e = await fixture();
    const claim = (await check(e.post("/start-claims/runs", ask(BIND), "k-2"), "claim")).body;
    const refused = await check(settle(e, claim, "k-2"), "settlement");
    expect(refused.body).toEqual({
      status: "refused",
      claimId: claim["claimId"],
      storeId: e.storeId,
      operation: "run.create",
      threadId: null,
      requestDigest: claim["requestDigest"],
      decidedAt: expect.any(String),
    });
    expect((await settle(e, claim, "k-2")).body).toEqual(refused.body);
    const late = await check(e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "k-2"));
    expect(late).toMatchObject({
      status: 409,
      body: { code: "start_claim_settled", retryable: false },
    });
    // The plain create cannot outflank the seal under the same key.
    const plain = await check(e.post("/runs", ask(BIND), "k-2"));
    expect(plain.status).toBe(409);
    expect(count(e, "command")).toBe(0);
  });

  it("checks the recorded tuple before deciding, and leaves an unknown claim unknown", async () => {
    const e = await fixture();
    const claim = (await e.post("/start-claims/runs", ask(BIND), "k-3")).body;
    for (const [field, overrides, key] of [
      ["storeId", { storeId: "00000000-0000-4000-8000-000000000000" }, "k-3"],
      ["operation", { operation: "thread.turn.create" }, "k-3"],
      ["threadId", { threadId: "th-other" }, "k-3"],
      ["idempotencyKey", {}, "k-other"],
      ["requestDigest", { requestDigest: `sha256:${"0".repeat(64)}` }, "k-3"],
    ] as const) {
      const answer = await check(settle(e, claim, key, overrides));
      expect(answer, field).toMatchObject({
        status: 409,
        body: { code: "start_claim_mismatch", context: { field } },
      });
    }
    const unknown = await check(settle(e, { ...claim, claimId: `sc-${"0".repeat(32)}` }, "k-3"));
    expect(unknown).toMatchObject({ status: 404, body: { code: "start_claim_not_found" } });
    // Nothing above decided the claim. A claimed create of another key or body is refused
    // before anything is recorded; the exact one still starts.
    for (const [field, body, key] of [
      ["idempotencyKey", ask(BIND), "k-other"],
      ["requestDigest", ask("another request"), "k-3"],
    ] as const) {
      const answer = await check(e.post(`/start-claims/${claim["claimId"]}/runs`, body, key));
      expect(answer, field).toMatchObject({
        status: 409,
        body: { code: "start_claim_mismatch", context: { field } },
      });
    }
    expect(count(e, "command")).toBe(0);
    const created = await e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "k-3");
    expect(created.status).toBe(200);
  });
});

const thread = (e: StartLookupEngine) =>
  e.sql.graph.threads.createThread({ title: "claims", mode: "ask" }).id;

describe("start claims of thread turns", () => {
  it("scopes the auxiliary-root POST remedy for a matched turn without changing plain turn advice", async () => {
    const e = await fixture();
    const threadId = thread(e);
    const route = `/threads/${threadId}/turns`;
    const body = { prompt: BIND, execution: { auxiliaryWritableRoots: ["/unused"] } };
    const key = "auxiliary-refusal";
    const claim = (await check(e.post(`/start-claims${route}`, body, key), "claim")).body;
    const plain = await check(e.post(route, body, "auxiliary-refusal-plain"));
    expect(plain).toMatchObject({
      status: 400,
      body: {
        code: "auxiliary_writable_roots_access_conflict",
        message: expect.stringContaining("requires an Agent run with workspace_write access"),
        retryable: false,
        requiredActions: [expect.stringContaining("POST /v2/runs")],
        context: { threadId },
      },
    });
    expect(await check(e.post(`/start-claims/${claim["claimId"]}${route}`, body, key))).toEqual({
      ...plain,
      body: {
        ...plain.body,
        message: claimedMessage(plain.body["message"]),
        requiredActions: [
          SETTLE_BEFORE_REPLACEMENT,
          REPAIR_REFERENCE + plain.body["requiredActions"][0],
        ],
      },
    });
    expect(e.sql.graph.threads.turnsFor(threadId)).toEqual([]);
    expect(count(e, "command")).toBe(0);
  });

  it("keeps an archived acceptance positive without serving its old command", async () => {
    const e = await fixture();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-claim-archive-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    const { project } = e.sql.graph.threads.registerProject({
      root,
      idempotencyKey: "archive",
      clientId: "test",
    });
    const { id: threadId } = e.sql.graph.threads.createThread({
      title: "Archive",
      mode: "ask",
      repoRoot: root,
    });
    const body = { prompt: BIND };
    const key = "archived-turn";
    const claim = (await e.post(`/start-claims/threads/${threadId}/turns`, body, key)).body;
    const started = await e.post(
      `/start-claims/${claim["claimId"]}/threads/${threadId}/turns`,
      body,
      key,
    );
    expect(started.status).toBe(200);
    const { jobId, turnId } = started.body;
    await settled(e, jobId, "succeeded");
    e.sql.graph.threads.trashThread(threadId);
    e.sql.graph.threads.removeProjectWithTrashedThreads(project.id, new Set());
    expect(
      (await check(settle(e, claim, key, { observeOnly: true }), "settlement")).body,
    ).toMatchObject({
      status: "accepted_unavailable",
      reason: "generation_unavailable",
      acceptedAs: { kind: "job", id: jobId },
      turnId,
    });
    expect((await e.get(`/runs/${jobId}`)).status).toBe(404);
    const replacementProject = e.sql.graph.threads.registerProject({
      root,
      idempotencyKey: "register-replacement",
      clientId: "test",
    }).project;
    expect(replacementProject.id).not.toBe(project.id);
    const replacement = e.sql.graph.threads.createThread({ mode: "ask", repoRoot: root });
    const path = `/threads/${replacement.id}/turns`;
    const newClaim = (await check(e.post(`/start-claims${path}`, body, key), "claim")).body;
    expect(newClaim["claimId"]).not.toBe(claim["claimId"]);
    expect(
      await check(e.post(`/start-claims/${claim["claimId"]}${path}`, body, key)),
    ).toMatchObject({
      status: 409,
      body: { code: "start_claim_mismatch" },
    });
    const fresh = await e.post(`/start-claims/${newClaim["claimId"]}${path}`, body, key);
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200);
    expect(fresh.body["jobId"]).not.toBe(jobId);
    expect(await check(settle(e, claim, key, { observeOnly: true }), "settlement")).toMatchObject({
      status: 200,
      body: { status: "accepted_unavailable", acceptedAs: { id: jobId } },
    });
  });

  it.each([false, true])(
    "latches the first command without a history read (settle first: %s)",
    async (seal) => {
      const gate = pausePreflight();
      const preflight = vi.fn(gate.wait);
      let detailUnavailable = false;
      let detailReads = 0;
      const e = await fixture((real) => ({
        ...real,
        threadDetail: async (id) => {
          detailReads++;
          if (detailUnavailable) throw new Error("unrelated historical prompt unreadable");
          return real.threadDetail(id);
        },
        preflightThreadRunRequirements: preflight,
      }));
      const threadId = thread(e);
      const body = { prompt: BIND };
      const key = "original-turn";
      const claim = (
        await check(e.post(`/start-claims/threads/${threadId}/turns`, body, key), "claim")
      ).body;
      const create = `/start-claims/${claim["claimId"]}/threads/${threadId}/turns`;
      const settleWithoutHistory = async (overrides = {}) => {
        const before = detailReads;
        const answer = await settle(e, claim, key, overrides);
        expect(detailReads).toBe(before);
        return answer;
      };
      try {
        // Unknown fields and non-literal values cannot silently become a mutating settle.
        expect((await settleWithoutHistory({ observeOnli: true })).status).toBe(400);
        expect((await settleWithoutHistory({ observeOnly: false })).status).toBe(400);
        expect(await check(settleWithoutHistory({ observeOnly: true }))).toMatchObject({
          status: 409,
          body: { code: "start_claim_pending", retryable: true },
        });
        const inFlight = e.post(create, body, key);
        await gate.entered;
        const [turn] = e.sql.graph.threads.turnsFor(threadId);
        expect(turn?.run_id).toBeNull();
        expect(count(e, "command")).toBe(0);
        detailUnavailable = true;
        expect(await check(settleWithoutHistory({ observeOnly: true }))).toMatchObject({
          status: 409,
          body: { code: "start_claim_pending", retryable: true },
        });
        if (seal) {
          const proof = await check(settleWithoutHistory(), "settlement");
          expect(proof.body).toMatchObject({
            status: "turn_sealed",
            turnId: turn!.id,
            sealedAt: expect.any(String),
          });
          gate.release();
          expect(await inFlight).toMatchObject({
            status: 409,
            body: { code: "thread_turn_initial_dispatch_closed" },
          });
          detailUnavailable = false;
          expect(await e.post(create, body, key)).toMatchObject({
            status: 409,
            body: { code: "thread_turn_initial_dispatch_closed" },
          });
          expect(preflight).toHaveBeenCalledTimes(1);
          expect(await e.post(`/threads/${threadId}/turns`, body, key)).toMatchObject({
            status: 409,
            body: { code: "thread_turn_initial_dispatch_closed" },
          });
          expect(count(e, "command")).toBe(0);
          expect(e.sql.graph.threads.getTurn(turn!.id)?.enqueue_error?.code).toBe(
            "thread_turn_initial_dispatch_closed",
          );
          expect((await settleWithoutHistory({ observeOnly: true })).body).toEqual(proof.body);
        } else {
          gate.release();
          const started = await inFlight;
          expect(started.status).toBe(200);
          expect(
            (await check(settleWithoutHistory({ observeOnly: true }), "settlement")).body,
          ).toMatchObject({
            status: "accepted",
            handle: { jobId: started.body["jobId"], turnId: turn!.id, threadId },
          });
          expect(count(e, "command")).toBe(1);
        }
      } finally {
        gate.release();
      }
    },
  );

  it.each([false, true])(
    "does not route a retained thread through another generation (accepted: %s)",
    async (accepted) => {
      let afterDetail: (() => void) | undefined;
      const e = await fixture((real) => ({
        ...real,
        threadDetail: async (id) => {
          const detail = await real.threadDetail(id);
          afterDetail?.();
          return detail;
        },
      }));
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-unserved-thread-")));
      removals.push(() => rmSync(root, { recursive: true, force: true }));
      const threadId = e.sql.graph.threads.createThread({ repoRoot: root, mode: "ask" }).id;
      const pid = e.sql.graph.threads.generationForThread(threadId)!.pid;
      const body = { prompt: BIND };
      const key = "retained-turn";
      const path = `/threads/${threadId}/turns`;
      const issue = (issueKey: string) =>
        check(e.post(`/start-claims${path}`, body, issueKey), "claim");
      const claim = (await issue(key)).body;
      const create = `/start-claims/${claim["claimId"]}${path}`;
      const first = accepted ? await e.post(create, body, key) : undefined;
      if (first) {
        expect(first.status).toBe(200);
        await settled(e, first.body["jobId"], "succeeded");
      }
      afterDetail = () => {
        afterDetail = undefined;
        e.sql.store.transaction(() =>
          setGenerationStatusInTx(e.sql.store, pid, "recovery_required"),
        );
      };
      const unreadable = await check(e.post(create, body, key));
      expect(unreadable).toMatchObject({
        status: 503,
        body: {
          context: { stage: first ? "lookup_turn" : "record_turn" },
          requiredActions: [expect.stringContaining("Settle this exact start claim")],
        },
      });
      expect(unreadable.body).not.toHaveProperty("context.jobId");
      expect(await issue("unanswered-issue")).toMatchObject({
        status: 503,
        body: { requiredActions: [expect.stringContaining("only claim issuance")] },
      });
      expect(await e.lookupTurn(threadId, body, key)).toMatchObject({
        status: 503,
        body: { code: "idempotency_status_unavailable" },
      });
      expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
        status: 200,
        body: first
          ? { status: "accepted_unavailable", acceptedAs: { id: first.body["jobId"] } }
          : { status: "refused" },
      });
      expect(count(e, "start_claim")).toBe(1);
      expect(count(e, "command")).toBe(Number(accepted));
    },
  );

  it("does not take over a plain turn between its record and its first command", async () => {
    const gate = pausePreflight();
    const preflight = vi.fn(gate.wait);
    const e = await fixture((real) => ({ ...real, preflightThreadRunRequirements: preflight }));
    const threadId = thread(e);
    const body = { prompt: BIND };
    const key = "plain-first";
    const plain = `/threads/${threadId}/turns`;
    const issue = () => check(e.post(`/start-claims${plain}`, body, key), "claim");
    const inFlight = e.post(plain, body, key);
    try {
      await gate.entered;
      const [turn] = e.sql.graph.threads.turnsFor(threadId);
      expect(count(e, "command")).toBe(0);
      expect(await issue()).toMatchObject({
        status: 409,
        body: { code: "start_claim_first_dispatch_unknown", retryable: false },
      });
      expect(count(e, "start_claim")).toBe(0);
      expect(e.sql.graph.threads.getTurn(turn!.id)?.enqueue_error).toBeNull();

      gate.release();
      const started = await inFlight;
      const receipt = { jobId: started.body["jobId"], turnId: turn!.id };
      expect(started).toMatchObject({ status: 200, body: receipt });
      const observed = await issue();
      expect(observed).toMatchObject({ status: 200, body: { state: "consumed" } });
      expect(
        await check(settle(e, observed.body, key, { observeOnly: true }), "settlement"),
      ).toMatchObject({ status: 200, body: { status: "accepted", handle: receipt } });
      for (const path of [plain, `/start-claims/${observed.body["claimId"]}${plain}`])
        expect(await e.post(path, body, key)).toMatchObject({ status: 200, body: receipt });
      expect(preflight).toHaveBeenCalledTimes(1);
      expect(count(e, "command")).toBe(1);
      expect(e.sql.graph.threads.turnsFor(threadId)).toHaveLength(1);
    } finally {
      gate.release();
      await inFlight;
    }
  });

  it.each([false, true])(
    "a named replay does not preflight a runless turn whose first command was pruned (observed: %s)",
    async (observe) => {
      const preflight = vi.fn(async () => {});
      const e = await fixture((real) => ({ ...real, preflightThreadRunRequirements: preflight }));
      const threadId = thread(e);
      const body = { prompt: BIND };
      const key = "pruned-first-command";
      const plain = `/threads/${threadId}/turns`;
      const issue = () => check(e.post(`/start-claims${plain}`, body, key), "claim");
      const governingClaim = observe ? {} : { startClaim: (await issue()).body["claimId"] };
      const request = { threadId, body };
      const turn = e.sql.graph.threads.createTurn(threadId, body.prompt, {
        idempotency: { key, client: "control-api", request, ...governingClaim },
      });
      // Record and cancel the command without binding a run, through the real SQL owner.
      const commands = e.sql.graph.commands.current();
      const jobId = "cancelled-original";
      commands.accept({
        id: jobId,
        params: { ...ask(BIND), threadId, turnId: turn.id },
        idempotencyKey: key,
        clientId: "control-api",
        operation: "thread.turn.create",
        idempotencyParams: request,
        ...governingClaim,
      });
      const claim = (await issue()).body;
      expect(claim["state"]).toBe("consumed");
      commands.update(jobId, { state: "cancelled", finishedAt: new Date().toISOString() });
      commands.prune([jobId]);
      expect(await check(settle(e, claim, key, { observeOnly: true }), "settlement")).toMatchObject(
        {
          status: 200,
          body: { status: "accepted_unretained", acceptedAs: { kind: "job", id: jobId } },
        },
      );
      expect(await e.post(`/start-claims/${claim["claimId"]}${plain}`, body, key)).toMatchObject({
        status: 409,
        body: {
          code: "thread_turn_initial_dispatch_closed",
          requiredActions: [expect.stringContaining("Settle this exact start claim")],
        },
      });
      expect(preflight).not.toHaveBeenCalled();
      expect(count(e, "command")).toBe(0);
      expect(e.sql.graph.threads.getTurn(turn.id)).toMatchObject({
        run_id: null,
        enqueue_error: null,
      });
      e.sql.graph.commands.pruneHistory(500, 30 * 86_400_000, Date.now() + 40 * 86_400_000);
      expect(await issue()).toMatchObject({
        status: 409,
        body: { code: "start_claim_first_dispatch_unknown" },
      });
      expect(await e.post(`/start-claims/${claim["claimId"]}${plain}`, body, key)).toMatchObject({
        status: 404,
        body: { code: "start_claim_not_found" },
      });
      expect(preflight).not.toHaveBeenCalled();
      // The legacy door cannot revive a dispatched turn even after the claim aged out.
      expect(await e.post(plain, body, key)).toMatchObject({
        status: 409,
        body: { code: "thread_turn_initial_dispatch_closed" },
      });
      expect(count(e, "command")).toBe(0);
    },
  );

  it("records the turn through its claim; a turn its preflight refused stays accepted", async () => {
    const e = await fixture();
    const threadId = thread(e);
    const issued = await check(
      e.post(`/start-claims/threads/${threadId}/turns`, { prompt: BIND }, "t-1"),
      "claim",
    );
    expect(issued.body).toMatchObject({
      storeId: e.storeId,
      operation: "thread.turn.create",
      threadId,
      state: "open",
    });
    const claim = issued.body;
    const created = await e.post(
      `/start-claims/${claim["claimId"]}/threads/${threadId}/turns`,
      { prompt: BIND },
      "t-1",
    );
    expect(created.status).toBe(200);
    await settled(e, created.body["jobId"], "succeeded");
    const decision = await check(settle(e, claim, "t-1"), "settlement");
    expect(decision.body).toMatchObject({
      status: "accepted",
      threadId,
      handle: { jobId: created.body["jobId"], threadId, turnId: created.body["turnId"] },
    });
    expect(await e.post(`/threads/${threadId}/turns`, { prompt: BIND }, "t-1")).toMatchObject({
      status: 200,
      body: { jobId: created.body["jobId"], turnId: created.body["turnId"] },
    });
    expect(count(e, "command")).toBe(1);

    // The route records a turn before its preflight: that turn is the claim's start.
    const refusedClaim = (
      await e.post(`/start-claims/threads/${threadId}/turns`, { prompt: PREFLIGHT_REFUSE }, "t-2")
    ).body;
    const refused = await e.post(
      `/start-claims/${refusedClaim["claimId"]}/threads/${threadId}/turns`,
      { prompt: PREFLIGHT_REFUSE },
      "t-2",
    );
    expect(refused).toMatchObject({ status: 400, body: { code: "fixture_preflight_refusal" } });
    const turnId = refused.body["context"]["turnId"];
    const decision2 = await check(settle(e, refusedClaim, "t-2"), "settlement");
    expect(decision2.body).toMatchObject({
      status: "turn_sealed",
      turnId,
      sealedAt: expect.any(String),
    });
    expect(e.sql.graph.threads.getTurn(turnId)?.enqueue_error).toMatchObject({
      code: "fixture_preflight_refusal",
      retryable: false,
    });
  });

  it("keeps the missing-project validation and advises settlement even before recording a turn", async () => {
    const e = await fixture();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cx-vanished-claim-root-")));
    removals.push(() => rmSync(root, { recursive: true, force: true }));
    const threadId = e.sql.graph.threads.createThread({ repoRoot: root, mode: "ask" }).id;
    const path = `/threads/${threadId}/turns`;
    const body = { prompt: PREFLIGHT_REFUSE };
    const issue = async (key: string) => {
      const issued = await check(e.post(`/start-claims${path}`, body, key), "claim");
      expect(issued.status).toBe(200);
      const claim = issued.body;
      return {
        claim,
        create: () => check(e.post(`/start-claims/${claim["claimId"]}${path}`, body, key)),
      };
    };
    const recorded = await issue("recorded");
    const open = await issue("unrecorded");
    const first = await recorded.create();
    expect(first).toMatchObject({
      status: 400,
      body: {
        code: "fixture_preflight_refusal",
        message: claimedMessage("fixture turn preflight refused"),
        retryable: false,
        requiredActions: [SETTLE_BEFORE_REPLACEMENT],
      },
    });
    const { turnId } = first.body["context"];
    const before = e.sql.graph.threads.getTurn(turnId);
    expect(before).toMatchObject({
      id: turnId,
      enqueue_error: { message: "fixture turn preflight refused", required_actions: [] },
    });

    rmSync(root, { recursive: true });
    const lostRoot = await recorded.create();
    const plainLostRoot = await check(e.post(path, body, "plain-unrecorded"));
    expect(plainLostRoot).toMatchObject({
      status: 400,
      body: {
        code: "http_400",
        message: expect.stringContaining("project root does not exist"),
        retryable: false,
        requiredActions: [],
      },
    });
    expect(lostRoot).toEqual({
      ...plainLostRoot,
      body: {
        ...plainLostRoot.body,
        message: claimedMessage(plainLostRoot.body["message"]),
        requiredActions: [SETTLE_BEFORE_REPLACEMENT],
      },
    });
    expect(lostRoot.body).not.toHaveProperty("context.turnId");
    expect(await open.create()).toEqual(lostRoot);
    const wrongBody = e.post(
      `/start-claims/${open.claim["claimId"]}${path}`,
      { prompt: BIND },
      "unrecorded",
    );
    expect(await check(wrongBody)).toMatchObject({
      status: 409,
      body: { code: "start_claim_mismatch", retryable: false, requiredActions: [] },
    });
    expect(e.sql.graph.threads.turnsFor(threadId)).toEqual([before]);
    expect(count(e, "command")).toBe(0);
    const result = await check(settle(e, recorded.claim, "recorded"), "settlement");
    expect(result).toMatchObject({ status: 200, body: { status: "turn_sealed", turnId } });
    expect(await check(settle(e, open.claim, "unrecorded"), "settlement")).toMatchObject({
      status: 200,
      body: { status: "refused" },
    });
    mkdirSync(root);
    expect(await open.create()).toMatchObject({
      status: 409,
      body: { code: "start_claim_settled" },
    });
    expect(e.sql.graph.threads.turnsFor(threadId)).toHaveLength(1);
    expect(count(e, "command")).toBe(0);
  });

  it("seals an unrecorded turn claim, and issues none on a missing or trashed thread", async () => {
    const e = await fixture();
    const threadId = thread(e);
    const claim = (await e.post(`/start-claims/threads/${threadId}/turns`, { prompt: BIND }, "t-3"))
      .body;
    expect((await check(settle(e, claim, "t-3"), "settlement")).body).toMatchObject({
      status: "refused",
    });
    const late = await check(
      e.post(
        `/start-claims/${claim["claimId"]}/threads/${threadId}/turns`,
        { prompt: BIND },
        "t-3",
      ),
    );
    expect(late).toMatchObject({ status: 409, body: { code: "start_claim_settled" } });
    const plain = await e.post(`/threads/${threadId}/turns`, { prompt: BIND }, "t-3");
    expect(plain).toMatchObject({ status: 409, body: { code: "start_claim_settled" } });
    expect(e.sql.graph.threads.turnsFor(threadId)).toEqual([]);

    const missing = await check(
      e.post("/start-claims/threads/th-missing/turns", { prompt: BIND }, "t-4"),
    );
    expect(missing).toMatchObject({
      status: 404,
      body: { code: "thread_not_found", requiredActions: [] },
    });
    e.sql.graph.threads.trashThread(threadId);
    const trashed = await check(
      e.post(`/start-claims/threads/${threadId}/turns`, { prompt: BIND }, "t-5"),
    );
    expect(trashed).toMatchObject({ status: 409, body: { code: "thread_trashed" } });
    expect(e.sql.store.prepare("SELECT id FROM start_claim").all()).toEqual([
      { id: claim.claimId },
    ]);
    // The sealed claim on that thread still answers its settle.
    expect((await settle(e, claim, "t-3")).body).toMatchObject({ status: "refused" });
  });
});

describe("flusher barriers", () => {
  it("replays a historical one-shot barrier failure as an accepted command after recovery", async () => {
    const e = await fixture();
    const body = ask(BIND);
    const key = "historical-flush-failure";
    const claim = (await check(e.post("/start-claims/runs", body, key), "claim")).body;
    const path = `/start-claims/${claim["claimId"]}/runs`;
    // The real production runner produces this record in start-claim-runner.test.ts.
    const commands = e.sql.graph.commands.current();
    const id = "failed-first-start";
    commands.accept({
      id,
      params: body,
      idempotencyKey: key,
      clientId: "control-api",
      startClaim: claim["claimId"],
      idempotencyParams: ControlRunStartRequest.parse(body),
    });
    commands.update(id, {
      state: "failed",
      finishedAt: new Date().toISOString(),
      error: "The engine ended the command before work began.",
      errorStatus: 503,
      errorCode: "store_flush_unavailable",
      errorRetryable: true,
      errorRequiredActions: ["Settle this exact start claim with its recorded tuple and key."],
    });
    expect(await check(e.post(path, body, key))).toMatchObject({
      status: 503,
      body: {
        code: "store_flush_unavailable",
        context: { jobId: id },
        requiredActions: [expect.stringContaining("Settle")],
      },
    });
    expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
      status: 200,
      body: {
        status: "accepted",
        handle: { jobId: id, runId: null, state: "failed" },
      },
    });
    expect(count(e, "command")).toBe(1);
  });

  it.each([false, true])(
    "withholds the claimed turn on failed observation (generation changes: %s)",
    async (replace) => {
      let changed = false;
      const e = await fixture(undefined, {
        storeId: (real) => () => (changed ? "00000000-0000-4000-8000-000000000000" : real()),
      });
      const path = `/threads/${thread(e)}/turns`;
      const key = "turn-receipt";
      const body = { prompt: BIND };
      const claim = (await check(e.post(`/start-claims${path}`, body, key), "claim")).body;
      const route = `/start-claims/${claim["claimId"]}${path}`;
      const read = vi.spyOn(e.client, "status").mockImplementationOnce(async () => {
        changed = replace;
        throw Object.assign(new Error("cannot read accepting store"), {
          status: 503,
          code: "store_closed",
        });
      });
      const failed = await check(e.post(route, body, key));
      expect(failed).toMatchObject({
        status: 503,
        body: {
          code: replace ? "store_identity_unavailable" : "store_closed",
          retryable: true,
          requiredActions: [expect.stringContaining("Settle")],
        },
      });
      for (const field of ["jobId", "turnId", "runId"])
        expect(failed.body).not.toHaveProperty(`context.${field}`);
      expect(read).toHaveBeenCalledTimes(1);
      if (replace)
        expect(await settle(e, claim, key)).toMatchObject({
          status: 409,
          body: { code: "start_claim_mismatch" },
        });
      changed = false;
      const jobId = e.sql.records()[0]!.id;
      expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
        status: 200,
        body: { status: "accepted", handle: { jobId } },
      });
      expect(count(e, "command")).toBe(1);
    },
  );

  it("withholds a claimed turn's ID before its barrier and its job's ID before the command barrier", async () => {
    const e = await fixture();
    const { id: threadId } = e.sql.graph.threads.createThread({ title: "Durability", mode: "ask" });
    const body = { prompt: BIND };
    const issue = async (key: string) =>
      (await e.post(`/start-claims/threads/${threadId}/turns`, body, key)).body;
    const create = (claim: Record<string, any>, key: string) =>
      e.post(`/start-claims/${claim["claimId"]}/threads/${threadId}/turns`, body, key);
    const first = await issue("turn-write");
    const flush = vi.spyOn(e.sql.store, "flushed").mockRejectedValue(unavailable());
    const uncertainTurn = await check(create(first, "turn-write"));
    expect(uncertainTurn).toMatchObject({
      status: 503,
      body: { code: "store_flush_unavailable", retryable: true },
    });
    expect(uncertainTurn.body).not.toHaveProperty("context.turnId");
    expect(count(e, "command")).toBe(0);
    flush.mockRestore();
    expect((await check(settle(e, first, "turn-write"), "settlement")).body["status"]).toBe(
      "turn_sealed",
    );

    const second = await issue("turn-command");
    const realFlush = e.sql.store.flushed.bind(e.sql.store);
    const failingJob = vi
      .spyOn(e.sql.store, "flushed")
      .mockImplementationOnce(realFlush)
      .mockRejectedValue(unavailable());
    for (let attempt = 0; attempt < 2; attempt++) {
      const uncertainJob = await check(create(second, "turn-command"));
      expect(uncertainJob).toMatchObject({
        status: 503,
        body: { code: "store_flush_unavailable", retryable: true },
      });
      expectWithheld(uncertainJob.body, "jobId", "runId");
    }
    failingJob.mockRestore();
    const commands = e.sql.records();
    expect(commands).toHaveLength(1);
    expect((await check(settle(e, second, "turn-command"), "settlement")).body).toMatchObject({
      status: "accepted",
      handle: { jobId: commands[0]!.id },
    });
    expect(count(e, "command")).toBe(1);
  });

  it("sends no claim, claimed start or decision that a barrier did not cover", async () => {
    const e = await fixture();
    let flushed = vi.spyOn(e.sql.store, "flushed").mockRejectedValue(unavailable());
    const lost = await check(e.post("/start-claims/runs", ask(BIND), "d-1"));
    expect(lost).toMatchObject({
      status: 503,
      body: { code: "store_flush_unavailable", retryable: true },
    });
    // The worker died twice: the barrier retried once, then withheld the answer.
    expect(flushed).toHaveBeenCalledTimes(2);
    flushed.mockRestore();
    expectWithheld(lost.body, "claimId", "requestDigest");
    const issued = e.sql.store.prepare("SELECT id, state FROM start_claim").all();
    // The claim was committed; repeating the issue answers it.
    const claim = (await check(e.post("/start-claims/runs", ask(BIND), "d-1"), "claim")).body;
    expect(issued).toEqual([{ id: claim.claimId, state: "open" }]);
    expect(count(e, "start_claim")).toBe(1);
    expect(count(e, "command")).toBe(0);

    flushed = vi.spyOn(e.sql.store, "flushed").mockRejectedValue(unavailable());
    const unproven = await check(
      e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "d-1"),
    );
    expect(unproven).toMatchObject({
      status: 503,
      body: { code: "store_flush_unavailable", retryable: true },
    });
    expectWithheld(unproven.body, "jobId", "runId");
    const replay = await check(e.post(`/start-claims/${claim["claimId"]}/runs`, ask(BIND), "d-1"));
    expect(replay).toMatchObject({
      status: 503,
      body: { code: "store_flush_unavailable", retryable: true },
    });
    expectWithheld(replay.body, "jobId", "runId");

    // Read the accepted command and its claim before settle can change either observation.
    const commands = e.sql.records();
    expect(commands).toHaveLength(1);
    const jobId = commands[0]!.id;
    expect(
      e.sql.store
        .prepare("SELECT state,target_kind,target_id FROM start_claim WHERE id=?")
        .get(claim["claimId"]),
    ).toEqual({ state: "consumed", target_kind: "command", target_id: jobId });

    const decidedUnproven = await check(settle(e, claim, "d-1"));
    expect(decidedUnproven).toMatchObject({
      status: 503,
      body: { code: "store_flush_unavailable" },
    });
    expectWithheld(decidedUnproven.body, "status", "handle", "decidedAt", "jobId", "runId");
    flushed.mockRestore();
    // The acceptance consumed the claim: settle answers that start, never a refusal.
    const decision = await check(settle(e, claim, "d-1"), "settlement");
    expect(decision.status).toBe(200);
    expect(decision.body).toMatchObject({
      status: "accepted",
      claimId: claim["claimId"],
      handle: { jobId },
    });
    expect(count(e, "command")).toBe(1);

    // A refusal decided under a failed barrier is sent only once a barrier covers it.
    const open = (await e.post("/start-claims/runs", ask("never started"), "d-2")).body;
    flushed = vi.spyOn(e.sql.store, "flushed").mockRejectedValue(unavailable());
    const refusal = await check(settle(e, open, "d-2"));
    expect(refusal).toMatchObject({ status: 503, body: { code: "store_flush_unavailable" } });
    expectWithheld(refusal.body, "status", "handle", "decidedAt", "jobId", "runId");
    const saved = e.sql.store
      .prepare("SELECT state, decided_at FROM start_claim WHERE id=?")
      .get(open.claimId);
    expect(saved).toMatchObject({ state: "settled", decided_at: expect.any(String) });
    flushed.mockRestore();
    expect((await check(settle(e, open, "d-2"), "settlement")).body).toMatchObject({
      status: "refused",
      claimId: open.claimId,
      decidedAt: saved!.decided_at,
    });
    const late = await e.post(`/start-claims/${open["claimId"]}/runs`, ask("never started"), "d-2");
    expect(late).toMatchObject({ status: 409, body: { code: "start_claim_settled" } });
  });
});

describe("issued start failures", () => {
  it.each([false, true])(
    "keeps failure to read a named claim an observation problem (turn %s)",
    async (turn) => {
      let replaced = false;
      let matchFault: (() => never) | undefined;
      const e = await fixture(
        (real) => ({
          ...real,
          async matchStartClaim(id, input) {
            matchFault?.();
            return real.matchStartClaim!(id, input);
          },
        }),
        {
          storeId: (real) => () => (replaced ? "00000000-0000-4000-8000-000000000000" : real()),
        },
      );
      const thread = turn ? e.sql.graph.threads.createThread({ mode: "ask" }) : null;
      const suffix = thread ? `/threads/${thread.id}/turns` : "/runs";
      const body = thread ? { prompt: BIND } : ask(BIND);
      const key = "claim-read-fault";
      const claim = (await check(e.post(`/start-claims${suffix}`, body, key), "claim")).body;
      const create = () => check(e.post(`/start-claims/${claim["claimId"]}${suffix}`, body, key));
      const checkFailure = async (code: string) => {
        const result = await create();
        expect(result).toMatchObject({
          status: 503,
          body: {
            code,
            retryable: true,
            requiredActions: [expect.stringContaining("Settle this exact start claim")],
          },
        });
        expect(result.body["context"]).toEqual({ stage: "claim_resolution" });
      };
      matchFault = () => {
        throw new Error("claim read failed");
      };
      await checkFailure("idempotency_status_unavailable");
      matchFault = () => {
        replaced = true;
        throw Object.assign(new Error("not found on this generation"), {
          code: "start_claim_not_found",
          status: 404,
        });
      };
      await checkFailure("store_identity_unavailable");
      replaced = false;
      expect(count(e, "command")).toBe(0);
      expect(count(e, "turn")).toBe(0);
      expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
        status: 200,
        body: { status: "refused" },
      });
    },
  );

  it("does not project a false refusal when writing the claimed turn returns EIO after commit", async () => {
    const e = await fixture();
    const threadId = e.sql.graph.threads.createThread({ mode: "ask" }).id;
    const body = { prompt: BIND };
    const key = "turn-write-fault";
    const suffix = `/threads/${threadId}/turns`;
    const claim = (await check(e.post(`/start-claims${suffix}`, body, key), "claim")).body;
    const realCreate = e.sql.graph.threads.createTurn.bind(e.sql.graph.threads);
    vi.spyOn(e.sql.graph.threads, "createTurn").mockImplementationOnce((...args) => {
      realCreate(...args);
      throw Object.assign(new Error("body store I/O failed"), { code: "EIO" });
    });
    const result = await check(e.post(`/start-claims/${claim["claimId"]}${suffix}`, body, key));
    expect(result).toMatchObject({
      status: 503,
      body: {
        code: "idempotency_status_unavailable",
        retryable: true,
        context: { stage: "record_turn" },
        requiredActions: [expect.stringContaining("Settle this exact start claim")],
      },
    });
    expect(result.body).not.toHaveProperty("context.turnId");
    expect(count(e, "turn")).toBe(1);
    expect(count(e, "command")).toBe(0);
    const [savedTurn] = e.sql.graph.threads.turnsFor(threadId);
    expect(await check(settle(e, claim, key), "settlement")).toMatchObject({
      status: 200,
      body: { status: "turn_sealed", turnId: savedTurn!.id },
    });
  });

  it.each([false, true])(
    "lost enqueue reply returns no handle or false refusal, retaining the exact job (turn %s)",
    async (turn) => {
      const gate = pausePreflight();
      const e = await fixture(undefined, {}, gate.wait);
      const thread = turn ? e.sql.graph.threads.createThread({ mode: "ask" }) : null;
      const suffix = thread ? `/threads/${thread.id}/turns` : "/runs";
      const body = thread ? { prompt: BIND } : ask(BIND);
      const key = "lost-enqueue-reply";
      const claim = (await check(e.post(`/start-claims${suffix}`, body, key), "claim")).body;
      const realEnqueue = e.client.enqueue.bind(e.client);
      let jobId: string | undefined;
      vi.spyOn(e.client, "enqueue").mockImplementationOnce(async (...args) => {
        ({ id: jobId } = await realEnqueue(...args));
        // Same status and code as a reservation refusal, but no producer proof.
        throw Object.assign(
          new Error("enqueue response lost after acceptance"),
          turn && {
            status: 503,
            code: "run_deadline_record_unavailable",
            retryable: true,
          },
        );
      });
      try {
        const result = await check(e.post(`/start-claims/${claim["claimId"]}${suffix}`, body, key));
        expect(result).toMatchObject({
          status: 503,
          body: {
            code: turn ? "run_deadline_record_unavailable" : "idempotency_status_unavailable",
            retryable: true,
            requiredActions: [expect.stringContaining("Settle this exact start claim")],
          },
        });
        expect(result.body["context"]).toEqual({ stage: turn ? "enqueue_turn" : "enqueue_run" });
        expect(jobId).toEqual(expect.any(String));
        const decision = await check(settle(e, claim, key), "settlement");
        expect(decision).toMatchObject({
          status: 200,
          body: { status: "accepted", handle: { jobId, runId: null } },
        });
        if (turn)
          expect(e.sql.graph.threads.getTurn(decision.body["handle"]["turnId"])).toMatchObject({
            run_id: null,
            enqueue_error: null,
          });
        expect(count(e, "command")).toBe(1);
      } finally {
        gate.release();
        if (jobId) await settled(e, jobId, "succeeded");
      }
    },
  );
});

describe("discovery", () => {
  it("lists the five claim operations beside the creates they claim", async () => {
    const e = await fixture();
    const catalog = ControlOperationCatalog.parse((await e.get("/operations")).body);
    const op = (path: string) =>
      catalog.operations.find((entry) => entry.method === "POST" && entry.path === path);
    for (const [path, requestSchema, responseSchema, applicability] of [
      ["/v2/start-claims/runs", "ControlRunStartRequest", "ControlStartClaim", "run"],
      [
        "/v2/start-claims/threads/:id/turns",
        "ControlThreadTurnRequest",
        "ControlStartClaim",
        "thread",
      ],
      ["/v2/start-claims/:id/runs", "ControlRunStartRequest", "ControlRunStartResponse", "run"],
      [
        "/v2/start-claims/:id/threads/:id/turns",
        "ControlThreadTurnRequest",
        "ControlThreadTurnResponse",
        "thread",
      ],
      [
        "/v2/start-claims/:id/settle",
        "ControlStartClaimSettleRequest",
        "ControlStartClaimSettlement",
        "global",
      ],
    ] as const)
      expect(op(path), path).toMatchObject({
        mutability: "mutating",
        idempotency: "key_required",
        requestSchema,
        responseSchema,
        applicability,
      });
  });

  it("refuses every claim route on an engine store that keeps no claims", async () => {
    const e = await fixture(
      ({
        issueStartClaim: _issue,
        matchStartClaim: _match,
        settleStartClaim: _settle,
        startClaimsDurable: _durable,
        ...real
      }) => real,
    );
    const threadId = e.sql.graph.threads.createThread({ title: "none", mode: "ask" }).id;
    const claim = { claimId: `sc-${"0".repeat(32)}`, storeId: e.storeId, operation: "run.create" };
    for (const sent of [
      e.post("/start-claims/runs", ask(BIND), "n-1"),
      e.post(`/start-claims/threads/${threadId}/turns`, { prompt: BIND }, "n-1"),
      e.post(`/start-claims/${claim.claimId}/runs`, ask(BIND), "n-1"),
      e.post(`/start-claims/${claim.claimId}/threads/${threadId}/turns`, { prompt: BIND }, "n-1"),
      settle(e, { ...claim, threadId: null, requestDigest: `sha256:${"0".repeat(64)}` }, "n-1"),
    ])
      expect(await check(sent)).toMatchObject({
        status: 501,
        body: { code: "start_claims_unavailable" },
      });
    expect(count(e, "command")).toBe(0);
    expect(e.sql.graph.threads.turnsFor(threadId)).toEqual([]);
  });
});
