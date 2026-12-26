import { type RefObject, useEffect } from 'react';
import { isNodeLike, registerOverlayLayer } from '../../../shared/ui/dialog-a11y.js';

export function useStreamMenuPopover(options: {
  readonly open: boolean;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly anchorRef: RefObject<HTMLDivElement | null>;
  readonly triggerId: string;
  readonly onClose: () => void;
}): void {
  const { open, menuRef, anchorRef, triggerId, onClose } = options;
  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }
    const doc = menuRef.current?.ownerDocument ?? globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () => menuRef.current,
      baseZIndex: 45,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return;
      if (!layer.isTopmost()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
        doc.getElementById(triggerId)?.focus();
        return;
      }
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        const items = Array.from(
          menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const cur = items.indexOf(doc.activeElement as HTMLElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : cur < 0
                ? event.key === 'ArrowUp'
                  ? items.length - 1
                  : 0
                : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent | MouseEvent): void => {
      if (!layer.isTopmost()) return;
      const target = isNodeLike(event.target) ? event.target : null;
      if (target === null || anchorRef.current?.contains(target)) return;
      onClose();
    };
    const keyTarget = doc.defaultView ?? globalThis.window ?? doc;
    keyTarget.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('mousedown', onPointerDown);
    return () => {
      keyTarget.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('mousedown', onPointerDown);
      layer.dispose();
    };
  }, [open, menuRef, anchorRef, triggerId, onClose]);
}
