import {
  type AdapterId,
  AdapterIdSchema,
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  type ReasoningEffort,
  ReasoningEffortSchema,
} from '@agent-delegate/contracts';
import { z } from 'zod/v4';
import {
  expectInt,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export const ChannelTurnQueueStatusSchema = z.enum(['queued', 'dispatching']);
export type ChannelTurnQueueStatus = z.infer<typeof ChannelTurnQueueStatusSchema>;

export const ChannelTurnQueuePayloadSchema = z.object({
  legacyUnconfirmed: z.boolean().optional(),
  content: z.string(),
  roleId: EntityIdSchema.nullable().optional(),
  mentionedAgentIds: z.array(EntityIdSchema).optional(),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  attachmentIds: z.array(EntityIdSchema).optional(),
  adapterOverride: AdapterIdSchema.nullable().optional(),
  modelOverride: NonEmptyStringSchema.nullable().optional(),
  effortOverride: ReasoningEffortSchema.nullable().optional(),
  afterMessageId: NonNegativeSafeIntSchema.nullable().optional(),
  dispatchStartedAt: IsoDateTimeSchema.nullable().optional(),
  dispatchedMessageId: PositiveSafeIntSchema.nullable().optional(),
});
export type ChannelTurnQueuePayload = z.infer<typeof ChannelTurnQueuePayloadSchema>;

export interface ChannelTurnQueueRow {
  readonly legacyUnconfirmed?: boolean;
  readonly queueItemId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly seq: number;
  readonly status: ChannelTurnQueueStatus;
  readonly content: string;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly afterMessageId?: number | null;
  readonly dispatchStartedAt?: string | null;
  readonly dispatchedMessageId?: number | null;
  readonly createdAt: string;
}

export interface EnqueueChannelQueueRowInput {
  readonly queueItemId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly content: string;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly createdAt?: string;
}

export interface MarkChannelQueueDispatchingMeta {
  readonly afterMessageId?: number | null;
  readonly dispatchStartedAt?: string | null;
}

const SELECT_CHANNEL_QUEUE_COLUMNS = `
  queue_item_id, workspace_id, channel_id, seq, payload_json, status, created_at
`;

function serializePayload(payload: ChannelTurnQueuePayload): string {
  const validated = ChannelTurnQueuePayloadSchema.parse(payload);
  return JSON.stringify(validated);
}

function mapChannelQueueRow(row: Record<string, unknown>): ChannelTurnQueueRow {
  const payload = ChannelTurnQueuePayloadSchema.parse(
    parseJsonColumn<unknown>(row['payload_json'], 'payload_json'),
  );
  return {
    queueItemId: EntityIdSchema.parse(expectString(row['queue_item_id'], 'queue_item_id')),
    workspaceId: EntityIdSchema.parse(expectString(row['workspace_id'], 'workspace_id')),
    channelId: EntityIdSchema.parse(expectString(row['channel_id'], 'channel_id')),
    seq: PositiveSafeIntSchema.parse(expectInt(row['seq'], 'seq')),
    status: ChannelTurnQueueStatusSchema.parse(expectString(row['status'], 'status')),
    content: payload.content,
    ...(payload.legacyUnconfirmed ? { legacyUnconfirmed: true } : {}),
    ...(payload.roleId !== undefined ? { roleId: payload.roleId } : {}),
    ...(payload.mentionedAgentIds !== undefined
      ? { mentionedAgentIds: payload.mentionedAgentIds }
      : {}),
    ...(payload.mentionedSkillIds !== undefined
      ? { mentionedSkillIds: payload.mentionedSkillIds }
      : {}),
    ...(payload.attachmentIds !== undefined ? { attachmentIds: payload.attachmentIds } : {}),
    ...(payload.adapterOverride !== undefined ? { adapterOverride: payload.adapterOverride } : {}),
    ...(payload.modelOverride !== undefined ? { modelOverride: payload.modelOverride } : {}),
    ...(payload.effortOverride !== undefined ? { effortOverride: payload.effortOverride } : {}),
    ...(payload.afterMessageId !== undefined ? { afterMessageId: payload.afterMessageId } : {}),
    ...(payload.dispatchStartedAt !== undefined
      ? { dispatchStartedAt: payload.dispatchStartedAt }
      : {}),
    ...(payload.dispatchedMessageId !== undefined
      ? { dispatchedMessageId: payload.dispatchedMessageId }
      : {}),
    createdAt: IsoDateTimeSchema.parse(expectString(row['created_at'], 'created_at')),
  };
}

function toPayloadObject(row: ChannelTurnQueueRow): ChannelTurnQueuePayload {
  return {
    content: row.content,
    ...(row.legacyUnconfirmed ? { legacyUnconfirmed: true } : {}),
    ...(row.roleId !== undefined ? { roleId: row.roleId } : {}),
    ...(row.mentionedAgentIds !== undefined
      ? { mentionedAgentIds: [...row.mentionedAgentIds] }
      : {}),
    ...(row.mentionedSkillIds !== undefined
      ? { mentionedSkillIds: [...row.mentionedSkillIds] }
      : {}),
    ...(row.attachmentIds !== undefined ? { attachmentIds: [...row.attachmentIds] } : {}),
    ...(row.adapterOverride !== undefined ? { adapterOverride: row.adapterOverride } : {}),
    ...(row.modelOverride !== undefined ? { modelOverride: row.modelOverride } : {}),
    ...(row.effortOverride !== undefined ? { effortOverride: row.effortOverride } : {}),
    ...(row.afterMessageId !== undefined ? { afterMessageId: row.afterMessageId } : {}),
    ...(row.dispatchStartedAt !== undefined ? { dispatchStartedAt: row.dispatchStartedAt } : {}),
    ...(row.dispatchedMessageId !== undefined
      ? { dispatchedMessageId: row.dispatchedMessageId }
      : {}),
  };
}

export class ChannelQueueRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  enqueue(input: EnqueueChannelQueueRowInput): ChannelTurnQueueRow {
    const queueItemId = EntityIdSchema.parse(input.queueItemId);
    const workspaceId = EntityIdSchema.parse(input.workspaceId);
    const channelId = EntityIdSchema.parse(input.channelId);
    const createdAt = IsoDateTimeSchema.parse(input.createdAt ?? new Date().toISOString());
    const payloadJson = serializePayload({
      content: input.content,
      ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
      ...(input.mentionedAgentIds !== undefined
        ? { mentionedAgentIds: [...input.mentionedAgentIds] }
        : {}),
      ...(input.mentionedSkillIds !== undefined
        ? { mentionedSkillIds: [...input.mentionedSkillIds] }
        : {}),
      ...(input.attachmentIds !== undefined ? { attachmentIds: [...input.attachmentIds] } : {}),
      ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
      ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
      ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
    });

    return this.store.withTransaction(() => {
      const seqRow = this.store.queryOne<Record<string, unknown>>(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM channel_turn_queue WHERE channel_id = ?',
        channelId,
      );
      const maxSeq = seqRow === null ? 0 : expectInt(seqRow['max_seq'], 'max_seq');
      const nextSeq = maxSeq + 1;

      this.store.run(
        `INSERT INTO channel_turn_queue (
          queue_item_id, workspace_id, channel_id, seq, payload_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
        queueItemId,
        workspaceId,
        channelId,
        nextSeq,
        payloadJson,
        createdAt,
      );

      const inserted = this.findById(queueItemId);
      if (inserted === null) {
        throw new Error(`Failed to read back enqueued channel_turn_queue row "${queueItemId}".`);
      }
      return inserted;
    });
  }

  findById(queueItemId: string): ChannelTurnQueueRow | null {
    const validId = EntityIdSchema.parse(queueItemId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_CHANNEL_QUEUE_COLUMNS} FROM channel_turn_queue WHERE queue_item_id = ?`,
      validId,
    );
    return row === null ? null : mapChannelQueueRow(row);
  }

  listByChannel(
    channelId: string,
    options?: { readonly status?: ChannelTurnQueueStatus },
  ): ChannelTurnQueueRow[] {
    const validChannelId = EntityIdSchema.parse(channelId);
    if (options?.status !== undefined) {
      const validStatus = ChannelTurnQueueStatusSchema.parse(options.status);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_CHANNEL_QUEUE_COLUMNS}
         FROM channel_turn_queue
         WHERE channel_id = ? AND status = ?
         ORDER BY seq ASC, created_at ASC, queue_item_id ASC`,
        validChannelId,
        validStatus,
      );
      return rows.map(mapChannelQueueRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_CHANNEL_QUEUE_COLUMNS}
       FROM channel_turn_queue
       WHERE channel_id = ?
       ORDER BY seq ASC, created_at ASC, queue_item_id ASC`,
      validChannelId,
    );
    return rows.map(mapChannelQueueRow);
  }

  listAll(options?: { readonly status?: ChannelTurnQueueStatus }): ChannelTurnQueueRow[] {
    if (options?.status !== undefined) {
      const validStatus = ChannelTurnQueueStatusSchema.parse(options.status);
      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_CHANNEL_QUEUE_COLUMNS}
         FROM channel_turn_queue
         WHERE status = ?
         ORDER BY channel_id ASC, seq ASC, created_at ASC, queue_item_id ASC`,
        validStatus,
      );
      return rows.map(mapChannelQueueRow);
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_CHANNEL_QUEUE_COLUMNS}
       FROM channel_turn_queue
       ORDER BY channel_id ASC, seq ASC, created_at ASC, queue_item_id ASC`,
    );
    return rows.map(mapChannelQueueRow);
  }

  listDispatching(): ChannelTurnQueueRow[] {
    return this.listAll({ status: 'dispatching' });
  }

  peekNextQueued(channelId: string): ChannelTurnQueueRow | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_CHANNEL_QUEUE_COLUMNS}
       FROM channel_turn_queue
       WHERE channel_id = ? AND status = 'queued'
       ORDER BY seq ASC, created_at ASC, queue_item_id ASC
       LIMIT 1`,
      validChannelId,
    );
    return row === null ? null : mapChannelQueueRow(row);
  }

  claimNextQueued(
    channelId: string,
    meta?: MarkChannelQueueDispatchingMeta,
  ): ChannelTurnQueueRow | null {
    const validChannelId = EntityIdSchema.parse(channelId);
    return this.store.withTransaction(() => {
      const next = this.peekNextQueued(validChannelId);
      if (next === null) {
        return null;
      }
      return this.markDispatching(next.queueItemId, meta);
    });
  }

  markDispatching(
    queueItemId: string,
    meta?: MarkChannelQueueDispatchingMeta,
  ): ChannelTurnQueueRow | null {
    const validId = EntityIdSchema.parse(queueItemId);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null || existing.status !== 'queued') {
        return null;
      }
      const nextPayload: ChannelTurnQueuePayload = {
        ...toPayloadObject(existing),
        ...(meta?.afterMessageId !== undefined ? { afterMessageId: meta.afterMessageId } : {}),
        ...(meta?.dispatchStartedAt !== undefined
          ? { dispatchStartedAt: meta.dispatchStartedAt }
          : {}),
      };
      const res = this.store.run(
        `UPDATE channel_turn_queue
         SET status = 'dispatching', payload_json = ?
         WHERE queue_item_id = ? AND status = 'queued'`,
        serializePayload(nextPayload),
        validId,
      );
      if (res.changes === 0) {
        return null;
      }
      return this.findById(validId);
    });
  }

  recordDispatchedMessage(queueItemId: string, messageId: number): ChannelTurnQueueRow | null {
    const validId = EntityIdSchema.parse(queueItemId);
    const validMessageId = PositiveSafeIntSchema.parse(messageId);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const nextPayload: ChannelTurnQueuePayload = {
        ...toPayloadObject(existing),
        dispatchedMessageId: validMessageId,
      };
      this.store.run(
        `UPDATE channel_turn_queue SET payload_json = ? WHERE queue_item_id = ?`,
        serializePayload(nextPayload),
        validId,
      );
      return this.findById(validId);
    });
  }

  requeueDispatching(queueItemId: string): ChannelTurnQueueRow | null {
    const validId = EntityIdSchema.parse(queueItemId);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null || existing.status !== 'dispatching') {
        return null;
      }
      const basePayload = toPayloadObject(existing);
      delete (basePayload as { afterMessageId?: number | null }).afterMessageId;
      delete (basePayload as { dispatchStartedAt?: string | null }).dispatchStartedAt;
      delete (basePayload as { dispatchedMessageId?: number | null }).dispatchedMessageId;
      const res = this.store.run(
        `UPDATE channel_turn_queue
         SET status = 'queued', payload_json = ?
         WHERE queue_item_id = ? AND status = 'dispatching'`,
        serializePayload(basePayload),
        validId,
      );
      if (res.changes === 0) {
        return null;
      }
      return this.findById(validId);
    });
  }

  markCompleted(queueItemId: string): boolean {
    return this.delete(queueItemId);
  }

  delete(queueItemId: string): boolean {
    const validId = EntityIdSchema.parse(queueItemId);
    const res = this.store.run('DELETE FROM channel_turn_queue WHERE queue_item_id = ?', validId);
    return res.changes > 0;
  }

  clearChannel(channelId: string, options?: { readonly includeDispatching?: boolean }): number {
    const validChannelId = EntityIdSchema.parse(channelId);
    if (options?.includeDispatching === true) {
      const res = this.store.run(
        'DELETE FROM channel_turn_queue WHERE channel_id = ?',
        validChannelId,
      );
      return res.changes;
    }
    const res = this.store.run(
      "DELETE FROM channel_turn_queue WHERE channel_id = ? AND status = 'queued'",
      validChannelId,
    );
    return res.changes;
  }
}
