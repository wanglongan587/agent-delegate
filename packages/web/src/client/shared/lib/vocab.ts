import type { Workspace } from '@agent-delegate/contracts';

interface WorkspaceHeadInfo {
  readonly label: string;
  readonly detail: string;
  readonly isLive: boolean;
  readonly isError: boolean;
  readonly state:
    | 'branch'
    | 'detached'
    | 'unborn'
    | 'not_git'
    | 'error'
    | 'legacy'
    | 'virtual'
    | 'folder'
    | 'none';
}

export function resolveWorkspaceHead(workspace: Workspace | null): WorkspaceHeadInfo {
  if (workspace === null) {
    return {
      label: '未选择工作空间',
      detail: '尚未选择工作空间',
      isLive: false,
      isError: false,
      state: 'none',
    };
  }
  const isVirtual = workspace.kind === 'virtual' || workspace.repoPath === null;
  if (isVirtual) {
    return {
      label: '自由空间 · 无本地目录',
      detail: '当前为无本地目录的自由讨论空间',
      isLive: false,
      isError: false,
      state: 'virtual',
    };
  }
  if (workspace.kind === 'folder') {
    return {
      label: '本地目录',
      detail: '非 Git 本地目录',
      isLive: false,
      isError: false,
      state: 'folder',
    };
  }

  const defaultBranch = workspace.defaultBranch?.trim() || null;
  const currentBranch = workspace.currentBranch?.trim() || null;
  const sha = workspace.gitHeadSha?.trim() || null;

  if (workspace.gitHeadState === 'branch' && currentBranch !== null) {
    return {
      label: currentBranch,
      detail:
        defaultBranch !== null && defaultBranch !== currentBranch
          ? `当前 HEAD 分支：${currentBranch}（默认分支：${defaultBranch}）`
          : `当前 HEAD 分支：${currentBranch}`,
      isLive: true,
      isError: false,
      state: 'branch',
    };
  }
  if (workspace.gitHeadState === 'detached') {
    return {
      label: sha !== null ? `HEAD@${sha}` : '游离 HEAD',
      detail: sha !== null ? `当前处于游离 HEAD (${sha})` : '当前处于游离 HEAD',
      isLive: true,
      isError: false,
      state: 'detached',
    };
  }
  if (workspace.gitHeadState === 'unborn') {
    return {
      label: '未初始化分支',
      detail: '仓库尚无提交记录',
      isLive: true,
      isError: false,
      state: 'unborn',
    };
  }
  if (workspace.gitHeadState === 'not_git') {
    return {
      label: '非 Git 目录',
      detail: '该目录当前不是有效的 Git 工作树',
      isLive: false,
      isError: true,
      state: 'not_git',
    };
  }
  if (workspace.gitHeadState === 'error') {
    return {
      label: '分支读取失败',
      detail: '无法读取实时 Git HEAD（请检查目录权限或仓库状态）',
      isLive: false,
      isError: true,
      state: 'error',
    };
  }

  const fallback = currentBranch ?? defaultBranch ?? 'main';
  return {
    label: fallback,
    detail: `分支：${fallback}（未实时探测 HEAD）`,
    isLive: currentBranch !== null,
    isError: false,
    state: 'legacy',
  };
}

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
  readonly headInfo: WorkspaceHeadInfo;
}

export function getVocab(workspace: Workspace | null): WorkspaceVocab {
  const isVirtual =
    workspace?.kind === 'virtual' || (workspace !== null && workspace.repoPath === null);
  const isFolder = !isVirtual && workspace?.kind === 'folder';
  const headInfo = resolveWorkspaceHead(workspace);
  const targetBranchLabel =
    workspace?.defaultBranch?.trim() || workspace?.currentBranch?.trim() || 'main';
  const envMeta = headInfo.label;
  const workspaceModeLabel =
    workspace === null
      ? '未选择工作空间'
      : isVirtual
        ? '自由空间（无本地目录）'
        : isFolder
          ? '非 Git 本地目录（支持文档修订对比 / 保留 / 还原）'
          : 'Git 仓库（支持分支隔离工作树与按块审阅合入）';
  const branchBadgeLabel = headInfo.label;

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
    standaloneTargetLabel: isFolder ? '本地目录' : targetBranchLabel,
    envMeta,
    workspaceModeLabel,
    branchBadgeLabel,
    headInfo,
  };
}
