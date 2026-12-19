import type { ControlSetupJob } from "@claudexor/schema";

export const queuedSetupJob = (
  jobId: string,
  createdAt = "2026-01-01T00:00:00.000Z",
): ControlSetupJob & { harness: "codex" } => ({
  jobId,
  harness: "codex",
  action: "login",
  transport: "daemon",
  state: "queued",
  phase: "preparing",
  command: null,
  guideUrl: null,
  message: "waiting",
  createdAt,
  startedAt: null,
  finishedAt: null,
  profileId: null,
  authCapability: {
    attemptId: `attempt-${jobId}`,
    challengeDigest: "a".repeat(64),
    requestDigest: "b".repeat(64),
    disclosure: {
      schemaVersion: 1,
      protocolVersion: 1,
      harness: "codex",
      requested: "subscription",
      requiredRoute: "vendor_native",
      requiredSource: "native_session",
      networkScope: "selected_harness_only",
      billingKnowledge: "unknown",
      incrementalCostKnowledge: "unknown",
      mayConsumeQuota: true,
      generatedAt: createdAt,
    },
    state: "disclosed",
  },
});
