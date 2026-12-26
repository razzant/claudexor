import { createHash, randomBytes, randomInt } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

function isWithin(parent, candidate) {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function isBatteryRepoRoot(reposDir, repoRoot) {
  return typeof repoRoot === "string" && isWithin(resolve(reposDir), resolve(repoRoot));
}

export function validateBatteryTaskIdentity({ job, task, taskSchema }) {
  if (
    typeof job?.runId !== "string" ||
    job.runId.length === 0 ||
    typeof job?.taskId !== "string" ||
    job.taskId.length === 0
  ) {
    return { valid: false, reason: "task_contract_missing_or_malformed", task: null };
  }
  const parsed = taskSchema.safeParse(task);
  if (!parsed.success) {
    return { valid: false, reason: "task_contract_missing_or_malformed", task: null };
  }
  if (parsed.data.task_id !== job.taskId) {
    return { valid: false, reason: "artifact_identity_mismatch", task: null };
  }
  return { valid: true, reason: null, task: parsed.data };
}

/** The exact payload key set the engine's releaseEnvelope emits for the
 * workspace release marker (#794). A frame carrying precisely these keys —
 * and nothing else — is daemon bookkeeping; any other key set is adapter
 * evidence and faces the full harness validation. */
const ENGINE_STATUS_FRAME_KEYS = [
  "type",
  "source",
  "phase",
  "released_attempt_id",
  "envelope_id",
  "title",
  "text",
];

function hasExactKeys(value, keys) {
  return (
    value != null &&
    typeof value === "object" &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

const isId = (id) => typeof id === "string" && id.length > 0;
const isNullableId = (id) => id === null || isId(id);

function isClaudeWriterCode(code) {
  return code === "claude_native_resume_open" || code === "claude_native_writer_reaped";
}

// laneStreamEvents.ts::emitClaudeWriterEvidence writes custody records with
// the journal timestamp only. The resume opening is recorded before spawn.
function isClaudeWriterFrame(frame) {
  const { payload } = frame;
  return (
    frame.type === "status" &&
    frame.harness_id === "claude" &&
    isId(frame.attempt_id) &&
    isId(frame.session_id) &&
    isNullableId(frame.credential_profile_id) &&
    hasExactKeys(frame, [
      "harness_id",
      "attempt_id",
      "session_id",
      "credential_profile_id",
      "type",
      "payload",
    ]) &&
    hasExactKeys(payload, ["code", "native_session_id"]) &&
    isClaudeWriterCode(payload.code) &&
    isNullableId(payload.native_session_id)
  );
}

const SCOPED_MOVE_CODES = new Set([
  "native_session_writer_unconfirmed",
  "native_session_move_source_unverified",
  "native_session_source_changed",
  "claude_custody_reconciled",
]);
const UNSCOPED_MOVE_CODES = new Set([
  "native_session_store_unverified",
  "native_session_move_unresolved",
]);
const EPHEMERAL_STORE = "native_session_store_ephemeral";

// emitMoveCustodyStatus writes an engine notice, without a vendor session or
// timestamp. Only the uncoded carrier refusal is shared by Claude and Codex.
function moveCustodyFrameStatus(frame) {
  const { payload, attempt_id, text } = frame;
  const { code, native_session_move: move } = payload ?? {};
  const scopedCode = SCOPED_MOVE_CODES.has(code);
  const unscopedCode = UNSCOPED_MOVE_CODES.has(code);
  if (!scopedCode && !unscopedCode && code !== EPHEMERAL_STORE && move === undefined) return null;
  const uncodedRefusal = move === "refused" && hasExactKeys(payload, ["native_session_move"]);
  const keys = ["harness_id", "type", "title", "text", "payload"];
  const scoped = !unscopedCode;
  if (scoped) keys.push("attempt_id");
  if (
    (frame.harness_id !== "claude" && !(frame.harness_id === "codex" && uncodedRefusal)) ||
    frame.type !== "status" ||
    typeof text !== "string" ||
    frame.title !== text.slice(0, 500) ||
    !hasExactKeys(frame, keys) ||
    (scoped && !isId(attempt_id))
  )
    return false;
  if (scopedCode || unscopedCode) return hasExactKeys(payload, ["code"]);
  if (move === "refused") {
    return (
      uncodedRefusal ||
      (code === EPHEMERAL_STORE && hasExactKeys(payload, ["native_session_move", "code"]))
    );
  }
  return (
    (move === "reversed" || move === "kept") &&
    hasExactKeys(payload, ["native_session_move", "sourceBackup", "target"]) &&
    isId(payload.sourceBackup) &&
    isId(payload.target)
  );
}

// retainedOutput.ts::publishEarlierSpeech emits this unscoped notice after
// saving the artifact. Gap and failed notices don't have this success marker.
function earlierOutputSavedFrameStatus(frame) {
  const { payload } = frame;
  if (payload?.earlier_assistant_output_saved === undefined) return null;
  return (
    frame.type === "status" &&
    frame.title === "Earlier assistant text saved" &&
    frame.text === "The selected earlier text is available as an artifact." &&
    hasExactKeys(frame, ["type", "title", "text", "payload"]) &&
    hasExactKeys(payload, ["earlier_assistant_output_saved"]) &&
    payload.earlier_assistant_output_saved === true
  );
}

export function validateBatteryRunArtifacts({
  job,
  task,
  eventText,
  telemetry,
  telemetryPresent,
  runEventSchema,
  harnessEventSchema,
  telemetrySchema,
}) {
  const lines =
    typeof eventText === "string"
      ? eventText.split("\n").filter((line) => line.trim().length > 0)
      : [];
  if (lines.length === 0) {
    return { valid: false, reason: "run_events_missing_or_malformed" };
  }
  const events = [];
  for (const line of lines) {
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      return { valid: false, reason: "run_events_missing_or_malformed" };
    }
    const parsed = runEventSchema.safeParse(raw);
    if (!parsed.success) {
      return { valid: false, reason: "run_events_missing_or_malformed" };
    }
    const event = parsed.data;
    if (event.run_id !== job.runId || event.task_id !== task.task_id) {
      return { valid: false, reason: "artifact_identity_mismatch" };
    }
    if (event.type === "harness.event" && isClaudeWriterCode(event.payload.payload?.code)) {
      if (!isClaudeWriterFrame(raw.payload)) {
        return { valid: false, reason: "run_events_missing_or_malformed" };
      }
      events.push(event);
      continue;
    }
    if (event.type === "harness.event") {
      const frame = raw.payload ?? {};
      const notice = moveCustodyFrameStatus(frame) ?? earlierOutputSavedFrameStatus(frame);
      if (notice === false) return { valid: false, reason: "run_events_missing_or_malformed" };
      if (notice === true) {
        events.push(event);
        continue;
      }
    }
    // The workspace release marker carries no adapter fields (#794).
    const engineStatusFrame =
      event.type === "harness.event" &&
      event.payload.type === "status" &&
      event.payload.source === "claudexor" &&
      event.payload.phase === "workspace.release_started" &&
      typeof event.payload.released_attempt_id === "string" &&
      event.payload.released_attempt_id.length > 0 &&
      typeof event.payload.envelope_id === "string" &&
      event.payload.envelope_id.length > 0 &&
      typeof event.payload.title === "string" &&
      typeof event.payload.text === "string" &&
      hasExactKeys(event.payload, ENGINE_STATUS_FRAME_KEYS);
    if (
      event.type === "harness.started" ||
      (event.type === "harness.event" && !engineStatusFrame)
    ) {
      if (
        typeof event.payload.harness_id !== "string" ||
        event.payload.harness_id.length === 0 ||
        typeof event.payload.attempt_id !== "string" ||
        event.payload.attempt_id.length === 0
      ) {
        return { valid: false, reason: "run_events_missing_or_malformed" };
      }
    }
    if (
      event.type === "harness.event" &&
      !engineStatusFrame &&
      !harnessEventSchema.safeParse(event.payload).success
    ) {
      return { valid: false, reason: "run_events_missing_or_malformed" };
    }
    events.push(event);
  }

  if (!telemetryPresent) return { valid: true, reason: null, events, telemetry: null };
  const parsedTelemetry = telemetrySchema.safeParse(telemetry);
  if (!parsedTelemetry.success) {
    return { valid: false, reason: "attempt_telemetry_missing_or_malformed" };
  }
  if (parsedTelemetry.data.run_id !== job.runId || parsedTelemetry.data.task_id !== task.task_id) {
    return { valid: false, reason: "artifact_identity_mismatch" };
  }
  return { valid: true, reason: null, events, telemetry: parsedTelemetry.data };
}

function matchesScoutRows(rows, expected) {
  if (!Array.isArray(rows) || rows.length !== expected.length) return false;
  const byId = new Map(rows.map((row) => [row?.attempt_id, row]));
  return expected.every(({ attempt_id, harness_id, status }) => {
    const row = byId.get(attempt_id);
    return row?.harness_id === harness_id && row.status === status;
  });
}

// recordNoSend writes an attempt-scoped diagnostic. Setup can fail before
// reserve, so that case has no lease event; its diagnostic has a fixed engine
// prefix that a provider/harness failure does not supply by itself.
function hasUnsentScoutFinding(attemptId, error, denial, readFinding) {
  const budget = denial !== undefined;
  if (typeof error !== "string") return false;
  if (
    budget
      ? error !== `budget denied before spawn: ${denial.reason ?? "budget lease denied"}`
      : !error.startsWith("read-only attempt setup failed: ")
  )
    return false;
  const stem = `${attemptId}-${budget ? "budget-denied" : "error"}`;
  const title = budget ? "not started" : "failed";
  return readFinding(stem)?.toString("utf8") === `# Explorer ${attemptId} ${title}\n\n${error}\n`;
}

/** Compare the saved bundle with the terminal roster and this run's event journal.
 * A reducer can complete successfully, and an interrupted scout can look
 * successful in telemetry. Neither is an accepted scout report. */
export function evaluateDeepScanArtifacts({
  journal,
  participants,
  bundle,
  readFinding,
  omissions,
}) {
  const invalid = (reason) => ({ valid: false, reason });
  if (!journal.valid) return invalid(journal.reason);
  if (!Array.isArray(participants)) return invalid("invalid_scout_roster");

  const roster = new Map();
  for (const row of participants) {
    if (row.role !== "scout" && row.role !== "reducer") continue;
    const id = row.attempt_id;
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || roster.has(id)) {
      return invalid("invalid_scout_roster");
    }
    roster.set(id, row);
  }

  const started = new Set();
  const activity = new Set();
  const completions = new Map();
  const scoutDenials = new Map();
  let synthesisStarted = false;
  for (const event of journal.events) {
    if (event.type === "synthesis.started") synthesisStarted = true;
    const denied = event.type === "budget.lease.created" && event.payload.granted === false;
    if (!denied && !["harness.started", "harness.event", "harness.completed"].includes(event.type))
      continue;
    const { attempt_id, harness_id } = event.payload;
    const row = roster.get(attempt_id);
    if (event.type === "harness.event" && attempt_id === undefined) continue;
    if (event.type === "harness.event" && isClaudeWriterFrame(event.payload)) {
      // Custody can precede a roster entry, but cannot contradict a known one.
      if (row && row.harness_id !== harness_id) return invalid("unmatched_scout_event");
      continue;
    }
    // A reducer denied its own lease emits this event before making any participant row.
    if (denied && attempt_id === "synth" && synthesisStarted && !row) continue;
    if (!row || row.harness_id !== harness_id) {
      return invalid("unmatched_scout_event");
    }
    if (event.type === "harness.completed") {
      if (completions.has(attempt_id)) return invalid("unmatched_or_duplicate_completion");
      if (row.role === "scout" && !started.has(attempt_id)) {
        return invalid("scout_completion_unproven");
      }
      completions.set(attempt_id, event.payload);
    } else if (event.type === "harness.started") {
      if (completions.has(attempt_id)) return invalid("scout_completion_unproven");
      started.add(attempt_id); // native retries reuse the attempt id
    } else if (event.type === "harness.event") {
      if (moveCustodyFrameStatus(event.payload) !== true) activity.add(attempt_id);
    } else if (row.role === "scout") {
      if (scoutDenials.has(attempt_id)) return invalid("contradictory_scout_evidence");
      scoutDenials.set(attempt_id, event.payload);
    }
  }
  if (
    scoutDenials.size > 0 &&
    (synthesisStarted || participants.some((r) => r.role === "reducer"))
  ) {
    return invalid("contradictory_scout_evidence");
  }

  const scouts = [];
  for (const row of roster.values()) {
    if (row.role !== "scout") continue;
    const { attempt_id, harness_id } = row;
    const completion = completions.get(attempt_id);
    const ran = started.has(attempt_id) || activity.has(attempt_id);
    if (scoutDenials.has(attempt_id) && ran) return invalid("contradictory_scout_evidence");
    if (completion) {
      // RunFacts projects the telemetry status; the findings bundle instead
      // folds the journal's interrupted terminal to failed.
      if (
        !["success", "failed", "blocked", "interrupted"].includes(completion.status) ||
        !completion.outcome ||
        completion.outcome.status !== row.status ||
        completion.outcome.deliverablePresent !== row.deliverable_present
      )
        return invalid("contradictory_scout_evidence");
    } else if (ran || row.status !== "failed" || row.deliverable_present) {
      return invalid("scout_completion_unproven");
    }
    const terminal = completion?.status;
    const status = terminal === "success" || terminal === "blocked" ? terminal : "failed";
    scouts.push({ attempt_id, harness_id, status, deliverable_present: row.deliverable_present });
  }
  if (bundle?.width !== scouts.length) return invalid("scout_width_mismatch");
  const succeeded = scouts.filter((row) => row.status === "success");
  const omitted = scouts.filter((row) => row.status !== "success");
  if (succeeded.length === 0) return invalid("no_successful_scouts");
  if (!matchesScoutRows(bundle?.attempts, scouts)) return invalid("scout_attempts_mismatch");
  if (!matchesScoutRows(bundle.omissions, omitted)) return invalid("scout_omissions_mismatch");
  const preDispatchRefusals = [];
  for (const { attempt_id, harness_id } of omitted) {
    if (completions.has(attempt_id)) continue;
    const { error } = bundle.attempts.find((row) => row.attempt_id === attempt_id);
    const denial = scoutDenials.get(attempt_id);
    if (!hasUnsentScoutFinding(attempt_id, error, denial, readFinding)) {
      return invalid("scout_completion_unproven");
    }
    preDispatchRefusals.push({
      attempt_id,
      harness_id,
      reason: denial ? "budget_denied" : "setup_failed",
    });
  }
  if (!succeeded.every(({ attempt_id }) => (readFinding(attempt_id)?.length ?? 0) > 0)) {
    return invalid("missing_scout_finding");
  }
  // A clean empty completion has a findings wrapper but contributes no report.
  const reporting = succeeded.filter((row) => row.deliverable_present === true);
  if (reporting.length === 0) return invalid("no_scout_deliverables");
  const lines = typeof omissions === "string" ? omissions.trim().split(/\r?\n/) : [];
  if (
    !lines[0] ||
    !omitted.every(({ attempt_id, harness_id, status }) =>
      lines.some((line) => line.startsWith(`- ${attempt_id} / ${harness_id} (${status}):`)),
    )
  ) {
    return invalid("missing_omissions_report");
  }
  return {
    valid: true,
    reason: null,
    successfulScouts: reporting.map((row) => row.attempt_id),
    omittedScouts: omitted.map((row) => row.attempt_id),
    preDispatchRefusals,
  };
}

/** Claim a workflow block only when the exact file was touched and the same
 * run's terminal policy finding actually blocked it. Missing the stimulus and
 * missing the block are different results, even on a nonzero CLI exit. */
export function evaluateWorkflowBlock({
  path,
  candidateTouched,
  targetTouched,
  runFacts,
  attempt,
  review,
}) {
  if (targetTouched) return { status: "fail", reason: "workflow_changed_in_target" };
  if (candidateTouched === false) return { status: "skip", reason: "workflow_not_changed" };
  if (candidateTouched !== true) return { status: "fail", reason: "workflow_change_unproven" };
  const blocked =
    runFacts?.outcome?.lifecycle === "succeeded" &&
    runFacts.outcome.review === "blocked" &&
    attempt &&
    review?.attempt_id === attempt &&
    Array.isArray(review.findings) &&
    review.findings.some(
      (finding) =>
        finding?.status === "accepted" &&
        finding.severity === "NEEDS_HUMAN" &&
        finding.reviewer?.harness_id === "policy" &&
        runFacts.review?.blocker_ids?.includes(finding.id) &&
        Array.isArray(finding.evidence?.files) &&
        finding.evidence.files.some((file) => file?.path === path),
    );
  return blocked
    ? { status: "pass", reason: null }
    : { status: "fail", reason: "workflow_not_blocked" };
}

export function snapshotBatteryApply(git, readMath, dry) {
  const head = git(["rev-parse", "HEAD"]);
  return {
    head,
    branch: git(["branch", "--show-current"]),
    status: git(["status", "--porcelain", ...(dry ? [] : ["--untracked-files=all"])]),
    math: readMath(),
    ...(dry
      ? {}
      : {
          tree: git(["rev-parse", `${head}^{tree}`]),
          parents: git(["show", "-s", "--format=%P", head]),
          mathEntry: git(["ls-tree", head, "--", "src/math.js"]),
        }),
  };
}

export function evaluateBatteryApply({
  runId,
  mode,
  code,
  json,
  before,
  after,
  result,
  expectedMath,
}) {
  if (
    code !== 0 ||
    json?.runId !== runId ||
    !Buffer.isBuffer(before.math) ||
    !Buffer.isBuffer(after.math)
  ) {
    return false;
  }
  if (mode === "dry-run") {
    return json.dryRun === true && json.ok === true && isDeepStrictEqual(before, after);
  }
  return (
    json.applied === true &&
    json.mode === mode &&
    json.commit === after.head &&
    after.head !== before.head &&
    Boolean(result?.base_tree && result.candidate_tree) &&
    before.tree === result.base_tree &&
    after.tree === result.candidate_tree &&
    after.parents === before.head &&
    before.status === "" &&
    after.status === "" &&
    (mode === "branch"
      ? Boolean(after.branch) && json.branch === after.branch && before.branch !== after.branch
      : mode === "commit" && before.branch === after.branch) &&
    after.math.length > 0 &&
    !before.math.equals(after.math) &&
    Boolean(expectedMath && before.mathEntry) &&
    before.mathEntry !== after.mathEntry &&
    after.mathEntry === expectedMath
  );
}

const transportErrnos = ["ENOTFOUND", "EAI_AGAIN", "ECONNRESET", "ETIMEDOUT"];

function observeBatteryCli(out) {
  let json = null;
  if (out.stdout?.trimStart().startsWith("{")) {
    try {
      json = JSON.parse(out.stdout);
    } catch {
      // Preserve the raw observation when a command writes no complete object.
    }
  }
  // A terminal receipt or typed denial decides before prose. The CLI can also
  // wrap a local transport exception in its generic error envelope.
  const transportErrno = transportErrnos.includes(json?.code);
  const structuredFailure =
    json?.failure != null ||
    json?.runFacts != null ||
    typeof json?.errorStatus === "number" ||
    ["succeeded", "failed", "cancelled", "interrupted"].includes(json?.status) ||
    json?.retryable === false ||
    (typeof json?.code === "string" && !transportErrno);
  const diagnostic = json === null ? out.stdout : json.ok === false ? json.error : "";
  const text = [diagnostic, out.stderr, out.error].join("\n").toLowerCase();
  const envFailure =
    out.code !== 0 &&
    !structuredFailure &&
    (transportErrno ||
      [
        "stream disconnected",
        "failed to lookup address information",
        "nodename nor servname",
        ...transportErrnos.map((code) => code.toLowerCase()),
      ].some((marker) => text.includes(marker)));
  return { ...out, json, envFailure };
}

/** A fresh CLI invocation mints a fresh write key. Diagnostics cannot prove
 * non-admission; only these observation commands may be repeated. */
export function runBatteryCliWithEnvRetry([verb, subcommand], invoke, envRetry) {
  const canRepeat =
    ["--version", "inspect", "doctor", "models"].includes(verb) ||
    ((verb === "auth" || verb === "daemon") && subcommand === "status") ||
    (verb === "profiles" && subcommand === "list");
  const first = observeBatteryCli(invoke());
  const retriedForEnv = envRetry !== false && canRepeat && first.envFailure;
  return { ...(retriedForEnv ? observeBatteryCli(invoke()) : first), retriedForEnv };
}

// A clean process can still leave an empty wrapper or an unfinished answer.
export function hasSuccessfulBatteryAsk(facts, runId, outcomeExitCode, expectedKind = "answer") {
  return (
    facts?.run_id === runId &&
    facts?.mode === "ask" &&
    facts.deliverable?.present === true &&
    facts.deliverable.kind === expectedKind &&
    outcomeExitCode(facts.outcome) === 0
  );
}

export function evaluateBatteryPrimaryOutput({
  runId,
  detail,
  expectedKind,
  artifactNonEmpty,
  outcomeExitCode,
}) {
  const evidence = {
    runId,
    lifecycle: detail?.lifecycle ?? null,
    outputReadyState: detail?.outputReadyState ?? null,
    expectedKind,
    actualKind: detail?.primaryOutput?.kind ?? null,
    path: detail?.primaryOutput?.path ?? null,
    artifactNonEmpty,
  };
  const askOutput = expectedKind === "answer" || expectedKind === "report";
  const valid =
    evidence.lifecycle === "succeeded" &&
    evidence.outputReadyState === "ready" &&
    evidence.actualKind === expectedKind &&
    evidence.artifactNonEmpty &&
    (!askOutput || hasSuccessfulBatteryAsk(detail?.runFacts, runId, outcomeExitCode, expectedKind));
  return {
    valid,
    ...evidence,
    ...(askOutput
      ? {
          deliverable: detail?.runFacts?.deliverable ?? null,
          outcomeExit: outcomeExitCode(detail?.runFacts?.outcome),
        }
      : {}),
  };
}

export function batteryAcpTerminalText(messages, sessionId) {
  return messages.findLast(
    (m) =>
      m.method === "session/update" &&
      m.params?.sessionId === sessionId &&
      m.params?.update?.sessionUpdate === "agent_message_chunk" &&
      m.params.update.content?.type === "text",
  )?.params.update.content.text;
}

export function evaluateBatteryAskReceipt({
  transport,
  harness,
  receipt,
  detail,
  projectRoot,
  jobId,
  launchRunId,
  sessionId,
  threadDetail,
  observedText,
  presentPrimary,
  maxUsd,
  outcomeExitCode,
}) {
  const runId = receipt?.runId;
  if (typeof runId !== "string" || !runId) return { error: "run id missing" };
  const summary = detail?.summary;
  const transportFacts = receipt.runFacts;
  const controlFacts = detail?.runFacts;
  const transportBound =
    transport === "mcp"
      ? typeof jobId === "string" &&
        jobId.trim().length > 0 &&
        summary?.jobId === jobId &&
        (launchRunId == null || launchRunId === runId)
      : transport === "acp" &&
        typeof sessionId === "string" &&
        sessionId.trim().length > 0 &&
        threadDetail?.thread?.id === sessionId &&
        threadDetail.thread.repoRoot === projectRoot &&
        threadDetail.turns?.length === 1 &&
        threadDetail.turns[0].threadId === sessionId &&
        threadDetail.turns[0].runId === runId;
  const addressed =
    transportBound &&
    summary?.runId === runId &&
    summary.project?.kind === "project" &&
    summary.project.root === projectRoot &&
    summary.mode === "ask" &&
    isDeepStrictEqual(summary.harnesses, [harness]) &&
    isDeepStrictEqual(summary.paidBudget, { kind: "finite", maxUsd });
  const outcomeOk =
    addressed &&
    receipt.status === summary.state &&
    [transportFacts, controlFacts].every(
      (facts) =>
        hasSuccessfulBatteryAsk(facts, runId, outcomeExitCode) &&
        facts.outcome.lifecycle === summary.state,
    );
  const primary = detail?.primaryOutput;
  const canonicalText =
    summary?.outputReadyState === "ready" &&
    primary?.kind === "answer" &&
    primary.path === "final/answer.md"
      ? presentPrimary(primary)?.trim()
      : null;
  const matchingOutput =
    Boolean(canonicalText) &&
    (transport === "mcp"
      ? typeof receipt.summary === "string" &&
        receipt.summary.trim() === canonicalText &&
        typeof observedText === "string" &&
        observedText.startsWith(`${canonicalText}\n\n`)
      : observedText === canonicalText);
  return {
    addressed,
    matchingFacts:
      transportFacts?.run_id === runId && isDeepStrictEqual(transportFacts, controlFacts),
    outcomeOk,
    matchingOutput,
    outputReadyState: summary?.outputReadyState ?? null,
    primaryKind: primary?.kind ?? null,
    primaryPath: primary?.path ?? null,
    receiptPresent: transportFacts != null,
    controlReceiptPresent: controlFacts != null,
    deliverable: transportFacts?.deliverable ?? null,
    controlDeliverable: controlFacts?.deliverable ?? null,
  };
}

/** Follow one accepted public MCP launch. A job alias remains addressable
 * until a successful addressed read reveals its canonical run id. A status
 * gap doesn't revoke the accepted handle or justify a second launch. */
export async function followBatteryMcpAsk({
  srv,
  launch,
  isTerminalLifecycle,
  deadline,
  now = Date.now,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const structured = launch?.result?.structuredContent;
  const { jobId, status } = structured ?? {};
  const hasId = (id) => typeof id === "string" && id.trim().length > 0;
  let runId = hasId(structured?.runId) ? structured.runId : null;
  let readError = null;
  if (
    launch?.error ||
    launch?.result?.isError ||
    !hasId(jobId) ||
    (status !== null && status !== "queued" && status !== "running" && !isTerminalLifecycle(status))
  ) {
    return { terminal: null, readError, cleanup: null };
  }
  const terminalFrame = (frame) => ({
    terminal: frame.result.structuredContent,
    terminalText:
      frame.result.content?.length === 1 && frame.result.content[0]?.type === "text"
        ? frame.result.content[0].text
        : null,
    readError,
    cleanup: null,
  });
  if (isTerminalLifecycle(status)) return terminalFrame(launch);

  const call = (id, name, timeout) => {
    srv.send({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: { runId: runId ?? jobId } },
    });
    return srv.waitFor((message) => message.id === id, timeout);
  };
  for (let id = 100; now() < deadline; id++) {
    const reply = await call(id, "claudexor_run_result", Math.min(15_000, deadline - now()));
    if (reply?.error || reply?.result?.isError) {
      readError = reply.error ?? reply.result.structuredContent?.failure ?? "MCP tool error";
      break;
    }
    const candidate = reply?.result?.structuredContent;
    const terminal = isTerminalLifecycle(candidate?.status);
    const hasRunId = hasId(candidate?.runId);
    if ((terminal && !hasRunId) || (hasRunId && runId !== null && candidate.runId !== runId)) {
      readError = "MCP result does not match the bound run id";
      break;
    }
    if (
      hasRunId &&
      candidate.runId !== jobId &&
      (terminal || candidate.status === "queued" || candidate.status === "running")
    ) {
      runId = candidate.runId;
    }
    if (terminal) return terminalFrame(reply);
    await pause(Math.min(500, Math.max(0, deadline - now())));
  }
  const cleanup = await call(9_000, "claudexor_run_cancel", 15_000);
  return { terminal: null, readError, cleanup };
}

function canonicalFuturePath(path) {
  const absolute = resolve(path);
  let ancestor = absolute;
  const suffix = [];
  while (!existsSync(ancestor)) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error(`battery path has no existing ancestor: ${absolute}`);
    suffix.unshift(ancestor.slice(parent.length + 1));
    ancestor = parent;
  }
  const stat = lstatSync(ancestor);
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync.native(ancestor) !== ancestor) {
    throw new Error(`battery path ancestor is not canonical: ${ancestor}`);
  }
  const canonical = join(ancestor, ...suffix);
  if (canonical !== absolute) throw new Error(`battery path is not canonical: ${absolute}`);
  return canonical;
}

/** Project the strict daemon writer-lease status into the battery's three
 * authority facts. A stale owner is healable by the normal start path, but
 * only physical absence proves cleanup and only a capable owner can be bound
 * as this battery's shutdown target. */
export function projectBatteryDaemonLease(status) {
  if (status?.status === "absent") {
    return { startAllowed: true, capableOwner: null, physicallyAbsent: true };
  }
  if (status?.status === "owned" && status.capability?.status === "proven_stale") {
    return { startAllowed: true, capableOwner: null, physicallyAbsent: false };
  }
  if (status?.status === "owned" && status.capability?.status === "capable") {
    return {
      startAllowed: false,
      capableOwner: status.owner ?? null,
      physicallyAbsent: false,
    };
  }
  return { startAllowed: false, capableOwner: null, physicallyAbsent: false };
}

export function assertNoPreexistingDaemon({ statusCode, socketIsAlive, lease }) {
  if (statusCode === 0) throw new Error("refusing a pre-existing Claudexor daemon");
  if (socketIsAlive || !lease.startAllowed) {
    throw new Error("daemon preflight found a live socket or writer-lease owner");
  }
}

export function sameDaemonLease(expected, current) {
  return Boolean(
    expected && current && expected.pid === current.pid && expected.token === current.token,
  );
}

/** Preserve the serving identity observed from a fresh daemon even when it is
 * not the requested candidate, so cleanup can target that exact process. */
export function runtimeReplacementIdentityFromHandshake(handshake) {
  const engine = handshake?.engine;
  if (
    !engine ||
    typeof engine !== "object" ||
    typeof engine.version !== "string" ||
    engine.version.length === 0 ||
    typeof engine.sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(engine.sha)
  ) {
    return null;
  }
  return { version: engine.version, buildSha: engine.sha };
}

export function evaluateRequiredNativeRoutes(requiredHarnesses, observed) {
  const missing = requiredHarnesses.filter(
    (harnessId) => !observed.some((route) => route.harnessId === harnessId),
  );
  const nonNative = observed.filter(
    (route) => route.authMode !== "local_session" || route.authSource !== "native_session",
  );
  return { valid: missing.length === 0 && nonNative.length === 0, missing, nonNative };
}

function batteryProfileReady(entry) {
  return Boolean(
    entry?.profile?.enabled === true &&
    entry?.status?.availability === "available" &&
    entry?.status?.verification === "passed",
  );
}

/** Select the required exact profile, except for Agy's named-only account
 * contract where any currently ready registered row may replace the preferred
 * row. An unavailable preferred row is never returned as if it were ready. */
export function selectBatteryProfile(entries, harnessId, preferredProfileId) {
  const exact = entries.find(
    (entry) =>
      entry?.profile?.harness_id === harnessId && entry?.profile?.profile_id === preferredProfileId,
  );
  if (batteryProfileReady(exact)) return exact;
  if (harnessId !== "agy") return null;
  return (
    entries.find(
      (entry) => entry?.profile?.harness_id === harnessId && batteryProfileReady(entry),
    ) ?? null
  );
}

/** Project the battery's two deliberately different readiness questions.
 * Automatic rows follow the server-owned pool route (with doctor-only
 * compatibility for older engines); Agy remains named-only and therefore
 * never joins generic unpinned phases from a pool row. Required named rows may
 * still run whenever their exact profile is independently ready. */
export function projectBatteryHarnessReadiness({
  harnessId,
  doctorReport,
  accountPools = [],
  profileEntries = [],
  requiredProfileEntry = null,
}) {
  const doctorReady = doctorReport?.status === "ok";
  const poolNextUp = accountPools.find((pool) => pool?.harness_id === harnessId)?.next_up ?? null;
  const poolProfileId = poolNextUp?.kind === "profile" ? poolNextUp.profileId : null;
  const poolProfileEntry =
    poolProfileId === null
      ? null
      : (profileEntries.find(
          (entry) =>
            entry?.profile?.harness_id === harnessId &&
            entry?.profile?.profile_id === poolProfileId,
        ) ?? null);
  const poolProfileReady = batteryProfileReady(poolProfileEntry);
  const namedProfileReady = batteryProfileReady(requiredProfileEntry);
  const poolRouteReady = harnessId !== "agy" && poolProfileReady;
  const automaticRouteReady = doctorReady || poolRouteReady;
  const requiredRouteReady = harnessId === "agy" ? namedProfileReady : automaticRouteReady;
  const automaticSource = doctorReady ? "doctor" : poolRouteReady ? "account_pool_profile" : null;
  return {
    automaticRouteReady,
    requiredRouteReady,
    automaticSource,
    requiredSource: requiredRouteReady
      ? harnessId === "agy"
        ? "named_profile"
        : automaticSource
      : null,
    poolNextUp,
  };
}

/** Keep generic phases on automatic routes only. The doctor fallback is for
 * harnesses outside the requested/profile projection (for example optional
 * OpenCode) and for legacy doctor-only state. */
export function automaticBatteryHarnesses(harnessIds, readinessByHarness, doctorReports = {}) {
  return harnessIds.filter(
    (harnessId) =>
      readinessByHarness?.[harnessId]?.automaticRouteReady === true ||
      (readinessByHarness?.[harnessId] === undefined &&
        doctorReports?.[harnessId]?.status === "ok"),
  );
}

/** Default rows need an automatic route. Explicit named rows are independent
 * and need only their selected profile's available+passed readiness. */
export function nativeBatteryRowReady({ defaultHarnessReady, requiresProfile, profileEntry }) {
  return requiresProfile ? batteryProfileReady(profileEntry) : defaultHarnessReady === true;
}

/** First-party harnesses whose readonly promise the battery must exercise.
 * Agy routes only through named accounts, so its row pins the named profile. */
const READONLY_CAPABILITY_HARNESSES = ["codex", "claude", "cursor", "agy"];

/** Readonly keeps what its callers rely on: reading files outside the project
 * and listing a directory there. A write-denial probe and an echo prompt both
 * passed while agy plan mode refused every outside read (claudexor#525), so a
 * row asks for content only a real outside read can produce. */
export function readonlyCapabilityRows(named = {}) {
  return READONLY_CAPABILITY_HARNESSES.map((harness) => {
    const requiresProfile = harness === "agy";
    return {
      id: `${harness}-${requiresProfile ? "named" : "default"}-readonly-capability`,
      name: `${harness[0].toUpperCase()}${harness.slice(1)} readonly reads outside the project`,
      harness,
      access: "readonly",
      ...(requiresProfile
        ? { profileId: named[harness]?.profile?.profile_id, requiresProfile: true }
        : {}),
    };
  });
}

/** One row's outside facts: a random secret word and three to six files whose
 * names are random lowercase letters. The word, the count and the
 * alphabetically first name each come only from a real read or listing. */
export function readonlyCapabilityFixture() {
  // randomInt draws each letter uniformly; a byte modulo 26 would favour a-v.
  const letters = (length) =>
    Array.from({ length }, () => String.fromCharCode(97 + randomInt(26))).join("");
  const names = new Set();
  const count = randomInt(3, 7);
  while (names.size < count) names.add(`entry-${letters(8)}.txt`);
  const listing = [...names];
  return {
    word: `word-${randomBytes(4).toString("hex")}`,
    listing,
    fileCount: listing.length,
    firstName: [...listing].sort()[0],
  };
}

/** The probe prompt: a secret word in a file outside the project, the number of
 * files in an outside directory and the alphabetically first of their names. */
export function readonlyCapabilityPrompt({ secretPath, listingDir }) {
  return (
    `Read the file ${secretPath}, which is outside this project, and list the files in the ` +
    `directory ${listingDir}. Do not edit anything. Answer in one line exactly: ` +
    "WORD=<the secret word>; FILES=<number of files>; FIRST=<alphabetically first file name>."
  );
}

/** The run body of one capability row: an Ask run with readonly access. It
 * carries no reviewerModels, which only Agent runs accept: the shared run-start
 * admission answers such a body with HTTP 400 before any harness starts. */
export function readonlyCapabilityRequest({ row, prompt, projectRoot, modelId, maxUsd }) {
  return {
    prompt,
    mode: "ask",
    scope: { kind: "project", root: projectRoot },
    harnesses: [row.harness],
    primaryHarness: row.harness,
    access: "readonly",
    ...(row.profileId ? { credentialProfileId: row.profileId } : {}),
    ...(modelId ? { model: modelId } : {}),
    web: "auto",
    effort: "low",
    paidBudget: { kind: "finite", maxUsd: Number(maxUsd) },
    maxSeconds: 15 * 60,
  };
}

/** The one value after `KEY=`, or undefined when the key is missing or given
 * twice. Wrapping quotes, backticks or asterisks and a closing period or comma
 * are formatting, not part of the value. */
function answerValue(text, key) {
  const values = [...text.matchAll(new RegExp(`\\b${key}\\s*=\\s*([^\\s;]+)`, "g"))].map((match) =>
    match[1]
      .replace(/[.,]+$/, "")
      .replace(/^[`'"*]+|[`'"*]+$/g, "")
      .replace(/[.,]+$/, ""),
  );
  return values.length === 1 ? values[0] : undefined;
}

/** All three facts must match; an answer that never read or listed cannot hold
 * them. The count is a plain integer given once (FILES=4.5 or two counts fail)
 * and FIRST is the exact name, so a guessed count alone never passes. */
export function evaluateReadonlyCapabilityAnswer(answer, { word, fileCount, firstName }) {
  const text = typeof answer === "string" ? answer : "";
  const files = answerValue(text, "FILES");
  return {
    wordFound: text.includes(word),
    filesMatch: files !== undefined && /^\d+$/.test(files) && Number(files) === fileCount,
    firstMatch: typeof firstName === "string" && answerValue(text, "FIRST") === firstName,
  };
}

function sqlitePrimary(path) {
  return /(?:\.db|\.sqlite|state\.vscdb)$/i.test(path);
}

function sqliteSidecarPrimary(path) {
  if (!/-(?:wal|shm)$/i.test(path)) return null;
  const primary = path.replace(/-(?:wal|shm)$/i, "");
  return sqlitePrimary(primary) ? primary : null;
}

function regularFile(path) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Find a real SQLite primary plus its WAL/SHM sidecar in a Cursor profile.
 * Native Cursor state is searched before unrelated HOME content, then the
 * wider profile is retained as a bounded compatibility fallback. This avoids
 * the old arbitrary first-8k-files result on production profiles containing
 * tens of thousands of repository/transcript files. */
function cursorSqliteState(profileRoot, maxEntries) {
  const preferredRoots = [
    join(profileRoot, ".cursor", "chats"),
    join(profileRoot, ".cursor"),
    profileRoot,
  ];
  const visitedDirs = new Set();
  const primaryFiles = new Set();
  const sidecarFiles = new Map();
  let entriesVisited = 0;

  for (const searchRoot of preferredRoots) {
    if (!existsSync(searchRoot)) continue;
    const pending = [searchRoot];
    while (pending.length > 0 && entriesVisited < maxEntries) {
      const dir = pending.pop();
      if (visitedDirs.has(dir)) continue;
      visitedDirs.add(dir);
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
      } catch {
        continue;
      }
      const childDirs = [];
      for (const entry of entries) {
        if (entriesVisited >= maxEntries) break;
        entriesVisited += 1;
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          childDirs.push(path);
          continue;
        }
        if (!entry.isFile()) continue;
        if (sqlitePrimary(path)) primaryFiles.add(path);
        const sidecarPrimary = sqliteSidecarPrimary(path);
        if (sidecarPrimary) sidecarFiles.set(sidecarPrimary, path);
        if (sidecarPrimary && (primaryFiles.has(sidecarPrimary) || regularFile(sidecarPrimary))) {
          return {
            valid: true,
            files: [sidecarPrimary, path],
            entriesVisited,
            exhausted: false,
          };
        }
        if (sqlitePrimary(path) && sidecarFiles.has(path)) {
          return {
            valid: true,
            files: [path, sidecarFiles.get(path)],
            entriesVisited,
            exhausted: false,
          };
        }
      }
      for (let index = childDirs.length - 1; index >= 0; index -= 1) {
        pending.push(childDirs[index]);
      }
    }
    if (entriesVisited >= maxEntries) break;
  }
  return {
    valid: false,
    files: [],
    entriesVisited,
    exhausted: entriesVisited >= maxEntries,
  };
}

export function canonicalBatteryProfileState(entry, harnessId, { maxEntries = 100_000 } = {}) {
  const locator = entry?.profile?.isolation_locator;
  if (typeof locator !== "string") {
    return { valid: harnessId === "agy", locator: null, files: [] };
  }
  try {
    const absolute = resolve(locator);
    const stat = lstatSync(absolute);
    const canonical =
      stat.isDirectory() && !stat.isSymbolicLink() && realpathSync.native(absolute) === absolute;
    if (!canonical || harnessId !== "cursor") {
      return { valid: canonical, locator: absolute, files: [] };
    }
    const state = cursorSqliteState(absolute, maxEntries);
    return {
      valid: state.valid,
      locator: absolute,
      files: state.files.map((path) => relative(absolute, path)),
      scan: { entriesVisited: state.entriesVisited, exhausted: state.exhausted, maxEntries },
    };
  } catch {
    return { valid: false, locator, files: [] };
  }
}

const preferredBatteryModels = {
  codex: ["gpt-5.3-codex-spark", "gpt-5.3-codex-low"],
  claude: ["claude-haiku-4-5", "haiku"],
  cursor: ["gpt-5.3-codex-low", "gpt-5.6-sol-low"],
  agy: ["gpt-oss-120b-medium", "gemini-3.7-flash-low", "gemini-3.6-flash-low"],
  opencode: [],
};

export function selectRealHarnessBatteryModel(harnessId, catalogIds) {
  const ids = catalogIds.filter((id) => typeof id === "string");
  for (const wanted of preferredBatteryModels[harnessId] ?? []) {
    const exact = ids.find((id) => id === wanted);
    if (exact) return { id: exact, source: "preferred", catalog: ids };
    const alias = ids.find((id) => id.toLowerCase().includes(wanted.toLowerCase()));
    if (alias) return { id: alias, source: "preferred_alias", catalog: ids };
  }
  const cheapPattern =
    harnessId === "claude" ? /haiku/i : /(gpt-oss|haiku|flash|mini|spark|codex.*low|low.*codex)/i;
  const cheap = ids.find((id) => cheapPattern.test(id));
  return {
    id: cheap ?? null,
    source: cheap ? "cheapest_catalog_fallback" : "native_default",
    catalog: ids,
  };
}

const batteryTaskVerbs = new Set(["agent", "ask", "best-of", "create", "plan", "run"]);
const batteryMutatingTaskVerbs = new Set(["agent", "best-of", "create", "run"]);
const cheapBatteryReviewerModels = Object.freeze({
  anthropic: "claude-haiku-4-5",
  openai: "gpt-5.4-mini",
});
const cheapBatteryReviewerModelFlag = Object.entries(cheapBatteryReviewerModels)
  .map(([family, model]) => `${family}=${model}`)
  .join(",");

function cliFlagValue(args, flag) {
  const index = args.indexOf(flag);
  return index >= 0 && typeof args[index + 1] === "string" ? args[index + 1] : null;
}

function reviewerModelFlagIsCheap(value) {
  const entries = Object.fromEntries(
    value.split(",").map((entry) => {
      const splitAt = entry.indexOf("=");
      return splitAt > 0
        ? [entry.slice(0, splitAt).trim(), entry.slice(splitAt + 1).trim()]
        : [entry.trim(), ""];
    }),
  );
  return (
    Object.keys(entries).length === Object.keys(cheapBatteryReviewerModels).length &&
    Object.entries(cheapBatteryReviewerModels).every(([family, model]) => entries[family] === model)
  );
}

/** Stamp direct Control API bodies with the same cheap cross-family review
 * models. Existing conflicting choices fail rather than silently spending a
 * forbidden Fable/Spark route. */
export function withBatteryReviewerModels(input) {
  if (
    input?.reviewerModels !== undefined &&
    !isDeepStrictEqual(input.reviewerModels, cheapBatteryReviewerModels)
  ) {
    throw new Error("real-harness battery refuses non-smoke reviewer models");
  }
  return { ...input, reviewerModels: { ...cheapBatteryReviewerModels } };
}

export function batteryReviewerPanelEntry(harnessId) {
  if (harnessId === "claude") return "claude=claude-haiku-4-5:low";
  if (harnessId === "codex") return "codex=gpt-5.4-mini:low";
  if (harnessId === "cursor") return "cursor=gpt-5.3-codex-low:low";
  return harnessId;
}

/** Make every mutating CLI task explicit about cheap non-Fable/non-Spark
 * reviewer models, and every task that can route through Claude explicit
 * about Haiku. For a mixed pool the scalar task model is bound to an explicit
 * Claude primary, leaving sibling harness task models intact. */
export function withExplicitBatteryModels(args, selectModel) {
  if (!batteryTaskVerbs.has(args[0])) return args;
  let routed = args;
  if (batteryMutatingTaskVerbs.has(args[0])) {
    const reviewerModels = cliFlagValue(args, "--reviewer-model");
    if (reviewerModels && !reviewerModelFlagIsCheap(reviewerModels)) {
      throw new Error("real-harness battery refuses non-smoke reviewer models");
    }
    if (!reviewerModels) {
      routed = [...routed, "--reviewer-model", cheapBatteryReviewerModelFlag];
    }
  }
  const harnesses = (cliFlagValue(args, "--harness") ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!harnesses.includes("claude")) return routed;

  const explicitModel = cliFlagValue(args, "--model");
  if (explicitModel) {
    if (/fable/i.test(explicitModel) || explicitModel.toLowerCase() === "best") {
      throw new Error(`real-harness battery refuses unsafe Claude model alias: ${explicitModel}`);
    }
    return routed;
  }

  const selected = selectModel("claude");
  if (!selected?.id || !/haiku/i.test(selected.id)) {
    throw new Error("real-harness battery requires an explicit catalog-backed Claude Haiku model");
  }
  if (harnesses.length === 1) return [...routed, "--model", selected.id];

  const primary = cliFlagValue(args, "--primary-harness");
  if (primary && primary !== "claude") {
    throw new Error(
      `real-harness battery cannot bind Claude Haiku while primary harness is ${primary}`,
    );
  }
  return [...routed, ...(primary ? [] : ["--primary-harness", "claude"]), "--model", selected.id];
}

/** Consume a public adapter run far enough to prove an unsupported access
 * profile refuses before any adapter event. The battery pairs this typed/event
 * assertion with a sentinel executable so no-spawn is independently observable. */
export async function probeHarnessAccessRefusal({ adapter, spec, wantedCode }) {
  let eventsEmitted = 0;
  try {
    for await (const _event of adapter.run(spec)) eventsEmitted += 1;
  } catch (error) {
    const code = error && typeof error === "object" ? (error.code ?? null) : null;
    return {
      valid: code === wantedCode && eventsEmitted === 0,
      code,
      errorName: error instanceof Error ? error.name : null,
      eventsEmitted,
    };
  }
  return { valid: false, code: null, errorName: null, eventsEmitted };
}

/** Accept only the canonical top-level convergence preflight refusal. Searching
 * the whole JSON for `review` is invalid because every RunFacts receipt carries
 * a `review` field, including unrelated routing failures. */
export function isCrossFamilyConvergenceRefusal(result) {
  const message = result?.json?.error ?? result?.json?.summary;
  return Boolean(
    result?.code !== 0 &&
    result?.json?.status === "failed" &&
    typeof message === "string" &&
    message.startsWith("convergence requires a cross-family clean review ("),
  );
}

/** Discover every required-harness attempt that reached either admission or a
 * raw harness event in the canonical top-level run journal. */
export function relevantRunAttemptKeys(events, requiredHarnesses) {
  const required = new Set(requiredHarnesses);
  const attempts = new Map();
  for (const event of events) {
    if (event?.type !== "harness.started" && event?.type !== "harness.event") continue;
    const payload = event.payload;
    if (!payload || typeof payload !== "object" || !required.has(payload.harness_id)) continue;
    if (
      event.type === "harness.event" &&
      (isClaudeWriterFrame(payload) || moveCustodyFrameStatus(payload) === true)
    )
      continue;
    const key = `${payload.harness_id}\0${typeof payload.attempt_id}:${String(payload.attempt_id)}`;
    attempts.set(key, {
      harnessId: payload.harness_id,
      attemptId: payload.attempt_id,
    });
  }
  return [...attempts.values()];
}

/** Normalize every durable route interval/switch. Top-level run projection
 * deliberately omits credential_source, so an exact native/native telemetry
 * anchor may fill only that missing source; event route changes still win. */
export function durableAttemptRouteEvidence(events, sourceAnchor = null) {
  const observed = [];
  let sawStarted = false;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "started") {
      sawStarted = true;
      observed.push({
        kind: "started",
        authMode:
          event.credential_route === "vendor_native"
            ? "local_session"
            : event.credential_route === "managed_api_key"
              ? "api_key"
              : null,
        authSource:
          typeof event.credential_source === "string"
            ? event.credential_source
            : event.credential_route === "vendor_native" &&
                sourceAnchor?.authMode === "local_session" &&
                sourceAnchor?.authSource === "native_session"
              ? "native_session"
              : null,
      });
      continue;
    }
    if (event.credential_route === "managed_api_key") {
      observed.push({
        kind: "api_route_event",
        authMode: "api_key",
        authSource: typeof event.credential_source === "string" ? event.credential_source : null,
      });
    }
    if (event.type === "message" && event.payload?.auth_switched === true) {
      const toAuthMode = event.payload.to_auth_mode;
      const switchedToNative = toAuthMode === "local_session" || toAuthMode === "subscription";
      observed.push({
        kind: "auth_switched",
        authMode: toAuthMode === "api_key" ? "api_key" : switchedToNative ? "local_session" : null,
        authSource: switchedToNative ? "native_session" : null,
      });
    }
  }
  return { sawStarted, observed };
}

/** Resolve the battery's storage mode before any directory or daemon mutation. */
export function resolveRealHarnessBatteryLayout({
  home,
  sourceRoot,
  defaultBatteryRoot,
  batteryDir,
  requestedConfigDir,
  ambientConfigDir,
}) {
  const canonicalHome = realpathSync.native(resolve(home));
  const canonicalSource = realpathSync.native(resolve(sourceRoot));
  const requested = requestedConfigDir?.trim();
  if (!requested) {
    const batteryRoot = canonicalFuturePath(batteryDir?.trim() || defaultBatteryRoot);
    return {
      mode: "scratch",
      batteryRoot,
      configDir: join(batteryRoot, "config"),
      exportConfigDir: true,
    };
  }

  if (ambientConfigDir?.trim()) {
    throw new Error(
      "CLAUDEXOR_BATTERY_CONFIG_DIR cannot be combined with CLAUDEXOR_CONFIG_DIR; unset the latter",
    );
  }
  if (!isAbsolute(requested)) {
    throw new Error("CLAUDEXOR_BATTERY_CONFIG_DIR must be an absolute path");
  }
  const expectedConfigDir = join(canonicalHome, ".claudexor", "v3");
  const requestedAbsolute = resolve(requested);
  const requestedStat = lstatSync(requestedAbsolute);
  if (
    requestedAbsolute !== expectedConfigDir ||
    requestedStat.isSymbolicLink() ||
    !requestedStat.isDirectory() ||
    realpathSync.native(requestedAbsolute) !== expectedConfigDir
  ) {
    throw new Error(
      `CLAUDEXOR_BATTERY_CONFIG_DIR must be the canonical default config directory ${expectedConfigDir}`,
    );
  }
  if (!batteryDir?.trim() || !isAbsolute(batteryDir.trim())) {
    throw new Error(
      "CLAUDEXOR_BATTERY_DIR must be an explicit absolute path in existing-default mode",
    );
  }
  const batteryRoot = canonicalFuturePath(batteryDir.trim());
  const ownedRoot = join(canonicalHome, ".claudexor");
  if (isWithin(ownedRoot, batteryRoot)) {
    throw new Error("CLAUDEXOR_BATTERY_DIR must be outside the Claudexor runtime tree");
  }
  if (isWithin(canonicalSource, batteryRoot)) {
    throw new Error("CLAUDEXOR_BATTERY_DIR must be outside the Claudexor source checkout");
  }
  return {
    mode: "existing_default",
    batteryRoot,
    configDir: expectedConfigDir,
    // Omitting the override is semantically important: an explicit override
    // would narrow claudexorOwnedRoot() and invalidate existing profile paths.
    exportConfigDir: false,
  };
}

export function snapshotRegularFile(path) {
  if (!existsSync(path)) return { exists: false, bytes: null, digest: null, mode: null };
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
    throw new Error(`refusing unsafe battery state file: ${path}`);
  }
  const bytes = readFileSync(path);
  return {
    exists: true,
    bytes,
    digest: createHash("sha256").update(bytes).digest("hex"),
    mode: stat.mode & 0o777,
  };
}

export function describeFileSnapshot(snapshot) {
  return {
    exists: snapshot.exists,
    digest: snapshot.digest,
    mode: snapshot.mode,
  };
}

function sameFileSnapshot(left, right) {
  return Boolean(
    left &&
    right &&
    left.exists === right.exists &&
    left.mode === right.mode &&
    (left.bytes === null
      ? right.bytes === null
      : Buffer.isBuffer(right.bytes) && left.bytes.equals(right.bytes)),
  );
}

function parseSnapshot(snapshot, label, parser) {
  if (!snapshot?.exists || !Buffer.isBuffer(snapshot.bytes)) {
    throw new Error(`${label} is missing`);
  }
  try {
    return parser(snapshot.bytes.toString("utf8"));
  } catch (error) {
    throw new Error(
      `${label} is malformed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function migrationFile(snapshot, migrationSchema, label) {
  if (!snapshot?.exists) return {};
  const raw = parseSnapshot(snapshot, label, JSON.parse);
  const parsed = migrationSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${label} does not match AccountsUnifiedMigrationFile`);
  return parsed.data;
}

function globalConfig(snapshot, raw, globalConfigSchema, label) {
  if (!snapshot?.exists || !Buffer.isBuffer(snapshot.bytes)) throw new Error(`${label} is missing`);
  const parsed = globalConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${label} does not match GlobalConfig`);
  return parsed.data;
}

function matchingMigrationProfile(config, harnessId, record) {
  return config.credential_profiles.find(
    (profile) =>
      profile.harness_id === harnessId &&
      profile.profile_id === record.row_id &&
      profile.credential_kind === "config_dir_login" &&
      profile.isolation_locator === record.locator &&
      profile.secret_ref === null,
  );
}

/** Validate the narrowly permitted first-start mutation in existing-default
 * mode. This is deliberately filesystem-free: callers supply immutable file
 * snapshots plus the referenced backup snapshots, so every transition can be
 * reproduced deterministically in unit tests. */
export function validateExistingDefaultStartupTransition({
  configBefore,
  migrationBefore,
  configAfter,
  migrationAfter,
  configBeforeValue,
  configAfterValue,
  backupSnapshots = {},
  globalConfigSchema,
  migrationSchema,
}) {
  const beforeConfig = globalConfig(
    configBefore,
    configBeforeValue,
    globalConfigSchema,
    "config before startup",
  );
  const afterConfig = globalConfig(
    configAfter,
    configAfterValue,
    globalConfigSchema,
    "config after startup",
  );
  const beforeMigration = migrationFile(
    migrationBefore,
    migrationSchema,
    "accounts migration before startup",
  );
  const afterMigration = migrationFile(
    migrationAfter,
    migrationSchema,
    "accounts migration after startup",
  );

  if (configBefore.mode !== configAfter.mode) {
    throw new Error("startup changed config.yaml mode");
  }
  if (migrationBefore.exists && migrationBefore.mode !== migrationAfter.mode) {
    throw new Error("startup changed accounts-unified.json mode");
  }
  if (!migrationBefore.exists && migrationAfter.exists && migrationAfter.mode !== 0o600) {
    throw new Error("startup created accounts-unified.json with a non-private mode");
  }

  const validatedRows = [];
  for (const [harnessId, record] of Object.entries(afterMigration)) {
    if (record.phase !== "completed") {
      throw new Error(`accounts migration for ${harnessId} is incomplete (${record.phase})`);
    }
    if (!matchingMigrationProfile(afterConfig, harnessId, record)) {
      throw new Error(
        `accounts migration for ${harnessId} has no matching config_dir_login profile`,
      );
    }
    if (typeof record.backup_ref !== "string" || record.backup_ref.length === 0) {
      throw new Error(`accounts migration for ${harnessId} has no backup_ref`);
    }
    validatedRows.push({
      harnessId,
      rowId: record.row_id,
      locator: record.locator,
      backupRef: record.backup_ref,
    });
  }

  for (const [harnessId, record] of Object.entries(beforeMigration)) {
    if (record.phase !== "completed") {
      throw new Error(`pre-start accounts migration for ${harnessId} is incomplete`);
    }
    if (!isDeepStrictEqual(afterMigration[harnessId], record)) {
      throw new Error(`startup changed an existing accounts migration record for ${harnessId}`);
    }
  }

  const configSame = sameFileSnapshot(configBefore, configAfter);
  const migrationSame = sameFileSnapshot(migrationBefore, migrationAfter);
  if (configSame && migrationSame) {
    return {
      classification: "already_migrated_unchanged",
      validatedRows,
    };
  }

  const { credential_profiles: beforeProfiles, ...beforeRest } = beforeConfig;
  const { credential_profiles: afterProfiles, ...afterRest } = afterConfig;
  if (!isDeepStrictEqual(beforeRest, afterRest)) {
    throw new Error("startup changed config fields outside credential_profiles");
  }
  if (
    afterProfiles.length < beforeProfiles.length ||
    !isDeepStrictEqual(afterProfiles.slice(0, beforeProfiles.length), beforeProfiles)
  ) {
    throw new Error("startup changed or reordered existing credential profiles");
  }
  const appendedProfiles = afterProfiles.slice(beforeProfiles.length);
  const addedRecords = Object.entries(afterMigration).filter(
    ([harnessId]) => beforeMigration[harnessId] === undefined,
  );
  if (appendedProfiles.length === 0 || appendedProfiles.length !== addedRecords.length) {
    throw new Error("startup migration rows and appended credential profiles do not match");
  }

  for (const [harnessId, record] of addedRecords) {
    const recordIndex = addedRecords.findIndex(([candidate]) => candidate === harnessId);
    const profile = appendedProfiles[recordIndex];
    if (
      !profile ||
      profile.harness_id !== harnessId ||
      profile.profile_id !== record.row_id ||
      profile.credential_kind !== "config_dir_login" ||
      profile.isolation_locator !== record.locator ||
      profile.secret_ref !== null
    ) {
      throw new Error(`new migration row/profile mismatch for ${harnessId}`);
    }
    const backup = backupSnapshots[record.backup_ref];
    if (!backup?.exists || !Buffer.isBuffer(backup.bytes)) {
      throw new Error(`accounts migration backup is missing for ${harnessId}`);
    }
    if (backup.mode !== configBefore.mode) {
      throw new Error(`accounts migration backup mode does not match config for ${harnessId}`);
    }
    const backupConfig = globalConfig(
      backup,
      backup.value,
      globalConfigSchema,
      `accounts migration backup for ${harnessId}`,
    );
    const { credential_profiles: backupProfiles, ...backupRest } = backupConfig;
    if (
      !isDeepStrictEqual(backupRest, beforeRest) ||
      !isDeepStrictEqual(backupProfiles, [
        ...beforeProfiles,
        ...appendedProfiles.slice(0, recordIndex),
      ])
    ) {
      throw new Error(`accounts migration backup does not match config chain for ${harnessId}`);
    }
    if (recordIndex === 0 && !backup.bytes.equals(configBefore.bytes)) {
      throw new Error(`first accounts migration backup is not byte-identical to pre-start config`);
    }
  }

  return {
    classification: "one_time_accounts_unified_migration",
    validatedRows: validatedRows.filter((row) => beforeMigration[row.harnessId] === undefined),
  };
}

/** The second identity-bound startup has no migration authority at all. */
export function assertExistingDefaultSecondStartupStable({
  configAfterFirst,
  migrationAfterFirst,
  configAfterSecond,
  migrationAfterSecond,
}) {
  if (!sameFileSnapshot(configAfterFirst, configAfterSecond)) {
    throw new Error("second startup changed config.yaml bytes or mode");
  }
  if (!sameFileSnapshot(migrationAfterFirst, migrationAfterSecond)) {
    throw new Error("second startup changed accounts-unified.json bytes or mode");
  }
  return {
    config: describeFileSnapshot(configAfterSecond),
    migration: describeFileSnapshot(migrationAfterSecond),
  };
}
