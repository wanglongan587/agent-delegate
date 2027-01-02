import type { Workspace } from '@agent-delegate/contracts';
import { type ReactElement } from 'react';
import { Button, Modal } from '../shared/ui/index.js';

interface LeftSidebarDeleteWorkspaceModalProps {
  readonly workspace: Workspace | null;
  readonly deleting: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onConfirm: (workspace: Workspace) => void;
}

export function LeftSidebarDeleteWorkspaceModal({
  workspace,
  deleting,
  error,
  onClose,
  onConfirm,
}: LeftSidebarDeleteWorkspaceModalProps): ReactElement {
  const isLocalBound = workspace !== null && workspace.repoPath !== null;

  return (
    <Modal
      open={workspace !== null}
      onClose={() => {
        if (!deleting) {
          onClose();
        }
      }}
      title="删除工作空间"
      subtitle={workspace ? `目标：${workspace.name}` : undefined}
      maxWidth={460}
      footer={
        <>
          <Button
            variant="ghost"
            disabled={deleting}
            data-testid="cancel-delete-workspace-btn"
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="danger"
            loading={deleting}
            disabled={deleting || workspace === null}
            data-testid="confirm-delete-workspace-btn"
            onClick={() => {
              if (workspace !== null) {
                onConfirm(workspace);
              }
            }}
          >
            确认删除工作空间
          </Button>
        </>
      }
    >
      {workspace !== null ? (
        <div className="stack-md" data-testid="delete-workspace-modal-body">
          <p className="ws-delete-summary">
            确定要删除工作空间 <strong>「{workspace.name}」</strong> 吗？
          </p>

          {isLocalBound ? (
            <div className="ws-delete-path mono" title={workspace.repoPath ?? undefined}>
              {workspace.repoPath}
            </div>
          ) : null}

          <div className="ws-delete-notice">
            {isLocalBound ? (
              <>
                <p>
                  此操作仅从 Agent Delegate
                  中移除该工作空间的记录、对话历史、执行计划、应用托管的临时工作树与空间记忆。
                </p>
                <p className="ws-delete-safe-note">
                  不会删除本地磁盘上的项目目录或代码文件，你随时可以重新导入。
                </p>
              </>
            ) : (
              <p>
                此操作将从 Agent Delegate
                中永久移除该自由空间的对话历史、执行计划与空间记忆，且无法撤销。
              </p>
            )}
          </div>

          {error !== null ? (
            <div className="ws-delete-error" role="alert" data-testid="delete-workspace-error">
              {error}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
