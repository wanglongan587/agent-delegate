import type { HunkDecision, HunkDecisionEntry } from '@agent-delegate/contracts';
import { HunkDecisionEntrySchema } from '@agent-delegate/contracts';
import { expectString, type SqliteStoreLike } from '../row-normalizer.js';

const SELECT_COLUMNS = 'plan_id, hunk_key, decision, updated_at';

function mapRow(row: Record<string, unknown>): HunkDecisionEntry {
  return HunkDecisionEntrySchema.parse({
    hunkKey: expectString(row['hunk_key'], 'hunk_key'),
    decision: expectString(row['decision'], 'decision'),
    updatedAt: expectString(row['updated_at'], 'updated_at'),
  });
}

/**
 * M1（07-FINAL-DESIGN §7）：计划 hunk 级接受/拒绝决定。
 * 语义 = 合入时跳过；被拒 hunk 仍留在集成工作树。决定随计划级联删除。
 */
export class PlanHunkDecisionsRepository {
  constructor(private readonly store: SqliteStoreLike) {}

  listByPlan(planId: string): HunkDecisionEntry[] {
    const rows = this.store.queryAll<Record<string, unknown>>(
      `SELECT ${SELECT_COLUMNS} FROM plan_hunk_decisions WHERE plan_id = ? ORDER BY hunk_key ASC`,
      planId,
    );
    return rows.map(mapRow);
  }

  upsert(
    planId: string,
    hunkKey: string,
    decision: HunkDecision,
    updatedAt: string,
    viaBulk = false,
  ): HunkDecisionEntry {
    this.store.run(
      `INSERT INTO plan_hunk_decisions (plan_id, hunk_key, decision, updated_at, via_bulk)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(plan_id, hunk_key) DO UPDATE SET
         decision = excluded.decision,
         updated_at = excluded.updated_at,
         via_bulk = excluded.via_bulk`,
      planId,
      hunkKey,
      decision,
      updatedAt,
      viaBulk ? 1 : 0,
    );
    return HunkDecisionEntrySchema.parse({ hunkKey, decision, updatedAt });
  }

  delete(planId: string, hunkKey: string): void {
    this.store.run(
      'DELETE FROM plan_hunk_decisions WHERE plan_id = ? AND hunk_key = ?',
      planId,
      hunkKey,
    );
  }

  /** 是否存在经批量接受写入的已接受 hunk（复核 P2-1：服务端推导，刷新/重进不丢失）。 */
  hasBulkAccepted(planId: string): boolean {
    const row = this.store.queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM plan_hunk_decisions WHERE plan_id = ? AND decision = 'accepted' AND via_bulk = 1",
      planId,
    );
    return (row?.n ?? 0) > 0;
  }
}
