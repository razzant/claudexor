import { describe, expect, it } from "vitest";
import { OPERATION_CATALOG } from "./operation-catalog.js";

const op = (method: string, path: string) =>
  OPERATION_CATALOG.operations.find((o) => o.method === method && o.path === path);

describe("operation catalog wording (QA-039 / QA-049)", () => {
  it("describes uploads honestly as single-shot — no resumable/append/range claim", () => {
    // The store is single-shot (ResourceStore truncates on write and requires
    // the whole declared body in ONE request); the catalog must not promise a
    // resumable/append/byte-range protocol it cannot honor.
    const uploadSummaries = [
      op("POST", "/v2/uploads"),
      op("PUT", "/v2/uploads/:id/bytes"),
      op("GET", "/v2/uploads/:id"),
    ].map((o) => {
      expect(o).toBeDefined();
      return (o?.summary ?? "").toLowerCase();
    });
    for (const summary of uploadSummaries) {
      // The honest "not resumable" disclosure is allowed; any AFFIRMATIVE
      // resumable/append/byte-range claim is not.
      const affirmative = summary.replace(/\bnot\b[^.]*?resumable[^.]*/g, "");
      expect(affirmative).not.toMatch(/resumable|append|byte range|content-range|upload-offset/);
    }
    // The PUT descriptor states the single-request contract explicitly.
    expect(op("PUT", "/v2/uploads/:id/bytes")?.summary.toLowerCase()).toMatch(/one request|single/);
  });

  it("advertises the opt-in store identity and capabilities headers on the handshake", () => {
    expect(op("POST", "/v2/handshake")?.parameters).toEqual([
      expect.objectContaining({
        name: "x-claudexor-store-identity",
        location: "header",
        required: false,
        enum: ["1"],
      }),
      expect.objectContaining({
        name: "x-claudexor-capabilities",
        location: "header",
        required: false,
        enum: ["1"],
      }),
    ]);
  });

  it("advertises continuity.degraded on both thread reads as its own opt-in", () => {
    for (const path of ["/v2/threads/:id", "/v2/threads/:id/history"]) {
      const parameters = op("GET", path)?.parameters ?? [];
      expect(parameters.find((p) => p.name === "x-claudexor-continuity-degraded")).toMatchObject({
        location: "header",
        required: false,
        enum: ["1"],
        description: expect.stringContaining("`continuity.degraded`"),
      });
      const deadline = parameters.find((p) => p.name === "x-claudexor-capabilities");
      expect(deadline?.description).toContain("run-deadline/1");
      expect(deadline?.description).not.toContain("degraded");
    }
  });

  it("advertises the run-deadline/1 read and set routes", () => {
    expect(op("GET", "/v2/runs/:id/deadline")).toMatchObject({
      mutability: "read_only",
      responseSchema: "RunDeadlineSnapshot",
    });
    expect(op("PATCH", "/v2/runs/:id/deadline")).toMatchObject({
      mutability: "mutating",
      requestSchema: "RunDeadlineSetRequest",
      responseSchema: "RunDeadlineSnapshot",
    });
  });

  it("advertises DELETE /v2/projects/:id as a fenced, artifact-retaining removal", () => {
    const remove = op("DELETE", "/v2/projects/:id");
    expect(remove).toBeDefined();
    expect(remove?.mutability).toBe("mutating");
    expect(remove?.responseSchema).toBe("ControlProjectRemoveReceipt");
    expect(remove?.summary.toLowerCase()).toMatch(/409|refused/);
    expect(remove?.summary).toMatch(/artifacts are left to normal GC/i);
  });

  it("advertises the fixed-window route-health read as a global fact without query parameters", () => {
    const health = op("GET", "/v2/daemon/route-health");
    expect(health).toMatchObject({
      mutability: "read_only",
      requestSchema: null,
      responseSchema: "ControlRouteHealth",
      applicability: "global",
      idempotency: "natural",
    });
    // Its only parameter is the reader's failure-code vocabulary, never a window.
    expect(health?.parameters.map((p) => [p.location, p.name])).toEqual([
      ["header", "x-claudexor-failure-codes"],
    ]);
    expect(health?.summary).toContain("seven days");
    expect(health?.summary.toLowerCase()).not.toMatch(/threshold.*(alarm|alert)|alarm/);
  });

  it("advertises addressed run timer read and revision-guarded mutation", () => {
    const read = op("GET", "/v2/runs/:id/time-limit");
    const patch = op("PATCH", "/v2/runs/:id/time-limit");
    expect(read).toMatchObject({
      mutability: "read_only",
      responseSchema: "RunTimeLimitSnapshot",
      applicability: "run",
    });
    expect(patch).toMatchObject({
      mutability: "mutating",
      requestSchema: "RunTimeLimitRequest",
      responseSchema: "RunTimeLimitSnapshot",
      applicability: "run",
      idempotency: "none",
    });
    expect(patch?.summary).toContain("expected revision");
  });

  it("advertises the typed taken decision for captured terminal patches", () => {
    const decision = op("POST", "/v2/runs/:id/decision");
    expect(decision).toMatchObject({
      requestSchema: "ControlRunDecisionRequest",
      responseSchema: "ControlRunDecisionResponse",
      idempotency: "key_required",
    });
    expect(decision?.summary).toMatch(/taken/);
    expect(decision?.summary).toMatch(/captured_result/);
  });
});
