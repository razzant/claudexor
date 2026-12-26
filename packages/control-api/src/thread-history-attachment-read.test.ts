import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ThreadHistoryRun } from "@claudexor/schema";
import { runDetailReadOptions } from "./run-detail-route.js";
import { detailFor } from "./run-projection.js";
import { projectHistoryRun } from "./thread-history-run.js";
import type { DaemonRunRecord } from "./run-record.js";

it("projects only one path-free AGY read warning from complete same-run status rows", () => {
  const runDir = mkdtempSync(join(tmpdir(), "cx-history-attachment-read-"));
  const record: DaemonRunRecord = {
    id: "job",
    runId: "run",
    taskId: "task",
    runDir,
    state: "succeeded",
    params: { mode: "ask", primaryHarness: "agy" },
  };
  const event = (seq: number, count: unknown) => ({
    seq,
    run_id: "run",
    task_id: "task",
    ts: "2026-12-21T12:00:00Z",
    type: "harness.event",
    payload: {
      harness_id: "agy",
      attempt_id: `a${seq}`,
      type: "status",
      text: "Warning: /engine/private/input.mp4",
      payload: {
        code: "agy_attachment_read_observation",
        unconfirmed_read_count: count,
        attachments: [{ path: "/engine/private/input.mp4", resource_id: "private-resource-id" }],
      },
    },
  });
  const path = join(runDir, "events.jsonl");
  const read = (include: boolean) =>
    projectHistoryRun(
      record,
      { waitingOnUser: false, asyncQuestionsOnly: false, childRunIds: [], operator: null },
      false,
      include,
    ).run;
  try {
    expect(read(true)).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
    const onlyReportedOutput = event(1, 0);
    const proseOnly = event(2, undefined);
    const stringCount = event(3, "9");
    const fractional = event(4, 8.5);
    const otherRun = { ...event(5, 6), run_id: "other" };
    const wrongSubtype = event(6, 7);
    wrongSubtype.payload.type = "message";
    const wrongHarness = event(7, 7);
    wrongHarness.payload.harness_id = "codex";
    const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");
    const invalid = [
      onlyReportedOutput,
      proseOnly,
      stringCount,
      fractional,
      otherRun,
      wrongSubtype,
      wrongHarness,
    ];
    writeFileSync(path, lines(invalid));
    expect(read(true)).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
    writeFileSync(
      path,
      lines([...invalid, event(8, 2), event(9, 1)]) + JSON.stringify(event(10, 4)),
    );
    const warning = read(true);
    expect(warning.agyUnconfirmedAttachmentReadCount).toBe(2);
    expect(warning.state).toBe("succeeded");
    expect(JSON.stringify(warning)).not.toContain("/engine/private/input.mp4");
    expect(JSON.stringify(warning)).not.toContain("private-resource-id");
    const legacy = ThreadHistoryRun.omit({ agyUnconfirmedAttachmentReadCount: true }).strict();
    expect(legacy.parse(read(false))).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
    // The run detail of the run's own journal reports the number under the same header.
    writeFileSync(
      path,
      lines([event(1, 0), event(2, 2), { ...wrongHarness, seq: 3 }, event(4, 1)]),
    );
    const detail = (header?: string) => {
      const headers = header === undefined ? {} : { "x-claudexor-thread-attachments": header };
      const { attachmentReads } = runDetailReadOptions(new URL("http://127.0.0.1/runs/run"), {
        headers,
      } as never);
      return detailFor(record, [], undefined, null, [], {
        includeAttachmentReads: attachmentReads,
      });
    };
    expect(detail("1").agyUnconfirmedAttachmentReadCount).toBe(2);
    for (const header of [undefined, "0"])
      expect(detail(header)).not.toHaveProperty("agyUnconfirmedAttachmentReadCount");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
