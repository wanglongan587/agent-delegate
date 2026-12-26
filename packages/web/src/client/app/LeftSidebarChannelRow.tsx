import type { Channel } from '@agent-delegate/contracts';
import { Check, GitBranch, MoreHorizontal, Pencil, Pin, Trash2, X } from 'lucide-react';
import { type ReactElement, type RefObject } from 'react';
import { PresenceMark } from '../shared/ui/PresenceMark.js';

interface LeftSidebarChannelRowProps {
  readonly channel: Channel;
  readonly isPinnedSection: boolean;
  readonly isActive: boolean;
  readonly isRenaming: boolean;
  readonly isConfirmingDelete: boolean;
  readonly deletingChannelId: string | null;
  readonly presence: 'attend' | 'run' | 'done';
  readonly isPlanningChannel: boolean;
  readonly openRowActionsId: string | null;
  readonly renameDraft: string;
  readonly renamingBusy: boolean;
  readonly renameInputRef: RefObject<HTMLInputElement | null>;
  readonly onRenameDraftChange: (value: string) => void;
  readonly onSaveRename: (channel: Channel) => void;
  readonly onCancelRename: () => void;
  readonly onStartRename: (channel: Channel) => void;
  readonly onSelectChannel: (channel: Channel) => void;
  readonly onToggleRowActions: (rowKey: string) => void;
  readonly onCloseRowActions: () => void;
  readonly onTogglePin: (channel: Channel) => void;
  readonly onToggleDeleteConfirm: (channel: Channel) => void;
  readonly onCancelDeleteConfirm: () => void;
  readonly onConfirmDelete: (channel: Channel) => void;
}

export function LeftSidebarChannelRow({
  channel: ch,
  isPinnedSection,
  isActive,
  isRenaming,
  isConfirmingDelete,
  deletingChannelId,
  presence,
  isPlanningChannel,
  openRowActionsId,
  renameDraft,
  renamingBusy,
  renameInputRef,
  onRenameDraftChange,
  onSaveRename,
  onCancelRename,
  onStartRename,
  onSelectChannel,
  onToggleRowActions,
  onCloseRowActions,
  onTogglePin,
  onToggleDeleteConfirm,
  onCancelDeleteConfirm,
  onConfirmDelete,
}: LeftSidebarChannelRowProps): ReactElement {
  const rowKey = `${isPinnedSection ? 'pin-' : ''}${ch.id}`;
  const isWorktreeThread = ch.type === 'planner' && ch.isolationMode === 'worktree';

  return (
    <div>
      {isRenaming ? (
        <div className="thread-inline-edit">
          <input
            ref={renameInputRef}
            autoFocus
            aria-label={`重命名对话 ${ch.title}`}
            className="input"
            value={renameDraft}
            disabled={renamingBusy}
            onChange={(e) => onRenameDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                onSaveRename(ch);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onCancelRename();
              }
            }}
          />
          <button
            type="button"
            className="ws-mini-btn"
            aria-label="保存对话标题"
            disabled={renamingBusy}
            onClick={() => onSaveRename(ch)}
          >
            <Check size={14} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ws-mini-btn"
            aria-label="取消重命名"
            disabled={renamingBusy}
            onClick={onCancelRename}
          >
            <X size={14} strokeWidth={1.5} />
          </button>
        </div>
      ) : (
        <div
          className={`thread-row${isPinnedSection ? ' thread-row--pinned' : ''}${isActive ? ' is-active' : ''}${openRowActionsId === rowKey ? ' is-actions-open' : ''}`}
        >
          <button
            type="button"
            className="thread-item"
            title={ch.title}
            aria-current={isActive ? 'page' : undefined}
            onClick={() => {
              onCloseRowActions();
              onSelectChannel(ch);
            }}
          >
            <span className="thread-item-left">
              <PresenceMark state={presence} showDone />
              <span className="thread-title">{ch.title}</span>
              {ch.type === 'group' ? (
                <span className="thread-room-tag">圆桌</span>
              ) : isPlanningChannel ? (
                <span className="thread-plan-tag">规划</span>
              ) : isWorktreeThread ? (
                <GitBranch
                  size={13}
                  strokeWidth={1.6}
                  className="thread-wt-tag shrink-0"
                  aria-label="工作树对话"
                />
              ) : null}
            </span>
          </button>

          <button
            type="button"
            className="thread-more-btn"
            data-row-more-for={rowKey}
            aria-label={`更多操作 ${ch.title}`}
            aria-expanded={openRowActionsId === rowKey}
            title={`更多操作 ${ch.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleRowActions(rowKey);
            }}
          >
            <MoreHorizontal size={14} strokeWidth={1.5} />
          </button>

          <div className="thread-row-actions">
            <button
              type="button"
              className={`thread-pin-btn${ch.pinned ? ' is-pinned' : ''}`}
              title={ch.pinned ? '取消置顶' : '置顶对话'}
              aria-label={ch.pinned ? `取消置顶 ${ch.title}` : `置顶 ${ch.title}`}
              onClick={() => {
                onCloseRowActions();
                onTogglePin(ch);
              }}
            >
              <Pin size={14} strokeWidth={1.5} />
            </button>
            {!isPinnedSection ? (
              <>
                <button
                  type="button"
                  className="thread-pin-btn"
                  title="重命名对话"
                  aria-label={`重命名对话 ${ch.title}`}
                  onClick={() => {
                    onCloseRowActions();
                    onStartRename(ch);
                  }}
                >
                  <Pencil size={14} strokeWidth={1.5} />
                </button>
                <button
                  type="button"
                  className="thread-pin-btn"
                  title="删除对话"
                  aria-label={`删除对话 ${ch.title}`}
                  onClick={() => {
                    onCloseRowActions();
                    onToggleDeleteConfirm(ch);
                  }}
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                </button>
              </>
            ) : null}
          </div>
        </div>
      )}

      {isConfirmingDelete ? (
        <div className="thread-confirm-strip" role="alert">
          <div className="thread-confirm-copy">
            <strong className="thread-confirm-title text-danger">删除「{ch.title}」？</strong>
            <span className="thread-confirm-note">
              {ch.type === 'group'
                ? '将永久清除该圆桌的对话记录与成员配置，此操作不可撤销。'
                : isWorktreeThread
                  ? '将永久清除该对话记录并清理关联工作树，此操作不可撤销。'
                  : '将永久清除该对话的消息与执行记录，此操作不可撤销。'}
            </span>
          </div>
          <div className="thread-confirm-actions">
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              disabled={deletingChannelId === ch.id}
              onClick={onCancelDeleteConfirm}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn--danger btn--sm"
              aria-label={`确认删除对话 ${ch.title}`}
              disabled={deletingChannelId === ch.id}
              onClick={() => onConfirmDelete(ch)}
            >
              确认删除
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
