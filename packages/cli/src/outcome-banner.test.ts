import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ controlApiFetch: vi.fn() }));
vi.mock("./live.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./live.js")>()),
  controlApiFetch: mocks.controlApiFetch,
}));

import { projectOutcomeBanner } from "./run-detail-projections.js";
import { fetchRunDetail } from "./daemon-run.js";
import { projectRunOutcomeFacts } from "./daemon-outcome.js";
import type { ControlApiAddress } from "./live.js";

const addr = { host: "127.0.0.1", port: 1, token: "t" } as unknown as ControlApiAddress;
const detail = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  summary: { jobId: "job-1", runId: "run-1", state: "succeeded" },
  ...fields,
});

describe("projectOutcomeBanner (CLI consumer of the server-owned banner, D18)", () => {
  it("returns the server-owned banner string verbatim from the run detail", async () => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: true,
      json: async () => detail({ outcomeBanner: "Candidate ready — NOT APPLIED" }),
    });
    expect(projectOutcomeBanner(await fetchRunDetail(addr, "run-1"))).toBe(
      "Candidate ready — NOT APPLIED",
    );
  });

  it.each(["running", "succeeded"])("keeps an absent banner null for %s", async (state) => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: true,
      json: async () =>
        detail({ summary: { jobId: "job-1", runId: "run-1", state }, outcomeBanner: null }),
    });
    expect(projectOutcomeBanner(await fetchRunDetail(addr, "run-1"))).toBeNull();
  });

  it("returns null on a missing run detail instead of guessing a headline", async () => {
    mocks.controlApiFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    expect(projectOutcomeBanner(await fetchRunDetail(addr, "run-1"))).toBeNull();
  });
});

describe("fetchRunDetail three-state semantics (missing / unavailable / invalid)", () => {
  it("returns null for an empty id, a missing (404/legacy) detail or transport unavailability", async () => {
    mocks.controlApiFetch.mockClear();
    mocks.controlApiFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    expect(await fetchRunDetail(addr, "")).toBeNull();
    expect(mocks.controlApiFetch).not.toHaveBeenCalled();
    expect(await fetchRunDetail(addr, "run-1")).toBeNull();
    mocks.controlApiFetch.mockRejectedValue(new Error("socket lost"));
    expect(await fetchRunDetail(addr, "run-1")).toBeNull();
  });

  it("raises a typed problem for 500 run_facts_invalid instead of masquerading as legacy", async () => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({
        code: "run_facts_invalid",
        message: "canonical RunFacts receipt is invalid",
        retryable: false,
        requiredActions: ["inspect_run_artifacts"],
      }),
    });
    await expect(fetchRunDetail(addr, "run-1")).rejects.toMatchObject({
      code: "run_facts_invalid",
      retryable: false,
    });
  });

  it("keeps a non-404 problem's actions and salvages its code on an older body", async () => {
    const problem = {
      code: "journal_recovery_required",
      message: "partition recovering",
      retryable: true,
      requiredActions: ["inspect_journal_recovery"],
    };
    mocks.controlApiFetch.mockResolvedValue({ ok: false, status: 503, json: async () => problem });
    await expect(fetchRunDetail(addr, "run-1")).rejects.toMatchObject(problem);

    mocks.controlApiFetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ code: "journal_recovery_required", message: "partition recovering" }),
    });
    await expect(fetchRunDetail(addr, "run-1")).rejects.toMatchObject({
      code: "journal_recovery_required",
    });
  });

  it("raises a typed problem when a successful response is malformed", async () => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("unexpected token");
      },
    });
    await expect(fetchRunDetail(addr, "run-1")).rejects.toMatchObject({
      code: "invalid_service_response",
      retryable: true,
    });

    mocks.controlApiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ outcomeBanner: "missing required summary" }),
    });
    await expect(fetchRunDetail(addr, "run-1")).rejects.toMatchObject({
      code: "invalid_service_response",
      retryable: true,
    });
  });

  it("returns the parsed detail body on success", async () => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => detail({ runFacts: null, outcomeBanner: "Done" }),
    });
    expect(await fetchRunDetail(addr, "run-1")).toEqual(
      detail({ runFacts: null, outcomeBanner: "Done" }),
    );
  });
});

// The outcome-facts projection rides the SAME three-state semantics: the old
// binary collapse read a typed 500 (the server refusing to vouch for the
// terminal) as "no facts" and exited as if the run were clean.
describe("projectRunOutcomeFacts (three-state, D-16 exit projection)", () => {
  it("projects the outcome facts from the run detail summary", async () => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: true,
      json: async () =>
        detail({
          summary: {
            jobId: "job-1",
            runId: "run-1",
            state: "succeeded",
            outcomeFacts: {
              lifecycle: "succeeded",
              noChanges: false,
              checks: "not_configured",
              review: "not_run",
              reason: null,
              work_state: { state: "needs_input", source: "validated" },
            },
          },
        }),
    });
    expect(projectRunOutcomeFacts(await fetchRunDetail(addr, "run-1"))).toMatchObject({
      lifecycle: "succeeded",
      work_state: { state: "needs_input" },
    });
  });

  it("soft-fails to null on a missing detail and on transport unavailability", async () => {
    mocks.controlApiFetch.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
    expect(projectRunOutcomeFacts(await fetchRunDetail(addr, "run-1"))).toBeNull();
    mocks.controlApiFetch.mockRejectedValue(new Error("socket lost"));
    expect(projectRunOutcomeFacts(await fetchRunDetail(addr, "run-1"))).toBeNull();
  });

  it("raises a typed 500 run_facts_invalid instead of collapsing it to null", async () => {
    mocks.controlApiFetch.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({
        code: "run_facts_invalid",
        message: "canonical RunFacts receipt is invalid",
        retryable: false,
      }),
    });
    await expect(fetchRunDetail(addr, "run-1").then(projectRunOutcomeFacts)).rejects.toMatchObject({
      code: "run_facts_invalid",
      retryable: false,
    });
  });
});
