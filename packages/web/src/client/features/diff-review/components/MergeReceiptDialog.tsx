import { type ReactElement, useRef } from 'react';
import type { ExecutionPlanStatus } from '@agent-delegate/contracts';
import { useDialogAccessibility } from '../../../shared/ui/dialog-a11y.js';
import {
  isBulkAckSatisfied,
  resolveFullMergeGate,
  type DeliveryState,
  type ReviewTotals,
} from '../../../shared/lib/merge-gate.js';

interface MergeReceiptDialogProps {
  readonly open: boolean;
  readonly applying: boolean;
  readonly targetBranch: string;
  readonly integrationBranch: string;
  readonly subtaskCount: number;
  readonly totals: ReviewTotals;
  readonly rawTotals?: { readonly add: number; readonly del: number } | null;
  readonly conflictFiles: readonly string[];
  readonly conflictCheckSupported: boolean;
  readonly readinessKnown: boolean;
  readonly mainAhead?: number;
  readonly verifyFailedCount: number;
  readonly forceMerge: boolean;
  readonly forceMergeReason?: string;
  readonly highRiskFuseTriggered?: boolean;
  readonly highRiskFuseSignedOff?: boolean;
  readonly bulkAccepted: boolean;
  readonly bulkAck?: boolean;
  readonly decisionFingerprint?: string | null;
  readonly bulkAckFingerprint?: string | null;
  readonly truncated?: boolean;
  readonly pendingWriteCount?: number;
  readonly delivery?: DeliveryState;
  readonly planStatus?: ExecutionPlanStatus | null;
  readonly baselineMode?: 'clean_head' | 'dirty_snapshot' | null;
  readonly dirtySnapshotCommit?: string | null;
  readonly error?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

/** 回执式确认（07 §5.4 / §11.1 #4）：七栏只说真话，数字同源。 */
export function MergeReceiptDialog({
  open,
  applying,
  targetBranch,
  integrationBranch,
  subtaskCount,
  totals,
  rawTotals = null,
  conflictFiles,
  conflictCheckSupported,
  readinessKnown,
  mainAhead,
  verifyFailedCount,
  forceMerge,
  forceMergeReason,
  highRiskFuseTriggered = false,
  highRiskFuseSignedOff = false,
  bulkAccepted,
  bulkAck,
  decisionFingerprint,
  bulkAckFingerprint,
  truncated = false,
  pendingWriteCount = 0,
  delivery = 'pending',
  planStatus = 'ready_to_merge',
  baselineMode = null,
  dirtySnapshotCommit = null,
  error = null,
  onClose,
  onConfirm,
}: MergeReceiptDialogProps): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);
  const pressedOnBackdropRef = useRef<boolean | null>(null);
  const { isTopmost } = useDialogAccessibility(open, ref, () => {
    if (!applying) {
      onClose();
    }
  });
  if (!open) return null;

  const isFolderTarget = targetBranch === 'local';
  const branchLabel = targetBranch.trim() || 'main';
  const conflictBad =
    !isFolderTarget && (!readinessKnown || !conflictCheckSupported || conflictFiles.length > 0);
  const bulkAckValid = isBulkAckSatisfied({
    bulkAccepted,
    bulkAck: bulkAck ?? false,
    ...(decisionFingerprint !== undefined ? { decisionFingerprint } : {}),
    ...(bulkAckFingerprint !== undefined ? { bulkAckFingerprint } : {}),
  });
  const gate = resolveFullMergeGate({
    delivery,
    planStatus,
    readinessKnown,
    conflictCheckSupported,
    conflictFiles,
    ...(mainAhead !== undefined ? { mainAhead } : {}),
    totals,
    verifyFailedCount,
    forceMerge,
    ...(forceMergeReason !== undefined ? { forceMergeReason, requireForceMergeReason: true } : {}),
    highRiskFuseTriggered,
    highRiskFuseSignedOff,
    bulkAccepted,
    bulkAck: bulkAck ?? false,
    ...(decisionFingerprint !== undefined ? { decisionFingerprint } : {}),
    ...(bulkAckFingerprint !== undefined ? { bulkAckFingerprint } : {}),
    truncated,
    pendingWriteCount,
    baselineMode,
    dirtySnapshotCommit,
    targetBranch: branchLabel,
  });

  const conflictText = !readinessKnown
    ? '冲突检测尚未完成'
    : !conflictCheckSupported
      ? '冲突检测不可用'
      : conflictFiles.length > 0
        ? `与 ${branchLabel} 有冲突（未解决：${conflictFiles.join('、')}）—— 现在不能合入`
        : `与 ${branchLabel} 无冲突`;

  const hasRawDiff =
    rawTotals !== null && (rawTotals.add !== totals.add || rawTotals.del !== totals.del);
  const contentText =
    totals.rejected > 0
      ? `${totals.accepted} 个 hunk 合入，${totals.rejected} 个已拒绝（仍留在工作树，不会合入） · 预计 +${totals.add} −${totals.del}${hasRawDiff ? `（原始 +${rawTotals.add} −${rawTotals.del}）` : ''}`
      : `${totals.accepted} 个 hunk 合入 · +${totals.add} −${totals.del}`;

  const confirmDisabled = applying || conflictBad || !gate.canMerge;
  const disabledReason = conflictBad ? conflictText : (gate.reason ?? undefined);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (!isTopmost()) {
          pressedOnBackdropRef.current = false;
          return;
        }
        pressedOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = pressedOnBackdropRef.current !== false;
        pressedOnBackdropRef.current = null;
        if (isTopmost() && startedOnBackdrop && e.target === e.currentTarget && !applying) {
          onClose();
        }
      }}
    >
      <div
        ref={ref}
        id="merge-receipt-dialog"
        className="receipt-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="合入确认"
        tabIndex={-1}
      >
        <h2>将发生什么</h2>
        <ul className="receipt-list">
          <li className="receipt-row" data-row="target">
            <span>目标</span>
            <b className="mono">
              {isFolderTarget
                ? '本地目录（工作区就地交付）'
                : `${branchLabel} ← ${integrationBranch}`}
            </b>
          </li>
          <li className="receipt-row" data-row="method">
            <span>方式</span>
            <b>
              {isFolderTarget
                ? `确认交付（保留当前目录结果，含 ${subtaskCount} 个子任务）`
                : `1 个 merge commit（保留 ${subtaskCount} 个子任务记录）`}
            </b>
          </li>
          <li className="receipt-row" data-row="content">
            <span>内容</span>
            <b>{contentText}</b>
          </li>
          {!isFolderTarget ? (
            <li className="receipt-row" data-row="conflict">
              <span>冲突</span>
              <b className={conflictBad ? 'text-del' : ''}>{conflictText}</b>
            </li>
          ) : null}
          {verifyFailedCount > 0 ? (
            <li className="receipt-row" data-row="verify">
              <span>验证</span>
              <b className="text-del">
                {verifyFailedCount} 个子任务验证失败
                {forceMerge
                  ? `（已勾选继续${forceMergeReason?.trim() ? `：${forceMergeReason.trim()}` : '，未填原因'}）`
                  : '（未处理）'}
              </b>
            </li>
          ) : null}
          {highRiskFuseTriggered ? (
            <li className="receipt-row" data-row="fuse">
              <span>熔断</span>
              <b className="text-del">
                {highRiskFuseSignedOff
                  ? '命中高危 Diff 熔断，你已签字确认'
                  : '命中高危 Diff 熔断，尚未签字确认'}
              </b>
            </li>
          ) : null}
          {bulkAccepted ? (
            <li className="receipt-row" data-row="bulk">
              <span>批量</span>
              <b className="text-del">
                {bulkAckValid ? '有 hunk 是批量接受的，你已确认' : '有 hunk 是批量接受的，尚未确认'}
              </b>
            </li>
          ) : null}
          <li className="receipt-row" data-row="undo">
            <span>撤销</span>
            <b>
              {isFolderTarget ? (
                '本地目录无 Git 分支回滚，需手动还原或让 agent 重做'
              ) : (
                <>
                  只能整批 <span className="mono">git revert -m 1</span>；不能单独撤掉某个子任务
                </>
              )}
            </b>
          </li>
        </ul>
        {totals.rejected > 0 ? (
          <p className="receipt-note muted">
            被拒绝的 hunk 仍留在集成工作树（工作树保留、未回收），下一轮可再处理。
          </p>
        ) : null}
        {!gate.canMerge && gate.reason !== null && error === null ? (
          <p className="gate-why" role="status">
            当前不可合入：{gate.reason}
          </p>
        ) : null}
        {error !== null ? (
          <div className="form-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        <div className="receipt-actions">
          <button type="button" className="btn" onClick={onClose} disabled={applying}>
            再看一遍
          </button>
          <button
            type="button"
            id="btn-merge-confirm"
            className="btn btn--verify"
            onClick={onConfirm}
            disabled={confirmDisabled}
            title={confirmDisabled ? disabledReason : undefined}
          >
            {applying ? '合入中…' : isFolderTarget ? '确认交付' : `合入 ${branchLabel}`}
          </button>
        </div>
      </div>
    </div>
  );
}
