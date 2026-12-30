import type { SqliteMigration } from './schema-foundation-migrations.js';

export const V17_SPEC_TRACE_TOURNAMENTS_AND_DECISIONS_MIGRATION: SqliteMigration = {
  version: 17,
  name: '0017_spec_trace_tournaments_and_decisions',
  sql: `
ALTER TABLE execution_plans ADD COLUMN verification_evidence_json TEXT CHECK (verification_evidence_json IS NULL OR (json_valid(verification_evidence_json) AND json_type(verification_evidence_json) = 'object'));
ALTER TABLE execution_plans ADD COLUMN clause_trace_json TEXT CHECK (clause_trace_json IS NULL OR (json_valid(clause_trace_json) AND json_type(clause_trace_json) = 'object'));
ALTER TABLE subtasks ADD COLUMN readonly_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(readonly_paths_json) AND json_type(readonly_paths_json) = 'array');
ALTER TABLE subtasks ADD COLUMN clause_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(clause_ids_json) AND json_type(clause_ids_json) = 'array');
ALTER TABLE requirement_cards ADD COLUMN acceptance_criteria_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(acceptance_criteria_json) AND json_type(acceptance_criteria_json) = 'array');
ALTER TABLE requirement_cards ADD COLUMN clauses_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(clauses_json) AND json_type(clauses_json) = 'array');
CREATE TABLE workspace_deliberate_decisions (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0), workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  plan_id TEXT REFERENCES execution_plans(id) ON DELETE SET NULL, requirement_card_id TEXT REFERENCES requirement_cards(id) ON DELETE SET NULL,
  decision_key TEXT NOT NULL CHECK (length(trim(decision_key)) > 0), title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  rationale TEXT NOT NULL DEFAULT '', rejected_alternatives_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(rejected_alternatives_json) AND json_type(rejected_alternatives_json) = 'array'),
  source_message_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_message_ids_json) AND json_type(source_message_ids_json) = 'array'),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0), updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (workspace_id, decision_key)
);
CREATE INDEX idx_workspace_deliberate_decisions_ws ON workspace_deliberate_decisions (workspace_id, status, updated_at DESC);
CREATE TABLE prototype_tournaments (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(id)) > 0), workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, plan_id TEXT REFERENCES execution_plans(id) ON DELETE SET NULL,
  title TEXT NOT NULL CHECK (length(trim(title)) > 0), prompt TEXT NOT NULL CHECK (length(trim(prompt)) > 0),
  base_ref TEXT NOT NULL CHECK (length(trim(base_ref)) > 0), status TEXT NOT NULL CHECK (status IN ('running', 'ready', 'promoted', 'discarded')),
  candidates_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(candidates_json) AND json_type(candidates_json) = 'array'),
  winner_candidate_id TEXT CHECK (winner_candidate_id IS NULL OR length(trim(winner_candidate_id)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0), updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
);
CREATE INDEX idx_prototype_tournaments_ws ON prototype_tournaments (workspace_id, created_at DESC);`,
};
