import type { SQLInputValue } from 'node:sqlite';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  type WorktreeSnapshot,
  WorktreeSnapshotSchema,
  type WorktreeSnapshotState,
  WorktreeSnapshotStateSchema,
} from '@agent-delegate/contracts';
import {
  expectInt,
  expectNullableString,
  expectString,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export interface CreateWorktreeSnapshotInput {
  id: string;
  workspaceId: string;
  planId?: string | null;
  channelId?: string | null;
  worktreePath: string;
  baseCommit: string;
  headCommit?: string | null;
  snapshotRef?: string | null;
  branchName?: string | null;
  state?: WorktreeSnapshotState;
  lastUsedAt?: string;
  createdAt?: string;
}

export interface UpdateWorktreeSnapshotInput {
  headCommit?: string | null;
  snapshotRef?: string | null;
  branchName?: string | null;
  state?: WorktreeSnapshotState;
  lastUsedAt?: string;
}

const SELECT_WORKTREE_SNAPSHOT_COLUMNS = `
  id, workspace_id, plan_id, channel_id, worktree_path, base_commit,
  head_commit, snapshot_ref, branch_name, state, last_used_at, created_at
`;

function mapWorktreeSnapshotRow(row: Record<string, unknown>): WorktreeSnapshot {
  return WorktreeSnapshotSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    planId: expectNullableString(row['plan_id'], 'plan_id'),
    channelId: expectNullableString(row['channel_id'], 'channel_id'),
    worktreePath: expectString(row['worktree_path'], 'worktree_path'),
    baseCommit: expectString(row['base_commit'], 'base_commit'),
    headCommit: expectNullableString(row['head_commit'], 'head_commit'),
    snapshotRef: expectNullableString(row['snapshot_ref'], 'snapshot_ref'),
    branchName: expectNullableString(row['branch_name'], 'branch_name'),
    state: expectString(row['state'], 'state'),
    lastUsedAt: expectString(row['last_used_at'], 'last_used_at'),
    createdAt: expectString(row['created_at'], 'created_at'),
  });
}

export class WorktreeSnapshotsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateWorktreeSnapshotInput): WorktreeSnapshot {
    const now = new Date().toISOString();
    const parsed = WorktreeSnapshotSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      planId: input.planId ?? null,
      channelId: input.channelId ?? null,
      worktreePath: input.worktreePath,
      baseCommit: input.baseCommit,
      headCommit: input.headCommit ?? null,
      snapshotRef: input.snapshotRef ?? null,
      branchName: input.branchName ?? null,
      state: input.state ?? 'active',
      lastUsedAt: input.lastUsedAt ?? input.createdAt ?? now,
      createdAt: input.createdAt ?? now,
    });

    this.store.run(
      `INSERT INTO worktree_snapshots (
        id, workspace_id, plan_id, channel_id, worktree_path, base_commit,
        head_commit, snapshot_ref, branch_name, state, last_used_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.workspaceId,
      parsed.planId,
      parsed.channelId,
      parsed.worktreePath,
      parsed.baseCommit,
      parsed.headCommit,
      parsed.snapshotRef,
      parsed.branchName,
      parsed.state,
      parsed.lastUsedAt,
      parsed.createdAt,
    );
    return parsed;
  }

  findById(id: string): WorktreeSnapshot | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_WORKTREE_SNAPSHOT_COLUMNS} FROM worktree_snapshots WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapWorktreeSnapshotRow(row);
  }

  findByWorktreePath(worktreePath: string): WorktreeSnapshot | null {
    const validPath = NonEmptyStringSchema.parse(worktreePath);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_WORKTREE_SNAPSHOT_COLUMNS} FROM worktree_snapshots WHERE worktree_path = ?`,
      validPath,
    );
    return row === null ? null : mapWorktreeSnapshotRow(row);
  }

  listByWorkspace(
    workspaceId: string,
    options?: { state?: WorktreeSnapshotState; planId?: string },
  ): WorktreeSnapshot[] {
    const conditions: string[] = ['workspace_id = ?'];
    const params: SQLInputValue[] = [EntityIdSchema.parse(workspaceId)];
    if (options?.state !== undefined) {
      conditions.push('state = ?');
      params.push(WorktreeSnapshotStateSchema.parse(options.state));
    }
    if (options?.planId !== undefined) {
      conditions.push('plan_id = ?');
      params.push(EntityIdSchema.parse(options.planId));
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_WORKTREE_SNAPSHOT_COLUMNS}
       FROM worktree_snapshots
       WHERE ${conditions.join(' AND ')}
       ORDER BY last_used_at DESC, created_at DESC, id DESC`,
      ...params,
    );
    return rows.map(mapWorktreeSnapshotRow);
  }

  /**
   * Lists `active` worktree snapshots ordered oldest-used-first for 15-slot LRU eviction.
   */
  listActiveLru(workspaceId: string): WorktreeSnapshot[] {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_WORKTREE_SNAPSHOT_COLUMNS}
       FROM worktree_snapshots
       WHERE workspace_id = ? AND state = 'active'
       ORDER BY last_used_at ASC, created_at ASC, id ASC`,
      validWsId,
    );
    return rows.map(mapWorktreeSnapshotRow);
  }

  countActive(workspaceId: string): number {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt FROM worktree_snapshots WHERE workspace_id = ? AND state = 'active'`,
      validWsId,
    );
    return row === null ? 0 : expectInt(row['cnt'], 'cnt');
  }

  touchLastUsed(id: string, lastUsedAt?: string): WorktreeSnapshot | null {
    const validId = EntityIdSchema.parse(id);
    const ts = IsoDateTimeSchema.parse(lastUsedAt ?? new Date().toISOString());
    const res = this.store.run(
      'UPDATE worktree_snapshots SET last_used_at = ? WHERE id = ?',
      ts,
      validId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.findById(validId);
  }

  update(id: string, patch: UpdateWorktreeSnapshotInput): WorktreeSnapshot | null {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      const existing = this.findById(validId);
      if (existing === null) {
        return null;
      }
      const merged = WorktreeSnapshotSchema.parse({
        ...existing,
        ...(patch.headCommit !== undefined ? { headCommit: patch.headCommit } : {}),
        ...(patch.snapshotRef !== undefined ? { snapshotRef: patch.snapshotRef } : {}),
        ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.lastUsedAt !== undefined ? { lastUsedAt: patch.lastUsedAt } : {}),
      });

      this.store.run(
        `UPDATE worktree_snapshots
         SET head_commit = ?, snapshot_ref = ?, branch_name = ?, state = ?, last_used_at = ?
         WHERE id = ?`,
        merged.headCommit,
        merged.snapshotRef,
        merged.branchName,
        merged.state,
        merged.lastUsedAt,
        merged.id,
      );
      return merged;
    });
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM worktree_snapshots WHERE id = ?', validId);
    return res.changes > 0;
  }
}
