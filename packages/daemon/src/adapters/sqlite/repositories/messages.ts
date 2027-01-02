import {
  EntityIdSchema,
  IsoDateTimeSchema,
  type Message,
  type MessageMetadata,
  MessageSchema,
  type MessageSenderType,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  type RoomAgentSession,
  RoomAgentSessionSchema,
} from '@agent-delegate/contracts';
import {
  expectInt,
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface CreateMessageInput {
  channelId: string;
  senderType: MessageSenderType;
  senderAgentId?: string | null;
  content: string;
  metadata?: MessageMetadata;
  createdAt?: string;
}

function mapMessageRow(row: Record<string, unknown>): Message {
  return MessageSchema.parse({
    id: expectInt(row['id'], 'id'),
    channelId: expectString(row['channel_id'], 'channel_id'),
    senderType: expectString(row['sender_type'], 'sender_type'),
    senderAgentId: expectNullableString(row['sender_agent_id'], 'sender_agent_id'),
    content: expectString(row['content'], 'content'),
    metadata: parseJsonColumn<unknown>(row['metadata_json'], 'metadata_json'),
    createdAt: expectString(row['created_at'], 'created_at'),
  });
}

function mapContentOnlyMessageRow(row: Record<string, unknown>): Message {
  const toolOnlyTurn = row['tool_only_turn'] === 1 || row['tool_only_turn'] === true;
  const rawAttachments = row['attachments_json'];
  let attachments: unknown = undefined;
  if (typeof rawAttachments === 'string' && rawAttachments.length > 0) {
    try {
      attachments = JSON.parse(rawAttachments);
    } catch {
      attachments = undefined;
    }
  }
  return MessageSchema.parse({
    id: expectInt(row['id'], 'id'),
    channelId: expectString(row['channel_id'], 'channel_id'),
    senderType: expectString(row['sender_type'], 'sender_type'),
    senderAgentId: expectNullableString(row['sender_agent_id'], 'sender_agent_id'),
    content: expectString(row['content'], 'content'),
    metadata: {
      ...(toolOnlyTurn ? { toolOnlyTurn: true } : {}),
      ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
    },
    createdAt: expectString(row['created_at'], 'created_at'),
  });
}

export class MessagesRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateMessageInput): Message {
    const createdAt = input.createdAt ?? new Date().toISOString();
    // Validate with placeholder positive id before inserting.
    const validated = MessageSchema.parse({
      id: 1,
      channelId: input.channelId,
      senderType: input.senderType,
      senderAgentId: input.senderAgentId ?? null,
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt,
    });

    const res = this.store.run(
      `INSERT INTO messages (channel_id, sender_type, sender_agent_id, content, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      validated.channelId,
      validated.senderType,
      validated.senderAgentId,
      validated.content,
      JSON.stringify(validated.metadata),
      validated.createdAt,
    );

    return MessageSchema.parse({
      ...validated,
      id: res.lastInsertRowid,
    });
  }

  append(input: CreateMessageInput): Message {
    return this.create(input);
  }

  findById(id: number): Message | null {
    const validId = PositiveSafeIntSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapMessageRow(row);
  }

  listDelegation(
    channelId: string,
    filter: { taskId?: number; planId?: string; latestUser?: boolean } = {},
  ): Message[] {
    const args: (string | number)[] = [EntityIdSchema.parse(channelId)];
    let clause =
      "(sender_type='user' OR json_extract(metadata_json,'$.routingReceipt') IS NOT NULL OR json_extract(metadata_json,'$.sourceTaskId') IS NOT NULL)";
    if (filter.taskId !== undefined) {
      // Apply the latest user correction only to task context. The timeline, original
      // routing receipt, previous executor evidence and agent output remain immutable.
      return this.store
        .queryAll<Record<string, unknown>>(
          `
        WITH scoped AS (
          SELECT id,channel_id,sender_type,sender_agent_id,content,created_at,metadata_json,
            CASE WHEN sender_type='user' THEN
              (SELECT coalesce(target_id,message_id) FROM task_corrections WHERE message_id=messages.id ORDER BY rowid DESC LIMIT 1)
            END corrected FROM messages WHERE channel_id=?
        )
        SELECT id,channel_id,sender_type,sender_agent_id,content,created_at,
          CASE WHEN corrected IS NOT NULL AND json_type(metadata_json,'$.routingReceipt')='object'
          THEN json_set(metadata_json,'$.routingReceipt.taskMessageId',corrected) ELSE metadata_json END metadata_json
        FROM scoped WHERE corrected=? OR (corrected IS NULL AND (id=? OR json_extract(metadata_json,'$.routingReceipt.taskMessageId')=?
          OR (sender_type='agent' AND json_extract(metadata_json,'$.sourceTaskId')=?))) ORDER BY id`,
          channelId,
          filter.taskId,
          filter.taskId,
          filter.taskId,
          filter.taskId,
        )
        .map(mapMessageRow);
    } else if (filter.planId) {
      clause =
        "json_extract(metadata_json,'$.planId')=? AND sender_type='system' AND json_extract(metadata_json,'$.sourceTaskId') IS NOT NULL";
      args.push(filter.planId);
    } else if (filter.latestUser)
      clause = "sender_type='user' AND coalesce(json_extract(metadata_json,'$.offstage'),0)=0";
    return this.store
      .queryAll<Record<string, unknown>>(
        `SELECT id,channel_id,sender_type,sender_agent_id,content,metadata_json,created_at FROM messages WHERE channel_id=? AND ${clause} ORDER BY id ${filter.latestUser ? 'DESC LIMIT 1' : 'ASC'}`,
        ...args,
      )
      .map(mapMessageRow);
  }

  listByChannel(channelId: string, options?: { limit?: number }): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    if (options?.limit !== undefined) {
      const limit = PositiveSafeIntSchema.parse(options.limit);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
         FROM messages
         WHERE channel_id = ?
         ORDER BY id ASC
         LIMIT ?`,
        validChannelId,
        limit,
      );
      return rows.map(mapMessageRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE channel_id = ?
       ORDER BY id ASC`,
      validChannelId,
    );
    return rows.map(mapMessageRow);
  }

  listAfterId(
    channelId: string,
    afterMsgId: number,
    limit = 500,
    options?: { readonly fields?: 'full' | 'content_only' },
  ): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAfter = NonNegativeSafeIntSchema.parse(afterMsgId);
    const validLimit = PositiveSafeIntSchema.parse(limit);
    if (options?.fields === 'content_only') {
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT id, channel_id, sender_type, sender_agent_id, content, created_at,
                json_extract(metadata_json, '$.toolOnlyTurn') AS tool_only_turn,
                json_extract(metadata_json, '$.attachments') AS attachments_json
         FROM messages
         WHERE channel_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        validChannelId,
        validAfter,
        validLimit,
      );
      return rows.map(mapContentOnlyMessageRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE channel_id = ? AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
      validChannelId,
      validAfter,
      validLimit,
    );
    return rows.map(mapMessageRow);
  }

  listRecent(channelId: string, limit = 50): Message[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    if (!Number.isFinite(limit)) {
      throw new RangeError('limit must be a finite number.');
    }
    const clampedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, channel_id, sender_type, sender_agent_id, content, metadata_json, created_at
       FROM messages
       WHERE channel_id = ?
       ORDER BY id DESC
       LIMIT ?`,
      validChannelId,
      clampedLimit,
    );
    return rows.reverse().map(mapMessageRow);
  }

  delete(id: number): boolean {
    const validId = PositiveSafeIntSchema.parse(id);
    const res = this.store.run('DELETE FROM messages WHERE id = ?', validId);
    return res.changes > 0;
  }

  mergeMetadata(id: number, patch: Partial<MessageMetadata>): Message | null {
    const validId = PositiveSafeIntSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const nextMsg = MessageSchema.parse({
        ...existing,
        metadata: {
          ...existing.metadata,
          ...patch,
        },
      });
      this.store.run(
        'UPDATE messages SET metadata_json = ? WHERE id = ?',
        JSON.stringify(nextMsg.metadata),
        validId,
      );
      return nextMsg;
    });
  }
}

export interface UpsertRoomAgentSessionInput {
  channelId: string;
  rosterAgentId: string;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  lastSeenMsgId?: number;
  updatedAt?: string;
}

function mapRoomAgentSessionRow(row: Record<string, unknown>): RoomAgentSession {
  return RoomAgentSessionSchema.parse({
    channelId: expectString(row['channel_id'], 'channel_id'),
    rosterAgentId: expectString(row['roster_agent_id'], 'roster_agent_id'),
    cliSessionId: expectNullableString(row['cli_session_id'], 'cli_session_id'),
    sandboxPath: expectNullableString(row['sandbox_path'], 'sandbox_path'),
    lastSeenMsgId: expectInt(row['last_seen_msg_id'], 'last_seen_msg_id'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class RoomAgentSessionsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  upsert(input: UpsertRoomAgentSessionInput): RoomAgentSession {
    const parsed = RoomAgentSessionSchema.parse({
      channelId: input.channelId,
      rosterAgentId: input.rosterAgentId,
      cliSessionId: input.cliSessionId ?? null,
      sandboxPath: input.sandboxPath ?? null,
      lastSeenMsgId: input.lastSeenMsgId ?? 0,
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    });

    this.store.run(
      `INSERT INTO room_agent_sessions (
        channel_id, roster_agent_id, cli_session_id, sandbox_path, last_seen_msg_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(channel_id, roster_agent_id) DO UPDATE SET
        cli_session_id = excluded.cli_session_id,
        sandbox_path = excluded.sandbox_path,
        last_seen_msg_id = excluded.last_seen_msg_id,
        updated_at = excluded.updated_at`,
      parsed.channelId,
      parsed.rosterAgentId,
      parsed.cliSessionId,
      parsed.sandboxPath,
      parsed.lastSeenMsgId,
      parsed.updatedAt,
    );
    return parsed;
  }

  find(channelId: string, rosterAgentId: string): RoomAgentSession | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, cli_session_id, sandbox_path, last_seen_msg_id, updated_at
       FROM room_agent_sessions
       WHERE channel_id = ? AND roster_agent_id = ?`,
      validChannelId,
      validAgentId,
    );
    return row === null ? null : mapRoomAgentSessionRow(row);
  }

  listByChannel(channelId: string): RoomAgentSession[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT channel_id, roster_agent_id, cli_session_id, sandbox_path, last_seen_msg_id, updated_at
       FROM room_agent_sessions
       WHERE channel_id = ?
       ORDER BY roster_agent_id ASC`,
      validChannelId,
    );
    return rows.map(mapRoomAgentSessionRow);
  }

  updateLastSeenMsgId(
    channelId: string,
    rosterAgentId: string,
    lastSeenMsgId: number,
    updatedAt?: string,
  ): RoomAgentSession | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const validMsgId = NonNegativeSafeIntSchema.parse(lastSeenMsgId);
    const ts = IsoDateTimeSchema.parse(updatedAt ?? new Date().toISOString());

    const res = this.store.run(
      `UPDATE room_agent_sessions
       SET last_seen_msg_id = ?, updated_at = ?
       WHERE channel_id = ? AND roster_agent_id = ?`,
      validMsgId,
      ts,
      validChannelId,
      validAgentId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.find(validChannelId, validAgentId);
  }

  clearCliSession(
    channelId: string,
    rosterAgentId: string,
    opts?: { resetLastSeen?: boolean; updatedAt?: string },
  ): RoomAgentSession | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const ts = IsoDateTimeSchema.parse(opts?.updatedAt ?? new Date().toISOString());
    const resetLastSeen = opts?.resetLastSeen === true;

    const res = resetLastSeen
      ? this.store.run(
          `UPDATE room_agent_sessions
           SET cli_session_id = NULL, last_seen_msg_id = 0, updated_at = ?
           WHERE channel_id = ? AND roster_agent_id = ?`,
          ts,
          validChannelId,
          validAgentId,
        )
      : this.store.run(
          `UPDATE room_agent_sessions
           SET cli_session_id = NULL, updated_at = ?
           WHERE channel_id = ? AND roster_agent_id = ?`,
          ts,
          validChannelId,
          validAgentId,
        );
    if (res.changes === 0) {
      return null;
    }
    return this.find(validChannelId, validAgentId);
  }

  delete(channelId: string, rosterAgentId: string): boolean {
    const validChannelId = EntityIdSchema.parse(channelId);
    const validAgentId = EntityIdSchema.parse(rosterAgentId);
    const res = this.store.run(
      'DELETE FROM room_agent_sessions WHERE channel_id = ? AND roster_agent_id = ?',
      validChannelId,
      validAgentId,
    );
    return res.changes > 0;
  }
}
