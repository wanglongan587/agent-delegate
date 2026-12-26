import type {
  DiffScope,
  ExecutionPlan,
  PlanDetailResponse,
  ScopedDiffResponse,
  Workspace,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import type { ReactElement } from 'react';
import { toPosixSlashes } from '../../../shared/lib/path-linkifier.js';
import type { WorkspaceVocab } from '../../../shared/lib/vocab.js';
import type { DiffViewMode } from '../../../shared/state/types.js';
import type { MarkdownLocalImageRenderProps } from '../../../shared/ui/MarkdownView.js';
import { WorkspaceMarkdownImage } from '../../../shared/ui/WorkspaceMarkdownImage.js';
import type { WorkbenchTab } from '../model.js';

export function renderWorkspaceMarkdownImage(
  props: MarkdownLocalImageRenderProps,
): ReactElement | null {
  if (!props.workspaceId) {
    return null;
  }
  return (
    <WorkspaceMarkdownImage
      workspaceId={props.workspaceId}
      channelId={props.channelId}
      subtaskId={props.subtaskId}
      runId={props.runId}
      filePath={props.filePath}
      alt={props.alt}
    />
  );
}

export interface FileWorkbenchViewerProps {
  readonly workspace: Workspace | null;
  readonly channelId: string | null;
  readonly vocab: WorkspaceVocab;
  readonly activeTab: WorkbenchTab | null;
  readonly forceEmptyQuickOpen: boolean;
  readonly isCompactSidebar?: boolean;
  readonly onEnterFullReview?: (focusFilePath?: string) => void;
  readonly recentFiles: readonly string[];
  readonly knownFiles: ReadonlySet<string>;
  readonly knownTopLevelDirs: ReadonlySet<string>;
  readonly scopedDiff: ScopedDiffResponse | undefined;
  readonly activeDiffScope: DiffScope;
  readonly activeSubtaskId?: string | null;
  readonly activeSubtaskTitle?: string | null;
  readonly activeSnapshotId?: string | null;
  readonly worktreeSnapshots?: readonly WorktreeSnapshot[];
  readonly diffViewMode: DiffViewMode;
  readonly focusedDiffFilePath: string | null;
  readonly loadingDiff: boolean;
  readonly diffError: string | null;
  readonly hasActivePlan: boolean;
  readonly planDiffNotice: string | null;
  readonly mergeGateReason: string | null;
  readonly onOpenSystemLog: () => void;
  readonly pendingMarkKey: string | null;
  readonly activePlanDetail: PlanDetailResponse | undefined;
  readonly activePlan?: ExecutionPlan | null;
  readonly activePlanId?: string | null;
  readonly availableRoleCodes?: readonly string[];
  readonly rosterRoleNamesByCode?: ReadonlyMap<string, string>;
  readonly revertUndoToast?: {
    readonly filePath: string;
    readonly hunkKey: string;
    readonly label: string;
  } | null;
  readonly isWorktreeChannel: boolean;
  readonly canMergeWorktree: boolean;
  readonly canDiscardWorktree: boolean;
  readonly applyingWorktree: boolean;
  readonly discardingWorktree: boolean;
  readonly mutatingPlan: boolean;
  readonly onChangeDiffScope: (scope: DiffScope) => void;
  readonly onSelectSubtaskFilter?: (subtaskId: string | null) => void;
  readonly onSelectSnapshot?: (snapshotId: string | null) => void;
  readonly onRequestRestoreSnapshot?: (snapshot: WorktreeSnapshot) => void;
  readonly onOpenDiffFile?: (filePath: string) => void;
  readonly onOpenAllChanges?: () => void;
  readonly onFocusOutlineFile?: (filePath: string) => void;
  readonly onReturnToPlanReview?: (focusFilePath?: string) => void;
  readonly onUndoRevertToast?: () => void;
  readonly onDismissRevertToast?: () => void;
  readonly onChangeDiffViewMode: (mode: DiffViewMode) => void;
  readonly onRetryLoadDiff: () => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onRevertHunk?: (filePath: string, hunkKey: string) => void;
  readonly onUndoHunk?: (filePath: string, hunkKey: string) => void;
  readonly onMergeWorktree: () => void;
  readonly onDiscardWorktree: () => void;
  readonly onPauseSubtask: (subtaskId: string) => void;
  readonly onContinueSubtask: (subtaskId: string) => void;
  readonly onOpenFilePath: (rawPath: string, source: 'quick_open' | 'markdown_link') => void;
  readonly onNotify: (
    level: 'info' | 'warning' | 'error' | 'success',
    title: string,
    message: string,
  ) => void;
}

export function normalizePath(p: string): string {
  return toPosixSlashes(p).replace(/^\.\//, '');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof globalThis.navigator !== 'undefined' &&
    globalThis.navigator.clipboard !== undefined &&
    typeof globalThis.navigator.clipboard.writeText === 'function'
  ) {
    return globalThis.navigator.clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  }
  return Promise.resolve(false);
}
