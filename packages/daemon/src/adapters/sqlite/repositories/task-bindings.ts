import {
  ChannelTasksResponseSchema,
  TaskRoutingGroupSchema,
  type TaskRoutingGroup,
} from '@agent-delegate/contracts';
import type { TaskBindingsPort, TaskRequest } from '../../../ports/task-bindings.js';
import { DaemonServiceError } from '../../../ports/service-errors.js';
import type { SqliteStoreLike } from '../row-normalizer.js';
export class TaskBindings implements TaskBindingsPort {
  constructor(private store: SqliteStoreLike) {}
  running(channelId: string, runId: string) {
    return (
      this.store.queryOne<{ id: number }>(
        `SELECT json_extract(payload,'$.receipt.taskMessageId') id FROM delegation_steps
   WHERE channel_id=? AND json_extract(payload,'$.driverRunId')=? AND json_extract(payload,'$.phase')='writing'`,
        channelId,
        runId,
      )?.id ?? null
    );
  }
  list(channelId: string) {
    const tasks = this.store.queryAll(
      `SELECT task_id taskId,substr(m.content,1,96) title,
   json_extract(snapshot,'$.id') groupId,json_extract(snapshot,'$.name') groupName,
   json_extract(snapshot,'$.revision') revision,b.version FROM task_bindings b
   JOIN messages m ON m.id=b.task_id AND m.channel_id=b.channel_id
   WHERE b.channel_id=? AND version=(SELECT max(version) FROM task_bindings WHERE task_id=b.task_id)
   ORDER BY task_id DESC`,
      channelId,
    );
    const corrections = this.store.queryAll(
      `SELECT message_id messageId,target_id targetTaskId FROM task_corrections t
    JOIN messages m ON t.message_id=m.id WHERE m.channel_id=? AND t.rowid=(SELECT max(rowid) FROM task_corrections WHERE message_id=m.id) ORDER BY t.rowid`,
      channelId,
    );
    const queued = this.store.queryAll<{ legacy: number }>(
      `SELECT queue_item_id queueItemId,substr(json_extract(payload_json,'$.content'),1,96) title,
   target_id targetTaskId, coalesce(json_extract(payload_json,'$.legacyUnconfirmed'),0) legacy,
   coalesce(r.version,1) version,json_extract(snapshot,'$.name') groupName
   FROM channel_turn_queue q LEFT JOIN task_requests r ON r.queue_id=q.queue_item_id AND r.channel_id=q.channel_id
   WHERE q.channel_id=? AND status='queued' AND r.message_id IS NULL ORDER BY q.seq`,
      channelId,
    );
    return ChannelTasksResponseSchema.parse({
      tasks,
      corrections,
      queued: queued.map(({ legacy, ...item }) => ({ ...item, legacyUnconfirmed: !!legacy })),
    });
  }
  request(channelId: string, key: string, queued = false): TaskRequest | null {
    const row = this.store.queryOne<{
      request_id: string;
      fingerprint: string;
      target_id: number | null;
      snapshot: string | null;
      selection_version: number;
      binding_version: number;
      message_id: number | null;
      queue_id: string | null;
    }>(
      'SELECT * FROM task_requests WHERE channel_id=? AND ' +
        (queued ? 'queue_id' : 'request_id') +
        '=?',
      channelId,
      key,
    );
    if (!row) return null;
    return {
      channelId,
      requestId: row.request_id,
      fingerprint: row.fingerprint,
      targetId: row.target_id,
      group: row.snapshot ? TaskRoutingGroupSchema.parse(JSON.parse(row.snapshot)) : null,
      selectionVersion: row.selection_version,
      bindingVersion: row.binding_version,
      messageId: row.message_id,
      queueId: row.queue_id,
    };
  }
  retarget(r: TaskRequest, version: number) {
    const queued = this.store.run(
      `UPDATE channel_turn_queue SET payload_json=json_remove(payload_json,'$.legacyUnconfirmed')
     WHERE channel_id=? AND queue_item_id=? AND status='queued' AND json_extract(payload_json,'$.dispatchedMessageId') IS NULL`,
      r.channelId,
      r.queueId,
    );
    if (!queued.changes) throw new DaemonServiceError(409, 'TASK_CONFLICT', '请求已开始执行。');
    if (!this.request(r.channelId, r.requestId)) this.record(r);
    const result = this.store.run(
      `UPDATE task_requests SET target_id=?,snapshot=?,selection_version=?,binding_version=?,version=version+1
    WHERE channel_id=? AND queue_id=? AND version=? AND message_id IS NULL`,
      r.targetId,
      r.group ? JSON.stringify(r.group) : null,
      r.selectionVersion,
      r.bindingVersion,
      r.channelId,
      r.queueId,
      version,
    );
    if (!result.changes) throw new DaemonServiceError(409, 'TASK_CONFLICT', '排队归属已更新。');
  }
  record(r: TaskRequest) {
    const result = this.store.run(
      `INSERT INTO task_requests(channel_id,request_id,fingerprint,target_id,snapshot,selection_version,binding_version,message_id,queue_id)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(channel_id,request_id) DO UPDATE SET message_id=excluded.message_id
    WHERE task_requests.message_id IS NULL AND task_requests.fingerprint=excluded.fingerprint AND task_requests.queue_id IS excluded.queue_id`,
      r.channelId,
      r.requestId,
      r.fingerprint,
      r.targetId,
      r.group ? JSON.stringify(r.group) : null,
      r.selectionVersion,
      r.bindingVersion,
      r.messageId,
      r.queueId,
    );
    if (!result.changes)
      throw new DaemonServiceError(409, 'REQUEST_CONFLICT', '提交编号已被使用。');
  }
  bind(
    channelId: string,
    taskId: number,
    version: number,
    group: TaskRoutingGroup,
    selectionVersion: number,
  ) {
    this.store.run(
      'INSERT INTO task_bindings(channel_id,task_id,version,snapshot,selection_version,created_at) VALUES(?,?,?,?,?,?)',
      channelId,
      taskId,
      version,
      JSON.stringify(group),
      selectionVersion,
      new Date().toISOString(),
    );
  }
  correct(channelId: string, messageId: number, taskId: number, targetId: number | null) {
    const message = this.store.queryOne(
      `SELECT id FROM messages WHERE id=? AND channel_id=? AND sender_type='user'
     AND coalesce((SELECT coalesce(target_id,message_id) FROM task_corrections WHERE message_id=messages.id ORDER BY rowid DESC LIMIT 1),json_extract(metadata_json,'$.routingReceipt.taskMessageId'),id)=?`,
      messageId,
      channelId,
      taskId,
    );
    if (!message) throw new DaemonServiceError(409, 'TASK_CONFLICT', '原消息不属于选定的任务。');
    this.store.run(
      'INSERT INTO task_corrections(message_id,original_id,target_id,created_at) VALUES(?,?,?,?)',
      messageId,
      taskId,
      targetId,
      new Date().toISOString(),
    );
  }
}
