import { type ReactElement, useRef } from 'react';
import { useDialogAccessibility } from '../../../shared/ui/dialog-a11y.js';

interface WorktreeActionDialogProps {
  readonly open: boolean;
  readonly kind: 'merge' | 'discard';
  readonly busy: boolean;
  readonly channelTitle: string;
  readonly targetLabel: string;
  readonly isFolder: boolean;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

/** 独立工作树（无执行计划）破坏性操作二次确认（M12-003）。 */
export function WorktreeActionDialog({
  open,
  kind,
  busy,
  channelTitle,
  targetLabel,
  isFolder,
  fileCount,
  additions,
  deletions,
  error,
  onClose,
  onConfirm,
}: WorktreeActionDialogProps): ReactElement | null {
  const ref = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(open, ref, () => {
    if (!busy) {
      onClose();
    }
  });
  if (!open) {
    return null;
  }

  const isMerge = kind === 'merge';
  const title = isMerge
    ? isFolder
      ? '确认保存目录快照？'
      : '确认将独立工作树合入主分支？'
    : '确认丢弃独立工作树变更？';

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div
        ref={ref}
        id="worktree-action-dialog"
        className="receipt-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <h2>{title}</h2>
        <ul className="receipt-list">
          <li className="receipt-row" data-row="channel">
            <span>频道</span>
            <b>{channelTitle}（独立工作树 · 非计划交付）</b>
          </li>
          <li className="receipt-row" data-row="target">
            <span>目标</span>
            <b className="mono">{isFolder ? '本地目录归档快照' : targetLabel}</b>
          </li>
          <li className="receipt-row" data-row="diff">
            <span>改动</span>
            <b>
              {fileCount} 个文件 · +{additions} −{deletions}（整批提交，无逐 hunk
              审阅；未执行计划级冲突预检）
            </b>
          </li>
          <li className="receipt-row" data-row="cleanup">
            <span>清理</span>
            <b>
              {isMerge
                ? isFolder
                  ? '保留当前目录文件并生成工作区快照'
                  : '合入成功后将清理本频道独立工作树'
                : '将工作树重置回初始基线并清除未跟踪文件'}
            </b>
          </li>
          <li className="receipt-row" data-row="undo">
            <span>边界</span>
            <b className={isMerge ? undefined : 'text-del'}>
              {isMerge
                ? isFolder
                  ? '本地目录无 Git 分支撤回能力'
                  : '合入后如需撤销，只能整批 git revert -m 1'
                : '不可恢复：丢弃的改动与未跟踪文件无法找回'}
            </b>
          </li>
        </ul>
        {error !== null ? (
          <div className="form-error" role="alert">
            <span>{error}</span>
          </div>
        ) : null}
        <div className="receipt-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            id="btn-worktree-confirm"
            className={isMerge ? 'btn btn--verify' : 'btn btn-danger'}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy
              ? isMerge
                ? '提交中…'
                : '丢弃中…'
              : isMerge
                ? isFolder
                  ? '确认保存快照'
                  : `确认合入 ${targetLabel}`
                : '确认丢弃变更'}
          </button>
        </div>
      </div>
    </div>
  );
}
