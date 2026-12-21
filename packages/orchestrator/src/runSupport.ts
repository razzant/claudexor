/** Stateless run support: retry pacing, gates, prompts, events and summaries. */
import { maskHarnessEventDiagnostics, type InteractionChannel } from "@claudexor/core";
import type {
  HarnessEvent,
  HarnessRunSpec,
  ModeKind,
  ProtectedPathApproval,
  ReviewFinding,
  DecisionRecord,
  FinalVerifyRecord,
  RunOutcomeFacts,
} from "@claudexor/schema";
import {
  FallbackReason as FallbackReasonSchema,
  RouteFallbackPayload as RouteFallbackPayloadSchema,
  RoutePoolDegradedPayload as RoutePoolDegradedPayloadSchema,
  makeOutcomeFacts,
  runOutcomeLabel,
} from "@claudexor/schema";
import type { BudgetObservation, RouteDropStage } from "@claudexor/schema";
import { emitBestEffort, type EventLog } from "@claudexor/event-log";
import { isBlocking, quotaConstraintAppliesToRequestKind } from "@claudexor/schema";
import type { CandidateEvidence } from "@claudexor/arbitration";
import { displayPreview, redactSecrets, type AppendPacing } from "@claudexor/util";
import { observationsFromEvent, recordHarnessMetric } from "@claudexor/budget";
import { attemptRoutingCostSample, type AttemptUsageCost } from "./attemptUsageCost.js";
import { ArtifactStore } from "@claudexor/artifact-store";
import { blockedDecisionOverride } from "@claudexor/delivery";
import { claudeWriterEventFields } from "./claude-resume-opening.js";

/** D9: the reviewer NEEDS_HUMAN gate is WINNER-ONLY and FAIL-CLOSED. Only an
 * escalation belonging to the selected deliverable blocks — a losing
 * candidate cannot veto a clean winner, and the losers' findings remain
 * disclosed, non-blocking run evidence. But a winner with NO review evidence
 * record at all is unreviewed authority, not a clean one: it blocks exactly
 * like an escalated winner instead of silently proceeding (the old
 * `winnerEvidence?.findings ?? []` collapse was fail-open). No winner (no
 * working candidates) has no deliverable to gate. */
export function winnerNeedsHuman(
  winnerAttemptId: string | null,
  evidences: ReadonlyArray<Pick<CandidateEvidence, "attemptId" | "findings">>,
): boolean {
  if (winnerAttemptId === null) return false;
  const winner = evidences.find((evidence) => evidence.attemptId === winnerAttemptId);
  if (!winner) return true;
  return winner.findings.some(
    (finding) => finding.severity === "NEEDS_HUMAN" && isBlocking(finding),
  );
}

/** Typed terminal evidence for a fresh-verified race whose live delivery was
 * refused (D8): the process succeeded but the deterministic delivery gate
 * refused — checks=failed, a needs-decision block that fires run.blocked. */
export function deliveryRefusalDecisionFields(
  evidenceFacts: string[],
  reason: string,
  prior?: RunOutcomeFacts,
) {
  return {
    facts: makeOutcomeFacts("succeeded", { ...prior, checks: "failed", reason: "checks_failed" }),
    apply_recommendation: "inspect" as const,
    evidence_facts: [...evidenceFacts, `delivery refused: ${redactSecrets(reason)}`],
  };
}

/** `space`: the delivery's typed lack of room (its receipt's refusal), remedied by room. */
export function deliveryRefusalFailure(reason: string, runDir: string, space?: object) {
  return {
    phase: "delivery",
    category: "validation",
    safeMessage: `delivery refused after fresh verification: ${redactSecrets(reason)}`,
    rawDetailRef: "final/delivery_receipt.yaml",
    runDir,
    nextActions: [
      "Inspect final/delivery_receipt.yaml",
      space
        ? "Free disk space at the target first, then accept the risk for this exact result and apply it (Apply verifies it afresh; paths already written are kept)"
        : "Retry after the target tree stops changing",
    ],
  };
}

export function writeRaceDeliveryDecision(
  store: ArtifactStore,
  path: string,
  input: {
    decision: DecisionRecord;
    facts: RunOutcomeFacts;
    reviewVerified: boolean;
    finalVerify: FinalVerifyRecord | null;
    deliveryFailureReason: string | null;
    deliveryReceiptPath: string | null;
  },
): void {
  const needsDecision = input.facts.review === "blocked" || input.facts.checks === "failed";
  store.writeYaml(path, {
    ...input.decision,
    ...(input.deliveryFailureReason
      ? deliveryRefusalDecisionFields(
          input.decision.evidence_facts,
          input.deliveryFailureReason,
          input.facts,
        )
      : needsDecision
        ? blockedDecisionOverride(input.decision.evidence_facts, input.facts, input.finalVerify)
        : { facts: input.facts }),
    review_verified: input.reviewVerified,
    final_verify: input.finalVerify,
    ...(input.deliveryReceiptPath ? { delivery_receipt: input.deliveryReceiptPath } : {}),
  });
}

export interface TransientRetryPolicy {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export function transientRetryDelayMs(
  nativeDelayMs: number | null,
  policy: TransientRetryPolicy,
  retryIndex: number,
): number {
  const fallback = policy.initialDelayMs * 2 ** retryIndex;
  const delay = nativeDelayMs ?? fallback;
  return Math.min(delay, policy.maxDelayMs);
}

export function gateProtectedPaths(commandTokens: string[]): string[] {
  if (commandTokens.length === 0) return [];
  const paths = new Set([
    "package.json",
    "**/package.json",
    "test/**",
    "tests/**",
    "__tests__/**",
    "**/*.test.*",
    "**/*.spec.*",
  ]);
  for (const raw of commandTokens) {
    const token = raw.trim();
    if (
      !token ||
      token.startsWith("-") ||
      token.includes("=") ||
      token.includes("://") ||
      token.startsWith("/")
    )
      continue;
    if (!token.includes("/") && !token.includes(".")) continue;
    const clean = token.replace(/^[./]+/, "").replace(/[),;]+$/g, "");
    if (!clean || clean === "package.json") continue;
    const testish =
      clean.startsWith("test/") ||
      clean.startsWith("tests/") ||
      clean.startsWith("__tests__/") ||
      clean.includes(".test.") ||
      clean.includes(".spec.");
    if (testish) paths.add(clean.endsWith("/") ? `${clean}**` : clean);
  }
  return [...paths];
}

export function promptWithEngineConstraints(
  prompt: string,
  protectedPaths: string[],
  autoProtectedPaths: string[] = [],
  approvals: ProtectedPathApproval[] = [],
  gates: ReadonlyArray<{ program: string; args: readonly string[] }> = [],
): string {
  if (protectedPaths.length === 0 && autoProtectedPaths.length === 0) {
    return promptWithGateArgvDisclosure(prompt, gates);
  }
  const specLines = protectedPaths.length
    ? [
        "",
        "Engine constraint: do not edit spec/config protected paths unless the frozen task contract explicitly asks for it. Protected paths:",
        ...protectedPaths.slice(0, 20).map((p) => `- ${p}`),
      ]
    : [];
  const approvalLines = approvals.length
    ? [
        "",
        "Approved auto-protected gate/test path changes for this run:",
        ...approvals.slice(0, 20).map((a) => `- ${a.path}${a.reason ? ` (${a.reason})` : ""}`),
      ]
    : [];
  const autoLines = autoProtectedPaths.length
    ? [
        "",
        "Engine constraint: do not edit auto-protected gate/test paths, test commands, or package test scripts unless the user explicitly asked to change tests. Auto-protected paths:",
        ...autoProtectedPaths.slice(0, 20).map((p) => `- ${p}`),
        ...approvalLines,
      ]
    : [];
  return promptWithGateArgvDisclosure([prompt, ...specLines, ...autoLines].join("\n"), gates);
}

/**
 * QA-022 (FIX B): disclose to the candidate the EXACT typed argv of the
 * deterministic gates the engine will run again after the attempt. The typed
 * `operatorCommands`/project test gates already live in the frozen TaskContract
 * (`contract.tests.commands`) and the deterministic gate runner executes them as
 * `program + args` with NO implicit shell (QA-010's typed-argv rule) — but until
 * now the model never saw them, so a "run the provided gate" intent left it
 * guessing `npm test` / bare `node`, which on an at-risk machine dies `Killed: 9`.
 *
 * Rendered as a read-only JSON argv list (same `[program, ...args]` shape the
 * gate runner and review packet use), byte for byte what the runner executes
 * (INV-146): a credential-shaped argument is shown as is, since a masked argv
 * reused verbatim would run a different command. Never a shell string — the
 * model must reuse the exact argv, not re-parse it.
 */
export function promptWithGateArgvDisclosure(
  prompt: string,
  gates: ReadonlyArray<{ program: string; args: readonly string[] }>,
): string {
  if (gates.length === 0) return prompt;
  const shown = gates.slice(0, 20);
  const lines = [
    "",
    "Engine-configured deterministic gates (the engine will run these EXACT typed argv again to verify the run). Use them verbatim for local verification; do not substitute a bare `node`/`npm`, a package script, or a shell string:",
    ...shown.map((g) => `- ${JSON.stringify([g.program, ...g.args])}`),
  ];
  // Never let the slice silently imply the disclosed set is exhaustive: mark how
  // many gates were omitted so the model knows more will run than it can see.
  if (gates.length > shown.length) {
    lines.push(`- …${gates.length - shown.length} more gates omitted`);
  }
  return [prompt, ...lines].join("\n");
}

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The redacted message of a thrown value — GUARANTEED non-blank.
 *
 * A thrown value can legitimately carry no text: `new Error("").message` is the
 * empty string, and a bare thrown `""` stringifies to one. Every error axis
 * downstream of this helper is decided by truthiness or by nullishness — an
 * attempt's `harnessError` is folded with `??=` and the final `attemptError` is
 * gated by `if (attemptError)` — so an empty message reads as "nothing went
 * wrong" and an attempt whose harness actually THREW terminalizes as a silent
 * success with no error to show the operator.
 *
 * Substituting a stable generic message fixes that class at its source rather
 * than at one guard: the only value the truthiness/nullishness tests treat as
 * "no error" is the one value this function can no longer return. That is what
 * makes the nullish folds correct instead of accidentally correct.
 */
export function safeErrorMessage(err: unknown): string {
  const message = redactSecrets(err instanceof Error ? err.message : String(err));
  return message.trim().length > 0 ? message : "thrown error carried no message";
}

export function harnessEventPayload(
  harnessId: string,
  attemptId: string,
  ev: HarnessEvent,
  afterStop?: boolean,
  spec?: Pick<HarnessRunSpec, "resume_session_id" | "credential_profile">,
): Record<string, unknown> {
  // Working content (text, tool and interaction payloads) is journaled exactly;
  // engine diagnostics are masked through the one shared journal seam (INV-146).
  const safe = maskHarnessEventDiagnostics(ev);
  const error = safe.error;
  const payload = safe.payload;
  const title =
    error ??
    safe.text ??
    (ev.usage
      ? `usage: ${ev.usage.input_tokens ?? 0} in / ${ev.usage.output_tokens ?? 0} out`
      : ev.type);
  // Hoist adapter ignored_settings onto the existing timeline disclosure (INV-105).
  const ignored = (ev.payload as Record<string, unknown> | undefined)?.["ignored_settings"];
  return {
    ...(Array.isArray(ignored) ? { ignored_settings: ignored } : {}),
    harness_id: harnessId,
    attempt_id: attemptId,
    session_id: ev.session_id,
    ts: ev.ts,
    type: ev.type,
    // A display label only: the exact text, error and interaction ride beside it.
    title: displayPreview(String(title), 500),
    text: safe.text,
    error,
    usage: ev.usage,
    observed_model: ev.observed_model,
    credential_route: ev.credential_route,
    ...(harnessId === "claude" ? claudeWriterEventFields(ev, spec) : {}),
    quota: ev.quota,
    rate_limit: ev.rate_limit,
    request_refusal: ev.request_refusal,
    permission_denial: ev.permission_denial,
    turn_limit: ev.turn_limit,
    // The typed context signal (compaction / capacity), for readers of the journal.
    context: ev.context,
    tool: ev.tool,
    interaction: ev.interaction,
    // Preserve finality/status for answer dedup and activity (W-C1/W-C2);
    // losing them here broke both on the live path (F2.5 E2E). The adapter-
    // issued speech key/op rides beside them so readers key text by identity.
    final: ev.final,
    ...(ev.type === "message" && ev.final && afterStop !== undefined
      ? { after_stop: afterStop }
      : {}),
    speech: ev.speech,
    status: ev.status,
    payload,
  };
}

export function formatFindings(findings: ReviewFinding[]): string {
  if (findings.length === 0) return "(no findings recorded)";
  return findings
    .map(
      (f) =>
        `- [${f.severity}/${f.status}] ${f.claim}` +
        (f.evidence.files.length > 0
          ? ` (${f.evidence.files.map((x) => x.path).join(", ")})`
          : "") +
        (f.proposed_fix ? ` -> fix: ${f.proposed_fix}` : ""),
    )
    .join("\n");
}

export function renderSummary(
  runId: string,
  mode: ModeKind,
  decision: {
    winner: string | null;
    facts: RunOutcomeFacts;
    why_winner: string;
    apply_recommendation: string;
  },
  evidences: CandidateEvidence[],
  synthReason: string,
  reviewVerified: boolean,
  disclosureLine: string | null = null,
): string {
  return (
    [
      `# Run ${runId} (${mode})`,
      "",
      `- Lifecycle: ${decision.facts.lifecycle}`,
      `- Outcome: ${runOutcomeLabel(decision.facts)}`,
      `- Checks: ${decision.facts.checks} · Review: ${decision.facts.review}${decision.facts.reason ? ` · Reason: ${decision.facts.reason}` : ""}`,
      `- Winner: ${decision.winner ?? "none"}`,
      `- Apply: ${decision.apply_recommendation}`,
      `- Review verified (cross-family): ${reviewVerified}`,
      `- Synthesis: ${synthReason}`,
      ...(disclosureLine ? [disclosureLine] : []),
      "",
      "## Candidates",
      ...evidences.map(
        (e) =>
          `- ${e.label} (${e.attemptId}): gates ${e.testsPassed}/${e.testsTotal}, blockers ${e.findings.filter((f) => isBlocking(f)).length}, cleanReview ${e.finalReviewClean}`,
      ),
      "",
      "## Why winner",
      decision.why_winner,
    ].join("\n") + "\n"
  );
}

/** Config-derived runtime knobs (pure projections of ResolvedConfig). */
export interface ResolvedConfigLike {
  global: {
    routing: { env_inheritance: "mirror_native" | "clean" };
    runtime: {
      transient_retry: { max_retries: number; initial_delay_ms: number; max_delay_ms: number };
      reviewer_timeout_ms: number;
      harness_inactivity_timeout_ms: number | null;
    };
  };
}

export function envInheritance(cfg: ResolvedConfigLike): "mirror_native" | "clean" {
  return cfg.global.routing.env_inheritance;
}

export function transientRetryPolicy(cfg: ResolvedConfigLike): TransientRetryPolicy {
  const c = cfg.global.runtime.transient_retry;
  return {
    maxRetries: c.max_retries,
    initialDelayMs: c.initial_delay_ms,
    maxDelayMs: c.max_delay_ms,
  };
}

export function reviewerTimeoutMs(cfg: ResolvedConfigLike): number {
  return cfg.global.runtime.reviewer_timeout_ms;
}

export function harnessInactivityTimeoutMs(cfg: ResolvedConfigLike): number | null {
  return cfg.global.runtime.harness_inactivity_timeout_ms;
}

/**
 * A lane watchdog's legitimate silence: a question awaiting its answer, or the
 * loop's own wait for a full journal (`pacedByAppends` marks it on `pacing`),
 * which is the engine's pace, not the harness's (#704). Either ends with a
 * fresh window; a harness that stays silent after it still times out. A typed
 * native wait only defers the current window by its proven pause.
 */
export function laneSuspension(
  pacing: AppendPacing,
  interaction?: Pick<InteractionChannel, "pendingCount" | "suspensionVersion">,
) {
  return {
    isSuspended: (): boolean => pacing.waiting || (interaction?.pendingCount?.() ?? 0) > 0,
    suspensionVersion: (): number => pacing.version + (interaction?.suspensionVersion?.() ?? 0),
    nativeWaitOf: (event: HarnessEvent) => event.native_wait,
  };
}

/** Typed auth-switch disclosure: adapters mark auth_switched on a message;
 * the run event log gets the typed route.fallback payload. */
export function observeAuthSwitch(
  log: EventLog | undefined,
  harnessId: string,
  attemptId: string,
  ev: HarnessEvent,
): void {
  if (!log || ev.type !== "message" || ev.payload?.["auth_switched"] !== true) return;
  // Most auth_switched markers mean the preferred auth route was unavailable,
  // so the default reason is `auth_unavailable`. Adapters may override with a
  // more specific typed reason, e.g. `readiness_preferred` when auto selects a
  // smoke-proven route for reliability/cost transparency.
  const overrideReason = FallbackReasonSchema.safeParse(ev.payload?.["reason"]);
  try {
    // Aside: the marker's own loss is best-effort, and it never takes another
    // line's held failure from the run (#704).
    emitBestEffort(
      log,
      "route.fallback.auth_switched",
      RouteFallbackPayloadSchema.parse({
        from_harness: harnessId,
        to_harness: harnessId,
        from_auth_mode: ev.payload?.["from_auth_mode"],
        to_auth_mode: ev.payload?.["to_auth_mode"],
        reason: overrideReason.success ? overrideReason.data : "auth_unavailable",
        attempt_id: attemptId,
      }) as unknown as Record<string, unknown>,
    );
  } catch {
    /* a malformed marker must not fail the run */
  }
}

/** Auto-pool degradation disclosure (QA-043): the resolver dropped one or more
 * incompatible lanes and/or clamped the effective width below the requested
 * `n`. It NEVER refills a dropped lane's slot by duplicating a surviving
 * harness (the self-race class), so the shrink is disclosed here with the
 * requested-vs-effective route receipt. No-op when nothing was dropped and the
 * width held (explicit pools never reach here — they throw at the drop). */
export function emitPoolDegraded(
  log: EventLog | undefined,
  args: {
    requestedHarnesses: string[];
    effectiveHarnesses: string[];
    requestedN: number;
    effectiveN: number;
    droppedLanes: { harnessId: string; stage: RouteDropStage; detail: string }[];
  },
): void {
  if (!log) return;
  if (args.droppedLanes.length === 0 && args.effectiveN >= args.requestedN) return;
  log.emit(
    "route.pool.degraded",
    RoutePoolDegradedPayloadSchema.parse({
      requested_harnesses: args.requestedHarnesses,
      effective_harnesses: args.effectiveHarnesses,
      requested_n: args.requestedN,
      effective_n: args.effectiveN,
      dropped_lanes: args.droppedLanes.map((d) => ({
        harness_id: d.harnessId,
        stage: d.stage,
        detail: d.detail,
      })),
    }) as unknown as Record<string, unknown>,
  );
}

export function observeBudgetSignals(
  ledger: { observe(o: BudgetObservation): void },
  log: { emit(type: string, payload: Record<string, unknown>): unknown } | undefined,
  harnessId: string,
  attemptId: string,
  ev: HarnessEvent,
  state: { quotaPressureDisclosed: boolean },
): void {
  for (const obs of observationsFromEvent(harnessId, ev)) {
    ledger.observe(obs);
    if (
      obs.kind === "quota_constraint" &&
      quotaConstraintAppliesToRequestKind(obs, "text") &&
      (obs.used_ratio ?? 0) >= 0.5 &&
      !state.quotaPressureDisclosed
    ) {
      state.quotaPressureDisclosed = true;
      log?.emit("budget.quota_pressure", {
        harness_id: harnessId,
        attempt_id: attemptId,
        constraint_id: obs.constraint_id,
        used_ratio: obs.used_ratio,
        resets_at: obs.resets_at ?? null,
      });
    }
  }
}

/** Stall rotation with an HONEST route event: picks via
 * pickStallRotationIdx and emits route.fallback.started only when the idx
 * actually moved — STAY (every alternative cooling) is a retry, not a
 * fallback. Returns the (possibly unchanged) idx. */
export function rotateOnStall(
  poolIds: string[],
  currentIdx: number,
  ledger: { bindingPaceSlack(id: string): number | null; cooldownActive(id: string): boolean },
  tried: ReadonlySet<string>,
  log: { emit(type: string, payload: Record<string, unknown>): unknown },
  fromHarness: string | null,
): number {
  const pickedIdx = pickStallRotationIdx(poolIds, currentIdx, ledger, tried);
  if (pickedIdx !== currentIdx) {
    log.emit("route.fallback.started", {
      from_harness: fromHarness,
      to_harness: poolIds[pickedIdx],
      reason: "stall",
      pace_slack: ledger.bindingPaceSlack(poolIds[pickedIdx] as string),
    });
  }
  return pickedIdx;
}

/** Stall-rotation pick: UNTRIED candidates first (the caller's exhaustion
 * check counts distinct harnesses, so headroom alone could ping-pong between
 * two strong harnesses and starve a third), then by remaining rate-window
 * headroom, cooldowns excluded, round-robin order among equals. Pure. */
export function pickStallRotationIdx(
  poolIds: string[],
  currentIdx: number,
  ledger: { bindingPaceSlack(id: string): number | null; cooldownActive(id: string): boolean },
  tried: ReadonlySet<string> = new Set(),
): number {
  if (poolIds.length === 0) return currentIdx; // total: never NaN via %0
  const rank = (candidates: Array<{ id: string; idx: number }>) =>
    candidates.sort(
      (a, b) =>
        (ledger.bindingPaceSlack(b.id) ?? Number.NEGATIVE_INFINITY) -
          (ledger.bindingPaceSlack(a.id) ?? Number.NEGATIVE_INFINITY) ||
        ((a.idx - currentIdx + poolIds.length) % poolIds.length) -
          ((b.idx - currentIdx + poolIds.length) % poolIds.length),
    )[0];
  const eligible = poolIds
    .map((id, idx) => ({ id, idx }))
    .filter(({ idx, id }) => idx !== currentIdx && !ledger.cooldownActive(id));
  const next = rank(eligible.filter(({ id }) => !tried.has(id))) ?? rank(eligible);
  // Every alternative cooling: STAY — retrying the stalled-but-not-throttled
  // current harness beats hopping onto a known rate-limited one.
  return next ? next.idx : currentIdx;
}

/** Routing metrics: one settled sample per CLEAN attempt (advisory input;
 * failures never fail the run). Errored/cancelled attempts are NOT samples —
 * a fast-failing harness must not earn a flattering latency average (the
 * router divides by latency) — but their DISCLOSED auth route is still route
 * evidence (the quota they burned is real) and refreshes last_auth_mode
 * without counting a sample. Duration = stream time only (gates excluded). */
export function recordCleanAttemptMetrics(
  configDir: string,
  harnessId: string,
  sample: {
    costUsd: number;
    usageCost: AttemptUsageCost;
    streamMs: number;
    errored: boolean;
    aborted: boolean;
    authMode?: "local_session" | "api_key" | null;
  },
): void {
  if (sample.errored || sample.aborted) {
    if (sample.authMode) recordHarnessMetric(configDir, harnessId, { authMode: sample.authMode });
    return;
  }
  recordHarnessMetric(configDir, harnessId, {
    costUsd: attemptRoutingCostSample(sample.costUsd, sample.usageCost),
    durationMs: sample.streamMs,
    authMode: sample.authMode ?? null,
  });
}
