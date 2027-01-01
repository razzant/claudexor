import { createHash } from "node:crypto";
import {
  TaskGroupCursor,
  TaskGroupRunsInput,
  directDelegatedChildrenFromRecords,
  type CommandListQuery,
  type RunObservationRecord,
  type TaskGroupPage,
} from "@claudexor/schema";
import { parseCommandListQuery } from "../command-list-select.js";
import { publicJobRecord, type JobRecord } from "../job-record.js";
import type { CommandQueries, TaskGroupPageQuery } from "../store-contracts.js";
import type { BlobFiles } from "./blob-files.js";
import {
  commandRow,
  commandSummary,
  hydrateCommand,
  type MaintenanceCommandSummary,
} from "./command-rows.js";
import type { EngineStore } from "./store.js";
import { servedGenerations, SERVED_PIDS_SQL } from "./generations.js";
import { StoreError } from "./errors.js";

type SummaryRow = {
  id: string;
  pid: number;
  run_id: string | null;
  created_at: string;
  summary: Uint8Array;
};
const COLUMNS = "c.id,c.pid,c.run_id,c.created_at,c.summary";
// Only interrupted rows can represent a failed publication. Extract just the
// code in SQLite, without loading diagnostics or the command summary into JS.
const INTERRUPTION_CODE = `CASE WHEN c.state='interrupted' AND json_valid(CAST(c.error AS TEXT))
  THEN json_extract(CAST(c.error AS TEXT),'$.errorCode') END`;

/** Exact resource custody, distinct from the existence of a historical receipt. */
export interface ModelResourceQueries {
  expiredResponses(now: string): string[];
  nextResponseExpiry(): string | null;
  retainsResourceBytes(resourceId: string, now: string): boolean;
  hasTerminalResourceReceipt(resourceId: string): boolean;
  responsesForResource(resourceId: string): JobRecord[];
}

export const MODEL_RETAINS_RESOURCE_SQL = `SELECT (
  EXISTS(SELECT 1 FROM command INDEXED BY command_request_resource WHERE request_resource_id = ?1
    AND kind = 'model' AND live = 1 AND state IN ('queued','running'))
  OR EXISTS(SELECT 1 FROM command INDEXED BY command_response_resource WHERE response_resource_id = ?1
    AND kind = 'model' AND live = 1 AND response_state = 'ready' AND response_expires_at > ?2)) AS owned`;

export const MODEL_TERMINAL_RESOURCE_SQL = `SELECT (
  EXISTS(SELECT 1 FROM command INDEXED BY command_request_resource WHERE request_resource_id = ?1
    AND kind = 'model' AND live = 1 AND state NOT IN ('queued','running'))
  OR EXISTS(SELECT 1 FROM command INDEXED BY command_response_resource WHERE response_resource_id = ?1
    AND kind = 'model' AND live = 1 AND state NOT IN ('queued','running'))) AS bound`;

/** Every collection selects compact rows through an address or keyset page.
 * Only id/turn detail and getByRunId hydrate the selected full record. */
export class SqlCommandQueries implements CommandQueries, ModelResourceQueries {
  constructor(
    private readonly store: EngineStore,
    private readonly blobs: BlobFiles,
  ) {}

  taskGroupPage(input: TaskGroupPageQuery): TaskGroupPage {
    TaskGroupRunsInput.parse({
      taskGroupId: input.taskGroupId,
      limit: input.limit,
      ...(input.state === null ? {} : { state: input.state }),
      expectedStoreId: input.storeId,
    });
    if (input.cursor !== null) {
      const cursor = TaskGroupCursor.safeParse(input.cursor);
      if (!cursor.success)
        throw new StoreError(
          "invalid_task_group_cursor",
          400,
          false,
          "malformed task group cursor",
        );
      if (cursor.data.storeId !== input.storeId)
        throw new StoreError(
          "store_mismatch",
          409,
          false,
          "task group cursor belongs to another store",
        );
      if (
        cursor.data.taskGroupId.toLowerCase() !== input.taskGroupId.toLowerCase() ||
        cursor.data.state !== input.state
      )
        throw new StoreError(
          "stale_cursor",
          409,
          false,
          "task group cursor belongs to another group or filter",
        );
    }
    const generations = servedGenerations(this.store);
    if (!generations.some((p) => p.name === "global"))
      throw new StoreError(
        "task_group_runs_unavailable",
        503,
        false,
        "current served registry is unavailable",
      );
    const identities = [
      ...new Map(generations.map((p) => [p.pid, [p.name, p.epoch]])).values(),
    ].sort((a, b) =>
      a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : a[1]! > b[1]! ? 1 : 0,
    );
    const viewToken = createHash("sha256")
      // Domain 2: membership became case-insensitive, so earlier cursors restart.
      .update(JSON.stringify(["claudexor.task-group-view", 2, identities]))
      .digest("base64url");
    if (input.cursor && input.cursor.viewToken !== viewToken)
      throw new StoreError(
        "stale_cursor",
        409,
        false,
        "served task group generations changed; read a fresh page",
      );
    // Membership is canonical; accepted params keep the caller's spelling.
    const bindings: Array<string | number> = [input.taskGroupId.toLowerCase()];
    let state = input.state === null ? "" : " AND c.state=?";
    if (input.state !== null) bindings.push(input.state);
    if (input.state === "interrupted")
      state += ` AND ${INTERRUPTION_CODE} IS NOT 'terminal_recovery_required'`;
    const keyset = input.cursor ? " AND (c.created_at,c.id) < (?,?)" : "";
    if (input.cursor) bindings.push(input.cursor.last.createdAt, input.cursor.last.id);
    bindings.push(input.limit + 1);
    const records = this.store
      .prepare(
        `SELECT c.id AS jobId,c.run_id AS runId,
      p.name AS partition,p.epoch,c.state,c.created_at AS createdAt,c.task_group_id AS taskGroupId
      FROM command c JOIN partition p ON p.id=c.pid WHERE c.live=1 AND c.kind='product'
      AND c.task_group_id=?${state}
      AND c.pid IN (${SERVED_PIDS_SQL})${keyset}
      ORDER BY c.created_at DESC,c.id DESC LIMIT ?`,
      )
      .all(...bindings) as RunObservationRecord[];
    return { records, hasMore: records.length > input.limit, viewToken };
  }

  /** One addressed selection of live product scalars, with no summary or body
   * decoding. Lifecycle validation belongs to the per-target snapshot boundary. */
  observationRecords(ids: readonly string[]): RunObservationRecord[] {
    if (ids.length === 0) return [];
    return this.store
      .prepare(
        `SELECT c.id AS jobId,c.run_id AS runId,p.name AS partition,p.epoch,
          c.state,${INTERRUPTION_CODE} AS errorCode,c.created_at AS createdAt
        FROM command c JOIN partition p ON p.id=c.pid
        WHERE c.live=1 AND c.kind='product' AND
          (c.id IN (SELECT value FROM json_each(?1)) OR c.run_id IN (SELECT value FROM json_each(?1)))`,
      )
      .all(JSON.stringify([...new Set(ids)])) as RunObservationRecord[];
  }

  getByRunId(runId: string): JobRecord | undefined {
    const row = this.rows("c.run_id = ?", [runId])[0];
    return row ? this.detail(row.id) : undefined;
  }

  select(query: CommandListQuery): JobRecord[] {
    return this.selectRows(parseCommandListQuery(query), false);
  }

  publicList(query: CommandListQuery): JobRecord[] {
    return this.selectRows(parseCommandListQuery(query), true).map(publicJobRecord);
  }

  active(): JobRecord[] {
    return this.rows("c.state IN ('queued','running')", []).map(commandSummary);
  }

  count(): number {
    return Number(
      (this.store.prepare("SELECT count(*) AS n FROM command").get() as { n: number }).n,
    );
  }

  /** Newest retained operations for this harness, without params/result bodies. */
  maintenanceForHarness(harness: string): MaintenanceCommandSummary[] {
    return (
      this.store
        .prepare(
          `SELECT summary FROM command INDEXED BY command_maintenance_harness
      WHERE live=1 AND kind='maintenance' AND json_extract(CAST(summary AS TEXT),'$.params.harness')=?
      ORDER BY created_at DESC,rowid DESC`,
        )
        .all(harness) as Array<{ summary: Uint8Array }>
    ).map((row) => {
      const record = commandSummary(row);
      return {
        id: record.id,
        state: record.state,
        createdAt: record.createdAt,
        startedAt: record.startedAt,
        finishedAt: record.finishedAt,
        harness,
        evidence: record.result as MaintenanceCommandSummary["evidence"],
      };
    });
  }

  expiredResponses(now: string): string[] {
    return (
      this.store
        .prepare(
          `SELECT id FROM command INDEXED BY command_expiry
      WHERE kind='model' AND live=1 AND response_state='ready' AND response_expires_at <= ?
        AND state NOT IN ('queued','running') ORDER BY response_expires_at,id`,
        )
        .all(now) as Array<{ id: string }>
    ).map((row) => row.id);
  }

  nextResponseExpiry(): string | null {
    const row = this.store
      .prepare(
        `SELECT response_expires_at FROM command INDEXED BY command_expiry
      WHERE kind='model' AND live=1 AND response_state='ready' AND response_expires_at IS NOT NULL
      ORDER BY response_expires_at LIMIT 1`,
      )
      .get() as { response_expires_at: string } | undefined;
    return row?.response_expires_at ?? null;
  }

  retainsResourceBytes(resourceId: string, now: string): boolean {
    return (
      Number(
        (this.store.prepare(MODEL_RETAINS_RESOURCE_SQL).get(resourceId, now) as { owned: number })
          .owned,
      ) === 1
    );
  }

  hasTerminalResourceReceipt(resourceId: string): boolean {
    return (
      Number(
        (this.store.prepare(MODEL_TERMINAL_RESOURCE_SQL).get(resourceId) as { bound: number })
          .bound,
      ) === 1
    );
  }

  /** Address only this resource's receipts, including persisted expiry after cleanup failed. */
  responsesForResource(resourceId: string): JobRecord[] {
    const rows = this.store
      .prepare(
        `SELECT id FROM command INDEXED BY command_response_resource
      WHERE response_resource_id=? AND kind='model' AND live=1 AND state NOT IN ('queued','running')`,
      )
      .all(resourceId) as Array<{ id: string }>;
    return rows.map((row) => this.detail(row.id));
  }

  private detail(id: string): JobRecord {
    const row = commandRow(this.store, id);
    if (!row) throw new Error(`no such job: ${id}`);
    return hydrateCommand(row, this.blobs);
  }

  private selectRows(query: CommandListQuery, product: boolean): JobRecord[] {
    if ("id" in query) {
      const row = this.rows("(c.id = ? OR c.run_id = ?)", [query.id, query.id], product)[0];
      return row ? [this.detail(row.id)] : [];
    }
    if ("turnId" in query) {
      const row = this.rows(
        "c.turn_id = ?",
        [query.turnId],
        product,
        "c.created_at DESC,c.rowid DESC LIMIT 1",
      )[0];
      return row ? [this.detail(row.id)] : [];
    }
    if ("page" in query) {
      const { cursor, state, limit } = query.page;
      const where = ["1=1"];
      const args: Array<string | number> = [];
      if (state !== null) {
        where.push("c.state = ?");
        args.push(state);
      }
      if (cursor) {
        where.push("(c.created_at,c.id) < (?,?)");
        args.push(cursor.createdAt, cursor.id);
      }
      args.push(limit + 1);
      return this.rows(
        where.join(" AND "),
        args,
        product,
        "c.created_at DESC,c.id DESC LIMIT ?",
      ).map(commandSummary);
    }
    if ("ids" in query)
      return this.rows(
        "(c.id IN (SELECT value FROM json_each(?)) OR c.run_id IN (SELECT value FROM json_each(?)))",
        [JSON.stringify(query.ids), JSON.stringify(query.ids)],
        product,
      ).map(commandSummary);
    if ("delegatedFromRunId" in query)
      return directDelegatedChildrenFromRecords(
        query.delegatedFromRunId,
        this.rows("c.delegated_from = ?", [query.delegatedFromRunId], product).map(commandSummary),
      );
    if ("continuationChainOf" in query) {
      const seed = this.rows(
        "(c.id = ? OR c.run_id = ?)",
        [query.continuationChainOf, query.continuationChainOf],
        product,
      )[0];
      if (!seed) return [];
      const visited = new Map([[seed.id, seed]]);
      const pending = [seed];
      for (let i = 0; i < pending.length; i++) {
        const parent = pending[i]!;
        for (const child of this.rows(
          "c.continue_from IN (?,?)",
          [parent.id, parent.run_id ?? parent.id],
          product,
        )) {
          if (visited.has(child.id)) continue;
          visited.set(child.id, child);
          pending.push(child);
        }
      }
      return this.byIds([...visited.keys()], product).map(commandSummary);
    }
    if ("delegatedDescendantsOf" in query) {
      const queue = [query.delegatedDescendantsOf];
      const seen = new Set(queue);
      const out: JobRecord[] = [];
      for (let i = 0; i < queue.length; i++)
        for (const child of this.rows("c.delegated_from = ?", [queue[i]!], product)) {
          const id = child.run_id ?? child.id;
          if (seen.has(id)) continue;
          seen.add(id);
          queue.push(id);
          out.push(commandSummary(child));
        }
      return out;
    }
    if ("threadId" in query || "threadIds" in query) {
      const threadIds = "threadId" in query ? [query.threadId] : query.threadIds;
      const active = "activeOnly" in query && query.activeOnly === true;
      const members = this.rows(
        `c.thread_id IN (SELECT value FROM json_each(?))${active ? " AND c.state IN ('queued','running')" : ""}`,
        [JSON.stringify(threadIds)],
        product,
      );
      if (active || members.length === 0) return members.map(commandSummary);
      const children = this.rows(
        "c.delegated_from IN (SELECT value FROM json_each(?))",
        [JSON.stringify(members.map((row) => row.run_id ?? row.id))],
        product,
      );
      return this.byIds([...new Set([...members, ...children].map((row) => row.id))], product).map(
        commandSummary,
      );
    }
    return this.rows("c.state IN ('queued','running')", [], product).map(commandSummary);
  }

  private byIds(ids: string[], product: boolean): SummaryRow[] {
    return this.rows("c.id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)], product);
  }

  private rows(
    where: string,
    args: Array<string | number>,
    product = false,
    order?: string,
  ): SummaryRow[] {
    // Legacy enumeration is global then registry-created projects, each in
    // first command insertion order. Joins occur only for the addressed set;
    // public pages use their separate createdAt/id index order without joins.
    const joins = order
      ? ""
      : ` JOIN partition p ON p.id=c.pid
      LEFT JOIN project pr ON pr.current_pid=c.pid AND pr.status='active'`;
    const ordering = order ?? "(p.name='global') DESC,pr.created_at,pr.rowid,c.rowid";
    return this.store
      .prepare(
        `SELECT ${COLUMNS} FROM command c${joins}
      WHERE c.live=1${product ? " AND c.kind='product'" : ""} AND ${where} ORDER BY ${ordering}`,
      )
      .all(...args) as SummaryRow[];
  }
}
