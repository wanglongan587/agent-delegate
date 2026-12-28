import type { DiffHunkLine } from '@agent-delegate/contracts';
import { Fragment, type ReactElement, useMemo } from 'react';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  type SyntaxToken,
  renderTokensForLine,
  tokenizeCodeBlock,
} from '../../../shared/lib/syntax-highlight.js';

interface SplitDiffGridProps {
  readonly lines: readonly DiffHunkLine[];
  readonly filePath?: string;
  readonly totalDiffLines?: number;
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
  lines,
  filePath,
  totalDiffLines,
}: SplitDiffGridProps): ReactElement {
  const rows = useMemo(() => buildSplitRows(lines), [lines]);
  const effectiveTotal = totalDiffLines ?? lines.length;
  const highlightEnabled = filePath !== undefined && effectiveTotal <= MAX_HIGHLIGHT_TOTAL_LINES;

  const rowTokens = useMemo<{
    readonly left: readonly (readonly SyntaxToken[] | undefined)[];
    readonly right: readonly (readonly SyntaxToken[] | undefined)[];
  }>(() => {
    if (!highlightEnabled || filePath === undefined) {
      return { left: [], right: [] };
    }
    const leftLines: string[] = [];
    const leftIdxMap = new Map<number, number>();
    const rightLines: string[] = [];
    const rightIdxMap = new Map<number, number>();

    rows.forEach((row, idx) => {
      if (row.left !== null) {
        leftIdxMap.set(idx, leftLines.length);
        leftLines.push(row.left.content);
      }
      if (row.right !== null) {
        rightIdxMap.set(idx, rightLines.length);
        rightLines.push(row.right.content);
      }
    });

    const leftTokenList = tokenizeCodeBlock(leftLines, filePath, { totalLines: effectiveTotal });
    const rightTokenList = tokenizeCodeBlock(rightLines, filePath, { totalLines: effectiveTotal });

    return {
      left: rows.map((_, idx) => {
        const mapped = leftIdxMap.get(idx);
        return mapped !== undefined ? leftTokenList[mapped] : undefined;
      }),
      right: rows.map((_, idx) => {
        const mapped = rightIdxMap.get(idx);
        return mapped !== undefined ? rightTokenList[mapped] : undefined;
      }),
    };
  }, [rows, filePath, highlightEnabled, effectiveTotal]);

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
                      ? renderTokensForLine(rowTokens.left[idx], row.left.content, `sdl-${idx}`)
                      : row.left.content}
                </span>
              </div>
              <div className={`diff-split-cell${rightCls}`}>
                <span className="diff-ln">{row.right?.newLineNo ?? ''}</span>
                <span className="diff-code">
                  {row.right === null
                    ? ''
                    : highlightEnabled
                      ? renderTokensForLine(rowTokens.right[idx], row.right.content, `sdr-${idx}`)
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
