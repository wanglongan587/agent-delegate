import { type KeyboardEvent, type ReactElement, useRef } from 'react';

export interface SegmentedTabItem<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly count?: number;
  readonly disabled?: boolean;
}

export interface SegmentedTabsProps<T extends string = string> {
  readonly value: T;
  readonly items: readonly SegmentedTabItem<T>[];
  readonly size?: 'sm' | 'md';
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onChange: (value: T) => void;
}

function findNextEnabledTab<T extends string>(
  items: readonly SegmentedTabItem<T>[],
  startIndex: number,
  step: 1 | -1,
): number {
  const len = items.length;
  if (len === 0) {
    return -1;
  }
  const base = startIndex < 0 || startIndex >= len ? (step === 1 ? -1 : len) : startIndex;
  for (let offset = 1; offset <= len; offset += 1) {
    const idx = (((base + offset * step) % len) + len) % len;
    const item = items[idx];
    if (item !== undefined && !item.disabled) {
      return idx;
    }
  }
  return -1;
}

function findEdgeEnabledTab<T extends string>(
  items: readonly SegmentedTabItem<T>[],
  edge: 'first' | 'last',
): number {
  if (edge === 'first') {
    return items.findIndex((it) => !it.disabled);
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!items[i]?.disabled) {
      return i;
    }
  }
  return -1;
}

export function SegmentedTabs<T extends string = string>({
  value,
  items,
  size = 'md',
  ariaLabel,
  className,
  onChange,
}: SegmentedTabsProps<T>): ReactElement {
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const classes = ['ui-segmented'];
  if (size === 'sm') {
    classes.push('ui-segmented--sm');
  }
  if (className) {
    classes.push(className);
  }

  function focusAndSelect(nextIndex: number): void {
    if (nextIndex < 0) {
      return;
    }
    const item = items[nextIndex];
    if (item === undefined || item.disabled) {
      return;
    }
    tabRefs.current[nextIndex]?.focus();
    if (item.value !== value) {
      onChange(item.value);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    if (items.length === 0) {
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      focusAndSelect(findNextEnabledTab(items, index, 1));
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      focusAndSelect(findNextEnabledTab(items, index, -1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusAndSelect(findEdgeEnabledTab(items, 'first'));
    } else if (event.key === 'End') {
      event.preventDefault();
      focusAndSelect(findEdgeEnabledTab(items, 'last'));
    }
  }

  const selectedIndex = items.findIndex((item) => item.value === value && !item.disabled);
  const focusableIndex =
    selectedIndex >= 0 ? selectedIndex : findEdgeEnabledTab(items, 'first');

  return (
    <div className={classes.join(' ')} role="tablist" aria-label={ariaLabel}>
      {items.map((item, idx) => {
        const selected = item.value === value;
        const safeCount =
          item.count !== undefined && Number.isFinite(item.count)
            ? Math.max(0, Math.trunc(item.count))
            : undefined;
        return (
          <button
            key={item.value}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            className="ui-segmented__tab"
            aria-selected={selected}
            disabled={item.disabled}
            tabIndex={idx === focusableIndex && !item.disabled ? 0 : -1}
            onClick={() => {
              if (!selected && !item.disabled) {
                onChange(item.value);
              }
            }}
            onKeyDown={(ev) => handleKeyDown(ev, idx)}
          >
            <span>{item.label}</span>
            {safeCount !== undefined ? (
              <span className="ui-segmented__count">{safeCount}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
