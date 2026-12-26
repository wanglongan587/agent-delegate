import type { DiffFileEntry, ExecutionPlan } from '@agent-delegate/contracts';
import { Expand, FileText } from 'lucide-react';
import type { MutableRefObject, ReactElement } from 'react';
import { fileDecisionState, type HunkDecisions } from '../../../shared/lib/merge-gate.js';
import { getScrollBehavior } from '../../../shared/lib/motion.js';
import type { WorkspaceVocab } from '../../../shared/lib/vocab.js';
import type { DiffViewMode } from '../../../shared/state/types.js';
import { DiffFileBlock } from '../../diff-review/index.js';
import { normalizePath } from './file-viewer-helpers.js';

interface AllChangesDiffFilesListProps {
  readonly visibleFiles: readonly DiffFileEntry[];
  readonly vocab: WorkspaceVocab;
  readonly diffViewMode: DiffViewMode;
  readonly normalizedFocusedPath: string | null;
  readonly pendingMarkKey: string | null;
  readonly totalDiffLines: number;
  readonly isCompactSidebar: boolean;
  readonly isCompactPlanSidebar: boolean;
  readonly isPlanReviewMode: boolean;
  readonly isReadOnlyDiffScope: boolean;
  readonly canWriteWorkspaceDiff: boolean;
  readonly planReviewReadOnly: boolean;
  readonly channelId: string | null;
  readonly activePlan: ExecutionPlan | null;
  readonly planDelivery: 'pending' | 'merged' | 'dropped';
  readonly activeReviewDecisions: HunkDecisions;
  readonly reviewBindsActivePlan: boolean;
  readonly reviewPendingHunkKeys: Readonly<Record<string, boolean>>;
  readonly reviewCommentsByFile: Readonly<Record<string, readonly string[]>>;
  readonly diffFileRefs: MutableRefObject<Map<string, HTMLDivElement>>;
  readonly onFocusOutlineFile?: (filePath: string) => void;
  readonly onEnterFullReview?: (focusFilePath?: string) => void;
  readonly onOpenDiffFile?: (filePath: string) => void;
  readonly onSetHunkDecision: (hunkKey: string, decision: 'accepted' | 'rejected' | null) => void;
  readonly onAddComment: (filePath: string, text: string) => Promise<void>;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onRevertHunk?: (filePath: string, hunkKey: string) => void;
  readonly onUndoHunk?: (filePath: string, hunkKey: string) => void;
}

export function AllChangesDiffFilesList({
  visibleFiles,
  vocab,
  diffViewMode,
  normalizedFocusedPath,
  pendingMarkKey,
  totalDiffLines,
  isCompactSidebar,
  isCompactPlanSidebar,
  isPlanReviewMode,
  isReadOnlyDiffScope,
  canWriteWorkspaceDiff,
  planReviewReadOnly,
  channelId,
  activePlan,
  planDelivery,
  activeReviewDecisions,
  reviewBindsActivePlan,
  reviewPendingHunkKeys,
  reviewCommentsByFile,
  diffFileRefs,
  onFocusOutlineFile,
  onEnterFullReview,
  onOpenDiffFile,
  onSetHunkDecision,
  onAddComment,
  onRevertFile,
  onUndoFile,
  onRevertHunk,
  onUndoHunk,
}: AllChangesDiffFilesListProps): ReactElement {
  return (
    <div className={isCompactSidebar ? 'v6-ev-compact-list' : 'v6-ev-full-grid'}>
      {!isCompactSidebar && visibleFiles.length > 0 ? (
        <nav className="v6-ev-outline" aria-label="变更文件目录">
          {visibleFiles.map((entry) => {
            const normPath = normalizePath(entry.filePath);
            const basename = entry.filePath.split('/').pop() ?? entry.filePath;
            let fileStatusLabel = '未看';
            let chipMod = '';
            if (isPlanReviewMode && entry.hunks.length > 0) {
              const states: Array<'accepted' | 'rejected' | 'pending'> = entry.hunks.map(
                (h) =>
                  (activeReviewDecisions[h.hunkKey] as 'accepted' | 'rejected' | undefined) ??
                  'pending',
              );
              if (states.every((s) => s === 'accepted')) {
                fileStatusLabel = '接受';
                chipMod = ' chip--add';
              } else if (states.every((s) => s === 'rejected')) {
                fileStatusLabel = '拒绝';
                chipMod = ' chip--del';
              } else if (states.some((s) => s !== 'pending')) {
                fileStatusLabel = '部分';
              }
            }
            return (
              <button
                key={entry.filePath}
                type="button"
                data-act="jump-file"
                data-outline-path={entry.filePath}
                className={`v6-outline-item${normalizedFocusedPath === normPath ? ' is-focused' : ''}`}
                title={entry.filePath}
                onClick={() => {
                  onFocusOutlineFile?.(entry.filePath);
                  const target = diffFileRefs.current.get(normPath);
                  target?.scrollIntoView?.({ block: 'start', behavior: getScrollBehavior() });
                }}
              >
                <FileText
                  size={13}
                  strokeWidth={1.6}
                  className="shrink-0 muted"
                  aria-hidden="true"
                />
                <span className="truncate">{basename}</span>
                {isPlanReviewMode ? (
                  <span className={`chip${chipMod}`}>{fileStatusLabel}</span>
                ) : null}
              </button>
            );
          })}
        </nav>
      ) : null}

      <div className="v6-ev-files-col">
        {visibleFiles.map((entry) => {
          const normPath = normalizePath(entry.filePath);
          const isFocused = normalizedFocusedPath === normPath;
          return (
            <DiffFileBlock
              key={entry.filePath}
              entry={entry}
              vocab={vocab}
              viewMode={diffViewMode}
              isFocused={isFocused}
              pendingKey={pendingMarkKey}
              totalDiffLines={totalDiffLines}
              readOnlyActions={isReadOnlyDiffScope}
              canWriteWorkspaceDiff={canWriteWorkspaceDiff}
              compactSummaryOnly={isCompactSidebar && isPlanReviewMode}
              compactPlanFileState={
                isCompactSidebar && isPlanReviewMode
                  ? fileDecisionState(entry, activeReviewDecisions)
                  : undefined
              }
              planReview={
                isPlanReviewMode && !isCompactSidebar
                  ? {
                      decisions: activeReviewDecisions,
                      readOnly: planReviewReadOnly,
                      canComment: channelId !== null,
                      pendingHunkKeys: reviewBindsActivePlan ? reviewPendingHunkKeys : {},
                      comments: reviewBindsActivePlan
                        ? (reviewCommentsByFile[entry.filePath] ?? [])
                        : [],
                      onHunkDecision: onSetHunkDecision,
                      onAddComment: (text) => onAddComment(entry.filePath, text),
                    }
                  : undefined
              }
              onOpenFile={
                isCompactPlanSidebar && onEnterFullReview !== undefined
                  ? (fp) => onEnterFullReview(fp)
                  : onOpenDiffFile
              }
              blockRef={(el) => {
                if (el !== null) {
                  diffFileRefs.current.set(normPath, el);
                } else {
                  diffFileRefs.current.delete(normPath);
                }
              }}
              onRevertFile={onRevertFile}
              onUndoFile={onUndoFile}
              onRevertHunk={onRevertHunk}
              onUndoHunk={onUndoHunk}
            />
          );
        })}

        {isCompactPlanSidebar && onEnterFullReview !== undefined && visibleFiles.length > 0 ? (
          <div className="v6-compact-review-cta">
            {planDelivery === 'merged' ? (
              <>
                <p className="v6-compact-review-note">
                  这次交付已合入 {activePlan?.targetBranch ?? 'main'}，不再需要审阅。
                </p>
                <button
                  type="button"
                  className="btn v6-ev-full-review-btn"
                  onClick={() => onEnterFullReview()}
                >
                  <Expand size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>查看审阅快照</span>
                </button>
              </>
            ) : planDelivery === 'dropped' ? (
              <>
                <p className="v6-compact-review-note">这次交付已放弃，不再需要审阅。</p>
                <button
                  type="button"
                  className="btn v6-ev-full-review-btn"
                  onClick={() => onEnterFullReview()}
                >
                  <Expand size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>查看审阅快照</span>
                </button>
              </>
            ) : (
              <>
                <p className="v6-compact-review-note">
                  侧栏只做摘要与跳转。逐 hunk 决定必须在「全宽审阅」里做（代码行不折行）。
                </p>
                <button
                  type="button"
                  className="btn btn--verify v6-ev-full-review-btn"
                  onClick={() => onEnterFullReview()}
                >
                  <Expand size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>全宽审阅</span>
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
