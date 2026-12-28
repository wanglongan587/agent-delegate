import { type ReactElement, useRef } from 'react';
import { useDialogAccessibility } from '../../../shared/ui/dialog-a11y.js';
import type { ReviewTotals } from '../../../shared/lib/merge-gate.js';

interface DropDeliveryDialogProps {
  readonly open: boolean;
  readonly applying: boolean;
  readonly integrationBranch: string;
  readonly targetBranch?: string | null;
  readonly subtaskCount: number;
  readonly totals: ReviewTotals;
  readonly rawTotals?: { readonly add: number; readonly del: number } | null;
  readonly hasActiveWorktree?: boolean;
  readonly error?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

/** 放弃交付回执（07 §6 放弃交付行）：将丢弃 / 不可恢复 / 目标分支不受影响。 */
export function DropDeliveryDialog({
  open,
  applying,
  integrationBranch,
  targetBranch = 'main',
  subtaskCount,
  totals,
  rawTotals = null,
  hasActiveWorktree = true,
  error = null,
  onClose,
  onConfirm,
}: DropDeliveryDialogProps): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);
  const pressedOnBackdropRef = useRef<boolean | null>(null);
  const { isTopmost } = useDialogAccessibility(open, ref, () => {
    if (!applying) {
      onClose();
    }
  });
  if (!open) return null;

  const branchLabel = targetBranch?.trim() || 'main';
  const isFolderTarget = branchLabel === 'local';
  const stats = rawTotals ?? totals;
  const statsText = `+${stats.add} −${stats.del}`;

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
        id="drop-delivery-dialog"
        className="receipt-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="放弃交付确认"
        tabIndex={-1}
      >
        <h2>放弃这次交付？</h2>
        <ul className="receipt-list">
          <li className="receipt-row" data-row="discard">
            <span>将丢弃</span>
            <b>
              {hasActiveWorktree
                ? `${integrationBranch} 集成工作树与 ${subtaskCount} 个子任务尚未合入的改动（${statsText}）`
                : `取消本次计划及 ${subtaskCount} 个子任务的待交付状态`}
            </b>
          </li>
          <li className="receipt-row" data-row="irrecoverable">
            <span>不可恢复</span>
            <b>
              {hasActiveWorktree
                ? '工作树清理后改动无法找回，除非让 agent 重做'
                : '取消后需重新发起计划或让 agent 重做'}
            </b>
          </li>
          <li className="receipt-row" data-row="main">
            <span>{isFolderTarget ? '本地目录' : branchLabel}</span>
            <b>不受本次取消影响（尚未合入）</b>
          </li>
        </ul>
        {error !== null ? (
          <div className="form-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        <div className="receipt-actions">
          <button type="button" className="btn" onClick={onClose} disabled={applying}>
            取消
          </button>
          <button
            type="button"
            id="btn-drop-confirm"
            className="btn btn-danger"
            onClick={onConfirm}
            disabled={applying}
          >
            {applying ? '放弃中…' : '放弃交付'}
          </button>
        </div>
      </div>
    </div>
  );
}
