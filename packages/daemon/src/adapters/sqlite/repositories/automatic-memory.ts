import type {
  MemoryRepository,
  MemoryRecord,
  MemoryState,
  MemoryVersion,
  MemoryInput,
  MemoryBatch,
} from '../../../ports/automatic-memory.js';
import type { SqliteStoreLike } from '../row-normalizer.js';

type Row = { record_json: string };
const read = <T>(row: Row | null): T | null => (row ? (JSON.parse(row.record_json) as T) : null);

export class SqliteMemoryRepository implements MemoryRepository {
  constructor(private store: SqliteStoreLike) {}
  findMessage(ws: string, messageId: number) {
    return this.store.queryOne<MemoryInput>(
      `SELECT i.seq,i.message_id AS ref,'user' AS kind,substr(m.content,1,2049) AS text
      FROM memory_inputs i JOIN messages m ON m.id=i.message_id
      WHERE i.workspace_id=? AND i.message_id=? AND m.sender_type='user'`,
      ws,
      messageId,
    );
  }
  conflicts() {
    return this.store.queryAll<{
      workspaceId: string;
      entryId: string;
    }>(`SELECT workspace_id as workspaceId,id as entryId
 FROM automatic_memory a WHERE json_extract(record_json,'$.conflict') IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM automatic_memory b WHERE b.id=a.id AND b.version>a.version)`);
  }
  atomic<T>(fn: () => T) {
    return this.store.withTransaction(fn);
  }
  inputs(ws: string, after: number, limit: number) {
    return this.store
      .queryAll<MemoryInput>(
        `
 SELECT i.seq,coalesce(i.message_id,i.event_seq) AS ref,
 CASE e.event_type WHEN 'plan.merged' THEN 'plan'
 WHEN 'subtask_run.finished' THEN 'verification'
 WHEN 'workspace.lesson_promotion_ready' THEN 'lesson'
 ELSE m.sender_type END AS kind,
 CASE e.event_type WHEN 'plan.merged' THEN substr(json_extract(e.payload_json,'$.plan.summary'),1,2049)
 WHEN 'subtask_run.finished' THEN CASE WHEN json_extract(e.payload_json,'$.run.verifyExitCode')=0 THEN '验证命令退出码为零' ELSE '' END
 WHEN 'workspace.lesson_promotion_ready' THEN substr(json_extract(e.payload_json,'$.lesson.ruleSummary'),1,2049)
 ELSE substr(m.content,1,2049) END AS text
 FROM memory_inputs i LEFT JOIN messages m ON m.id=i.message_id
 LEFT JOIN events_log e ON e.seq_id=i.event_seq
 WHERE i.workspace_id=? AND i.seq>? ORDER BY i.seq LIMIT ?`,
        ws,
        after,
        limit,
      )
      .map((i) => ({ ...i, text: i.text ?? '' }));
  }
  latest(ws: string, includeShared = false) {
    return this.store
      .queryAll<Row>(
        `SELECT record_json FROM automatic_memory a
 WHERE (workspace_id=? OR (? AND json_extract(record_json,'$.scope')='global' AND NOT json_extract(record_json,'$.deleted')))
 AND NOT EXISTS(SELECT 1 FROM automatic_memory b WHERE b.id=a.id AND b.version>a.version)
 ORDER BY workspace_id=? DESC, json_extract(record_json,'$.manual') DESC, json_extract(record_json,'$.updatedAt') DESC, rowid DESC`,
        ws,
        Number(includeShared),
        ws,
      )
      .map((r) => JSON.parse(r.record_json) as MemoryRecord);
  }
  previous(ws: string, id: string, version: number) {
    return read<MemoryRecord>(
      this.store.queryOne<Row>(
        'SELECT record_json FROM automatic_memory WHERE workspace_id=? AND id=? AND version=?',
        ws,
        id,
        version,
      ),
    );
  }
  append(ws: string, entry: MemoryRecord) {
    this.store.run(
      'INSERT INTO automatic_memory(id,version,workspace_id,source_seq,record_json) VALUES (?,?,?,?,?)',
      entry.id,
      entry.version,
      ws,
      entry.seq,
      JSON.stringify(entry),
    );
  }
  state(ws: string) {
    return read<MemoryState>(
      this.store.queryOne<Row>(
        'SELECT state_json AS record_json FROM memory_schedule WHERE workspace_id=?',
        ws,
      ),
    );
  }
  saveState(ws: string, state: MemoryState) {
    this.store.run(
      'INSERT INTO memory_schedule VALUES(?,?) ON CONFLICT(workspace_id) DO UPDATE SET state_json=excluded.state_json',
      ws,
      JSON.stringify(state),
    );
  }
  pending(ws: string) {
    return read<MemoryBatch>(
      this.store.queryOne<Row>(
        `SELECT record_json FROM memory_batches
 WHERE workspace_id=? AND json_extract(record_json,'$.status') IN ('running','saved','uncertain') ORDER BY first_seq LIMIT 1`,
        ws,
      ),
    );
  }
  saveBatch(ws: string, batch: MemoryBatch) {
    this.store.run(
      `INSERT INTO memory_batches VALUES(?,?,?,?) ON CONFLICT(workspace_id,first_seq,last_seq) DO UPDATE SET record_json=excluded.record_json`,
      ws,
      batch.first,
      batch.last,
      JSON.stringify(batch),
    );
  }
  lastDelivery(ws: string) {
    return (
      read<MemoryVersion[]>(
        this.store.queryOne<Row>(
          'SELECT versions_json AS record_json FROM memory_deliveries WHERE workspace_id=? ORDER BY rowid DESC LIMIT 1',
          ws,
        ),
      ) ?? []
    );
  }
  delivered(ws: string, session: string, run: string, versions: MemoryVersion[]) {
    this.store.run(
      'INSERT INTO memory_deliveries VALUES(?,?,?,?)',
      ws,
      session,
      run,
      JSON.stringify(versions),
    );
  }
  stale(session: string, ws: string) {
    return (
      this.store.queryOne(
        `SELECT 1 FROM memory_deliveries d, json_each(d.versions_json) v
 WHERE session_id=? AND (workspace_id<>? OR
 (json_extract(v.value,'$.status')='supplied' AND NOT EXISTS(
 SELECT 1 FROM automatic_memory a WHERE id=json_extract(v.value,'$.id') AND version=json_extract(v.value,'$.version')
 AND NOT EXISTS(SELECT 1 FROM automatic_memory b WHERE b.id=a.id AND b.version>a.version))))
 LIMIT 1`,
        session,
        ws,
      ) !== null
    );
  }
}
