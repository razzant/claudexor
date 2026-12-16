/**
 * Account-credit evidence on the run detail (Claudexor #842): only a reader that
 * negotiated `x-claudexor-account-credits: 1` sees `attemptExecution[].
 * creditAdmissions`, projected from the attempt's recorded admissions. Every
 * other reader keeps the released strict shape.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { ControlRunDetail, RunTelemetry, SCHEMA_VERSION } from "@claudexor/schema";
import {
  ACCOUNT_CREDITS_HEADER,
  readsAccountCredits,
  wireCreditAdmissions,
} from "./account-credits-read.js";
import { projectBulkJob } from "./bulk-worker.js";
import { runDetailReadOptions } from "./run-detail-route.js";
import type { DaemonRunRecord } from "./run-record.js";
import { detailFor } from "./run-projection.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

const at = "2026-12-15T00:00:00.000Z";
const ADMISSION = {
  client: "ouroboros",
  harness_id: "codex",
  profile_id: "work",
  payer_id: "payer-a121",
};
const SECOND_ADMISSION = {
  client: "ouroboros",
  harness_id: "codex",
  profile_id: "backup",
  payer_id: "payer-b242",
};

function attempt(id: string, creditAdmissions?: unknown): Record<string, unknown> {
  return {
    attempt_id: id,
    harness_id: "codex",
    web: WEB,
    ...(creditAdmissions === undefined ? {} : { credit_admissions: creditAdmissions }),
  };
}

const WEB = {
  required: false,
  policy: "off",
  effective_mode: "off",
  attempted: false,
  satisfied: false,
  status: "none",
  tool: null,
  target: null,
  error_summary: null,
};

/** A succeeded run whose telemetry carries exactly `attempts` (written as given). */
function run(attempts: unknown[]): DaemonRunRecord {
  const runDir = mkdtempSync(join(tmpdir(), "claudexor-account-credits-"));
  roots.push(runDir);
  for (const dir of ["context", "final", "arbitration", "reviews"]) mkdirSync(join(runDir, dir));
  const record: DaemonRunRecord = {
    id: "job-1",
    runId: "run-1",
    taskId: "task-1",
    state: "succeeded",
    runDir,
    params: { mode: "ask", scope: { kind: "project", root: runDir }, prompt: "credits" },
  };
  const telemetry = RunTelemetry.parse({
    schema_version: SCHEMA_VERSION,
    run_id: record.runId,
    task_id: record.taskId,
    mode: "ask",
    requested_access: "readonly",
    effective_access: "readonly",
    external_context_policy: "off",
    effective_web_mode: "off",
    web: WEB,
    generated_at: at,
  });
  writeFileSync(join(runDir, "final", "telemetry.yaml"), stringifyYaml({ ...telemetry, attempts }));
  return record;
}

/** The answer as a client receives it: undefined optional keys are not on the wire. */
const wire = (detail: ReturnType<typeof detailFor>) =>
  JSON.parse(JSON.stringify(detail)) as ReturnType<typeof ControlRunDetail.parse>;
const projected = (record: DaemonRunRecord, optedIn: boolean) =>
  wire(detailFor(record, [], 0, null, [], { includeCreditAdmissions: optedIn }));
const bulkDetail = async (record: DaemonRunRecord, accountCredits: boolean) => {
  const serialized = await projectBulkJob(
    {
      kind: "detail",
      input: {
        record,
        cursor: 0,
        pending: [],
        operator: null,
        children: [],
        accountCredits,
      },
    },
    async () => null,
  );
  if (typeof serialized !== "string") throw new Error("Expected serialized run detail");
  return ControlRunDetail.parse(JSON.parse(serialized));
};

describe("account-credit admissions on the run detail", () => {
  it("keeps the released shape for a reader that did not negotiate", () => {
    const record = run([attempt("a01", [ADMISSION, SECOND_ADMISSION])]);
    const detail = projected(record, false);
    expect(detail.attemptExecution).toHaveLength(1);
    expect(detail.attemptExecution?.[0]).toMatchObject({ attemptId: "a01", harnessId: "codex" });
    expect(detail.attemptExecution?.[0]).not.toHaveProperty("creditAdmissions");
  });

  it("projects the recorded admissions in order for a negotiated reader", () => {
    const record = run([attempt("a01", [ADMISSION, SECOND_ADMISSION])]);
    const detail = projected(record, true);
    expect(detail.attemptExecution?.[0]?.creditAdmissions).toEqual([
      { client: "ouroboros", harnessId: "codex", profileId: "work", payerId: "payer-a121" },
      { client: "ouroboros", harnessId: "codex", profileId: "backup", payerId: "payer-b242" },
    ]);
    // The opt-in adds exactly that key; every other field is the released shape.
    const { creditAdmissions: _added, ...optedIn } = detail.attemptExecution?.[0] ?? {};
    expect(optedIn).toEqual(projected(record, false).attemptExecution?.[0]);
  });

  it("reports each attempt separately, including an attempt without admissions", () => {
    const record = run([attempt("a01", [ADMISSION]), attempt("a02")]);
    const detail = projected(record, true);
    expect(detail.attemptExecution?.[0]?.creditAdmissions).toHaveLength(1);
    expect(detail.attemptExecution?.[1]).toMatchObject({ attemptId: "a02" });
    expect(detail.attemptExecution?.[1]).not.toHaveProperty("creditAdmissions");
  });

  it("omits an empty recorded list even for a negotiated reader", () => {
    const record = run([attempt("a01", [])]);
    const [first] = projected(record, true).attemptExecution ?? [];
    expect(first).toMatchObject({ attemptId: "a01" });
    expect(first).not.toHaveProperty("creditAdmissions");
  });

  it("reads telemetry written before the field existed unchanged", () => {
    const record = run([attempt("a01")]);
    const detail = projected(record, true);
    expect(detail.attemptExecution).toEqual(projected(record, false).attemptExecution);
    expect(detail.attemptExecution?.[0]).toMatchObject({ attemptId: "a01" });
    expect(detail.attemptExecution?.[0]).not.toHaveProperty("creditAdmissions");
  });

  it("leaves the attempt evidence unknown when a recorded admission is malformed", () => {
    // An unknown record shape fails the telemetry read as a whole; the detail
    // still answers, without inventing attempt evidence.
    const record = run([attempt("a01", [{ client: "ouroboros", harness_id: "codex" }])]);
    expect(projected(record, false).attemptExecution).toBeUndefined();
    expect(projected(record, true).attemptExecution).toBeUndefined();
  });

  it("carries the negotiation through the bulk worker that serves GET /v2/runs/:id", async () => {
    const record = run([attempt("a01", [ADMISSION])]);
    const optedIn = await bulkDetail(record, true);
    expect(optedIn.attemptExecution?.[0]?.creditAdmissions).toEqual([
      { client: "ouroboros", harnessId: "codex", profileId: "work", payerId: "payer-a121" },
    ]);
    const plain = await bulkDetail(record, false);
    expect(plain.attemptExecution?.[0]).toMatchObject({ attemptId: "a01" });
    expect(plain.attemptExecution?.[0]).not.toHaveProperty("creditAdmissions");
  });
});

function requestWithCreditsHeader(value?: string | string[]): IncomingMessage {
  const req = new IncomingMessage(new Socket());
  if (value !== undefined) req.headers = { [ACCOUNT_CREDITS_HEADER]: value };
  return req;
}

describe("the account-credits read header", () => {
  it("is the canonical name and opts in only on the exact value 1", () => {
    expect(ACCOUNT_CREDITS_HEADER).toBe("x-claudexor-account-credits");
    const reads = (value: string | string[] | undefined) =>
      readsAccountCredits(requestWithCreditsHeader(value));
    expect(reads("1")).toBe(true);
    for (const value of [undefined, "", "0", "true", "2", ["1"]]) expect(reads(value)).toBe(false);
  });

  it("maps recorded admissions to wire shape and omits an empty list", () => {
    expect(wireCreditAdmissions(undefined)).toBeUndefined();
    expect(wireCreditAdmissions([])).toBeUndefined();
    expect(wireCreditAdmissions([ADMISSION])).toEqual([
      { client: "ouroboros", harnessId: "codex", profileId: "work", payerId: "payer-a121" },
    ]);
  });

  it("reaches the detail read through the route's own read options", () => {
    const url = new URL("http://127.0.0.1/v2/runs/run-1?includeTimelineFacts=true");
    const read = (value?: string) => runDetailReadOptions(url, requestWithCreditsHeader(value));
    expect(read("1")).toEqual({
      includeFinalMessages: undefined,
      includeEarlierAssistantOutput: undefined,
      includeTimelineFacts: true,
      accountCredits: true,
    });
    expect(read(undefined)).not.toHaveProperty("accountCredits");
    expect(read("0")).not.toHaveProperty("accountCredits");
  });
});
