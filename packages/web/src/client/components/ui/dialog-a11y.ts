import { type RefObject, useEffect } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true',
  );
}

/**
 * Provides Escape-to-close, focus trapping (Tab / Shift+Tab cycling), initial focus placement,
 * and focus restoration to the previously focused trigger element when a Modal or Drawer closes.
 */
export function useDialogAccessibility(
  open: boolean,
  containerRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  useEffect(() => {
    if (!open || typeof globalThis.document === 'undefined') {
      return;
    }

    const doc = globalThis.document;
    const previouslyFocused =
      doc.activeElement instanceof globalThis.HTMLElement ? doc.activeElement : null;

    const container = containerRef.current;
    if (container !== null) {
      const focusables = getFocusableElements(container);
      const initialTarget = focusables[0] ?? container;
      if (typeof initialTarget.focus === 'function') {
        initialTarget.focus();
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      const dialogEl = containerRef.current;
      if (dialogEl === null) {
        return;
      }

      // Only handle keyboard events for the topmost open modal/drawer.
      const allModals = Array.from(doc.querySelectorAll<HTMLElement>('[aria-modal="true"]'));
      const topmost = allModals[allModals.length - 1];
      if (topmost !== undefined && topmost !== dialogEl) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }

      if (event.key === 'Tab') {
        const focusables = getFocusableElements(dialogEl);
        if (focusables.length === 0) {
          event.preventDefault();
          if (typeof dialogEl.focus === 'function') {
            dialogEl.focus();
          }
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = doc.activeElement;

        if (event.shiftKey) {
          if (active === first || !dialogEl.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else {
          if (active === last || !dialogEl.contains(active)) {
            event.preventDefault();
            first.focus();
          }
        }
      }
    };

    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener('keydown', onKeyDown);
      if (
        previouslyFocused !== null &&
        previouslyFocused.isConnected &&
        typeof previouslyFocused.focus === 'function'
      ) {
        previouslyFocused.focus();
      }
    };
  }, [open, containerRef, onClose]);
}
