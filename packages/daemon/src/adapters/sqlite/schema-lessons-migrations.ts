import type { SqliteMigration } from './schema-foundation-migrations.js';

export const V18_WORKSPACE_LESSONS_MIGRATION: SqliteMigration = {
  version: 18,
  name: '0018_workspace_lessons',
  sql: `
CREATE TABLE workspace_lessons (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  pattern_key TEXT NOT NULL CHECK (length(trim(pattern_key)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  category TEXT NOT NULL CHECK (length(trim(category)) > 0),
  rule_summary TEXT NOT NULL CHECK (length(trim(rule_summary)) > 0),
  root_cause TEXT NOT NULL DEFAULT '',
  suggested_check_script TEXT NOT NULL CHECK (length(trim(suggested_check_script)) > 0),
  how_to_fix TEXT NOT NULL CHECK (length(trim(how_to_fix)) > 0),
  distinct_days_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(distinct_days_json) AND json_type(distinct_days_json) = 'array'),
  observation_count INTEGER NOT NULL DEFAULT 1 CHECK (observation_count >= 0),
  status TEXT NOT NULL DEFAULT 'observed' CHECK (status IN ('observed', 'promotion_ready', 'hardened', 'dismissed')),
  samples_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(samples_json) AND json_type(samples_json) = 'array'),
  promoted_at TEXT CHECK (promoted_at IS NULL OR length(trim(promoted_at)) > 0),
  hardened_at TEXT CHECK (hardened_at IS NULL OR length(trim(hardened_at)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (workspace_id, pattern_key)
);
CREATE INDEX idx_workspace_lessons_ws_status ON workspace_lessons (workspace_id, status, updated_at DESC);

CREATE TABLE workspace_skill_telemetry (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  skill_name TEXT NOT NULL CHECK (length(trim(skill_name)) > 0),
  mount_count INTEGER NOT NULL DEFAULT 0 CHECK (mount_count >= 0),
  read_hit_count INTEGER NOT NULL DEFAULT 0 CHECK (read_hit_count >= 0),
  last_mounted_at TEXT CHECK (last_mounted_at IS NULL OR length(trim(last_mounted_at)) > 0),
  last_read_hit_at TEXT CHECK (last_read_hit_at IS NULL OR length(trim(last_read_hit_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  PRIMARY KEY (workspace_id, skill_name)
);
CREATE INDEX idx_workspace_skill_telemetry_ws ON workspace_skill_telemetry (workspace_id, mount_count DESC, read_hit_count ASC);
`,
};
