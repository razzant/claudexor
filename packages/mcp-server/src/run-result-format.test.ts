import { describe, expect, it } from "vitest";
import { McpRunToolResult, readDecidingRoute } from "@claudexor/schema";
import { formatRunResult, mcpRunForReader, structuredRunResult } from "./run-result-format.js";

describe("launch handle mirrors", () => {
  it.each([
    { jobId: "job-q", runId: "", status: "queued" },
    { jobId: "job-f", runId: "", status: "failed" },
    { jobId: "job-b", runId: "actual-run", status: "running" },
  ])("mirrors accepted group/store metadata in both channels for $status", (handle) => {
    const taskGroupId = "11111111-1111-4111-8111-111111111111";
    const storeId = "22222222-2222-4222-8222-222222222222";
    const receipt = { ...handle, summary: "accepted", taskGroupId, storeId };
    const text = formatRunResult(receipt);
    expect(text).toContain(`taskGroupId: ${taskGroupId}`);
    expect(text).toContain(`storeId: ${storeId}`);
    const structured = structuredRunResult(receipt);
    expect(structured).toMatchObject({
      jobId: handle.jobId,
      runId: handle.runId || null,
      taskGroupId,
      storeId,
    });
    expect(McpRunToolResult.parse(structured)).toMatchObject({ taskGroupId, storeId });
  });

  it("mirrors an ordinary handle's accepting store in both channels", () => {
    const storeId = "22222222-2222-4222-8222-222222222222";
    const handle = { summary: "accepted", jobId: "job-q", runId: "", status: "queued", storeId };
    expect(formatRunResult(handle)).toContain(`storeId: ${storeId}`);
    expect(structuredRunResult(handle)).toMatchObject({ storeId });
    expect(McpRunToolResult.parse(structuredRunResult(handle)).storeId).toBe(storeId);
    for (const invalid of ["", 42]) {
      const stale = { ...handle, storeId: invalid };
      expect(formatRunResult(stale)).not.toContain("storeId");
      expect(structuredRunResult(stale)).not.toHaveProperty("storeId");
    }
  });

  it("carries a queued job id in text and structured content", () => {
    const queued = {
      summary: "accepted as job job-q",
      jobId: "job-q",
      runId: "",
      status: "queued",
    };
    expect(formatRunResult(queued)).toBe("accepted as job job-q\n\njobId: job-q\nstatus: queued");
    expect(structuredRunResult(queued)).not.toHaveProperty("taskGroupId");
    expect(structuredRunResult(queued)).not.toHaveProperty("storeId");
    expect(McpRunToolResult.parse(structuredRunResult(queued))).toMatchObject({
      jobId: "job-q",
      runId: null,
      status: "queued",
    });
  });

  it("names both handles of a bound run and an unknown state as null", () => {
    const bound = { summary: "run running", jobId: "job-1", runId: "run-1", status: "" };
    expect(formatRunResult(bound)).toBe("run running\n\nrunId: run-1\njobId: job-1");
    expect(structuredRunResult(bound)).toMatchObject({
      jobId: "job-1",
      runId: "run-1",
      status: null,
    });
  });

  it("mirrors a result's typed patch-view absence in both channels", () => {
    const objectResult = {
      digest: `sha256:${"a".repeat(64)}`,
      patchView: "unavailable",
      reason: "exceeds_view_limit",
      estimatedBytes: 300_000_000,
      changedFiles: 3,
    };
    const run = { summary: "run succeeded", runId: "run-1", status: "succeeded", objectResult };
    expect(formatRunResult(run)).toContain("no patch view (exceeds_view_limit, 3 changed files)");
    const structured = structuredRunResult(run);
    expect(structured["objectResult"]).toEqual(objectResult);
    expect(McpRunToolResult.parse(structured).objectResult).toEqual(objectResult);
  });

  it("warns about unread attachments in text and keeps the released structured shape", () => {
    const run = { summary: "answered", runId: "run-1", status: "succeeded" };
    const unread = { ...run, agyUnconfirmedAttachmentReadCount: 2 };
    expect(formatRunResult(unread)).toBe(
      `${formatRunResult(run)}\nWARNING: no read output observed for 2 attachment(s); the answer may omit them.`,
    );
    for (const receipt of [false, true])
      expect(mcpRunForReader(unread, receipt)).toEqual(mcpRunForReader(run, receipt));
    expect(structuredRunResult(unread)).toEqual(structuredRunResult(run));
  });

  it("states a run without an object result as null, never as an absent fact", () => {
    const structured = structuredRunResult({ summary: "answered", runId: "run-1" });
    expect(structured["objectResult"]).toBeNull();
    expect(McpRunToolResult.parse(structured).objectResult).toBeNull();
  });
});

it("mirrors an engine model fallback and the attempt's declared file boundary", () => {
  const route = {
    requestedHarness: "cursor",
    requestedModel: "preferred",
    harnessId: "cursor",
    adapterHandoff: true,
    submittedModel: "alternate",
    modelFallback: true,
    observedModel: null,
    verified: false,
  };
  const routeControls = [
    {
      harnessId: "cursor",
      webMode: "off",
      webMechanism: "tools",
      browser: false,
      access: "readonly",
      accessMechanism: "tool_allowlist",
      nativeAccess: null,
      homeScoped: null,
      nativeSessionStarted: false,
    },
  ];
  const result = { summary: "synthetic", runId: "run-1", route, routeControls };
  expect(formatRunResult(result)).toContain(
    "adapter cursor/alternate; reported unknown (fallback model)",
  );
  expect(formatRunResult(result)).toContain(
    "readonly — no OS file boundary declared (prepared; no native start reported)",
  );
  const structured = structuredRunResult(result);
  expect(structured).not.toHaveProperty("route");
  expect(structured).not.toHaveProperty("routeControls");
  expect(McpRunToolResult.parse(structured)).toMatchObject({
    runId: "run-1",
    summary: "synthetic",
  });
  expect(
    formatRunResult({
      ...result,
      route: { ...route, adapterHandoff: false, modelFallback: null, submittedModel: null },
    }),
  ).toContain("adapter not reached");
});

it("names the route a fallback replaced even without an explicit primary", () => {
  const auto = {
    requestedHarness: null,
    requestedModel: null,
    harnessId: "claude",
    adapterHandoff: true,
    submittedModel: "claude-model",
    harnessFallback: true,
    fallbackFromHarness: "codex",
    modelFallback: false,
    observedModel: "claude-reported",
    verified: true,
  };
  expect(formatRunResult({ summary: "synthetic", runId: "run-1", route: auto })).toContain(
    "route: requested auto/default; adapter claude/claude-model; reported claude-reported (fallback harness from codex)",
  );
  expect(
    formatRunResult({
      route: { ...auto, submittedModel: null, observedModel: null, verified: false },
    }),
  ).toContain("adapter claude/default; reported unknown");
  const both = {
    ...auto,
    requestedHarness: "original",
    requestedModel: "first",
    fallbackFromHarness: "middle",
    fallbackFromModel: "third",
    submittedModel: "fourth",
    observedModel: null,
    verified: false,
  };
  for (const [modelFallback, label] of [
    [true, "fallback model from third"],
    [null, "engine model override from third; same model not proven"],
  ] as const) {
    expect(formatRunResult({ route: { ...both, modelFallback } })).toContain(
      `route: requested original/first; adapter claude/fourth; reported unknown (fallback harness from middle; ${label})`,
    );
  }
  // An override no live row explains is disclosed with the id sent, never as proven.
  const unproven = {
    ...auto,
    harnessFallback: false,
    fallbackFromHarness: null,
    modelFallback: null,
    fallbackFromModel: "chosen",
  };
  expect(formatRunResult({ summary: "synthetic", runId: "run-1", route: unproven })).toContain(
    "adapter claude/claude-model; reported claude-reported (engine model override from chosen; same model not proven)",
  );
});

it("calls an effort carrier's id prepared: the adapter may refuse before its CLI starts", () => {
  // Cursor declines required MCP setup after the handoff and before any launch.
  const refused = {
    requestedHarness: "cursor",
    requestedModel: "family",
    adapterHandoff: true,
    harnessId: "cursor",
    submittedModel: "family",
    submittedNativeModel: "family-high",
    modelFallback: false,
    observedModel: null,
    verified: false,
  };
  expect(formatRunResult({ route: refused })).toContain(
    "adapter cursor/family (prepared family-high); reported unknown",
  );
});

it("does not promote an older daemon's first observation to deciding route evidence", () => {
  const source = {
    route: {
      requestedModel: "first",
      harnessId: "earlier-lane",
      observedModel: "lost",
      verified: true,
    },
  };
  expect(formatRunResult(source)).toContain(
    "requested unknown/first; adapter handoff unknown; reported unknown",
  );
  expect(structuredRunResult(source)).not.toHaveProperty("route");
  expect(readDecidingRoute(source.route)).toEqual({
    requestedModel: "first",
    observedModel: null,
    harnessId: null,
    verified: false,
  });
});
