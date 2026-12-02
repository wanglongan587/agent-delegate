import crypto from 'node:crypto';
import { expectInt, expectString, type SqliteStoreLike } from './row-normalizer.js';

export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export interface AppliedMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export class MigrationChecksumMismatchError extends Error {
  readonly version: number;
  readonly migrationName: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;

  constructor(input: {
    version: number;
    name: string;
    expectedChecksum: string;
    actualChecksum: string;
    message?: string;
  }) {
    super(
      input.message ??
        `Migration checksum mismatch for version ${input.version} (${input.name}): stored=${input.expectedChecksum}, computed=${input.actualChecksum}.`,
    );
    this.name = 'MigrationChecksumMismatchError';
    this.version = input.version;
    this.migrationName = input.name;
    this.expectedChecksum = input.expectedChecksum;
    this.actualChecksum = input.actualChecksum;
  }
}

export function computeMigrationChecksum(sql: string): string {
  return crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
}

const CREATE_SCHEMA_MIGRATIONS_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

export const V1_INITIAL_SCHEMA_SQL = `
-- 1. events_log (append-only monotonic event log backing WS after_seq replay)
CREATE TABLE events_log (
  seq_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL CHECK (length(trim(event_type)) > 0),
  workspace_id TEXT CHECK (workspace_id IS NULL OR length(trim(workspace_id)) > 0),
  channel_id TEXT CHECK (channel_id IS NULL OR length(trim(channel_id)) > 0),
  run_id TEXT CHECK (run_id IS NULL OR length(trim(run_id)) > 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
);
CREATE INDEX idx_events_log_run_seq ON events_log (run_id, seq_id);
CREATE INDEX idx_events_log_workspace_seq ON events_log (workspace_id, seq_id);
CREATE INDEX idx_events_log_channel_seq ON events_log (channel_id, seq_id);
CREATE INDEX idx_events_log_type_seq ON events_log (event_type, seq_id);

-- 2. process_runs (all 17 ProcessRunRecordSchema columns)
CREATE TABLE process_runs (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  backend TEXT NOT NULL CHECK (backend IN ('systemd', 'subreaper', 'process_group')),
  status TEXT NOT NULL CHECK (status IN ('starting', 'running', 'stopping', 'completed', 'failed', 'stopped', 'timed_out')),
  pid INTEGER CHECK (pid IS NULL OR pid > 0),
  pgid INTEGER CHECK (pgid IS NULL OR pgid > 0),
  boot_id TEXT CHECK (boot_id IS NULL OR length(trim(boot_id)) > 0),
  process_start_ticks TEXT CHECK (
    process_start_ticks IS NULL
    OR (length(process_start_ticks) > 0 AND process_start_ticks NOT GLOB '*[^0-9]*')
  ),
  systemd_unit TEXT CHECK (systemd_unit IS NULL OR length(trim(systemd_unit)) > 0),
  command_json TEXT NOT NULL CHECK (
    json_valid(command_json)
    AND json_type(command_json) = 'array'
    AND json_array_length(command_json) >= 1
    AND json_type(command_json, '$[0]') = 'text'
    AND length(trim(json_extract(command_json, '$[0]'))) > 0
  ),
  cwd TEXT NOT NULL CHECK (length(trim(cwd)) > 0),
  log_path TEXT NOT NULL CHECK (length(trim(log_path)) > 0),
  stderr_path TEXT NOT NULL CHECK (length(trim(stderr_path)) > 0),
  stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0, 1)),
  exit_code INTEGER,
  signal TEXT CHECK (signal IS NULL OR length(trim(signal)) > 0),
  started_at TEXT NOT NULL CHECK (length(trim(started_at)) > 0),
  finished_at TEXT CHECK (finished_at IS NULL OR length(trim(finished_at)) > 0)
);
CREATE INDEX idx_process_runs_status ON process_runs (status);
CREATE INDEX idx_process_runs_started_at ON process_runs (started_at DESC);

-- 3. workspaces
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  repo_path TEXT CHECK (repo_path IS NULL OR length(trim(repo_path)) > 0),
  default_branch TEXT CHECK (default_branch IS NULL OR length(trim(default_branch)) > 0),
  default_trust_mode TEXT NOT NULL DEFAULT 'sandbox_smart' CHECK (default_trust_mode IN ('strict', 'sandbox_smart', 'full_trust')),
  worktree_init_hook TEXT CHECK (worktree_init_hook IS NULL OR length(trim(worktree_init_hook)) > 0),
  memory_path TEXT CHECK (memory_path IS NULL OR length(trim(memory_path)) > 0),
  linked_repo_doc_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(linked_repo_doc_paths_json)
    AND json_type(linked_repo_doc_paths_json) = 'array'
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK (
    repo_path IS NOT NULL
    OR (
      default_branch IS NULL
      AND worktree_init_hook IS NULL
      AND json_array_length(linked_repo_doc_paths_json) = 0
    )
  )
);

-- 4. roster_agents
CREATE TABLE roster_agents (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  avatar TEXT CHECK (avatar IS NULL OR length(trim(avatar)) > 0),
  specialty_summary TEXT NOT NULL DEFAULT '',
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('claude-code', 'codex', 'opencode', 'pi')),
  model TEXT CHECK (model IS NULL OR length(trim(model)) > 0),
  persona_prompt TEXT NOT NULL DEFAULT '',
  skill_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(skill_ids_json)
    AND json_type(skill_ids_json) = 'array'
  ),
  mcp_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(mcp_refs_json)
    AND json_type(mcp_refs_json) = 'array'
  ),
  default_trust_mode TEXT NOT NULL DEFAULT 'sandbox_smart' CHECK (default_trust_mode IN ('strict', 'sandbox_smart', 'full_trust')),
  memo_path TEXT CHECK (memo_path IS NULL OR length(trim(memo_path)) > 0),
  is_builtin_preset INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin_preset IN (0, 1)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);
CREATE INDEX idx_roster_agents_adapter ON roster_agents (adapter_id);

-- 5. skills_index
CREATE TABLE skills_index (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  skill_md_path TEXT NOT NULL CHECK (length(trim(skill_md_path)) > 0),
  source TEXT NOT NULL CHECK (source IN ('builtin', 'user', 'imported')),
  origin_path TEXT CHECK (origin_path IS NULL OR length(trim(origin_path)) > 0),
  has_templates INTEGER NOT NULL DEFAULT 0 CHECK (has_templates IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);

-- 6. channels (PlannerChannel | GroupRoom discriminated union; active_plan_id has no FK to avoid circular FK cycle)
CREATE TABLE channels (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('planner', 'group')),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  planner_agent_id TEXT REFERENCES roster_agents(id) ON DELETE SET NULL,
  active_plan_id TEXT CHECK (active_plan_id IS NULL OR length(trim(active_plan_id)) > 0),
  room_mode TEXT CHECK (room_mode IS NULL OR room_mode IN ('consensus', 'debate', 'roleplay')),
  scenario_prompt TEXT,
  max_auto_turns INTEGER CHECK (max_auto_turns IS NULL OR (max_auto_turns >= 1 AND max_auto_turns <= 50)),
  auto_turns_remaining INTEGER CHECK (auto_turns_remaining IS NULL OR (auto_turns_remaining >= 0 AND auto_turns_remaining <= 50)),
  is_paused_for_user INTEGER CHECK (is_paused_for_user IS NULL OR is_paused_for_user IN (0, 1)),
  template_id TEXT CHECK (template_id IS NULL OR length(trim(template_id)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK (
    (
      type = 'planner'
      AND room_mode IS NULL
      AND scenario_prompt IS NULL
      AND max_auto_turns IS NULL
      AND auto_turns_remaining IS NULL
      AND is_paused_for_user IS NULL
      AND template_id IS NULL
    )
    OR (
      type = 'group'
      AND planner_agent_id IS NULL
      AND active_plan_id IS NULL
      AND room_mode IS NOT NULL
      AND room_mode IN ('consensus', 'debate', 'roleplay')
      AND max_auto_turns IS NOT NULL
      AND max_auto_turns BETWEEN 1 AND 50
      AND auto_turns_remaining IS NOT NULL
      AND auto_turns_remaining BETWEEN 0 AND max_auto_turns
      AND is_paused_for_user IS NOT NULL
      AND is_paused_for_user IN (0, 1)
    )
  )
);
CREATE INDEX idx_channels_workspace ON channels (workspace_id, type);

-- 7. channel_members
CREATE TABLE channel_members (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  roster_agent_id TEXT NOT NULL REFERENCES roster_agents(id) ON DELETE CASCADE,
  role_in_room TEXT,
  added_at TEXT NOT NULL CHECK (length(trim(added_at)) > 0),
  PRIMARY KEY (channel_id, roster_agent_id)
);
CREATE INDEX idx_channel_members_agent ON channel_members (roster_agent_id);

-- 8. messages
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL CHECK (sender_type IN ('user', 'agent', 'director', 'system')),
  sender_agent_id TEXT REFERENCES roster_agents(id) ON DELETE RESTRICT,
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(metadata_json)
    AND json_type(metadata_json) = 'object'
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  CHECK (
    (sender_type = 'agent' AND sender_agent_id IS NOT NULL)
    OR (sender_type != 'agent' AND sender_agent_id IS NULL)
  )
);
CREATE INDEX idx_messages_channel_id ON messages (channel_id, id);

-- 9. room_agent_sessions
CREATE TABLE room_agent_sessions (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  roster_agent_id TEXT NOT NULL REFERENCES roster_agents(id) ON DELETE CASCADE,
  cli_session_id TEXT CHECK (
    cli_session_id IS NULL
    OR (length(cli_session_id) BETWEEN 1 AND 256 AND substr(cli_session_id, 1, 1) != '-')
  ),
  sandbox_path TEXT CHECK (sandbox_path IS NULL OR length(trim(sandbox_path)) > 0),
  last_seen_msg_id INTEGER NOT NULL DEFAULT 0 CHECK (last_seen_msg_id >= 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  PRIMARY KEY (channel_id, roster_agent_id)
);

-- 10. requirement_cards (DEFERRABLE FK on target_planner_channel_id lets workspace cascade delete cleanly)
CREATE TABLE requirement_cards (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_group_room_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  target_planner_channel_id TEXT REFERENCES channels(id) ON DELETE NO ACTION DEFERRABLE INITIALLY DEFERRED,
  source_message_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(source_message_ids_json)
    AND json_type(source_message_ids_json) = 'array'
  ),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  background_goal TEXT NOT NULL CHECK (length(trim(background_goal)) > 0),
  agreed_decisions_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(agreed_decisions_json)
    AND json_type(agreed_decisions_json) = 'array'
  ),
  excluded_scope_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(excluded_scope_json)
    AND json_type(excluded_scope_json) = 'array'
  ),
  related_code_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(related_code_paths_json)
    AND json_type(related_code_paths_json) = 'array'
  ),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'handed_off', 'archived')),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK (status != 'handed_off' OR target_planner_channel_id IS NOT NULL)
);
CREATE INDEX idx_requirement_cards_workspace ON requirement_cards (workspace_id);
CREATE INDEX idx_requirement_cards_source_room ON requirement_cards (source_group_room_id);

-- 11. execution_plans
CREATE TABLE execution_plans (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  planner_channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  requirement_card_id TEXT REFERENCES requirement_cards(id) ON DELETE SET NULL,
  planner_agent_id TEXT NOT NULL REFERENCES roster_agents(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  summary TEXT NOT NULL CHECK (length(trim(summary)) > 0),
  status TEXT NOT NULL CHECK (status IN (
    'draft',
    'awaiting_approval',
    'running',
    'paused',
    'ready_to_merge',
    'merged',
    'failed',
    'cancelled'
  )),
  target_branch TEXT CHECK (target_branch IS NULL OR length(trim(target_branch)) > 0),
  base_ref TEXT CHECK (base_ref IS NULL OR length(trim(base_ref)) > 0),
  baseline_mode TEXT CHECK (baseline_mode IS NULL OR baseline_mode IN ('clean_head', 'dirty_snapshot')),
  dirty_snapshot_commit TEXT CHECK (dirty_snapshot_commit IS NULL OR length(trim(dirty_snapshot_commit)) > 0),
  integration_branch TEXT CHECK (integration_branch IS NULL OR length(trim(integration_branch)) > 0),
  integration_worktree_path TEXT CHECK (integration_worktree_path IS NULL OR length(trim(integration_worktree_path)) > 0),
  delivery_summary TEXT,
  verification_notes TEXT,
  approved_at TEXT CHECK (approved_at IS NULL OR length(trim(approved_at)) > 0),
  merged_at TEXT CHECK (merged_at IS NULL OR length(trim(merged_at)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK (
    (baseline_mode IS 'dirty_snapshot' AND dirty_snapshot_commit IS NOT NULL)
    OR (baseline_mode IS NOT 'dirty_snapshot' AND dirty_snapshot_commit IS NULL)
  )
);
CREATE INDEX idx_execution_plans_workspace ON execution_plans (workspace_id);
CREATE INDEX idx_execution_plans_channel ON execution_plans (planner_channel_id);

-- 12. subtasks
CREATE TABLE subtasks (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  plan_id TEXT NOT NULL REFERENCES execution_plans(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  prompt TEXT NOT NULL CHECK (length(trim(prompt)) > 0),
  depends_on_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(depends_on_json)
    AND json_type(depends_on_json) = 'array'
  ),
  assignee_roster_id TEXT REFERENCES roster_agents(id) ON DELETE RESTRICT,
  ephemeral_spec_json TEXT CHECK (
    ephemeral_spec_json IS NULL
    OR (json_valid(ephemeral_spec_json) AND json_type(ephemeral_spec_json) = 'object')
  ),
  allow_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(allow_paths_json)
    AND json_type(allow_paths_json) = 'array'
  ),
  verify_command TEXT CHECK (verify_command IS NULL OR length(trim(verify_command)) > 0),
  optional INTEGER NOT NULL DEFAULT 0 CHECK (optional IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN (
    'pending',
    'ready',
    'running',
    'awaiting_review',
    'changes_requested',
    'merge_conflict',
    'merged',
    'paused',
    'rate_limited',
    'failed',
    'cancelled'
  )),
  base_commit TEXT CHECK (base_commit IS NULL OR length(trim(base_commit)) > 0),
  subtask_branch TEXT CHECK (subtask_branch IS NULL OR length(trim(subtask_branch)) > 0),
  subtask_worktree_path TEXT CHECK (subtask_worktree_path IS NULL OR length(trim(subtask_worktree_path)) > 0),
  cli_session_id TEXT CHECK (
    cli_session_id IS NULL
    OR (length(cli_session_id) BETWEEN 1 AND 256 AND substr(cli_session_id, 1, 1) != '-')
  ),
  sandbox_path TEXT CHECK (sandbox_path IS NULL OR length(trim(sandbox_path)) > 0),
  latest_summary TEXT,
  latest_review_feedback TEXT,
  merged_commit TEXT CHECK (merged_commit IS NULL OR length(trim(merged_commit)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK (
    (assignee_roster_id IS NOT NULL AND ephemeral_spec_json IS NULL)
    OR (assignee_roster_id IS NULL AND ephemeral_spec_json IS NOT NULL)
  )
);
CREATE INDEX idx_subtasks_plan ON subtasks (plan_id);

-- 13. subtask_runs
CREATE TABLE subtask_runs (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  subtask_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
  process_run_id TEXT REFERENCES process_runs(id) ON DELETE SET NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('claude-code', 'codex', 'opencode', 'pi')),
  cli_session_id TEXT CHECK (
    cli_session_id IS NULL
    OR (length(cli_session_id) BETWEEN 1 AND 256 AND substr(cli_session_id, 1, 1) != '-')
  ),
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'rate_limited', 'aborted', 'timed_out')),
  summary TEXT,
  verify_exit_code INTEGER,
  verify_output_tail TEXT,
  out_of_scope_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(out_of_scope_paths_json)
    AND json_type(out_of_scope_paths_json) = 'array'
  ),
  reviewer_feedback TEXT,
  failure_reason TEXT CHECK (failure_reason IS NULL OR failure_reason IN ('rate_limited', 'aborted', 'error')),
  error_message TEXT,
  started_at TEXT NOT NULL CHECK (length(trim(started_at)) > 0),
  finished_at TEXT CHECK (finished_at IS NULL OR length(trim(finished_at)) > 0),
  UNIQUE (subtask_id, attempt_number)
);
CREATE INDEX idx_subtask_runs_subtask ON subtask_runs (subtask_id, attempt_number);

-- 14. permission_requests
CREATE TABLE permission_requests (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 256 AND substr(session_id, 1, 1) != '-'),
  process_run_id TEXT REFERENCES process_runs(id) ON DELETE SET NULL,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  agent_id TEXT CHECK (agent_id IS NULL OR length(trim(agent_id)) > 0),
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('claude-code', 'codex', 'opencode', 'pi')),
  tool_name TEXT NOT NULL CHECK (length(trim(tool_name)) > 0),
  category TEXT NOT NULL CHECK (category IN ('read', 'edit', 'bash', 'search', 'mcp', 'other')),
  description TEXT NOT NULL CHECK (length(trim(description)) > 0),
  target_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(target_paths_json)
    AND json_type(target_paths_json) = 'array'
  ),
  command TEXT,
  raw_input_json TEXT CHECK (raw_input_json IS NULL OR json_valid(raw_input_json)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('allow_once', 'allow_session', 'deny')),
  resolution_reason TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  resolved_at TEXT CHECK (resolved_at IS NULL OR length(trim(resolved_at)) > 0),
  CHECK (
    (status = 'pending' AND decision IS NULL AND resolved_at IS NULL)
    OR (
      status = 'approved'
      AND decision IS NOT NULL
      AND decision IN ('allow_once', 'allow_session')
      AND resolved_at IS NOT NULL
    )
    OR (status = 'denied' AND decision IS 'deny' AND resolved_at IS NOT NULL)
    OR (status = 'expired' AND decision IS NULL AND resolved_at IS NOT NULL)
  )
);
CREATE INDEX idx_permission_requests_status ON permission_requests (status, created_at);
CREATE INDEX idx_permission_requests_run ON permission_requests (run_id);
`;

export const V1_INITIAL_SCHEMA_MIGRATION: SqliteMigration = {
  version: 1,
  name: '0001_initial_v01_schema',
  sql: V1_INITIAL_SCHEMA_SQL,
};

export const V2_EXECUTION_PLAN_PR_FIELDS_SQL = `
ALTER TABLE execution_plans ADD COLUMN pr_url TEXT CHECK (pr_url IS NULL OR length(trim(pr_url)) > 0);
ALTER TABLE execution_plans ADD COLUMN pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0);
`;

export const V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION: SqliteMigration = {
  version: 2,
  name: '0002_execution_plan_pr_fields',
  sql: V2_EXECUTION_PLAN_PR_FIELDS_SQL,
};

export const DEFAULT_MIGRATIONS: readonly SqliteMigration[] = [
  V1_INITIAL_SCHEMA_MIGRATION,
  V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
];

function hasSchemaMigrationsTable(store: SqliteStoreLike): boolean {
  const row = store.queryOne<Record<string, unknown>>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  );
  return row !== null;
}

function queryAppliedMigrations(store: SqliteStoreLike): AppliedMigrationRecord[] {
  const rows = store.queryAll<Record<string, unknown>>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC',
  );
  return rows.map((row) => ({
    version: expectInt(row['version'], 'version'),
    name: expectString(row['name'], 'name'),
    checksum: expectString(row['checksum'], 'checksum'),
    appliedAt: expectString(row['applied_at'], 'applied_at'),
  }));
}

function verifyAppliedMigrationRecord(
  existing: AppliedMigrationRecord,
  migration: SqliteMigration,
  computedChecksum: string,
): void {
  if (existing.name !== migration.name || existing.checksum !== computedChecksum) {
    throw new MigrationChecksumMismatchError({
      version: migration.version,
      name: migration.name,
      expectedChecksum: existing.checksum,
      actualChecksum: computedChecksum,
      message:
        existing.name !== migration.name
          ? `Migration name mismatch for version ${migration.version}: stored="${existing.name}", expected="${migration.name}".`
          : undefined,
    });
  }
}

export function listAppliedMigrations(store: SqliteStoreLike): AppliedMigrationRecord[] {
  if (!hasSchemaMigrationsTable(store)) {
    return [];
  }
  return queryAppliedMigrations(store);
}

/**
 * Applies pending migrations atomically inside `BEGIN IMMEDIATE` transactions and verifies SHA-256
 * checksums for every previously applied migration. Throws `MigrationChecksumMismatchError` on
 * tamper/drift. Safe under concurrent multi-process cold-start initialization.
 * Returns the list of newly applied migration records.
 */
export function runMigrations(
  store: SqliteStoreLike,
  migrations: readonly SqliteMigration[] = DEFAULT_MIGRATIONS,
): AppliedMigrationRecord[] {
  let prevVersion = 0;
  const seenNames = new Set<string>();
  const prepared: Array<{ readonly migration: SqliteMigration; readonly checksum: string }> = [];
  for (const migration of migrations) {
    if (!Number.isSafeInteger(migration.version) || migration.version <= prevVersion) {
      throw new Error(
        `Migrations must have strictly ascending positive integer versions (saw ${migration.version} after ${prevVersion}).`,
      );
    }
    if (migration.name.trim().length === 0 || seenNames.has(migration.name)) {
      throw new Error(`Invalid or duplicate migration name: "${migration.name}".`);
    }
    prevVersion = migration.version;
    seenNames.add(migration.name);
    prepared.push({
      migration,
      checksum: computeMigrationChecksum(migration.sql),
    });
  }

  // Fast read-only warm-start check: if schema_migrations already exists and every requested
  // migration is already committed with matching name & checksum, skip acquiring a write lock.
  if (hasSchemaMigrationsTable(store)) {
    const applied = queryAppliedMigrations(store);
    const appliedByVersion = new Map<number, AppliedMigrationRecord>(
      applied.map((rec) => [rec.version, rec]),
    );
    let hasPending = false;
    for (const { migration, checksum } of prepared) {
      const existing = appliedByVersion.get(migration.version);
      if (existing !== undefined) {
        verifyAppliedMigrationRecord(existing, migration, checksum);
      } else {
        hasPending = true;
      }
    }
    if (!hasPending) {
      return [];
    }
  }

  // Acquire BEGIN IMMEDIATE write transaction so concurrent cold-starting processes serialize,
  // re-read schema_migrations after winning the write lock, and never race on DDL.
  return store.withTransaction(() => {
    store.exec(CREATE_SCHEMA_MIGRATIONS_SQL);

    const applied = queryAppliedMigrations(store);
    const appliedByVersion = new Map<number, AppliedMigrationRecord>(
      applied.map((rec) => [rec.version, rec]),
    );

    const newlyApplied: AppliedMigrationRecord[] = [];

    for (const { migration, checksum } of prepared) {
      const existing = appliedByVersion.get(migration.version);
      if (existing !== undefined) {
        verifyAppliedMigrationRecord(existing, migration, checksum);
        continue;
      }

      const appliedAt = new Date().toISOString();
      store.withTransaction(() => {
        store.exec(migration.sql);
        store.run(
          'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
          migration.version,
          migration.name,
          checksum,
          appliedAt,
        );
      });

      const record: AppliedMigrationRecord = {
        version: migration.version,
        name: migration.name,
        checksum,
        appliedAt,
      };
      appliedByVersion.set(migration.version, record);
      newlyApplied.push(record);
    }

    return newlyApplied;
  });
}
