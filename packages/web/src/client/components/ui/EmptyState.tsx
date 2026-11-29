import type { ReactElement, ReactNode } from 'react';

export interface EmptyStateProps {
  readonly icon?: ReactNode;
  readonly title: string;
  readonly description?: string;
  readonly action?: ReactNode;
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: EmptyStateProps): ReactElement {
  return (
    <div
      className="empty-state"
      style={{
        margin: 'auto',
        maxWidth: 420,
        padding: 'var(--space-6)',
        border: '1px dashed var(--border-default)',
        borderRadius: 'var(--radius-lg)',
        background: 'var(--bg-surface)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 'var(--space-2)',
      }}
    >
      {icon !== undefined ? (
        <div style={{ color: 'var(--text-muted)', display: 'flex' }}>{icon}</div>
      ) : null}
      <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>{title}</div>
      {description ? (
        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{description}</div>
      ) : null}
      {action !== undefined ? <div style={{ marginTop: 6 }}>{action}</div> : null}
    </div>
  );
}
