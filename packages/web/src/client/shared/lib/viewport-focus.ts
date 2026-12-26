import { useEffect, useState } from 'react';
import { isElementFocusable } from '../ui/dialog-a11y.js';

export const NARROW_VIEWPORT_QUERY = '(max-width: 1023px)';

export function getNarrowMediaQueryList(): MediaQueryList | null {
  if (
    typeof globalThis.window === 'undefined' ||
    typeof globalThis.window.matchMedia !== 'function'
  ) {
    return null;
  }
  return globalThis.window.matchMedia(NARROW_VIEWPORT_QUERY);
}

export function isNarrowViewportNow(): boolean {
  const mql = getNarrowMediaQueryList();
  if (mql !== null) {
    return mql.matches;
  }
  return typeof globalThis.window !== 'undefined' && globalThis.window.innerWidth <= 1023;
}

export function useIsNarrowViewport(): boolean {
  const [isNarrow, setIsNarrow] = useState<boolean>(() => isNarrowViewportNow());

  useEffect(() => {
    const mql = getNarrowMediaQueryList();
    const sync = (): void => {
      setIsNarrow(isNarrowViewportNow());
    };
    sync();
    if (mql !== null && typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', sync);
    }
    if (typeof globalThis.window !== 'undefined') {
      globalThis.window.addEventListener('resize', sync);
    }
    return () => {
      if (mql !== null && typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', sync);
      }
      if (typeof globalThis.window !== 'undefined') {
        globalThis.window.removeEventListener('resize', sync);
      }
    };
  }, []);

  return isNarrow;
}

function isFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!isElementFocusable(el)) {
    return false;
  }
  if (
    typeof el.closest === 'function' &&
    el.closest('.is-collapsed, .is-inactive') !== null
  ) {
    return false;
  }
  return true;
}

export function restoreFocusToVisibleTarget(
  preferred: HTMLElement | null,
  fallbackSelector = '#center-header #btn-toggle-sidebar, #stage-header #btn-toggle-sidebar, .desk-head #btn-toggle-sidebar, #btn-sidebar-search',
): void {
  if (typeof globalThis.document === 'undefined') {
    return;
  }
  const tryFocus = (): boolean => {
    if (isFocusableVisible(preferred)) {
      preferred.focus();
      if (globalThis.document.activeElement === preferred) {
        return true;
      }
    }
    const candidates = globalThis.document.querySelectorAll<HTMLElement>(fallbackSelector);
    for (const candidate of candidates) {
      if (isFocusableVisible(candidate)) {
        candidate.focus();
        if (globalThis.document.activeElement === candidate) {
          return true;
        }
      }
    }
    return false;
  };
  const schedule = (): void => {
    if (!tryFocus() && typeof globalThis.requestAnimationFrame === 'function') {
      globalThis.requestAnimationFrame(() => {
        tryFocus();
      });
    }
  };
  if (typeof globalThis.queueMicrotask === 'function') {
    globalThis.queueMicrotask(schedule);
  } else {
    schedule();
  }
}
