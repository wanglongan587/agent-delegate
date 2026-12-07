import type { DiffHunkLine } from '@agent-delegate/shared';
import { Fragment, type ReactElement, useMemo } from 'react';
import { InlineCommentForm } from './InlineCommentForm.js';
import type { ActiveLineCommentTarget } from './UnifiedDiffTable.js';

export interface SplitDiffGridProps {
  readonly filePath: string;
  readonly lines: readonly DiffHunkLine[];
  readonly activeComment: ActiveLineCommentTarget | null;
  readonly onOpenComment: (lineNo: number, lineIndex: number) => void;
  readonly onCancelComment: () => void;
  readonly onSubmitComment: (lineNo: number, comment: string) => void;
}

interface SplitRow {
  readonly left: DiffHunkLine | null;
  readonly right: DiffHunkLine | null;
}

function buildSplitRows(lines: readonly DiffHunkLine[]): readonly SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const cur = lines[i]!;
    if (cur.kind === 'context') {
      rows.push({ left: cur, right: cur });
      i += 1;
      continue;
    }

    const removed: DiffHunkLine[] = [];
    const added: DiffHunkLine[] = [];
    while (i < lines.length && lines[i]!.kind !== 'context') {
      const item = lines[i]!;
      if (item.kind === 'remove') {
        removed.push(item);
      } else {
        added.push(item);
      }
      i += 1;
    }

    const pairCount = Math.max(removed.length, added.length);
    for (let k = 0; k < pairCount; k += 1) {
      rows.push({
        left: removed[k] ?? null,
        right: added[k] ?? null,
      });
    }
  }

  return rows;
}

export function SplitDiffGrid({
  filePath,
  lines,
  activeComment,
  onOpenComment,
  onCancelComment,
  onSubmitComment,
}: SplitDiffGridProps): ReactElement {
  const rows = useMemo(() => buildSplitRows(lines), [lines]);
  let matchedByLineNo = false;

  return (
    <div className="diff-split-grid">
      {rows.map((row, idx) => {
        const leftCls = row.left?.kind === 'remove' ? ' diff-line--del' : '';
        const rightCls = row.right?.kind === 'add' ? ' diff-line--add' : '';
        const targetLineNo = row.right?.newLineNo ?? row.left?.oldLineNo ?? null;

        let isCommentTarget = false;
        if (activeComment !== null && targetLineNo !== null) {
          if (activeComment.lineIndex !== undefined) {
            isCommentTarget =
              idx === activeComment.lineIndex && targetLineNo === activeComment.lineNo;
          } else if (!matchedByLineNo && targetLineNo === activeComment.lineNo) {
            matchedByLineNo = true;
            isCommentTarget = true;
          }
        }

        return (
          <Fragment key={idx}>
            <div className={`diff-split-cell diff-split-cell--left${leftCls}`}>
              <span className="diff-ln">{row.left?.oldLineNo ?? ''}</span>
              <span className="diff-code">{row.left?.content ?? ''}</span>
            </div>
            <div className={`diff-split-cell${rightCls}`}>
              <span className="diff-ln">
                <span>{row.right?.newLineNo ?? ''}</span>
                {targetLineNo !== null ? (
                  <button
                    type="button"
                    className="diff-line-add-btn"
                    aria-label={`添加第 ${targetLineNo} 行批注`}
                    title="添加行批注"
                    onClick={() => onOpenComment(targetLineNo, idx)}
                  >
                    +
                  </button>
                ) : null}
              </span>
              <span className="diff-code">{row.right?.content ?? ''}</span>
            </div>
            {isCommentTarget && targetLineNo !== null ? (
              <div style={{ gridColumn: '1 / -1' }}>
                <InlineCommentForm
                  filePath={filePath}
                  lineNo={targetLineNo}
                  onCancel={onCancelComment}
                  onSubmit={(comment) => onSubmitComment(targetLineNo, comment)}
                />
              </div>
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
