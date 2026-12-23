import {
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  getFocusableElements,
  isElementFocusable,
  isNodeLike,
  registerOverlayLayer,
} from './dialog-a11y.js';

const useIsomorphicLayoutEffect =
  typeof globalThis.window !== 'undefined' ? useLayoutEffect : useEffect;

export interface PopoverProps {
  readonly open: boolean;
  readonly trigger: ReactNode;
  readonly align?: 'start' | 'end';
  readonly side?: 'top' | 'bottom';
  readonly width?: number;
  readonly className?: string;
  readonly onOpenChange: (open: boolean) => void;
  readonly children: ReactNode;
}

function getPopoverFocusables(root: HTMLElement | null): HTMLElement[] {
  if (root === null) {
    return [];
  }
  return getFocusableElements(root);
}

interface PopoverCoords {
  readonly top: number;
  readonly left: number;
  readonly maxHeight?: number;
  readonly resolvedSide: 'top' | 'bottom';
}

export function Popover({
  open,
  trigger,
  align = 'start',
  side = 'bottom',
  width = 264,
  className,
  onOpenChange,
  children,
}: PopoverProps): ReactElement {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const safeWidth = Number.isFinite(width) && width > 0 ? Math.round(width) : 264;

  const [coords, setCoords] = useState<PopoverCoords>({
    top: 0,
    left: 0,
    resolvedSide: side,
  });

  const updatePosition = useCallback((): void => {
    const anchorEl = anchorRef.current;
    if (anchorEl === null || typeof globalThis.window === 'undefined') {
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const vw = globalThis.window.innerWidth || 1440;
    const vh = globalThis.window.innerHeight || 900;
    const gap = 6;
    const margin = 8;

    const panelEl = panelRef.current;
    const measuredHeight =
      panelEl !== null ? Math.max(panelEl.offsetHeight, panelEl.scrollHeight) : 0;
    const naturalHeight = measuredHeight > 0 ? measuredHeight : 180;
    const measuredWidth =
      panelEl !== null && panelEl.offsetWidth > 0 ? panelEl.offsetWidth : safeWidth;
    const effectiveWidth = Math.min(measuredWidth, Math.max(120, vw - margin * 2));

    const spaceBelow = Math.max(0, vh - margin - (rect.bottom + gap));
    const spaceAbove = Math.max(0, rect.top - gap - margin);

    let resolvedSide = side;
    if (
      side === 'bottom' &&
      naturalHeight > spaceBelow &&
      (naturalHeight <= spaceAbove || spaceAbove > spaceBelow)
    ) {
      resolvedSide = 'top';
    } else if (
      side === 'top' &&
      naturalHeight > spaceAbove &&
      (naturalHeight <= spaceBelow || spaceBelow > spaceAbove)
    ) {
      resolvedSide = 'bottom';
    }

    const availableSpace = Math.max(
      96,
      Math.round(resolvedSide === 'bottom' ? spaceBelow : spaceAbove),
    );
    const renderedHeight = Math.min(naturalHeight, availableSpace);
    const rawTop =
      resolvedSide === 'bottom'
        ? rect.bottom + gap
        : Math.max(margin, rect.top - gap - renderedHeight);
    const rawLeft = align === 'end' ? rect.right - effectiveWidth : rect.left;
    const clampedLeft = Math.max(margin, Math.min(vw - effectiveWidth - margin, rawLeft));
    const nextTop = Math.round(rawTop);
    const nextLeft = Math.round(clampedLeft);
    const nextMaxH = naturalHeight > availableSpace ? availableSpace : undefined;

    setCoords((prev) =>
      prev.top === nextTop &&
      prev.left === nextLeft &&
      prev.maxHeight === nextMaxH &&
      prev.resolvedSide === resolvedSide
        ? prev
        : {
            top: nextTop,
            left: nextLeft,
            maxHeight: nextMaxH,
            resolvedSide,
          },
    );
  }, [align, safeWidth, side]);

  useIsomorphicLayoutEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }
    updatePosition();

    const ResizeObs = globalThis.ResizeObserver;
    if (typeof ResizeObs !== 'function') {
      return;
    }
    const ro = new ResizeObs(() => {
      updatePosition();
    });
    if (anchorRef.current !== null) {
      ro.observe(anchorRef.current);
    }
    if (panelRef.current !== null) {
      ro.observe(panelRef.current);
    }
    return () => {
      ro.disconnect();
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }

    const doc =
      panelRef.current?.ownerDocument ??
      anchorRef.current?.ownerDocument ??
      globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => panelRef.current,
      getStackElement: () => panelRef.current,
      baseZIndex: 70,
    });

    let lastDismissTarget: EventTarget | null = null;
    const handlePointerDown = (ev: MouseEvent | PointerEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = isNodeLike(ev.target) ? ev.target : null;
      if (target === null) {
        return;
      }
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) {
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
      onOpenChangeRef.current(false);
    };

    const handleKeyDown = (ev: KeyboardEvent): void => {
      if (ev.defaultPrevented || ev.isComposing || ev.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      const focusTrigger = getPopoverFocusables(anchorRef.current)[0] ?? null;

      const activeEl = doc.activeElement as HTMLElement | null;
      const activeTag = activeEl?.tagName?.toUpperCase() ?? '';
      const inOwnWidget =
        activeEl !== null &&
        (activeTag === 'INPUT' ||
          activeTag === 'TEXTAREA' ||
          activeTag === 'SELECT' ||
          activeEl.isContentEditable === true ||
          activeEl.closest?.('[role="combobox"], [role="listbox"], [data-composer-overflow-menu="true"]') !== null);
      if (
        !inOwnWidget &&
        (ev.key === 'ArrowDown' ||
          ev.key === 'ArrowUp' ||
          ev.key === 'Home' ||
          ev.key === 'End') &&
        panelRef.current?.contains(activeEl)
      ) {
        const menuRoot =
          activeEl?.closest?.<HTMLElement>('[role="menu"]') ??
          panelRef.current.querySelector<HTMLElement>('[role="menu"]');
        if (menuRoot !== null && panelRef.current.contains(menuRoot)) {
          const menuItems = Array.from(
            menuRoot.querySelectorAll<HTMLElement>(
              '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)',
            ),
          );
          if (menuItems.length > 0) {
            ev.preventDefault();
            const cur = menuItems.indexOf(activeEl as HTMLElement);
            const next =
              ev.key === 'Home'
                ? 0
                : ev.key === 'End'
                  ? menuItems.length - 1
                  : cur < 0
                    ? ev.key === 'ArrowUp'
                      ? menuItems.length - 1
                      : 0
                    : (cur + (ev.key === 'ArrowUp' ? -1 : 1) + menuItems.length) % menuItems.length;
            menuItems[next]?.focus();
            return;
          }
        }
      }

      if (ev.key === 'Tab') {
        const panelFocusables = getPopoverFocusables(panelRef.current);
        if (panelFocusables.length === 0) {
          if (ev.shiftKey && anchorRef.current?.contains(doc.activeElement)) {
            onOpenChangeRef.current(false);
          }
          return;
        }
        const active = doc.activeElement;
        if (anchorRef.current?.contains(active)) {
          if (ev.shiftKey) {
            onOpenChangeRef.current(false);
            return;
          }
          ev.preventDefault();
          panelFocusables[0]?.focus();
          return;
        }
        if (panelRef.current?.contains(active)) {
          const first = panelFocusables[0];
          const last = panelFocusables[panelFocusables.length - 1];
          if (ev.shiftKey && active === first) {
            ev.preventDefault();
            onOpenChangeRef.current(false);
            if (isElementFocusable(focusTrigger)) {
              focusTrigger.focus();
            }
            return;
          }
          if (!ev.shiftKey && active === last) {
            ev.preventDefault();
            onOpenChangeRef.current(false);
            if (isElementFocusable(focusTrigger)) {
              focusTrigger.focus();
            }
            return;
          }
        }
        return;
      }

      if (ev.key !== 'Escape') {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      onOpenChangeRef.current(false);
      if (isElementFocusable(focusTrigger)) {
        focusTrigger.focus();
      }
    };

    doc.addEventListener('pointerdown', handlePointerDown);
    doc.addEventListener('mousedown', handlePointerDown);
    doc.addEventListener('keydown', handleKeyDown, true);

    return () => {
      doc.removeEventListener('pointerdown', handlePointerDown);
      doc.removeEventListener('mousedown', handlePointerDown);
      doc.removeEventListener('keydown', handleKeyDown, true);
      layer.dispose();
    };
  }, [open]);

  useEffect(() => {
    if (!open || typeof globalThis.window === 'undefined') {
      return;
    }
    const win =
      panelRef.current?.ownerDocument?.defaultView ??
      anchorRef.current?.ownerDocument?.defaultView ??
      globalThis.window;
    win.addEventListener('resize', updatePosition);
    win.addEventListener('scroll', updatePosition, true);
    return () => {
      win.removeEventListener('resize', updatePosition);
      win.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  const panelClasses = ['ui-popover'];
  if (className) {
    panelClasses.push(className);
  }

  const panelStyle: CSSProperties = {
    top: `${coords.top}px`,
    left: `${coords.left}px`,
    width: `${safeWidth}px`,
    ...(coords.maxHeight !== undefined ? { maxHeight: `${coords.maxHeight}px` } : {}),
  };

  const overlayNode = open ? (
    <div
      ref={panelRef}
      className={panelClasses.join(' ')}
      data-floating-overlay="true"
      data-side={coords.resolvedSide}
      data-align={align}
      style={panelStyle}
    >
      {children}
    </div>
  ) : null;

  const canPortal =
    typeof globalThis.document !== 'undefined' && globalThis.document.body !== null;

  return (
    <div ref={anchorRef} className="ui-popover-anchor">
      {trigger}
      {overlayNode !== null
        ? canPortal
          ? createPortal(overlayNode, globalThis.document.body)
          : overlayNode
        : null}
    </div>
  );
}
