import { type ReactElement, useRef } from 'react';
import { useDialogAccessibility } from '../ui/dialog-a11y.js';
import type { ReviewTotals } from '../../lib/merge-gate.js';

export interface MergeReceiptDialogProps {
  readonly open: boolean;
  readonly applying: boolean;
  readonly targetBranch: string;
  readonly integrationBranch: string;
  readonly subtaskCount: number;
  readonly totals: ReviewTotals;
  readonly conflictFiles: readonly string[];
  readonly conflictCheckSupported: boolean;
  readonly readinessKnown: boolean;
  readonly verifyFailedCount: number;
  readonly forceMerge: boolean;
  readonly bulkAccepted: boolean;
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
  conflictFiles,
  conflictCheckSupported,
  readinessKnown,
  verifyFailedCount,
  forceMerge,
  bulkAccepted,
  error = null,
  onClose,
  onConfirm,
}: MergeReceiptDialogProps): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(open, ref, () => {
    if (!applying) {
      onClose();
    }
  });
  if (!open) return null;

  const conflictText = !readinessKnown
    ? '冲突检测尚未完成'
    : !conflictCheckSupported
      ? '冲突检测不可用'
      : conflictFiles.length > 0
        ? `与 main 有冲突（未解决：${conflictFiles.join('、')}）—— 现在不能合入`
        : '与 main 无冲突';
  const conflictBad = !readinessKnown || !conflictCheckSupported || conflictFiles.length > 0;

  const contentText =
    totals.rejected > 0
      ? `${totals.accepted} 个 hunk 合入，${totals.rejected} 个已拒绝（仍留在工作树，不会合入） · +${totals.add} −${totals.del}`
      : `${totals.accepted} 个 hunk 合入 · +${totals.add} −${totals.del}`;

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget && !applying) onClose(); }}>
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
          <li className="receipt-row" data-row="target"><span>目标</span><b className="mono">{targetBranch} ← {integrationBranch}</b></li>
          <li className="receipt-row" data-row="method"><span>方式</span><b>1 个 merge commit（保留 {subtaskCount} 个子任务 commit）</b></li>
          <li className="receipt-row" data-row="content"><span>内容</span><b>{contentText}</b></li>
          <li className="receipt-row" data-row="conflict"><span>冲突</span><b className={conflictBad ? 'text-del' : ''}>{conflictText}</b></li>
          {verifyFailedCount > 0 ? (
            <li className="receipt-row" data-row="verify"><span>验证</span><b className="text-del">{verifyFailedCount} 个子任务验证失败{forceMerge ? '（你已勾选继续）' : '（未处理）'}</b></li>
          ) : null}
          {bulkAccepted ? (
            <li className="receipt-row" data-row="bulk"><span>批量</span><b className="text-del">有 hunk 是批量接受的，你已确认</b></li>
          ) : null}
          <li className="receipt-row" data-row="undo"><span>撤销</span><b>只能整批 <span className="mono">git revert -m 1</span>；不能单独撤掉某个子任务</b></li>
        </ul>
        {totals.rejected > 0 ? (
          <p className="receipt-note muted">被拒绝的 hunk 仍留在集成工作树（工作树保留、未回收），下一轮可再处理。</p>
        ) : null}
        {error !== null ? (
          <div className="form-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        <div className="receipt-actions">
          <button type="button" className="btn" onClick={onClose} disabled={applying}>再看一遍</button>
          <button type="button" id="btn-merge-confirm" className="btn btn--verify" onClick={onConfirm} disabled={applying}>
            {applying ? '合入中…' : `合入 ${targetBranch}`}
          </button>
        </div>
      </div>
    </div>
  );
}