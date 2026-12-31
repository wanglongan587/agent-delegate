import crypto from 'node:crypto';
import * as C from '@agent-delegate/contracts';
import type {
  UpsertWorkspaceLessonInputPort,
  WorkspaceCorrectionSignalPort,
  WorkspaceLessonsRepositoryPort,
} from '../../../ports/workspace-lessons.js';
import * as N from '../row-normalizer.js';

type Row = Record<string, unknown>;
const L_MAP =
  'id:id,workspaceId:workspace_id,patternKey:pattern_key,title:title,category:category,ruleSummary:rule_summary,rootCause:root_cause,suggestedCheckScript:suggested_check_script,howToFix:how_to_fix,distinctDays:distinct_days_json,observationCount:observation_count,status:status,samples:samples_json,promotedAt:promoted_at,hardenedAt:hardened_at,createdAt:created_at,updatedAt:updated_at'
    .split(',')
    .map((s) => s.split(':')) as [keyof C.WorkspaceLesson, string][];
const L_COLS = L_MAP.map(([, c]) => c).join(', ');
const L_UPD = L_MAP.filter(([p]) => !['id', 'workspaceId', 'patternKey', 'createdAt'].includes(p))
  .map(([, c]) => `${c}=excluded.${c}`)
  .join(', ');
const T_COLS =
  'workspace_id, skill_name, mount_count, read_hit_count, last_mounted_at, last_read_hit_at, updated_at';

function mapLesson(r: Row): C.WorkspaceLesson {
  const o: Row = {};
  for (const [p, c] of L_MAP) {
    if (p === 'distinctDays' || p === 'samples') o[p] = N.parseJsonColumn<unknown>(r[c], c);
    else if (p === 'observationCount') o[p] = N.expectInt(r[c], c);
    else if (p === 'promotedAt' || p === 'hardenedAt') o[p] = N.expectNullableString(r[c], c);
    else o[p] = N.expectString(r[c], c);
  }
  return C.WorkspaceLessonSchema.parse(o);
}

function mapTel(r: Row): C.WorkspaceSkillTelemetry {
  const mc = N.expectInt(r['mount_count'], 'mount_count');
  const hc = N.expectInt(r['read_hit_count'], 'read_hit_count');
  return C.WorkspaceSkillTelemetrySchema.parse({
    workspaceId: N.expectString(r['workspace_id'], 'workspace_id'),
    skillName: N.expectString(r['skill_name'], 'skill_name'),
    mountCount: mc,
    readHitCount: hc,
    lastMountedAt: N.expectNullableString(r['last_mounted_at'], 'last_mounted_at'),
    lastReadHitAt: N.expectNullableString(r['last_read_hit_at'], 'last_read_hit_at'),
    isZombieRule: mc > 0 && hc === 0,
  });
}

const SIGNAL_QUERIES = [
  "SELECT 'diff_revert_mark' AS source, id AS refId, updated_at AS observedAt, file_path AS filePath, 'diff_revert' AS category, 'Reverted ' || hunk_key || ' in ' || file_path AS summary FROM diff_review_marks WHERE workspace_id=? AND decision='reverted' ORDER BY updated_at DESC, id DESC LIMIT ?",
  "SELECT 'plan_hunk_rejected' AS source, phd.plan_id || ':' || phd.hunk_key AS refId, phd.updated_at AS observedAt, CASE WHEN instr(phd.hunk_key,'#')>0 THEN substr(phd.hunk_key,1,instr(phd.hunk_key,'#')-1) ELSE NULL END AS filePath, 'plan_hunk_rejected' AS category, 'Rejected ' || phd.hunk_key AS summary FROM plan_hunk_decisions phd INNER JOIN execution_plans ep ON ep.id=phd.plan_id WHERE ep.workspace_id=? AND phd.decision='rejected' ORDER BY phd.updated_at DESC, phd.hunk_key ASC LIMIT ?",
  "SELECT 'turn_rollback' AS source, id AS refId, rolled_back_at AS observedAt, json_extract(changed_files_json,'$[0]') AS filePath, COALESCE('turn_rollback_' || role_code,'turn_rollback') AS category, 'Rolled back ' || COALESCE(json_extract(changed_files_json,'$[0]'),'workspace') AS summary FROM turn_fs_snapshots WHERE workspace_id=? AND rolled_back_at IS NOT NULL ORDER BY rolled_back_at DESC, id DESC LIMIT ?",
  "SELECT 'maker_blocker' AS source, e.seq_id || ':' || COALESCE(b.key,0) AS refId, e.created_at AS observedAt, json_extract(b.value,'$.file') AS filePath, COALESCE(NULLIF(trim(json_extract(b.value,'$.category')),''), e.event_type) AS category, COALESCE(NULLIF(trim(json_extract(b.value,'$.narrowFix')),''), 'Review ' || e.event_type) AS summary FROM events_log e LEFT JOIN json_each(CASE WHEN json_type(e.payload_json,'$.blockers')='array' THEN json_extract(e.payload_json,'$.blockers') ELSE '[]' END) b WHERE e.workspace_id=? AND e.event_type IN ('plan.adversarial_review_rejected','plan.adversarial_review_escalated') ORDER BY e.seq_id DESC LIMIT ?",
  "SELECT 'subtask_failure' AS source, sr.id AS refId, COALESCE(sr.finished_at,sr.started_at) AS observedAt, COALESCE(json_extract(sr.out_of_scope_paths_json,'$[0]'),json_extract(st.allow_paths_json,'$[0]')) AS filePath, COALESCE(sr.failure_reason,'verify_failed') AS category, COALESCE(NULLIF(trim(sr.error_message),''),NULLIF(trim(sr.verify_output_tail),''),'Subtask ' || sr.status) AS summary FROM subtask_runs sr INNER JOIN subtasks st ON st.id=sr.subtask_id INNER JOIN execution_plans ep ON ep.id=st.plan_id WHERE ep.workspace_id=? AND (sr.status IN ('failed','timed_out') OR (sr.verify_exit_code IS NOT NULL AND sr.verify_exit_code != 0)) ORDER BY COALESCE(sr.finished_at,sr.started_at) DESC, sr.id DESC LIMIT ?",
] as const;

export class WorkspaceLessonsRepository implements WorkspaceLessonsRepositoryPort {
  constructor(private readonly store: N.SqliteStoreLike) {}

  upsertLesson(input: UpsertWorkspaceLessonInputPort): C.WorkspaceLesson {
    const wsId = C.EntityIdSchema.parse(input.workspaceId);
    const key = C.NonEmptyStringSchema.parse(input.patternKey).trim();
    const now = new Date().toISOString();
    return this.store.withTransaction(() => {
      const q = `SELECT ${L_COLS} FROM workspace_lessons WHERE workspace_id=? AND pattern_key=?`;
      const ex = ((r) => (r ? mapLesson(r) : null))(this.store.queryOne<Row>(q, wsId, key));
      const p = C.WorkspaceLessonSchema.parse({
        ...input,
        id: ex?.id ?? input.id ?? `les_${crypto.randomUUID()}`,
        workspaceId: wsId,
        patternKey: key,
        rootCause: input.rootCause ?? ex?.rootCause ?? '',
        samples: input.samples ?? ex?.samples ?? [],
        promotedAt: input.promotedAt !== undefined ? input.promotedAt : (ex?.promotedAt ?? null),
        hardenedAt: input.hardenedAt !== undefined ? input.hardenedAt : (ex?.hardenedAt ?? null),
        createdAt: ex?.createdAt ?? input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      });
      const v = L_MAP.map(([k]) =>
        k === 'distinctDays' || k === 'samples' ? JSON.stringify(p[k]) : p[k],
      ) as (string | number | null)[];
      const sql = `INSERT INTO workspace_lessons (${L_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id, pattern_key) DO UPDATE SET ${L_UPD}`;
      this.store.run(sql, ...v);
      return p;
    });
  }

  findLessonById(id: string): C.WorkspaceLesson | null {
    const sql = `SELECT ${L_COLS} FROM workspace_lessons WHERE id=?`;
    const row = this.store.queryOne<Row>(sql, C.EntityIdSchema.parse(id));
    return row ? mapLesson(row) : null;
  }

  listLessonsByWorkspace(wsId: string, opts?: { readonly status?: C.WorkspaceLessonStatus }) {
    const id = C.EntityIdSchema.parse(wsId);
    const st = opts?.status ? C.WorkspaceLessonStatusSchema.parse(opts.status) : null;
    const sql = `SELECT ${L_COLS} FROM workspace_lessons WHERE workspace_id=?${st ? ' AND status=?' : ''} ORDER BY updated_at DESC, id ASC`;
    return this.store.queryAll<Row>(sql, ...(st ? [id, st] : [id])).map(mapLesson);
  }

  updateLessonStatus(
    id: string,
    status: C.WorkspaceLessonStatus,
    opts?: { promotedAt?: string | null; hardenedAt?: string | null; updatedAt?: string },
  ): C.WorkspaceLesson | null {
    const validId = C.EntityIdSchema.parse(id);
    const next = C.WorkspaceLessonStatusSchema.parse(status);
    const now = opts?.updatedAt ?? new Date().toISOString();
    return this.store.withTransaction(() => {
      const ex = this.findLessonById(validId);
      if (!ex) return null;
      const autoP = next === 'promotion_ready' && !ex.promotedAt ? now : ex.promotedAt;
      const promo = opts?.promotedAt !== undefined ? opts.promotedAt : autoP;
      const clearH = next === 'observed' || next === 'dismissed' ? null : ex.hardenedAt;
      const autoH = next === 'hardened' ? (ex.hardenedAt ?? now) : clearH;
      const hard = opts?.hardenedAt !== undefined ? opts.hardenedAt : autoH;
      const sql = `UPDATE workspace_lessons SET status=?, promoted_at=?, hardened_at=?, updated_at=? WHERE id=? RETURNING ${L_COLS}`;
      const row = this.store.queryOne<Row>(sql, next, promo, hard, now, validId);
      return row ? mapLesson(row) : null;
    });
  }

  private bump(wsId: string, skill: string, ts: string, isHit: boolean): C.WorkspaceSkillTelemetry {
    const upd = isHit
      ? 'read_hit_count=read_hit_count+1, last_read_hit_at=excluded.last_read_hit_at'
      : 'mount_count=mount_count+1, last_mounted_at=excluded.last_mounted_at';
    const sql = `INSERT INTO workspace_skill_telemetry (${T_COLS}) VALUES (?,?,?,?,?,?,?) ON CONFLICT(workspace_id, skill_name) DO UPDATE SET ${upd}, updated_at=excluded.updated_at RETURNING ${T_COLS}`;
    const args = isHit ? [0, 1, null, ts] : [1, 0, ts, null];
    const row = this.store.queryOne<Row>(
      sql,
      C.EntityIdSchema.parse(wsId),
      C.SafeSkillNameSchema.parse(skill),
      ...args,
      C.IsoTimestampSchema.parse(ts),
    )!;
    return mapTel(row);
  }

  recordSkillMount(i: { workspaceId: string; skillName: string; mountedAt: string }) {
    return this.bump(i.workspaceId, i.skillName, i.mountedAt, false);
  }
  recordSkillReadHit(i: { workspaceId: string; skillName: string; readHitAt: string }) {
    return this.bump(i.workspaceId, i.skillName, i.readHitAt, true);
  }
  listSkillTelemetryByWorkspace(wsId: string): C.WorkspaceSkillTelemetry[] {
    const sql = `SELECT ${T_COLS} FROM workspace_skill_telemetry WHERE workspace_id=? ORDER BY mount_count DESC, read_hit_count ASC, skill_name ASC`;
    return this.store.queryAll<Row>(sql, C.EntityIdSchema.parse(wsId)).map(mapTel);
  }
  listWorkspaceCorrectionSignals(wsId: string, opts?: { readonly limitPerSource?: number }) {
    const id = C.EntityIdSchema.parse(wsId);
    const lim = C.PositiveSafeIntSchema.parse(opts?.limitPerSource ?? 200);
    return SIGNAL_QUERIES.flatMap(
      (sql) => this.store.queryAll<Row>(sql, id, lim) as unknown as WorkspaceCorrectionSignalPort[],
    );
  }
}
