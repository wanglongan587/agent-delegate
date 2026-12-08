import type { DiffHunkLine } from '@agent-delegate/shared';
import type { ReactElement } from 'react';

export interface UnifiedDiffTableProps {
  readonly lines: readonly DiffHunkLine[];
}

export function UnifiedDiffTable({ lines }: UnifiedDiffTableProps): ReactElement {
  return (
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
              <td className="diff-code">{ln.content}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
