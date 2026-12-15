import type { DiffHunkLine } from '@agent-delegate/shared';
import { Fragment, type ReactElement, useMemo } from 'react';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderHighlightedLine,
} from '../../lib/syntax-highlight.js';

export interface SplitDiffGridProps {
  readonly lines: readonly DiffHunkLine[];
  readonly filePath?: string;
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

export function SplitDiffGrid({ lines, filePath }: SplitDiffGridProps): ReactElement {
  const rows = useMemo(() => buildSplitRows(lines), [lines]);
  const highlightEnabled = filePath !== undefined && lines.length <= MAX_HIGHLIGHT_TOTAL_LINES;

  return (
    <div className="diff-code-scroll">
      <div className="diff-split-grid">
        {rows.map((row, idx) => {
          const leftCls = row.left?.kind === 'remove' ? ' diff-line--del' : '';
          const rightCls = row.right?.kind === 'add' ? ' diff-line--add' : '';

          return (
            <Fragment key={idx}>
              <div className={`diff-split-cell diff-split-cell--left${leftCls}`}>
                <span className="diff-ln">{row.left?.oldLineNo ?? ''}</span>
                <span className="diff-code">
                  {row.left === null
                    ? ''
                    : highlightEnabled
                      ? renderHighlightedLine(row.left.content, filePath, `sdl-${idx}`)
                      : row.left.content}
                </span>
              </div>
              <div className={`diff-split-cell${rightCls}`}>
                <span className="diff-ln">{row.right?.newLineNo ?? ''}</span>
                <span className="diff-code">
                  {row.right === null
                    ? ''
                    : highlightEnabled
                      ? renderHighlightedLine(row.right.content, filePath, `sdr-${idx}`)
                      : row.right.content}
                </span>
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
