import type { ButtonHTMLAttributes, ReactElement, ReactNode } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'default';
export type ButtonSize = 'md' | 'sm';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  readonly variant?: ButtonVariant;
  readonly size?: ButtonSize;
  readonly loading?: boolean;
  readonly children?: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  disabled,
  type = 'button',
  className,
  children,
  ...rest
}: ButtonProps): ReactElement {
  const canonical = variant === 'default' ? 'secondary' : variant;
  const classes = ['ui-btn', `ui-btn--${canonical}`, 'btn'];

  if (size === 'sm') {
    classes.push('ui-btn--sm', 'btn-sm');
  }
  if (canonical === 'primary') {
    classes.push('btn-primary');
  } else if (canonical === 'danger') {
    classes.push('btn-danger');
  } else if (canonical === 'ghost') {
    classes.push('btn-ghost');
  }
  if (className) {
    classes.push(className);
  }

  return (
    <button
      type={type}
      className={classes.join(' ')}
      disabled={Boolean(disabled) || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {children}
    </button>
  );
}
