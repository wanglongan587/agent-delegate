import type { ReactElement } from 'react';

export type PresenceMarkState = 'attend' | 'run' | 'done' | 'idle';

const MARK_LABELS: Readonly<Record<PresenceMarkState, string>> = {
  attend: '需要你',
  run: '进行中',
  done: '已完成',
  idle: '空闲',
};

export interface PresenceMarkProps {
  readonly state: PresenceMarkState;
  readonly label?: string;
  readonly className?: string;
  /** When true, also renders the calm muted dot for `done` / `idle` (Presence v6 tree & headers). */
  readonly showDone?: boolean;
}

/**
 * Presence indicator: by default renders `attend` (blocking decision) and
 * `run` (active execution pulse); when `showDone` is true, also renders the calm
 * muted `done` / `idle` dot matching the Presence v6 prototype.
 */
export function PresenceMark({
  state,
  label,
  className,
  showDone = false,
}: PresenceMarkProps): ReactElement | null {
  if (!showDone && state !== 'attend' && state !== 'run') {
    return null;
  }
  const text = label ?? MARK_LABELS[state];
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
