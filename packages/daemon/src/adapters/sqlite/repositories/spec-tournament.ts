import * as C from '@agent-delegate/contracts';
import type * as P from '../../../ports/repositories-plans.js';
import { parseJsonColumn, type SqliteStoreLike } from '../row-normalizer.js';

type Row = Record<string, unknown>;
const TBL = 'prototype_tournaments';
const COLS =
  'id, workspace_id, channel_id, plan_id, title, prompt, base_ref, status, candidates_json, winner_candidate_id, created_at, updated_at';

const row = (r: Row): C.PrototypeTournament =>
  C.PrototypeTournamentSchema.parse({
    id: r['id'],
    workspaceId: r['workspace_id'],
    channelId: r['channel_id'],
    planId: r['plan_id'],
    title: r['title'],
    prompt: r['prompt'],
    baseRef: r['base_ref'],
    status: r['status'],
    candidates: parseJsonColumn<unknown>(r['candidates_json'], 'candidates_json'),
    winnerCandidateId: r['winner_candidate_id'],
    createdAt: r['created_at'],
    updatedAt: r['updated_at'],
  });

export class PrototypeTournamentsRepository implements P.PrototypeTournamentsRepositoryPort {
  constructor(private readonly store: SqliteStoreLike) {}

  create(inp: P.CreatePrototypeTournamentInputPort): C.PrototypeTournament {
    const t = inp.createdAt ?? new Date().toISOString();
    const p = C.PrototypeTournamentSchema.parse({
      ...inp,
      createdAt: t,
      updatedAt: inp.updatedAt ?? t,
    });
    const q = `INSERT INTO ${TBL} (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    this.store.run(
      q,
      p.id,
      p.workspaceId,
      p.channelId,
      p.planId,
      p.title,
      p.prompt,
      p.baseRef,
      p.status,
      JSON.stringify(p.candidates),
      p.winnerCandidateId,
      p.createdAt,
      p.updatedAt,
    );
    return p;
  }

  findById(id: string) {
    const q = `SELECT ${COLS} FROM ${TBL} WHERE id = ?`;
    const r = this.store.queryOne<Row>(q, C.EntityIdSchema.parse(id));
    return r ? row(r) : null;
  }

  listByWorkspace(wsId: string) {
    const q = `SELECT ${COLS} FROM ${TBL} WHERE workspace_id = ? ORDER BY created_at DESC, id ASC`;
    return this.store.queryAll<Row>(q, C.EntityIdSchema.parse(wsId)).map(row);
  }

  update(id: string, patch: P.UpdatePrototypeTournamentInputPort) {
    return this.store.withTransaction(() => {
      const cur = this.findById(id);
      if (!cur) return null;
      const clean = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
      const p = C.PrototypeTournamentSchema.parse({
        ...cur,
        ...clean,
        updatedAt: patch.updatedAt ?? new Date().toISOString(),
      });
      const q = `UPDATE ${TBL} SET status = ?, candidates_json = ?, winner_candidate_id = ?, updated_at = ? WHERE id = ?`;
      this.store.run(
        q,
        p.status,
        JSON.stringify(p.candidates),
        p.winnerCandidateId,
        p.updatedAt,
        p.id,
      );
      return p;
    });
  }
}
