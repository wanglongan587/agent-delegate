import type { ReactElement } from 'react';

export type PresenceMarkState = 'attend' | 'run' | 'done' | 'idle';

const ACTIVE_LABELS: Readonly<Record<'attend' | 'run', string>> = {
  attend: '需要你',
  run: '进行中',
};

export interface PresenceMarkProps {
  readonly state: PresenceMarkState;
  readonly label?: string;
  readonly className?: string;
}

/**
 * Dual-state presence indicator: renders ONLY `attend` (blocking decision) and
 * `run` (active execution pulse). `done` and `idle` return `null` (zero-pixel whitespace).
 */
export function PresenceMark({
  state,
  label,
  className,
}: PresenceMarkProps): ReactElement | null {
  if (state !== 'attend' && state !== 'run') {
    return null;
  }
  const text = label ?? ACTIVE_LABELS[state];
  return (
    <span
      className={`mark mark--${state}${className !== undefined ? ` ${className}` : ''}`}
      title={text}
      aria-label={text}
      role="img"
      data-presence={state}
    />
  );
}
