import type { Workspace } from '@agent-delegate/shared';

export interface WorkspaceVocab {
  readonly isOffice: boolean;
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
  readonly keepLabel: string;
  readonly revertLabel: string;
  readonly applyCta: string;
  readonly applyDone: string;
  readonly envMeta: string;
}

export function getVocab(workspace: Workspace | null): WorkspaceVocab {
  const isOffice = workspace?.kind === 'folder';
  const isVirtual = workspace?.kind === 'virtual' || (workspace !== null && workspace.repoPath === null);
  const envMeta =
    workspace === null
      ? '未选择工作空间'
      : isOffice
        ? '本地文档目录 · 原地读写'
        : isVirtual
          ? '自由空间 · 无本地目录'
          : `${workspace.defaultBranch ?? 'main'}`;

  return {
    isOffice,
    isVirtual,
    threadsHeading: isOffice ? '协同对话' : '开发对话',
    reviewRoomHeading: '方案评审室',
    paneTitle: isOffice ? '文档修订对比' : '代码 Diff 审阅',
    splitTabLabel: isOffice ? '修订' : '审阅',
    scopeLastTurn: isOffice ? '本轮修订' : 'Last Turn',
    scopeRolePrefix: isOffice ? '协作者: ' : 'Role: ',
    scopeAllPlan: isOffice ? '全部修订' : 'All Plan',
    scopeWorkingTree: isOffice ? '当前草稿' : 'Working Tree',
    viewUnified: isOffice ? '行内修订' : 'Unified',
    viewSplit: isOffice ? '双栏对照' : 'Split',
    keepLabel: isOffice ? '保留' : 'Keep',
    revertLabel: isOffice ? '还原' : 'Revert',
    applyCta: isOffice ? '确认全部修订' : 'Apply to main',
    applyDone: isOffice ? '已归档修订' : '已合入 main',
    envMeta,
  };
}
