import type { SqliteStoreLike } from './row-normalizer.js';
import type { SqliteMigration } from './schema-foundation-migrations.js';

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

export const RETIRED_ASSET_HUB_ARCHIVE_TABLE = 'retired_asset_hub_archive';

const RETIRED_ASSET_HUB_ARCHIVABLE_TABLES = [
  { table: 'assets_mcp_servers', keyColumn: 'id' },
  { table: 'assets_memory_blocks', keyColumn: 'id' },
  { table: 'asset_sync_settings', keyColumn: 'target_cli' },
  { table: 'asset_sync_ledger', keyColumn: 'id' },
] as const;

const CREATE_RETIRED_ASSET_HUB_ARCHIVE_SQL = `
CREATE TABLE IF NOT EXISTS retired_asset_hub_archive (
  source_table TEXT NOT NULL CHECK (
    source_table IN (
      'assets_mcp_servers',
      'assets_memory_blocks',
      'asset_sync_settings',
      'asset_sync_ledger'
    )
  ),
  row_key TEXT NOT NULL CHECK (length(trim(row_key)) > 0),
  payload_json TEXT NOT NULL CHECK (
    json_valid(payload_json)
    AND json_type(payload_json) = 'object'
  ),
  archived_at TEXT NOT NULL CHECK (length(trim(archived_at)) > 0),
  PRIMARY KEY (source_table, row_key)
);
`;

const DROP_RETIRED_ASSET_HUB_TABLES_SQL = `
DROP TABLE IF EXISTS asset_sync_ledger;
DROP TABLE IF EXISTS asset_sync_settings;
DROP TABLE IF EXISTS assets_memory_blocks;
DROP TABLE IF EXISTS assets_mcp_servers;
`;

export const V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_SQL = `
-- Always drop rebuildable external-session FTS5/index cache tables.
-- Legacy asset-hub tables (assets_mcp_servers, assets_memory_blocks, asset_sync_settings,
-- asset_sync_ledger) are dropped directly when empty, or atomically archived into
-- retired_asset_hub_archive before dropping when non-empty.
DROP TABLE IF EXISTS native_sessions_fts;
DROP TABLE IF EXISTS native_sessions_index;
`;

function applyV14RetireNativeSessionAndAssetHubTables(store: SqliteStoreLike): void {
  store.withTransaction(() => {
    const existingTables = new Set(
      store
        .queryAll<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('assets_mcp_servers', 'assets_memory_blocks', 'asset_sync_settings', 'asset_sync_ledger')",
        )
        .map((r) => r.name),
    );

    const pendingArchiveEntries: Array<{
      readonly table: (typeof RETIRED_ASSET_HUB_ARCHIVABLE_TABLES)[number]['table'];
      readonly keyColumn: string;
      readonly rows: Record<string, unknown>[];
    }> = [];

    for (const spec of RETIRED_ASSET_HUB_ARCHIVABLE_TABLES) {
      if (!existingTables.has(spec.table)) continue;
      const rows = store.queryAll<Record<string, unknown>>(`SELECT * FROM ${spec.table}`);
      if (rows.length > 0) {
        pendingArchiveEntries.push({ ...spec, rows });
      }
    }

    if (pendingArchiveEntries.length > 0) {
      store.exec(CREATE_RETIRED_ASSET_HUB_ARCHIVE_SQL);
      const archivedAt = new Date().toISOString();
      for (const { table, keyColumn, rows } of pendingArchiveEntries) {
        const expectedPayloads = new Map<string, string>();
        for (const row of rows) {
          const rawKey = row[keyColumn];
          if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
            throw new Error(
              `Cannot archive row from "${table}": missing non-empty primary key "${keyColumn}".`,
            );
          }
          const payloadJson = JSON.stringify(row, (_k, value) =>
            typeof value === 'bigint'
              ? value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(value)
                : value.toString()
              : value,
          );
          store.run(
            `INSERT OR REPLACE INTO ${RETIRED_ASSET_HUB_ARCHIVE_TABLE} (source_table, row_key, payload_json, archived_at)
             VALUES (?, ?, ?, ?)`,
            table,
            rawKey,
            payloadJson,
            archivedAt,
          );
          expectedPayloads.set(rawKey, payloadJson);
        }

        const verifiedRows = store.queryAll<{ row_key: string; payload_json: string }>(
          `SELECT row_key, payload_json FROM ${RETIRED_ASSET_HUB_ARCHIVE_TABLE} WHERE source_table = ?`,
          table,
        );
        const verifiedPayloads = new Map(verifiedRows.map((r) => [r.row_key, r.payload_json]));
        for (const [key, expectedPayload] of expectedPayloads) {
          if (verifiedPayloads.get(key) !== expectedPayload) {
            throw new Error(
              `Archive verification failed for ${table}#${key}; aborting v14 migration without dropping source tables.`,
            );
          }
        }
      }
    }

    // Only drop rebuildable indexes and legacy asset tables after archival & verification succeed.
    store.exec(V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_SQL);
    store.exec(DROP_RETIRED_ASSET_HUB_TABLES_SQL);
  });
}

export const V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_MIGRATION: SqliteMigration = {
  version: 14,
  name: '0014_retire_native_session_and_asset_hub_tables',
  sql: V14_RETIRE_NATIVE_SESSION_AND_ASSET_HUB_TABLES_SQL,
  apply: applyV14RetireNativeSessionAndAssetHubTables,
};

export const V15_SUBTASK_BLOCKED_ESCALATED_SQL = `
CREATE TABLE subtasks_v15 (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0), plan_id TEXT NOT NULL REFERENCES execution_plans(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0), prompt TEXT NOT NULL CHECK (length(trim(prompt)) > 0),
  depends_on_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on_json) AND json_type(depends_on_json) = 'array'),
  assignee_roster_id TEXT REFERENCES roster_agents(id) ON DELETE RESTRICT,
  ephemeral_spec_json TEXT CHECK (ephemeral_spec_json IS NULL OR (json_valid(ephemeral_spec_json) AND json_type(ephemeral_spec_json) = 'object')),
  allow_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(allow_paths_json) AND json_type(allow_paths_json) = 'array'),
  verify_command TEXT CHECK (verify_command IS NULL OR length(trim(verify_command)) > 0), optional INTEGER NOT NULL DEFAULT 0 CHECK (optional IN (0, 1)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'running', 'awaiting_review', 'changes_requested', 'merge_conflict', 'merged', 'paused', 'rate_limited', 'blocked_escalated', 'failed', 'cancelled')),
  base_commit TEXT CHECK (base_commit IS NULL OR length(trim(base_commit)) > 0), subtask_branch TEXT CHECK (subtask_branch IS NULL OR length(trim(subtask_branch)) > 0),
  subtask_worktree_path TEXT CHECK (subtask_worktree_path IS NULL OR length(trim(subtask_worktree_path)) > 0),
  cli_session_id TEXT CHECK (cli_session_id IS NULL OR (length(cli_session_id) BETWEEN 1 AND 256 AND substr(cli_session_id, 1, 1) != '-')),
  sandbox_path TEXT CHECK (sandbox_path IS NULL OR length(trim(sandbox_path)) > 0), latest_summary TEXT, latest_review_feedback TEXT,
  merged_commit TEXT CHECK (merged_commit IS NULL OR length(trim(merged_commit)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0), updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  CHECK ((assignee_roster_id IS NOT NULL AND ephemeral_spec_json IS NULL) OR (assignee_roster_id IS NULL AND ephemeral_spec_json IS NOT NULL))
);
INSERT INTO subtasks_v15 SELECT id, plan_id, title, prompt, depends_on_json, assignee_roster_id, ephemeral_spec_json, allow_paths_json, verify_command, optional, status, base_commit, subtask_branch, subtask_worktree_path, cli_session_id, sandbox_path, latest_summary, latest_review_feedback, merged_commit, created_at, updated_at FROM subtasks;
DROP TABLE subtasks;
ALTER TABLE subtasks_v15 RENAME TO subtasks;
CREATE INDEX idx_subtasks_plan ON subtasks (plan_id);`;

export const V15_SUBTASK_BLOCKED_ESCALATED_MIGRATION: SqliteMigration = {
  version: 15,
  name: '0015_subtask_blocked_escalated',
  sql: V15_SUBTASK_BLOCKED_ESCALATED_SQL,
  disableForeignKeys: true,
};
