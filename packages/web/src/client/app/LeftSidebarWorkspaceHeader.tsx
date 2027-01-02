import type { Workspace } from '@agent-delegate/contracts';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  GitBranch,
  MessageSquare,
  Plus,
  Trash2,
  Users,
} from 'lucide-react';
import { type ReactElement } from 'react';
import { resolveWorkspaceHead } from '../shared/lib/vocab.js';

interface LeftSidebarWorkspaceHeaderProps {
  readonly workspace: Workspace;
  readonly isExpanded: boolean;
  readonly menuOpen: boolean;
  readonly busy: boolean;
  readonly onToggleExpand: (workspaceId: string) => void;
  readonly onToggleMenu: (workspaceId: string) => void;
  readonly onCreateDirect: (workspace: Workspace, isolationMode: 'local' | 'worktree') => void;
  readonly onOpenGroupModal: (workspace: Workspace) => void;
  readonly onRequestDelete: (workspace: Workspace) => void;
}

export function LeftSidebarWorkspaceHeader({
  workspace: ws,
  isExpanded,
  menuOpen,
  busy,
  onToggleExpand,
  onToggleMenu,
  onCreateDirect,
  onOpenGroupModal,
  onRequestDelete,
}: LeftSidebarWorkspaceHeaderProps): ReactElement {
  const wsHead = resolveWorkspaceHead(ws);

  return (
    <>
      <div className="ws-header-row" data-workspace-id={ws.id}>
        <button
          type="button"
          className="ws-header"
          title={ws.repoPath ?? ws.name}
          aria-expanded={isExpanded}
          onClick={() => onToggleExpand(ws.id)}
        >
          <span className="ws-header-main">
            {isExpanded ? (
              <ChevronDown size={13} strokeWidth={1.5} className="shrink-0 muted" />
            ) : (
              <ChevronRight size={13} strokeWidth={1.5} className="shrink-0 muted" />
            )}
            {ws.kind === 'git' ? (
              <FolderGit2 size={14} strokeWidth={1.5} className="shrink-0" />
            ) : (
              <Folder size={14} strokeWidth={1.5} className="shrink-0" />
            )}
            <span className="ws-name">{ws.name}</span>
            {ws.kind === 'git' ? (
              <span
                className={`ws-branch mono${wsHead.isError ? ' text-danger' : ' muted'}`}
                title={wsHead.detail}
              >
                {wsHead.label}
              </span>
            ) : null}
          </span>
        </button>

        <div className="ws-hover-actions">
          <button
            type="button"
            className="ws-mini-btn ws-add-btn"
            data-ws-add-for={ws.id}
            title={`新建 ${ws.name} 协作`}
            aria-label={`新建 ${ws.name} 协作`}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onToggleMenu(ws.id);
            }}
          >
            <Plus size={14} strokeWidth={1.5} />
          </button>
          <button
            type="button"
            className="ws-mini-btn ws-delete-btn"
            data-ws-delete-for={ws.id}
            title={`删除工作空间 ${ws.name}`}
            aria-label={`删除工作空间 ${ws.name}`}
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              onRequestDelete(ws);
            }}
          >
            <Trash2 size={14} strokeWidth={1.5} />
          </button>
        </div>
      </div>

      {menuOpen ? (
        <div
          className="surface-card ws-create-menu"
          style={{ margin: '4px 0 6px 12px', padding: '6px' }}
          role="menu"
          aria-label={`${ws.name} 新建菜单`}
        >
          <button
            type="button"
            className="pop-item"
            role="menuitem"
            onClick={() => onCreateDirect(ws, 'local')}
          >
            <span className="row-sm">
              <MessageSquare size={14} strokeWidth={1.5} />
              <span>新建对话</span>
            </span>
          </button>
          {ws.kind === 'git' ? (
            <button
              type="button"
              className="pop-item"
              role="menuitem"
              onClick={() => onCreateDirect(ws, 'worktree')}
            >
              <span className="row-sm">
                <GitBranch size={14} strokeWidth={1.5} />
                <span>新建工作树</span>
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="pop-item"
            role="menuitem"
            onClick={() => onOpenGroupModal(ws)}
          >
            <span className="row-sm">
              <Users size={14} strokeWidth={1.5} />
              <span>新建群聊</span>
            </span>
          </button>
        </div>
      ) : null}
    </>
  );
}
