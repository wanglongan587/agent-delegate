import type { SQLInputValue } from 'node:sqlite';
import {
  EntityIdSchema,
  NATIVE_AGENT_SOURCES,
  type NativeAgentSource,
  NativeAgentSourceSchema,
  type NativeSessionEndReason,
  NativeSessionEndReasonSchema,
  type NativeSessionSummary,
  NativeSessionSummarySchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '@agent-delegate/shared';
import {
  expectInt,
  expectNullableString,
  expectString,
  fromSqliteBool,
  type SqliteStoreLike,
  toSqliteBool,
} from '../row-normalizer.js';

export interface UpsertNativeSessionInput {
  id: string;
  source: NativeAgentSource;
  nativeSessionId: string;
  title: string;
  cwd?: string | null;
  projectName?: string | null;
  branch?: string | null;
  model?: string | null;
  turnCount?: number;
  endReason?: NativeSessionEndReason;
  supportsNativeResume?: boolean;
  resumeDisabledReason?: string | null;
  transcriptExcerpt?: string;
  filePath: string;
  fileMtimeMs?: number;
  indexedAt?: string;
}

export interface SearchNativeSessionsOptions {
  limit?: number;
  offset?: number;
  source?: NativeAgentSource;
  endReason?: NativeSessionEndReason;
}

export interface NativeSessionIdFileMeta {
  id: string;
  source: NativeAgentSource;
  nativeSessionId: string;
  filePath: string;
  fileMtimeMs: number;
}

const SELECT_NATIVE_SESSION_COLUMNS = `
  id, source, native_session_id, title, cwd, project_name, branch, model,
  turn_count, end_reason, supports_native_resume, resume_disabled_reason,
  transcript_excerpt, file_path, file_mtime_ms, indexed_at
`;

const SELECT_NATIVE_SESSION_COLUMNS_ALIASED = `
  i.id, i.source, i.native_session_id, i.title, i.cwd, i.project_name, i.branch, i.model,
  i.turn_count, i.end_reason, i.supports_native_resume, i.resume_disabled_reason,
  i.transcript_excerpt, i.file_path, i.file_mtime_ms, i.indexed_at
`;

function mapNativeSessionRow(row: Record<string, unknown>): NativeSessionSummary {
  return NativeSessionSummarySchema.parse({
    id: expectString(row['id'], 'id'),
    source: expectString(row['source'], 'source'),
    nativeSessionId: expectString(row['native_session_id'], 'native_session_id'),
    title: expectString(row['title'], 'title'),
    cwd: expectNullableString(row['cwd'], 'cwd'),
    projectName: expectNullableString(row['project_name'], 'project_name'),
    branch: expectNullableString(row['branch'], 'branch'),
    model: expectNullableString(row['model'], 'model'),
    turnCount: expectInt(row['turn_count'], 'turn_count'),
    endReason: expectString(row['end_reason'], 'end_reason'),
    supportsNativeResume: fromSqliteBool(row['supports_native_resume'], 'supports_native_resume'),
    resumeDisabledReason: expectNullableString(
      row['resume_disabled_reason'],
      'resume_disabled_reason',
    ),
    transcriptExcerpt: expectString(row['transcript_excerpt'], 'transcript_excerpt'),
    filePath: expectString(row['file_path'], 'file_path'),
    fileMtimeMs: expectInt(row['file_mtime_ms'], 'file_mtime_ms'),
    indexedAt: expectString(row['indexed_at'], 'indexed_at'),
  });
}

function escapeSqlLikePattern(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export class NativeSessionsIndexRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  private upsertSingleInTx(input: UpsertNativeSessionInput): NativeSessionSummary {
    const existing = this.findBySourceAndNativeId(input.source, input.nativeSessionId);
    const effectiveId = existing?.id ?? input.id;

    const parsed = NativeSessionSummarySchema.parse({
      id: effectiveId,
      source: input.source,
      nativeSessionId: input.nativeSessionId,
      title: input.title,
      cwd: input.cwd ?? null,
      projectName: input.projectName ?? null,
      branch: input.branch ?? null,
      model: input.model ?? null,
      turnCount: input.turnCount ?? 0,
      endReason: input.endReason ?? 'completed',
      supportsNativeResume: input.supportsNativeResume ?? true,
      resumeDisabledReason: input.resumeDisabledReason ?? null,
      transcriptExcerpt: input.transcriptExcerpt ?? '',
      filePath: input.filePath,
      fileMtimeMs: input.fileMtimeMs ?? 0,
      indexedAt: input.indexedAt ?? new Date().toISOString(),
    });

    this.store.run(
      `INSERT INTO native_sessions_index (
        id, source, native_session_id, title, cwd, project_name, branch, model,
        turn_count, end_reason, supports_native_resume, resume_disabled_reason,
        transcript_excerpt, file_path, file_mtime_ms, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, native_session_id) DO UPDATE SET
        title = excluded.title,
        cwd = excluded.cwd,
        project_name = excluded.project_name,
        branch = excluded.branch,
        model = excluded.model,
        turn_count = excluded.turn_count,
        end_reason = excluded.end_reason,
        supports_native_resume = excluded.supports_native_resume,
        resume_disabled_reason = excluded.resume_disabled_reason,
        transcript_excerpt = excluded.transcript_excerpt,
        file_path = excluded.file_path,
        file_mtime_ms = excluded.file_mtime_ms,
        indexed_at = excluded.indexed_at`,
      parsed.id,
      parsed.source,
      parsed.nativeSessionId,
      parsed.title,
      parsed.cwd,
      parsed.projectName,
      parsed.branch,
      parsed.model,
      parsed.turnCount,
      parsed.endReason,
      toSqliteBool(parsed.supportsNativeResume),
      parsed.resumeDisabledReason,
      parsed.transcriptExcerpt,
      parsed.filePath,
      parsed.fileMtimeMs,
      parsed.indexedAt,
    );

    // Keep FTS5 trigram index strictly synchronized with native_sessions_index.
    this.store.run('DELETE FROM native_sessions_fts WHERE session_pk = ?', parsed.id);
    this.store.run(
      `INSERT INTO native_sessions_fts (session_pk, title, cwd, transcript_excerpt)
       VALUES (?, ?, ?, ?)`,
      parsed.id,
      parsed.title,
      parsed.cwd ?? '',
      parsed.transcriptExcerpt,
    );

    return parsed;
  }

  upsert(input: UpsertNativeSessionInput): NativeSessionSummary {
    return this.store.withTransaction(() => this.upsertSingleInTx(input));
  }

  upsertMany(inputs: readonly UpsertNativeSessionInput[]): NativeSessionSummary[] {
    return this.store.withTransaction(() => inputs.map((item) => this.upsertSingleInTx(item)));
  }

  findById(id: string): NativeSessionSummary | null {
    const validId = EntityIdSchema.parse(id);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_NATIVE_SESSION_COLUMNS} FROM native_sessions_index WHERE id = ?`,
      validId,
    );
    return row === null ? null : mapNativeSessionRow(row);
  }

  findBySourceAndNativeId(
    source: NativeAgentSource,
    nativeSessionId: string,
  ): NativeSessionSummary | null {
    const validSource = NativeAgentSourceSchema.parse(source);
    const validNativeId = NonEmptyStringSchema.parse(nativeSessionId);
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT ${SELECT_NATIVE_SESSION_COLUMNS}
       FROM native_sessions_index
       WHERE source = ? AND native_session_id = ?`,
      validSource,
      validNativeId,
    );
    return row === null ? null : mapNativeSessionRow(row);
  }

  list(filter?: {
    source?: NativeAgentSource;
    endReason?: NativeSessionEndReason;
    limit?: number;
    offset?: number;
  }): NativeSessionSummary[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.source !== undefined) {
      conditions.push('source = ?');
      params.push(NativeAgentSourceSchema.parse(filter.source));
    }
    if (filter?.endReason !== undefined) {
      conditions.push('end_reason = ?');
      params.push(NativeSessionEndReasonSchema.parse(filter.endReason));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    let paginationClause = '';
    if (filter?.limit !== undefined) {
      paginationClause += ' LIMIT ?';
      params.push(PositiveSafeIntSchema.parse(filter.limit));
      if (filter.offset !== undefined) {
        paginationClause += ' OFFSET ?';
        params.push(NonNegativeSafeIntSchema.parse(filter.offset));
      }
    } else if (filter?.offset !== undefined) {
      paginationClause += ' LIMIT -1 OFFSET ?';
      params.push(NonNegativeSafeIntSchema.parse(filter.offset));
    }

    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_NATIVE_SESSION_COLUMNS}
       FROM native_sessions_index
       ${whereClause}
       ORDER BY file_mtime_ms DESC, id ASC${paginationClause}`,
      ...params,
    );
    return rows.map(mapNativeSessionRow);
  }

  count(filter?: {
    source?: NativeAgentSource;
    endReason?: NativeSessionEndReason;
  }): number {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.source !== undefined) {
      conditions.push('source = ?');
      params.push(NativeAgentSourceSchema.parse(filter.source));
    }
    if (filter?.endReason !== undefined) {
      conditions.push('end_reason = ?');
      params.push(NativeSessionEndReasonSchema.parse(filter.endReason));
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt FROM native_sessions_index ${whereClause}`,
      ...params,
    );
    return row === null ? 0 : expectInt(row['cnt'], 'cnt');
  }

  countBySource(filter?: { endReason?: NativeSessionEndReason }): Record<NativeAgentSource, number> {
    const counts: Record<NativeAgentSource, number> = {
      'claude-code': 0,
      codex: 0,
      opencode: 0,
      pi: 0,
      cursor: 0,
      antigravity: 0,
    };
    const params: SQLInputValue[] = [];
    let whereClause = '';
    if (filter?.endReason !== undefined) {
      whereClause = 'WHERE end_reason = ?';
      params.push(NativeSessionEndReasonSchema.parse(filter.endReason));
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT source, COUNT(*) AS cnt
       FROM native_sessions_index
       ${whereClause}
       GROUP BY source`,
      ...params,
    );
    for (const row of rows) {
      const src = expectString(row['source'], 'source');
      if ((NATIVE_AGENT_SOURCES as readonly string[]).includes(src)) {
        counts[src as NativeAgentSource] = expectInt(row['cnt'], 'cnt');
      }
    }
    return counts;
  }

  listIdAndFileMeta(filter?: { source?: NativeAgentSource }): NativeSessionIdFileMeta[] {
    const params: SQLInputValue[] = [];
    let whereClause = '';
    if (filter?.source !== undefined) {
      whereClause = 'WHERE source = ?';
      params.push(NativeAgentSourceSchema.parse(filter.source));
    }
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT id, source, native_session_id, file_path, file_mtime_ms
       FROM native_sessions_index
       ${whereClause}`,
      ...params,
    );
    return rows.map((row) => ({
      id: expectString(row['id'], 'id'),
      source: NativeAgentSourceSchema.parse(expectString(row['source'], 'source')),
      nativeSessionId: expectString(row['native_session_id'], 'native_session_id'),
      filePath: expectString(row['file_path'], 'file_path'),
      fileMtimeMs: expectInt(row['file_mtime_ms'], 'file_mtime_ms'),
    }));
  }

  private buildSearchPlan(
    query: string,
    options?: SearchNativeSessionsOptions,
  ):
    | { readonly kind: 'empty' }
    | {
        readonly kind: 'fts';
        readonly matchExpr: string;
        readonly source: NativeAgentSource | undefined;
        readonly endReason: NativeSessionEndReason | undefined;
      }
    | {
        readonly kind: 'like';
        readonly tokens: readonly string[];
        readonly source: NativeAgentSource | undefined;
        readonly endReason: NativeSessionEndReason | undefined;
      } {
    const trimmed = query.replace(/\0/g, '').trim();
    if (trimmed.length === 0) {
      return { kind: 'empty' };
    }
    const tokens = trimmed
      .split(/\s+/)
      .filter((t) => t.replace(/"/g, '').length > 0);
    if (tokens.length === 0) {
      return { kind: 'empty' };
    }

    const source =
      options?.source !== undefined ? NativeAgentSourceSchema.parse(options.source) : undefined;
    const endReason =
      options?.endReason !== undefined
        ? NativeSessionEndReasonSchema.parse(options.endReason)
        : undefined;

    const allLong = tokens.every((t) => Array.from(t).length >= 3);
    if (allLong) {
      const matchExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
      return { kind: 'fts', matchExpr, source, endReason };
    }

    return { kind: 'like', tokens, source, endReason };
  }

  /**
   * Searches indexed native sessions across `title`, `cwd`, and `transcript_excerpt`.
   * - Queries whose whitespace-separated tokens are ALL `>= 3` chars use FTS5 `trigram` `MATCH`.
   * - Queries with any `1..2`-char token use SQL `AND`-chained escaped `LIKE` fallback.
   */
  searchFts(
    query: string,
    limitOrOptions?: number | SearchNativeSessionsOptions,
  ): NativeSessionSummary[] {
    const opts: SearchNativeSessionsOptions =
      typeof limitOrOptions === 'number'
        ? { limit: limitOrOptions }
        : (limitOrOptions ?? {});
    const limit = PositiveSafeIntSchema.parse(opts.limit ?? 50);
    const offset = opts.offset !== undefined ? NonNegativeSafeIntSchema.parse(opts.offset) : 0;
    const plan = this.buildSearchPlan(query, opts);
    if (plan.kind === 'empty') {
      return [];
    }

    if (plan.kind === 'fts') {
      const params: SQLInputValue[] = [plan.matchExpr];
      const extraClauses: string[] = [];
      if (plan.source !== undefined) {
        extraClauses.push('i.source = ?');
        params.push(plan.source);
      }
      if (plan.endReason !== undefined) {
        extraClauses.push('i.end_reason = ?');
        params.push(plan.endReason);
      }
      const extraWhere = extraClauses.length > 0 ? ` AND ${extraClauses.join(' AND ')}` : '';
      params.push(limit, offset);

      const rows = this.store.queryAll<Record<string, unknown>>(
        `SELECT ${SELECT_NATIVE_SESSION_COLUMNS_ALIASED}
         FROM native_sessions_fts
         JOIN native_sessions_index i ON i.id = native_sessions_fts.session_pk
         WHERE native_sessions_fts MATCH ?${extraWhere}
         ORDER BY bm25(native_sessions_fts), i.file_mtime_ms DESC, i.id ASC
         LIMIT ? OFFSET ?`,
        ...params,
      );
      return rows.map(mapNativeSessionRow);
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    for (const token of plan.tokens) {
      const likePattern = `%${escapeSqlLikePattern(token)}%`;
      conditions.push(
        "(title LIKE ? ESCAPE '\\' OR COALESCE(cwd, '') LIKE ? ESCAPE '\\' OR transcript_excerpt LIKE ? ESCAPE '\\')",
      );
      params.push(likePattern, likePattern, likePattern);
    }
    if (plan.source !== undefined) {
      conditions.push('source = ?');
      params.push(plan.source);
    }
    if (plan.endReason !== undefined) {
      conditions.push('end_reason = ?');
      params.push(plan.endReason);
    }
    params.push(limit, offset);

    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_NATIVE_SESSION_COLUMNS}
       FROM native_sessions_index
       WHERE ${conditions.join(' AND ')}
       ORDER BY file_mtime_ms DESC, id ASC
       LIMIT ? OFFSET ?`,
      ...params,
    );
    return rows.map(mapNativeSessionRow);
  }

  countSearchFts(query: string, options?: SearchNativeSessionsOptions): number {
    const plan = this.buildSearchPlan(query, options);
    if (plan.kind === 'empty') {
      return 0;
    }

    if (plan.kind === 'fts') {
      const params: SQLInputValue[] = [plan.matchExpr];
      const extraClauses: string[] = [];
      if (plan.source !== undefined) {
        extraClauses.push('i.source = ?');
        params.push(plan.source);
      }
      if (plan.endReason !== undefined) {
        extraClauses.push('i.end_reason = ?');
        params.push(plan.endReason);
      }
      const extraWhere = extraClauses.length > 0 ? ` AND ${extraClauses.join(' AND ')}` : '';
      const row = this.store.queryOne<Record<string, unknown>>(
        `SELECT COUNT(*) AS cnt
         FROM native_sessions_fts
         JOIN native_sessions_index i ON i.id = native_sessions_fts.session_pk
         WHERE native_sessions_fts MATCH ?${extraWhere}`,
        ...params,
      );
      return row === null ? 0 : expectInt(row['cnt'], 'cnt');
    }

    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    for (const token of plan.tokens) {
      const likePattern = `%${escapeSqlLikePattern(token)}%`;
      conditions.push(
        "(title LIKE ? ESCAPE '\\' OR COALESCE(cwd, '') LIKE ? ESCAPE '\\' OR transcript_excerpt LIKE ? ESCAPE '\\')",
      );
      params.push(likePattern, likePattern, likePattern);
    }
    if (plan.source !== undefined) {
      conditions.push('source = ?');
      params.push(plan.source);
    }
    if (plan.endReason !== undefined) {
      conditions.push('end_reason = ?');
      params.push(plan.endReason);
    }
    const row = this.store.queryOne<Record<string, unknown>>(
      `SELECT COUNT(*) AS cnt
       FROM native_sessions_index
       WHERE ${conditions.join(' AND ')}`,
      ...params,
    );
    return row === null ? 0 : expectInt(row['cnt'], 'cnt');
  }

  delete(id: string): boolean {
    const validId = EntityIdSchema.parse(id);
    return this.store.withTransaction(() => {
      this.store.run('DELETE FROM native_sessions_fts WHERE session_pk = ?', validId);
      const res = this.store.run('DELETE FROM native_sessions_index WHERE id = ?', validId);
      return res.changes > 0;
    });
  }

  deleteBySourceAndNativeId(source: NativeAgentSource, nativeSessionId: string): boolean {
    const validSource = NativeAgentSourceSchema.parse(source);
    const validNativeId = NonEmptyStringSchema.parse(nativeSessionId);
    return this.store.withTransaction(() => {
      const existing = this.findBySourceAndNativeId(validSource, validNativeId);
      if (existing === null) {
        return false;
      }
      this.store.run('DELETE FROM native_sessions_fts WHERE session_pk = ?', existing.id);
      const res = this.store.run('DELETE FROM native_sessions_index WHERE id = ?', existing.id);
      return res.changes > 0;
    });
  }
}
