import type { HunkDecision, HunkDecisionEntry } from '@agent-delegate/shared';
import { HunkDecisionEntrySchema } from '@agent-delegate/shared';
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

  upsert(planId: string, hunkKey: string, decision: HunkDecision, updatedAt: string): HunkDecisionEntry {
    this.store.run(
      `INSERT INTO plan_hunk_decisions (plan_id, hunk_key, decision, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(plan_id, hunk_key) DO UPDATE SET
         decision = excluded.decision,
         updated_at = excluded.updated_at`,
      planId,
      hunkKey,
      decision,
      updatedAt,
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
}