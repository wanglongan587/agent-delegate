// Archive the last fenced checkpoint atomically with releasing its write slot.
export const RECOVERY_SQL = `
CREATE TABLE delegation_attempts (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  attempt TEXT NOT NULL, slot TEXT NOT NULL, revision INTEGER NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  PRIMARY KEY(channel_id,slot,attempt)
);
CREATE TRIGGER archive_delegation_attempt BEFORE DELETE ON delegation_steps
WHEN EXISTS(SELECT 1 FROM channels WHERE id=OLD.channel_id)
BEGIN
  INSERT INTO delegation_attempts(channel_id,attempt,slot,revision,payload)
  VALUES(OLD.channel_id,OLD.attempt,OLD.slot,OLD.revision,OLD.payload);
END;
`;
