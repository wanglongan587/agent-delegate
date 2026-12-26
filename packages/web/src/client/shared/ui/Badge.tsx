import type { CSSProperties, ReactElement, ReactNode } from 'react';

export type BadgeVariant = 'default' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps {
  readonly variant?: BadgeVariant;
  /**
   * @deprecated Step 1 compatibility prop for untouched Step 2 components.
   * Decorative adapter blue dots are permanently abolished.
   */
  readonly adapterId?: string;
  readonly className?: string;
  readonly title?: string;
  readonly style?: CSSProperties;
  readonly children?: ReactNode;
}

export function Badge({
  variant = 'default',
  className,
  title,
  style,
  children,
}: BadgeProps): ReactElement {
  const classes = ['ui-badge', 'badge'];
  if (variant !== 'default') {
    classes.push(`ui-badge--${variant}`, `badge-${variant}`);
  }
  if (className) {
    classes.push(className);
  }

  return (
    <span className={classes.join(' ')} title={title} style={style}>
      {children}
    </span>
  );
}
