// M1 验收台（07-FINAL-DESIGN §5.3 合入五道 gate / §4 S3 hunk 真状态 / §5.4 可撤销语义）。
// 纯函数：hunk 决定态、文件态推导、总计（只统计未拒绝 hunk）、五道合入 gate。
// 数字同源：交付卡 / 全宽审阅 / 回执 / 侧栏摘要共用 computeReviewTotals。
import type { DiffFileEntry } from '@agent-delegate/contracts';
import {
  computeDecisionSetFingerprint,
  computeReviewTotals,
  countVerifyFailures,
  getLatestSubtaskRun,
  hunkLineStats,
  isBulkAckSatisfied,
  isSubtaskVerifyFailed,
  resolveFullMergeGate,
  sortSubtaskRunsAsc,
  type DeliveryState,
  type HunkDecisionFingerprintEntry,
  type HunkDecisions,
  type MergeGate,
  type MergeGateInput,
  type ReviewTotals,
} from '@agent-delegate/contracts';

export {
  computeDecisionSetFingerprint,
  computeReviewTotals,
  countVerifyFailures,
  getLatestSubtaskRun,
  isBulkAckSatisfied,
  isSubtaskVerifyFailed,
  resolveFullMergeGate,
  sortSubtaskRunsAsc,
  type DeliveryState,
  type HunkDecisionFingerprintEntry,
  type HunkDecisions,
  type MergeGate,
  type MergeGateInput,
  type ReviewTotals,
};

type HunkDecisionState = 'accepted' | 'rejected' | 'pending';
type FileDecisionState = 'accepted' | 'rejected' | 'partial' | 'pending';

export function hunkDecisionState(hunkKey: string, decisions: HunkDecisions): HunkDecisionState {
  return decisions[hunkKey] ?? 'pending';
}

export function fileDecisionState(
  file: DiffFileEntry,
  decisions: HunkDecisions,
): FileDecisionState {
  if (file.hunks.length === 0) {
    return 'pending';
  }
  const states = file.hunks.map((h) => hunkDecisionState(h.hunkKey, decisions));
  if (states.every((s) => s === 'accepted')) return 'accepted';
  if (states.every((s) => s === 'rejected')) return 'rejected';
  if (states.some((s) => s !== 'pending')) return 'partial';
  return 'pending';
}

interface VerifySubtaskLike {
  readonly id: string;
  readonly status: string;
  readonly verifyCommand?: string | null;
  readonly optional?: boolean;
}

interface VerifyRunLike {
  readonly id?: string;
  readonly subtaskId: string;
  readonly attemptNumber?: number;
  readonly status?: string;
  readonly verifyExitCode: number | null;
  readonly startedAt: string;
}

interface RawDiffTotals {
  readonly add: number;
  readonly del: number;
  readonly hunks: number;
}

interface VerifyStatusSummary {
  readonly kind: 'none' | 'unrun' | 'failed' | 'passed';
  readonly failedCount: number;
  readonly execFailedCount?: number;
  readonly verifyCommandFailedCount?: number;
  readonly label: string;
  readonly shortLabel: string;
}

/** 原始 diff 改动总计（不受任何 rejected hunk 扣减；与 computeReviewTotals 同源于 files）。 */
export function computeRawDiffTotals(files: readonly DiffFileEntry[]): RawDiffTotals {
  let add = 0;
  let del = 0;
  let hunks = 0;
  for (const f of files) {
    if (f.hunks.length > 0) {
      for (const h of f.hunks) {
        hunks += 1;
        const s = hunkLineStats(h);
        add += s.add;
        del += s.del;
      }
    } else {
      add += f.additions;
      del += f.deletions;
    }
  }
  return { add, del, hunks };
}

export function verifyStatusSummary(
  subtasks: readonly VerifySubtaskLike[],
  runs: readonly VerifyRunLike[],
): VerifyStatusSummary {
  let execFailedCount = 0;
  let verifyCommandFailedCount = 0;
  for (const st of subtasks) {
    const latest = getLatestSubtaskRun(runs, st.id);
    if (!isSubtaskVerifyFailed(st, latest) || latest === undefined) {
      continue;
    }
    if (latest.verifyExitCode !== null && latest.verifyExitCode !== 0) {
      verifyCommandFailedCount += 1;
    } else if (latest.status === 'failed') {
      execFailedCount += 1;
    }
  }
  const failedCount = execFailedCount + verifyCommandFailedCount;
  if (failedCount > 0) {
    if (execFailedCount > 0 && verifyCommandFailedCount > 0) {
      return {
        kind: 'failed',
        failedCount,
        execFailedCount,
        verifyCommandFailedCount,
        label: `${execFailedCount} 个子任务执行失败、${verifyCommandFailedCount} 个验证失败`,
        shortLabel: `${failedCount} 个子任务失败`,
      };
    }
    if (execFailedCount > 0) {
      return {
        kind: 'failed',
        failedCount,
        execFailedCount,
        verifyCommandFailedCount: 0,
        label: `${execFailedCount} 个子任务执行失败`,
        shortLabel: `${execFailedCount} 个执行失败`,
      };
    }
    return {
      kind: 'failed',
      failedCount,
      execFailedCount: 0,
      verifyCommandFailedCount,
      label: `${verifyCommandFailedCount} 个子任务验证失败`,
      shortLabel: `${verifyCommandFailedCount} 个验证失败`,
    };
  }
  if (subtasks.length === 0) {
    return { kind: 'none', failedCount: 0, label: '无验证命令', shortLabel: '无命令' };
  }
  const hasExplicitCommandField = subtasks.some((st) => st.verifyCommand !== undefined);
  if (hasExplicitCommandField) {
    const configured = subtasks.filter(
      (st) => typeof st.verifyCommand === 'string' && st.verifyCommand.trim().length > 0,
    );
    if (configured.length === 0) {
      return { kind: 'none', failedCount: 0, label: '无验证命令', shortLabel: '无命令' };
    }
    const allConfiguredPassed = configured.every((st) => {
      const latest = getLatestSubtaskRun(runs, st.id);
      return latest !== undefined && latest.verifyExitCode === 0;
    });
    return allConfiguredPassed
      ? { kind: 'passed', failedCount: 0, label: '验证通过', shortLabel: '通过' }
      : { kind: 'unrun', failedCount: 0, label: '尚未运行验证命令', shortLabel: '未运行' };
  }
  const allVerified = subtasks.every((st) => {
    const latest = getLatestSubtaskRun(runs, st.id);
    return latest !== undefined && latest.verifyExitCode === 0;
  });
  return allVerified
    ? { kind: 'passed', failedCount: 0, label: '验证通过', shortLabel: '通过' }
    : { kind: 'unrun', failedCount: 0, label: '尚未运行验证命令', shortLabel: '未运行' };
}

/** 验证摘要（交付卡 / 收件箱交付卡同源）：没跑过验证就不写「验证通过」。 */
export function verifySummaryLabel(
  subtasks: readonly VerifySubtaskLike[],
  runs: readonly VerifyRunLike[],
): string {
  return verifyStatusSummary(subtasks, runs).label;
}
