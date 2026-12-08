import type { Workspace } from '@agent-delegate/shared';

export interface WorkspaceVocab {
  readonly isVirtual: boolean;
  readonly threadsHeading: string;
  readonly reviewRoomHeading: string;
  readonly paneTitle: string;
  readonly splitTabLabel: string;
  readonly scopeLastTurn: string;
  readonly scopeRolePrefix: string;
  readonly scopeAllPlan: string;
  readonly scopeWorkingTree: string;
  readonly viewUnified: string;
  readonly viewSplit: string;
  readonly revertLabel: string;
  readonly applyCta: string;
  readonly applyDone: string;
  readonly envMeta: string;
}

export function getVocab(workspace: Workspace | null): WorkspaceVocab {
  const isVirtual =
    workspace?.kind === 'virtual' || (workspace !== null && workspace.repoPath === null);
  const envMeta =
    workspace === null
      ? '未选择工作空间'
      : isVirtual
        ? '自由空间 · 无本地目录'
        : workspace.kind === 'folder'
          ? '本地目录'
          : `${workspace.defaultBranch ?? 'main'}`;

  return {
    isVirtual,
    threadsHeading: '对话',
    reviewRoomHeading: '群聊',
    paneTitle: '代码变更',
    splitTabLabel: '变更',
    scopeLastTurn: '本轮变更',
    scopeRolePrefix: '角色: ',
    scopeAllPlan: '全部变更',
    scopeWorkingTree: '工作区变更',
    viewUnified: '统一视图',
    viewSplit: '双栏对比',
    revertLabel: '还原',
    applyCta: '合入主分支',
    applyDone: '已合入主分支',
    envMeta,
  };
}
