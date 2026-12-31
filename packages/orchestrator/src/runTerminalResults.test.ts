import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { ArtifactStore } from "@claudexor/artifact-store";
import { EventLog, readRunEvents } from "@claudexor/event-log";
import { RunFailure } from "@claudexor/schema";
import { orderedAppender } from "@claudexor/util";
import {
  MEDIA_DELIVERY_WARNING,
  cancelledResult,
  failTerminally,
  writeCancelledMediaFailure,
  writeFailure,
} from "./runTerminalResults.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}, 0); // synchronous removal: no deadline (#376, see vitest.setup.ts)

function written(failure: Parameters<typeof writeFailure>[2]) {
  const root = mkdtempSync(join(tmpdir(), "claudexor-write-failure-"));
  dirs.push(root);
  const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
  const paths = store.createRun("run-1");
  writeFailure(store, paths, failure);
  const raw = store.readYaml(join(paths.finalDir, "failure.yaml"));
  return { raw, parsed: RunFailure.parse(raw) };
}

const base = { phase: "harness", category: "harness_error", safeMessage: "at capacity" };

it.each([
  ["unread week", 0.8, null, null, "fresh poll"],
  ["full reserve", 0, null, null, "leaves no quota"],
  ["dated reserve", 0.8, 0.85, "2099-01-01T00:00:00Z", "wait for the reset"],
] as const)("writes the reserve remedy (%s)", (_, threshold, usedRatio, resetsAt, advice) => {
  const { parsed } = written({
    ...base,
    category: "harness_unavailable",
    code: "subscription_window_exhausted",
    quotaRefusal: {
      basis: "owner_reserve",
      threshold,
      usedRatio,
      constraintId: usedRatio === null ? null : "seven_day",
    },
    resetsAt,
  });
  expect(parsed.nextActions[0]).toContain(advice);
  if (threshold > 0) expect(parsed.nextActions.join(" ")).not.toContain("leaves no quota");
});

describe("writeFailure vendorFailure", () => {
  it.each([{}, { vendorFailure: null }])(
    "writes an explicit null without vendor evidence (%j)",
    (options) => {
      const { raw, parsed } = written({ ...base, ...options });
      expect(raw).toHaveProperty("vendorFailure", null);
      expect(parsed.vendorFailure).toBeNull();
    },
  );

  it("redacts a secret-like token inside the vendor's words and keeps null parts null (INV-146)", () => {
    // Assembled at runtime so the source never holds a contiguous secret-like token.
    const token = ["sk-or-v1", "c".repeat(40)].join("-");
    const { parsed: failure } = written({
      ...base,
      vendorFailure: { code: null, message: `rejected key ${token}`, source: "codex_rollout" },
    });
    expect(failure.vendorFailure?.code).toBeNull();
    expect(failure.vendorFailure?.message).not.toContain(token);
    expect(failure.vendorFailure?.message).toContain("[redacted]");
    expect(failure.vendorFailure?.source).toBe("codex_rollout");
  });
});

describe("writeCancelledMediaFailure relabels the record its caller already read", () => {
  it("uses the passed record, honours a known null absence, and reads the file only when omitted", () => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-cancel-media-"));
    dirs.push(root);
    const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
    const paths = store.createRun("run-1");
    const stage = () =>
      writeFailure(store, paths, {
        phase: "capture",
        category: "harness_error",
        safeMessage: "capture refused",
        harnessId: "claude",
        attemptId: "a01",
        rawDetailRef: "final/raw-detail.md",
        logRefs: ["events.jsonl"],
        eventRefs: ["harness.event#9"],
        runDir: paths.root,
        captureFailure: { code: "capture_read_failed", message: "workspace file refused" },
        nextActions: ["Open diagnostics"],
      });
    const statement = { summary: `run cancelled\n\n${MEDIA_DELIVERY_WARNING}`, poolAttempts: [] };
    const mediaRefusal = {
      kind: "delivery_unknown",
      source: "raw_api_post",
      reason: "http_status",
      http_status: 502,
    } as const;

    // A caller that read the record, then the file changed under it: the
    // relabel keeps what the caller read — a second read of the now-replaced
    // file would drop the capture details and references the first kept.
    stage();
    const prepared = RunFailure.parse(store.readYaml(join(paths.finalDir, "failure.yaml")));
    store.writeYaml(join(paths.finalDir, "failure.yaml"), { replaced: "a later writer" });
    expect(writeCancelledMediaFailure(store, paths, statement, mediaRefusal, prepared)).toBe(
      "capture",
    );
    const relabelled = RunFailure.parse(store.readYaml(join(paths.finalDir, "failure.yaml")));
    expect(relabelled).toMatchObject({
      phase: "capture",
      category: "cancelled",
      code: "delivery_unknown",
      requestRefusal: mediaRefusal,
      harnessId: "claude",
      attemptId: "a01",
      attemptIsAuthor: true,
      rawDetailRef: "final/raw-detail.md",
      logRefs: ["events.jsonl"],
      eventRefs: ["harness.event#9"],
      captureFailure: { code: "capture_read_failed", message: "workspace file refused" },
    });
    expect(relabelled.safeMessage).toContain("may have been processed and billed");
    expect(relabelled.nextActions).toContain("Open diagnostics");

    // A known absence (null) does not reread: even the staged record on disk
    // cannot resurrect capture facts the caller never saw.
    stage();
    expect(writeCancelledMediaFailure(store, paths, statement, mediaRefusal, null)).toBe("harness");
    expect(
      RunFailure.parse(store.readYaml(join(paths.finalDir, "failure.yaml"))).captureFailure,
    ).toBeUndefined();

    // A caller without a record omits the argument: the one read happens
    // here, and the capture facts and references survive as before.
    stage();
    expect(writeCancelledMediaFailure(store, paths, statement, mediaRefusal)).toBe("capture");
    expect(RunFailure.parse(store.readYaml(join(paths.finalDir, "failure.yaml")))).toMatchObject({
      phase: "capture",
      category: "cancelled",
      captureFailure: { code: "capture_read_failed" },
      rawDetailRef: "final/raw-detail.md",
    });
  });
});

it.each([false, true])(
  "announces an immediate Ask cancellation summary only after writing it (blocked=%s)",
  (blocked) => {
    const root = mkdtempSync(join(tmpdir(), "claudexor-cancel-summary-"));
    dirs.push(root);
    const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
    const paths = store.createRun("run-1");
    const summary = join(paths.finalDir, "summary.md");
    if (blocked) mkdirSync(summary);
    const write = vi.spyOn(store, "writeText");
    let atReady = "";
    const log = new EventLog(paths.eventsPath, "run-1", "task-1", (event) => {
      if (event.type === "output.ready" && !blocked && existsSync(summary))
        atReady = readFileSync(summary, "utf8");
    });
    try {
      const result = cancelledResult(
        log,
        "run-1",
        "task-1",
        "ask",
        paths.root,
        [],
        undefined,
        null,
        undefined,
        store,
      );
      expect(write).toHaveBeenCalledWith(summary, expect.stringContaining("run cancelled"));
      expect(write.mock.results[0]?.type).toBe(blocked ? "throw" : "return");
      const { events } = readRunEvents(paths.eventsPath);
      expect(events.map((e) => e.type)).toEqual(
        blocked ? ["run.failed"] : ["output.ready", "run.failed"],
      );
      expect(events.at(-1)?.payload).toMatchObject({ lifecycle: "cancelled" });
      expect(result.lifecycle).toBe("cancelled");
      if (!blocked) {
        expect(events[0]?.payload).toMatchObject({ kind: "summary", path: "final/summary.md" });
        expect(atReady).toContain("run cancelled");
      }
    } finally {
      log.dispose();
    }
  },
);

describe("a terminal helper meets a line its run lost (#704)", () => {
  /** A queued run log whose durable sink refuses the line with text "lost";
   * that line has landed and its failure is held, nobody awaiting it. */
  async function heldLoss(runId: string) {
    const root = mkdtempSync(join(tmpdir(), "claudexor-held-loss-"));
    dirs.push(root);
    const store = new ArtifactStore(root, { claudexorDir: join(root, "runtime") });
    const paths = store.createRun(runId);
    const log = new EventLog(
      paths.eventsPath,
      runId,
      "task-1",
      (event) => {
        if (event.payload["text"] === "lost") throw new Error("journal refused the line");
      },
      undefined,
      undefined,
      { queued: true },
    );
    log.emit("run.created", {});
    log.deferTerminal();
    log.emit("harness.event", { text: "lost" });
    await orderedAppender.drained(paths.eventsPath);
    return { store, paths, log };
  }

  const statement = "Run events did not reach the journal: journal refused the line";

  it("failTerminally still stashes its output and run.failed, and states the loss", async () => {
    const { store, paths, log } = await heldLoss("run-fail");
    const result = failTerminally(
      log,
      store,
      paths,
      "run-fail",
      "task-1",
      "agent",
      "race",
      new Error("all candidates failed"),
    );
    // Direction 1: neither its output nor its terminal is lost to the held failure.
    expect(log.deferredTerminalPending()?.type).toBe("run.failed");
    expect(String(log.deferredTerminalPending()?.payload["error"])).toContain(statement);
    await log.commitDeferredTerminal();
    expect(readRunEvents(paths.eventsPath).events.map((event) => event.type)).toEqual([
      "run.created",
      "harness.event",
      "output.ready",
      "run.failed",
    ]);
    // Direction 2: the strategy's own verdict and cause stand, the loss beside it.
    expect(result.lifecycle).toBe("failed");
    expect(result.summary).toContain("all candidates failed");
    expect(result.summary).toContain(statement);
    expect(
      RunFailure.parse(store.readYaml(join(paths.finalDir, "failure.yaml"))).safeMessage,
    ).toContain(statement);
  });

  it("cancelledResult still stashes its output and cancelled terminal, and states the loss", async () => {
    const { store, paths, log } = await heldLoss("run-cancel");
    const result = cancelledResult(
      log,
      "run-cancel",
      "task-1",
      "agent",
      paths.root,
      [],
      undefined,
      null,
      undefined,
      store,
    );
    expect(log.deferredTerminalPending()?.payload["lifecycle"]).toBe("cancelled");
    await log.commitDeferredTerminal();
    expect(
      readRunEvents(paths.eventsPath)
        .events.map((event) => event.type)
        .slice(-2),
    ).toEqual(["output.ready", "run.failed"]);
    expect(result.lifecycle).toBe("cancelled");
    expect(result.summary).toContain("run cancelled");
    expect(result.summary).toContain(statement);
    expect(readFileSync(join(paths.finalDir, "summary.md"), "utf8")).toContain(statement);
  });

  it("writes claude_stdout provider_refused nextActions without claiming nonexistent retained-output.md", () => {
    const { parsed } = written({
      ...base,
      code: "provider_refused",
      requestRefusal: {
        kind: "provider_refused",
        source: "claude_stdout",
        cause: "content_filter",
      },
    });
    expect(parsed.code).toBe("provider_refused");
    expect(parsed.requestRefusal).toEqual({
      kind: "provider_refused",
      source: "claude_stdout",
      cause: "content_filter",
    });
    expect(parsed.nextActions?.join(" ") ?? "").not.toContain("retained-output.md");
    expect(parsed.nextActions?.join(" ") ?? "").toContain("Claudexor did not retry");
  });
});
