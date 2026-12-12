// M1 验收台（07-FINAL-DESIGN §5.3 合入五道 gate / §4 S3 hunk 真状态 / §5.4 可撤销语义）。
// 纯函数：hunk 决定态、文件态推导、总计（只统计未拒绝 hunk）、五道合入 gate。
// 数字同源：交付卡 / 全宽审阅 / 回执 / 侧栏摘要共用 computeReviewTotals。
import type { DiffFileEntry, ExecutionPlanStatus } from '@agent-delegate/shared';
import { hunkLineStats } from '@agent-delegate/shared';

export type HunkDecisionState = 'accepted' | 'rejected' | 'pending';
export type FileDecisionState = 'accepted' | 'rejected' | 'partial' | 'pending';
export type DeliveryState = 'pending' | 'merged' | 'dropped';

/** hunkKey → 决定（来自 daemon 真实写回，而非原始 diff 数据）。 */
export type HunkDecisions = Readonly<Record<string, 'accepted' | 'rejected'>>;

export interface ReviewTotals {
  readonly add: number;
  readonly del: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly pending: number;
  readonly all: number;
}

export function hunkDecisionState(hunkKey: string, decisions: HunkDecisions): HunkDecisionState {
  return decisions[hunkKey] ?? 'pending';
}

export function fileDecisionState(file: DiffFileEntry, decisions: HunkDecisions): FileDecisionState {
  if (file.hunks.length === 0) {
    return 'pending';
  }
  const states = file.hunks.map((h) => hunkDecisionState(h.hunkKey, decisions));
  if (states.every((s) => s === 'accepted')) return 'accepted';
  if (states.every((s) => s === 'rejected')) return 'rejected';
  if (states.some((s) => s !== 'pending')) return 'partial';
  return 'pending';
}

/** 总计只统计未拒绝的 hunk（被拒 hunk 合入时跳过，不计入将合入的 +/-）。 */
export function computeReviewTotals(
  files: readonly DiffFileEntry[],
  decisions: HunkDecisions,
): ReviewTotals {
  let add = 0;
  let del = 0;
  let accepted = 0;
  let rejected = 0;
  let pending = 0;
  let all = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      all += 1;
      const state = hunkDecisionState(h.hunkKey, decisions);
      if (state === 'rejected') {
        rejected += 1;
        continue;
      }
      const s = hunkLineStats(h);
      add += s.add;
      del += s.del;
      if (state === 'accepted') accepted += 1;
      else pending += 1;
    }
  }
  return { add, del, accepted, rejected, pending, all };
}

export interface MergeGateInput {
  readonly delivery: DeliveryState;
  readonly planStatus: ExecutionPlanStatus | null;
  /** 冲突前置检测是否已加载（未加载/失败时不得声称无冲突）。 */
  readonly readinessKnown: boolean;
  readonly conflictCheckSupported: boolean;
  readonly conflictFiles: readonly string[];
  /** M5 ②（07 §11.1 #6 同源）：main 已前进的 commit 数（可选，缺省时不写这句）。 */
  readonly mainAhead?: number;
  readonly totals: ReviewTotals;
  readonly verifyFailedCount: number;
  readonly forceMerge: boolean;
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  /** M1 复核 P2-5：diff 被截断时无法完整审阅，禁止合入。 */
  readonly truncated?: boolean;
}

export interface MergeGate {
  readonly canMerge: boolean;
  readonly reason: string | null;
}

function planStatusReason(status: ExecutionPlanStatus | null): string {
  switch (status) {
    case 'draft':
    case 'awaiting_approval':
      return '计划待你批准';
    case 'running':
    case 'paused':
      return '计划执行中，全部子任务就绪后才能合入';
    case 'failed':
      return '计划验证失败，先处理失败';
    case 'merged':
      return '已合入 main';
    case 'cancelled':
      return '计划已取消';
    default:
      return '计划状态未知，暂不能合入';
  }
}

/**
 * 合入五道 gate（顺序同原型 planGate）：
 * 交付态 → 计划状态 → 冲突已解决 → 全部 hunk 已决定 → 无未处理失败(或 override) → 批量接受已确认。
 * 任一不满足 → disabled + 诚实中文原因。
 */
export function resolveFullMergeGate(input: MergeGateInput): MergeGate {
  if (input.delivery === 'merged') {
    return { canMerge: false, reason: '已合入 main' };
  }
  if (input.delivery === 'dropped') {
    return { canMerge: false, reason: '已放弃这次交付' };
  }
  if (input.planStatus !== 'ready_to_merge') {
    return { canMerge: false, reason: planStatusReason(input.planStatus) };
  }
  if (input.totals.all === 0) {
    return { canMerge: false, reason: '计划没有文件改动' };
  }
  if (input.truncated === true) {
    return { canMerge: false, reason: '变更内容被截断，无法完整审阅' };
  }
  if (!input.readinessKnown) {
    return { canMerge: false, reason: '冲突检测尚未完成，请刷新后重试' };
  }
  if (!input.conflictCheckSupported) {
    return { canMerge: false, reason: '冲突检测不可用，无法确认与 main 无冲突' };
  }
  if (input.conflictFiles.length > 0) {
    // M5 ②：gate 原因与收件箱 / 证据台显示**同一组数字**（冲突文件 + main 前进数）。
    const ahead =
      typeof input.mainAhead === 'number' && input.mainAhead > 0
        ? `，main 已前进 ${input.mainAhead} 个 commit`
        : '';
    return {
      canMerge: false,
      reason: `与 main 有冲突（${input.conflictFiles.join('、')}）${ahead}，先解冲突`,
    };
  }
  if (input.totals.pending > 0) {
    return { canMerge: false, reason: `还有 ${input.totals.pending} 个 hunk 未决定` };
  }
  if (input.verifyFailedCount > 0 && !input.forceMerge) {
    return { canMerge: false, reason: `${input.verifyFailedCount} 个子任务验证失败` };
  }
  if (input.bulkAccepted && !input.bulkAck) {
    return { canMerge: false, reason: '有批量接受的 hunk，需要你确认' };
  }
  return { canMerge: true, reason: null };
}

/** 从 plan detail 的 runs 推导未处理的验证失败数。
 * 口径：子任务未合入（merged）且最新一次 run verifyExitCode≠0。
 * 含 failed / cancelled（验证失败后被放弃）——失败真实发生且未被修复，需用户显式 override。 */
export function countVerifyFailures(
  subtasks: readonly { id: string; status: string }[],
  runs: readonly { subtaskId: string; verifyExitCode: number | null; startedAt: string }[],
): number {
  let count = 0;
  for (const st of subtasks) {
    if (st.status === 'merged') continue;
    const stRuns = runs
      .filter((r) => r.subtaskId === st.id)
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const latest = stRuns[stRuns.length - 1];
    if (latest !== undefined && latest.verifyExitCode !== null && latest.verifyExitCode !== 0) {
      count += 1;
    }
  }
  return count;
}

/** 验证摘要（交付卡 / 收件箱交付卡同源）：没跑过验证就不写「验证通过」。 */
export function verifySummaryLabel(
  subtasks: readonly { id: string; status: string }[],
  runs: readonly { subtaskId: string; verifyExitCode: number | null; startedAt: string }[],
): string {
  const failed = countVerifyFailures(subtasks, runs);
  if (failed > 0) {
    return `${failed} 个子任务验证失败`;
  }
  if (subtasks.length === 0) {
    return '无验证命令';
  }
  const verified = subtasks.some((st) =>
    runs.some((r) => r.subtaskId === st.id && r.verifyExitCode !== null),
  );
  return verified ? '验证通过' : '尚未运行验证命令';
}