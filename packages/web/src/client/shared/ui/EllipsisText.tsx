import type { ReactElement } from 'react';

export type EllipsisTone = 'primary' | 'secondary' | 'muted';
export type EllipsisTruncateMode = 'end' | 'middle';

export interface EllipsisTextProps {
  readonly text: string;
  readonly mono?: boolean;
  readonly tone?: EllipsisTone;
  readonly truncate?: EllipsisTruncateMode;
  readonly maxChars?: number;
  readonly className?: string;
}

export function formatMiddleEllipsis(raw: string, maxChars: number): string {
  if (maxChars === Number.POSITIVE_INFINITY) {
    return raw;
  }
  const limit = Number.isFinite(maxChars) ? Math.max(8, Math.trunc(maxChars)) : 42;
  const chars = Array.from(raw);
  if (chars.length <= limit) {
    return raw;
  }

  let searchEnd = chars.length - 1;
  while (searchEnd > 0 && (chars[searchEnd] === '/' || chars[searchEnd] === '\\')) {
    searchEnd -= 1;
  }
  let slashIdx = -1;
  for (let i = searchEnd; i >= 0; i -= 1) {
    if (chars[i] === '/' || chars[i] === '\\') {
      slashIdx = i;
      break;
    }
  }

  if (slashIdx > 0 && chars.length - slashIdx < limit - 4) {
    const tailChars = chars.slice(slashIdx);
    const headLen = Math.max(3, limit - tailChars.length - 1);
    return `${chars.slice(0, headLen).join('')}…${tailChars.join('')}`;
  }
  const tailLen = Math.floor((limit - 1) / 2);
  const headLen = limit - 1 - tailLen;
  return `${chars.slice(0, headLen).join('')}…${chars.slice(chars.length - tailLen).join('')}`;
}

function splitMiddleSegments(raw: string): { readonly head: string; readonly tail: string } | null {
  const chars = Array.from(raw);
  if (chars.length <= 12) {
    return null;
  }
  let searchEnd = chars.length - 1;
  while (searchEnd > 0 && (chars[searchEnd] === '/' || chars[searchEnd] === '\\')) {
    searchEnd -= 1;
  }
  let slashIdx = -1;
  for (let i = searchEnd; i > 0; i -= 1) {
    if (chars[i] === '/' || chars[i] === '\\') {
      slashIdx = i;
      break;
    }
  }
  if (slashIdx >= 3 && chars.length - slashIdx >= 3) {
    return {
      head: chars.slice(0, slashIdx).join(''),
      tail: chars.slice(slashIdx).join(''),
    };
  }
  const tailLen = Math.max(4, Math.floor(chars.length * 0.42));
  const headLen = chars.length - tailLen;
  if (headLen < 4) {
    return null;
  }
  return {
    head: chars.slice(0, headLen).join(''),
    tail: chars.slice(headLen).join(''),
  };
}

export function EllipsisText({
  text,
  mono = false,
  tone = 'primary',
  truncate = 'end',
  maxChars,
  className,
}: EllipsisTextProps): ReactElement {
  const classes = ['ui-ellipsis', `ui-ellipsis--${tone}`];
  if (mono) {
    classes.push('ui-ellipsis--mono');
  }
  const dynamicSegments =
    truncate === 'middle' && maxChars === undefined ? splitMiddleSegments(text) : null;
  if (dynamicSegments !== null) {
    classes.push('ui-ellipsis--middle');
  }
  if (className) {
    classes.push(className);
  }

  if (dynamicSegments !== null) {
    return (
      <span
        className={classes.join(' ')}
        title={text.length > 0 ? text : undefined}
      >
        <span className="ui-ellipsis__head">{dynamicSegments.head}</span>
        <span className="ui-ellipsis__tail">{dynamicSegments.tail}</span>
      </span>
    );
  }

  const display =
    truncate === 'middle' ? formatMiddleEllipsis(text, maxChars ?? 42) : text;

  return (
    <span
      className={classes.join(' ')}
      title={text.length > 0 ? text : undefined}
    >
      {display}
    </span>
  );
}
