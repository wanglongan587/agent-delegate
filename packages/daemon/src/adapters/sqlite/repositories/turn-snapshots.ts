import type { SQLInputValue } from 'node:sqlite';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  PositiveSafeIntSchema,
  type TurnFsSnapshot,
  TurnFsSnapshotSchema,
} from '@agent-delegate/contracts';
import {
  expectNullableString,
  expectString,
  type SqliteStoreLike,
} from '../row-normalizer.js';

export type TurnFsSnapshotKind = 'git_tree' | 'folder_snapshot';

export interface CreateTurnFsSnapshotInput {
  id: string;
  workspaceId: string;
  channelId?: string | null;
  runId?: string | null;
  roleCode?: string | null;
  kind?: TurnFsSnapshotKind;
  treeOid?: string | null;
  backupDir?: string | null;
  baselineManifestJson?: string;
  changedFilesJson?: string;
  rolledBackAt?: string | null;
  createdAt?: string;
}

const SELECT_TURN_FS_SNAPSHOT_COLUMNS = `
  id, workspace_id, channel_id, run_id, role_code, kind, tree_oid, backup_dir,
  baseline_manifest_json, changed_files_json, rolled_back_at, created_at
`;

function assertJsonArrayString(raw: string, fieldName: string): string {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new TypeError(`${fieldName} must be a JSON array string.`);
  }
  return raw;
}

function mapTurnFsSnapshotRow(row: Record<string, unknown>): TurnFsSnapshot {
  return TurnFsSnapshotSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    channelId: expectNullableString(row['channel_id'], 'channel_id'),
    runId: expectNullableString(row['run_id'], 'run_id'),
    roleCode: expectNullableString(row['role_code'], 'role_code'),
    kind: expectString(row['kind'], 'kind'),
    treeOid: expectNullableString(row['tree_oid'], 'tree_oid'),
    backupDir: expectNullableString(row['backup_dir'], 'backup_dir'),
    baselineManifestJson: expectString(row['baseline_manifest_json'], 'baseline_manifest_json'),
    changedFilesJson: expectString(row['changed_files_json'], 'changed_files_json'),
    rolledBackAt: expectNullableString(row['rolled_back_at'], 'rolled_back_at'),
    createdAt: expectString(row['created_at'], 'created_at'),
  });
}

export class TurnFsSnapshotsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  create(input: CreateTurnFsSnapshotInput): TurnFsSnapshot {
    const parsed = TurnFsSnapshotSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      channelId: input.channelId ?? null,
      runId: input.runId ?? null,
      roleCode: input.roleCode ?? null,
      kind: input.kind ?? 'git_tree',
      treeOid: input.treeOid ?? null,
      backupDir: input.backupDir ?? null,
      baselineManifestJson: assertJsonArrayString(
        input.baselineManifestJson ?? '[]',
        'baselineManifestJson',
      ),
      changedFilesJson: assertJsonArrayString(
        input.changedFilesJson ?? '[]',
        'changedFilesJson',
      ),
      rolledBackAt: input.rolledBackAt ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
    });

    this.store.run(
      `INSERT INTO turn_fs_snapshots (
        id, workspace_id, channel_id, run_id, role_code, kind, tree_oid, backup_dir,
        baseline_manifest_json, changed_files_json, rolled_back_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      parsed.id,
      parsed.workspaceId,
      parsed.channelId,
      parsed.runId,
      parsed.roleCode,
      parsed.kind,
      parsed.treeOid,
      parsed.backupDir,
      parsed.baselineManifestJson,
      parsed.changedFilesJson,
      parsed.rolledBackAt,
      parsed.createdAt,
    );
    return parsed;
  }

  findById(id: string): TurnFsSnapshot | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_TURN_FS_SNAPSHOT_COLUMNS} FROM turn_fs_snapshots WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapTurnFsSnapshotRow(row);
  }

  listByWorkspace(
    workspaceId: string,
    options?: { channelId?: string; runId?: string; limit?: number },
  ): TurnFsSnapshot[] {
    const conditions: string[] = ['workspace_id = ?'];
    const params: SQLInputValue[] = [EntityIdSchema.parse(workspaceId)];
    if (options?.channelId !== undefined) {
      conditions.push('channel_id = ?');
      params.push(EntityIdSchema.parse(options.channelId));
    }
    if (options?.runId !== undefined) {
      conditions.push('run_id = ?');
      params.push(EntityIdSchema.parse(options.runId));
    }
    let limitClause = '';
    if (options?.limit !== undefined) {
      limitClause = ' LIMIT ?';
      params.push(PositiveSafeIntSchema.parse(options.limit));
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_TURN_FS_SNAPSHOT_COLUMNS}
       FROM turn_fs_snapshots
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC, id DESC${limitClause}`,
      ...params,
    );
    return rows.map(mapTurnFsSnapshotRow);
  }

  listByRun(runId: string): TurnFsSnapshot[] {
    const validRunId = EntityIdSchema.parse(runId);
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_TURN_FS_SNAPSHOT_COLUMNS}
       FROM turn_fs_snapshots
       WHERE run_id = ?
       ORDER BY created_at ASC, id ASC`,
      validRunId,
    );
    return rows.map(mapTurnFsSnapshotRow);
  }

  markRolledBack(id: string, rolledBackAt?: string): TurnFsSnapshot | null {
    const validId = EntityIdSchema.parse(id);
    const ts = IsoDateTimeSchema.parse(rolledBackAt ?? new Date().toISOString());
    const res = this.store.run(
      'UPDATE turn_fs_snapshots SET rolled_back_at = ? WHERE id = ?',
      ts,
      validId,
    );
    if (res.changes === 0) {
      return null;
    }
    return this.findById(validId);
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM turn_fs_snapshots WHERE id = ?', validId);
    return res.changes > 0;
  }
}
