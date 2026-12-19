import { describe, expect, it } from "vitest";
import AjvModule from "ajv";
import { WorkReport, WORK_REPORT_TRANSPORT_SCHEMA, buildWorkReportEnvelope } from "./index.js";

const Ajv = AjvModule.default ?? (AjvModule as unknown as typeof AjvModule.default);

describe("WorkReport wire type (D-16)", () => {
  it("accepts a completed report with no required_inputs", () => {
    expect(WorkReport.parse({ state: "completed", required_inputs: [] })).toEqual({
      state: "completed",
      required_inputs: [],
    });
  });

  it("does NOT enforce cross-field rules on the wire (the finalizer does)", () => {
    // A completed report WITH required_inputs is permissive on the wire so a
    // broken report is a typed contract failure, not a parse throw that loses
    // the whole answer.
    const report = {
      state: "completed",
      required_inputs: [{ kind: "file", locator: null, description: "x" }],
    };
    expect(WorkReport.parse(report)).toEqual(report);
  });

  it("caps required_inputs at 16", () => {
    const many = Array.from({ length: 17 }, () => ({
      kind: "context" as const,
      locator: null,
      description: "x",
    }));
    const limit = { state: "needs_input", required_inputs: many.slice(0, 16) };
    expect(WorkReport.safeParse(limit).data).toEqual(limit);
    expect(() => WorkReport.parse({ state: "needs_input", required_inputs: many })).toThrow();
  });
});

describe("WORK_REPORT_TRANSPORT_SCHEMA", () => {
  const ajv = new Ajv({ allErrors: true, strict: false });

  it("validates a real completed WorkReport and rejects an unknown key", () => {
    const validate = ajv.compile(WORK_REPORT_TRANSPORT_SCHEMA);
    expect(validate({ state: "completed", required_inputs: [] })).toBe(true);
    expect(validate({ state: "completed", required_inputs: [], extra: 1 })).toBe(false);
    expect(validate({ state: "bogus", required_inputs: [] })).toBe(false);
  });

  it("mirrors the Zod key surface (drift guard)", () => {
    const props = WORK_REPORT_TRANSPORT_SCHEMA["properties"] as Record<string, unknown>;
    expect(Object.keys(props).sort()).toEqual(["required_inputs", "state"]);
    expect(Object.keys(props).sort()).toEqual(WorkReport.keyof().options.sort());
    expect(WORK_REPORT_TRANSPORT_SCHEMA["required"]).toEqual(["state", "required_inputs"]);
    expect(WORK_REPORT_TRANSPORT_SCHEMA["additionalProperties"]).toBe(false);
  });
});

describe("buildWorkReportEnvelope", () => {
  const caller = {
    type: "object",
    properties: { x: { type: "string" } },
    additionalProperties: false,
  };
  it.each([
    { kind: "report only", schema: null, payload: {} },
    { kind: "text", schema: "string" as const, payload: { output: "done" } },
    { kind: "caller schema", schema: caller, payload: { output: { x: "done" } } },
  ])("validates the $kind envelope and its report", ({ schema, payload }) => {
    const before = structuredClone(schema);
    const env = buildWorkReportEnvelope(schema);
    const properties = env["properties"] as Record<string, unknown>;
    expect(env["required"]).toEqual(schema === null ? ["work_report"] : ["work_report", "output"]);
    expect(env["additionalProperties"]).toBe(false);
    expect(properties).toHaveProperty("work_report");
    if (schema === null) expect(properties).not.toHaveProperty("output");
    else if (schema === "string") expect(properties["output"]).toEqual({ type: "string" });
    else {
      expect(properties["output"]).toBe(schema);
      expect(schema).toEqual(before);
    }
    const validate = new Ajv({ strict: false }).compile(env);
    const report = { state: "completed", required_inputs: [] };
    expect(validate({ ...payload, work_report: report })).toBe(true);
    expect(validate({ ...payload, work_report: { ...report, state: "bogus" } })).toBe(false);
  });
});
