import type { DiffHunkLine } from '@agent-delegate/shared';
import type { ReactElement } from 'react';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  renderHighlightedLine,
} from '../../lib/syntax-highlight.js';

export interface UnifiedDiffTableProps {
  readonly lines: readonly DiffHunkLine[];
  readonly filePath?: string;
}

export function UnifiedDiffTable({ lines, filePath }: UnifiedDiffTableProps): ReactElement {
  const highlightEnabled = filePath !== undefined && lines.length <= MAX_HIGHLIGHT_TOTAL_LINES;
  return (
    <div className="diff-code-scroll">
      <table className="diff-code-table">
        <tbody>
          {lines.map((ln, idx) => {
            const rowClass =
              ln.kind === 'add'
                ? 'diff-line diff-line--add'
                : ln.kind === 'remove'
                  ? 'diff-line diff-line--del'
                  : 'diff-line';
            const sign = ln.kind === 'add' ? '+' : ln.kind === 'remove' ? '-' : ' ';

            return (
              <tr key={idx} className={rowClass}>
                <td className="diff-ln">{ln.oldLineNo ?? ''}</td>
                <td className="diff-ln">{ln.newLineNo ?? ''}</td>
                <td className="diff-sign">{sign}</td>
                <td className="diff-code">
                  {highlightEnabled
                    ? renderHighlightedLine(ln.content, filePath, `ud-${idx}`)
                    : ln.content}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
