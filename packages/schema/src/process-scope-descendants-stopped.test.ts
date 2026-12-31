import { expect, it } from "vitest";
import {
  isProcessScopeDescendantsStopped,
  isProcessScopeDescendantsStoppedTitle,
  PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT,
  PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE,
  processScopeDescendantsStopped,
} from "./process-scope-descendants-stopped.js";

it("builds and recognizes the force-stopped descendants status payload by typed fields", () => {
  const status = processScopeDescendantsStopped();
  expect(status).toEqual({
    type: "status",
    source: "claudexor",
    phase: "process_scope.descendants_stopped",
    title: PROCESS_SCOPE_DESCENDANTS_STOPPED_TITLE,
    text: PROCESS_SCOPE_DESCENDANTS_STOPPED_TEXT,
  });
  expect(isProcessScopeDescendantsStopped({ ...status, title: "other", text: "other" })).toBe(true);
  expect(isProcessScopeDescendantsStoppedTitle(status.title)).toBe(true);
  expect(
    isProcessScopeDescendantsStoppedTitle("Background processes force-stopped at run end"),
  ).toBe(true);
  expect(isProcessScopeDescendantsStoppedTitle("unrelated warning")).toBe(false);
  for (const other of [
    { ...status, type: "message" },
    { ...status, source: "codex" },
    { ...status, phase: "workspace.previous_run_unconfirmed" },
    { ...status, harness_id: "codex" },
    { ...status, harness: "claude" },
    { ...status, attempt_id: "a01" },
    { ...status, attemptId: "a01" },
    { type: "status", text: status.text },
  ])
    expect(isProcessScopeDescendantsStopped(other)).toBe(false);
});
