import { type ReactElement } from 'react';
import { useAppStore } from '../../shared/state/app-store.js';
import { Button, Modal } from '../../shared/ui/index.js';

/**
 * Unsaved draft protection modal (Contract §3.7 / 2C-2):
 * prevents silent data loss when pressing Esc, switching Settings categories,
 * switching roles, or navigating away from dirty forms.
 * Default focus lands on safe "继续编辑" action (or modal close).
 */
export function UnsavedChangesDialog(): ReactElement | null {
  const pendingGuardAction = useAppStore((s) => s.pendingGuardAction);
  const unsavedDraftSource = useAppStore((s) => s.unsavedDraftSource);
  const cancelPendingGuardAction = useAppStore((s) => s.cancelPendingGuardAction);
  const confirmDiscardPendingGuardAction = useAppStore((s) => s.confirmDiscardPendingGuardAction);

  const open = pendingGuardAction !== null;
  const sourceLabel = unsavedDraftSource === 'assets' ? '记忆与规则文档' : '角色配置';

  return (
    <Modal
      open={open}
      onClose={cancelPendingGuardAction}
      title="有未保存的修改"
      subtitle={`当前「${sourceLabel}」还有尚未保存的改动，直接离开会丢失这些修改。`}
      maxWidth={440}
      footer={
        <>
          <Button
            id="btn-unsaved-stay"
            variant="primary"
            onClick={cancelPendingGuardAction}
          >
            继续编辑
          </Button>
          <Button
            id="btn-unsaved-discard"
            variant="danger"
            onClick={confirmDiscardPendingGuardAction}
          >
            放弃修改并继续
          </Button>
        </>
      }
    >
      <div id="unsaved-changes-dialog" className="text-sm secondary">
        你可以点击「继续编辑」返回当前表单保存修改，或选择「放弃修改并继续」丢弃本地草稿。
      </div>
    </Modal>
  );
}
