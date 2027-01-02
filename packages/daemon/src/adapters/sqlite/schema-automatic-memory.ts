/** Store references, never copy message bodies, credentials or event payloads into the inbox. */
export const AUTOMATIC_MEMORY_SQL = `
CREATE TABLE memory_inputs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  message_id INTEGER UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  event_seq INTEGER UNIQUE REFERENCES events_log(seq_id) ON DELETE CASCADE,
  CHECK((message_id IS NULL) <> (event_seq IS NULL))
);
CREATE INDEX idx_memory_inputs_workspace ON memory_inputs(workspace_id,seq);
CREATE TRIGGER memory_message_insert AFTER INSERT ON messages
 WHEN NEW.sender_type IN ('user','agent')
 AND coalesce(json_extract(NEW.metadata_json,'$.offstage'),0)=0
 AND coalesce(json_extract(NEW.metadata_json,'$.toolOnlyTurn'),0)=0
 AND json_extract(NEW.metadata_json,'$.failureReason') IS NULL
BEGIN
 INSERT INTO memory_inputs(workspace_id,message_id)
 SELECT workspace_id, NEW.id FROM channels WHERE id=NEW.channel_id AND type='planner';
END;
CREATE TRIGGER memory_event_insert AFTER INSERT ON events_log
 WHEN NEW.event_type IN ('plan.merged','subtask_run.finished','workspace.lesson_promotion_ready')
BEGIN
 INSERT INTO memory_inputs(workspace_id,event_seq)
 SELECT id, NEW.seq_id FROM workspaces WHERE id=NEW.workspace_id;
END;
CREATE TABLE automatic_memory (
  id TEXT NOT NULL, version INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  source_seq INTEGER NOT NULL,
  record_json TEXT NOT NULL CHECK(json_valid(record_json)),
  PRIMARY KEY (id,version)
);
CREATE INDEX idx_automatic_memory_workspace ON automatic_memory(workspace_id,source_seq);
CREATE TABLE memory_schedule (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL CHECK(json_valid(state_json))
);
CREATE TABLE memory_batches (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL,
  record_json TEXT NOT NULL CHECK(json_valid(record_json)),
  PRIMARY KEY (workspace_id,first_seq,last_seq)
);
CREATE TABLE memory_deliveries (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL, run_id TEXT PRIMARY KEY,
  versions_json TEXT NOT NULL CHECK(json_valid(versions_json))
);
CREATE INDEX idx_memory_deliveries_session ON memory_deliveries(session_id);
`;
