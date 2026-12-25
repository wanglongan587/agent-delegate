import crypto from 'node:crypto';
import { expectInt, expectString, type SqliteStoreLike } from './row-normalizer.js';

export interface SqliteMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly disableForeignKeys?: boolean;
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

export const V3_UNIFIED_WORKBENCH_SQL = `
-- 1. Extend existing tables (preserving all existing columns & CHECK constraints)
ALTER TABLE workspaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'git' CHECK (kind IN ('git', 'folder', 'virtual'));
ALTER TABLE workspaces ADD COLUMN worktree_include_json TEXT NOT NULL DEFAULT '[]' CHECK (
  json_valid(worktree_include_json) AND json_type(worktree_include_json) = 'array'
);
UPDATE workspaces SET kind = 'virtual' WHERE repo_path IS NULL;

ALTER TABLE roster_agents ADD COLUMN monogram TEXT CHECK (monogram IS NULL OR length(trim(monogram)) <= 4);
ALTER TABLE roster_agents ADD COLUMN domain TEXT NOT NULL DEFAULT 'engineering' CHECK (domain IN ('engineering', 'office'));
ALTER TABLE roster_agents ADD COLUMN can_delegate INTEGER NOT NULL DEFAULT 0 CHECK (can_delegate IN (0, 1));
ALTER TABLE roster_agents ADD COLUMN reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('low', 'medium', 'high', 'xhigh'));
UPDATE roster_agents SET can_delegate = 1, monogram = COALESCE(monogram, 'MP') WHERE id = 'preset_main_planner';

ALTER TABLE channels ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
ALTER TABLE channels ADD COLUMN active_scenario_id TEXT CHECK (active_scenario_id IS NULL OR length(trim(active_scenario_id)) > 0);
ALTER TABLE channels ADD COLUMN isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'local'));
ALTER TABLE channels ADD COLUMN rfc_rule TEXT NOT NULL DEFAULT 'debate' CHECK (rfc_rule IN ('debate', 'audit', 'roundtable'));
ALTER TABLE channels ADD COLUMN default_role_id TEXT CHECK (default_role_id IS NULL OR length(trim(default_role_id)) > 0);
ALTER TABLE channels ADD COLUMN session_model_override TEXT CHECK (session_model_override IS NULL OR length(trim(session_model_override)) > 0);
ALTER TABLE channels ADD COLUMN session_effort_override TEXT CHECK (session_effort_override IS NULL OR session_effort_override IN ('low', 'medium', 'high', 'xhigh'));
ALTER TABLE channels ADD COLUMN auto_approve_plans INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve_plans IN (0, 1));

ALTER TABLE channel_members ADD COLUMN stance_role TEXT CHECK (stance_role IS NULL OR length(trim(stance_role)) > 0);

ALTER TABLE process_runs ADD COLUMN context_receipt_json TEXT CHECK (context_receipt_json IS NULL OR json_valid(context_receipt_json));

-- 2. New v4 tables
CREATE TABLE turn_fs_snapshots (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES process_runs(id) ON DELETE SET NULL,
  role_code TEXT,
  kind TEXT NOT NULL DEFAULT 'git_tree' CHECK (kind IN ('git_tree', 'folder_snapshot')),
  tree_oid TEXT CHECK (tree_oid IS NULL OR length(trim(tree_oid)) > 0),
  backup_dir TEXT CHECK (backup_dir IS NULL OR length(trim(backup_dir)) > 0),
  baseline_manifest_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(baseline_manifest_json) AND json_type(baseline_manifest_json) = 'array'),
  changed_files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(changed_files_json) AND json_type(changed_files_json) = 'array'),
  rolled_back_at TEXT CHECK (rolled_back_at IS NULL OR length(trim(rolled_back_at)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
);
CREATE INDEX idx_turn_fs_snapshots_ws_created ON turn_fs_snapshots (workspace_id, created_at DESC);

CREATE TABLE worktree_snapshots (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  plan_id TEXT REFERENCES execution_plans(id) ON DELETE SET NULL,
  channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL,
  worktree_path TEXT NOT NULL CHECK (length(trim(worktree_path)) > 0),
  base_commit TEXT NOT NULL CHECK (length(trim(base_commit)) > 0),
  head_commit TEXT CHECK (head_commit IS NULL OR length(trim(head_commit)) > 0),
  snapshot_ref TEXT CHECK (snapshot_ref IS NULL OR length(trim(snapshot_ref)) > 0),
  branch_name TEXT CHECK (branch_name IS NULL OR length(trim(branch_name)) > 0),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'merged', 'abandoned', 'pruned')),
  last_used_at TEXT NOT NULL CHECK (length(trim(last_used_at)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
);
CREATE INDEX idx_worktree_snapshots_lru ON worktree_snapshots (workspace_id, state, last_used_at ASC);

CREATE TABLE diff_review_marks (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  diff_scope TEXT NOT NULL CHECK (length(trim(diff_scope)) > 0),
  file_path TEXT NOT NULL CHECK (length(trim(file_path)) > 0),
  hunk_key TEXT NOT NULL CHECK (length(trim(hunk_key)) > 0),
  decision TEXT NOT NULL CHECK (decision IN ('kept', 'reverted')),
  undo_payload_json TEXT CHECK (undo_payload_json IS NULL OR json_valid(undo_payload_json)),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (workspace_id, diff_scope, file_path, hunk_key)
);
CREATE INDEX idx_diff_review_marks_scope ON diff_review_marks (workspace_id, diff_scope);

CREATE TABLE native_sessions_index (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  source TEXT NOT NULL CHECK (source IN ('claude-code', 'codex', 'opencode', 'pi', 'cursor', 'antigravity')),
  native_session_id TEXT NOT NULL CHECK (length(trim(native_session_id)) > 0),
  title TEXT NOT NULL,
  cwd TEXT,
  project_name TEXT,
  branch TEXT,
  model TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0 CHECK (turn_count >= 0),
  end_reason TEXT NOT NULL DEFAULT 'completed' CHECK (end_reason IN ('completed', 'interrupted', 'error_cascade', 'abandoned')),
  supports_native_resume INTEGER NOT NULL DEFAULT 1 CHECK (supports_native_resume IN (0, 1)),
  resume_disabled_reason TEXT,
  transcript_excerpt TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL CHECK (length(trim(file_path)) > 0),
  file_mtime_ms INTEGER NOT NULL DEFAULT 0 CHECK (file_mtime_ms >= 0),
  indexed_at TEXT NOT NULL CHECK (length(trim(indexed_at)) > 0),
  UNIQUE (source, native_session_id)
);
CREATE INDEX idx_native_sessions_source_mtime ON native_sessions_index (source, file_mtime_ms DESC);

CREATE VIRTUAL TABLE native_sessions_fts USING fts5(
  session_pk UNINDEXED,
  title,
  cwd,
  transcript_excerpt,
  tokenize='trigram'
);

CREATE TABLE assets_mcp_servers (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'streamable_http')),
  command TEXT,
  args_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(args_json) AND json_type(args_json) = 'array'),
  url TEXT,
  env_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(env_keys_json) AND json_type(env_keys_json) = 'array'),
  bearer_token_env_var TEXT,
  lifecycle TEXT NOT NULL DEFAULT 'stateless' CHECK (lifecycle IN ('stateless', 'session_scoped')),
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'workspace')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);

CREATE TABLE assets_memory_blocks (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'workspace', 'role')),
  target_id TEXT,
  content_md TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);

CREATE TABLE asset_sync_ledger (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  asset_kind TEXT NOT NULL CHECK (asset_kind IN ('skill', 'mcp_server', 'memory_block')),
  asset_id TEXT NOT NULL CHECK (length(trim(asset_id)) > 0),
  target_cli TEXT NOT NULL CHECK (target_cli IN ('claude-code', 'codex', 'opencode', 'pi', 'cursor', 'antigravity')),
  target_path TEXT NOT NULL CHECK (length(trim(target_path)) > 0),
  sync_mode TEXT NOT NULL DEFAULT 'manual' CHECK (sync_mode IN ('manual', 'auto_symlink', 'auto_copy')),
  status TEXT NOT NULL DEFAULT 'synced' CHECK (status IN ('synced', 'drifted', 'error')),
  last_synced_sha256 TEXT NOT NULL,
  last_synced_at TEXT NOT NULL CHECK (length(trim(last_synced_at)) > 0),
  error_message TEXT,
  UNIQUE (asset_kind, asset_id, target_cli)
);

CREATE TABLE asset_sync_settings (
  target_cli TEXT PRIMARY KEY NOT NULL CHECK (target_cli IN ('claude-code', 'codex', 'opencode', 'pi', 'cursor', 'antigravity')),
  auto_sync_skills INTEGER NOT NULL DEFAULT 0 CHECK (auto_sync_skills IN (0, 1)),
  auto_sync_mcp INTEGER NOT NULL DEFAULT 0 CHECK (auto_sync_mcp IN (0, 1)),
  auto_sync_memory INTEGER NOT NULL DEFAULT 0 CHECK (auto_sync_memory IN (0, 1)),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);

CREATE TABLE scenario_profiles (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description TEXT NOT NULL DEFAULT '',
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  preferred_domain TEXT CHECK (preferred_domain IS NULL OR preferred_domain IN ('engineering', 'office')),
  default_role_id TEXT REFERENCES roster_agents(id) ON DELETE SET NULL,
  memory_block_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(memory_block_ids_json) AND json_type(memory_block_ids_json) = 'array'),
  mcp_mounts_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(mcp_mounts_json) AND json_type(mcp_mounts_json) = 'array'),
  role_skill_grants_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(role_skill_grants_json) AND json_type(role_skill_grants_json) = 'array'),
  isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'local')),
  model_override TEXT,
  effort_override TEXT CHECK (effort_override IS NULL OR effort_override IN ('low', 'medium', 'high', 'xhigh')),
  auto_approve_plans INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve_plans IN (0, 1)),
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);
`;

export const V3_UNIFIED_WORKBENCH_MIGRATION: SqliteMigration = {
  version: 3,
  name: '0003_v4_unified_workbench',
  sql: V3_UNIFIED_WORKBENCH_SQL,
};

export const V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_SQL = `
CREATE TABLE IF NOT EXISTS channel_turn_queue (
  queue_item_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','dispatching')) DEFAULT 'queued',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channel_turn_queue_channel_seq ON channel_turn_queue(channel_id, status, seq);

ALTER TABLE execution_plans ADD COLUMN previous_plan_id TEXT REFERENCES execution_plans(id) ON DELETE SET NULL;
`;

export const V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION: SqliteMigration = {
  version: 4,
  name: '0004_channel_turn_queue_and_previous_plan',
  sql: V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_SQL,
};

export const V5_SKILLS_ENABLED_SQL = `
ALTER TABLE skills_index ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));
`;

export const V5_SKILLS_ENABLED_MIGRATION: SqliteMigration = {
  version: 5,
  name: '0005_skills_index_enabled',
  sql: V5_SKILLS_ENABLED_SQL,
};

export const V6_OPENMAUS_CHANNEL_DEFAULTS_SQL = `
ALTER TABLE channels ADD COLUMN default_responder_mode TEXT NOT NULL DEFAULT 'auto'
  CHECK (default_responder_mode IN ('auto', 'member'));
ALTER TABLE channels ADD COLUMN default_responder_member_id TEXT
  REFERENCES roster_agents(id) ON DELETE SET NULL;
`;

export const V6_OPENMAUS_CHANNEL_DEFAULTS_MIGRATION: SqliteMigration = {
  version: 6,
  name: '0006_openmaus_channel_defaults',
  sql: V6_OPENMAUS_CHANNEL_DEFAULTS_SQL,
};

export const V7_CHANNEL_ADAPTER_OVERRIDE_SQL = `
ALTER TABLE channels ADD COLUMN session_adapter_override TEXT
  CHECK (session_adapter_override IS NULL OR session_adapter_override IN ('claude-code', 'codex', 'opencode', 'pi'));
`;

export const V7_CHANNEL_ADAPTER_OVERRIDE_MIGRATION: SqliteMigration = {
  version: 7,
  name: '0007_channel_adapter_override',
  sql: V7_CHANNEL_ADAPTER_OVERRIDE_SQL,
};

// M1 验收台（07-FINAL-DESIGN §7）：hunk 级接受/拒绝决定持久化。
// 语义 = 合入时跳过（被拒 hunk 仍留在集成工作树，不丢弃）。
export const V8_PLAN_HUNK_DECISIONS_SQL = `
CREATE TABLE plan_hunk_decisions (
  plan_id TEXT NOT NULL REFERENCES execution_plans(id) ON DELETE CASCADE,
  hunk_key TEXT NOT NULL CHECK (length(trim(hunk_key)) > 0),
  decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected')),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  PRIMARY KEY (plan_id, hunk_key)
);
`;

export const V8_PLAN_HUNK_DECISIONS_MIGRATION: SqliteMigration = {
  version: 8,
  name: '0008_plan_hunk_decisions',
  sql: V8_PLAN_HUNK_DECISIONS_SQL,
};

// M1 复核 P2-1：持久化「经批量接受」标记，防退出/刷新绕过批量确认道。
export const V9_PLAN_HUNK_DECISIONS_VIA_BULK_SQL = `
ALTER TABLE plan_hunk_decisions ADD COLUMN via_bulk INTEGER NOT NULL DEFAULT 0 CHECK (via_bulk IN (0, 1));
`;

export const V9_PLAN_HUNK_DECISIONS_VIA_BULK_MIGRATION: SqliteMigration = {
  version: 9,
  name: '0009_plan_hunk_decisions_via_bulk',
  sql: V9_PLAN_HUNK_DECISIONS_VIA_BULK_SQL,
};

// M3 C4-A：需求卡补「未决」栏（07 §4 S5 五栏之一；V1 表结构漏列）。
export const V10_REQUIREMENT_CARD_UNRESOLVED_SQL = `
ALTER TABLE requirement_cards ADD COLUMN unresolved_json TEXT NOT NULL DEFAULT '[]' CHECK (
  json_valid(unresolved_json)
  AND json_type(unresolved_json) = 'array'
);
`;

export const V10_REQUIREMENT_CARD_UNRESOLVED_MIGRATION: SqliteMigration = {
  version: 10,
  name: '0010_requirement_card_unresolved',
  sql: V10_REQUIREMENT_CARD_UNRESOLVED_SQL,
};

export const V11_ROSTER_DEFAULT_STANCE_SQL = `
ALTER TABLE roster_agents ADD COLUMN default_stance TEXT NOT NULL DEFAULT 'neutral'
  CHECK (default_stance IN ('pro', 'con', 'neutral'));
`;

export const V11_ROSTER_DEFAULT_STANCE_MIGRATION: SqliteMigration = {
  version: 11,
  name: '0011_roster_default_stance',
  sql: V11_ROSTER_DEFAULT_STANCE_SQL,
};

export const V12_TASK_ROUTING_GROUPS_SQL = `
ALTER TABLE roster_agents ADD COLUMN extended_reasoning_effort TEXT
  CHECK (extended_reasoning_effort IS NULL OR extended_reasoning_effort IN ('low', 'medium', 'high', 'xhigh', 'max', 'ultra'));
ALTER TABLE roster_agents ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'workspace_write'
  CHECK (permission_mode IN ('readonly_review', 'workspace_write'));
ALTER TABLE roster_agents ADD COLUMN execution_target TEXT NOT NULL DEFAULT 'headless_cli'
  CHECK (execution_target IN ('headless_cli', 'antigravity_ide'));

UPDATE roster_agents SET extended_reasoning_effort = reasoning_effort WHERE reasoning_effort IS NOT NULL;
UPDATE roster_agents
SET permission_mode = 'readonly_review'
WHERE is_builtin_preset = 1 AND id IN ('preset_architect', 'preset_code_reviewer', 'preset_data_compliance');

ALTER TABLE channels ADD COLUMN extended_session_effort_override TEXT
  CHECK (extended_session_effort_override IS NULL OR extended_session_effort_override IN ('low', 'medium', 'high', 'xhigh', 'max', 'ultra'));
UPDATE channels SET extended_session_effort_override = session_effort_override WHERE session_effort_override IS NOT NULL;

CREATE TABLE task_routing_groups (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  note TEXT NOT NULL DEFAULT '',
  main_planner_role_id TEXT NOT NULL CHECK (length(trim(main_planner_role_id)) > 0),
  fallback_planner_role_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(fallback_planner_role_ids_json)
    AND json_type(fallback_planner_role_ids_json) = 'array'
  ),
  classifier_config_json TEXT NOT NULL DEFAULT '{}' CHECK (
    json_valid(classifier_config_json)
    AND json_type(classifier_config_json) = 'object'
  ),
  candidate_role_pool_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(candidate_role_pool_json)
    AND json_type(candidate_role_pool_json) = 'array'
  ),
  rules_json TEXT NOT NULL DEFAULT '[]' CHECK (
    json_valid(rules_json)
    AND json_type(rules_json) = 'array'
  ),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);
CREATE UNIQUE INDEX idx_task_routing_groups_scope ON task_routing_groups (ifnull(workspace_id, '__global__'));

CREATE TABLE task_routing_group_revisions (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  routing_group_id TEXT NOT NULL REFERENCES task_routing_groups(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  source TEXT NOT NULL CHECK (source IN ('seed', 'manual', 'nl_compile', 'rollback', 'recommended_team')),
  summary TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL CHECK (
    json_valid(snapshot_json)
    AND json_type(snapshot_json) = 'object'
  ),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  UNIQUE (routing_group_id, revision)
);
CREATE INDEX idx_task_routing_revisions_group ON task_routing_group_revisions (routing_group_id, revision DESC);
`;

export const V12_TASK_ROUTING_GROUPS_MIGRATION: SqliteMigration = {
  version: 12,
  name: '0012_task_routing_groups',
  sql: V12_TASK_ROUTING_GROUPS_SQL,
};

export const V13_ANTIGRAVITY_ADAPTER_SQL = `
-- 1. Rebuild roster_agents with 'antigravity' in adapter_id CHECK constraint
CREATE TABLE roster_agents_v13 (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  avatar TEXT CHECK (avatar IS NULL OR length(trim(avatar)) > 0),
  specialty_summary TEXT NOT NULL DEFAULT '',
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('claude-code', 'codex', 'opencode', 'pi', 'antigravity')),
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
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  monogram TEXT CHECK (monogram IS NULL OR length(trim(monogram)) <= 4),
  domain TEXT NOT NULL DEFAULT 'engineering' CHECK (domain IN ('engineering', 'office')),
  can_delegate INTEGER NOT NULL DEFAULT 0 CHECK (can_delegate IN (0, 1)),
  reasoning_effort TEXT CHECK (reasoning_effort IS NULL OR reasoning_effort IN ('low', 'medium', 'high', 'xhigh')),
  default_stance TEXT NOT NULL DEFAULT 'neutral' CHECK (default_stance IN ('pro', 'con', 'neutral')),
  extended_reasoning_effort TEXT CHECK (extended_reasoning_effort IS NULL OR extended_reasoning_effort IN ('low', 'medium', 'high', 'xhigh', 'max', 'ultra')),
  permission_mode TEXT NOT NULL DEFAULT 'workspace_write' CHECK (permission_mode IN ('readonly_review', 'workspace_write')),
  execution_target TEXT NOT NULL DEFAULT 'headless_cli' CHECK (execution_target IN ('headless_cli', 'antigravity_ide'))
);
INSERT INTO roster_agents_v13 (
  id, display_name, avatar, specialty_summary, adapter_id, model, persona_prompt,
  skill_ids_json, mcp_refs_json, default_trust_mode, memo_path, is_builtin_preset,
  enabled, created_at, updated_at, monogram, domain, can_delegate, reasoning_effort,
  default_stance, extended_reasoning_effort, permission_mode, execution_target
)
SELECT
  id, display_name, avatar, specialty_summary, adapter_id, model, persona_prompt,
  skill_ids_json, mcp_refs_json, default_trust_mode, memo_path, is_builtin_preset,
  enabled, created_at, updated_at, monogram, domain, can_delegate, reasoning_effort,
  default_stance, extended_reasoning_effort, permission_mode, execution_target
FROM roster_agents;
DROP TABLE roster_agents;
ALTER TABLE roster_agents_v13 RENAME TO roster_agents;
CREATE INDEX idx_roster_agents_adapter ON roster_agents (adapter_id);

-- 2. Rebuild subtask_runs with 'antigravity' in adapter_id CHECK constraint
CREATE TABLE subtask_runs_v13 (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  subtask_id TEXT NOT NULL REFERENCES subtasks(id) ON DELETE CASCADE,
  process_run_id TEXT REFERENCES process_runs(id) ON DELETE SET NULL,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('claude-code', 'codex', 'opencode', 'pi', 'antigravity')),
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
INSERT INTO subtask_runs_v13 (
  id, subtask_id, process_run_id, attempt_number, adapter_id, cli_session_id, status,
  summary, verify_exit_code, verify_output_tail, out_of_scope_paths_json,
  reviewer_feedback, failure_reason, error_message, started_at, finished_at
)
SELECT
  id, subtask_id, process_run_id, attempt_number, adapter_id, cli_session_id, status,
  summary, verify_exit_code, verify_output_tail, out_of_scope_paths_json,
  reviewer_feedback, failure_reason, error_message, started_at, finished_at
FROM subtask_runs;
DROP TABLE subtask_runs;
ALTER TABLE subtask_runs_v13 RENAME TO subtask_runs;
CREATE INDEX idx_subtask_runs_subtask ON subtask_runs (subtask_id, attempt_number);

-- 3. Rebuild permission_requests with 'antigravity' in adapter_id CHECK constraint
CREATE TABLE permission_requests_v13 (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  run_id TEXT NOT NULL CHECK (length(trim(run_id)) > 0),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 1 AND 256 AND substr(session_id, 1, 1) != '-'),
  process_run_id TEXT REFERENCES process_runs(id) ON DELETE SET NULL,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT REFERENCES channels(id) ON DELETE CASCADE,
  subtask_id TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  agent_id TEXT CHECK (agent_id IS NULL OR length(trim(agent_id)) > 0),
  adapter_id TEXT NOT NULL CHECK (adapter_id IN ('claude-code', 'codex', 'opencode', 'pi', 'antigravity')),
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
INSERT INTO permission_requests_v13 (
  id, run_id, session_id, process_run_id, workspace_id, channel_id, subtask_id, agent_id,
  adapter_id, tool_name, category, description, target_paths_json, command, raw_input_json,
  status, decision, resolution_reason, created_at, resolved_at
)
SELECT
  id, run_id, session_id, process_run_id, workspace_id, channel_id, subtask_id, agent_id,
  adapter_id, tool_name, category, description, target_paths_json, command, raw_input_json,
  status, decision, resolution_reason, created_at, resolved_at
FROM permission_requests;
DROP TABLE permission_requests;
ALTER TABLE permission_requests_v13 RENAME TO permission_requests;
CREATE INDEX idx_permission_requests_status ON permission_requests (status, created_at);
CREATE INDEX idx_permission_requests_run ON permission_requests (run_id);

-- 4. Rebuild channels with 'antigravity' in session_adapter_override CHECK constraint
CREATE TABLE channels_v13 (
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
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  active_scenario_id TEXT CHECK (active_scenario_id IS NULL OR length(trim(active_scenario_id)) > 0),
  isolation_mode TEXT NOT NULL DEFAULT 'worktree' CHECK (isolation_mode IN ('worktree', 'local')),
  rfc_rule TEXT NOT NULL DEFAULT 'debate' CHECK (rfc_rule IN ('debate', 'audit', 'roundtable')),
  default_role_id TEXT CHECK (default_role_id IS NULL OR length(trim(default_role_id)) > 0),
  session_model_override TEXT CHECK (session_model_override IS NULL OR length(trim(session_model_override)) > 0),
  session_effort_override TEXT CHECK (session_effort_override IS NULL OR session_effort_override IN ('low', 'medium', 'high', 'xhigh')),
  auto_approve_plans INTEGER NOT NULL DEFAULT 0 CHECK (auto_approve_plans IN (0, 1)),
  default_responder_mode TEXT NOT NULL DEFAULT 'auto' CHECK (default_responder_mode IN ('auto', 'member')),
  default_responder_member_id TEXT REFERENCES roster_agents(id) ON DELETE SET NULL,
  session_adapter_override TEXT CHECK (session_adapter_override IS NULL OR session_adapter_override IN ('claude-code', 'codex', 'opencode', 'pi', 'antigravity')),
  extended_session_effort_override TEXT CHECK (extended_session_effort_override IS NULL OR extended_session_effort_override IN ('low', 'medium', 'high', 'xhigh', 'max', 'ultra')),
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
INSERT INTO channels_v13 (
  id, workspace_id, type, title, planner_agent_id, active_plan_id, room_mode, scenario_prompt,
  max_auto_turns, auto_turns_remaining, is_paused_for_user, template_id, created_at, updated_at,
  pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id, session_model_override,
  session_effort_override, auto_approve_plans, default_responder_mode, default_responder_member_id,
  session_adapter_override, extended_session_effort_override
)
SELECT
  id, workspace_id, type, title, planner_agent_id, active_plan_id, room_mode, scenario_prompt,
  max_auto_turns, auto_turns_remaining, is_paused_for_user, template_id, created_at, updated_at,
  pinned, active_scenario_id, isolation_mode, rfc_rule, default_role_id, session_model_override,
  session_effort_override, auto_approve_plans, default_responder_mode, default_responder_member_id,
  session_adapter_override, extended_session_effort_override
FROM channels;
DROP TABLE channels;
ALTER TABLE channels_v13 RENAME TO channels;
CREATE INDEX idx_channels_workspace ON channels (workspace_id, type);
`;

export const V13_ANTIGRAVITY_ADAPTER_MIGRATION: SqliteMigration = {
  version: 13,
  name: '0013_antigravity_adapter',
  sql: V13_ANTIGRAVITY_ADAPTER_SQL,
  disableForeignKeys: true,
};

export const DEFAULT_MIGRATIONS: readonly SqliteMigration[] = [
  V1_INITIAL_SCHEMA_MIGRATION,
  V2_EXECUTION_PLAN_PR_FIELDS_MIGRATION,
  V3_UNIFIED_WORKBENCH_MIGRATION,
  V4_CHANNEL_QUEUE_AND_PREVIOUS_PLAN_MIGRATION,
  V5_SKILLS_ENABLED_MIGRATION,
  V6_OPENMAUS_CHANNEL_DEFAULTS_MIGRATION,
  V7_CHANNEL_ADAPTER_OVERRIDE_MIGRATION,
  V8_PLAN_HUNK_DECISIONS_MIGRATION,
  V9_PLAN_HUNK_DECISIONS_VIA_BULK_MIGRATION,
  V10_REQUIREMENT_CARD_UNRESOLVED_MIGRATION,
  V11_ROSTER_DEFAULT_STANCE_MIGRATION,
  V12_TASK_ROUTING_GROUPS_MIGRATION,
  V13_ANTIGRAVITY_ADAPTER_MIGRATION,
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

  const hasFkToggleMigration = prepared.some(({ migration }) => migration.disableForeignKeys === true);

  if (hasFkToggleMigration) {
    store.withTransaction(() => {
      store.exec(CREATE_SCHEMA_MIGRATIONS_SQL);
    });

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
      let appliedByPeer: AppliedMigrationRecord | undefined;
      const runMigrationStep = (): void => {
        store.withTransaction(() => {
          const race = queryAppliedMigrations(store).find((r) => r.version === migration.version);
          if (race !== undefined) {
            verifyAppliedMigrationRecord(race, migration, checksum);
            appliedByPeer = race;
            return;
          }
          store.exec(migration.sql);
          if (migration.disableForeignKeys === true) {
            const fkViolations = store.queryAll<Record<string, unknown>>('PRAGMA foreign_key_check');
            if (fkViolations.length > 0) {
              throw new Error(
                `Foreign key check failed after migration ${migration.version} (${migration.name}): ${JSON.stringify(fkViolations.slice(0, 5))}`,
              );
            }
          }
          store.run(
            'INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
            migration.version,
            migration.name,
            checksum,
            appliedAt,
          );
        });
      };
      if (migration.disableForeignKeys === true) {
        store.exec('PRAGMA foreign_keys = OFF');
        try {
          runMigrationStep();
        } finally {
          store.exec('PRAGMA foreign_keys = ON');
        }
      } else {
        runMigrationStep();
      }
      if (appliedByPeer !== undefined) {
        appliedByVersion.set(migration.version, appliedByPeer);
        continue;
      }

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
  }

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
      const record = { version: migration.version, name: migration.name, checksum, appliedAt };
      appliedByVersion.set(migration.version, record);
      newlyApplied.push(record);
    }
    return newlyApplied;
  });
}
