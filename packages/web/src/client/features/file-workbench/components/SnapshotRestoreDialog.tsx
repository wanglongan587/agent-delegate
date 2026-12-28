import type { Workspace, WorktreeSnapshot } from '@agent-delegate/contracts';
import { AlertTriangle } from 'lucide-react';
import { type ReactElement, useRef } from 'react';
import { useDialogAccessibility } from '../../../shared/ui/dialog-a11y.js';

interface SnapshotRestoreDialogProps {
  readonly open: boolean;
  readonly restoring: boolean;
  readonly workspace: Workspace | null;
  readonly snapshot: WorktreeSnapshot | null;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}

function formatSnapshotTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('zh-CN', { hour12: false });
}

/**
 * Worktree snapshot restore confirmation dialog (Contract §3.8 / 2C-1b):
 * explicitly states workspace, snapshot id/branch, timestamp, target path, and overwrite consequences.
 * Cancel performs zero writes; default focus stays on safe dialog container/cancel.
 */
export function SnapshotRestoreDialog({
  open,
  restoring,
  workspace,
  snapshot,
  error,
  onClose,
  onConfirm,
}: SnapshotRestoreDialogProps): ReactElement | null {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(open, dialogRef, () => {
    if (!restoring) {
      onClose();
    }
  });

  if (!open || snapshot === null || workspace === null) {
    return null;
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(ev) => {
        if (ev.target === ev.currentTarget && !restoring) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        id="snapshot-restore-dialog"
        className="receipt-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="恢复工作树快照确认"
        tabIndex={-1}
      >
        <h2>确认恢复工作树快照？</h2>
        <ul className="receipt-list">
          <li className="receipt-row" data-row="workspace">
            <span>工作区</span>
            <b>
              {workspace.name}
              {workspace.repoPath ? (
                <span className="mono muted"> ({workspace.repoPath})</span>
              ) : null}
            </b>
          </li>
          <li className="receipt-row" data-row="snapshot">
            <span>快照</span>
            <b className="mono">
              {snapshot.branchName ?? snapshot.id} · ID {snapshot.id}
            </b>
          </li>
          <li className="receipt-row" data-row="time">
            <span>创建时间</span>
            <b className="mono">{formatSnapshotTime(snapshot.createdAt)}</b>
          </li>
          <li className="receipt-row" data-row="target">
            <span>恢复目标</span>
            <b className="mono">{snapshot.worktreePath}</b>
          </li>
          <li className="receipt-row" data-row="consequence">
            <span>覆盖后果</span>
            <b className="text-del">
              将使用该快照覆盖目标工作树的当前文件状态；未提交或未保存的现有改动会被替换且不可自动撤销。
            </b>
          </li>
        </ul>

        {error !== null ? (
          <div className="form-error" role="alert">
            <AlertTriangle size={14} strokeWidth={1.6} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="receipt-actions">
          <button
            type="button"
            id="btn-snapshot-restore-cancel"
            className="btn"
            disabled={restoring}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            id="btn-snapshot-restore-confirm"
            className="btn btn-danger"
            disabled={restoring}
            onClick={onConfirm}
          >
            {restoring ? '恢复中…' : '确认恢复快照'}
          </button>
        </div>
      </div>
    </div>
  );
}
