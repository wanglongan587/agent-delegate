import { useEffect, useRef, useState } from 'react';
import { isElementFocusable } from '../components/ui/dialog-a11y.js';
import { useAppStore } from '../stores/app-store.js';
import { useChatStore } from '../stores/chat-store.js';
import { useInboxStore } from '../stores/inbox-store.js';
import { usePaletteStore } from '../stores/palette-store.js';
import { useReviewStore } from '../stores/review-store.js';
import { useSystemLogStore } from '../stores/system-log-store.js';
import {
  createNewThread,
  openFullReview,
  switchSurface,
  toggleEvidencePane,
} from '../stores/ui-actions.js';
import { useWorkbenchStore } from '../stores/workbench-store.js';

export const NARROW_VIEWPORT_QUERY = '(max-width: 1023px)';

export type NavigationLayerId =
  | 'full-review'
  | 'system-log'
  | 'quick-open'
  | 'workbench-maximized'
  | 'mobile-drawer'
  | 'narrow-diff'
  | 'inbox'
  | 'assets'
  | 'settings'
  | 'file-explorer'
  | 'diff-pane';

interface LayerEntry {
  readonly id: NavigationLayerId;
  readonly trigger: HTMLElement | null;
}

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

function isEditableElement(target: EventTarget | null): boolean {
  if (target === null || typeof target !== 'object' || !('tagName' in target)) {
    return false;
  }
  const el = target as HTMLElement;
  const tag = el.tagName?.toUpperCase();
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    el.isContentEditable === true
  );
}

function captureActiveElement(): HTMLElement | null {
  if (typeof globalThis.document === 'undefined') {
    return null;
  }
  const active = globalThis.document.activeElement;
  if (
    active !== null &&
    active !== globalThis.document.body &&
    active !== globalThis.document.documentElement &&
    'focus' in active &&
    typeof (active as HTMLElement).focus === 'function'
  ) {
    return active as HTMLElement;
  }
  return null;
}

function restoreLayerFocus(trigger: HTMLElement | null): void {
  restoreFocusToVisibleTarget(
    trigger,
    '#center-header #btn-toggle-sidebar, #stage-header #btn-toggle-sidebar, .desk-head #btn-toggle-sidebar, #btn-sidebar-search',
  );
}

function hasOpenModalDialog(): boolean {
  if (typeof globalThis.document === 'undefined') {
    return false;
  }
  return (
    globalThis.document.querySelector('[aria-modal="true"]') !== null ||
    globalThis.document.querySelector('dialog[open]') !== null
  );
}

function hasOpenNonPaletteModalDialog(): boolean {
  if (typeof globalThis.document === 'undefined') {
    return false;
  }
  const modals = globalThis.document.querySelectorAll('[aria-modal="true"], dialog[open]');
  for (const el of modals) {
    if (el.id !== 'cmd-palette' && !el.classList.contains('ui-command-dialog')) {
      return true;
    }
  }
  return false;
}

function isLayerStateActive(id: NavigationLayerId, isNarrowViewport: boolean): boolean {
  const app = useAppStore.getState();
  const wb = useWorkbenchStore.getState();
  const review = useReviewStore.getState();
  const syslog = useSystemLogStore.getState();

  switch (id) {
    case 'full-review':
      return review.open;
    case 'system-log':
      return syslog.dockOpen;
    case 'quick-open':
      return wb.quickOpenPopoverOpen;
    case 'workbench-maximized':
      return wb.workbenchMaximized && !app.diffPaneCollapsed;
    case 'mobile-drawer':
      return app.mobileDrawerOpen;
    case 'narrow-diff':
      return isNarrowViewport && app.splitActivePane === 'diff';
    case 'inbox':
      return app.activeView === 'inbox';
    case 'assets':
      return app.activeView === 'assets';
    case 'settings':
      return app.activeView === 'settings';
    case 'file-explorer':
      return !isNarrowViewport && !app.diffPaneCollapsed && wb.explorerOpen;
    case 'diff-pane':
      return !isNarrowViewport && !app.diffPaneCollapsed;
  }
}

function isLayerCurrentlyOpen(id: NavigationLayerId, isNarrowViewport: boolean): boolean {
  const app = useAppStore.getState();
  const wb = useWorkbenchStore.getState();
  const review = useReviewStore.getState();
  if (!isLayerStateActive(id, isNarrowViewport)) {
    return false;
  }
  const inFullReviewShell = review.open || (wb.workbenchMaximized && !app.diffPaneCollapsed);
  if (id === 'system-log') {
    return (
      app.activeView === 'workspaces' &&
      !inFullReviewShell &&
      !(isNarrowViewport && app.splitActivePane === 'diff')
    );
  }
  if (id === 'quick-open') {
    return (
      app.activeView === 'workspaces' &&
      (isNarrowViewport ? app.splitActivePane === 'diff' : !app.diffPaneCollapsed)
    );
  }
  if (id === 'narrow-diff' || id === 'diff-pane') {
    return app.activeView === 'workspaces' && !inFullReviewShell;
  }
  if (
    id === 'full-review' ||
    id === 'workbench-maximized' ||
    id === 'file-explorer'
  ) {
    return app.activeView === 'workspaces';
  }
  return true;
}

function closeLayer(id: NavigationLayerId): void {
  const app = useAppStore.getState();
  const wb = useWorkbenchStore.getState();
  const chId = useChatStore.getState().selectedChannelId;

  switch (id) {
    case 'full-review':
      useReviewStore.getState().closeReview();
      if (isNarrowViewportNow()) {
        app.setDiffPaneCollapsed(true, { explicit: false });
        app.setSplitActivePane('stream');
      }
      return;
    case 'system-log':
      useSystemLogStore.getState().closeDock();
      return;
    case 'quick-open':
      wb.setQuickOpenPopoverOpen(false);
      return;
    case 'workbench-maximized':
      if (useReviewStore.getState().open) {
        useReviewStore.getState().closeReview();
      } else {
        wb.setWorkbenchMaximized(false);
      }
      if (isNarrowViewportNow()) {
        app.setDiffPaneCollapsed(true, { explicit: false });
        app.setSplitActivePane('stream');
      }
      return;
    case 'mobile-drawer':
      app.setMobileDrawerOpen(false);
      return;
    case 'narrow-diff':
      app.setSplitActivePane('stream');
      return;
    case 'inbox':
      app.requestGuardedAction(() => {
        app.setActiveView('workspaces');
      });
      return;
    case 'assets':
      app.requestGuardedAction(() => {
        app.setActiveView('workspaces');
      });
      return;
    case 'settings':
      app.requestGuardedAction(() => {
        app.exitSettings();
      });
      return;
    case 'file-explorer':
      wb.setExplorerOpen(false);
      return;
    case 'diff-pane':
      if (chId !== null) {
        wb.setChannelOpen(chId, false);
      }
      app.setDiffPaneCollapsed(true);
      return;
  }
}

const FALLBACK_ESC_ORDER: readonly NavigationLayerId[] = [
  'quick-open',
  'system-log',
  'full-review',
  'workbench-maximized',
  'mobile-drawer',
  'inbox',
  'assets',
  'settings',
  'narrow-diff',
  'file-explorer',
  'diff-pane',
];

export interface UseStudioNavigationResult {
  readonly isNarrowViewport: boolean;
}

/**
 * Manages 1024/1023px responsive split sync, actual open-order Escape stack,
 * and global Mod shortcuts without double-handling or leaking through modals.
 */
export function useStudioNavigation(): UseStudioNavigationResult {
  const authStatus = useAppStore((s) => s.authStatus);
  const firstRunActive = useInboxStore((s) => s.firstRunActive);
  const activeView = useAppStore((s) => s.activeView);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);

  const reviewOpen = useReviewStore((s) => s.open);
  const systemLogOpen = useSystemLogStore((s) => s.dockOpen);
  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);
  const quickOpenPopoverOpen = useWorkbenchStore((s) => s.quickOpenPopoverOpen);
  const explorerOpen = useWorkbenchStore((s) => s.explorerOpen);

  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
    () => getNarrowMediaQueryList()?.matches ?? false,
  );

  const prevNarrowRef = useRef<boolean | null>(null);
  const savedDesktopCollapsedRef = useRef<boolean>(diffPaneCollapsed);
  const layerStackRef = useRef<LayerEntry[]>([]);
  const prevLayerStatesRef = useRef<Partial<Record<NavigationLayerId, boolean>>>({});

  // Sync actual open order of non-modal layers (track underlying open state so switching views
  // does not pop and re-push an already-open diff-pane/file-explorer above newer layers)
  useEffect(() => {
    const currentStates: Record<NavigationLayerId, boolean> = {
      'full-review': reviewOpen,
      'system-log': systemLogOpen,
      'quick-open': quickOpenPopoverOpen,
      'workbench-maximized': workbenchMaximized && !diffPaneCollapsed,
      'mobile-drawer': mobileDrawerOpen,
      'narrow-diff': isNarrowViewport && splitActivePane === 'diff',
      inbox: activeView === 'inbox',
      assets: activeView === 'assets',
      settings: activeView === 'settings',
      'file-explorer': !isNarrowViewport && !diffPaneCollapsed && explorerOpen,
      'diff-pane': !isNarrowViewport && !diffPaneCollapsed,
    };

    const prev = prevLayerStatesRef.current;
    const stack = layerStackRef.current;

    // Push lower-priority layers first so higher-priority layers opened in the same render
    // (e.g. full-review + workbench-maximized + diff-pane) sit on top of the LIFO Esc stack.
    for (let idx = FALLBACK_ESC_ORDER.length - 1; idx >= 0; idx -= 1) {
      const id = FALLBACK_ESC_ORDER[idx]!;
      const wasOpen = prev[id] === true;
      const nowOpen = currentStates[id];
      if (!wasOpen && nowOpen) {
        const existingIdx = stack.findIndex((entry) => entry.id === id);
        if (existingIdx >= 0) {
          stack.splice(existingIdx, 1);
        }
        stack.push({ id, trigger: captureActiveElement() });
      } else if (wasOpen && !nowOpen) {
        const existingIdx = stack.findIndex((entry) => entry.id === id);
        if (existingIdx >= 0) {
          stack.splice(existingIdx, 1);
        }
      }
      prev[id] = nowOpen;
    }
  }, [
    activeView,
    diffPaneCollapsed,
    explorerOpen,
    isNarrowViewport,
    mobileDrawerOpen,
    quickOpenPopoverOpen,
    reviewOpen,
    splitActivePane,
    systemLogOpen,
    workbenchMaximized,
  ]);

  // 1024px <-> 1023px responsive viewport sync preserving per-channel memory
  useEffect(() => {
    const mql = getNarrowMediaQueryList();
    if (mql === null) {
      return;
    }
    const isActiveFullWidthReview = (): boolean => {
      const appState = useAppStore.getState();
      return (
        useWorkbenchStore.getState().workbenchMaximized &&
        !appState.diffPaneCollapsed &&
        appState.activeView === 'workspaces'
      );
    };
    if (prevNarrowRef.current === null) {
      prevNarrowRef.current = mql.matches;
      setIsNarrowViewport(mql.matches);
      if (mql.matches) {
        savedDesktopCollapsedRef.current = useAppStore.getState().diffPaneCollapsed;
        if (isActiveFullWidthReview()) {
          setDiffPaneCollapsed(false, { explicit: false });
          setSplitActivePane('diff');
        } else {
          setDiffPaneCollapsed(true, { explicit: false });
        }
      }
    }
    const syncNarrowState = (nextNarrow: boolean): void => {
      const prevNarrow = prevNarrowRef.current;
      if (prevNarrow !== nextNarrow) {
        const activeFullReview = isActiveFullWidthReview();
        if (!prevNarrow && nextNarrow) {
          savedDesktopCollapsedRef.current = useAppStore.getState().diffPaneCollapsed;
          if (activeFullReview) {
            setDiffPaneCollapsed(false, { explicit: false });
            setSplitActivePane('diff');
          } else {
            if (useReviewStore.getState().open) {
              useReviewStore.getState().closeReview();
            }
            if (useWorkbenchStore.getState().workbenchMaximized) {
              useWorkbenchStore.getState().setWorkbenchMaximized(false);
            }
            setDiffPaneCollapsed(true, { explicit: false });
            setSplitActivePane('stream');
          }
        } else if (prevNarrow && !nextNarrow) {
          const chId = useChatStore.getState().selectedChannelId;
          const savedForChannel =
            chId !== null ? !useWorkbenchStore.getState().getChannelState(chId).open : savedDesktopCollapsedRef.current;
          setDiffPaneCollapsed(activeFullReview ? false : savedForChannel, { explicit: false });
          setMobileDrawerOpen(false);
          setSplitActivePane('stream');
        }
        prevNarrowRef.current = nextNarrow;
      }
      setIsNarrowViewport(nextNarrow);
    };
    const onChange = (event: MediaQueryListEvent): void => {
      syncNarrowState(event.matches);
    };
    const onResize = (): void => {
      syncNarrowState(mql.matches);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
    }
    if (typeof globalThis.window !== 'undefined') {
      globalThis.window.addEventListener('resize', onResize);
    }
    return () => {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', onChange);
      }
      if (typeof globalThis.window !== 'undefined') {
        globalThis.window.removeEventListener('resize', onResize);
      }
    };
  }, [setDiffPaneCollapsed, setMobileDrawerOpen, setSplitActivePane]);

  // Global Studio Keyboard Shortcuts & LIFO Escape
  useEffect(() => {
    if (
      authStatus !== 'authenticated' ||
      firstRunActive ||
      typeof globalThis.window === 'undefined'
    ) {
      return;
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
        return;
      }
      if (
        useAppStore.getState().authStatus !== 'authenticated' ||
        useInboxStore.getState().firstRunActive
      ) {
        return;
      }

      const paletteOpen = usePaletteStore.getState().open;
      const modalOpen = hasOpenModalDialog();

      if (event.key === 'Escape') {
        // Modals, drawers, and CommandDialog handle their own Escape in capture/document phase.
        if (modalOpen) {
          return;
        }
        if (paletteOpen) {
          usePaletteStore.getState().closePalette();
          return;
        }
        // Do not hijack Escape from an active local input/textarea if another non-modal layer is below
        // unless nothing else handled it and it's not a rename input (rename calls preventDefault).
        const isEscGuarded = (layerId: NavigationLayerId): boolean => {
          const source = useAppStore.getState().unsavedDraftSource;
          return (
            (layerId === 'settings' && source === 'roster') ||
            (layerId === 'assets' && source === 'assets')
          );
        };

        const stack = layerStackRef.current;
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          const entry = stack[i]!;
          if (isLayerCurrentlyOpen(entry.id, isNarrowViewport)) {
            const guarded = isEscGuarded(entry.id);
            event.preventDefault();
            if (!guarded) {
              stack.splice(i, 1);
            }
            closeLayer(entry.id);
            if (!guarded) {
              restoreLayerFocus(entry.trigger);
            }
            return;
          }
          if (!isLayerStateActive(entry.id, isNarrowViewport)) {
            stack.splice(i, 1);
          }
        }

        // Fallback if a layer was already open prior to effect registration
        for (const id of FALLBACK_ESC_ORDER) {
          if (isLayerCurrentlyOpen(id, isNarrowViewport)) {
            const guarded = isEscGuarded(id);
            event.preventDefault();
            closeLayer(id);
            if (!guarded) {
              restoreLayerFocus(null);
            }
            return;
          }
        }
        return;
      }

      const mod = event.ctrlKey || event.metaKey;
      if (!mod) {
        return;
      }

      const key = event.key.toLowerCase();

      // Mod+K toggles command palette over non-modal surfaces/popovers, but must NOT pierce an open Modal/Drawer (M17-006)
      if (key === 'k' && !event.shiftKey && !event.altKey) {
        if (!paletteOpen && hasOpenNonPaletteModalDialog()) {
          return;
        }
        event.preventDefault();
        usePaletteStore.getState().togglePalette();
        return;
      }

      // Do not allow other global shortcuts to pierce through open modal dialogs (Contract 3.7)
      if (modalOpen || paletteOpen) {
        return;
      }

      if (event.altKey) {
        return;
      }

      // Mod+Shift+\ full review (also handles '|' on some keyboard layouts)
      if (event.shiftKey && (event.key === '\\' || event.key === '|' || event.code === 'Backslash')) {
        event.preventDefault();
        openFullReview();
        return;
      }

      if (key === 'n' && !event.shiftKey) {
        event.preventDefault();
        createNewThread();
        return;
      }

      if ((key === '1' || key === '2' || key === '3' || key === '4') && !event.shiftKey) {
        event.preventDefault();
        switchSurface(Number(key) as 1 | 2 | 3 | 4);
        return;
      }

      if (key === 'b' && !event.shiftKey) {
        // Preserve native bold or text editing only if not globally bound; Studio binds Mod+B globally.
        if (isEditableElement(event.target) && (event.target as HTMLElement).isContentEditable) {
          return;
        }
        event.preventDefault();
        const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
        const activeEl = doc?.activeElement ?? null;
        const sidebarEl = doc?.getElementById('left-sidebar') ?? null;
        const focusInsideSidebar =
          activeEl === null ||
          activeEl === doc?.body ||
          activeEl === doc?.documentElement ||
          (sidebarEl !== null && sidebarEl.contains(activeEl));

        if (isNarrowViewportNow()) {
          const nextOpen = !useAppStore.getState().mobileDrawerOpen;
          setMobileDrawerOpen(nextOpen);
          if (!nextOpen && focusInsideSidebar) {
            restoreLayerFocus(null);
          }
        } else {
          const nextCollapsed = !useAppStore.getState().sidebarCollapsed;
          setSidebarCollapsed(nextCollapsed);
          if (nextCollapsed && focusInsideSidebar) {
            restoreLayerFocus(null);
          }
        }
        return;
      }

      if ((event.key === '\\' || event.code === 'Backslash') && !event.shiftKey) {
        event.preventDefault();
        toggleEvidencePane();
      }
    };

    globalThis.window.addEventListener('keydown', onKeyDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown);
    };
  }, [authStatus, firstRunActive, isNarrowViewport, setMobileDrawerOpen, setSidebarCollapsed]);

  return { isNarrowViewport };
}
