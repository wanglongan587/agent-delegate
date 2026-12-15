import type { HTMLAttributes, ReactElement, ReactNode } from 'react';

export type SurfaceElevation = 'canvas' | 'sidebar' | 'surface' | 'overlay';
export type SurfaceRadius = 'none' | '2xs' | 'xs' | 'sm' | 'md' | 'lg';
export type SurfaceTag =
  | 'div'
  | 'section'
  | 'aside'
  | 'article'
  | 'header'
  | 'main'
  | 'nav'
  | 'footer';

export interface SurfaceProps extends HTMLAttributes<HTMLElement> {
  readonly elevation: SurfaceElevation;
  readonly bordered?: boolean;
  readonly emphasisBorder?: boolean;
  readonly radius?: SurfaceRadius;
  readonly as?: SurfaceTag;
  readonly children?: ReactNode;
}

export function Surface({
  elevation,
  bordered = false,
  emphasisBorder = false,
  radius = 'none',
  as: Tag = 'div',
  className,
  children,
  ...rest
}: SurfaceProps): ReactElement {
  const classes = [
    'ui-surface',
    `ui-surface--${elevation}`,
    `ui-surface--r-${radius}`,
  ];
  if (emphasisBorder) {
    classes.push('ui-surface--emphasis-border');
  } else if (bordered) {
    classes.push('ui-surface--bordered');
  }
  if (className) {
    classes.push(className);
  }

  return (
    <Tag
      className={classes.join(' ')}
      data-elevation={elevation}
      {...rest}
    >
      {children}
    </Tag>
  );
}
