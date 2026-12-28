import { Check, ChevronDown } from 'lucide-react';
import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  isElementFocusable,
  isNodeLike,
  type OverlayLayerHandle,
  registerOverlayLayer,
} from './dialog-a11y.js';

const useIsomorphicLayoutEffect =
  typeof globalThis.window !== 'undefined' ? useLayoutEffect : useEffect;

export interface PillSelectOption {
  readonly value: string;
  readonly label: string;
  readonly meta?: string;
  readonly disabled?: boolean;
}

interface PillSelectProps {
  readonly value: string;
  readonly options: readonly PillSelectOption[];
  readonly prefixIcon?: ReactNode;
  readonly maxLabelWidth?: number;
  readonly disabled?: boolean;
  readonly ariaLabel?: string;
  readonly className?: string;
  readonly onChange: (value: string) => void;
}

function findNextEnabledIndex(
  options: readonly PillSelectOption[],
  startIndex: number,
  step: 1 | -1,
): number {
  const len = options.length;
  if (len === 0) {
    return -1;
  }
  const base = startIndex < 0 || startIndex >= len ? (step === 1 ? -1 : len) : startIndex;
  for (let offset = 1; offset <= len; offset += 1) {
    const idx = (((base + offset * step) % len) + len) % len;
    const opt = options[idx];
    if (opt !== undefined && !opt.disabled) {
      return idx;
    }
  }
  return -1;
}

function findBoundaryEnabledIndex(
  options: readonly PillSelectOption[],
  edge: 'first' | 'last',
): number {
  if (edge === 'first') {
    return options.findIndex((o) => !o.disabled);
  }
  for (let i = options.length - 1; i >= 0; i -= 1) {
    if (!options[i]?.disabled) {
      return i;
    }
  }
  return -1;
}

export function PillSelect({
  value,
  options,
  prefixIcon,
  maxLabelWidth = 148,
  disabled = false,
  ariaLabel,
  className,
  onChange,
}: PillSelectProps): ReactElement {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<OverlayLayerHandle | null>(null);

  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
  const [highlightMode, setHighlightMode] = useState<'keyboard' | 'pointer'>('pointer');
  const [menuPlacement, setMenuPlacement] = useState<{
    readonly top: number;
    readonly left: number;
    readonly side: 'top' | 'bottom';
  }>({ top: 0, left: 0, side: 'bottom' });
  const lastNavKeyboardRef = useRef(false);

  const selectedIndex = options.findIndex((o) => o.value === value);
  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const displayLabel = selectedOption?.label ?? value;

  const updateMenuPosition = useCallback((): void => {
    const btn = triggerRef.current;
    if (btn === null || typeof globalThis.window === 'undefined') {
      return;
    }
    const rect = btn.getBoundingClientRect();
    const vw = globalThis.window.innerWidth || 1440;
    const vh = globalThis.window.innerHeight || 900;
    const gap = 6;
    const margin = 8;
    const menuWidth = Math.min(menuRef.current?.offsetWidth ?? 220, Math.max(120, vw - margin * 2));
    const menuHeight = menuRef.current?.offsetHeight ?? Math.min(280, options.length * 32 + 10);

    const spaceBelow = vh - margin - (rect.bottom + gap);
    const spaceAbove = rect.top - gap - margin;
    const flipUp = menuHeight > spaceBelow && spaceAbove > spaceBelow;
    const top = flipUp ? Math.max(margin, rect.top - gap - menuHeight) : rect.bottom + gap;
    const left = Math.max(margin, Math.min(vw - menuWidth - margin, rect.left));
    const side: 'top' | 'bottom' = flipUp ? 'top' : 'bottom';

    setMenuPlacement((prev) =>
      prev.top === Math.round(top) && prev.left === Math.round(left) && prev.side === side
        ? prev
        : { top: Math.round(top), left: Math.round(left), side },
    );
  }, [options.length]);

  const openMenu = useCallback(
    (initialHighlight?: number, viaKeyboard = false): void => {
      if (disabled || options.length === 0) {
        return;
      }
      const fallback =
        selectedIndex >= 0 && !options[selectedIndex]?.disabled
          ? selectedIndex
          : findBoundaryEnabledIndex(options, 'first');
      lastNavKeyboardRef.current = viaKeyboard;
      setHighlightMode(viaKeyboard ? 'keyboard' : 'pointer');
      setHighlightedIndex(initialHighlight !== undefined ? initialHighlight : fallback);
      setOpen(true);
    },
    [disabled, options, selectedIndex],
  );

  const closeMenu = useCallback((restoreFocus = false): void => {
    setOpen(false);
    if (restoreFocus && isElementFocusable(triggerRef.current)) {
      triggerRef.current.focus();
    }
  }, []);

  useEffect(() => {
    if (open && (disabled || options.length === 0)) {
      setOpen(false);
    }
  }, [disabled, open, options.length]);

  useIsomorphicLayoutEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }
    updateMenuPosition();

    const ResizeObs = globalThis.ResizeObserver;
    if (typeof ResizeObs !== 'function') {
      return;
    }
    const ro = new ResizeObs(() => {
      updateMenuPosition();
    });
    if (triggerRef.current !== null) {
      ro.observe(triggerRef.current);
    }
    if (menuRef.current !== null) {
      ro.observe(menuRef.current);
    }
    return () => {
      ro.disconnect();
    };
  }, [open, updateMenuPosition]);

  useEffect(() => {
    if (!open || !lastNavKeyboardRef.current || highlightedIndex < 0) {
      return;
    }
    lastNavKeyboardRef.current = false;
    const optEl = globalThis.document?.getElementById(`${listboxId}-opt-${highlightedIndex}`);
    if (optEl !== null && optEl !== undefined && typeof optEl.scrollIntoView === 'function') {
      optEl.scrollIntoView({ block: 'nearest' });
    }
  }, [highlightedIndex, listboxId, open]);

  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }

    const doc =
      menuRef.current?.ownerDocument ?? triggerRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'select',
      getRootElement: () => menuRef.current,
      getStackElement: () => menuRef.current,
      baseZIndex: 70,
    });
    layerRef.current = layer;

    let lastDismissTarget: EventTarget | null = null;
    const onOutsidePointer = (ev: MouseEvent | PointerEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = isNodeLike(ev.target) ? ev.target : null;
      if (target === null) {
        return;
      }
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      if (lastDismissTarget === target) {
        return;
      }
      lastDismissTarget = target;
      if (typeof globalThis.queueMicrotask === 'function') {
        globalThis.queueMicrotask(() => {
          if (lastDismissTarget === target) {
            lastDismissTarget = null;
          }
        });
      }
      closeMenu(false);
    };

    const onGlobalKeyDown = (ev: KeyboardEvent): void => {
      if (ev.defaultPrevented || ev.isComposing || ev.keyCode === 229 || ev.key !== 'Escape') {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      closeMenu(true);
    };

    doc.addEventListener('pointerdown', onOutsidePointer);
    doc.addEventListener('mousedown', onOutsidePointer);
    doc.addEventListener('keydown', onGlobalKeyDown, true);

    return () => {
      doc.removeEventListener('pointerdown', onOutsidePointer);
      doc.removeEventListener('mousedown', onOutsidePointer);
      doc.removeEventListener('keydown', onGlobalKeyDown, true);
      layer.dispose();
      layerRef.current = null;
    };
  }, [closeMenu, open]);

  useEffect(() => {
    if (!open || typeof globalThis.window === 'undefined') {
      return;
    }
    const win =
      menuRef.current?.ownerDocument?.defaultView ??
      triggerRef.current?.ownerDocument?.defaultView ??
      globalThis.window;
    win.addEventListener('resize', updateMenuPosition);
    win.addEventListener('scroll', updateMenuPosition, true);
    return () => {
      win.removeEventListener('resize', updateMenuPosition);
      win.removeEventListener('scroll', updateMenuPosition, true);
    };
  }, [open, updateMenuPosition]);

  function commitIndex(idx: number): void {
    const opt = options[idx];
    if (opt === undefined || opt.disabled) {
      return;
    }
    if (opt.value !== value) {
      onChange(opt.value);
    }
    closeMenu(true);
  }

  function handleTriggerKeyDown(ev: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (disabled || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    if (!open) {
      if (ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openMenu(undefined, true);
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        openMenu(
          selectedIndex >= 0 && !options[selectedIndex]?.disabled
            ? selectedIndex
            : findBoundaryEnabledIndex(options, 'last'),
          true,
        );
      }
      return;
    }

    if (open && layerRef.current !== null && !layerRef.current.isTopmost()) {
      return;
    }

    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const next = findNextEnabledIndex(options, highlightedIndex, 1);
      if (next >= 0) {
        lastNavKeyboardRef.current = true;
        setHighlightMode('keyboard');
        setHighlightedIndex(next);
      }
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      const prev = findNextEnabledIndex(options, highlightedIndex, -1);
      if (prev >= 0) {
        lastNavKeyboardRef.current = true;
        setHighlightMode('keyboard');
        setHighlightedIndex(prev);
      }
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      const first = findBoundaryEnabledIndex(options, 'first');
      if (first >= 0) {
        lastNavKeyboardRef.current = true;
        setHighlightMode('keyboard');
        setHighlightedIndex(first);
      }
    } else if (ev.key === 'End') {
      ev.preventDefault();
      const last = findBoundaryEnabledIndex(options, 'last');
      if (last >= 0) {
        lastNavKeyboardRef.current = true;
        setHighlightMode('keyboard');
        setHighlightedIndex(last);
      }
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      if (highlightedIndex >= 0) {
        commitIndex(highlightedIndex);
      }
    } else if (ev.key === 'Tab') {
      closeMenu(false);
    }
  }

  const rootClasses = ['ui-pill-select'];
  if (className) {
    rootClasses.push(className);
  }

  const safeMaxLabelWidth =
    Number.isFinite(maxLabelWidth) && maxLabelWidth > 0 ? Math.round(maxLabelWidth) : 148;
  const labelStyle: CSSProperties = { maxWidth: `${safeMaxLabelWidth}px` };
  const menuStyle: CSSProperties = {
    top: `${menuPlacement.top}px`,
    left: `${menuPlacement.left}px`,
  };
  const triggerAriaLabel =
    ariaLabel !== undefined
      ? displayLabel.length > 0 && !ariaLabel.includes(displayLabel)
        ? `${ariaLabel}: ${displayLabel}`
        : ariaLabel
      : undefined;
  const activeDescendantId =
    open && highlightedIndex >= 0 && highlightedIndex < options.length
      ? `${listboxId}-opt-${highlightedIndex}`
      : undefined;

  const menuNode = open ? (
    <div
      ref={menuRef}
      id={listboxId}
      className="ui-pill-select__menu"
      role="listbox"
      aria-label={ariaLabel ?? displayLabel}
      data-floating-overlay="true"
      data-side={menuPlacement.side}
      style={menuStyle}
      onMouseDown={(ev) => {
        ev.preventDefault();
      }}
    >
      {options.map((opt, idx) => {
        const isSelected = opt.value === value;
        const isHighlighted = idx === highlightedIndex;
        const optClasses = ['ui-pill-select__option'];
        if (isSelected) {
          optClasses.push('is-selected');
        }
        if (isHighlighted && highlightMode === 'keyboard') {
          optClasses.push('is-highlighted');
        }
        if (isHighlighted && highlightMode === 'pointer') {
          optClasses.push('is-hovered');
        }
        if (opt.disabled) {
          optClasses.push('is-disabled');
        }

        return (
          <button
            key={opt.value}
            id={`${listboxId}-opt-${idx}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={isSelected}
            aria-disabled={opt.disabled || undefined}
            disabled={opt.disabled}
            data-highlight-mode={isHighlighted ? highlightMode : undefined}
            className={optClasses.join(' ')}
            title={opt.label}
            onMouseEnter={() => {
              if (!opt.disabled) {
                setHighlightMode('pointer');
                setHighlightedIndex(idx);
              }
            }}
            onClick={() => commitIndex(idx)}
          >
            <span className="ui-pill-select__option-main">
              <span className="ui-pill-select__option-label">{opt.label}</span>
            </span>
            <span className="ui-pill-select__option-right">
              {opt.meta !== undefined ? (
                <span className="ui-pill-select__option-meta">{opt.meta}</span>
              ) : null}
              {isSelected ? (
                <Check
                  size={14}
                  strokeWidth={1.7}
                  className="ui-pill-select__check"
                  aria-hidden="true"
                />
              ) : null}
            </span>
          </button>
        );
      })}
    </div>
  ) : null;

  const canPortal = typeof globalThis.document !== 'undefined' && globalThis.document.body !== null;

  return (
    <div className={rootClasses.join(' ')}>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        className="ui-pill-select__trigger"
        disabled={disabled}
        aria-label={triggerAriaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={activeDescendantId}
        title={displayLabel}
        onClick={() => {
          if (open) {
            closeMenu(false);
          } else {
            openMenu();
          }
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        {prefixIcon !== undefined ? (
          <span className="ui-pill-select__prefix" aria-hidden="true">
            {prefixIcon}
          </span>
        ) : null}
        <span className="ui-pill-select__label" style={labelStyle}>
          {displayLabel}
        </span>
        <ChevronDown
          size={13}
          strokeWidth={1.6}
          className="ui-pill-select__chevron"
          aria-hidden="true"
        />
      </button>
      {menuNode !== null
        ? canPortal
          ? createPortal(menuNode, globalThis.document.body)
          : menuNode
        : null}
    </div>
  );
}
