import { type ReactElement, useMemo } from 'react';
import { computeReviewTotals, countVerifyFailures } from '../../lib/merge-gate.js';
import { useAppStore } from '../../stores/app-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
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
  const forceMerge = useReviewStore((s) => s.forceMerge);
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
  const totals = useMemo(() => computeReviewTotals(diff?.files ?? [], decisions), [diff, decisions]);
  const verifyFailedCount = useMemo(
    () => (detail !== undefined ? countVerifyFailures(detail.subtasks, detail.runs) : 0),
    [detail],
  );

  async function handleConfirmMerge(): Promise<void> {
    try {
      const inbox = useInboxStore.getState();
      const matchingCard =
        planId !== null
          ? inbox.model.cards.find(
              (c) => (c.kind === 'delivery' || c.kind === 'conflict') && c.planId === planId,
            )
          : undefined;
      const res = await confirmMerge();
      if (matchingCard !== undefined) {
        inbox.recordResolved(matchingCard, `已合入 ${res.targetBranch} (${res.mergedCommit.slice(0, 7)})`);
      }
      void inbox.refresh().catch(() => {});
      pushNotification(
        'success',
        '已合入 main',
        `${res.skippedHunkCount > 0 ? `${res.skippedHunkCount} 个被拒 hunk 已跳过 · ` : ''}提交 ${res.mergedCommit.slice(0, 7)} 已合入 ${res.targetBranch}`,
      );
    } catch {
      // error 已写入 store.error
    }
  }

  async function handleConfirmDrop(): Promise<void> {
    try {
      const inbox = useInboxStore.getState();
      const matchingCard =
        planId !== null
          ? inbox.model.cards.find(
              (c) => (c.kind === 'delivery' || c.kind === 'conflict') && c.planId === planId,
            )
          : undefined;
      await confirmDrop();
      if (matchingCard !== undefined) {
        inbox.recordResolved(matchingCard, '已放弃这次交付');
      }
      void inbox.refresh().catch(() => {});
      pushNotification('info', '已放弃这次交付', '集成工作树已删除；main 未被改动。');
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
        conflictFiles={readiness?.conflictFiles ?? []}
        conflictCheckSupported={readiness?.conflictCheckSupported ?? false}
        readinessKnown={readinessKnown}
        verifyFailedCount={verifyFailedCount}
        forceMerge={forceMerge}
        bulkAccepted={bulkAccepted}
        error={error}
        onClose={closeMergeDialog}
        onConfirm={() => { void handleConfirmMerge(); }}
      />
      <DropDeliveryDialog
        open={dropDialogOpen}
        applying={applying}
        integrationBranch={plan?.integrationBranch ?? 'integration'}
        subtaskCount={detail?.subtasks.length ?? 0}
        totals={totals}
        error={error}
        onClose={closeDropDialog}
        onConfirm={() => { void handleConfirmDrop(); }}
      />
    </>
  );
}