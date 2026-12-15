import type { DiffFileEntry } from '@agent-delegate/shared';
import { ChevronDown, ChevronRight, MessageSquare, RotateCcw, Undo2 } from 'lucide-react';
import { type ReactElement, useState } from 'react';
import {
  type HunkDecisions,
  computeReviewTotals,
  fileDecisionState,
  hunkDecisionState,
} from '../../lib/merge-gate.js';
import type { WorkspaceVocab } from '../../lib/vocab.js';
import type { DiffViewMode } from '../../stores/types.js';
import { Badge, Button } from '../ui/index.js';
import { SplitDiffGrid } from './SplitDiffGrid.js';
import { UnifiedDiffTable } from './UnifiedDiffTable.js';

export interface DiffFilePlanReviewProps {
  readonly decisions: HunkDecisions;
  readonly readOnly: boolean;
  readonly pendingHunkKeys: Readonly<Record<string, boolean>>;
  readonly comments: readonly string[];
  readonly onHunkDecision: (hunkKey: string, decision: 'accepted' | 'rejected' | null) => void;
  readonly onAddComment: (text: string) => void;
}

export interface DiffFileBlockProps {
  readonly entry: DiffFileEntry;
  readonly vocab: WorkspaceVocab;
  readonly viewMode: DiffViewMode;
  readonly isFocused: boolean;
  readonly pendingKey: string | null;
  readonly readOnlyActions?: boolean;
  readonly canWriteWorkspaceDiff?: boolean;
  readonly planReview?: DiffFilePlanReviewProps;
  readonly blockRef?: (el: HTMLDivElement | null) => void;
  readonly onOpenFile?: (filePath: string) => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
  readonly onRevertHunk?: (filePath: string, hunkKey: string) => void;
  readonly onUndoHunk?: (filePath: string, hunkKey: string) => void;
}

const FILE_STATE_LABEL = {
  accepted: '已接受',
  rejected: '已拒绝',
  partial: '部分',
  pending: '未看',
} as const;

function splitPath(fullPath: string): { readonly base: string; readonly dir: string } {
  const clean = fullPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  if (idx === -1) {
    return { base: clean, dir: '' };
  }
  return { base: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

function isValidRealHunkKey(key: string | null | undefined): key is string {
  return typeof key === 'string' && key.trim().length > 0 && key.trim() !== '__file__';
}

export function DiffFileBlock({
  entry,
  vocab,
  viewMode,
  isFocused,
  pendingKey,
  readOnlyActions = false,
  canWriteWorkspaceDiff = true,
  planReview,
  blockRef,
  onOpenFile,
  onRevertFile,
  onUndoFile,
  onRevertHunk,
  onUndoHunk,
}: DiffFileBlockProps): ReactElement {
  const { base, dir } = splitPath(entry.filePath);
  const isFileReverted = entry.fileDecision === 'reverted';
  const fileMutationKey = `${entry.filePath}:__file__`;
  const fileBusy = pendingKey === fileMutationKey;
  const anyWriteBusy = pendingKey !== null;
  const isBinaryFile = entry.isBinary || entry.skippedReason === 'binary';
  const isTruncatedSkip = entry.skippedReason === 'truncated';
  const isTooLargeSkip = entry.skippedReason === 'too_large' || (entry.tooLarge && !isTruncatedSkip);
  const [collapsedHunks, setCollapsedHunks] = useState<Readonly<Record<string, boolean>>>({});
  const [collapsedContextHunks, setCollapsedContextHunks] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [commentDraft, setCommentDraft] = useState('');

  const planFileState =
    planReview !== undefined ? fileDecisionState(entry, planReview.decisions) : null;
  const planFileTotals =
    planReview !== undefined ? computeReviewTotals([entry], planReview.decisions) : null;
  const displayAdd = planFileTotals !== null ? planFileTotals.add : entry.additions;
  const displayDel = planFileTotals !== null ? planFileTotals.del : entry.deletions;

  const chipClass =
    planFileState === 'accepted'
      ? 'chip chip--add'
      : planFileState === 'rejected'
        ? 'chip chip--del'
        : 'chip';

  function handlePlanDecision(hunkKey: string, target: 'accepted' | 'rejected'): void {
    if (planReview === undefined || planReview.readOnly) return;
    if (!isValidRealHunkKey(hunkKey) || planReview.pendingHunkKeys[hunkKey]) return;
    const current = hunkDecisionState(hunkKey, planReview.decisions);
    planReview.onHunkDecision(hunkKey, current === target ? null : target);
  }

  function submitPlanComment(): void {
    if (planReview === undefined || planReview.readOnly) return;
    const trimmed = commentDraft.trim();
    if (trimmed.length === 0) return;
    planReview.onAddComment(trimmed);
    setCommentDraft('');
  }

  return (
    <div
      ref={blockRef}
      data-diff-path={entry.filePath}
      data-path={entry.filePath}
      data-state={planFileState ?? undefined}
      className={`diff-file-block${planReview !== undefined ? ' review-file' : ''}${isFocused ? ' is-focused' : ''}${isFileReverted ? ' is-reverted' : ''}`}
    >
      <div className="diff-file-head">
        <div className="changed-file-path min-w-0" style={{ flex: 1 }} title={entry.filePath}>
          {onOpenFile !== undefined ? (
            <button
              type="button"
              className="diff-file-path-btn"
              title={`在文件标签中打开 ${entry.filePath}`}
              onClick={() => onOpenFile(entry.filePath)}
            >
              {dir ? <span className="file-dirname">{dir}/</span> : null}
              <span className="file-basename">{base}</span>
            </button>
          ) : (
            <>
              {dir ? <span className="file-dirname">{dir}/</span> : null}
              <span className="file-basename">{base}</span>
            </>
          )}
          {entry.status === 'renamed' && entry.oldPath ? (
            <span className="muted mono text-xs truncate">← {entry.oldPath}</span>
          ) : null}
          {isBinaryFile ? <Badge variant="warning">二进制文件</Badge> : null}
          {isTooLargeSkip ? <Badge variant="warning">&gt; 2 MiB 已跳过正文</Badge> : null}
          {isTruncatedSkip ? <Badge variant="warning">已截断</Badge> : null}
        </div>

        <div className="row-xs shrink-0">
          <span className="diff-stat-add">+{displayAdd}</span>
          <span className="diff-stat-del">-{displayDel}</span>

          {planFileState !== null ? (
            <span className={chipClass}>{FILE_STATE_LABEL[planFileState]}</span>
          ) : readOnlyActions ? null : isFileReverted ? (
            <>
              <span className="muted mono text-xs">已{vocab.revertLabel}</span>
              <Button
                size="sm"
                variant="ghost"
                disabled={anyWriteBusy && !fileBusy}
                loading={fileBusy}
                title="撤销整文件还原"
                onClick={() => onUndoFile(entry.filePath)}
              >
                <Undo2 size={14} strokeWidth={1.5} />
                <span>撤销</span>
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              disabled={!canWriteWorkspaceDiff || (anyWriteBusy && !fileBusy)}
              loading={fileBusy}
              title={canWriteWorkspaceDiff ? `整文件${vocab.revertLabel}` : '当前目标不可写'}
              onClick={() => onRevertFile(entry.filePath)}
            >
              <RotateCcw size={14} strokeWidth={1.5} />
              <span>{vocab.revertLabel}</span>
            </Button>
          )}
        </div>
      </div>

      <div className="diff-file-body">
        {entry.hunks.length === 0 ? (
          <div className="diff-skipped-notice">
            {isTruncatedSkip
              ? `变更总输出已超出预算上限，该文件正文已截断，可通过上方文件级「${vocab.revertLabel}」操作。`
              : isTooLargeSkip
                ? `文件超过 2 MiB，已跳过正文对比，可通过上方文件级「${vocab.revertLabel}」操作。`
                : isBinaryFile
                  ? planReview !== undefined
                    ? '二进制文件不支持行级对比。'
                    : `二进制文件不支持行级对比，可通过上方文件级「${vocab.revertLabel}」操作。`
                  : entry.status === 'renamed'
                    ? '文件重命名（内容无行级变更）。'
                    : '无文本行级变更。'}
          </div>
        ) : (
          entry.hunks.map((hunk, hunkIdx) => {
            const rawKey = hunk.hunkKey;
            const hasRealKey = isValidRealHunkKey(rawKey);
            const renderKey = hasRealKey ? rawKey : `missing-key-${hunkIdx}`;
            const isHunkReverted = hunk.decision === 'reverted';
            const isHunkCollapsed = collapsedHunks[renderKey] === true;
            const isContextCollapsed = collapsedContextHunks[renderKey] === true;
            const contextLineCount = hunk.lines.filter((ln) => ln.kind === 'context').length;
            const visibleLines = isContextCollapsed
              ? hunk.lines.filter((ln) => ln.kind !== 'context')
              : hunk.lines;

            const hunkMutationKey = hasRealKey ? `${entry.filePath}:${rawKey}` : '';
            const hunkBusy = hasRealKey && pendingKey === hunkMutationKey;
            const wsHunkDisabled =
              !hasRealKey ||
              isBinaryFile ||
              isTooLargeSkip ||
              isTruncatedSkip ||
              isFileReverted ||
              !canWriteWorkspaceDiff ||
              (anyWriteBusy && !hunkBusy);
            const wsHunkDisabledReason = !hasRealKey
              ? '缺少真实块键，已禁用块级回滚'
              : isBinaryFile
                ? '二进制文件不支持块级回滚'
                : !canWriteWorkspaceDiff
                  ? '当前作用域或目标不可写'
                  : isFileReverted
                    ? '整文件已还原'
                    : undefined;

            const planHunkState =
              planReview !== undefined && hasRealKey
                ? hunkDecisionState(rawKey, planReview.decisions)
                : null;
            const planHunkBusy =
              planReview !== undefined && hasRealKey && planReview.pendingHunkKeys[rawKey] === true;

            return (
              <div
                key={renderKey}
                data-hunk-key={hasRealKey ? rawKey : undefined}
                data-state={planHunkState ?? (isHunkReverted ? 'reverted' : undefined)}
                className={`diff-hunk-block${planReview !== undefined ? ' review-hunk' : ''}${isHunkReverted && !isFileReverted ? ' is-reverted' : ''}`}
              >
                <div className="diff-hunk-bar">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm diff-hunk-toggle min-w-0"
                    aria-expanded={!isHunkCollapsed}
                    title={isHunkCollapsed ? '展开变更块' : '收起变更块'}
                    onClick={() =>
                      setCollapsedHunks((prev) => ({
                        ...prev,
                        [renderKey]: !isHunkCollapsed,
                      }))
                    }
                  >
                    {isHunkCollapsed ? (
                      <ChevronRight size={14} strokeWidth={1.5} />
                    ) : (
                      <ChevronDown size={14} strokeWidth={1.5} />
                    )}
                    <span className="truncate">{hunk.header}</span>
                  </button>

                  <div className="row-xs shrink-0">
                    {!isHunkCollapsed && contextLineCount > 0 ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-expanded={!isContextCollapsed}
                        onClick={() =>
                          setCollapsedContextHunks((prev) => ({
                            ...prev,
                            [renderKey]: !isContextCollapsed,
                          }))
                        }
                      >
                        <span>
                          {isContextCollapsed ? `展开上下文 (${contextLineCount})` : '折叠上下文'}
                        </span>
                      </Button>
                    ) : null}

                    {planReview !== undefined ? (
                      <span className="review-hunk-actions">
                        <button
                          type="button"
                          className={`btn btn-sm${planHunkState === 'accepted' ? ' btn--verify' : ' btn-ghost'}`}
                          data-decision="accepted"
                          disabled={planReview.readOnly || !hasRealKey || planHunkBusy}
                          aria-pressed={planHunkState === 'accepted'}
                          title={!hasRealKey ? '缺少真实块键' : undefined}
                          onClick={() => {
                            if (hasRealKey) handlePlanDecision(rawKey, 'accepted');
                          }}
                        >
                          {planHunkState === 'accepted' ? '已接受' : '接受'}
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm${planHunkState === 'rejected' ? ' btn-danger' : ' btn-ghost'}`}
                          data-decision="rejected"
                          disabled={planReview.readOnly || !hasRealKey || planHunkBusy}
                          aria-pressed={planHunkState === 'rejected'}
                          title={!hasRealKey ? '缺少真实块键' : undefined}
                          onClick={() => {
                            if (hasRealKey) handlePlanDecision(rawKey, 'rejected');
                          }}
                        >
                          {planHunkState === 'rejected' ? '已拒绝' : '拒绝'}
                        </button>
                      </span>
                    ) : readOnlyActions ? null : onRevertHunk !== undefined && onUndoHunk !== undefined ? (
                      isHunkReverted ? (
                        <>
                          <span className="muted mono text-xs">已还原</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            data-act="undo-hunk"
                            disabled={wsHunkDisabled}
                            loading={hunkBusy}
                            title={wsHunkDisabledReason ?? '撤销此块还原'}
                            onClick={() => {
                              if (!wsHunkDisabled && hasRealKey) {
                                onUndoHunk(entry.filePath, rawKey);
                              }
                            }}
                          >
                            <Undo2 size={13} strokeWidth={1.5} />
                            <span>撤销此块</span>
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          data-act="revert-hunk"
                          disabled={wsHunkDisabled}
                          loading={hunkBusy}
                          title={wsHunkDisabledReason ?? '仅还原此变更块'}
                          onClick={() => {
                            if (!wsHunkDisabled && hasRealKey) {
                              onRevertHunk(entry.filePath, rawKey);
                            }
                          }}
                        >
                          <RotateCcw size={13} strokeWidth={1.5} />
                          <span>还原此块</span>
                        </Button>
                      )
                    ) : null}
                  </div>
                </div>

                {isHunkCollapsed ? null : viewMode === 'unified' ? (
                  <UnifiedDiffTable lines={visibleLines} filePath={entry.filePath} />
                ) : (
                  <SplitDiffGrid lines={visibleLines} filePath={entry.filePath} />
                )}
              </div>
            );
          })
        )}

        {planReview !== undefined ? (
          <div className="review-comment">
            {planReview.comments.map((c, idx) => (
              <div className="review-comment-item" key={idx}>
                <MessageSquare size={13} strokeWidth={1.6} aria-hidden="true" />
                <span>{c}</span>
              </div>
            ))}
            <div className="review-comment-row">
              <input
                className="review-comment-input"
                type="text"
                placeholder="对整个文件写一句意见（会作为下一轮 steer 的输入）…"
                aria-label={`评论 ${entry.filePath}`}
                value={commentDraft}
                disabled={planReview.readOnly}
                onChange={(ev) => setCommentDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') {
                    ev.preventDefault();
                    submitPlanComment();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={planReview.readOnly || commentDraft.trim().length === 0}
                onClick={submitPlanComment}
              >
                评论
              </button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
