import type { SqliteMigration } from './schema-foundation-migrations.js';

// Older builds validate only migrations they know. Reject their writes, including
// writes from a connection which was already open at upgrade time.
const legacyTables = [
  'events_log',
  'process_runs',
  'workspaces',
  'skills_index',
  'channel_members',
  'messages',
  'room_agent_sessions',
  'requirement_cards',
  'execution_plans',
  'turn_fs_snapshots',
  'worktree_snapshots',
  'diff_review_marks',
  'scenario_profiles',
  'channel_turn_queue',
  'plan_hunk_decisions',
  'task_routing_group_revisions',
  'roster_agents',
  'subtask_runs',
  'permission_requests',
  'channels',
  'subtasks',
  'delegation_steps',
  'workspace_deliberate_decisions',
  'prototype_tournaments',
  'workspace_lessons',
  'workspace_skill_telemetry',
  'task_routing_groups',
];
const guard = legacyTables
  .flatMap((table) =>
    ['INSERT', 'UPDATE', 'DELETE'].map(
      (action) =>
        `CREATE TRIGGER require_writer_${table}_${action} BEFORE ${action} ON ${table}
   WHEN ad_writer_version() < 19 BEGIN SELECT RAISE(ABORT,'Upgrade required'); END;`,
    ),
  )
  .join('\n');

export const delegationMigration: SqliteMigration = {
  version: 19,
  name: '0019_delegation_library',
  disableForeignKeys: true,
  sql: `
CREATE TABLE routing_library (
 id TEXT PRIMARY KEY NOT NULL CHECK(length(trim(id))>0),
 workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
 name TEXT NOT NULL CHECK(length(trim(name))>0),
 note TEXT NOT NULL DEFAULT '',
 main_planner_role_id TEXT NOT NULL CHECK(length(trim(main_planner_role_id))>0),
 fallback_planner_role_ids_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(fallback_planner_role_ids_json)='array'),
 classifier_config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_type(classifier_config_json)='object'),
 candidate_role_pool_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(candidate_role_pool_json)='array'),
 rules_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(rules_json)='array'),
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
 updated_at TEXT NOT NULL CHECK(length(trim(updated_at))>0)
);
INSERT INTO routing_library SELECT * FROM task_routing_groups;
DROP TABLE task_routing_groups;
ALTER TABLE routing_library RENAME TO task_routing_groups;
CREATE TABLE routing_selections (
 workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
 group_id TEXT REFERENCES task_routing_groups(id) ON DELETE SET NULL,
 version INTEGER NOT NULL DEFAULT 1,
 overrides_json TEXT NOT NULL DEFAULT '{}' CHECK(json_type(overrides_json)='object')
);
CREATE UNIQUE INDEX routing_selection_scope ON routing_selections(ifnull(workspace_id,''));
INSERT INTO routing_selections(workspace_id,group_id) SELECT workspace_id,id FROM task_routing_groups;

CREATE TABLE task_bindings (
 channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
 task_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 version INTEGER NOT NULL, snapshot TEXT NOT NULL CHECK(json_valid(snapshot)),
 selection_version INTEGER NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(task_id,version)
);
INSERT INTO task_bindings
 SELECT m.channel_id,m.id,1,r.snapshot_json,1,m.created_at FROM messages m
 JOIN channels c ON c.id=m.channel_id
 JOIN task_routing_group_revisions r
 ON r.routing_group_id=json_extract(m.metadata_json,'$.routingReceipt.routingGroupId')
 AND r.revision=json_extract(m.metadata_json,'$.routingReceipt.routingRevision')
 JOIN task_routing_groups g ON g.id=r.routing_group_id AND (g.workspace_id IS NULL OR g.workspace_id=c.workspace_id)
 WHERE m.sender_type='user' AND coalesce(json_extract(m.metadata_json,'$.routingReceipt.taskMessageId'),m.id)=m.id;
CREATE INDEX task_binding_channel ON task_bindings(channel_id,task_id DESC);
CREATE TABLE task_requests (
 channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE, request_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL, target_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,
 snapshot TEXT CHECK(json_valid(snapshot)), selection_version INTEGER NOT NULL,
 message_id INTEGER UNIQUE REFERENCES messages(id) ON DELETE CASCADE,queue_id TEXT UNIQUE,
 binding_version INTEGER NOT NULL DEFAULT 1, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(channel_id,request_id)
);
CREATE TABLE task_corrections (
 message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 original_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
 target_id INTEGER REFERENCES messages(id) ON DELETE CASCADE,created_at TEXT NOT NULL
);
CREATE INDEX correction_message ON task_corrections(message_id);
UPDATE channel_turn_queue SET payload_json=json_set(payload_json,'$.legacyUnconfirmed',json('true'))
 WHERE json_extract(payload_json,'$.dispatchedMessageId') IS NULL;
${guard}
`,
};
