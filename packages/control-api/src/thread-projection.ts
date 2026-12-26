/**
 * Thread-store projections: raw persisted thread/session/turn records ->
 * typed Control DTOs. Pure and schema-parsed — the store shape is validated
 * at the boundary, never trusted.
 */
import {
  ControlSession,
  ControlThread,
  ControlThreadListResponse,
  ControlThreadAttachments,
  ControlThreadTurn,
  ControlTurnRunCard,
  THREAD_HISTORY_METADATA_BYTES,
  directDelegatedChildrenFromRecords,
  type ControlRunSummary,
} from "@claudexor/schema";
import { readThreadHeads } from "./command-reads.js";
import { type DaemonFacadeClient, type DaemonRunRecord } from "./run-record.js";

export function delegatedChildRunIds(
  parentRunId: string,
  runs: readonly DaemonRunRecord[],
): string[] {
  return directDelegatedChildrenFromRecords(parentRunId, runs).map(
    (child) => child.runId ?? child.id,
  );
}

export function projectThread(raw: unknown, needsHuman: boolean): ControlThread {
  return ControlThread.parse(threadFields(raw, needsHuman));
}

/** The collection validates once, after projecting every thread in store order. */
export async function projectThreadList(
  daemon: Pick<DaemonFacadeClient, "list">,
  collection: { threads: unknown[]; problems?: unknown[] },
  needsAttention: (record: DaemonRunRecord) => boolean | Promise<boolean>,
  active: () => boolean = () => true,
): Promise<ControlThreadListResponse> {
  if (!active()) return { threads: [], problems: [] };
  const heads = await readThreadHeads(daemon, collection.threads);
  // The caller discards this value after disconnect; do no artifact projection.
  if (!active()) return { threads: [], problems: [] };
  const blocked = new Set<string>();
  for (const record of heads) {
    if (!active()) return { threads: [], problems: [] };
    if (record.state === "succeeded" && (await needsAttention(record)))
      blocked.add(record.runId ?? record.id);
  }
  return ControlThreadListResponse.parse({
    threads: collection.threads.map((t) =>
      threadFields(t, blocked.has((t as { head_run_id?: string | null }).head_run_id ?? "")),
    ),
    problems: collection.problems ?? [],
  });
}

function threadFields(raw: unknown, needsHuman: boolean) {
  const t = raw as Record<string, unknown>;
  const repo = t["repo"] as { root?: string } | null;
  const workspace = t["workspace"] as { mode?: string; workspace_root?: string | null } | undefined;
  return {
    id: t["id"],
    title: t["title"] ?? null,
    folder: t["folder"] ?? null,
    repoRoot: repo?.root ?? null,
    mode: t["mode"],
    workspaceMode: workspace?.mode ?? "in_place",
    workspaceRoot: workspace?.workspace_root ?? null,
    authPreference: t["auth_preference"] ?? "auto",
    primaryHarness: t["primary_harness"] ?? null,
    eligibleHarnesses: t["eligible_harnesses"] ?? [],
    credentialProfileId: t["credential_profile_id"] ?? null,
    access: t["access"] ?? null,
    state: t["state"] ?? "active",
    trashedAt: t["trashed_at"] ?? null,
    purgeAfter: t["purge_after"] ?? null,
    runIds: t["run_ids"] ?? [],
    headRunId: t["head_run_id"] ?? null,
    needsHuman,
    createdAt: t["created_at"],
    updatedAt: t["updated_at"],
  };
}

export function projectSession(raw: unknown): ControlSession {
  const s = raw as Record<string, unknown>;
  return ControlSession.parse({
    id: s["id"],
    threadId: s["thread_id"],
    harnessId: s["harness_id"],
    nativeSessionId: s["native_session_id"] ?? null,
    observedModel: s["last_observed_model"] ?? null,
    profileId: s["profile_id"] ?? null,
    state: s["state"] ?? "live",
  });
}

/** Project a run summary down to the compact card embedded on a thread turn. */
export function turnRunCard(
  summary: ControlRunSummary,
  delegatedChildRunIds: readonly string[] = [],
): ControlTurnRunCard {
  return ControlTurnRunCard.parse({
    state: summary.state,
    mode: summary.mode,
    strategy: summary.strategy ?? null,
    n: summary.n,
    result: summary.result,
    outcomeFacts: summary.outcomeFacts,
    spendUsd: summary.spendUsd ?? null,
    outputReadyState: summary.outputReadyState,
    waitingOnUser: summary.waitingOnUser,
    asyncQuestionsOnly: summary.asyncQuestionsOnly,
    finishedAt: summary.finishedAt ?? null,
    delegation: summary.delegation,
    delegatedChildRunIds,
  });
}

export async function projectTurnRunCards(
  turns: readonly { run_id?: string | null }[],
  runs: readonly DaemonRunRecord[],
  summarize: (record: DaemonRunRecord) => ControlRunSummary | Promise<ControlRunSummary>,
  active: () => boolean = () => true,
): Promise<Map<string, ControlTurnRunCard>> {
  const byRun = new Map(runs.map((run) => [run.runId ?? run.id, run]));
  const cards = new Map<string, ControlTurnRunCard>();
  for (const turn of turns) {
    if (!active()) break;
    const runId = turn.run_id ?? null;
    const record = runId ? byRun.get(runId) : undefined;
    if (runId && record && !cards.has(runId)) {
      cards.set(runId, turnRunCard(await summarize(record), delegatedChildRunIds(runId, runs)));
    }
  }
  return cards;
}

/** Read the already persisted turn, never the resource store or source path.
 * Return a whole list or omit it; missing/malformed facts are not zero. */
function turnAttachments(raw: unknown): ControlThreadAttachments | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: ControlThreadAttachments = [];
  let bytes = 2;
  const entry = ControlThreadAttachments.element;
  for (const stored of raw) {
    if (!stored || typeof stored !== "object") return undefined;
    const { kind, mime, name, size_bytes: sizeBytes } = stored as Record<string, unknown>;
    if (typeof mime !== "string" || mime.length > THREAD_HISTORY_METADATA_BYTES) return undefined;
    const safeName =
      typeof name === "string" && name.length <= THREAD_HISTORY_METADATA_BYTES
        ? (entry.shape.name.safeParse(name).data ?? "")
        : "";
    const parsed = entry.safeParse({ kind, mime, name: safeName, sizeBytes });
    if (!parsed.success) return undefined;
    bytes += Buffer.byteLength(JSON.stringify(parsed.data)) + (entries.length ? 1 : 0);
    if (bytes > THREAD_HISTORY_METADATA_BYTES) return undefined;
    entries.push(parsed.data);
  }
  return entries;
}

export function projectTurn(
  raw: unknown,
  cards: Map<string, ControlTurnRunCard>,
  includeAttachments = false,
): ControlThreadTurn {
  const t = raw as Record<string, unknown>;
  const runId = (t["run_id"] as string | null) ?? null;
  const attachments = includeAttachments ? turnAttachments(t["attachments"]) : undefined;
  const enqueueError = t["enqueue_error"] as
    | {
        message?: unknown;
        code?: unknown;
        retryable?: unknown;
        required_actions?: unknown;
        context?: unknown;
        failed_at?: unknown;
      }
    | null
    | undefined;
  const continuity = t["continuity"] as
    | {
        kind?: unknown;
        packet_turns?: unknown;
        summarized?: unknown;
        lane_switched_from?: { harness_id?: unknown; profile_id?: unknown } | null;
        degraded?: unknown;
      }
    | null
    | undefined;
  return ControlThreadTurn.parse({
    id: t["id"],
    threadId: t["thread_id"],
    runId,
    parentRunId: t["parent_run_id"] ?? null,
    answersPlanRunId: t["answers_plan_run_id"] ?? null,
    planRunId: t["plan_run_id"] ?? null,
    // INV-081 provenance (QA-046): the durable turn records the frozen plan's
    // SHA-256 and whether the operator implemented over open questions, but the
    // projection historically dropped both. Project them so a reviewer can prove
    // which plan bytes ran and see a true "Implement anyway" override survive reload.
    planHash: typeof t["plan_hash"] === "string" ? t["plan_hash"] : null,
    planReadinessOverridden: t["plan_readiness_overridden"] === true,
    kind: t["kind"] ?? "followup",
    prompt: t["prompt"] ?? "",
    ...(attachments === undefined ? {} : { attachments }),
    // Embedded run card so the chat renders the whole conversation (state +
    // honest outcome) from this one response — no N+1 run-detail fetch per turn.
    run: runId ? (cards.get(runId) ?? null) : null,
    // A runless turn's refusal (trust gate / preflight) rides the projection so
    // the chat shows WHY there is no run instead of an eternally-empty bubble.
    enqueueError:
      !runId && enqueueError && typeof enqueueError === "object"
        ? {
            message: String(enqueueError.message ?? ""),
            code: typeof enqueueError.code === "string" ? enqueueError.code : null,
            // Legacy records (pre-retryable) default to true — they came from
            // the runner-hook path, where a job exists to replay.
            retryable: enqueueError.retryable !== false,
            requiredActions: Array.isArray(enqueueError.required_actions)
              ? enqueueError.required_actions
              : [],
            context:
              enqueueError.context &&
              typeof enqueueError.context === "object" &&
              !Array.isArray(enqueueError.context)
                ? enqueueError.context
                : {},
            failedAt: String(enqueueError.failed_at ?? ""),
          }
        : null,
    // Continuity disclosure (INV-137): snake_case persisted record -> camelCase
    // DTO so every surface renders the one-line "continued with thread context"
    // label without re-deriving it from raw events.
    continuity:
      continuity && typeof continuity === "object" && typeof continuity.kind === "string"
        ? {
            kind: continuity.kind,
            packetTurns: typeof continuity.packet_turns === "number" ? continuity.packet_turns : 0,
            summarized: continuity.summarized === true,
            laneSwitchedFrom:
              continuity.lane_switched_from &&
              typeof continuity.lane_switched_from === "object" &&
              typeof continuity.lane_switched_from.harness_id === "string"
                ? {
                    harness: continuity.lane_switched_from.harness_id,
                    profileId:
                      typeof continuity.lane_switched_from.profile_id === "string"
                        ? continuity.lane_switched_from.profile_id
                        : null,
                  }
                : null,
            ...(continuity.degraded === true ? { degraded: true } : {}),
          }
        : null,
    createdAt: t["created_at"],
  });
}
