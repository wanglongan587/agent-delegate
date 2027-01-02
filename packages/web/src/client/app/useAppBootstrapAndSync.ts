import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiClientError } from '../shared/api/api-types.js';
import { bootstrapTokenFromLocation, extractTokenFromHash } from '../shared/api/auth.js';
import { resolveChannelPlan } from '../shared/lib/plan-selector.js';
import { applyThemePreferenceToDocument, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';
import { useInboxStore } from './inbox/inbox-store.js';

interface UseAppBootstrapAndSyncOptions {
  readonly isNarrowViewport: boolean;
  readonly toastStackRef: RefObject<HTMLElement | null>;
}

export function useAppBootstrapAndSync({
  isNarrowViewport,
  toastStackRef,
}: UseAppBootstrapAndSyncOptions): {
  readonly wsEverConnected: boolean;
  readonly browserOffline: boolean;
} {
  const authStatus = useAppStore((s) => s.authStatus);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const themePreference = useAppStore((s) => s.themePreference);
  const activeView = useAppStore((s) => s.activeView);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const loading = useAppStore((s) => s.loading);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const notifications = useAppStore((s) => s.notifications);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const firstRunActive = useInboxStore((s) => s.firstRunActive);

  const bootstrapAuth = useAppStore((s) => s.bootstrapAuth);
  const loadInitialData = useAppStore((s) => s.loadInitialData);
  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const loadWorkspaceWorktrees = useAppStore((s) => s.loadWorkspaceWorktrees);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);

  const bootStartedRef = useRef(false);
  const initialLoadTriggeredRef = useRef(false);
  const loadedWorkspacesRef = useRef<Set<string>>(new Set());
  const bgLoadedWorkspacesRef = useRef<Set<string>>(new Set());
  const lastAttemptedWorkspaceRef = useRef<string | null>(null);
  const lastChannelIdRef = useRef<string | null>(null);
  const autoExpandedDeliveryRef = useRef<Set<string>>(new Set());
  const lastAutoExpandEvalRef = useRef<{ channelId: string | null; activeView: string }>({
    channelId: null,
    activeView: 'workspaces',
  });
  const [wsEverConnected, setWsEverConnected] = useState(false);
  const [browserOffline, setBrowserOffline] = useState<boolean>(
    () => typeof globalThis.navigator !== 'undefined' && globalThis.navigator.onLine === false,
  );

  const hasNotifications = notifications.length > 0;
  useLayoutEffect(() => {
    const el = toastStackRef.current;
    if (!hasNotifications || el === null || typeof globalThis.window === 'undefined') {
      return;
    }
    const win = globalThis.window;
    const doc = el.ownerDocument;
    const isVisible = (node: Element): node is HTMLElement => {
      if (!(node instanceof HTMLElement)) {
        return false;
      }
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return false;
      }
      const style = win.getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };

    const syncOffsets = (): void => {
      const vw = win.innerWidth;
      const vh = win.innerHeight;
      if (firstRunActive) {
        el.style.setProperty('--v6-toast-top-offset', '0px');
        el.style.setProperty('--v6-toast-bottom-offset', '0px');
        return;
      }
      if (vw < 768) {
        let bottomOccupied = 0;
        const bottomCandidates = doc.querySelectorAll(
          '.composer-wrap, .composer-shell-main, .composer-primary-cta, .v6-plan-dock',
        );
        for (const node of bottomCandidates) {
          if (!isVisible(node)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.bottom >= vh - 8 && rect.top < vh) {
            const occ = Math.ceil(vh - rect.top);
            if (occ > bottomOccupied && occ < vh * 0.55) {
              bottomOccupied = occ;
            }
          }
        }
        el.style.setProperty('--v6-toast-bottom-offset', `${bottomOccupied}px`);
        el.style.setProperty('--v6-toast-top-offset', '0px');
      } else {
        let topOccupied = 0;
        const topCandidates = doc.querySelectorAll(
          '#center-header, .stage-header, .desk-head, #room-queue, .connection-status-banner',
        );
        for (const node of topCandidates) {
          if (!isVisible(node)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.top <= Math.max(200, vh * 0.25) && rect.bottom > 0 && rect.bottom <= vh * 0.38) {
            const occ = Math.ceil(rect.bottom);
            if (occ > topOccupied) {
              topOccupied = occ;
            }
          }
        }
        el.style.setProperty('--v6-toast-top-offset', `${topOccupied}px`);
        el.style.setProperty('--v6-toast-bottom-offset', '0px');
      }
    };

    syncOffsets();
    win.addEventListener('resize', syncOffsets);
    let ro: ResizeObserver | null = null;
    if (typeof win.ResizeObserver === 'function') {
      ro = new win.ResizeObserver(syncOffsets);
      ro.observe(doc.documentElement);
      for (const node of doc.querySelectorAll(
        '#center-header, .stage-header, .desk-head, #room-queue, .composer-wrap, .composer-shell-main, .v6-plan-dock',
      )) {
        if (node instanceof HTMLElement) {
          ro.observe(node);
        }
      }
    }
    return () => {
      win.removeEventListener('resize', syncOffsets);
      ro?.disconnect();
    };
  }, [
    hasNotifications,
    activeView,
    selectedChannelId,
    firstRunActive,
    workbenchMaximized,
    diffPaneCollapsed,
    isNarrowViewport,
    splitActivePane,
    toastStackRef,
  ]);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      setWsEverConnected(false);
      return;
    }
    if (wsStatus === 'LIVE' || wsStatus === 'REPLAYING') {
      setWsEverConnected(true);
    }
  }, [authStatus, wsStatus]);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') {
      return;
    }
    const onOffline = (): void => setBrowserOffline(true);
    const onOnline = (): void => setBrowserOffline(false);
    globalThis.window.addEventListener('offline', onOffline);
    globalThis.window.addEventListener('online', onOnline);
    return () => {
      globalThis.window.removeEventListener('offline', onOffline);
      globalThis.window.removeEventListener('online', onOnline);
    };
  }, []);

  useEffect(() => {
    applyThemePreferenceToDocument(themePreference);
  }, [themePreference]);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') {
      return;
    }
    const onStorage = (ev: StorageEvent): void => {
      if (ev.key === 'color-scheme') {
        const val = ev.newValue === 'light' || ev.newValue === 'dark' ? ev.newValue : 'system';
        setThemePreference(val);
      }
    };
    globalThis.window.addEventListener('storage', onStorage);

    const mql =
      typeof globalThis.window.matchMedia === 'function'
        ? globalThis.window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const onSystemChange = (): void => {
      if (useAppStore.getState().themePreference === 'system') {
        setThemePreference('system');
      }
    };
    mql?.addEventListener?.('change', onSystemChange);

    return () => {
      globalThis.window.removeEventListener('storage', onStorage);
      mql?.removeEventListener?.('change', onSystemChange);
    };
  }, [setThemePreference]);

  useEffect(() => {
    if (bootStartedRef.current) {
      return;
    }
    bootStartedRef.current = true;
    void bootstrapAuth();
  }, [bootstrapAuth]);

  useEffect(() => {
    if (typeof globalThis.window === 'undefined') {
      return;
    }
    const onHashChange = (): void => {
      const hash = globalThis.location?.hash ?? '';
      const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
      const hasTokenFragment =
        rawHash.trim().length > 0 && new URLSearchParams(rawHash).has('token');
      const extracted = extractTokenFromHash(hash);
      if (hasTokenFragment) {
        bootstrapTokenFromLocation();
      }
      const state = useAppStore.getState();
      if (state.authStatus === 'authenticated' || state.authStatus === 'checking') {
        return;
      }
      if (extracted !== null) {
        void state.bootstrapAuth();
      }
    };
    globalThis.window.addEventListener('hashchange', onHashChange);
    return () => {
      globalThis.window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  useEffect(() => {
    const liveIds = new Set(workspaces.map((w) => w.id));
    for (const id of loadedWorkspacesRef.current) {
      if (!liveIds.has(id)) loadedWorkspacesRef.current.delete(id);
    }
    for (const id of bgLoadedWorkspacesRef.current) {
      if (!liveIds.has(id)) bgLoadedWorkspacesRef.current.delete(id);
    }
    if (
      lastAttemptedWorkspaceRef.current !== null &&
      !liveIds.has(lastAttemptedWorkspaceRef.current)
    ) {
      lastAttemptedWorkspaceRef.current = null;
    }
  }, [workspaces]);

  useEffect(() => {
    if (authStatus !== 'authenticated' || !initialDataLoaded) {
      return;
    }
    const inbox = useInboxStore.getState();
    if (useAppStore.getState().workspaces.length === 0) {
      inbox.closeTodoDrawer();
      useAppStore.getState().setWorkspaceImportOpen(false);
      useAppStore.getState().closeTopologyModal();
      useReviewStore.getState().closeReview();
      inbox.enterFirstRun();
    }
    void inbox.refresh().catch(() => {});
  }, [authStatus, initialDataLoaded, workspaces.length]);

  useEffect(() => {
    if (authStatus !== 'authenticated' || typeof globalThis.document === 'undefined') {
      return;
    }
    const inbox = useInboxStore.getState();
    inbox.noteReturnFromAway();
    useAppStore.getState().tickClock();
    let lastWsRefreshAt = 0;
    const maybeRefreshWorkspaces = (): void => {
      const now = Date.now();
      if (now - lastWsRefreshAt < 2000) {
        return;
      }
      lastWsRefreshAt = now;
      void useAppStore
        .getState()
        .refreshWorkspaces()
        .catch(() => {});
    };
    const onVisibility = (): void => {
      useAppStore.getState().tickClock();
      if (globalThis.document.visibilityState === 'visible') {
        inbox.noteReturnFromAway();
        inbox.tick();
        maybeRefreshWorkspaces();
      } else {
        inbox.noteHidden();
      }
    };
    const onFocus = (): void => {
      maybeRefreshWorkspaces();
    };
    globalThis.document.addEventListener('visibilitychange', onVisibility);
    globalThis.window?.addEventListener('focus', onFocus);
    const timer = setInterval(() => {
      useAppStore.getState().tickClock();
      inbox.tick();
      if (globalThis.document.visibilityState === 'visible') {
        inbox.markActive();
      }
    }, 60_000);
    return () => {
      globalThis.document.removeEventListener('visibilitychange', onVisibility);
      globalThis.window?.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [authStatus]);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      initialLoadTriggeredRef.current = false;
      loadedWorkspacesRef.current.clear();
      bgLoadedWorkspacesRef.current.clear();
      lastAttemptedWorkspaceRef.current = null;
      return;
    }
    if (!initialLoadTriggeredRef.current && !loading) {
      initialLoadTriggeredRef.current = true;
      void loadInitialData().catch((err) => {
        initialLoadTriggeredRef.current = false;
        pushNotification(
          'error',
          '初始化加载失败',
          err instanceof Error ? err.message : '无法加载工作台数据。',
        );
      });
      void loadDriversModels(false).catch(() => {});
    }
  }, [authStatus, loading, loadInitialData, loadDriversModels, pushNotification]);

  useEffect(() => {
    if (authStatus !== 'authenticated' || selectedWorkspaceId === null) {
      lastAttemptedWorkspaceRef.current = null;
      return;
    }
    const alreadyLoaded =
      loadedWorkspacesRef.current.has(selectedWorkspaceId) &&
      channelsByWorkspace[selectedWorkspaceId] !== undefined &&
      plansByWorkspace[selectedWorkspaceId] !== undefined;
    if (alreadyLoaded || lastAttemptedWorkspaceRef.current === selectedWorkspaceId) {
      return;
    }
    const targetWorkspaceId = selectedWorkspaceId;
    lastAttemptedWorkspaceRef.current = targetWorkspaceId;
    loadedWorkspacesRef.current.add(targetWorkspaceId);
    void Promise.all([
      loadWorkspaceChannels(targetWorkspaceId).then((channels) => {
        if (
          channels.length > 0 &&
          useChatStore.getState().selectedChannelId === null &&
          useAppStore.getState().selectedWorkspaceId === targetWorkspaceId &&
          useAppStore.getState().activeView === 'workspaces' &&
          useReviewStore.getState().pendingNavTarget === null
        ) {
          void useChatStore
            .getState()
            .selectChannel(channels[0]!.id)
            .catch(() => {});
        }
        return channels;
      }),
      loadWorkspacePlans(targetWorkspaceId),
    ]).catch((err) => {
      loadedWorkspacesRef.current.delete(targetWorkspaceId);
      const workspaceGone =
        (err instanceof ApiClientError &&
          (err.status === 404 || err.code === 'WORKSPACE_NOT_FOUND')) ||
        useAppStore.getState().isWorkspaceUnavailable(targetWorkspaceId) ||
        !useAppStore.getState().workspaces.some((w) => w.id === targetWorkspaceId);
      if (workspaceGone) {
        return;
      }
      pushNotification(
        'warning',
        '工作空间加载警告',
        err instanceof Error ? err.message : '无法加载工作空间频道或执行计划。',
      );
    });
  }, [
    authStatus,
    selectedWorkspaceId,
    channelsByWorkspace,
    plansByWorkspace,
    loadWorkspaceChannels,
    loadWorkspacePlans,
    pushNotification,
  ]);

  useEffect(() => {
    if (authStatus !== 'authenticated' || !initialDataLoaded || workspaces.length === 0) {
      return;
    }
    for (const ws of workspaces) {
      if (ws.id === selectedWorkspaceId) {
        continue;
      }
      const alreadyLoaded =
        channelsByWorkspace[ws.id] !== undefined && plansByWorkspace[ws.id] !== undefined;
      if (alreadyLoaded) {
        bgLoadedWorkspacesRef.current.add(ws.id);
        continue;
      }
      if (bgLoadedWorkspacesRef.current.has(ws.id)) {
        continue;
      }
      bgLoadedWorkspacesRef.current.add(ws.id);
      void Promise.all([loadWorkspaceChannels(ws.id), loadWorkspacePlans(ws.id)]).catch(() => {});
    }
  }, [
    authStatus,
    initialDataLoaded,
    workspaces,
    selectedWorkspaceId,
    channelsByWorkspace,
    plansByWorkspace,
    loadWorkspaceChannels,
    loadWorkspacePlans,
  ]);

  const selectedWorkspaceKind =
    selectedWorkspaceId !== null
      ? (workspaces.find((w) => w.id === selectedWorkspaceId)?.kind ?? null)
      : null;

  useEffect(() => {
    if (
      authStatus !== 'authenticated' ||
      selectedWorkspaceId === null ||
      selectedWorkspaceKind === null
    ) {
      return;
    }
    if (selectedWorkspaceKind !== 'virtual') {
      const isCollapsed = useAppStore.getState().diffPaneCollapsed;
      void loadWorkspaceDiff(selectedWorkspaceId, {
        scope: 'working_tree',
        ...(selectedChannelId !== null ? { channelId: selectedChannelId } : {}),
        ...(isCollapsed ? { statOnly: true } : {}),
      }).catch(() => {});
    }
    if (selectedWorkspaceKind === 'git') {
      void loadWorkspaceWorktrees(selectedWorkspaceId).catch(() => {});
    }
  }, [
    authStatus,
    selectedWorkspaceId,
    selectedWorkspaceKind,
    selectedChannelId,
    loadWorkspaceWorktrees,
    loadWorkspaceDiff,
  ]);

  useEffect(() => {
    if (authStatus !== 'authenticated' || selectedWorkspaceId === null) {
      return;
    }
    const reviewState = useReviewStore.getState();
    const pendingNav = reviewState.pendingNavTarget;
    const pendingIntentMatches =
      reviewState.open &&
      pendingNav !== null &&
      pendingNav.workspaceId === selectedWorkspaceId &&
      (pendingNav.channelId === null || pendingNav.channelId === selectedChannelId);
    const committedIntentMatches = (chId: string): boolean =>
      reviewState.open &&
      reviewState.workspaceId === selectedWorkspaceId &&
      reviewState.channelId === chId;

    const channels = channelsByWorkspace[selectedWorkspaceId] ?? [];
    const activeChannel = channels.find((c) => c.id === selectedChannelId);
    if (activeChannel === undefined) {
      if (lastAutoExpandEvalRef.current.channelId !== null) {
        autoExpandedDeliveryRef.current.delete(lastAutoExpandEvalRef.current.channelId);
      }
      lastAutoExpandEvalRef.current = { channelId: null, activeView };
      lastChannelIdRef.current = null;
      if (pendingIntentMatches) {
        return;
      }
      const wb = useWorkbenchStore.getState();
      wb.setWorkbenchMaximized(false);
      wb.setQuickOpenPopoverOpen(false);
      setDiffPaneCollapsed(true, { explicit: false });
      setSplitActivePane('stream');
      return;
    }

    if (lastChannelIdRef.current !== activeChannel.id) {
      const prevChannelId = lastChannelIdRef.current;
      lastChannelIdRef.current = activeChannel.id;
      const wb = useWorkbenchStore.getState();
      const preserveReviewTarget = pendingIntentMatches || committedIntentMatches(activeChannel.id);

      if (preserveReviewTarget) {
        wb.setQuickOpenPopoverOpen(false);
        setDiffPaneCollapsed(false, { explicit: false });
        if (isNarrowViewport) {
          setSplitActivePane('diff');
        }
      } else {
        wb.setWorkbenchMaximized(false);
        wb.setQuickOpenPopoverOpen(false);
        if (prevChannelId !== null) {
          if (usePlanStore.getState().selectedSubtaskId !== null) {
            usePlanStore.getState().selectSubtask(null);
          }
          if (useAppStore.getState().activeDiffSnapshotId !== null) {
            useAppStore.getState().setActiveDiffSnapshotId(null);
          }
        }
        if (
          reviewState.open &&
          (reviewState.channelId !== activeChannel.id ||
            reviewState.workspaceId !== selectedWorkspaceId)
        ) {
          reviewState.closeReview();
        }
        const savedOpen = wb.getChannelState(activeChannel.id).open;
        if (isNarrowViewport) {
          setDiffPaneCollapsed(true, { explicit: false });
          setSplitActivePane('stream');
        } else {
          setDiffPaneCollapsed(!savedOpen, { explicit: false });
          if (!savedOpen) {
            setSplitActivePane('stream');
          }
        }
      }
    }

    const resolved = resolveChannelPlan({
      workspaceId: selectedWorkspaceId,
      channelId: activeChannel.id,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    });

    if (resolved.planId !== null && selectedPlanId !== resolved.planId) {
      void selectPlan(resolved.planId).catch((err) => {
        pushNotification(
          'warning',
          '执行计划加载警告',
          err instanceof Error ? err.message : '无法加载当前频道的执行计划。',
        );
      });
    }

    const prevEval = lastAutoExpandEvalRef.current;
    if (prevEval.channelId !== null && prevEval.channelId !== activeChannel.id) {
      autoExpandedDeliveryRef.current.delete(prevEval.channelId);
    }
    if (activeView !== 'workspaces') {
      if (prevEval.channelId !== null) {
        autoExpandedDeliveryRef.current.delete(prevEval.channelId);
      }
      autoExpandedDeliveryRef.current.delete(activeChannel.id);
    }
    lastAutoExpandEvalRef.current = { channelId: activeChannel.id, activeView };

    if (
      activeView === 'workspaces' &&
      !isNarrowViewport &&
      activeChannel.type === 'planner' &&
      typeof globalThis.window !== 'undefined' &&
      globalThis.window.innerWidth >= 1660 &&
      !autoExpandedDeliveryRef.current.has(activeChannel.id)
    ) {
      const wb = useWorkbenchStore.getState();
      const explicitlyCollapsed =
        useAppStore.getState().diffPaneExplicitlyCollapsed ||
        wb.channels[activeChannel.id]?.open === false;
      const userFullReviewActive = wb.workbenchMaximized || useReviewStore.getState().open;
      if (
        resolved.plan?.status === 'ready_to_merge' &&
        !explicitlyCollapsed &&
        !userFullReviewActive
      ) {
        autoExpandedDeliveryRef.current.add(activeChannel.id);
        useAppStore.getState().setActiveDiffScope('all_plan');
        wb.openAllChangesTab(activeChannel.id);
      }
    }
  }, [
    authStatus,
    activeView,
    selectedWorkspaceId,
    channelsByWorkspace,
    plansByWorkspace,
    planDetailsById,
    selectedChannelId,
    selectedPlanId,
    isNarrowViewport,
    setDiffPaneCollapsed,
    setSplitActivePane,
    selectPlan,
    pushNotification,
  ]);

  return { wsEverConnected, browserOffline };
}
