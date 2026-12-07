import { type FormEvent, type ReactElement, useState } from 'react';
import { Button } from '../ui/index.js';

export interface InlineCommentFormProps {
  readonly filePath: string;
  readonly lineNo: number;
  readonly onSubmit: (comment: string) => void;
  readonly onCancel: () => void;
}

function getBasename(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/');
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

export function InlineCommentForm({
  filePath,
  lineNo,
  onSubmit,
  onCancel,
}: InlineCommentFormProps): ReactElement {
  const [comment, setComment] = useState('');
  const basename = getBasename(filePath);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = comment.trim();
    if (trimmed.length === 0) {
      return;
    }
    onSubmit(trimmed);
    setComment('');
  }

  return (
    <form className="diff-inline-comment" onSubmit={handleSubmit}>
      <div className="flex-between">
        <span className="mono" style={{ fontSize: 'var(--fs-code)' }}>
          批注锚点 {basename}:L{lineNo}
        </span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
      </div>
      <input
        id="inline-comment-input"
        type="text"
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
        placeholder="输入修改意见，确认后自动填入底部输入框…"
        autoFocus
      />
      <div className="flex-row" style={{ justifyContent: 'flex-end' }}>
        <Button type="submit" size="sm" variant="primary" disabled={comment.trim().length === 0}>
          添加至返工输入框
        </Button>
      </div>
    </form>
  );
}
