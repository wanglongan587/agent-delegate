import type { DiffHunkLine } from '@agent-delegate/contracts';
import { type ReactElement, useMemo } from 'react';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  type SyntaxToken,
  renderTokensForLine,
  tokenizeCodeBlock,
} from '../../../shared/lib/syntax-highlight.js';

interface UnifiedDiffTableProps {
  readonly lines: readonly DiffHunkLine[];
  readonly filePath?: string;
  readonly totalDiffLines?: number;
}

export function UnifiedDiffTable({
  lines,
  filePath,
  totalDiffLines,
}: UnifiedDiffTableProps): ReactElement {
  const effectiveTotal = totalDiffLines ?? lines.length;
  const highlightEnabled = filePath !== undefined && effectiveTotal <= MAX_HIGHLIGHT_TOTAL_LINES;

  const tokensByLine = useMemo<readonly (readonly SyntaxToken[] | undefined)[]>(() => {
    if (!highlightEnabled || filePath === undefined) {
      return [];
    }
    const oldLines: string[] = [];
    const oldIdxMap = new Map<number, number>();
    const newLines: string[] = [];
    const newIdxMap = new Map<number, number>();

    lines.forEach((ln, idx) => {
      if (ln.kind !== 'add') {
        oldIdxMap.set(idx, oldLines.length);
        oldLines.push(ln.content);
      }
      if (ln.kind !== 'remove') {
        newIdxMap.set(idx, newLines.length);
        newLines.push(ln.content);
      }
    });

    const oldTokens = tokenizeCodeBlock(oldLines, filePath, { totalLines: effectiveTotal });
    const newTokens = tokenizeCodeBlock(newLines, filePath, { totalLines: effectiveTotal });

    return lines.map((ln, idx) => {
      if (ln.kind === 'remove') {
        const mapped = oldIdxMap.get(idx);
        return mapped !== undefined ? oldTokens[mapped] : undefined;
      }
      const mapped = newIdxMap.get(idx);
      return mapped !== undefined ? newTokens[mapped] : undefined;
    });
  }, [lines, filePath, highlightEnabled, effectiveTotal]);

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
                    ? renderTokensForLine(tokensByLine[idx], ln.content, `ud-${idx}`)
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
