// M0 计划作用域与合入 gate（07-FINAL-DESIGN §7 P0 / §5.3 的 M0 最小子集）。
// 完整的五道合入 gate（冲突 / hunk 决定 / override / 批量确认）属 M1，需要 daemon 契约；
// 这里只实现"计划状态"这一道，且理由必须诚实、中文、可上屏。
import type { ExecutionPlanStatus } from '@agent-delegate/contracts';

export type PlanMergeGate = {
  readonly canMerge: boolean;
  readonly reason: string | null;
};

export function resolveDefaultDiffScope(hasActivePlan: boolean): 'all_plan' | 'working_tree' {
  return hasActivePlan ? 'all_plan' : 'working_tree';
}

export function resolvePlanMergeGate(
  status: ExecutionPlanStatus | null,
  fileCount: number,
): PlanMergeGate {
  if (status === null) {
    // 无计划的通道（直接 worktree 等）沿用既有行为：有改动即可合入。
    return { canMerge: fileCount > 0, reason: null };
  }
  switch (status) {
    case 'ready_to_merge':
      return fileCount > 0
        ? { canMerge: true, reason: null }
        : { canMerge: false, reason: '当前视图没有文件改动，切回「计划总计」再审阅' };
    case 'merged':
      return { canMerge: false, reason: '已合入 main' };
    case 'cancelled':
      return { canMerge: false, reason: '计划已取消' };
    case 'draft':
    case 'awaiting_approval':
      return { canMerge: false, reason: '计划待你批准' };
    case 'running':
    case 'paused':
      return { canMerge: false, reason: '计划执行中，全部子任务就绪后才能合入' };
    case 'failed':
      return { canMerge: false, reason: '计划验证失败，先处理失败' };
  }
}