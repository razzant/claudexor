import type {
  CancelReasonCode,
  CommandListQuery,
  RunTimeLimitRequest,
  RunDeadlineSetRequest,
  RunDeadlineSnapshot,
  RunTimeLimitSnapshot,
  DeferredMessageCall,
  DeferredMessageReceipt,
  DeferredMessageDetail,
  DeferredMessageProjection,
  DeferredMessageStopReport,
} from "@claudexor/schema";
import { delegatedParentOf, TaskContract } from "@claudexor/schema";
import type { EffortHint, ProcessingPreference, PromptCacheTtl } from "@claudexor/schema";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export interface DaemonRunRecord {
  promptPreview?: string;
  id: string;
  state: string;
  runId?: string;
  taskId?: string;
  runDir?: string;
  error?: string;
  errorCode?: string;
  errorStatus?: number;
  errorRetryable?: boolean;
  errorRequiredActions?: string[];
  errorContext?: Record<string, unknown>;
  params?: unknown;
  createdAt?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface DaemonFacadeClient {
  health?(): Promise<unknown>;
  enqueue(
    params: unknown,
    options?: {
      idempotencyKey?: string;
      clientId?: string;
      idempotencyRequest?: unknown;
      operation?: string;
      /** The start claim the acceptance must consume (razzant/ouroboros#5147). */
      startClaim?: string;
    },
  ): Promise<{ id: string; state: string; reused?: boolean }>;
  findAccepted?(
    params: unknown,
    options: {
      idempotencyKey: string;
      clientId?: string;
      operation?: string;
      idempotencyRequest?: unknown;
      startClaim?: string;
    },
  ): Promise<DaemonRunRecord | null>;
  status(id: string): Promise<DaemonRunRecord>;
  /** Required addressed selection before projection. */
  list(query: CommandListQuery): Promise<DaemonRunRecord[]>;
  cancel(id: string, reasonCode?: CancelReasonCode): Promise<unknown>;
  runTimeLimit?(id: string, request: RunTimeLimitRequest): Promise<RunTimeLimitSnapshot>;
  /** run-deadline/1 read, read-only projection (`peek`: no transition), or set
   * (absent on an engine without the capability). */
  runDeadline?(
    id: string,
    request: { action: "read" | "peek" } | ({ action: "set" } & RunDeadlineSetRequest),
  ): Promise<RunDeadlineSnapshot>;
  fenceDelegationParent?(runId: string): Promise<unknown>;
  deferredMessage?(input: DeferredMessageCall): Promise<DeferredMessageReceipt>;
  deferredMessageRead?(draftId: string): Promise<DeferredMessageDetail | null>;
  deferredMessageProjection?(predecessorId: string): Promise<DeferredMessageProjection | null>;
  /** Hold the predecessor's waiting draft for a public Stop and report the slot. */
  deferredMessageStop?(predecessorId: string): Promise<DeferredMessageStopReport>;
}

export interface ControlOperatorDecisionRecord {
  action: "accept_risk" | "override_needs_human";
  findingIds: string[];
  acceptedRisks: string[];
  patchSha256: string;
  decidedAt: string;
}

export function paramsRecord(record: Pick<DaemonRunRecord, "params">): Record<string, unknown> {
  return record.params && typeof record.params === "object" && !Array.isArray(record.params)
    ? (record.params as Record<string, unknown>)
    : {};
}

/** Persisted Delegate-only descendant graph; ordinary parentRunId is ignored.
 * Unlike the addressed direct-child read, the cancellation cascade this feeds
 * is deliberately UNCAPPED: every live descendant must be reachable. */
export function delegatedDescendantsFromRecords(
  parentRunId: string,
  runs: readonly DaemonRunRecord[],
): DaemonRunRecord[] {
  const children = new Map<string, DaemonRunRecord[]>();
  for (const run of runs) {
    const parent = delegatedParentOf(run.params);
    if (parent === null) continue;
    const rows = children.get(parent) ?? [];
    rows.push(run);
    children.set(parent, rows);
  }
  const out: DaemonRunRecord[] = [];
  const seen = new Set<string>([parentRunId]);
  const queue = [parentRunId];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of children.get(parent) ?? []) {
      const childRunId = child.runId ?? child.id;
      if (seen.has(childRunId)) continue;
      seen.add(childRunId);
      out.push(child);
      queue.push(childRunId);
    }
  }
  return out;
}

/** QA-035: read the model/effort the engine froze into the source run's
 * TaskContract (a `continueFrom` successor also reads a family lane's effort
 * here). Exact Retry injects these as the immutable route so a settings
 * change between runs cannot silently re-resolve the model or drop the effort.
 * The efforts are replayed as the WHOLE per-lane map (not a single primary-lane
 * scalar) so a non-primary lane keeps its own frozen effort. A missing/old/
 * unreadable contract yields nothing — retry then behaves exactly as before. */
export function readFrozenRouting(source: Pick<DaemonRunRecord, "runDir">): {
  models?: Record<string, string>;
  efforts?: Record<string, EffortHint>;
  processingPreference?: ProcessingPreference;
  promptCacheTtl?: PromptCacheTtl;
} {
  if (!source.runDir) return {};
  let contract: TaskContract;
  try {
    contract = TaskContract.parse(
      parseYaml(readFileSync(join(source.runDir, "context", "task.yaml"), "utf8")),
    );
  } catch {
    return {};
  }
  const models =
    Object.keys(contract.routing_models).length > 0 ? contract.routing_models : undefined;
  const efforts =
    Object.keys(contract.routing_efforts).length > 0
      ? (contract.routing_efforts as Record<string, EffortHint>)
      : undefined;
  return {
    ...(models ? { models } : {}),
    ...(efforts ? { efforts } : {}),
    ...(contract.processing_preference !== undefined
      ? { processingPreference: contract.processing_preference }
      : {}),
    ...(contract.prompt_cache_ttl !== undefined
      ? { promptCacheTtl: contract.prompt_cache_ttl }
      : {}),
  };
}
