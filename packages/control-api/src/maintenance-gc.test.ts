import { expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ControlGcLastResponse, ControlGcReceipt, GcLastPass } from "@claudexor/schema";
import { handleMaintenanceRoute, type MaintenanceRouteContext } from "./maintenance-routes.js";
import { OPERATION_CATALOG } from "./operation-catalog.js";

const report = {
  held: { roots: 1, native_homes: 0 },
  holds: [{ class: "missing_partition", count: 1, example: "project A" }],
  deleted_lanes: 2,
  released_copies: [{ run_id: "run-old", project_root: "/project", freed_bytes: 1 }],
  kept_copies: [{ reason: "work", count: 1, example: "run-edited: /copy" }],
  truncated: true,
  effects: "unknown",
};

function fixture() {
  const receipt = ControlGcReceipt.parse({
    ...report,
    dry_run: false,
    started_at: "2026-10-27T00:00:00Z",
    finished_at: "2026-10-27T00:00:01Z",
    policy: { runs_max_age_days: 30, reviews_max_age_days: 14, keep_last_runs_per_project: 0 },
    examined_runs: 0,
    kept: {},
    freed_bytes: 0,
  });
  const runRetention = vi.fn(async () => receipt);
  const lastRetention = vi.fn(async (): Promise<ControlGcLastResponse> => ({ last: null }));
  const ctx: MaintenanceRouteContext = {
    services: { runRetention, lastRetention },
    readBody: vi.fn(async () => ({})),
    json: vi.fn(),
    requestError: vi.fn(),
  };
  return {
    ctx,
    runRetention,
    lastRetention,
    req: { url: "/v2/maintenance/gc" } as IncomingMessage,
    res: {} as ServerResponse,
  };
}
it("GET reads the saved record only, including absence, and the catalog declares it read-only", async () => {
  const f = fixture();
  expect(await handleMaintenanceRoute(f.ctx, "GET", "/maintenance/gc", f.req, f.res)).toBe(true);
  expect(f.lastRetention).toHaveBeenCalledTimes(1);
  expect(f.runRetention).not.toHaveBeenCalled();
  expect(f.ctx.readBody).not.toHaveBeenCalled();
  expect(f.ctx.json).toHaveBeenCalledWith(f.res, 200, ControlGcLastResponse.parse({ last: null }));
  expect(OPERATION_CATALOG.operations).toContainEqual(
    expect.objectContaining({
      method: "GET",
      path: "/v2/maintenance/gc",
      mutability: "read_only",
      responseSchema: "ControlGcLastResponse",
    }),
  );
});
it("rejects unknown GET query parameters but accepts the retention report option", async () => {
  const unknown = fixture();
  unknown.req.url += "?unexpected=true";
  expect(
    await handleMaintenanceRoute(unknown.ctx, "GET", "/maintenance/gc", unknown.req, unknown.res),
  ).toBe(true);
  expect(unknown.ctx.requestError).toHaveBeenCalledWith(
    unknown.res,
    expect.objectContaining({ message: "unsupported query parameter: unexpected" }),
    400,
  );
  expect(unknown.lastRetention).not.toHaveBeenCalled();

  const known = fixture();
  known.req.url += "?retention_report=true";
  expect(
    await handleMaintenanceRoute(known.ctx, "GET", "/maintenance/gc", known.req, known.res),
  ).toBe(true);
  expect(known.lastRetention).toHaveBeenCalledTimes(1);
  expect(known.ctx.json).toHaveBeenCalledWith(known.res, 200, { last: null });
});
it.each([undefined, false, true])(
  "POST exposes new fields only with retention_report=%s",
  async (optIn) => {
    const f = fixture();
    if (optIn !== undefined) f.ctx.readBody = async () => ({ retention_report: optIn });
    await handleMaintenanceRoute(f.ctx, "POST", "/maintenance/gc", f.req, f.res);
    expect(f.runRetention).toHaveBeenCalledTimes(1);
    expect(f.lastRetention).not.toHaveBeenCalled();
    expect(f.ctx.json).toHaveBeenCalledExactlyOnceWith(f.res, 200, expect.anything());
    const body = vi.mocked(f.ctx.json).mock.calls[0]![2];
    if (optIn) expect(body).toMatchObject(report);
    else {
      for (const key of Object.keys(report)) expect(body).not.toHaveProperty(key);
      expect(
        ControlGcReceipt.omit({
          held: true,
          holds: true,
          truncated: true,
          effects: true,
          deleted_lanes: true,
          released_copies: true,
          kept_copies: true,
        }).safeParse(body).success,
      ).toBe(true);
    }
  },
);

it.each([undefined, false, true])(
  "GET exposes history only with retention_report=%s",
  async (optIn) => {
    const f = fixture();
    const last = GcLastPass.parse({
      outcome: "completed",
      started_at: "2026-10-27T00:00:00Z",
      finished_at: "2026-10-27T00:00:01Z",
      last_completed_at: "2026-10-27T00:00:01Z",
      failed_or_held_streak: 0,
      freed_bytes: 0,
      kept: {},
      held: {},
      holds: [],
      errors: { count: 0, first: null },
    });
    f.lastRetention.mockResolvedValue({ last });
    if (optIn !== undefined) f.req.url += `?retention_report=${optIn}`;
    await handleMaintenanceRoute(f.ctx, "GET", "/maintenance/gc", f.req, f.res);
    expect(f.ctx.json).toHaveBeenCalledExactlyOnceWith(f.res, 200, expect.anything());
    expect(f.lastRetention).toHaveBeenCalledOnce();
    const body = vi.mocked(f.ctx.json).mock.calls[0]![2] as ControlGcLastResponse;
    expect(body.last).toMatchObject({ outcome: "completed", finished_at: "2026-10-27T00:00:01Z" });
    expect(Object.hasOwn(body.last!, "last_completed_at")).toBe(optIn === true);
    expect(Object.hasOwn(body.last!, "failed_or_held_streak")).toBe(optIn === true);
    if (optIn) expect(body.last).toEqual(last);
    else {
      // Main's strict schema has exactly this pre-history last-pass shape.
      const mainResponse = ControlGcLastResponse.extend({
        last: GcLastPass.omit({ last_completed_at: true, failed_or_held_streak: true }).nullable(),
      });
      expect(mainResponse.safeParse(body).success).toBe(true);
    }
    expect(f.runRetention).not.toHaveBeenCalled();
  },
);
