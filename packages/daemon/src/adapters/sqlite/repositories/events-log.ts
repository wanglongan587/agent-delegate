import type { SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_EVENTS_PAGE_LIMIT,
  type EventEnvelope,
  EventEnvelopeSchema,
  isDefinedJsonPayload,
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '@agent-delegate/contracts';
import {
  expectInt,
  expectNullableInt,
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface AppendEventInput {
  event_type: string;
  workspace_id?: string | null;
  channel_id?: string | null;
  run_id?: string | null;
  payload: unknown;
  created_at?: string;
}

export interface ListEventsAfterSeqOptions {
  limit?: number;
  workspaceId?: string;
  channelId?: string;
  runId?: string;
  eventType?: string;
}

export interface ListEventsByRunIdOptions {
  readonly limit?: number;
  readonly maxPayloadBytes?: number;
}

export interface ListEventsByRunIdResult {
  readonly events: EventEnvelope[];
  readonly truncated: boolean;
}

export const DEFAULT_RUN_EVENTS_LIMIT = 5_000;
export const DEFAULT_RUN_EVENT_MAX_PAYLOAD_BYTES = 1_048_576;

export interface EventSequenceBounds {
  readonly earliestSeqId: number | null;
  readonly latestSeqId: number | null;
  readonly count: number;
  readonly highWaterSeqId: number;
}

function mapEventRow(row: Record<string, unknown>): EventEnvelope {
  const candidate = {
    seq_id: expectInt(row['seq_id'], 'seq_id'),
    event_type: expectString(row['event_type'], 'event_type'),
    workspace_id: expectNullableString(row['workspace_id'], 'workspace_id'),
    channel_id: expectNullableString(row['channel_id'], 'channel_id'),
    run_id: expectNullableString(row['run_id'], 'run_id'),
    created_at: expectString(row['created_at'], 'created_at'),
    payload: parseJsonColumn<unknown>(row['payload_json'], 'payload_json'),
  };
  return EventEnvelopeSchema.parse(candidate);
}

export class EventsLogRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  append(input: AppendEventInput): EventEnvelope {
    const eventType = NonEmptyStringSchema.parse(input.event_type);
    const workspaceId =
      input.workspace_id === undefined || input.workspace_id === null
        ? null
        : NonEmptyStringSchema.parse(input.workspace_id);
    const channelId =
      input.channel_id === undefined || input.channel_id === null
        ? null
        : NonEmptyStringSchema.parse(input.channel_id);
    const runId =
      input.run_id === undefined || input.run_id === null
        ? null
        : NonEmptyStringSchema.parse(input.run_id);
    const createdAt = IsoTimestampSchema.parse(input.created_at ?? new Date().toISOString());

    if (!isDefinedJsonPayload(input.payload)) {
      throw new TypeError(
        'events_log payload must be a strictly defined, acyclic, plain JSON-serializable value (no undefined keys, NaN, Infinity, BigInt, Symbol, functions, or cycles).',
      );
    }

    const payloadJson = JSON.stringify(input.payload);
    const result = this.store.run(
      `INSERT INTO events_log (event_type, workspace_id, channel_id, run_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      eventType,
      workspaceId,
      channelId,
      runId,
      payloadJson,
      createdAt,
    );

    const envelope: EventEnvelope = {
      seq_id: result.lastInsertRowid,
      event_type: eventType,
      workspace_id: workspaceId,
      channel_id: channelId,
      run_id: runId,
      created_at: createdAt,
      payload: JSON.parse(payloadJson) as unknown,
    };
    return EventEnvelopeSchema.parse(envelope);
  }

  getBySeqId(seqId: number): EventEnvelope | null {
    const validSeqId = PositiveSafeIntSchema.parse(seqId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT seq_id, event_type, workspace_id, channel_id, run_id, payload_json, created_at
       FROM events_log
       WHERE seq_id = ?`,
      validSeqId,
    );
    return row === null ? null : mapEventRow(row);
  }

  listAfterSeq(afterSeq: number, options?: ListEventsAfterSeqOptions): EventEnvelope[] {
    const validAfterSeq = NonNegativeSafeIntSchema.parse(afterSeq);
    const limit = PositiveSafeIntSchema.parse(options?.limit ?? DEFAULT_EVENTS_PAGE_LIMIT);

    const conditions: string[] = ['seq_id > ?'];
    const params: SQLInputValue[] = [validAfterSeq];

    if (options?.workspaceId !== undefined) {
      conditions.push('workspace_id = ?');
      params.push(NonEmptyStringSchema.parse(options.workspaceId));
    }
    if (options?.channelId !== undefined) {
      conditions.push('channel_id = ?');
      params.push(NonEmptyStringSchema.parse(options.channelId));
    }
    if (options?.runId !== undefined) {
      conditions.push('run_id = ?');
      params.push(NonEmptyStringSchema.parse(options.runId));
    }
    if (options?.eventType !== undefined) {
      conditions.push('event_type = ?');
      params.push(NonEmptyStringSchema.parse(options.eventType));
    }

    params.push(limit);

    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT seq_id, event_type, workspace_id, channel_id, run_id, payload_json, created_at
       FROM events_log
       WHERE ${conditions.join(' AND ')}
       ORDER BY seq_id ASC
       LIMIT ?`,
      ...params,
    );
    return rows.map(mapEventRow);
  }

  listByRunId(
    runId: string,
    eventTypes?: readonly string[],
    options?: ListEventsByRunIdOptions,
  ): ListEventsByRunIdResult {
    const validRunId = NonEmptyStringSchema.parse(runId);
    const limit = PositiveSafeIntSchema.parse(options?.limit ?? DEFAULT_RUN_EVENTS_LIMIT);
    const maxPayloadBytes = PositiveSafeIntSchema.parse(
      options?.maxPayloadBytes ?? DEFAULT_RUN_EVENT_MAX_PAYLOAD_BYTES,
    );

    const conditions: string[] = ['run_id = ?'];
    const baseParams: SQLInputValue[] = [validRunId];

    if (eventTypes !== undefined) {
      if (eventTypes.length === 0) {
        return { events: [], truncated: false };
      }
      const validTypes = Array.from(
        new Set(eventTypes.map((t) => NonEmptyStringSchema.parse(t))),
      );
      conditions.push(`event_type IN (${validTypes.map(() => '?').join(', ')})`);
      baseParams.push(...validTypes);
    }

    const whereBase = conditions.join(' AND ');
    const oversizedRow = this.store.queryOne<Record<string, unknown>>(
      `SELECT 1 AS has_oversized
       FROM events_log
       WHERE ${whereBase} AND length(payload_json) > ?
       LIMIT 1`,
      ...baseParams,
      maxPayloadBytes,
    );

    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT seq_id, event_type, workspace_id, channel_id, run_id, payload_json, created_at
       FROM events_log
       WHERE ${whereBase} AND length(payload_json) <= ?
       ORDER BY seq_id ASC
       LIMIT ?`,
      ...baseParams,
      maxPayloadBytes,
      limit + 1,
    );

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    return {
      events: sliced.map(mapEventRow),
      truncated: hasMore || oversizedRow !== null,
    };
  }

  getLatestSeqId(): number {
    const row = this.store.queryOne<Record<string, unknown>>(
      'SELECT COALESCE(MAX(seq_id), 0) AS latest_seq_id FROM events_log',
    );
    return row === null ? 0 : expectInt(row['latest_seq_id'], 'latest_seq_id');
  }

  getSequenceBounds(): EventSequenceBounds {
    const aggRow = this.store.queryOne<Record<string, unknown>>(
      'SELECT MIN(seq_id) AS earliest_seq_id, MAX(seq_id) AS latest_seq_id, COUNT(*) AS row_count FROM events_log',
    );
    const seqRow = this.store.queryOne<Record<string, unknown>>(
      "SELECT seq FROM sqlite_sequence WHERE name = 'events_log'",
    );

    const earliestSeqId =
      aggRow === null ? null : expectNullableInt(aggRow['earliest_seq_id'], 'earliest_seq_id');
    const latestSeqId =
      aggRow === null ? null : expectNullableInt(aggRow['latest_seq_id'], 'latest_seq_id');
    const count = aggRow === null ? 0 : expectInt(aggRow['row_count'], 'row_count');
    const sqliteSeq = seqRow === null ? 0 : expectNullableInt(seqRow['seq'], 'seq') ?? 0;
    const highWaterSeqId = Math.max(latestSeqId ?? 0, sqliteSeq);

    return {
      earliestSeqId,
      latestSeqId,
      count,
      highWaterSeqId,
    };
  }

  pruneBeforeSeq(seqId: number): number {
    const validSeqId = PositiveSafeIntSchema.parse(seqId);
    const res = this.store.run('DELETE FROM events_log WHERE seq_id < ?', validSeqId);
    return res.changes;
  }

  deleteBySeqId(seqId: number): boolean {
    const validSeqId = PositiveSafeIntSchema.parse(seqId);
    const res = this.store.run('DELETE FROM events_log WHERE seq_id = ?', validSeqId);
    return res.changes > 0;
  }

  deleteFromSeq(seqId: number): number {
    const validSeqId = PositiveSafeIntSchema.parse(seqId);
    const res = this.store.run('DELETE FROM events_log WHERE seq_id >= ?', validSeqId);
    return res.changes;
  }
}
