// M1 验收台（07-FINAL-DESIGN §5.3 合入五道 gate / §4 S3 hunk 真状态 / §5.4 可撤销语义）。
// 纯函数：hunk 决定态、文件态推导、总计（只统计未拒绝 hunk）、五道合入 gate。
// 数字同源：交付卡 / 全宽审阅 / 回执 / 侧栏摘要共用 computeReviewTotals。
import type { DiffFileEntry, ExecutionPlanStatus } from '@agent-delegate/contracts';
import { hunkLineStats } from '@agent-delegate/contracts';

export type HunkDecisionState = 'accepted' | 'rejected' | 'pending';
export type FileDecisionState = 'accepted' | 'rejected' | 'partial' | 'pending';
export type DeliveryState = 'pending' | 'merged' | 'dropped';

/** hunkKey → 决定（来自 daemon 真实写回，而非原始 diff 数据）。 */
export type HunkDecisions = Readonly<Record<string, 'accepted' | 'rejected'>>;

export interface HunkDecisionFingerprintEntry {
  readonly hunkKey: string;
  readonly decision: 'accepted' | 'rejected';
  readonly viaBulk?: boolean | null;
  readonly updatedAt?: string | null;
}

export interface DecisionSetFingerprintInput {
  readonly planId: string | null;
  readonly bulkAccepted: boolean;
  readonly decisions: readonly HunkDecisionFingerprintEntry[];
}

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 决定集稳定指纹：包含 planId、bulkAccepted 以及按 hunkKey UTF-16 升序规范化的
 * hunkKey / decision / viaBulk / updatedAt。
 */
export function computeDecisionSetFingerprint(input: DecisionSetFingerprintInput): string | null {
  if (input.planId === null || input.planId.trim().length === 0) {
    return null;
  }
  const byKey = new Map<string, HunkDecisionFingerprintEntry>();
  for (const entry of input.decisions) {
    byKey.set(entry.hunkKey, entry);
  }
  const ordered = [...byKey.values()].sort((a, b) => compareUtf16(a.hunkKey, b.hunkKey));
  return JSON.stringify({
    v: 1,
    planId: input.planId,
    bulkAccepted: input.bulkAccepted,
    decisions: ordered.map((entry) => ({
      hunkKey: entry.hunkKey,
      decision: entry.decision,
      viaBulk: entry.viaBulk ?? null,
      updatedAt: entry.updatedAt ?? null,
    })),
  });
}

/**
 * 批量接受确认是否对当前决定集有效。
 * 只要传入了任一 fingerprint 字段即严格按相等绑定校验（fail-closed）。
 */
export function isBulkAckSatisfied(input: {
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  readonly decisionFingerprint?: string | null;
  readonly bulkAckFingerprint?: string | null;
}): boolean {
  if (!input.bulkAccepted) {
    return true;
  }
  if (!input.bulkAck) {
    return false;
  }
  const hasFingerprintBinding =
    input.decisionFingerprint !== undefined || input.bulkAckFingerprint !== undefined;
  if (hasFingerprintBinding) {
    return (
      typeof input.decisionFingerprint === 'string' &&
      input.decisionFingerprint.length > 0 &&
      typeof input.bulkAckFingerprint === 'string' &&
      input.bulkAckFingerprint === input.decisionFingerprint
    );
  }
  return true;
}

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

export interface VerifySubtaskLike {
  readonly id: string;
  readonly status: string;
  readonly verifyCommand?: string | null;
  readonly optional?: boolean;
}

export interface VerifyRunLike {
  readonly id?: string;
  readonly subtaskId: string;
  readonly attemptNumber?: number;
  readonly status?: string;
  readonly verifyExitCode: number | null;
  readonly startedAt: string;
}

export interface RawDiffTotals {
  readonly add: number;
  readonly del: number;
  readonly hunks: number;
}

export interface VerifyStatusSummary {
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
  readonly decisionFingerprint?: string | null;
  readonly bulkAckFingerprint?: string | null;
  /** M1 复核 P2-5：diff 被截断时无法完整审阅，禁止合入。 */
  readonly truncated?: boolean;
  /** 在途 hunk 决定写入数（>0 时禁止合入，防止与本地最后一次决定竞态）。 */
  readonly pendingWriteCount?: number;
  readonly baselineMode?: 'clean_head' | 'dirty_snapshot' | null;
  readonly dirtySnapshotCommit?: string | null;
  readonly targetBranch?: string | null;
}

export interface MergeGate {
  readonly canMerge: boolean;
  readonly reason: string | null;
}

function planStatusReason(status: ExecutionPlanStatus | null, targetBranch = 'main'): string {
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
      return targetBranch === 'local' ? '已交付到本地目录' : `已合入 ${targetBranch}`;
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
  const targetBranch = input.targetBranch?.trim() || 'main';
  const isFolderTarget = targetBranch === 'local';
  if (input.delivery === 'merged') {
    return {
      canMerge: false,
      reason: targetBranch === 'local' ? '已交付到本地目录' : `已合入 ${targetBranch}`,
    };
  }
  if (input.delivery === 'dropped') {
    return { canMerge: false, reason: '已放弃这次交付' };
  }
  if (input.planStatus !== 'ready_to_merge') {
    return { canMerge: false, reason: planStatusReason(input.planStatus, targetBranch) };
  }
  if (input.totals.all === 0) {
    return { canMerge: false, reason: '计划没有文件改动' };
  }
  if (input.truncated === true) {
    return { canMerge: false, reason: '变更内容被截断，无法完整审阅' };
  }
  if ((input.pendingWriteCount ?? 0) > 0) {
    return { canMerge: false, reason: '审阅决定正在保存，请稍候再试' };
  }
  if (
    (input.baselineMode === 'dirty_snapshot' ||
      (typeof input.dirtySnapshotCommit === 'string' && input.dirtySnapshotCommit.length > 0)) &&
    input.totals.rejected > 0
  ) {
    return {
      canMerge: false,
      reason: '脏工作树快照基线暂不支持跳过被拒 hunk，请全部接受或放弃重试',
    };
  }
  if (!isFolderTarget) {
    if (!input.readinessKnown) {
      return { canMerge: false, reason: '冲突检测尚未完成，请刷新后重试' };
    }
    if (!input.conflictCheckSupported) {
      return { canMerge: false, reason: `冲突检测不可用，无法确认与 ${targetBranch} 无冲突` };
    }
    if (input.conflictFiles.length > 0) {
      // M5 ②：gate 原因与收件箱 / 证据台显示**同一组数字**（冲突文件 + main 前进数）。
      const ahead =
        typeof input.mainAhead === 'number' && input.mainAhead > 0
          ? `，${targetBranch} 已前进 ${input.mainAhead} 个 commit`
          : '';
      return {
        canMerge: false,
        reason: `与 ${targetBranch} 有冲突（${input.conflictFiles.join('、')}）${ahead}，先解冲突`,
      };
    }
  }
  if (input.totals.pending > 0) {
    return { canMerge: false, reason: `还有 ${input.totals.pending} 个 hunk 未决定` };
  }
  if (input.totals.accepted === 0) {
    return { canMerge: false, reason: '没有可合入的改动' };
  }
  if (input.verifyFailedCount > 0 && !input.forceMerge) {
    return { canMerge: false, reason: `${input.verifyFailedCount} 个子任务验证失败` };
  }
  if (
    !isBulkAckSatisfied({
      bulkAccepted: input.bulkAccepted,
      bulkAck: input.bulkAck,
      ...(input.decisionFingerprint !== undefined
        ? { decisionFingerprint: input.decisionFingerprint }
        : {}),
      ...(input.bulkAckFingerprint !== undefined
        ? { bulkAckFingerprint: input.bulkAckFingerprint }
        : {}),
    })
  ) {
    return { canMerge: false, reason: '有批量接受的 hunk，需要你确认' };
  }
  return { canMerge: true, reason: null };
}

/** 按 attemptNumber ASC（再按 startedAt / id）排序子任务运行尝试（对齐 db/repositories/plans.ts:671）。 */
export function sortSubtaskRunsAsc<T extends VerifyRunLike>(runs: readonly T[]): T[] {
  return [...runs].sort((a, b) => {
    if (
      typeof a.attemptNumber === 'number' &&
      typeof b.attemptNumber === 'number' &&
      a.attemptNumber !== b.attemptNumber
    ) {
      return a.attemptNumber - b.attemptNumber;
    }
    const timeCmp = a.startedAt.localeCompare(b.startedAt);
    if (timeCmp !== 0) return timeCmp;
    if (typeof a.id === 'string' && typeof b.id === 'string') {
      return a.id.localeCompare(b.id);
    }
    return 0;
  });
}

export function getLatestSubtaskRun<T extends VerifyRunLike>(
  runs: readonly T[],
  subtaskId: string,
): T | undefined {
  const ordered = sortSubtaskRunsAsc(runs.filter((r) => r.subtaskId === subtaskId));
  return ordered[ordered.length - 1];
}

export function isSubtaskVerifyFailed(
  subtask: VerifySubtaskLike,
  latestRun: VerifyRunLike | undefined,
): boolean {
  if (subtask.status === 'merged') {
    return false;
  }
  if (latestRun === undefined) {
    return false;
  }
  if (latestRun.verifyExitCode !== null && latestRun.verifyExitCode !== 0) {
    return true;
  }
  if (latestRun.status === 'failed') {
    return true;
  }
  return false;
}

/** 从 plan detail 的 runs 推导未处理的验证/执行失败数（含 optional 子任务与 verifyExitCode=null 的执行失败）。 */
export function countVerifyFailures(
  subtasks: readonly VerifySubtaskLike[],
  runs: readonly VerifyRunLike[],
): number {
  let count = 0;
  for (const st of subtasks) {
    const latest = getLatestSubtaskRun(runs, st.id);
    if (isSubtaskVerifyFailed(st, latest)) {
      count += 1;
    }
  }
  return count;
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