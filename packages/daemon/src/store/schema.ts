import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { StoreSchemaUnsupportedError } from "./errors.js";

/** `PRAGMA application_id` of every engine store ("CXEN"). */
export const ENGINE_APPLICATION_ID = 0x4358454e;
/** `PRAGMA user_version`: the one schema this engine creates and serves. */
export const ENGINE_SCHEMA_VERSION = 9;

/** V9's partial-index predicate; change the index with this SQL if command states change. */
export const START_CLAIM_NONTERMINAL_SQL =
  "state NOT IN ('succeeded','failed','cancelled','interrupted')";

/** Version 9: start claims (razzant/ouroboros#5147). One claim per request key in a
 * partition generation: the exact request it binds, and its one decision (consumed by the
 * command or turn that accepted it, or settled as refused). `updated_at` is the issue or
 * decision time the existing history retention ages it by. */
const SCHEMA_V9_SQL = `
CREATE TABLE start_claim(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, key_digest TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('run.create','thread.turn.create')), request_digest TEXT NOT NULL,
  submitted_digest TEXT, thread_id TEXT, state TEXT NOT NULL CHECK(state IN ('open','consumed','settled')),
  target_kind TEXT CHECK(target_kind IN ('command','turn')), target_id TEXT,
  first_job_id TEXT, dispatch_sealed_at TEXT, observes_existing INTEGER NOT NULL DEFAULT 0 CHECK(observes_existing IN (0,1)),
  issued_at TEXT NOT NULL, decided_at TEXT, updated_at TEXT NOT NULL,
  CHECK((state = 'consumed') = (target_kind IS NOT NULL AND target_id IS NOT NULL)),
  CHECK((state = 'open') = (decided_at IS NULL)),
  CHECK(observes_existing = 0 OR (state = 'consumed' AND (target_kind = 'command' OR first_job_id IS NOT NULL))),
  CHECK((first_job_id IS NULL AND dispatch_sealed_at IS NULL) OR
    (state = 'consumed' AND target_kind = 'turn' AND (first_job_id IS NULL OR dispatch_sealed_at IS NULL)))) STRICT;
CREATE UNIQUE INDEX start_claim_key ON start_claim(pid, key_digest);
CREATE INDEX start_claim_target ON start_claim(target_id);
CREATE INDEX start_claim_age ON start_claim(updated_at, id);
CREATE INDEX start_claim_first_job ON start_claim(first_job_id) WHERE first_job_id IS NOT NULL;
CREATE INDEX command_nonterminal_turn ON command(turn_id)
  WHERE turn_id IS NOT NULL AND ${START_CLAIM_NONTERMINAL_SQL};
`;

/** Version 8: each question's delivery (#628) as a scalar of its existing row,
 * `blocking` for every row written before it, and the covering pending index
 * that observation reads instead of a row whose request body may overflow. */
const SCHEMA_V8_SQL = `
ALTER TABLE interaction ADD COLUMN delivery TEXT NOT NULL DEFAULT 'blocking' CHECK(delivery IN ('blocking','async'));
CREATE INDEX interaction_pending_delivery ON interaction(pid,run_id,id,delivery) WHERE state = 'pending';
`;

/** Version 7: accepted owners holding managed ordinary resources (#249) and the
 * instant a thread turn's first product command was accepted (its durable dispatch
 * fact, which outlives command retention); the revision a deferred draft's hold was
 * applied at and its visible return from a process-custody hold (#613). */
const SCHEMA_V7_SQL = `
CREATE TABLE resource_use(resource_id TEXT NOT NULL, owner TEXT NOT NULL
  CHECK(owner IN ('command','turn','deferred_message')), owner_id TEXT NOT NULL, sha256 TEXT NOT NULL,
  PRIMARY KEY(resource_id, owner, owner_id)) WITHOUT ROWID, STRICT;
CREATE INDEX resource_use_owner ON resource_use(owner, owner_id);
CREATE INDEX resource_use_sha ON resource_use(sha256);
ALTER TABLE deferred_message ADD COLUMN held_revision INTEGER;
ALTER TABLE deferred_message ADD COLUMN resumed BLOB;
ALTER TABLE turn ADD COLUMN dispatched_at TEXT;
`;

/** Version 4: one reserved editable next message; accepted params stay immutable. */
const DEFERRED_MESSAGE_SQL = `
CREATE TABLE deferred_message(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, predecessor_job_id TEXT NOT NULL,
  revision INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('waiting','held','dispatched','cleared')),
  body_sha TEXT, hold BLOB, successor_job_id TEXT, dispatched_revision INTEGER, created_at TEXT NOT NULL) STRICT;
CREATE UNIQUE INDEX deferred_message_slot ON deferred_message(pid,predecessor_job_id) WHERE state IN ('waiting','held');
CREATE INDEX deferred_message_predecessor ON deferred_message(predecessor_job_id);
CREATE INDEX deferred_message_successor ON deferred_message(successor_job_id) WHERE successor_job_id IS NOT NULL;
CREATE INDEX deferred_message_body ON deferred_message(body_sha) WHERE body_sha IS NOT NULL;
`;

/**
 * Version 2: the latest request each account served per requested model
 * (INV-135 last-served tie-break). One current row per (harness, row,
 * requested-model key, credential-binding digest); the model key is the JSON
 * encoding, so the default model (`null`), `""` and `"null"` stay distinct.
 * `service_seq` orders services by acceptance in the single writer, never by
 * the wall clock.
 */
const ACCOUNT_LAST_SERVICE_SQL = `
CREATE TABLE account_last_service(harness_id TEXT NOT NULL, profile_id TEXT NOT NULL, requested_model_key TEXT NOT NULL,
  binding_digest TEXT NOT NULL, service_seq INTEGER NOT NULL, observed_at TEXT NOT NULL, run_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL, try_index INTEGER NOT NULL,
  PRIMARY KEY(harness_id, profile_id, requested_model_key, binding_digest)) WITHOUT ROWID, STRICT;
`;

/** CASE guards extraction even for legal non-JSON summary bytes. */
const TASK_GROUP_PRESENT_SQL = `CASE WHEN json_valid(CAST(summary AS TEXT))
  THEN json_extract(CAST(summary AS TEXT),'$.params.taskGroupId') END IS NOT NULL`;

/** Version 3 indexed tagged accepted summaries. Kept as the historical 2→3 step;
 * version 6 moves membership into a column. */
const TASK_GROUP_INDEX_SQL = `
CREATE INDEX command_task_group ON command(json_extract(CAST(summary AS TEXT),'$.params.taskGroupId'),created_at DESC,id DESC)
  WHERE live=1 AND kind='product' AND json_valid(CAST(summary AS TEXT)) AND ${TASK_GROUP_PRESENT_SQL};
CREATE INDEX command_task_group_state ON command(json_extract(CAST(summary AS TEXT),'$.params.taskGroupId'),state,created_at DESC,id DESC)
  WHERE live=1 AND kind='product' AND json_valid(CAST(summary AS TEXT)) AND ${TASK_GROUP_PRESENT_SQL};
`;

/** Version 5: guard both the expression key and partial predicate against non-JSON bodies.
 * Acceptance is mutable query policy, not index membership. */
export const PLAN_ANSWER_RUN_SQL = `CASE WHEN json_valid(CAST(body AS TEXT))
  THEN json_extract(CAST(body AS TEXT),'$.answers_plan_run_id') END`;
export const PLAN_ANSWER_PRESENT_SQL = `${PLAN_ANSWER_RUN_SQL} IS NOT NULL`;
const PLAN_ANSWER_INDEX_SQL = `
CREATE INDEX turn_plan_answer ON turn(thread_id,${PLAN_ANSWER_RUN_SQL},ordinal)
  WHERE ${PLAN_ANSWER_PRESENT_SQL};
`;

/** Canonical (lower-case) membership of tagged product commands. */
const TASK_GROUP_COLUMN_INDEX_SQL = `
CREATE INDEX command_task_group ON command(task_group_id,created_at DESC,id DESC)
  WHERE live=1 AND kind='product' AND task_group_id IS NOT NULL;
CREATE INDEX command_task_group_state ON command(task_group_id,state,created_at DESC,id DESC)
  WHERE live=1 AND kind='product' AND task_group_id IS NOT NULL;
`;

/** Version 6: membership becomes a typed column. Accepted summaries keep the
 * caller's spelling; live rows are found through the version-3 index, archived
 * rows by a guarded scan, since restoring a generation makes them live again. */
const TASK_GROUP_COLUMN_SQL = `
ALTER TABLE command ADD COLUMN task_group_id TEXT;
UPDATE command INDEXED BY command_task_group
  SET task_group_id = lower(json_extract(CAST(summary AS TEXT),'$.params.taskGroupId'))
  WHERE live=1 AND kind='product' AND json_valid(CAST(summary AS TEXT)) AND ${TASK_GROUP_PRESENT_SQL};
UPDATE command SET task_group_id = lower(json_extract(CAST(summary AS TEXT),'$.params.taskGroupId'))
  WHERE live=0 AND kind='product' AND json_valid(CAST(summary AS TEXT)) AND ${TASK_GROUP_PRESENT_SQL};
DROP INDEX command_task_group;
DROP INDEX command_task_group_state;
${TASK_GROUP_COLUMN_INDEX_SQL}`;

/**
 * SYNTHESIS_R5 §5 with R5_AMENDMENTS A1 (`command.kind`/`live` replace
 * `retention_exempt`; obligation `state`/`materialized_g`). STRICT everywhere; WITHOUT ROWID where the
 * primary key is the access path; partial indexes carry the retention and
 * listing predicates so a query over the current generation never visits
 * history. `pid` is the surrogate of one partition generation and the only
 * partition key a row carries.
 */
export const ENGINE_SCHEMA_SQL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE partition(id INTEGER PRIMARY KEY, name TEXT NOT NULL, epoch TEXT NOT NULL, status TEXT NOT NULL,
  next_seq INTEGER NOT NULL, project_id TEXT, created_at TEXT NOT NULL, UNIQUE(name, epoch)) STRICT;
CREATE TABLE event(pid INTEGER NOT NULL, seq INTEGER NOT NULL, time TEXT NOT NULL, type TEXT NOT NULL,
  payload BLOB NOT NULL, payload_sha TEXT, slot_key TEXT, group_key TEXT, PRIMARY KEY(pid, seq)) WITHOUT ROWID, STRICT;
CREATE INDEX event_type    ON event(pid, type, seq);
CREATE INDEX event_slot    ON event(pid, slot_key)  WHERE slot_key  IS NOT NULL;
CREATE INDEX event_group   ON event(pid, group_key) WHERE group_key IS NOT NULL;
CREATE INDEX event_payload ON event(payload_sha)    WHERE payload_sha IS NOT NULL;
CREATE INDEX event_command_age ON event(time,pid,seq) WHERE type IN ('command.accepted','command.updated');
CREATE TABLE blob(sha256 TEXT PRIMARY KEY, size INTEGER NOT NULL, inline BLOB) STRICT;
CREATE TABLE command(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, operation TEXT NOT NULL, state TEXT NOT NULL, client_id TEXT,
  run_id TEXT, task_id TEXT, run_dir TEXT, thread_id TEXT, turn_id TEXT, delegated_from TEXT, continue_from TEXT, scope_root TEXT,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, summary BLOB NOT NULL, params_sha TEXT NOT NULL, result_sha TEXT,
  error BLOB, last_event_seq INTEGER, response_state TEXT, response_expires_at TEXT, request_resource_id TEXT, response_resource_id TEXT,
  kind TEXT NOT NULL, live INTEGER NOT NULL DEFAULT 1, needs_decision INTEGER NOT NULL DEFAULT 0, task_group_id TEXT) STRICT;
CREATE INDEX command_run       ON command(run_id);
CREATE INDEX command_partition ON command(pid);
CREATE INDEX command_active    ON command(state, pid) WHERE live = 1 AND state IN ('queued','running');
CREATE INDEX command_thread    ON command(thread_id, state);
CREATE INDEX command_turn      ON command(turn_id, created_at);
CREATE INDEX command_request_resource ON command(request_resource_id) WHERE request_resource_id IS NOT NULL;
CREATE INDEX command_response_resource ON command(response_resource_id) WHERE response_resource_id IS NOT NULL;
CREATE INDEX command_parent    ON command(delegated_from);
CREATE INDEX command_continue  ON command(continue_from);
CREATE INDEX command_list      ON command(created_at DESC, id DESC)        WHERE live = 1 AND kind = 'product';
CREATE INDEX command_list_state ON command(state, created_at DESC, id DESC) WHERE live = 1 AND kind = 'product';
CREATE INDEX command_terminal  ON command(created_at, id)
  WHERE live = 1 AND kind IN ('product','delivery','maintenance') AND finished_at IS NOT NULL;
CREATE INDEX command_prunable  ON command(created_at, id)
  WHERE live = 1 AND kind IN ('product','delivery','maintenance') AND finished_at IS NOT NULL AND needs_decision = 0;
CREATE INDEX command_expiry    ON command(response_state, response_expires_at) WHERE kind = 'model';
CREATE INDEX command_maintenance_harness ON command(json_extract(CAST(summary AS TEXT),'$.params.harness'),created_at)
  WHERE live=1 AND kind='maintenance';
CREATE INDEX command_params    ON command(params_sha);
CREATE INDEX command_result    ON command(result_sha) WHERE result_sha IS NOT NULL;
CREATE TABLE run_terminal(run_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, event BLOB NOT NULL) STRICT;
CREATE TABLE effect_obligation(kind TEXT NOT NULL, key TEXT NOT NULL, pid INTEGER NOT NULL, created_at TEXT NOT NULL, payload BLOB NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', materialized_g INTEGER, PRIMARY KEY(kind, key)) WITHOUT ROWID, STRICT;
CREATE TABLE idempotency(owner TEXT NOT NULL, pid INTEGER NOT NULL, key_digest TEXT NOT NULL, operation TEXT NOT NULL,
  request_digest TEXT NOT NULL, target_id TEXT NOT NULL, result BLOB, created_at TEXT NOT NULL,
  PRIMARY KEY(owner, pid, key_digest)) WITHOUT ROWID, STRICT;
CREATE INDEX idempotency_target ON idempotency(target_id);
CREATE TABLE thread(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL,
  head_revision INTEGER NOT NULL DEFAULT 0, body BLOB NOT NULL) STRICT;
CREATE INDEX thread_list ON thread(pid, state, updated_at DESC);
CREATE TABLE turn(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, thread_id TEXT NOT NULL, ordinal INTEGER NOT NULL, run_id TEXT,
  created_at TEXT NOT NULL, prompt_sha TEXT NOT NULL, body BLOB NOT NULL) STRICT;
CREATE UNIQUE INDEX turn_thread ON turn(thread_id, ordinal);
CREATE UNIQUE INDEX turn_run    ON turn(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX turn_prompt        ON turn(prompt_sha);
CREATE TABLE session(id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, harness_id TEXT NOT NULL, profile_id TEXT NOT NULL DEFAULT '', pid INTEGER NOT NULL,
  insertion_ordinal INTEGER NOT NULL DEFAULT 0, body BLOB NOT NULL) WITHOUT ROWID, STRICT;
CREATE INDEX session_lane ON session(thread_id, harness_id, profile_id);
CREATE INDEX session_order ON session(thread_id, insertion_ordinal);
CREATE INDEX session_partition ON session(pid, insertion_ordinal);
CREATE TABLE lane_checkpoint(thread_id TEXT NOT NULL, harness_id TEXT NOT NULL, profile_id TEXT NOT NULL DEFAULT '', pid INTEGER NOT NULL,
  insertion_ordinal INTEGER NOT NULL DEFAULT 0, turn_id TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(thread_id, harness_id, profile_id)) WITHOUT ROWID, STRICT;
CREATE INDEX lane_checkpoint_order ON lane_checkpoint(thread_id, insertion_ordinal);
CREATE INDEX lane_checkpoint_partition ON lane_checkpoint(pid, insertion_ordinal);
CREATE TABLE interaction(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, run_id TEXT NOT NULL, state TEXT NOT NULL,
  request BLOB NOT NULL, resolution BLOB) STRICT;
CREATE INDEX interaction_pending ON interaction(run_id) WHERE state = 'pending';
CREATE INDEX interaction_run ON interaction(run_id);
CREATE INDEX interaction_partition_pending ON interaction(pid,run_id) WHERE state = 'pending';
CREATE TABLE operator_decision(run_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, body BLOB NOT NULL) STRICT;
CREATE TABLE project(id TEXT PRIMARY KEY, pid INTEGER NOT NULL, root TEXT NOT NULL, status TEXT NOT NULL,
  current_pid INTEGER, creation_key_digest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, body BLOB NOT NULL) STRICT;
CREATE UNIQUE INDEX project_root_active ON project(pid, root) WHERE status = 'active';
CREATE INDEX project_current_pid ON project(current_pid) WHERE status = 'active';
CREATE TABLE pruned_root(root TEXT PRIMARY KEY) STRICT;
CREATE TABLE resource(id TEXT PRIMARY KEY, purpose TEXT, kind TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  state TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, released_at TEXT, body BLOB NOT NULL) STRICT;
CREATE INDEX resource_sha    ON resource(sha256);
CREATE INDEX resource_expiry ON resource(state, expires_at);
CREATE TABLE upload(id TEXT PRIMARY KEY, state TEXT NOT NULL, received_bytes INTEGER NOT NULL, expected_bytes INTEGER,
  finalize_sha TEXT, body BLOB NOT NULL) STRICT;
CREATE INDEX upload_finalize ON upload(finalize_sha) WHERE finalize_sha IS NOT NULL;
CREATE TABLE import_partition(name TEXT PRIMARY KEY, status TEXT NOT NULL, pid INTEGER, epoch TEXT, next_seq INTEGER,
  previous_frame_hash TEXT, source_size INTEGER, source_mtime TEXT, fingerprint TEXT, records INTEGER, digest TEXT, problem TEXT) STRICT;
CREATE TABLE unclassified(pid INTEGER NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, reason TEXT NOT NULL, payload BLOB NOT NULL,
  PRIMARY KEY(pid, seq)) WITHOUT ROWID, STRICT;
${ACCOUNT_LAST_SERVICE_SQL}${DEFERRED_MESSAGE_SQL}${PLAN_ANSWER_INDEX_SQL}${TASK_GROUP_COLUMN_INDEX_SQL}${SCHEMA_V7_SQL}${SCHEMA_V8_SQL}${SCHEMA_V9_SQL}`;

/** Every table the DDL creates, in creation order (for tests and the importer seam). */
export const ENGINE_TABLES: readonly string[] = Object.freeze(
  [...ENGINE_SCHEMA_SQL.matchAll(/CREATE TABLE (\w+)\(/g)].map((match) => match[1]!),
);

/**
 * Migrations from an older `user_version` to the current one, keyed by the
 * version they start from; a stored version with no entry here (older without
 * a path, or newer than this engine) is refused. An older engine refuses the
 * upgraded file as newer, so every step is one-way.
 */
const SCHEMA_MIGRATIONS: ReadonlyMap<number, (db: DatabaseSync) => void> = new Map([
  [1, (db: DatabaseSync) => db.exec(ACCOUNT_LAST_SERVICE_SQL)],
  [2, (db: DatabaseSync) => db.exec(TASK_GROUP_INDEX_SQL)],
  [3, (db: DatabaseSync) => db.exec(DEFERRED_MESSAGE_SQL)],
  [4, (db: DatabaseSync) => db.exec(PLAN_ANSWER_INDEX_SQL)],
  [5, (db: DatabaseSync) => db.exec(TASK_GROUP_COLUMN_SQL)],
  [6, (db: DatabaseSync) => db.exec(SCHEMA_V7_SQL)],
  [7, (db: DatabaseSync) => db.exec(SCHEMA_V8_SQL)],
  [8, (db: DatabaseSync) => db.exec(SCHEMA_V9_SQL)],
]);

export interface SchemaIdentity {
  applicationId: number;
  userVersion: number;
  pageCount: number;
  /** Rows in `sqlite_master`: a header-only file (journal mode set, no schema yet) is still fresh. */
  objectCount: number;
}

export function readSchemaIdentity(db: DatabaseSync): SchemaIdentity {
  const scalar = (sql: string): number => {
    const row = db.prepare(sql).get() as Record<string, unknown>;
    const value = Object.values(row)[0];
    return typeof value === "bigint" ? Number(value) : Number(value);
  };
  return {
    applicationId: scalar("PRAGMA application_id"),
    userVersion: scalar("PRAGMA user_version"),
    pageCount: scalar("PRAGMA page_count"),
    objectCount: scalar("SELECT count(*) FROM sqlite_master"),
  };
}

/**
 * Refuse a foreign or unknown database BEFORE any write. A database with
 * pages must carry this engine's application id and a schema version this
 * engine can serve or migrate; an empty file is fresh and gets created.
 */
export function assertSchemaServable(identity: SchemaIdentity): "fresh" | "current" | "migrate" {
  const untouched = identity.applicationId === 0 && identity.userVersion === 0;
  if (identity.pageCount === 0 || (identity.objectCount === 0 && untouched)) return "fresh";
  if (identity.applicationId !== ENGINE_APPLICATION_ID) {
    throw new StoreSchemaUnsupportedError({
      applicationId: identity.applicationId,
      userVersion: identity.userVersion,
      detail: "the database file does not belong to the Claudexor engine store",
    });
  }
  if (identity.userVersion === ENGINE_SCHEMA_VERSION) return "current";
  if (identity.userVersion < ENGINE_SCHEMA_VERSION && SCHEMA_MIGRATIONS.has(identity.userVersion))
    return "migrate";
  throw new StoreSchemaUnsupportedError({
    applicationId: identity.applicationId,
    userVersion: identity.userVersion,
    detail:
      identity.userVersion > ENGINE_SCHEMA_VERSION
        ? "the database was written by a newer engine"
        : "no migration path exists from this schema version",
  });
}

/** Create a fresh schema or apply the migration path; never touches a refused file. */
export function ensureSchema(db: DatabaseSync, now: () => Date = () => new Date()): void {
  const disposition = assertSchemaServable(readSchemaIdentity(db));
  if (disposition === "current") return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (disposition === "fresh") {
      db.exec(ENGINE_SCHEMA_SQL);
      db.exec(`PRAGMA application_id=${ENGINE_APPLICATION_ID}`);
      const meta = db.prepare("INSERT INTO meta(key, value) VALUES(?, ?)");
      meta.run("schema_version", String(ENGINE_SCHEMA_VERSION));
      meta.run("store_id", randomUUID());
      meta.run("created_at", now().toISOString());
    } else {
      let version = readSchemaIdentity(db).userVersion;
      while (version < ENGINE_SCHEMA_VERSION) {
        const step = SCHEMA_MIGRATIONS.get(version);
        if (!step) throw new Error(`schema migration from version ${version} is missing`);
        step(db);
        version += 1;
      }
      db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(
        String(ENGINE_SCHEMA_VERSION),
      );
    }
    db.exec(`PRAGMA user_version=${ENGINE_SCHEMA_VERSION}`);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* the original failure is the report */
    }
    throw error;
  }
}
