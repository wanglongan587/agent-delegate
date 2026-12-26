import type { ReactElement } from 'react';

export interface DiffStatBadgeProps {
  readonly additions: number;
  readonly deletions: number;
  readonly fileCount?: number;
  readonly active?: boolean;
  readonly className?: string;
  readonly onClick?: () => void;
}

export function DiffStatBadge({
  additions,
  deletions,
  fileCount,
  active = false,
  className,
  onClick,
}: DiffStatBadgeProps): ReactElement {
  const safeAdd = Math.max(0, Math.trunc(Number.isFinite(additions) ? additions : 0));
  const safeDel = Math.max(0, Math.trunc(Number.isFinite(deletions) ? deletions : 0));
  const safeFiles =
    fileCount !== undefined && Number.isFinite(fileCount)
      ? Math.max(0, Math.trunc(fileCount))
      : undefined;

  const classes = ['ui-diff-stat-badge'];
  if (active) {
    classes.push('is-active');
  }
  if (className) {
    classes.push(className);
  }

  const isZero = safeAdd === 0 && safeDel === 0;
  const labelParts = [`+${safeAdd} -${safeDel}`];
  if (safeFiles !== undefined) {
    labelParts.push(`${safeFiles} ${safeFiles === 1 ? 'file' : 'files'}`);
  }
  const ariaLabel = `变更统计 ${labelParts.join(' · ')}`;

  const inner = (
    <>
      <span className={safeAdd > 0 ? 'ui-diff-stat-badge__add' : 'ui-diff-stat-badge__zero'}>
        +{safeAdd}
      </span>
      <span className={safeDel > 0 ? 'ui-diff-stat-badge__del' : 'ui-diff-stat-badge__zero'}>
        -{safeDel}
      </span>
      {safeFiles !== undefined ? (
        <span className={isZero ? 'ui-diff-stat-badge__zero' : 'ui-diff-stat-badge__files'}>
          · {safeFiles} {safeFiles === 1 ? 'file' : 'files'}
        </span>
      ) : null}
    </>
  );

  if (onClick !== undefined) {
    return (
      <button
        type="button"
        className={classes.join(' ')}
        aria-pressed={active}
        aria-label={ariaLabel}
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }

  return (
    <span className={classes.join(' ')} role="group" aria-label={ariaLabel}>
      {inner}
    </span>
  );
}
