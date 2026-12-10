import type { DiffHunkLine } from '@agent-delegate/shared';
import { Fragment, type ReactElement, useMemo } from 'react';
import { renderHighlightedLine } from '../../lib/syntax-highlight.js';

export interface ReviewDiffLinesProps {
  readonly lines: readonly DiffHunkLine[];
  readonly mode: 'unified' | 'split';
  readonly filePath: string;
}

function sign(kind: DiffHunkLine['kind']): string {
  return kind === 'add' ? '+' : kind === 'remove' ? '−' : ' ';
}

function lineClass(kind: DiffHunkLine['kind']): string {
  return kind === 'add' ? 'diff-line diff-line--add' : kind === 'remove' ? 'diff-line diff-line--del' : 'diff-line';
}

/** 统一视图：每个数据行一行 DOM（渲染完整性断言基准）。代码行 white-space:pre，不折行。 */
function Unified({ lines, filePath }: { lines: readonly DiffHunkLine[]; filePath: string }): ReactElement {
  return (
    <table className="diff-code-table review-diff-table">
      <tbody>
        {lines.map((ln, idx) => (
          <tr key={idx} className={lineClass(ln.kind)} data-line-kind={ln.kind}>
            <td className="diff-ln">{ln.oldLineNo ?? ''}</td>
            <td className="diff-ln">{ln.newLineNo ?? ''}</td>
            <td className="diff-sign">{sign(ln.kind)}</td>
            <td className="diff-code">{renderHighlightedLine(ln.content, filePath, `rv-${idx}`)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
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
      if (item.kind === 'remove') removed.push(item);
      else added.push(item);
      i += 1;
    }
    const pairCount = Math.max(removed.length, added.length);
    for (let k = 0; k < pairCount; k += 1) {
      rows.push({ left: removed[k] ?? null, right: added[k] ?? null });
    }
  }
  return rows;
}

function Split({ lines, filePath }: { lines: readonly DiffHunkLine[]; filePath: string }): ReactElement {
  const rows = useMemo(() => buildSplitRows(lines), [lines]);
  return (
    <div className="review-split-grid">
      {rows.map((row, idx) => (
        <Fragment key={idx}>
          <div className={`review-split-cell review-split-cell--left${row.left?.kind === 'remove' ? ' diff-line--del' : ''}`}>
            <span className="diff-ln">{row.left?.oldLineNo ?? ''}</span>
            <span className="diff-code">{row.left ? renderHighlightedLine(row.left.content, filePath, `sl-${idx}`) : ''}</span>
          </div>
          <div className={`review-split-cell${row.right?.kind === 'add' ? ' diff-line--add' : ''}`}>
            <span className="diff-ln">{row.right?.newLineNo ?? ''}</span>
            <span className="diff-code">{row.right ? renderHighlightedLine(row.right.content, filePath, `sr-${idx}`) : ''}</span>
          </div>
        </Fragment>
      ))}
    </div>
  );
}

export function ReviewDiffLines({ lines, mode, filePath }: ReviewDiffLinesProps): ReactElement {
  return (
    <div className={`review-diff${mode === 'split' ? ' review-diff--split' : ''}`}>
      <div className="review-diff-scroll scroller-xy">
        {mode === 'split' ? <Split lines={lines} filePath={filePath} /> : <Unified lines={lines} filePath={filePath} />}
      </div>
    </div>
  );
}