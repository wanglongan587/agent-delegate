import { FileText } from 'lucide-react';
import type { ReactElement } from 'react';

export interface ChangedFileItem {
  readonly path: string;
  readonly status:
    | 'added'
    | 'modified'
    | 'deleted'
    | 'renamed'
    | 'copied'
    | 'untracked'
    | 'unknown';
  readonly added: number;
  readonly removed: number;
  readonly roleCode?: string;
  readonly fileDecision?: 'kept' | 'reverted' | null;
  readonly isBinary?: boolean;
  readonly tooLarge?: boolean;
}

export interface ChangedFilesStripProps {
  readonly files: readonly ChangedFileItem[];
  readonly focusedPath?: string | null;
  readonly onSelectFile: (filePath: string) => void;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function ChangedFilesStrip({
  files,
  focusedPath = null,
  onSelectFile,
}: ChangedFilesStripProps): ReactElement | null {
  if (files.length === 0) {
    return null;
  }

  const normalizedFocused = focusedPath !== null ? normalizePath(focusedPath) : null;

  return (
    <section className="v6-inline-filecards" aria-label="已变更文件列表">
      {files.map((file) => {
        const isFocused =
          normalizedFocused !== null && normalizedFocused === normalizePath(file.path);
        const isReverted = file.fileDecision === 'reverted';
        const added = Number.isFinite(file.added) ? file.added : 0;
        const removed = Number.isFinite(file.removed) ? file.removed : 0;
        return (
          <button
            key={file.path}
            type="button"
            className={`changed-file-row v6-filecard${isFocused ? ' is-focused' : ''}`}
            style={isReverted ? { opacity: 0.55 } : undefined}
            onClick={() => onSelectFile(file.path)}
          >
            <FileText size={15} strokeWidth={1.6} className="v6-filecard-ic shrink-0" aria-hidden="true" />
            <span className="v6-filecard-path mono truncate">{file.path}</span>
            <span className="v6-filecard-diff mono shrink-0">
              <span className="diff-stat-add">+{added}</span>{' '}
              <span className="diff-stat-del">−{removed}</span>
            </span>
            {isReverted ? <span className="muted mono text-xs">已还原</span> : null}
            <span className="v6-filecard-action shrink-0">审阅</span>
          </button>
        );
      })}
    </section>
  );
}
