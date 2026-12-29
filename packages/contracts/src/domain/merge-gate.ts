import type { DiffFileEntry } from './diff.js';
import type { ExecutionPlanStatus } from './enums.js';
import { hunkLineStats } from './plan-diff-parse.js';

export type DeliveryState = 'pending' | 'merged' | 'dropped';
export type HunkDecisions = Readonly<Record<string, 'accepted' | 'rejected'>>;
export interface HunkDecisionFingerprintEntry {
  readonly hunkKey: string;
  readonly decision: 'accepted' | 'rejected';
  readonly viaBulk?: boolean | null;
  readonly updatedAt?: string | null;
}
export interface ReviewTotals {
  readonly add: number;
  readonly del: number;
  readonly accepted: number;
  readonly rejected: number;
  readonly pending: number;
  readonly all: number;
}
type SubLike = { readonly id: string; readonly status: string };
type RunLike = {
  readonly id?: string;
  readonly subtaskId: string;
  readonly attemptNumber?: number;
  readonly status?: string;
  readonly verifyExitCode: number | null;
  readonly startedAt: string;
};

export function computeDecisionSetFingerprint(input: {
  readonly planId: string | null;
  readonly bulkAccepted: boolean;
  readonly decisions: readonly HunkDecisionFingerprintEntry[];
}): string | null {
  if (!input.planId?.trim()) return null;
  const uniq = [...new Map(input.decisions.map((e) => [e.hunkKey, e])).values()].sort((a, b) =>
    a.hunkKey < b.hunkKey ? -1 : a.hunkKey > b.hunkKey ? 1 : 0,
  );
  const decisions = uniq.map(({ hunkKey, decision, viaBulk, updatedAt }) => ({
    hunkKey,
    decision,
    viaBulk: viaBulk ?? null,
    updatedAt: updatedAt ?? null,
  }));
  return JSON.stringify({
    v: 1,
    planId: input.planId,
    bulkAccepted: input.bulkAccepted,
    decisions,
  });
}

export function isBulkAckSatisfied(input: {
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  readonly decisionFingerprint?: string | null;
  readonly bulkAckFingerprint?: string | null;
}): boolean {
  if (!input.bulkAccepted) return true;
  if (!input.bulkAck) return false;
  const { decisionFingerprint: df, bulkAckFingerprint: bf } = input;
  return df === undefined && bf === undefined ? true : Boolean(df && bf === df);
}

export function computeReviewTotals(
  files: readonly DiffFileEntry[],
  decisions: HunkDecisions,
): ReviewTotals {
  let add = 0,
    del = 0,
    accepted = 0,
    rejected = 0,
    pending = 0,
    all = 0;
  for (const f of files) {
    for (const h of f.hunks) {
      all += 1;
      const st = decisions[h.hunkKey] ?? 'pending';
      if (st === 'rejected') {
        rejected += 1;
        continue;
      }
      const s = hunkLineStats(h);
      add += s.add;
      del += s.del;
      if (st === 'accepted') accepted += 1;
      else pending += 1;
    }
  }
  return { add, del, accepted, rejected, pending, all };
}

export interface MergeGateInput {
  readonly delivery: DeliveryState;
  readonly planStatus: ExecutionPlanStatus | null;
  readonly readinessKnown: boolean;
  readonly conflictCheckSupported: boolean;
  readonly conflictFiles: readonly string[];
  readonly mainAhead?: number;
  readonly totals: ReviewTotals;
  readonly verifyFailedCount: number;
  readonly forceMerge: boolean;
  readonly forceMergeReason?: string | null;
  readonly requireForceMergeReason?: boolean;
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  readonly decisionFingerprint?: string | null;
  readonly bulkAckFingerprint?: string | null;
  readonly highRiskFuseTriggered?: boolean;
  readonly highRiskFuseSignedOff?: boolean;
  readonly truncated?: boolean;
  readonly pendingWriteCount?: number;
  readonly baselineMode?: 'clean_head' | 'dirty_snapshot' | null;
  readonly dirtySnapshotCommit?: string | null;
  readonly targetBranch?: string | null;
}

export interface MergeGate {
  readonly canMerge: boolean;
  readonly reason: string | null;
}

const STATUS_MSG: Record<string, string> = {
  draft: '计划待你批准',
  awaiting_approval: '计划待你批准',
  running: '计划执行中，全部子任务就绪后才能合入',
  paused: '计划执行中，全部子任务就绪后才能合入',
  failed: '计划验证失败，先处理失败',
  cancelled: '计划已取消',
};

export function resolveFullMergeGate(input: MergeGateInput): MergeGate {
  const tb = input.targetBranch?.trim() || 'main',
    local = tb === 'local';
  const deny = (reason: string): MergeGate => ({ canMerge: false, reason });
  if (input.delivery === 'merged') return deny(local ? '已交付到本地目录' : `已合入 ${tb}`);
  if (input.delivery === 'dropped') return deny('已放弃这次交付');
  if (input.planStatus !== 'ready_to_merge') {
    if (input.planStatus === 'merged') return deny(local ? '已交付到本地目录' : `已合入 ${tb}`);
    return deny(STATUS_MSG[input.planStatus ?? ''] ?? '计划状态未知，暂不能合入');
  }
  if (input.totals.all === 0) return deny('计划没有文件改动');
  if (input.truncated) return deny('变更内容被截断，无法完整审阅');
  if ((input.pendingWriteCount ?? 0) > 0) return deny('审阅决定正在保存，请稍候再试');
  const dirty = input.baselineMode === 'dirty_snapshot' || Boolean(input.dirtySnapshotCommit);
  if (dirty && input.totals.rejected > 0)
    return deny('脏工作树快照基线暂不支持跳过被拒 hunk，请全部接受或放弃重试');
  if (!local) {
    if (!input.readinessKnown) return deny('冲突检测尚未完成，请刷新后重试');
    if (!input.conflictCheckSupported) return deny(`冲突检测不可用，无法确认与 ${tb} 无冲突`);
    if (input.conflictFiles.length > 0) {
      const ahead =
        input.mainAhead && input.mainAhead > 0 ? `，${tb} 已前进 ${input.mainAhead} 个 commit` : '';
      return deny(`与 ${tb} 有冲突（${input.conflictFiles.join('、')}）${ahead}，先解冲突`);
    }
  }
  if (input.highRiskFuseTriggered && !input.highRiskFuseSignedOff)
    return deny('命中高危 Diff 熔断，需要人工逐项签字确认');
  if (input.totals.pending > 0) return deny(`还有 ${input.totals.pending} 个 hunk 未决定`);
  if (input.totals.accepted === 0) return deny('没有可合入的改动');
  if (input.verifyFailedCount > 0) {
    if (!input.forceMerge) return deny(`${input.verifyFailedCount} 个子任务验证失败`);
    if (
      (input.requireForceMergeReason || input.forceMergeReason !== undefined) &&
      !input.forceMergeReason?.trim()
    ) {
      return deny('验证失败强制合入必须填写原因');
    }
  }
  const ack = isBulkAckSatisfied({
    bulkAccepted: input.bulkAccepted,
    bulkAck: input.bulkAck,
    ...(input.decisionFingerprint !== undefined
      ? { decisionFingerprint: input.decisionFingerprint }
      : {}),
    ...(input.bulkAckFingerprint !== undefined
      ? { bulkAckFingerprint: input.bulkAckFingerprint }
      : {}),
  });
  return ack ? { canMerge: true, reason: null } : deny('有批量接受的 hunk，需要你确认');
}

export function sortSubtaskRunsAsc<T extends RunLike>(runs: readonly T[]): T[] {
  return [...runs].sort((a, b) =>
    typeof a.attemptNumber === 'number' &&
    typeof b.attemptNumber === 'number' &&
    a.attemptNumber !== b.attemptNumber
      ? a.attemptNumber - b.attemptNumber
      : a.startedAt.localeCompare(b.startedAt) || (a.id && b.id ? a.id.localeCompare(b.id) : 0),
  );
}

export function getLatestSubtaskRun<T extends RunLike>(
  runs: readonly T[],
  subtaskId: string,
): T | undefined {
  const ordered = sortSubtaskRunsAsc(runs.filter((r) => r.subtaskId === subtaskId));
  return ordered[ordered.length - 1];
}

export function isSubtaskVerifyFailed(subtask: SubLike, latestRun: RunLike | undefined): boolean {
  if (!latestRun) return false;
  if (latestRun.verifyExitCode !== null && latestRun.verifyExitCode !== 0) return true;
  return subtask.status !== 'merged' && latestRun.status === 'failed';
}

export function countVerifyFailures(
  subtasks: readonly SubLike[],
  runs: readonly RunLike[],
): number {
  return subtasks.filter((st) => isSubtaskVerifyFailed(st, getLatestSubtaskRun(runs, st.id)))
    .length;
}
