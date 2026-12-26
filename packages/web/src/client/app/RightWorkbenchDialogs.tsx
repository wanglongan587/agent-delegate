import type { Workspace } from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import { SnapshotRestoreDialog } from '../components/workbench/SnapshotRestoreDialog.js';
import { WorktreeActionDialog } from '../components/workbench/WorktreeActionDialog.js';
import type { getVocab } from '../shared/lib/vocab.js';
import { Modal } from '../shared/ui/Modal.js';
import type { useRightWorkbenchMutations } from './useRightWorkbenchMutations.js';

interface RightWorkbenchDialogsProps {
  readonly mutations: ReturnType<typeof useRightWorkbenchMutations>;
  readonly selectedWorkspace: Workspace | null;
  readonly activeChannelTitle: string;
  readonly vocab: ReturnType<typeof getVocab>;
  readonly workingTreeFileCount: number;
  readonly rawAdditions: number;
  readonly rawDeletions: number;
}

export function RightWorkbenchDialogs({
  mutations,
  selectedWorkspace,
  activeChannelTitle,
  vocab,
  workingTreeFileCount,
  rawAdditions,
  rawDeletions,
}: RightWorkbenchDialogsProps): ReactElement {
  return (
    <>
      <Modal
        open={mutations.pendingRevertTarget !== null}
        onClose={() => {
          if (mutations.pendingMarkKey === null) {
            mutations.setPendingRevertTarget(null);
          }
        }}
        title="确认还原本地工作区更改"
        maxWidth={460}
        footer={
          <>
            <button
              type="button"
              className="btn btn--sm"
              disabled={mutations.pendingMarkKey !== null}
              onClick={() => mutations.setPendingRevertTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn--sm btn--danger"
              data-act="confirm-revert"
              disabled={mutations.pendingMarkKey !== null}
              onClick={() => {
                const target = mutations.pendingRevertTarget;
                mutations.setPendingRevertTarget(null);
                if (target !== null) {
                  void mutations.handleRevert(target.filePath, target.hunkKey);
                }
              }}
            >
              确认还原
            </button>
          </>
        }
      >
        <p className="composer-stop-confirm-copy">
          将对 <span className="mono">{mutations.pendingRevertTarget?.filePath ?? ''}</span> 执行
          <strong>{mutations.pendingRevertTarget?.label ?? vocab.revertLabel}</strong>。
        </p>
        <p className="composer-stop-progress">
          此操作会直接修改本地工作区磁盘内容，而非计划审阅中的「拒绝」。还原完成后可通过顶部提示条点击「撤销还原」恢复（若文件随后被外部修改，撤销可能失败）。
        </p>
      </Modal>

      <SnapshotRestoreDialog
        open={mutations.restoreTargetSnapshot !== null}
        restoring={mutations.restoringSnapshot}
        workspace={selectedWorkspace}
        snapshot={mutations.restoreTargetSnapshot}
        error={mutations.restoreSnapshotError}
        onClose={() => {
          if (!mutations.restoringSnapshot) {
            mutations.setRestoreTargetSnapshot(null);
            mutations.setRestoreSnapshotError(null);
          }
        }}
        onConfirm={() => {
          void mutations.handleConfirmRestoreSnapshot();
        }}
      />

      <WorktreeActionDialog
        open={mutations.pendingWorktreeAction !== null}
        kind={mutations.pendingWorktreeAction?.kind ?? 'merge'}
        busy={mutations.applying || mutations.discarding}
        channelTitle={activeChannelTitle}
        targetLabel={vocab.standaloneTargetLabel}
        isFolder={vocab.isFolder}
        fileCount={workingTreeFileCount}
        additions={rawAdditions}
        deletions={rawDeletions}
        error={mutations.worktreeActionError}
        onClose={() => {
          if (!mutations.applying && !mutations.discarding) {
            mutations.setPendingWorktreeAction(null);
            mutations.setWorktreeActionError(null);
          }
        }}
        onConfirm={() => {
          void mutations.handleConfirmWorktreeAction();
        }}
      />
    </>
  );
}
