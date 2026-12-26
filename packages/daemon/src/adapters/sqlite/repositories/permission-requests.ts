import type { SQLInputValue } from 'node:sqlite';
import {
  type AdapterId,
  EntityIdSchema,
  isJsonSerializableValue,
  IsoDateTimeSchema,
  type PermissionDecision,
  PermissionDecisionSchema,
  type PermissionRequest,
  PermissionRequestSchema,
  type PermissionRequestStatus,
  PermissionRequestStatusSchema,
  PositiveSafeIntSchema,
  SafeSessionIdSchema,
  type ToolCategory,
} from '@agent-delegate/contracts';
import {
  expectNullableString,
  expectString,
  parseJsonColumn,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface CreatePermissionRequestInput {
  id: string;
  runId: string;
  sessionId: string;
  processRunId?: string | null;
  workspaceId?: string | null;
  channelId?: string | null;
  subtaskId?: string | null;
  agentId?: string | null;
  adapterId: AdapterId;
  toolName: string;
  category: ToolCategory;
  description: string;
  targetPaths?: string[];
  command?: string | null;
  rawInput?: unknown;
  status?: PermissionRequestStatus;
  decision?: PermissionDecision | null;
  resolutionReason?: string | null;
  createdAt?: string;
  resolvedAt?: string | null;
}

export interface ListPermissionRequestsFilter {
  status?: PermissionRequestStatus;
  runId?: string;
  sessionId?: string;
  workspaceId?: string;
  channelId?: string;
  subtaskId?: string;
  limit?: number;
}

export interface ResolvePermissionRequestInput {
  decision: PermissionDecision;
  resolutionReason?: string | null;
  resolvedAt?: string;
}

export type ResolvePermissionOutcome =
  | { readonly outcome: 'resolved'; readonly request: PermissionRequest }
  | { readonly outcome: 'not_found'; readonly request: null }
  | { readonly outcome: 'already_resolved'; readonly request: PermissionRequest };

export type ExpirePermissionOutcome =
  | { readonly outcome: 'expired'; readonly request: PermissionRequest }
  | { readonly outcome: 'not_found'; readonly request: null }
  | { readonly outcome: 'already_resolved'; readonly request: PermissionRequest };

const SELECT_PERMISSION_COLUMNS = `
  id, run_id, session_id, process_run_id, workspace_id, channel_id, subtask_id,
  agent_id, adapter_id, tool_name, category, description, target_paths_json,
  command, raw_input_json, status, decision, resolution_reason, created_at, resolved_at
`;

function mapPermissionRequestRow(row: Record<string, unknown>): PermissionRequest {
  const base: Record<string, unknown> = {
    id: expectString(row['id'], 'id'),
    runId: expectString(row['run_id'], 'run_id'),
    sessionId: expectString(row['session_id'], 'session_id'),
    processRunId: expectNullableString(row['process_run_id'], 'process_run_id'),
    workspaceId: expectNullableString(row['workspace_id'], 'workspace_id'),
    channelId: expectNullableString(row['channel_id'], 'channel_id'),
    subtaskId: expectNullableString(row['subtask_id'], 'subtask_id'),
    agentId: expectNullableString(row['agent_id'], 'agent_id'),
    adapterId: expectString(row['adapter_id'], 'adapter_id'),
    toolName: expectString(row['tool_name'], 'tool_name'),
    category: expectString(row['category'], 'category'),
    description: expectString(row['description'], 'description'),
    targetPaths: parseJsonColumn<unknown>(row['target_paths_json'], 'target_paths_json'),
    command: expectNullableString(row['command'], 'command'),
    status: expectString(row['status'], 'status'),
    decision: expectNullableString(row['decision'], 'decision'),
    resolutionReason: expectNullableString(row['resolution_reason'], 'resolution_reason'),
    createdAt: expectString(row['created_at'], 'created_at'),
    resolvedAt: expectNullableString(row['resolved_at'], 'resolved_at'),
  };

  // Strictly omit `rawInput` key when `raw_input_json IS NULL` so plain-JSON payloads never carry `undefined`.
  if (row['raw_input_json'] !== null && row['raw_input_json'] !== undefined) {
    base['rawInput'] = parseJsonColumn<unknown>(row['raw_input_json'], 'raw_input_json');
  }

  return PermissionRequestSchema.parse(base);
}

export class PermissionRequestsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreatePermissionRequestInput): PermissionRequest {
    const candidate: Record<string, unknown> = {
      id: input.id,
      runId: input.runId,
      sessionId: input.sessionId,
      processRunId: input.processRunId ?? null,
      workspaceId: input.workspaceId ?? null,
      channelId: input.channelId ?? null,
      subtaskId: input.subtaskId ?? null,
      agentId: input.agentId ?? null,
      adapterId: input.adapterId,
      toolName: input.toolName,
      category: input.category,
      description: input.description,
      targetPaths: input.targetPaths ?? [],
      command: input.command ?? null,
      status: input.status ?? 'pending',
      decision: input.decision ?? null,
      resolutionReason: input.resolutionReason ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
      resolvedAt: input.resolvedAt ?? null,
    };

    let rawInputJson: string | null = null;
    if (input.rawInput !== undefined) {
      if (!isJsonSerializableValue(input.rawInput)) {
        throw new TypeError(
          'permission_requests rawInput must be a plain JSON-serializable value when provided.',
        );
      }
      rawInputJson = JSON.stringify(input.rawInput);
      candidate['rawInput'] = JSON.parse(rawInputJson) as unknown;
    }

    const parsed = PermissionRequestSchema.parse(candidate);

    this.store.run(
      `INSERT INTO permission_requests (
        id, run_id, session_id, process_run_id, workspace_id, channel_id, subtask_id,
        agent_id, adapter_id, tool_name, category, description, target_paths_json,
        command, raw_input_json, status, decision, resolution_reason, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.runId,
      parsed.sessionId,
      parsed.processRunId,
      parsed.workspaceId,
      parsed.channelId,
      parsed.subtaskId,
      parsed.agentId,
      parsed.adapterId,
      parsed.toolName,
      parsed.category,
      parsed.description,
      JSON.stringify(parsed.targetPaths),
      parsed.command,
      rawInputJson,
      parsed.status,
      parsed.decision,
      parsed.resolutionReason,
      parsed.createdAt,
      parsed.resolvedAt,
    );

    return parsed;
  }

  findById(id: string): PermissionRequest | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_PERMISSION_COLUMNS} FROM permission_requests WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapPermissionRequestRow(row);
  }

  list(filter?: ListPermissionRequestsFilter): PermissionRequest[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.status !== undefined) {
      conditions.push('status = ?');
      params.push(PermissionRequestStatusSchema.parse(filter.status));
    }
    if (filter?.runId !== undefined) {
      conditions.push('run_id = ?');
      params.push(EntityIdSchema.parse(filter.runId));
    }
    if (filter?.sessionId !== undefined) {
      conditions.push('session_id = ?');
      params.push(SafeSessionIdSchema.parse(filter.sessionId));
    }
    if (filter?.workspaceId !== undefined) {
      conditions.push('workspace_id = ?');
      params.push(EntityIdSchema.parse(filter.workspaceId));
    }
    if (filter?.channelId !== undefined) {
      conditions.push('channel_id = ?');
      params.push(EntityIdSchema.parse(filter.channelId));
    }
    if (filter?.subtaskId !== undefined) {
      conditions.push('subtask_id = ?');
      params.push(EntityIdSchema.parse(filter.subtaskId));
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    let limitClause = '';
    if (filter?.limit !== undefined) {
      limitClause = ' LIMIT ?';
      params.push(PositiveSafeIntSchema.parse(filter.limit));
    }

    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_PERMISSION_COLUMNS}
       FROM permission_requests
       ${whereClause}
       ORDER BY created_at ASC, id ASC${limitClause}`,
      ...params,
    );
    return rows.map(mapPermissionRequestRow);
  }

  /**
   * Atomically resolves a `pending` permission request. Concurrent or repeated resolution attempts
   * observe `{ outcome: 'already_resolved', request }` without overwriting the first resolution.
   */
  resolve(id: string, input: ResolvePermissionRequestInput): ResolvePermissionOutcome {
    const validId = EntityIdSchema.parse(id);
    const decision = PermissionDecisionSchema.parse(input.decision);
    const newStatus: PermissionRequestStatus = decision === 'deny' ? 'denied' : 'approved';
    const resolvedAt = IsoDateTimeSchema.parse(input.resolvedAt ?? new Date().toISOString());
    const resolutionReason = input.resolutionReason ?? null;

    return this.store.withTransaction(() => {
      const res = this.store.run(
        `UPDATE permission_requests
         SET status = ?, decision = ?, resolution_reason = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
        newStatus,
        decision,
        resolutionReason,
        resolvedAt,
        validId,
      );

      if (res.changes === 1) {
        const updated = this.findById(validId);
        if (updated === null) {
          throw new Error(`PermissionRequest "${validId}" disappeared after atomic update.`);
        }
        return { outcome: 'resolved', request: updated };
      }

      const existing = this.findById(validId);
      if (existing === null) {
        return { outcome: 'not_found', request: null };
      }
      return { outcome: 'already_resolved', request: existing };
    });
  }

  expire(
    id: string,
    input?: { resolutionReason?: string | null; resolvedAt?: string },
  ): ExpirePermissionOutcome {
    const validId = EntityIdSchema.parse(id);
    const resolvedAt = IsoDateTimeSchema.parse(input?.resolvedAt ?? new Date().toISOString());
    const resolutionReason = input?.resolutionReason ?? null;

    return this.store.withTransaction(() => {
      const res = this.store.run(
        `UPDATE permission_requests
         SET status = 'expired', decision = NULL, resolution_reason = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending'`,
        resolutionReason,
        resolvedAt,
        validId,
      );
      if (res.changes === 1) {
        const updated = this.findById(validId);
        if (updated === null) {
          throw new Error(`PermissionRequest "${validId}" disappeared after atomic expire.`);
        }
        return { outcome: 'expired', request: updated };
      }
      const existing = this.findById(validId);
      if (existing === null) {
        return { outcome: 'not_found', request: null };
      }
      return { outcome: 'already_resolved', request: existing };
    });
  }

  expirePendingForRun(
    runId: string,
    input?: { resolutionReason?: string | null; resolvedAt?: string },
  ): number {
    const validRunId = EntityIdSchema.parse(runId);
    const resolvedAt = IsoDateTimeSchema.parse(input?.resolvedAt ?? new Date().toISOString());
    const resolutionReason = input?.resolutionReason ?? null;

    const res = this.store.run(
      `UPDATE permission_requests
       SET status = 'expired', decision = NULL, resolution_reason = ?, resolved_at = ?
       WHERE run_id = ? AND status = 'pending'`,
      resolutionReason,
      resolvedAt,
      validRunId,
    );
    return res.changes;
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM permission_requests WHERE id = ?', validId);
    return res.changes > 0;
  }
}
