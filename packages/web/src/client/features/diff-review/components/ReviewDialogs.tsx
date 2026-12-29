import { type ReactElement, useMemo } from 'react';
import {
  computeRawDiffTotals,
  computeReviewTotals,
  countVerifyFailures,
} from '../../../shared/lib/merge-gate.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import {
  notifyInboxPlanDeliveryResolved,
  useInboxBridgeStore,
} from '../../../shared/state/inbox-bridge.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { useReviewStore } from '../model.js';
import { DropDeliveryDialog } from './DropDeliveryDialog.js';
import { MergeReceiptDialog } from './MergeReceiptDialog.js';

/** 合入/放弃回执弹窗：挂在 App 层，线程交付卡与全宽审阅共用同一 store 驱动。 */
export function ReviewDialogs(): ReactElement | null {
  const planId = useReviewStore((s) => s.planId);
  const diff = useReviewStore((s) => s.diff);
  const decisions = useReviewStore((s) => s.decisions);
  const readiness = useReviewStore((s) => s.readiness);
  const readinessKnown = useReviewStore((s) => s.readinessKnown);
  const bulkAccepted = useReviewStore((s) => s.bulkAccepted);
  const bulkAck = useReviewStore((s) => s.bulkAck);
  const decisionFingerprint = useReviewStore((s) => s.decisionFingerprint);
  const bulkAckFingerprint = useReviewStore((s) => s.bulkAckFingerprint);
  const bulkAccepting = useReviewStore((s) => s.bulkAccepting);
  const pendingHunkKeys = useReviewStore((s) => s.pendingHunkKeys);
  const forceMerge = useReviewStore((s) => s.forceMerge);
  const forceMergeReason = useReviewStore((s) => s.forceMergeReason);
  const highRiskFuse = useReviewStore((s) => s.highRiskFuse);
  const highRiskFuseAck = useReviewStore((s) => s.highRiskFuseAck);
  const highRiskFuseAckFingerprint = useReviewStore((s) => s.highRiskFuseAckFingerprint);
  const delivery = useReviewStore((s) => s.delivery);
  const loadStatus = useReviewStore((s) => s.loadStatus);
  const loading = useReviewStore((s) => s.loading);
  const mergeDialogOpen = useReviewStore((s) => s.mergeDialogOpen);
  const dropDialogOpen = useReviewStore((s) => s.dropDialogOpen);
  const applying = useReviewStore((s) => s.applying);
  const error = useReviewStore((s) => s.error);
  const closeMergeDialog = useReviewStore((s) => s.closeMergeDialog);
  const closeDropDialog = useReviewStore((s) => s.closeDropDialog);
  const confirmMerge = useReviewStore((s) => s.confirmMerge);
  const confirmDrop = useReviewStore((s) => s.confirmDrop);

  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const detail = planId !== null ? planDetailsById[planId] : undefined;
  const plan = detail?.plan;
  const totals = useMemo(
    () => computeReviewTotals(diff?.files ?? [], decisions),
    [diff, decisions],
  );
  const rawTotals = useMemo(
    () => (diff !== null ? computeRawDiffTotals(diff.files) : null),
    [diff],
  );
  const verifyFailedCount = useMemo(
    () => (detail !== undefined ? countVerifyFailures(detail.subtasks, detail.runs) : 0),
    [detail],
  );
  const pendingWriteCount = Object.keys(pendingHunkKeys).length + (bulkAccepting ? 1 : 0);

  async function handleConfirmMerge(): Promise<void> {
    try {
      const targetPlanId = planId;
      const matchingCard =
        targetPlanId !== null
          ? useInboxBridgeStore
              .getState()
              .model.cards.find(
                (c) =>
                  (c.kind === 'delivery' || c.kind === 'conflict') && c.planId === targetPlanId,
              )
          : undefined;
      const res = await confirmMerge();
      const isFolder = res.targetBranch === 'local';
      const commitLabel =
        typeof res.mergedCommit === 'string' &&
        res.mergedCommit.length > 0 &&
        res.mergedCommit !== 'local'
          ? res.mergedCommit.slice(0, 7)
          : null;
      const summary = isFolder
        ? '已交付到本地目录'
        : `已合入 ${res.targetBranch}${commitLabel ? ` (${commitLabel})` : ''}`;
      if (targetPlanId !== null) {
        notifyInboxPlanDeliveryResolved(targetPlanId, 'merge', summary, matchingCard);
      }
      pushNotification(
        'success',
        isFolder ? '已交付到本地目录' : `已合入 ${res.targetBranch}`,
        isFolder
          ? '计划交付已完成（本地目录工作区）。'
          : `${res.skippedHunkCount > 0 ? `${res.skippedHunkCount} 个被拒 hunk 已跳过 · ` : ''}${commitLabel ? `提交 ${commitLabel} ` : ''}已合入 ${res.targetBranch}`,
      );
    } catch {
      // error 已写入 store.error
    }
  }

  async function handleConfirmDrop(): Promise<void> {
    try {
      const targetPlanId = planId;
      const matchingCard =
        targetPlanId !== null
          ? useInboxBridgeStore
              .getState()
              .model.cards.find(
                (c) =>
                  (c.kind === 'delivery' || c.kind === 'conflict') && c.planId === targetPlanId,
              )
          : undefined;
      await confirmDrop();
      const receipt =
        targetPlanId !== null
          ? usePlanStore.getState().deliveryReceiptsByPlanId[targetPlanId]
          : undefined;
      const cleanedCount = receipt?.cleanedWorktreePaths?.length ?? 0;
      const targetLabel = receipt?.targetBranch ?? plan?.targetBranch ?? 'main';
      if (targetPlanId !== null) {
        notifyInboxPlanDeliveryResolved(targetPlanId, 'drop', '已放弃这次交付', matchingCard);
      }
      pushNotification(
        'info',
        '已放弃这次交付',
        cleanedCount > 0
          ? `已清理 ${cleanedCount} 个工作树；${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`
          : `交付已取消；${targetLabel === 'local' ? '本地目录' : targetLabel} 未被改动。`,
      );
    } catch {
      // error 已写入 store.error
    }
  }

  return (
    <>
      <MergeReceiptDialog
        open={mergeDialogOpen}
        applying={applying}
        targetBranch={plan?.targetBranch ?? 'main'}
        integrationBranch={plan?.integrationBranch ?? 'integration'}
        subtaskCount={detail?.subtasks.length ?? 0}
        totals={totals}
        rawTotals={rawTotals}
        conflictFiles={readiness?.conflictFiles ?? []}
        conflictCheckSupported={readiness?.conflictCheckSupported ?? false}
        readinessKnown={readinessKnown}
        {...(readiness?.mainAhead !== undefined ? { mainAhead: readiness.mainAhead } : {})}
        verifyFailedCount={verifyFailedCount}
        forceMerge={forceMerge}
        forceMergeReason={forceMergeReason}
        highRiskFuseTriggered={highRiskFuse?.triggered === true}
        highRiskFuseSignedOff={
          highRiskFuse?.triggered === true &&
          highRiskFuseAck &&
          highRiskFuseAckFingerprint === highRiskFuse.fingerprint
        }
        bulkAccepted={bulkAccepted}
        bulkAck={bulkAck}
        decisionFingerprint={decisionFingerprint}
        bulkAckFingerprint={bulkAckFingerprint}
        truncated={diff?.truncated === true}
        pendingWriteCount={pendingWriteCount}
        delivery={delivery}
        planStatus={plan?.status ?? null}
        baselineMode={plan?.baselineMode ?? null}
        dirtySnapshotCommit={plan?.dirtySnapshotCommit ?? null}
        error={error}
        onClose={closeMergeDialog}
        onConfirm={() => {
          void handleConfirmMerge();
        }}
      />
      <DropDeliveryDialog
        open={dropDialogOpen && !loading && loadStatus !== 'loading' && loadStatus !== 'error'}
        applying={applying}
        integrationBranch={plan?.integrationBranch ?? 'integration'}
        targetBranch={plan?.targetBranch ?? 'main'}
        subtaskCount={detail?.subtasks.length ?? 0}
        totals={totals}
        rawTotals={rawTotals}
        hasActiveWorktree={
          (plan?.integrationWorktreePath ?? null) !== null ||
          (detail?.integrationWorktree ?? null) !== null
        }
        error={error}
        onClose={closeDropDialog}
        onConfirm={() => {
          void handleConfirmDrop();
        }}
      />
    </>
  );
}
