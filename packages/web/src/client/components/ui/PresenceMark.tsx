import type { ReactElement } from 'react';
import type { PresenceState } from '../../lib/inbox-kinds.js';

/** 在场标记的可见形态（07 §3.3）：进行中脉冲 / 已完成灰点 / 需要你琥珀缺口 / 空闲空心。 */
export type PresenceMarkState = PresenceState | 'idle';

const LABELS: Readonly<Record<PresenceMarkState, string>> = {
  attend: '需要你',
  run: '进行中',
  done: '已完成',
  idle: '空闲',
};

export interface PresenceMarkProps {
  readonly state: PresenceMarkState;
  /** 读屏/悬停文案；默认用状态词典词。 */
  readonly label?: string;
  readonly className?: string;
}

/**
 * 8px 在场标记（07 §3.3）。只有 `attend` 允许打断你；
 * 脉冲是全产品唯一允许的循环动画，prefers-reduced-motion 下退化为静态。
 */
export function PresenceMark({ state, label, className }: PresenceMarkProps): ReactElement {
  const text = label ?? LABELS[state];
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
