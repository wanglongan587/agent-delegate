import type { DiffHunkLine } from '@agent-delegate/shared';
import { Fragment, type ReactElement } from 'react';
import { InlineCommentForm } from './InlineCommentForm.js';

export interface ActiveLineCommentTarget {
  readonly lineNo: number;
  readonly lineIndex?: number;
}

export interface UnifiedDiffTableProps {
  readonly filePath: string;
  readonly lines: readonly DiffHunkLine[];
  readonly activeComment: ActiveLineCommentTarget | null;
  readonly onOpenComment: (lineNo: number, lineIndex: number) => void;
  readonly onCancelComment: () => void;
  readonly onSubmitComment: (lineNo: number, comment: string) => void;
}

export function UnifiedDiffTable({
  filePath,
  lines,
  activeComment,
  onOpenComment,
  onCancelComment,
  onSubmitComment,
}: UnifiedDiffTableProps): ReactElement {
  let matchedByLineNo = false;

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
          const targetLineNo = ln.newLineNo ?? ln.oldLineNo;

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
              <tr className={rowClass}>
                <td className="diff-ln">{ln.oldLineNo ?? ''}</td>
                <td className="diff-ln">
                  <span>{ln.newLineNo ?? ''}</span>
                  {targetLineNo !== null ? (
                    <button
                      type="button"
                      className="diff-line-add-btn"
                      aria-label={`添加第 ${targetLineNo} 行批注`}
                      title="悬停添加行批注"
                      onClick={() => onOpenComment(targetLineNo, idx)}
                    >
                      +
                    </button>
                  ) : null}
                </td>
                <td className="diff-sign">{sign}</td>
                <td className="diff-code">{ln.content}</td>
              </tr>
              {isCommentTarget && targetLineNo !== null ? (
                <tr>
                  <td colSpan={4} style={{ padding: 0 }}>
                    <InlineCommentForm
                      filePath={filePath}
                      lineNo={targetLineNo}
                      onCancel={onCancelComment}
                      onSubmit={(comment) => onSubmitComment(targetLineNo, comment)}
                    />
                  </td>
                </tr>
              ) : null}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
