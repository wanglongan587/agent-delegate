import type { DiffFileEntry } from '@agent-delegate/shared';
import { MessageSquare } from 'lucide-react';
import { type ReactElement, useState } from 'react';
import { computeReviewTotals, fileDecisionState, hunkDecisionState, type HunkDecisions } from '../../lib/merge-gate.js';
import { ReviewDiffLines } from './ReviewDiffLines.js';

export interface ReviewFileBlockProps {
  readonly file: DiffFileEntry;
  readonly decisions: HunkDecisions;
  readonly viewMode: 'unified' | 'split';
  readonly readOnly: boolean;
  readonly comments: readonly string[];
  readonly onDecision: (hunkKey: string, decision: 'accepted' | 'rejected' | null) => void;
  readonly onComment: (text: string) => void;
}

const FILE_STATE_LABEL = {
  accepted: '已接受',
  rejected: '已拒绝',
  partial: '部分',
  pending: '未看',
} as const;

export function ReviewFileBlock({
  file,
  decisions,
  viewMode,
  readOnly,
  comments,
  onDecision,
  onComment,
}: ReviewFileBlockProps): ReactElement {
  const [commentDraft, setCommentDraft] = useState('');
  const fileState = fileDecisionState(file, decisions);
  // P2-3：文件行计数与头部总计同源（只统计未拒绝 hunk，相加===总计）。
  const fileTotals = computeReviewTotals([file], decisions);
  const chipClass =
    fileState === 'accepted' ? 'chip chip--add' : fileState === 'rejected' ? 'chip chip--del' : 'chip';

  function handleDecision(hunkKey: string, target: 'accepted' | 'rejected'): void {
    if (readOnly) return;
    const current = hunkDecisionState(hunkKey, decisions);
    onDecision(hunkKey, current === target ? null : target);
  }

  function submitComment(): void {
    const trimmed = commentDraft.trim();
    if (trimmed.length === 0) return;
    onComment(trimmed);
    setCommentDraft('');
  }

  return (
    <div className="review-file" data-path={file.filePath} data-state={fileState}>
      <div className="review-file-head">
        <span className="review-file-path mono" title={file.filePath}>{file.filePath}</span>
        <span className="diff-stat-add">+{fileTotals.add}</span>
        <span className="diff-stat-del">-{fileTotals.del}</span>
        <span className={chipClass}>{FILE_STATE_LABEL[fileState]}</span>
      </div>

      {file.hunks.length === 0 ? (
        <div className="review-hunk-empty muted">
          {file.isBinary ? '二进制文件不支持行级对比。' : '无文本行级变更。'}
        </div>
      ) : (
        file.hunks.map((hunk) => {
          const state = hunkDecisionState(hunk.hunkKey, decisions);
          return (
            <div className="review-hunk" key={hunk.hunkKey} data-hunk-key={hunk.hunkKey} data-state={state}>
              <div className="review-hunk-bar">
                <span className="review-hunk-header mono">{hunk.header}</span>
                <span className="review-hunk-actions">
                  <button
                    type="button"
                    className={`btn btn-sm${state === 'accepted' ? ' btn--verify' : ''}`}
                    data-decision="accepted"
                    disabled={readOnly}
                    aria-pressed={state === 'accepted'}
                    onClick={() => handleDecision(hunk.hunkKey, 'accepted')}
                  >
                    {state === 'accepted' ? '已接受' : '接受'}
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm${state === 'rejected' ? ' btn-danger' : ' btn-ghost'}`}
                    data-decision="rejected"
                    disabled={readOnly}
                    aria-pressed={state === 'rejected'}
                    onClick={() => handleDecision(hunk.hunkKey, 'rejected')}
                  >
                    {state === 'rejected' ? '已拒绝' : '拒绝'}
                  </button>
                </span>
              </div>
              <ReviewDiffLines lines={hunk.lines} mode={viewMode} filePath={file.filePath} />
            </div>
          );
        })
      )}

      <div className="review-comment">
        {comments.map((c, idx) => (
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
            aria-label={`评论 ${file.filePath}`}
            value={commentDraft}
            disabled={readOnly}
            onChange={(e) => setCommentDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                submitComment();
              }
            }}
          />
          <button type="button" className="btn btn-sm" disabled={readOnly || commentDraft.trim().length === 0} onClick={submitComment}>
            评论
          </button>
        </div>
      </div>
    </div>
  );
}