import { createHash, randomUUID } from "node:crypto";
import type { RunnerHooks } from "@claudexor/acp-server";
import { noProjectRepoRoot } from "@claudexor/util";
import {
  attachmentReadFact,
  attachmentReadWarning,
  ControlResource,
  CONTROL_THREAD_ATTACHMENTS_HEADER,
  ControlThreadAttachments,
  ControlUploadStatus,
  TERMINAL_LIFECYCLES,
  type ControlPrimaryOutput,
  type FinalMessagesOutcome,
  type ModeKind,
  type RunFacts,
  type RunFailure,
  type RunOutcomeFacts,
} from "@claudexor/schema";
import { daemonOutcomeSummary, ensureDaemon, fetchRunDetail } from "./daemon-run.js";
import { controlProblemError } from "./cli-error.js";
import { controlApiFetch, type ControlApiAddress } from "./live.js";
import { runDetailPath } from "./run-detail-path.js";
import type { EngineIdentity } from "./engine-skew.js";
import { primaryOutputForCli } from "./primary-output.js";
import {
  describeRunDetailProblem,
  presentRunPrimaryOutput,
  projectApplyEligibility,
  projectOutcomeBanner,
  projectRunFinalMessages,
  projectRunPrimaryOutput,
  projectRunFailure,
  type RunDetailProblem,
} from "./run-detail-projections.js";
import { projectRunOutcomeFacts } from "./daemon-outcome.js";
import { projectRunFacts } from "./run-facts-projection.js";
import { AcpTimeLimitFeed } from "./acp-time-limit-feed.js";

// Daemon job state IS the run lifecycle (D8): terminal set = the ONE
// projection-owned TERMINAL_LIFECYCLES, never a local re-derivation.
const TERMINALS: ReadonlySet<string> = TERMINAL_LIFECYCLES;

// W5: an ACP session/load replays the conversation by fetching one run detail
// per turn. Cap that fan-out to the most recent N turns so reopening a long
// thread cannot issue thousands of per-reopen detail fetches; older turns are
// disclosed as omitted rather than silently dropped.
export const ACP_MAX_REPLAY_TURNS = 50;

/** Bound the load-replay to the most recent ACP_MAX_REPLAY_TURNS turns, and
 *  report how many older turns were omitted (disclosed to the client, never
 *  silently dropped). Pure + exported for test. */
export function selectReplayTurns<T>(rawTurns: readonly T[]): {
  replayTurns: T[];
  omittedTurnCount: number;
} {
  return {
    replayTurns: rawTurns.slice(-ACP_MAX_REPLAY_TURNS),
    omittedTurnCount: Math.max(0, rawTurns.length - ACP_MAX_REPLAY_TURNS),
  };
}

/** One post-terminal GET /runs/:id for the ACP turn result (INV-120), DEGRADING
 *  on failure: a finished turn must never become a JSON-RPC error that loses
 *  the runId. Missing/legacy detail projects null fields; a raised typed
 *  problem (e.g. 500 run_facts_invalid) rides the result as `detailProblem`
 *  so the client still receives the terminal answer plus the typed reason its
 *  detail projections are absent. Exported for test. */
export async function projectTerminalTurnDetail(
  addr: ControlApiAddress,
  runId: string,
  lifecycle: RunOutcomeFacts["lifecycle"],
  includeFinalMessages = false,
  engine?: EngineIdentity,
  includeEarlierAssistantOutput = false,
): Promise<{
  applyEligibility: unknown;
  planReadiness: unknown;
  planQuestions: unknown[];
  failure: RunFailure | null;
  primaryOutput: ControlPrimaryOutput | null;
  outcomeFacts: RunOutcomeFacts | null;
  outcomeBanner: string | null;
  runFacts: RunFacts | null;
  finalMessages?: FinalMessagesOutcome | null;
  agyUnconfirmedAttachmentReadCount?: number;
  detailProblem?: RunDetailProblem;
}> {
  const empty = {
    applyEligibility: null,
    planReadiness: null,
    planQuestions: [],
    failure: null,
    primaryOutput: null,
    outcomeFacts: null,
    outcomeBanner: null,
    runFacts: null,
    ...(includeFinalMessages ? { finalMessages: null } : {}),
  };
  if (!runId) return empty;
  try {
    const detail = await fetchRunDetail(
      addr,
      runId,
      includeFinalMessages,
      engine,
      includeEarlierAssistantOutput,
    );
    const runFacts = projectRunFacts(detail, { runId, lifecycle });
    return {
      applyEligibility: projectApplyEligibility(detail),
      planReadiness:
        detail?.["planReadiness"] && typeof detail["planReadiness"] === "object"
          ? detail["planReadiness"]
          : null,
      planQuestions: Array.isArray(detail?.["planQuestions"])
        ? (detail["planQuestions"] as unknown[])
        : [],
      failure: projectRunFailure(detail),
      primaryOutput: projectRunPrimaryOutput(detail),
      outcomeFacts: projectRunOutcomeFacts(detail),
      outcomeBanner: projectOutcomeBanner(detail),
      runFacts,
      ...(includeFinalMessages ? { finalMessages: projectRunFinalMessages(detail) } : {}),
      ...attachmentReadFact(detail),
    };
  } catch (error) {
    return { ...empty, detailProblem: describeRunDetailProblem(error) };
  }
}

type AcpTerminalRecord = {
  state: string;
  error?: string;
  params?: unknown;
};

/** Effective mode persisted on the daemon job after the thread-turn funnel. */
export function acpTerminalRecordMode(
  record: Pick<AcpTerminalRecord, "params">,
): ModeKind | undefined {
  if (!record.params || typeof record.params !== "object" || Array.isArray(record.params)) {
    return undefined;
  }
  const value = (record.params as Record<string, unknown>)["mode"];
  return value === "ask" || value === "plan" || value === "agent" ? value : undefined;
}

/**
 * ACP terminal text consumes the Control API's canonical bounded/redacted
 * primaryOutput. Local artifact discovery exists only as a degrading fallback
 * when that one detail read failed; its mode comes from the durable daemon job,
 * never from an ACP default or a hard-coded Agent assumption.
 */
export function acpTerminalSummary(input: {
  runId: string;
  runDir: string;
  record: AcpTerminalRecord;
  detail: Awaited<ReturnType<typeof projectTerminalTurnDetail>>;
}): string {
  const localFallback =
    input.detail.detailProblem && input.runDir
      ? primaryOutputForCli(input.runDir, acpTerminalRecordMode(input.record), {
          failure: input.detail.failure,
          lifecycle: TERMINALS.has(input.record.state)
            ? (input.record.state as RunOutcomeFacts["lifecycle"])
            : undefined,
        })
      : null;
  const primary = input.detail.primaryOutput ?? localFallback;
  const presented = presentRunPrimaryOutput(primary);
  return presented
    ? presented
    : (input.detail.outcomeBanner ??
        daemonOutcomeSummary({
          runId: input.runId,
          status: input.record.state,
          error: input.record.error,
          outcomeFacts: input.detail.outcomeFacts ?? undefined,
        }) ??
        `run ${input.record.state}`);
}

/** A machine-ish reason for a failed per-turn run-detail fetch: prefer the
 *  typed control-API `code` (e.g. run_expired_by_retention), then the HTTP
 *  status, then a generic marker — never the raw English message. */
export function typedFetchReason(error: unknown): string {
  if (error && typeof error === "object") {
    const e = error as { code?: unknown; status?: unknown };
    if (typeof e.code === "string" && e.code) return e.code;
    if (typeof e.status === "number") return `http_${e.status}`;
  }
  return "detail_unavailable";
}

/** Translate ACP aliases into the strict Control API run-start vocabulary. */
export function projectAcpRunControls(input: Record<string, unknown>): Record<string, unknown> {
  const controls = Object.fromEntries(
    Object.entries(input).filter(
      ([key]) =>
        ![
          "mode",
          "sessionId",
          "repoPath",
          "prompt",
          "attachments",
          "deferred",
          "includeFinalMessages",
        ].includes(key),
    ),
  );
  if (controls["runMode"] !== undefined) {
    controls["mode"] = controls["runMode"];
    delete controls["runMode"];
  }
  if (controls["race"] === true && typeof controls["n"] !== "number") controls["n"] = 2;
  delete controls["race"];
  if (typeof controls["harness"] === "string") {
    controls["harnesses"] = [controls["harness"]];
    delete controls["harness"];
  }
  return controls;
}

type Bridges = {
  /** Answers whether the daemon has taken the cancel. */
  cancel: (
    addr: ControlApiAddress,
    signal: AbortSignal,
  ) => (info: { runId: string }) => Promise<boolean>;
  /** Prompts run beside the poll loop; the caller's cancel or close() ends any left open. */
  interactions: (
    addr: ControlApiAddress,
    handler: (ctx: any) => Promise<any | null>,
    callerSignal?: AbortSignal,
  ) => ((info: { runId: string }) => Promise<void>) & { close(): void };
};

/** Daemon-thread implementation behind the official ACP protocol projection. */
export async function acpSessionQuery(
  p: any,
  hooks: RunnerHooks | undefined,
  bridges: Bridges,
): Promise<unknown> {
  const { client, addr, engine } = await ensureDaemon();
  const includeFinalMessages = p.includeFinalMessages === true;
  const request = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Record<string, unknown>> => {
    // Do not start another request after the cancel handoff expires, even with a local signal.
    hooks?.expired?.throwIfAborted();
    const response = await controlApiFetch(addr, path, { signal: hooks?.expired, ...init });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw controlProblemError(
        response.status,
        body,
        `control API ${path} failed (HTTP ${response.status})`,
      );
    }
    return body;
  };
  if (p.mode === "__acp_session_new") {
    const body = await request("/threads", {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        title: "ACP session",
        scope: { kind: "project", root: String(p.repoPath ?? "") },
        workspace: "in_place",
      }),
    });
    return sessionRecord(body);
  }
  if (p.mode === "__acp_session_list") {
    const body = await request("/threads");
    const sessions = (Array.isArray(body["threads"]) ? body["threads"] : [])
      // A trashed thread is a deleted conversation awaiting purge, not a session.
      .filter((thread) => (thread as Record<string, unknown>)["state"] !== "trashed")
      .map((thread) => sessionRecord(thread as Record<string, unknown>))
      .filter((session) => !p.repoPath || session.cwd === p.repoPath);
    return { sessions };
  }
  const sessionId = String(p.sessionId ?? "");
  if (!sessionId) throw new Error("ACP session id is required");
  const threadPath = `/threads/${encodeURIComponent(sessionId)}`;
  if (p.mode === "__acp_session_close") {
    return sessionRecord(
      await request(threadPath, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: "closed" }),
      }),
    );
  }
  const detail = await request(threadPath, {
    ...(p.mode === "__acp_session_load"
      ? { headers: { [CONTROL_THREAD_ATTACHMENTS_HEADER]: "1" } }
      : {}),
  });
  const session = sessionRecord((detail["thread"] ?? {}) as Record<string, unknown>);
  if (p.repoPath && session.cwd !== p.repoPath) {
    throw new Error(`ACP session ${sessionId} belongs to a different cwd`);
  }
  // Resume returns no history and emits no session/update notifications.
  if (p.mode === "__acp_session_resume") return session;
  if (p.mode === "__acp_session_load") {
    // Reopen replays the bounded tail of durable prompts and canonical run output.
    // Runless turns retain their enqueue error; unreadable run output is disclosed.
    const rawTurns = Array.isArray(detail["turns"]) ? detail["turns"] : [];
    const { replayTurns, omittedTurnCount } = selectReplayTurns(rawTurns);
    const turns: Array<{
      prompt: string;
      attachments?: ControlThreadAttachments;
      output: { kind: string; text: string; truncated: boolean } | null;
      /** #307: a run-backed turn's outcome, shown only to a client that asked. */
      run?: { runId: string; finalMessages: FinalMessagesOutcome | null };
    }> = [];
    // Disclose the cap so the reopened conversation never silently starts
    // mid-stream as if the earlier turns never existed.
    if (omittedTurnCount > 0) {
      turns.push({
        prompt: "",
        output: {
          kind: "diagnostic",
          text: `[replaying the most recent ${ACP_MAX_REPLAY_TURNS} turns; ${omittedTurnCount} earlier turn(s) omitted]`,
          truncated: true,
        },
      });
    }
    for (const turn of replayTurns) {
      const value = turn as Record<string, unknown>;
      const prompt = typeof value["prompt"] === "string" ? value["prompt"] : "";
      const attachments = ControlThreadAttachments.safeParse(value["attachments"]);
      const runId = typeof value["runId"] === "string" ? value["runId"] : "";
      let output: { kind: string; text: string; truncated: boolean } | null = null;
      let finalMessages: FinalMessagesOutcome | null = null;
      if (runId) {
        try {
          const run = await request(
            await runDetailPath(addr, runId, includeFinalMessages, engine, true),
            { headers: { [CONTROL_THREAD_ATTACHMENTS_HEADER]: "1" } },
          );
          if (includeFinalMessages) finalMessages = projectRunFinalMessages(run);
          const primary = run["primaryOutput"] as Record<string, unknown> | null | undefined;
          const typed = projectRunPrimaryOutput(run);
          const earlier = typed?.kind === "answer" ? typed.earlierAssistantOutput : undefined;
          const addressed =
            earlier || (typed?.kind === "answer" && typed.earlierAssistantOutputUnavailable);
          const answer = addressed
            ? (presentRunPrimaryOutput(typed) ?? "")
            : typeof primary?.["text"] === "string"
              ? primary["text"].trim()
              : "";
          const unread = attachmentReadWarning(run["agyUnconfirmedAttachmentReadCount"]);
          const text = [unread, answer].filter(Boolean).join("\n\n");
          if (text) {
            output = {
              kind: typeof primary?.["kind"] === "string" ? (primary["kind"] as string) : "answer",
              text,
              truncated: primary?.["truncated"] === true || earlier?.truncated === true,
            };
          }
        } catch (error) {
          // The run detail could not be fetched (e.g. artifacts reclaimed by
          // retention -> typed 410 run_expired_by_retention). Disclose the typed
          // reason; do NOT drop the agent half silently.
          output = {
            kind: "diagnostic",
            text: `[output unavailable: ${typedFetchReason(error)}]`,
            truncated: false,
          };
        }
      } else {
        const enqueueError = value["enqueueError"] as Record<string, unknown> | null | undefined;
        const message =
          typeof enqueueError?.["message"] === "string" ? enqueueError["message"].trim() : "";
        if (message) output = { kind: "diagnostic", text: message, truncated: false };
      }
      turns.push({
        prompt,
        ...(attachments.success ? { attachments: attachments.data } : {}),
        output,
        ...(includeFinalMessages && runId ? { run: { runId, finalMessages } } : {}),
      });
    }
    return { ...session, turns };
  }
  if (p.mode !== "__acp_session_prompt") throw new Error(`unknown ACP action ${p.mode}`);

  const ended =
    hooks?.signal && hooks.disconnected
      ? AbortSignal.any([hooks.signal, hooks.disconnected])
      : (hooks?.signal ?? hooks?.disconnected);
  const controls = projectAcpRunControls(p);
  const attachments = await uploadAttachments(request, p.attachments, ended);
  hooks?.disconnected?.throwIfAborted();
  if (hooks?.signal?.aborted)
    return { status: "cancelled", summary: "Cancelled before the turn was sent." };
  const turns = `${threadPath}/turns`;
  const turn = {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
    body: JSON.stringify({
      prompt: String(p.prompt ?? ""),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...controls,
    }),
  };
  // A cancel can look up the already-sent key and body without waiting for the receipt.
  const receipt = request(turns, turn).then(startedJob);
  const lookup = async () => startedJob((await request(`${turns}/lookup`, turn))["handle"]);
  let waiting = true;
  const cancelledJob = async () => {
    await new Promise((resolve) =>
      hooks?.signal?.addEventListener("abort", resolve, { once: true }),
    );
    while (waiting) {
      const found = await lookup().catch(() => null);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return receipt;
  };
  let { jobId, runId, runDir } = await Promise.race([receipt, cancelledJob()])
    .finally(() => (waiting = false))
    .catch((error: unknown) => {
      if (!hooks?.signal?.aborted) throw error;
      // Perhaps only the answer was lost, and the cancel has to reach the job it would have named.
      return lookup().catch(() => Promise.reject(error));
    });
  const cancel = hooks?.signal ? bridges.cancel(addr, hooks.signal) : null;
  const interactions = hooks?.onInteraction
    ? bridges.interactions(addr, hooks.onInteraction, hooks.signal)
    : null;
  const events = hooks?.onEvent ? new AcpTimeLimitFeed(addr, hooks.onEvent) : null;
  let terminal = false;
  let unread: number | undefined;
  try {
    for (;;) {
      hooks?.expired?.throwIfAborted();
      // By job id while no run is bound.
      const taken = await cancel?.({ runId: runId || jobId });
      // Nobody reads this turn any more, and an uncancelled run belongs to the daemon. A cancel it
      // has not taken is repeated, as for a client that stays, until the run or the time is over.
      if (taken || !hooks?.signal?.aborted) hooks?.disconnected?.throwIfAborted();
      hooks?.expired?.throwIfAborted();
      const record = await client.status(jobId);
      hooks?.expired?.throwIfAborted();
      runId = record.runId ?? runId;
      runDir = record.runDir ?? runDir;
      if (runId) {
        events?.start(runId);
        // Never waits for a prompt, so the cancel above and the terminal below
        // are still observed; only a blocking prompt's failure rejects here.
        if (interactions) await interactions({ runId });
      }
      if (TERMINALS.has(record.state)) {
        // Nobody is left to read the result.
        hooks?.disconnected?.throwIfAborted();
        terminal = true;
        const detail = await projectTerminalTurnDetail(
          addr,
          runId,
          record.state as RunOutcomeFacts["lifecycle"],
          includeFinalMessages,
          engine,
          // Earlier speech is offered only beside a successful answer.
          record.state === "succeeded",
        );
        const summary = acpTerminalSummary({ runId, runDir, record, detail });
        const {
          primaryOutput: _primaryOutput,
          agyUnconfirmedAttachmentReadCount,
          ...terminalProjection
        } = detail;
        unread = agyUnconfirmedAttachmentReadCount;
        // Engine-parsed plan questions are rendered as turn text by the ACP server.
        return {
          runId: runId || null,
          runDir,
          status: record.state,
          summary,
          ...terminalProjection,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } finally {
    interactions?.close();
    await events?.close(terminal, unread);
  }
}

/** The job a start's answer names, by its id or its run's alone. One that broke off names none. */
function startedJob(answer: any): { jobId: string; runId: string; runDir: string } {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const [jobId, runId, runDir] = [answer?.jobId, answer?.runId, answer?.runDir].map(text);
  if (!jobId && !runId) throw new Error("The daemon's answer names no job. The run may continue.");
  return { jobId: jobId || runId, runId, runDir };
}

function sessionRecord(thread: Record<string, unknown>): {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: string | null;
} {
  const repoRoot = typeof thread["repoRoot"] === "string" ? thread["repoRoot"] : "";
  return {
    sessionId: String(thread["id"] ?? ""),
    // The daemon's synthetic no-project root supplies ACP's required absolute cwd (QA-068).
    cwd: repoRoot || noProjectRepoRoot(),
    title: typeof thread["title"] === "string" ? thread["title"] : null,
    updatedAt: typeof thread["updatedAt"] === "string" ? thread["updatedAt"] : null,
  };
}

/**
 * Once `signal` aborts nothing new begins, and one DELETE, tried for two seconds, asks the daemon
 * to drop an upload left without its resource. It may fail unreported, and the upload then stays
 * there. The abort also ends a PUT, so its DELETE goes out before the cancel handoff can expire.
 * An unanswered create or finalize is waited for until then, and `request` sends no DELETE
 * afterwards: the create has named no upload, and the store refuses to cancel one whose
 * finalization it has begun. An upload the daemon never began to finalize stays there too.
 */
async function uploadAttachments(
  request: (path: string, init: RequestInit) => Promise<Record<string, unknown>>,
  input: unknown,
  signal?: AbortSignal,
): Promise<Array<{ resourceId: string }>> {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error("Invalid ACP attachments");
  const refs: Array<{ resourceId: string }> = [];
  const post = (path: string, body: object) =>
    request(path, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify(body),
    });
  for (const [index, item] of input.entries()) {
    if (signal?.aborted) break;
    const { kind, mime, name, data } = item ?? {};
    if (
      (kind !== "image" && kind !== "file") ||
      typeof mime !== "string" ||
      !mime ||
      typeof name !== "string" ||
      typeof data !== "string"
    )
      throw new Error(`Invalid ACP attachment ${index + 1}`);
    // projectPrompt has already validated the encoding of each ACP block.
    const bytes = Buffer.from(data, "base64");
    const sizeBytes = bytes.byteLength;
    const expectedSha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const created = ControlUploadStatus.parse(
      await post("/uploads", { kind, mime, name, sizeBytes }),
    );
    const path = `/uploads/${encodeURIComponent(created.uploadId)}`;
    let finalized = false;
    try {
      signal?.throwIfAborted();
      await request(`${path}/bytes`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
        signal,
      });
      signal?.throwIfAborted();
      // Stop or disconnect cannot interrupt this receipt or make its resource usable unchecked.
      const receipt = await post(`${path}/finalize`, { expectedSha256 });
      finalized = true;
      const resource = ControlResource.parse(receipt);
      if (
        resource.sha256 !== expectedSha256 ||
        resource.sizeBytes !== sizeBytes ||
        resource.kind !== kind ||
        resource.mime !== mime ||
        resource.purpose
      )
        throw new Error(`ACP attachment ${index + 1} did not match the finalized resource`);
      refs.push({ resourceId: resource.resourceId });
    } catch (error) {
      if (
        signal?.aborted &&
        (error === signal.reason || (error instanceof Error && error.name === "AbortError"))
      )
        break;
      throw error;
    } finally {
      // Use an independent signal: the upload's signal may already be aborted.
      if (!finalized)
        await request(path, { method: "DELETE", signal: AbortSignal.timeout(2_000) }).catch(
          () => {},
        );
    }
  }
  return refs;
}
