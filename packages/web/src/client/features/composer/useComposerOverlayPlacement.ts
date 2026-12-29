import { type RefObject, useCallback, useEffect, useLayoutEffect, useState } from 'react';
import {
  isElementFocusable,
  isNodeLike,
  registerOverlayLayer,
} from '../../shared/ui/dialog-a11y.js';

const useIsomorphicLayoutEffect =
  typeof globalThis.window !== 'undefined' ? useLayoutEffect : useEffect;

interface UseComposerOverlayPlacementArgs {
  readonly frameRef: RefObject<HTMLDivElement | null>;
  readonly autocompleteRef: RefObject<HTMLDivElement | null>;
  readonly roleMenuRef: RefObject<HTMLDivElement | null>;
  readonly roleTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly roleOpenFromKeyboardRef: RefObject<boolean>;
  readonly autocompleteOpenRef: RefObject<boolean>;
  readonly autocompleteOpen: boolean;
  readonly autocompleteCount: number;
  readonly rolePopOpen: boolean;
  readonly isGroupChannel: boolean;
  readonly onCloseRolePop: () => void;
}

export function useComposerOverlayPlacement({
  frameRef,
  autocompleteRef,
  roleMenuRef,
  roleTriggerRef,
  composerRef,
  roleOpenFromKeyboardRef,
  autocompleteOpenRef,
  autocompleteOpen,
  autocompleteCount,
  rolePopOpen,
  isGroupChannel,
  onCloseRolePop,
}: UseComposerOverlayPlacementArgs): {
  readonly side: 'top' | 'bottom';
  readonly align: 'start' | 'end';
  readonly offsetX: number;
  readonly maxHeight: number;
} {
  const [overlayPlacement, setOverlayPlacement] = useState<{
    readonly side: 'top' | 'bottom';
    readonly align: 'start' | 'end';
    readonly offsetX: number;
    readonly maxHeight: number;
  }>({ side: 'top', align: 'start', offsetX: 0, maxHeight: 320 });

  useEffect(() => {
    if (!rolePopOpen || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = roleTriggerRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => roleMenuRef.current,
      baseZIndex: 45,
    });

    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key !== 'Escape') {
        return;
      }
      if (autocompleteOpenRef.current && doc.activeElement === composerRef.current) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      const back = roleMenuRef.current?.querySelector<HTMLButtonElement>('[data-picker-back]');
      if (back) {
        back.click();
        return;
      }
      onCloseRolePop();
      if (isElementFocusable(roleTriggerRef.current)) {
        roleTriggerRef.current.focus();
      }
    };
    const onPointerDown = (event: globalThis.MouseEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = event.target;
      if (!isNodeLike(target)) {
        return;
      }
      if (roleMenuRef.current?.contains(target) || roleTriggerRef.current?.contains(target)) {
        return;
      }
      onCloseRolePop();
    };
    doc.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('mousedown', onPointerDown);
    return () => {
      doc.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('mousedown', onPointerDown);
      layer.dispose();
    };
  }, [rolePopOpen, composerRef, roleMenuRef, roleTriggerRef, autocompleteOpenRef, onCloseRolePop]);

  useEffect(() => {
    if (!rolePopOpen || !roleOpenFromKeyboardRef.current) {
      return;
    }
    roleOpenFromKeyboardRef.current = false;
    globalThis.requestAnimationFrame?.(() => {
      roleMenuRef.current
        ?.querySelector<HTMLElement>('input:not(:disabled),button:not(:disabled)')
        ?.focus();
    });
  }, [rolePopOpen, roleMenuRef, roleOpenFromKeyboardRef]);

  const activeInlineOverlayOpen = autocompleteOpen || (rolePopOpen && !isGroupChannel);

  const updateInlineOverlayPlacement = useCallback((): void => {
    if (!activeInlineOverlayOpen || typeof globalThis.window === 'undefined') {
      return;
    }
    const anchorEl = frameRef.current;
    const menuEl = autocompleteOpen ? autocompleteRef.current : roleMenuRef.current;
    if (anchorEl === null || menuEl === null) {
      return;
    }
    const anchorRect = anchorEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    if (
      anchorRect.width === 0 &&
      anchorRect.height === 0 &&
      anchorRect.top === 0 &&
      anchorRect.bottom === 0
    ) {
      return;
    }
    const vw = globalThis.window.innerWidth || 1440;
    const vh = globalThis.window.innerHeight || 900;
    const margin = 8;
    const gap = 6;
    const isRolePicker = !autocompleteOpen && rolePopOpen;
    const align: 'start' | 'end' = 'start';
    const defaultCap = isRolePicker ? 480 : 220;
    const spaceAbove = Math.max(0, anchorRect.top - gap - margin);
    const spaceBelow = Math.max(0, vh - margin - (anchorRect.bottom + gap));
    const naturalHeight = Math.max(menuEl.scrollHeight, menuRect.height, isRolePicker ? 300 : 160);
    const side: 'top' | 'bottom' =
      naturalHeight > spaceAbove && spaceBelow > spaceAbove ? 'bottom' : 'top';
    const availableHeight = side === 'top' ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(120, Math.min(defaultCap, Math.floor(availableHeight)));

    const measuredWidth = menuRect.width > 0 ? menuRect.width : isRolePicker ? 336 : 360;
    const effectiveWidth = Math.min(measuredWidth, Math.max(160, vw - margin * 2));
    let offsetX = 0;
    if (anchorRect.left + effectiveWidth > vw - margin) {
      offsetX = Math.round(
        Math.max(margin - anchorRect.left, vw - margin - (anchorRect.left + effectiveWidth)),
      );
    } else if (anchorRect.left < margin) {
      offsetX = Math.round(margin - anchorRect.left);
    }

    setOverlayPlacement((prev) =>
      prev.side === side &&
      prev.align === align &&
      prev.offsetX === offsetX &&
      prev.maxHeight === maxHeight
        ? prev
        : { side, align, offsetX, maxHeight },
    );
  }, [
    activeInlineOverlayOpen,
    autocompleteOpen,
    rolePopOpen,
    frameRef,
    autocompleteRef,
    roleMenuRef,
  ]);

  useIsomorphicLayoutEffect(() => {
    if (!activeInlineOverlayOpen || typeof globalThis.window === 'undefined') {
      return;
    }
    updateInlineOverlayPlacement();
    const win = globalThis.window;
    win.addEventListener('resize', updateInlineOverlayPlacement);
    win.addEventListener('scroll', updateInlineOverlayPlacement, true);
    return () => {
      win.removeEventListener('resize', updateInlineOverlayPlacement);
      win.removeEventListener('scroll', updateInlineOverlayPlacement, true);
    };
  }, [activeInlineOverlayOpen, updateInlineOverlayPlacement, autocompleteCount]);

  return overlayPlacement;
}
