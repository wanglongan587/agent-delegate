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

  return (
    <span
      className={classes.join(' ')}
      data-adapter={adapterId}
      title={title}
      style={style}
    >
      {adapterId !== undefined ? <span aria-hidden="true" className="badge-dot" /> : null}
      {children}
    </span>
  );
}
