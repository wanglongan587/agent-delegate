import { MoreHorizontal } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import type {
  ComposerActionItem,
  LegacySlotEntry,
  StructuredOverflowEntry,
} from './composer-shell-types.js';
import { Popover } from './Popover.js';

const OVERFLOW_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [role="menuitem"]:not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([aria-disabled="true"]), [role="menuitemradio"]:not([aria-disabled="true"]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const LEGACY_ACTIVATABLE_ROLES = new Set([
  'button',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
]);

const LEGACY_ACTIVATABLE_SELECTOR =
  'button, a[href], [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';

function getOverflowFocusables(root: HTMLElement | null): HTMLElement[] {
  if (root === null) {
    return [];
  }
  return Array.from(root.querySelectorAll<HTMLElement>(OVERFLOW_FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
  );
}

function isNestedTriggerElement(el: HTMLElement, menuRoot: HTMLElement | null): boolean {
  if (el.getAttribute('role') === 'combobox' || el.getAttribute('aria-haspopup') !== null) {
    return true;
  }
  const popAnchor = el.closest<HTMLElement>('.ui-popover-anchor');
  return popAnchor !== null && menuRoot !== null && menuRoot.contains(popAnchor);
}

function isNestedOverlayActive(menuEl: HTMLElement | null): boolean {
  if (menuEl === null || typeof globalThis.document === 'undefined') {
    return false;
  }
  const selfPanel = menuEl.closest<HTMLElement>('[data-floating-overlay="true"]');
  if (selfPanel === null) {
    return false;
  }
  const floating = Array.from(
    globalThis.document.querySelectorAll<HTMLElement>('[data-floating-overlay="true"]'),
  );
  return floating.length > 0 && floating[floating.length - 1] !== selfPanel;
}

interface ComposerOverflowMenuProps {
  readonly overflowOpen: boolean;
  readonly setOverflowOpen: (next: boolean | ((prev: boolean) => boolean)) => void;
  readonly disabled: boolean;
  readonly overflowLabel: string;
  readonly overflowAriaLabel: string;
  readonly overflowIcon?: ReactNode;
  readonly overflowBadge?: ReactNode;
  readonly overflowTriggerTitle?: string;
  readonly structuredOverflow: readonly StructuredOverflowEntry[];
  readonly legacyOverflow: readonly LegacySlotEntry[];
}

export function ComposerOverflowMenu({
  overflowOpen,
  setOverflowOpen,
  disabled,
  overflowLabel,
  overflowAriaLabel,
  overflowIcon,
  overflowBadge,
  overflowTriggerTitle,
  structuredOverflow,
  legacyOverflow,
}: ComposerOverflowMenuProps): ReactElement {
  const menuId = useId();
  const overflowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const overflowMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusEdgeRef = useRef<'first' | 'last' | null>(null);

  useEffect(() => {
    if (!overflowOpen || pendingFocusEdgeRef.current === null) {
      return;
    }
    const edge = pendingFocusEdgeRef.current;
    pendingFocusEdgeRef.current = null;
    const focusables = getOverflowFocusables(overflowMenuRef.current);
    if (focusables.length === 0) {
      return;
    }
    const target = edge === 'last' ? focusables[focusables.length - 1] : focusables[0];
    target?.focus();
  }, [overflowOpen]);

  const closeOverflow = useCallback(
    (preferRestoreTrigger = false): void => {
      setOverflowOpen(false);
      if (!preferRestoreTrigger || typeof globalThis.document === 'undefined') {
        return;
      }
      const active = globalThis.document.activeElement;
      const insideMenu = active !== null && overflowMenuRef.current?.contains(active);
      if (insideMenu || active === globalThis.document.body || active === null) {
        overflowTriggerRef.current?.focus();
      }
    },
    [setOverflowOpen],
  );

  const activateStructuredOverflowItem = useCallback(
    (item: ComposerActionItem, restoreFocus: boolean): void => {
      if (item.disabled) {
        return;
      }
      item.onSelect?.();
      closeOverflow(restoreFocus);
    },
    [closeOverflow],
  );

  function handleTriggerKeyDown(ev: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (disabled || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      if (overflowOpen) {
        closeOverflow(true);
      } else {
        pendingFocusEdgeRef.current = 'first';
        setOverflowOpen(true);
      }
      return;
    }
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      if (!overflowOpen) {
        pendingFocusEdgeRef.current = 'first';
        setOverflowOpen(true);
      } else {
        const focusables = getOverflowFocusables(overflowMenuRef.current);
        focusables[0]?.focus();
      }
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!overflowOpen) {
        pendingFocusEdgeRef.current = 'last';
        setOverflowOpen(true);
      } else {
        const focusables = getOverflowFocusables(overflowMenuRef.current);
        focusables[focusables.length - 1]?.focus();
      }
    }
  }

  function handleOverflowMenuKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>): void {
    if (ev.defaultPrevented || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    const target = ev.target instanceof globalThis.HTMLElement ? ev.target : null;
    if (target !== null && !overflowMenuRef.current?.contains(target)) {
      return;
    }
    if (isNestedOverlayActive(overflowMenuRef.current)) {
      return;
    }
    if (
      target?.getAttribute('role') === 'combobox' &&
      target.getAttribute('aria-expanded') === 'true'
    ) {
      return;
    }

    const focusables = getOverflowFocusables(overflowMenuRef.current);
    if (focusables.length === 0) {
      return;
    }

    const active =
      typeof globalThis.document !== 'undefined' ? globalThis.document.activeElement : null;
    const currentIndex =
      active instanceof globalThis.HTMLElement ? focusables.indexOf(active) : -1;
    const isTextEditable =
      target !== null &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const nextIdx = currentIndex < 0 ? 0 : (currentIndex + 1) % focusables.length;
      focusables[nextIdx]?.focus();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      const prevIdx = currentIndex <= 0 ? focusables.length - 1 : currentIndex - 1;
      focusables[prevIdx]?.focus();
    } else if (ev.key === 'Home' && !isTextEditable) {
      ev.preventDefault();
      focusables[0]?.focus();
    } else if (ev.key === 'End' && !isTextEditable) {
      ev.preventDefault();
      focusables[focusables.length - 1]?.focus();
    }
  }

  function handleLegacyOverflowKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>): void {
    if (ev.defaultPrevented || ev.nativeEvent.isComposing || ev.keyCode === 229) {
      return;
    }
    if (ev.key !== 'Enter' && ev.key !== ' ') {
      return;
    }
    const target = ev.target instanceof globalThis.HTMLElement ? ev.target : null;
    if (target === null || !overflowMenuRef.current?.contains(target)) {
      return;
    }
    if (isNestedOverlayActive(overflowMenuRef.current)) {
      return;
    }
    const role = target.getAttribute('role');
    const isActivatable =
      target.tagName === 'BUTTON' ||
      target.tagName === 'A' ||
      (role !== null && LEGACY_ACTIVATABLE_ROLES.has(role));
    const isDisabled =
      (target instanceof globalThis.HTMLButtonElement && target.disabled) ||
      target.hasAttribute('disabled') ||
      target.getAttribute('aria-disabled') === 'true';
    if (isActivatable && !isDisabled && !isNestedTriggerElement(target, overflowMenuRef.current)) {
      ev.preventDefault();
      target.click();
    }
  }

  function handleLegacyOverflowClick(ev: ReactMouseEvent<HTMLDivElement>): void {
    const target = ev.target instanceof globalThis.HTMLElement ? ev.target : null;
    if (target === null || !overflowMenuRef.current?.contains(target)) {
      return;
    }
    const interactive = target.closest<HTMLElement>(LEGACY_ACTIVATABLE_SELECTOR);
    if (
      interactive === null ||
      interactive === undefined ||
      !overflowMenuRef.current.contains(interactive)
    ) {
      return;
    }
    const isDisabled =
      (interactive instanceof globalThis.HTMLButtonElement && interactive.disabled) ||
      interactive.hasAttribute('disabled') ||
      interactive.getAttribute('aria-disabled') === 'true';
    if (!isDisabled && !isNestedTriggerElement(interactive, overflowMenuRef.current)) {
      closeOverflow(true);
    }
  }

  return (
    <Popover
      open={overflowOpen}
      onOpenChange={setOverflowOpen}
      side="top"
      align="start"
      width={236}
      className="ui-composer-shell__overflow-popover"
      trigger={
        <button
          ref={overflowTriggerRef}
          type="button"
          className="ui-composer-shell__more-trigger"
          data-composer-overflow-trigger="true"
          disabled={disabled}
          title={overflowTriggerTitle}
          aria-label={overflowAriaLabel}
          aria-haspopup="menu"
          aria-expanded={overflowOpen}
          aria-controls={overflowOpen ? menuId : undefined}
          onClick={() => {
            if (!disabled) {
              setOverflowOpen((prev) => !prev);
            }
          }}
          onKeyDown={handleTriggerKeyDown}
        >
          {overflowIcon ?? <MoreHorizontal size={14} strokeWidth={1.6} aria-hidden="true" />}
          <span className="ui-composer-shell__more-label">{overflowLabel}</span>
          {overflowBadge !== undefined && overflowBadge !== null ? (
            <span className="ui-composer-shell__more-badge">{overflowBadge}</span>
          ) : null}
        </button>
      }
    >
      <div
        ref={overflowMenuRef}
        id={menuId}
        role="menu"
        aria-label={overflowAriaLabel}
        className="ui-composer-shell__overflow-menu"
        data-composer-overflow-menu="true"
        onKeyDown={handleOverflowMenuKeyDown}
      >
        {structuredOverflow.map(({ item, fallbackInlineNode }) =>
          item.renderOverflow !== undefined ? (
            <div
              key={item.id}
              className="ui-composer-shell__overflow-custom-item"
              data-composer-action-id={item.id}
            >
              {item.renderOverflow({ close: () => closeOverflow(true) })}
            </div>
          ) : fallbackInlineNode !== undefined && item.onSelect === undefined ? (
            <div
              key={item.id}
              className="ui-composer-shell__overflow-legacy-item"
              data-composer-action-id={item.id}
              onKeyDown={handleLegacyOverflowKeyDown}
              onClick={handleLegacyOverflowClick}
            >
              {fallbackInlineNode}
            </div>
          ) : (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className="ui-composer-shell__overflow-item"
              data-composer-action-id={item.id}
              disabled={item.disabled}
              aria-disabled={item.disabled || undefined}
              title={item.title ?? item.label}
              aria-label={item.ariaLabel}
              onClick={() => activateStructuredOverflowItem(item, false)}
              onKeyDown={(ev) => {
                if (ev.nativeEvent.isComposing || ev.keyCode === 229) {
                  return;
                }
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault();
                  activateStructuredOverflowItem(item, true);
                }
              }}
            >
              <span className="ui-composer-shell__overflow-item-main">
                {item.icon !== undefined ? (
                  <span className="ui-composer-shell__action-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                ) : null}
                <span className="ui-composer-shell__overflow-item-label">{item.label}</span>
              </span>
              {item.meta !== undefined ? (
                <span className="ui-composer-shell__overflow-item-meta">{item.meta}</span>
              ) : null}
            </button>
          ),
        )}

        {legacyOverflow.map((entry) => (
          <div
            key={entry.id}
            className="ui-composer-shell__overflow-legacy-item"
            onKeyDown={handleLegacyOverflowKeyDown}
            onClick={handleLegacyOverflowClick}
          >
            {entry.node}
          </div>
        ))}
      </div>
    </Popover>
  );
}
