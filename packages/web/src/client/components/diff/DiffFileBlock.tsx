import type { DiffFileEntry } from '@agent-delegate/shared';
import { ChevronDown, ChevronRight, RotateCcw, Undo2 } from 'lucide-react';
import { type ReactElement, useState } from 'react';
import type { WorkspaceVocab } from '../../lib/vocab.js';
import type { DiffViewMode } from '../../stores/types.js';
import { Badge, Button } from '../ui/index.js';
import { SplitDiffGrid } from './SplitDiffGrid.js';
import { UnifiedDiffTable } from './UnifiedDiffTable.js';

export interface DiffFileBlockProps {
  readonly entry: DiffFileEntry;
  readonly vocab: WorkspaceVocab;
  readonly viewMode: DiffViewMode;
  readonly isFocused: boolean;
  readonly pendingKey: string | null;
  readonly blockRef?: (el: HTMLDivElement | null) => void;
  readonly onRevertFile: (filePath: string) => void;
  readonly onUndoFile: (filePath: string) => void;
}

function splitPath(fullPath: string): { readonly base: string; readonly dir: string } {
  const clean = fullPath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  if (idx === -1) {
    return { base: clean, dir: '' };
  }
  return { base: clean.slice(idx + 1), dir: clean.slice(0, idx) };
}

export function DiffFileBlock({
  entry,
  vocab,
  viewMode,
  isFocused,
  pendingKey,
  blockRef,
  onRevertFile,
  onUndoFile,
}: DiffFileBlockProps): ReactElement {
  const { base, dir } = splitPath(entry.filePath);
  const isFileReverted = entry.fileDecision === 'reverted';
  const fileMutationKey = `${entry.filePath}:__file__`;
  const fileBusy = pendingKey === fileMutationKey;
  const isTruncatedSkip = entry.skippedReason === 'truncated';
  const isTooLargeSkip = entry.skippedReason === 'too_large' || (entry.tooLarge && !isTruncatedSkip);
  const [collapsedHunks, setCollapsedHunks] = useState<Readonly<Record<string, boolean>>>({});
  const [collapsedContextHunks, setCollapsedContextHunks] = useState<
    Readonly<Record<string, boolean>>
  >({});

  return (
    <div
      ref={blockRef}
      data-diff-path={entry.filePath}
      className={`diff-file-block${isFocused ? ' is-focused' : ''}${isFileReverted ? ' is-reverted' : ''}`}
    >
      <div className="diff-file-head">
        <div className="changed-file-path min-w-0" style={{ flex: 1 }} title={entry.filePath}>
          <span className="file-basename">{base}</span>
          {dir ? <span className="file-dirname">{dir}</span> : null}
          {entry.status === 'renamed' && entry.oldPath ? (
            <span className="muted mono text-xs truncate">← {entry.oldPath}</span>
          ) : null}
          {entry.isBinary || entry.skippedReason === 'binary' ? (
            <Badge variant="warning">二进制文件</Badge>
          ) : null}
          {isTooLargeSkip ? <Badge variant="warning">&gt; 2 MiB 已跳过正文</Badge> : null}
          {isTruncatedSkip ? <Badge variant="warning">已截断</Badge> : null}
        </div>

        <div className="row-xs shrink-0">
          <span className="diff-stat-add">+{entry.additions}</span>
          <span className="diff-stat-del">-{entry.deletions}</span>

          {isFileReverted ? (
            <>
              <span className="muted mono text-xs">已{vocab.revertLabel}</span>
              <Button
                size="sm"
                variant="ghost"
                loading={fileBusy}
                title="撤销还原"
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
              loading={fileBusy}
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
                : entry.isBinary || entry.skippedReason === 'binary'
                  ? `二进制文件不支持行级对比，可通过上方文件级「${vocab.revertLabel}」操作。`
                  : entry.status === 'renamed'
                    ? '文件重命名（内容无行级变更）。'
                    : '无文本行级变更。'}
          </div>
        ) : (
          entry.hunks.map((hunk) => {
            const isHunkReverted = hunk.decision === 'reverted';
            const isHunkCollapsed = collapsedHunks[hunk.hunkKey] === true;
            const isContextCollapsed = collapsedContextHunks[hunk.hunkKey] === true;
            const contextLineCount = hunk.lines.filter((ln) => ln.kind === 'context').length;
            const visibleLines = isContextCollapsed
              ? hunk.lines.filter((ln) => ln.kind !== 'context')
              : hunk.lines;

            return (
              <div
                key={hunk.hunkKey}
                className={`diff-hunk-block${isHunkReverted && !isFileReverted ? ' is-reverted' : ''}`}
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
                        [hunk.hunkKey]: !isHunkCollapsed,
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
                  {!isHunkCollapsed && contextLineCount > 0 ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-expanded={!isContextCollapsed}
                      onClick={() =>
                        setCollapsedContextHunks((prev) => ({
                          ...prev,
                          [hunk.hunkKey]: !isContextCollapsed,
                        }))
                      }
                    >
                      <span>
                        {isContextCollapsed ? `展开上下文 (${contextLineCount})` : '折叠上下文'}
                      </span>
                    </Button>
                  ) : null}
                </div>

                {isHunkCollapsed ? null : viewMode === 'unified' ? (
                  <UnifiedDiffTable lines={visibleLines} />
                ) : (
                  <SplitDiffGrid lines={visibleLines} />
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
