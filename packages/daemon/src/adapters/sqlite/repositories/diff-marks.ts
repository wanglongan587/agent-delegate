import type { SQLInputValue } from 'node:sqlite';
import {
  type DiffReviewDecision,
  DiffReviewDecisionSchema,
  type DiffReviewMark,
  DiffReviewMarkSchema,
  type DiffScope,
  DiffScopeSchema,
  EntityIdSchema,
  NonEmptyStringSchema,
} from '@agent-delegate/contracts';
import { expectNullableString, expectString, type SqliteStoreLike } from '../row-normalizer.js';

export interface UpsertDiffReviewMarkInput {
  id: string;
  workspaceId: string;
  diffScope: DiffScope;
  filePath: string;
  hunkKey: string;
  decision: DiffReviewDecision;
  undoPayloadJson?: string | null;
  updatedAt?: string;
}

const SELECT_DIFF_REVIEW_MARK_COLUMNS = `
  id, workspace_id, diff_scope, file_path, hunk_key, decision, undo_payload_json, updated_at
`;

function validateNullableJson(raw: string | null | undefined, fieldName: string): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  JSON.parse(raw);
  return raw.length > 0
    ? raw
    : (() => {
        throw new TypeError(`${fieldName} must be valid JSON when non-null.`);
      })();
}

function mapDiffReviewMarkRow(row: Record<string, unknown>): DiffReviewMark {
  return DiffReviewMarkSchema.parse({
    id: expectString(row['id'], 'id'),
    workspaceId: expectString(row['workspace_id'], 'workspace_id'),
    diffScope: expectString(row['diff_scope'], 'diff_scope'),
    filePath: expectString(row['file_path'], 'file_path'),
    hunkKey: expectString(row['hunk_key'], 'hunk_key'),
    decision: expectString(row['decision'], 'decision'),
    undoPayloadJson: expectNullableString(row['undo_payload_json'], 'undo_payload_json'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

export class DiffReviewMarksRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  upsert(input: UpsertDiffReviewMarkInput): DiffReviewMark {
    const parsed = DiffReviewMarkSchema.parse({
      id: input.id,
      workspaceId: input.workspaceId,
      diffScope: input.diffScope,
      filePath: input.filePath,
      hunkKey: input.hunkKey,
      decision: input.decision,
      undoPayloadJson: validateNullableJson(input.undoPayloadJson, 'undoPayloadJson'),
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    });

    return this.store.withTransaction(() => {
      this.store.run(
        `INSERT INTO diff_review_marks (
          id, workspace_id, diff_scope, file_path, hunk_key, decision, undo_payload_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, diff_scope, file_path, hunk_key) DO UPDATE SET
          decision = excluded.decision,
          undo_payload_json = excluded.undo_payload_json,
          updated_at = excluded.updated_at`,
        parsed.id,
        parsed.workspaceId,
        parsed.diffScope,
        parsed.filePath,
        parsed.hunkKey,
        parsed.decision,
        parsed.undoPayloadJson,
        parsed.updatedAt,
      );

      const persisted = this.findByKey(
        parsed.workspaceId,
        parsed.diffScope,
        parsed.filePath,
        parsed.hunkKey,
      );
      if (persisted === null) {
        throw new Error('DiffReviewMark disappeared immediately after upsert.');
      }
      return persisted;
    });
  }

  findById(id: string): DiffReviewMark | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_DIFF_REVIEW_MARK_COLUMNS} FROM diff_review_marks WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapDiffReviewMarkRow(row);
  }

  findByKey(
    workspaceId: string,
    diffScope: DiffScope,
    filePath: string,
    hunkKey: string,
  ): DiffReviewMark | null {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const validScope = DiffScopeSchema.parse(diffScope);
    const validFilePath = NonEmptyStringSchema.parse(filePath);
    const validHunkKey = NonEmptyStringSchema.parse(hunkKey);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_DIFF_REVIEW_MARK_COLUMNS}
       FROM diff_review_marks
       WHERE workspace_id = ? AND diff_scope = ? AND file_path = ? AND hunk_key = ?`,
      validWsId,
      validScope,
      validFilePath,
      validHunkKey,
    );
    return row === null ? null : mapDiffReviewMarkRow(row);
  }

  listByScope(
    workspaceId: string,
    diffScope: DiffScope,
    options?: { filePath?: string; decision?: DiffReviewDecision },
  ): DiffReviewMark[] {
    const conditions: string[] = ['workspace_id = ?', 'diff_scope = ?'];
    const params: SQLInputValue[] = [
      EntityIdSchema.parse(workspaceId),
      DiffScopeSchema.parse(diffScope),
    ];
    if (options?.filePath !== undefined) {
      conditions.push('file_path = ?');
      params.push(NonEmptyStringSchema.parse(options.filePath));
    }
    if (options?.decision !== undefined) {
      conditions.push('decision = ?');
      params.push(DiffReviewDecisionSchema.parse(options.decision));
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_DIFF_REVIEW_MARK_COLUMNS}
       FROM diff_review_marks
       WHERE ${conditions.join(' AND ')}
       ORDER BY file_path ASC, hunk_key ASC, id ASC`,
      ...params,
    );
    return rows.map(mapDiffReviewMarkRow);
  }

  clearScope(workspaceId: string, diffScope: DiffScope): number {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const validScope = DiffScopeSchema.parse(diffScope);
    const res = this.store.run(
      'DELETE FROM diff_review_marks WHERE workspace_id = ? AND diff_scope = ?',
      validWsId,
      validScope,
    );
    return res.changes;
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    const res = this.store.run('DELETE FROM diff_review_marks WHERE id = ?', validId);
    return res.changes > 0;
  }
}
