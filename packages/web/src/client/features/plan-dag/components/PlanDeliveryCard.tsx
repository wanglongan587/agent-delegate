import { AlertTriangle, Check, CheckCircle2, Expand, RefreshCw, X } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import type { ExecutionPlan, PlanDetailResponse } from '@agent-delegate/contracts';
import { getSharedApiClient, useAppStore } from '../../../shared/state/app-store.js';
import { usePlanStore } from '../model.js';
import {
  computeRawDiffTotals,
  computeReviewTotals,
  countVerifyFailures,
  getLatestSubtaskRun,
  isSubtaskVerifyFailed,
  resolveFullMergeGate,
  verifyStatusSummary,
} from '../../../shared/lib/merge-gate.js';
import type { SubtaskDrawerFocusIntent } from '../../../shared/state/types.js';
import { useReviewStore } from '../../diff-review/model.js';
import { prefersReducedMotion } from '../../../shared/lib/motion.js';

interface PlanDeliveryCardProps {
  readonly plan: ExecutionPlan;
  readonly detail: PlanDetailResponse | undefined;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly onOpenReview: () => void;
  readonly onOpenSubtaskDrawer: (subtaskId: string, intent?: SubtaskDrawerFocusIntent) => void;
}

type CeremonyState = 'idle' | 'playing' | 'done' | 'static';

function ceremonyFlagKey(planId: string): string {
  return `ad:ceremony:${planId}`;
}

/**
 * 交付仪式（07 §3.2）：子任务 chip 依次落位 + 勾选依次点亮，**只播一次**。
 * reduced-motion（含系统设置动态切换）下退化为静态（不播）；已播过（sessionStorage 记忆，
 * 仅在 rAF 实际开播时落盘）直接静态。
 */
function useDeliveryCeremony(planId: string, armed: boolean, subtaskCount: number): CeremonyState {
  const [state, setState] = useState<CeremonyState>(() => {
    if (!armed || prefersReducedMotion()) {
      return 'static';
    }
    try {
      if (globalThis.sessionStorage?.getItem(ceremonyFlagKey(planId)) === '1') {
        return 'done';
      }
    } catch {
      // 存储不可用：本次会话内只播一次（重挂载时 initializer 会再次读 flag）。
    }
    return 'idle';
  });

  // 监听系统 prefers-reduced-motion 动态变化（M02-039）
  useEffect(() => {
    if (
      typeof globalThis.window === 'undefined' ||
      typeof globalThis.window.matchMedia !== 'function'
    ) {
      return;
    }
    const mql = globalThis.window.matchMedia('(prefers-reduced-motion: reduce)');
    if (mql.matches) {
      setState('static');
      return;
    }
    const onChange = (event: MediaQueryListEvent): void => {
      if (event.matches) {
        setState('static');
      }
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, []);

  // idle → playing（首帧起始态 → 错峰落位）。仅在 rAF 实际开播时再写入 sessionStorage（M02-006）。
  useEffect(() => {
    if (state !== 'idle') {
      return;
    }
    if (prefersReducedMotion()) {
      setState('static');
      return;
    }
    let cancelled = false;
    const raf = globalThis.requestAnimationFrame?.(() => {
      if (cancelled) {
        return;
      }
      try {
        globalThis.sessionStorage?.setItem(ceremonyFlagKey(planId), '1');
      } catch {
        // ignore
      }
      setState('playing');
    });
    if (raf === undefined) {
      try {
        globalThis.sessionStorage?.setItem(ceremonyFlagKey(planId), '1');
      } catch {
        // ignore
      }
      setState('playing');
      return undefined;
    }
    return () => {
      cancelled = true;
      globalThis.cancelAnimationFrame?.(raf);
    };
  }, [state, planId]);

  // playing → done（按子任务数伸缩时长，>18 项不截断，见 M02-006）
  const maxStaggerIndex = subtaskCount <= 13 ? Math.max(0, subtaskCount - 1) : 12;
  const doneDelayMs = Math.max(900, maxStaggerIndex * 60 + 480);
  useEffect(() => {
    if (state !== 'playing') {
      return;
    }
    const timer = setTimeout(() => setState('done'), doneDelayMs);
    return () => clearTimeout(timer);
  }, [state, doneDelayMs]);

  return state;
}

/** 线程交付卡（07 §4 S2）：证据三件套 + 失败行动 + gate + 全宽审阅 + 合入…；交付三态回执。 */
export function PlanDeliveryCard({
  plan,
  detail,
  workspaceId,
  channelId,
  onOpenReview,
  onOpenSubtaskDrawer,
}: PlanDeliveryCardProps): ReactElement {
  const prepare = useReviewStore((s) => s.prepare);
  const loadReview = useReviewStore((s) => s.loadReview);
  const rawDiff = useReviewStore((s) => s.diff);
  const rawDecisions = useReviewStore((s) => s.decisions);
  const rawReadiness = useReviewStore((s) => s.readiness);
  const rawReadinessKnown = useReviewStore((s) => s.readinessKnown);
  const rawLoadStatus = useReviewStore((s) => s.loadStatus);
  const rawLoading = useReviewStore((s) => s.loading);
  const rawError = useReviewStore((s) => s.error);
  const rawBulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const rawBulkAck = useReviewStore((s) => s.bulkAck);
  const rawDecisionFingerprint = useReviewStore((s) => s.decisionFingerprint);
  const rawBulkAckFingerprint = useReviewStore((s) => s.bulkAckFingerprint);
  const rawForceMerge = useReviewStore((s) => s.forceMerge),
    rawForceMergeReason = useReviewStore((s) => s.forceMergeReason);
  const rawHighRiskFuse = useReviewStore((s) => s.highRiskFuse),
    rawHighRiskFuseAck = useReviewStore((s) => s.highRiskFuseAck),
    rawHighRiskFuseAckFingerprint = useReviewStore((s) => s.highRiskFuseAckFingerprint);
  const rawApplying = useReviewStore((s) => s.applying);
  const setForceMerge = useReviewStore((s) => s.setForceMerge),
    setForceMergeReason = useReviewStore((s) => s.setForceMergeReason),
    setHighRiskFuseAck = useReviewStore((s) => s.setHighRiskFuseAck);
  const openMergeDialog = useReviewStore((s) => s.openMergeDialog);
  const openDropDialog = useReviewStore((s) => s.openDropDialog);
  const refreshReadiness = useReviewStore((s) => s.refreshReadiness);
  const lastMergeResult = useReviewStore((s) => s.lastMergeResult);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewWorkspaceId = useReviewStore((s) => s.workspaceId);
  const reviewChannelId = useReviewStore((s) => s.channelId);
  const reviewBulkAccepting = useReviewStore((s) => s.bulkAccepting);
  const reviewPendingHunkKeys = useReviewStore((s) => s.pendingHunkKeys);
  const pendingPermissions = useAppStore((s) => s.pendingPermissions);
  const planReceipts = usePlanStore((s) => s.deliveryReceiptsByPlanId);
  const worktreeCleanedByPlanId = usePlanStore((s) => s.worktreeCleanedByPlanId);

  const reviewMatchesThisPlan =
    reviewPlanId === plan.id && reviewWorkspaceId === workspaceId && reviewChannelId === channelId;
  const diff = reviewMatchesThisPlan ? rawDiff : null;
  const reviewLoadStatus = reviewMatchesThisPlan ? rawLoadStatus : 'idle';
  const reviewLoading = reviewMatchesThisPlan ? rawLoading : false;
  const reviewError = reviewMatchesThisPlan ? rawError : null;
  const reviewDataReady =
    reviewMatchesThisPlan &&
    reviewLoadStatus === 'loaded' &&
    !reviewLoading &&
    detail !== undefined;
  const reviewDataFailed = reviewMatchesThisPlan && reviewLoadStatus === 'error' && !reviewLoading;
  const decisions = reviewMatchesThisPlan ? rawDecisions : {};
  const readiness = reviewMatchesThisPlan ? rawReadiness : null;
  const readinessKnown = reviewMatchesThisPlan ? rawReadinessKnown : false;
  const bulkAccepted = reviewMatchesThisPlan ? rawBulkAccepted : false;
  const bulkAck = reviewMatchesThisPlan ? rawBulkAck : false;
  const decisionFingerprint = reviewMatchesThisPlan ? rawDecisionFingerprint : null;
  const bulkAckFingerprint = reviewMatchesThisPlan ? rawBulkAckFingerprint : null;
  const forceMerge = reviewMatchesThisPlan ? rawForceMerge : false,
    forceMergeReason = reviewMatchesThisPlan ? rawForceMergeReason : '';
  const highRiskFuse = reviewMatchesThisPlan ? rawHighRiskFuse : null,
    highRiskFuseAck = reviewMatchesThisPlan ? rawHighRiskFuseAck : false,
    highRiskFuseAckFingerprint = reviewMatchesThisPlan ? rawHighRiskFuseAckFingerprint : null;
  const applying = reviewMatchesThisPlan ? rawApplying : false;

  const conflictInFlightRef = useRef(false);
  const retryingSubtaskRef = useRef<Set<string>>(new Set());
  const [askingConflict, setAskingConflict] = useState(false);
  const [conflictActionError, setConflictActionError] = useState<string | null>(null);
  const [retryingSubtaskId, setRetryingSubtaskId] = useState<string | null>(null);

  useEffect(() => {
    if (plan.status !== 'ready_to_merge') {
      return;
    }
    void prepare(plan.id, workspaceId, channelId);
  }, [plan.id, plan.status, workspaceId, channelId, prepare]);

  const handleOpenMergeDialogGuarded = (): void => {
    const s = useReviewStore.getState();
    if (s.planId === plan.id && s.workspaceId === workspaceId && s.channelId === channelId) {
      openMergeDialog();
      return;
    }
    void prepare(plan.id, workspaceId, channelId).then(() => {
      const latest = useReviewStore.getState();
      if (
        latest.planId === plan.id &&
        latest.workspaceId === workspaceId &&
        latest.channelId === channelId
      ) {
        latest.openMergeDialog();
      }
    });
  };

  const handleOpenDropDialogGuarded = (): void => {
    const s = useReviewStore.getState();
    if (s.planId === plan.id && s.workspaceId === workspaceId && s.channelId === channelId) {
      if (s.loadStatus === 'loaded' && !s.loading && detail !== undefined) {
        openDropDialog();
      }
      return;
    }
    void prepare(plan.id, workspaceId, channelId).then(() => {
      const latest = useReviewStore.getState();
      if (
        latest.planId === plan.id &&
        latest.workspaceId === workspaceId &&
        latest.channelId === channelId &&
        latest.loadStatus === 'loaded' &&
        !latest.loading &&
        usePlanStore.getState().planDetailsById[plan.id] !== undefined
      ) {
        latest.openDropDialog();
      }
    });
  };

  const totals = useMemo(
    () => computeReviewTotals(diff?.files ?? [], decisions),
    [diff, decisions],
  );
  const rawTotals = useMemo(
    () => (diff !== null ? computeRawDiffTotals(diff.files) : null),
    [diff],
  );
  const subtasks = detail?.subtasks ?? [];
  const runs = detail?.runs ?? [];
  const verifyFailedCount = useMemo(() => countVerifyFailures(subtasks, runs), [subtasks, runs]);
  const verifySummary = useMemo(() => verifyStatusSummary(subtasks, runs), [subtasks, runs]);
  const doneCount = subtasks.filter((s) => s.status === 'merged').length;
  // C6：只在「待你验收」时播；已合入/已取消的历史交付卡不播仪式（M02-009：计数始终立即显示真实值）
  const ceremony = useDeliveryCeremony(plan.id, plan.status === 'ready_to_merge', subtasks.length);
  const calledCount = useMemo(() => {
    const subtaskIds = new Set(subtasks.map((s) => s.id));
    const permissionCalls = pendingPermissions.filter(
      (p) => p.subtaskId !== null && p.subtaskId !== undefined && subtaskIds.has(p.subtaskId),
    ).length;
    return (plan.approvedAt !== null ? 1 : 0) + permissionCalls + 1;
  }, [subtasks, pendingPermissions, plan.approvedAt]);

  const failedSubtasks = useMemo(() => {
    const out: { id: string; title: string }[] = [];
    for (const st of subtasks) {
      const latest = getLatestSubtaskRun(runs, st.id);
      if (isSubtaskVerifyFailed(st, latest)) {
        out.push({ id: st.id, title: st.title });
      }
    }
    return out;
  }, [subtasks, runs]);

  const conflictFiles = readiness?.conflictFiles ?? [];
  const pendingWriteCount = reviewMatchesThisPlan
    ? Object.keys(reviewPendingHunkKeys).length + (reviewBulkAccepting ? 1 : 0)
    : 0;
  const targetBranch = plan.targetBranch ?? 'main';
  const gate = resolveFullMergeGate({
    delivery:
      plan.status === 'merged' ? 'merged' : plan.status === 'cancelled' ? 'dropped' : 'pending',
    planStatus: plan.status,
    readinessKnown,
    conflictCheckSupported: readiness?.conflictCheckSupported ?? false,
    conflictFiles,
    ...(readiness?.mainAhead !== undefined ? { mainAhead: readiness.mainAhead } : {}),
    totals,
    verifyFailedCount,
    forceMerge,
    forceMergeReason,
    requireForceMergeReason: true,
    bulkAccepted,
    bulkAck,
    decisionFingerprint,
    bulkAckFingerprint,
    highRiskFuseTriggered: highRiskFuse?.triggered === true,
    highRiskFuseSignedOff:
      highRiskFuse?.triggered === true &&
      highRiskFuseAck &&
      highRiskFuseAckFingerprint === highRiskFuse.fingerprint,
    truncated: diff?.truncated === true,
    pendingWriteCount,
    baselineMode: plan.baselineMode,
    dirtySnapshotCommit: plan.dirtySnapshotCommit,
    targetBranch,
  });

  const receipt = planReceipts[plan.id];
  const displayTarget = receipt?.targetBranch ?? plan.targetBranch ?? null;
  const displayIntegration = receipt?.integrationBranch ?? plan.integrationBranch ?? null;
  const isFolderDelivery = displayTarget === 'local';

  // 交付三态回执
  if (plan.status === 'merged') {
    const mergeMeta =
      receipt !== undefined && receipt.kind === 'merged'
        ? receipt
        : reviewMatchesThisPlan && lastMergeResult !== null
          ? {
              mergedCommit: lastMergeResult.mergedCommit,
              skippedHunkCount: lastMergeResult.skippedHunkCount,
              retainedIntegrationWorktreePath: lastMergeResult.retainedIntegrationWorktreePath,
              rawTotals: null,
              plannedTotals: null,
            }
          : null;
    const commitSha =
      mergeMeta?.mergedCommit && mergeMeta.mergedCommit !== 'local'
        ? mergeMeta.mergedCommit.slice(0, 7)
        : null;
    const branchPair = isFolderDelivery
      ? '本地目录 · 就地交付'
      : `${displayTarget ?? 'main'} ← ${displayIntegration ?? '集成工作树（分支名未知）'}`;
    const statsLabel =
      mergeMeta?.plannedTotals !== null && mergeMeta?.plannedTotals !== undefined
        ? mergeMeta.rawTotals !== null &&
          mergeMeta.plannedTotals.rejected > 0 &&
          (mergeMeta.rawTotals.add !== mergeMeta.plannedTotals.add ||
            mergeMeta.rawTotals.del !== mergeMeta.plannedTotals.del)
          ? ` · 原始 +${mergeMeta.rawTotals.add} −${mergeMeta.rawTotals.del} / 合入 +${mergeMeta.plannedTotals.add} −${mergeMeta.plannedTotals.del}`
          : ` · +${mergeMeta.plannedTotals.add} −${mergeMeta.plannedTotals.del}`
        : '';
    return (
      <div className="delivery-receipt delivery-receipt--merged" role="status">
        <CheckCircle2 size={14} strokeWidth={1.6} aria-hidden="true" />
        <span className="mono">{branchPair}</span>
        <span>
          {isFolderDelivery ? ' · 已完成本地目录交付' : ` · 已合入 ${displayTarget ?? 'main'}`}
          {mergeMeta && mergeMeta.skippedHunkCount > 0
            ? ` · 跳过 ${mergeMeta.skippedHunkCount} 个被拒 hunk`
            : ''}
          {statsLabel}
          {!isFolderDelivery
            ? commitSha !== null
              ? ` · merge commit ${commitSha}`
              : ' · commit SHA 未知'
            : ''}
          {mergeMeta?.retainedIntegrationWorktreePath ? ' · 被拒 hunk 仍留在集成工作树' : ''}
        </span>
      </div>
    );
  }
  if (plan.status === 'cancelled') {
    const isPreApprovalCancel =
      receipt?.kind === 'cancelled_pre_approval' ||
      (plan.approvedAt === null &&
        displayIntegration === null &&
        plan.integrationWorktreePath === null &&
        detail?.integrationWorktree == null &&
        worktreeCleanedByPlanId[plan.id] === undefined);
    if (isPreApprovalCancel) {
      return (
        <div className="delivery-receipt delivery-receipt--dropped" role="status">
          <X size={14} strokeWidth={2} aria-hidden="true" />
          <span className="mono">批准前已取消</span>
          <span>
            · 未创建工作树 · {isFolderDelivery ? '本地目录' : (displayTarget ?? 'main')} 未被改动
          </span>
        </div>
      );
    }
    const cleanupConfirmed =
      (receipt?.cleanedWorktreePaths !== null &&
        receipt?.cleanedWorktreePaths !== undefined &&
        receipt.cleanedWorktreePaths.length > 0) ||
      (receipt?.worktreeCleanedAt !== null && receipt?.worktreeCleanedAt !== undefined) ||
      worktreeCleanedByPlanId[plan.id] !== undefined ||
      detail?.integrationWorktree?.status === 'cleaned';
    const explicitUncleaned =
      receipt !== undefined &&
      receipt.cleanedWorktreePaths !== null &&
      receipt.cleanedWorktreePaths.length === 0 &&
      receipt.worktreeCleanedAt === null &&
      worktreeCleanedByPlanId[plan.id] === undefined;
    const rawStats = receipt?.rawTotals ?? receipt?.plannedTotals;
    const statsNote =
      rawStats !== null && rawStats !== undefined ? `（+${rawStats.add} −${rawStats.del}）` : '';
    return (
      <div className="delivery-receipt delivery-receipt--dropped" role="status">
        <X size={14} strokeWidth={2} aria-hidden="true" />
        <span className="mono">
          {displayIntegration ?? '集成工作树'}
          {cleanupConfirmed ? ' 已删除' : ' 已放弃交付'}
        </span>
        <span>
          {explicitUncleaned
            ? ` · 改动已丢弃（工作树清理未确认）${statsNote} · ${isFolderDelivery ? '本地目录' : (displayTarget ?? 'main')} 未被改动`
            : ` · 改动已丢弃${statsNote} · ${isFolderDelivery ? '本地目录' : (displayTarget ?? 'main')} 未被改动`}
        </span>
        <span className="muted">· 不可恢复（除非让 agent 重做）</span>
      </div>
    );
  }

  async function askAgentResolveConflict(): Promise<void> {
    if (conflictInFlightRef.current || askingConflict) {
      return;
    }
    conflictInFlightRef.current = true;
    setAskingConflict(true);
    setConflictActionError(null);
    try {
      await getSharedApiClient().postMessage(channelId, {
        content: `集成工作树与 main 有冲突（${conflictFiles.join('、') || '未知文件'}）。请解决冲突后重新提交交付。`,
      });
    } catch (err) {
      setConflictActionError(err instanceof Error ? err.message : '发送解冲突请求失败，请重试。');
    } finally {
      conflictInFlightRef.current = false;
      setAskingConflict(false);
    }
  }

  // 证据行只写结果，不重复「验证」二字（完整句式见 merge-gate.verifySummaryLabel，收件箱卡在用）。
  const verifyValue = verifySummary.shortLabel;

  return (
    <section
      id="plan-delivery-card"
      className="delivery-card"
      aria-label={`交付验收：${plan.title}`}
      data-ceremony={ceremony}
      data-ceremony-plays={ceremony === 'static' ? '0' : '1'}
    >
      <div className="delivery-head">
        <span className="mark mark--attend" aria-label="需要你" />
        <span className="delivery-title">{plan.title}</span>
        <span className="chip chip--attend">待你验收</span>
        <span className="delivery-totals mono">
          {reviewDataReady && diff !== null ? (
            <>
              <span className="diff-stat-add">+{totals.add}</span>
              <span className="diff-stat-del">−{totals.del}</span>
            </>
          ) : reviewDataFailed ? (
            <span className="text-danger">审阅加载失败</span>
          ) : (
            <span className="muted">证据读取中…</span>
          )}
        </span>
        <button
          type="button"
          id="btn-delivery-refresh-readiness"
          className="btn btn-sm btn-ghost"
          title="刷新冲突检测"
          aria-label="刷新冲突检测"
          onClick={() => {
            void refreshReadiness();
          }}
        >
          <RefreshCw size={13} strokeWidth={1.6} />
        </button>
      </div>

      <div className="delivery-evidence">
        <span className="delivery-evidence-item">
          <b>改动</b>{' '}
          {reviewDataReady && diff !== null ? (
            <>
              +{totals.add} −{totals.del}
              {totals.rejected > 0 && rawTotals !== null ? (
                <span className="muted">
                  （原始 +{rawTotals.add} −{rawTotals.del}）
                </span>
              ) : null}
            </>
          ) : reviewDataFailed ? (
            <span className="text-danger">加载失败</span>
          ) : (
            '读取中…'
          )}
        </span>
        <span className="delivery-evidence-item">
          <b>子任务</b> {doneCount}/{subtasks.length} 完成
        </span>
        <span className="delivery-evidence-item">
          <b>验证</b> {verifyValue}
        </span>
        <span className="delivery-evidence-item">本次共叫你 {calledCount} 次</span>
      </div>

      {subtasks.length > 0 ? (
        <div className="delivery-ceremony" aria-label="本次交付的子任务">
          {subtasks.map((st, index) => {
            const done = st.status === 'merged';
            // 只有「需要你」的状态才用琥珀（07 §3.1）；排队/运行中/暂停等是中性
            const needsYou =
              st.status === 'failed' ||
              st.status === 'merge_conflict' ||
              st.status === 'changes_requested' ||
              st.status === 'awaiting_review' ||
              st.status === 'blocked_escalated';
            const staggerIndex =
              subtasks.length <= 13
                ? index
                : Math.round((index / Math.max(1, subtasks.length - 1)) * 12);
            return (
              <button
                key={st.id}
                type="button"
                className="delivery-subtask-chip"
                style={{ ['--ceremony-index' as string]: staggerIndex }}
                data-status={done ? 'done' : needsYou ? 'attention' : 'neutral'}
                onClick={() => onOpenSubtaskDrawer(st.id)}
                title="打开子任务抽屉（暂停 / 续跑 / 换人）"
              >
                <span className="delivery-subtask-check" aria-hidden="true">
                  {done ? (
                    <Check size={9} strokeWidth={2.6} />
                  ) : needsYou ? (
                    <X size={9} strokeWidth={2.6} />
                  ) : (
                    <span className="delivery-subtask-dot" />
                  )}
                </span>
                <span className="delivery-subtask-title">{st.title}</span>
              </button>
            );
          })}
          <span className="delivery-ceremony-count mono">
            {doneCount}/{subtasks.length}
          </span>
        </div>
      ) : null}

      {failedSubtasks.length > 0 ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{verifyFailedCount} 个子任务验证失败</span>
          <span className="delivery-fail-actions">
            <label className="delivery-check muted">
              <input
                id="delivery-override-verify"
                type="checkbox"
                checked={forceMerge}
                onChange={(e) => setForceMerge(e.target.checked)}
              />
              我知道测试没过，仍要合入
            </label>
            {forceMerge ? (
              <input
                id="delivery-force-merge-reason"
                type="text"
                className="input input-sm"
                placeholder="填写强制合入原因（必填）"
                aria-label="强制合入原因"
                value={forceMergeReason}
                onChange={(e) => setForceMergeReason(e.target.value)}
              />
            ) : null}
          </span>
        </div>
      ) : null}
      {highRiskFuse?.triggered === true ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>
            命中高危 Diff 熔断（
            {highRiskFuse.hits.map((h) => `${h.category}:${h.filePath}`).join('、')}）
          </span>
          <span className="delivery-fail-actions">
            <label className="delivery-check muted">
              <input
                id="delivery-high-risk-fuse-ack"
                type="checkbox"
                checked={highRiskFuseAck && highRiskFuseAckFingerprint === highRiskFuse.fingerprint}
                onChange={(e) => setHighRiskFuseAck(e.target.checked)}
              />
              我已逐项核对并签字放行
            </label>
          </span>
        </div>
      ) : null}
      {failedSubtasks.map((st) => (
        <div className="delivery-fail-subrow" key={st.id}>
          <span className="delivery-fail-subtitle">{st.title}</span>
          <span className="delivery-fail-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={retryingSubtaskId === st.id}
              onClick={() => {
                if (retryingSubtaskRef.current.has(st.id) || retryingSubtaskId === st.id) {
                  return;
                }
                retryingSubtaskRef.current.add(st.id);
                setRetryingSubtaskId(st.id);
                setConflictActionError(null);
                void usePlanStore
                  .getState()
                  .continueSubtask(st.id)
                  .catch((err) => {
                    setConflictActionError(
                      err instanceof Error
                        ? err.message
                        : `重跑子任务「${st.title}」失败，请重试。`,
                    );
                  })
                  .finally(() => {
                    retryingSubtaskRef.current.delete(st.id);
                    setRetryingSubtaskId((prev) => (prev === st.id ? null : prev));
                  });
              }}
            >
              {retryingSubtaskId === st.id ? '重跑中…' : '重跑验证'}
            </button>
            {/* 「换人」与「看终端」共用子任务抽屉，但携带明确意图：前者定位改派角色控件，后者自动展开并聚焦验证输出。 */}
            <button
              type="button"
              className="btn btn-sm"
              data-act="delivery-subtask-reassign"
              title="打开子任务抽屉：改派执行角色并重跑"
              onClick={() => onOpenSubtaskDrawer(st.id, 'reassign')}
            >
              换人
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              data-act="delivery-subtask-terminal"
              title="打开子任务抽屉：展开并聚焦验证输出与日志"
              onClick={() => onOpenSubtaskDrawer(st.id, 'terminal')}
            >
              看终端
            </button>
          </span>
        </div>
      ))}

      {conflictFiles.length > 0 ? (
        <div className="delivery-fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>
            与 main 有冲突（{conflictFiles.join('、')}）
            {readiness?.mainAhead !== undefined && readiness.mainAhead > 0
              ? `，main 已前进 ${readiness.mainAhead} 个 commit`
              : ''}
          </span>
          <span className="delivery-fail-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={askingConflict}
              onClick={() => {
                void askAgentResolveConflict();
              }}
            >
              {askingConflict ? '发送中…' : '让 agent 解冲突'}
            </button>
            <button type="button" className="btn btn-sm" onClick={onOpenReview}>
              看冲突
            </button>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              data-act="delivery-drop"
              disabled={!reviewDataReady || applying}
              title={
                reviewDataFailed
                  ? (reviewError ?? '审阅数据加载失败，请先重试加载后再操作')
                  : !reviewDataReady
                    ? '审阅数据加载中，就绪后可操作'
                    : undefined
              }
              onClick={handleOpenDropDialogGuarded}
            >
              放弃这次交付
            </button>
          </span>
        </div>
      ) : null}

      {reviewDataFailed ? (
        <div className="fail-line row-between" role="alert" data-testid="delivery-review-error">
          <span className="row-sm min-w-0">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>审阅数据加载失败：{reviewError ?? '无法读取计划审阅状态'}</span>
          </span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            data-act="delivery-retry-review"
            onClick={() => {
              void loadReview();
            }}
          >
            <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
            <span>重试加载审阅数据</span>
          </button>
        </div>
      ) : null}

      {conflictActionError !== null ? (
        <div className="fail-line" role="alert">
          <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
          <span>{conflictActionError}</span>
        </div>
      ) : null}

      <div className="delivery-foot">
        <button
          type="button"
          id="btn-delivery-review"
          className={`btn${gate.canMerge ? '' : ' btn--verify'}`}
          onClick={onOpenReview}
        >
          <Expand size={14} strokeWidth={1.6} />
          <span>全宽审阅</span>
        </button>
        <button
          type="button"
          id="btn-delivery-merge"
          className={`btn${gate.canMerge ? ' btn--verify' : ''}`}
          disabled={!gate.canMerge || applying}
          title={gate.canMerge ? undefined : (gate.reason ?? undefined)}
          onClick={handleOpenMergeDialogGuarded}
        >
          {isFolderDelivery ? '确认交付' : `合入到 ${targetBranch}`}
        </button>
        <span className="gate-why">{gate.canMerge ? '' : `不能合入：${gate.reason}`}</span>
      </div>

      <div className="delivery-note muted">
        {isFolderDelivery ? (
          <>本地目录工作区无 Git 分支回滚；确认后将把本次计划标记为已完成交付。</>
        ) : (
          <>
            合入 = 在 {targetBranch} 上生成 1 个 merge commit。<b>合入前</b>可按 hunk
            接受/拒绝（部分合入）；<b>合入后</b>只能整批{' '}
            <span className="mono">git revert -m 1</span>，不能单独撤掉某个子任务。
          </>
        )}
      </div>
    </section>
  );
}
