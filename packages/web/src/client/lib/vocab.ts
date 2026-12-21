import type { Workspace } from '@agent-delegate/shared';

export interface WorkspaceVocab {
  readonly isVirtual: boolean;
  readonly isFolder: boolean;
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
  readonly standaloneApplyCta: string;
  readonly standaloneApplyDone: string;
  readonly standaloneTargetLabel: string;
  readonly envMeta: string;
  readonly workspaceModeLabel: string;
  readonly branchBadgeLabel: string;
}

export function getVocab(workspace: Workspace | null): WorkspaceVocab {
  const isVirtual =
    workspace?.kind === 'virtual' || (workspace !== null && workspace.repoPath === null);
  const isFolder = !isVirtual && workspace?.kind === 'folder';
  const branchLabel = workspace?.defaultBranch?.trim() || 'main';
  const envMeta =
    workspace === null
      ? '未选择工作空间'
      : isVirtual
        ? '自由空间 · 无本地目录'
        : isFolder
          ? '本地目录'
          : branchLabel;
  const workspaceModeLabel =
    workspace === null
      ? '未选择工作空间'
      : isVirtual
        ? '自由空间（无本地目录）'
        : isFolder
          ? '非 Git 本地目录（支持文档修订对比 / 保留 / 还原）'
          : 'Git 仓库（支持分支隔离工作树与按块审阅合入）';
  const branchBadgeLabel = isVirtual || isFolder ? envMeta : branchLabel;

  return {
    isVirtual,
    isFolder,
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
    standaloneApplyCta: isFolder ? '保存目录快照' : '合入主分支',
    standaloneApplyDone: isFolder ? '已保存目录快照' : '已合入主分支',
    standaloneTargetLabel: isFolder ? '本地目录' : branchLabel,
    envMeta,
    workspaceModeLabel,
    branchBadgeLabel,
  };
}
