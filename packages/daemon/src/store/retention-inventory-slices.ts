import { Session, Thread, ThreadTurn } from "@claudexor/schema";
import { decodeBody } from "./thread-rows.js";
import {
  runCommandInventoryPhase,
  type InventoryCommandRecord,
  type InventoryCommandSink,
  type InventorySqlReader,
  type InventoryUncertainOwner,
  type ParsedDependencies,
  type RetentionInventoryMemo,
  type UnsettledDeliveryHold,
} from "./retention-inventory-commands.js";

export {
  createRetentionInventoryMemo,
  evaluateInventoryCommandRow,
  INVENTORY_COMMAND_COLUMNS,
  INVENTORY_LIVE_DELIVERY_SQL,
  INVENTORY_LIVE_PRODUCT_FIRST_SQL,
  INVENTORY_LIVE_PRODUCT_NEXT_SQL,
  INVENTORY_NONLIVE_PARTITION_SQL,
  type InventoryCommandRecord,
  type InventoryCommandRow,
  type InventorySqlReader,
  type InventoryUncertainOwner,
  type ParsedDependencies,
  type RetentionInventoryMemo,
  type UnsettledDeliveryHold,
} from "./retention-inventory-commands.js";

const RetainedTurn = ThreadTurn.omit({ prompt: true });
/** One worker step for retention: a thread purge or an export waits behind at most this. */
export const SLICE_BUDGET_MS = 50;
const INTERACTION_PAGE_LIMIT = 250;
const THREAD_PAGE_LIMIT = 100;
const SESSION_PAGE_LIMIT = 250;
const TURN_PAGE_LIMIT = 250;
const DEFERRED_PAGE_LIMIT = 100;

export const INVENTORY_INTERACTIONS_PAGE_SQL = `SELECT pid,run_id,rowid AS retention_rowid
  FROM interaction INDEXED BY interaction_partition_pending
  WHERE state='pending' AND (pid,run_id,rowid)>(?1,?2,?3)
  ORDER BY pid,run_id,rowid LIMIT ?4`;

export const INVENTORY_SESSIONS_PAGE_SQL = `SELECT insertion_ordinal,id,pid,thread_id,harness_id,body
  FROM session INDEXED BY session_order
  WHERE thread_id=?1 AND (insertion_ordinal,id)>(?2,?3)
  ORDER BY insertion_ordinal,id LIMIT ?4`;

export const INVENTORY_TURNS_PAGE_SQL = `SELECT ordinal,id,pid,thread_id,body
  FROM turn INDEXED BY turn_thread
  WHERE thread_id=?1 AND ordinal>?2
  ORDER BY ordinal LIMIT ?3`;

export interface PendingThreadCursor {
  id: string;
  pid: number;
  afterSessionOrdinal: number;
  afterSessionId: string;
  sessionsDone: boolean;
  afterTurnOrdinal: number;
}

export type RetentionInventoryCursor =
  | {
      phase: "interactions";
      afterPid: number;
      afterRunId: string;
      afterRowid: number;
    }
  | {
      phase: "threads";
      afterThreadRowid: number;
      pendingThread?: PendingThreadCursor;
    }
  | { phase: "deferred"; afterRowid: number }
  | { phase: "commands_live_product"; before: [string, string] | null }
  | {
      phase: "commands_live_delivery";
      stateIndex: number;
      afterPid: number;
      afterRowid: number;
    }
  | {
      phase: "commands_nonlive_partitions";
      pids: number[];
      pidIndex: number;
      afterRowid: number;
    };

export interface RetentionInventorySliceInput {
  storeId: string | null;
  blobsDir: string;
  retainedPids: number[];
  quarantinedPids: number[];
  ignoreThreadIds: string[];
  cursor: RetentionInventoryCursor;
}

export interface RetentionInventorySliceResult {
  nextCursor: RetentionInventoryCursor | null;
  laneThreadIds: string[];
  roots: string[];
  referencedRunIds: string[];
  /** Named only as what a finished run went on from. */
  endedReferences: string[];
  links: Array<[string, string]>;
  nativeSessions: Array<[string, string[]]>;
  aliases: Array<[string, string]>;
  records: InventoryCommandRecord[];
  activeCommandIds: string[];
  nativeRunDirs: string[];
  nativeWatchRunDirs: string[];
  uncertainOwners: InventoryUncertainOwner[];
  unsettledDeliveries: UnsettledDeliveryHold[];
  parsedParams: Array<[string, ParsedDependencies]>;
}

function emptySliceResult(): RetentionInventorySliceResult {
  return {
    nextCursor: null,
    laneThreadIds: [],
    roots: [],
    referencedRunIds: [],
    endedReferences: [],
    links: [],
    nativeSessions: [],
    aliases: [],
    records: [],
    activeCommandIds: [],
    nativeRunDirs: [],
    nativeWatchRunDirs: [],
    uncertainOwners: [],
    unsettledDeliveries: [],
    parsedParams: [],
  };
}

/** Execute one bounded autocommit slice (<= ~50ms), finishing every SQL statement before FS work. */
export function runRetentionInventorySlice(
  sql: InventorySqlReader,
  input: RetentionInventorySliceInput,
  memo: RetentionInventoryMemo,
): RetentionInventorySliceResult {
  const started = performance.now();
  if (input.storeId !== null) {
    const identity = sql.prepare("SELECT value FROM meta WHERE key='store_id'").get() as
      { value: string } | undefined;
    if ((identity?.value ?? null) !== input.storeId) {
      throw new Error("the maintenance snapshot does not read this engine store");
    }
  }

  const retainedSet = new Set(input.retainedPids);
  const quarantinedSet = new Set(input.quarantinedPids);
  const retained = (pid: number) => retainedSet.has(pid);
  const ignoredThreads = new Set(input.ignoreThreadIds);
  const out = emptySliceResult();
  const refs = new Set<string>();
  const endedRefs = new Set<string>();
  const lanes = new Set<string>();
  const roots = new Set<string>();
  const sessions = new Map<string, Set<string>>();
  const active = new Set<string>();
  const nativeDirs = new Set<string>();
  const watchDirs = new Set<string>();

  const sink: InventoryCommandSink = {
    addReference: (id, ended) => {
      if (id) (ended ? endedRefs : refs).add(id);
    },
    addLink: (id, source) => {
      out.links.push([id, source]);
    },
    addAlias: (id, runId) => {
      out.aliases.push([id, runId]);
    },
    addRecord: (entry) => {
      out.records.push(entry);
    },
    setActive: (id, isActive) => {
      if (isActive) active.add(id);
    },
    setUncertain: (_id, entry) => {
      if (entry) out.uncertainOwners.push(entry);
    },
    addNativeRunDir: (dir, watch) => {
      nativeDirs.add(dir);
      if (watch) watchDirs.add(dir);
    },
    addUnsettledDelivery: (hold) => {
      out.unsettledDeliveries.push(hold);
    },
    addParsedParams: (sha, parsed) => {
      out.parsedParams.push([sha, parsed]);
    },
  };

  const cursor = input.cursor;
  if (cursor.phase === "interactions") {
    const rows = sql
      .prepare(INVENTORY_INTERACTIONS_PAGE_SQL)
      .all(
        cursor.afterPid,
        cursor.afterRunId,
        cursor.afterRowid,
        INTERACTION_PAGE_LIMIT,
      ) as unknown as Array<{
      pid: number;
      run_id: string;
      retention_rowid: number | bigint;
    }>;
    for (const row of rows) {
      if (retained(row.pid)) refs.add(row.run_id);
    }
    if (rows.length < INTERACTION_PAGE_LIMIT) {
      out.nextCursor = { phase: "threads", afterThreadRowid: 0 };
    } else {
      const last = rows[rows.length - 1]!;
      out.nextCursor = {
        phase: "interactions",
        afterPid: last.pid,
        afterRunId: last.run_id,
        afterRowid: Number(last.retention_rowid),
      };
    }
  } else if (cursor.phase === "threads") {
    const readSessionsPage = (
      threadId: string,
      afterOrdinal: number,
      afterId: string,
    ): { ordinal: number; id: string } | null => {
      const sessionRows = sql
        .prepare(INVENTORY_SESSIONS_PAGE_SQL)
        .all(threadId, afterOrdinal, afterId, SESSION_PAGE_LIMIT) as unknown as Array<{
        insertion_ordinal: number | bigint;
        id: string;
        pid: number;
        thread_id: string;
        harness_id: string;
        body: Uint8Array;
      }>;
      let lastOrdinal = afterOrdinal;
      let lastId = afterId;
      for (const sessionRow of sessionRows) {
        lastOrdinal = Number(sessionRow.insertion_ordinal);
        lastId = sessionRow.id;
        if (!retained(sessionRow.pid)) continue;
        let session: Session;
        try {
          session = Session.parse(decodeBody(sessionRow));
        } catch (error) {
          throw new Error(
            `retention session ${sessionRow.id} in partition ${sessionRow.pid}: ${String(error)}`,
            { cause: error },
          );
        }
        if (
          session.thread_id !== threadId ||
          session.harness_id !== sessionRow.harness_id ||
          session.id !== sessionRow.id
        ) {
          throw new Error(
            `session ${sessionRow.id} in partition ${sessionRow.pid}: retention owner disagrees`,
          );
        }
        if (session.native_session_id) {
          let ids = sessions.get(session.harness_id);
          if (!ids) sessions.set(session.harness_id, (ids = new Set()));
          ids.add(session.native_session_id);
        }
      }
      return sessionRows.length === SESSION_PAGE_LIMIT
        ? { ordinal: lastOrdinal, id: lastId }
        : null;
    };

    const readTurnsPage = (threadId: string, afterTurnOrdinal: number): number | null => {
      const turnRows = sql
        .prepare(INVENTORY_TURNS_PAGE_SQL)
        .all(threadId, afterTurnOrdinal, TURN_PAGE_LIMIT) as unknown as Array<{
        ordinal: number | bigint;
        id: string;
        pid: number;
        thread_id: string;
        body: Uint8Array;
      }>;
      let lastOrdinal = afterTurnOrdinal;
      for (const turnRow of turnRows) {
        lastOrdinal = Number(turnRow.ordinal);
        if (!retained(turnRow.pid)) continue;
        let turn: ReturnType<typeof RetainedTurn.parse>;
        try {
          turn = RetainedTurn.parse(decodeBody(turnRow));
        } catch (error) {
          throw new Error(
            `retention turn ${turnRow.id} in partition ${turnRow.pid}: ${String(error)}`,
            { cause: error },
          );
        }
        if (turn.thread_id !== threadId || turn.id !== turnRow.id) {
          throw new Error(
            `turn ${turnRow.id} in partition ${turnRow.pid}: retention owner disagrees`,
          );
        }
        for (const runId of [
          turn.run_id,
          turn.parent_run_id,
          turn.answers_plan_run_id,
          turn.plan_run_id,
        ]) {
          if (runId) refs.add(runId);
        }
      }
      return turnRows.length === TURN_PAGE_LIMIT ? lastOrdinal : null;
    };

    const advanceThreadChildren = (state: PendingThreadCursor): PendingThreadCursor | undefined => {
      let current = state;
      if (!current.sessionsDone) {
        const moreSessions = readSessionsPage(
          current.id,
          current.afterSessionOrdinal,
          current.afterSessionId,
        );
        if (moreSessions !== null) {
          return {
            ...current,
            afterSessionOrdinal: moreSessions.ordinal,
            afterSessionId: moreSessions.id,
          };
        }
        current = { ...current, sessionsDone: true };
        if (performance.now() - started >= SLICE_BUDGET_MS) return current;
      }
      const moreTurns = readTurnsPage(current.id, current.afterTurnOrdinal);
      return moreTurns !== null ? { ...current, afterTurnOrdinal: moreTurns } : undefined;
    };

    if (cursor.pendingThread) {
      const pendingThread = advanceThreadChildren(cursor.pendingThread);
      out.nextCursor = pendingThread
        ? { phase: "threads", afterThreadRowid: cursor.afterThreadRowid, pendingThread }
        : { phase: "threads", afterThreadRowid: cursor.afterThreadRowid };
    } else {
      const threadRows = sql
        .prepare(
          "SELECT rowid AS retention_rowid,id,pid,state,body FROM thread NOT INDEXED WHERE rowid>? ORDER BY rowid LIMIT ?",
        )
        .all(cursor.afterThreadRowid, THREAD_PAGE_LIMIT) as unknown as Array<{
        retention_rowid: number | bigint;
        id: string;
        pid: number;
        state: string;
        body: Uint8Array;
      }>;
      if (threadRows.length === 0) {
        out.nextCursor = { phase: "deferred", afterRowid: 0 };
      } else {
        let lastRowid = cursor.afterThreadRowid;
        let pendingThread: PendingThreadCursor | undefined;
        for (const row of threadRows) {
          lastRowid = Number(row.retention_rowid);
          if (row.state === "purged") {
            if (
              sql
                .prepare("SELECT 1 FROM effect_obligation WHERE kind='purge_fs' AND key=?")
                .get(row.id)
            ) {
              lanes.add(row.id);
            }
            continue;
          }
          // Quarantined partitions keep lane ownership without decoding potentially malformed bodies.
          if (quarantinedSet.has(row.pid)) {
            lanes.add(row.id);
            continue;
          }
          if (!retained(row.pid)) continue;
          let thread: Thread;
          try {
            thread = Thread.parse(decodeBody(row));
          } catch (error) {
            throw new Error(
              `retention thread ${row.id} in partition ${row.pid}: ${String(error)}`,
              { cause: error },
            );
          }
          if (thread.state !== row.state || thread.id !== row.id) {
            throw new Error(
              `thread ${row.id} in partition ${row.pid}: retention state or identity disagrees`,
            );
          }
          if (thread.repo) roots.add(thread.repo.root);
          lanes.add(thread.id);
          if (ignoredThreads.has(thread.id) && thread.state === "trashed") continue;
          for (const runId of thread.run_ids) if (runId) refs.add(runId);
          if (thread.head_run_id) refs.add(thread.head_run_id);

          pendingThread = advanceThreadChildren({
            id: thread.id,
            pid: row.pid,
            afterSessionOrdinal: -1,
            afterSessionId: "",
            sessionsDone: false,
            afterTurnOrdinal: -1,
          });
          if (pendingThread || performance.now() - started >= SLICE_BUDGET_MS) break;
        }
        out.nextCursor = pendingThread
          ? { phase: "threads", afterThreadRowid: lastRowid, pendingThread }
          : lastRowid === Number(threadRows[threadRows.length - 1]!.retention_rowid) &&
              threadRows.length < THREAD_PAGE_LIMIT
            ? { phase: "deferred", afterRowid: 0 }
            : { phase: "threads", afterThreadRowid: lastRowid };
      }
    }
  } else if (cursor.phase === "deferred") {
    const rows = sql
      .prepare(
        "SELECT rowid AS retention_rowid,id,pid,predecessor_job_id,successor_job_id,state FROM deferred_message NOT INDEXED WHERE rowid>? ORDER BY rowid LIMIT ?",
      )
      .all(cursor.afterRowid, DEFERRED_PAGE_LIMIT) as unknown as Array<{
      retention_rowid: number | bigint;
      id: string;
      pid: number;
      predecessor_job_id: string;
      successor_job_id: string | null;
      state: string;
    }>;
    for (const row of rows) {
      if (!retained(row.pid) || row.state === "cleared") continue;
      for (const id of [row.predecessor_job_id, row.successor_job_id]) {
        if (!id) continue;
        refs.add(id);
        const command = sql
          .prepare("SELECT run_id FROM command WHERE id=? AND pid=?")
          .get(id, row.pid) as { run_id: string | null } | undefined;
        if (command?.run_id) refs.add(command.run_id);
      }
    }
    out.nextCursor =
      rows.length < DEFERRED_PAGE_LIMIT
        ? { phase: "commands_live_product", before: null }
        : { phase: "deferred", afterRowid: Number(rows[rows.length - 1]!.retention_rowid) };
  } else {
    out.nextCursor = runCommandInventoryPhase(
      sql,
      input.blobsDir,
      retained,
      cursor,
      memo,
      sink,
      started,
    );
  }

  out.laneThreadIds = [...lanes];
  out.roots = [...roots];
  out.referencedRunIds = [...refs];
  out.endedReferences = [...endedRefs];
  out.nativeSessions = [...sessions.entries()].map(([h, set]) => [h, [...set]]);
  out.activeCommandIds = [...active];
  out.nativeRunDirs = [...nativeDirs];
  out.nativeWatchRunDirs = [...watchDirs];
  return out;
}
