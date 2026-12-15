import { type ReactElement, useRef } from 'react';
import { useDialogAccessibility } from '../ui/dialog-a11y.js';
import type { ReviewTotals } from '../../lib/merge-gate.js';

export interface DropDeliveryDialogProps {
  readonly open: boolean;
  readonly applying: boolean;
  readonly integrationBranch: string;
  readonly subtaskCount: number;
  readonly totals: ReviewTotals;
  readonly error?: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

/** 放弃交付回执（07 §6 放弃交付行）：将丢弃 / 不可恢复 / main 不受影响。 */
export function DropDeliveryDialog({
  open,
  applying,
  integrationBranch,
  subtaskCount,
  totals,
  error = null,
  onClose,
  onConfirm,
}: DropDeliveryDialogProps): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(open, ref, () => {
    if (!applying) {
      onClose();
    }
  });
  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !applying) onClose(); }}>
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
          <li className="receipt-row" data-row="discard"><span>将丢弃</span><b>{integrationBranch} 工作树与 {subtaskCount} 个子任务的全部改动（+{totals.add} −{totals.del}）</b></li>
          <li className="receipt-row" data-row="irrecoverable"><span>不可恢复</span><b>工作树删除后无法找回，除非让 agent 重做</b></li>
          <li className="receipt-row" data-row="main"><span>main</span><b>不受影响（尚未合入）</b></li>
        </ul>
        {error !== null ? (
          <div className="form-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        <div className="receipt-actions">
          <button type="button" className="btn" onClick={onClose} disabled={applying}>取消</button>
          <button type="button" id="btn-drop-confirm" className="btn btn-danger" onClick={onConfirm} disabled={applying}>
            {applying ? '放弃中…' : '放弃交付'}
          </button>
        </div>
      </div>
    </div>
  );
}