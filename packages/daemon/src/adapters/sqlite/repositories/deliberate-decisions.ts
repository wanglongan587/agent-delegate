import crypto from 'node:crypto';
import * as C from '@agent-delegate/contracts';
import type {
  DeliberateDecisionsRepositoryPort,
  UpsertDeliberateDecisionInputPort,
} from '../../../ports/repositories-plans.js';
import { parseJsonColumn, type SqliteStoreLike } from '../row-normalizer.js';

type Row = Record<string, unknown>;
const TBL = 'workspace_deliberate_decisions';
const COLS =
  'id, workspace_id, plan_id, requirement_card_id, decision_key, title, rationale, rejected_alternatives_json, source_message_ids_json, status, created_at, updated_at';

function mapRow(r: Row): C.DeliberateDecision {
  const j = (k: string) => parseJsonColumn<unknown>(r[k], k);
  return C.DeliberateDecisionSchema.parse({
    id: r['id'],
    workspaceId: r['workspace_id'],
    planId: r['plan_id'],
    requirementCardId: r['requirement_card_id'],
    decisionKey: r['decision_key'],
    title: r['title'],
    rationale: r['rationale'],
    status: r['status'],
    createdAt: r['created_at'],
    updatedAt: r['updated_at'],
    rejectedAlternatives: j('rejected_alternatives_json'),
    sourceMessageIds: j('source_message_ids_json'),
  });
}

export class DeliberateDecisionsRepository implements DeliberateDecisionsRepositoryPort {
  constructor(private readonly store: SqliteStoreLike) {}

  upsert(input: UpsertDeliberateDecisionInputPort): C.DeliberateDecision {
    const wsId = C.EntityIdSchema.parse(input.workspaceId);
    const key = C.NonEmptyStringSchema.parse(input.decisionKey).trim();
    const now = new Date().toISOString();
    return this.store.withTransaction(() => {
      const row = this.store.queryOne<Row>(
        `SELECT ${COLS} FROM ${TBL} WHERE workspace_id = ? AND decision_key = ?`,
        wsId,
        key,
      );
      const ex = row ? mapRow(row) : null;
      const def = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
      const p = C.DeliberateDecisionSchema.parse({
        id: `dec_${crypto.randomUUID()}`,
        createdAt: now,
        ...ex,
        ...def,
        ...(ex ? { id: ex.id, createdAt: ex.createdAt } : {}),
        workspaceId: wsId,
        decisionKey: key,
        updatedAt: input.updatedAt ?? now,
      });
      const sql = `INSERT INTO ${TBL} (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, decision_key) DO UPDATE SET plan_id=excluded.plan_id, requirement_card_id=excluded.requirement_card_id,
          title=excluded.title, rationale=excluded.rationale, rejected_alternatives_json=excluded.rejected_alternatives_json,
          source_message_ids_json=excluded.source_message_ids_json, status=excluded.status, updated_at=excluded.updated_at`;
      const a1 = [p.id, p.workspaceId, p.planId, p.requirementCardId, p.decisionKey, p.title];
      const a2 = [
        p.rationale,
        JSON.stringify(p.rejectedAlternatives),
        JSON.stringify(p.sourceMessageIds),
      ];
      this.store.run(sql, ...a1, ...a2, p.status, p.createdAt, p.updatedAt);
      return p;
    });
  }

  listByWorkspace(wsId: string, opts?: { readonly status?: C.DeliberateDecisionStatus }) {
    const id = C.EntityIdSchema.parse(wsId);
    const st =
      opts?.status !== undefined ? C.DeliberateDecisionStatusSchema.parse(opts.status) : null;
    const sql = `SELECT ${COLS} FROM ${TBL} WHERE workspace_id = ?${st ? ' AND status = ?' : ''} ORDER BY updated_at DESC, id ASC`;
    return this.store.queryAll<Row>(sql, ...(st ? [id, st] : [id])).map(mapRow);
  }
}
