import type { AdapterId } from '@agent-delegate/shared';
import type { CSSProperties, ReactElement, ReactNode } from 'react';

export type BadgeVariant = 'default' | 'success' | 'warning' | 'danger' | 'info' | 'purple';

export interface BadgeProps {
  readonly variant?: BadgeVariant;
  readonly adapterId?: AdapterId;
  readonly className?: string;
  readonly title?: string;
  readonly style?: CSSProperties;
  readonly children?: ReactNode;
}

const ADAPTER_BORDER_COLOR: Readonly<Record<AdapterId, string>> = {
  'claude-code': 'var(--adapter-claude)',
  codex: 'var(--adapter-codex)',
  opencode: 'var(--adapter-opencode)',
  pi: 'var(--adapter-pi)',
};

export function Badge({
  variant = 'default',
  adapterId,
  className,
  title,
  style,
  children,
}: BadgeProps): ReactElement {
  const classes = ['badge'];
  if (variant !== 'default') {
    classes.push(`badge-${variant}`);
  }
  if (className) {
    classes.push(className);
  }

  const mergedStyle: CSSProperties | undefined =
    adapterId !== undefined
      ? {
          borderColor: ADAPTER_BORDER_COLOR[adapterId],
          ...style,
        }
      : style;

  return (
    <span className={classes.join(' ')} title={title} style={mergedStyle}>
      {adapterId !== undefined ? (
        <span
          aria-hidden="true"
          style={{
            width: 6,
            height: 6,
            borderRadius: '9999px',
            background: ADAPTER_BORDER_COLOR[adapterId],
            display: 'inline-block',
          }}
        />
      ) : null}
      {children}
    </span>
  );
}
