import { RefreshCw, WifiOff, X } from 'lucide-react';
import { type ReactElement, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TokenGate } from './components/auth/TokenGate.js';
import { WorkspaceCommandPalette } from './components/command/WorkspaceCommandPalette.js';
import { CenterStream } from './components/layout/CenterStream.js';
import { LeftSidebar } from './components/layout/LeftSidebar.js';
import { RightWorkbench } from './components/layout/RightWorkbench.js';
import { StageHeader } from './components/layout/StageHeader.js';
import { WorkspaceImportDialog } from './components/layout/WorkspaceImportDialog.js';
import { MemoryRulesView } from './components/assets/MemoryRulesView.js';
import { FirstRunView } from './components/firstrun/FirstRunView.js';
import { AwayLandingBanner } from './components/inbox/AwayLandingBanner.js';
import { InboxView } from './components/inbox/InboxView.js';
import { TodoDrawer } from './components/inbox/TodoDrawer.js';
import { UnsavedChangesDialog } from './components/modals/UnsavedChangesDialog.js';
import { ReviewDialogs } from './components/review/ReviewDialogs.js';
import { Button } from './shared/ui/index.js';
import { SettingsView } from './components/views/SettingsView.js';
import { restoreFocusToVisibleTarget, useStudioNavigation } from './hooks/useStudioNavigation.js';
import { bootstrapTokenFromLocation, extractTokenFromHash } from './shared/api/auth.js';
import { resolveChannelPlan } from './shared/lib/plan-selector.js';
import { applyThemePreferenceToDocument, getSharedWsClient, useAppStore } from './shared/state/app-store.js';
import { useChatStore } from './stores/chat-store.js';
import { useInboxStore } from './stores/inbox-store.js';
import { usePlanStore } from './stores/plan-store.js';
import { useReviewStore } from './stores/review-store.js';
import { useWorkbenchStore } from './stores/workbench-store.js';

export function App(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const token = useAppStore((s) => s.token);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const themePreference = useAppStore((s) => s.themePreference);
  const activeView = useAppStore((s) => s.activeView);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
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
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const dismissNotification = useAppStore((s) => s.dismissNotification);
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

  const { isNarrowViewport } = useStudioNavigation();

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
  const toastStackRef = useRef<HTMLElement | null>(null);
  const [wsEverConnected, setWsEverConnected] = useState(false);
  const [browserOffline, setBrowserOffline] = useState<boolean>(
    () => typeof globalThis.navigator !== 'undefined' && globalThis.navigator.onLine === false,
  );

  // Dynamically position the centered toast stack clear of visible top headers / room queue
  // (desktop) and above the visible composer / send button (mobile).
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
  }, [hasNotifications, activeView, selectedChannelId, firstRunActive, workbenchMaximized, diffPaneCollapsed, isNarrowViewport, splitActivePane]);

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
      const hasTokenFragment = rawHash.trim().length > 0 && new URLSearchParams(rawHash).has('token');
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
    if (authStatus !== 'authenticated' || !initialDataLoaded) {
      return;
    }
    const inbox = useInboxStore.getState();
    if (useAppStore.getState().workspaces.length === 0) {
      inbox.enterFirstRun();
    }
    void inbox.refresh().catch(() => {});
  }, [authStatus, initialDataLoaded, workspaces.length]);

  // M2 简报与落地页规则（07 §2 / §4 S1）：离开时长来自本地持久化的最后活跃时间，只做应用内提示。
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
      void useAppStore.getState().refreshWorkspaces().catch(() => {});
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
    if (alreadyLoaded) {
      return;
    }
    if (lastAttemptedWorkspaceRef.current === selectedWorkspaceId) {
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
          void useChatStore.getState().selectChannel(channels[0]!.id).catch(() => {});
        }
        return channels;
      }),
      loadWorkspacePlans(targetWorkspaceId),
    ]).catch((err) => {
      loadedWorkspacesRef.current.delete(targetWorkspaceId);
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

  // Preload secondary workspaces' channels & plans on boot so cross-workspace pinned items and
  // expanded workspace lists are populated on first open instead of looking blank (M05-002).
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
      void Promise.all([
        loadWorkspaceChannels(ws.id),
        loadWorkspacePlans(ws.id),
      ]).catch(() => {
        // Silent for background prefetch; explicit workspace click / retry surfaces errors.
      });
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
    if (authStatus !== 'authenticated' || selectedWorkspaceId === null || selectedWorkspaceKind === null) {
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

  // Restore per-channel workbench open/collapsed memory on channel switch; load plan detail if present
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
      const preserveReviewTarget =
        pendingIntentMatches || committedIntentMatches(activeChannel.id);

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

    // 宽屏 (>=1660px) 待验收交付线程：离开频道/视图后重新评估，未手动折叠过证据台时自动展开到计划变更（07 §2 / D3-A / D-49）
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

  if (authStatus !== 'authenticated') {
    return (
      <div className="app-shell app-shell-auth">
        <TokenGate />
      </div>
    );
  }

  const notificationStack =
    notifications.length > 0 ? (
      <aside ref={toastStackRef} aria-label="通知" className="toast-stack v6-toasts">
        {notifications.slice(-4).map((item) => {
          const isAttendOrError = item.level === 'attend' || item.level === 'error';
          const dataLevel = isAttendOrError ? 'attend' : item.level;
          return (
          <div
            key={item.id}
            role={isAttendOrError ? 'alert' : 'status'}
            className="toast toast-card v6-toast"
            data-level={dataLevel}
          >
            <span
              className={`mark ${isAttendOrError ? 'mark--attend' : 'mark--done'}`}
              aria-hidden="true"
            />
            <div className="stack-xs min-w-0">
              <strong className="v6-toast-title">{item.title}</strong>
              <span className="v6-toast-desc">{item.message}</span>
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`关闭通知：${item.title}`}
              onClick={() => dismissNotification(item.id)}
            >
              <X size={14} strokeWidth={1.5} />
            </Button>
          </div>
          );
        })}
      </aside>
    ) : null;

  // M2 真首启（07 §4 S8）：无侧栏、无仓库、无引擎数；意图入口在选完项目之后。
  if (firstRunActive) {
    return (
      <div className="app-shell app-shell--firstrun">
        <FirstRunView />
        {notificationStack}
      </div>
    );
  }

  const effectiveView = activeView;
  const showConnectionBanner =
    browserOffline ||
    wsStatus === 'AUTH_ERROR' ||
    (wsEverConnected && (wsStatus === 'DISCONNECTED' || wsStatus === 'CONNECTING'));
  const connectionBannerText = browserOffline
    ? '当前处于离线状态，实时事件同步已暂停；恢复网络后将自动重连。'
    : wsStatus === 'AUTH_ERROR'
      ? '实时连接认证失效，请重新验证访问令牌或刷新页面。'
      : wsStatus === 'CONNECTING'
        ? '正在重新连接本地守护进程以恢复实时同步…'
        : '与本地守护进程的实时连接已断开，页面仍可浏览已加载内容。';
  const isFullWidthReview =
    effectiveView === 'workspaces' && workbenchMaximized && !diffPaneCollapsed;

  const showStageHeader =
    effectiveView === 'assets' ||
    effectiveView === 'settings' ||
    (!isFullWidthReview &&
      effectiveView === 'workspaces' &&
      isNarrowViewport &&
      splitActivePane === 'diff');

  return (
    <div
      className={`app-shell${isFullWidthReview ? ' app-shell--review-full' : ''}`}
      data-split-pane={splitActivePane}
      data-active-view={effectiveView}
    >
      <div className="app-body">
        <div
          id="sidebar-backdrop"
          className={`sidebar-backdrop${mobileDrawerOpen ? ' is-open' : ''}`}
          aria-hidden="true"
          onClick={() => {
            setMobileDrawerOpen(false);
            restoreFocusToVisibleTarget(
              null,
              '#center-header #btn-toggle-sidebar, #stage-header #btn-toggle-sidebar, .desk-head #btn-toggle-sidebar',
            );
          }}
        />

        {effectiveView !== 'settings' && !isFullWidthReview ? <LeftSidebar /> : null}

        <main className="main-stage">
          {showStageHeader ? <StageHeader /> : null}
          {showConnectionBanner ? (
            <div
              className="connection-status-banner"
              data-testid="connection-status-banner"
              data-ws-status={browserOffline ? 'OFFLINE' : wsStatus}
              role="status"
              aria-live="polite"
            >
              <span className="connection-status-text">
                <WifiOff size={14} strokeWidth={1.6} aria-hidden="true" />
                <span>{connectionBannerText}</span>
              </span>
              <Button
                size="sm"
                variant="ghost"
                data-act="reconnect-daemon"
                onClick={() => {
                  if (token !== null) {
                    getSharedWsClient().connect(token);
                  }
                  void loadInitialData().catch(() => {});
                  void useInboxStore.getState().refresh().catch(() => {});
                }}
              >
                <RefreshCw size={13} strokeWidth={1.6} aria-hidden="true" />
                <span>重新连接</span>
              </Button>
            </div>
          ) : null}
          {effectiveView !== 'inbox' ? <AwayLandingBanner /> : null}
          {effectiveView === 'inbox' ? (
            <InboxView />
          ) : effectiveView === 'assets' ? (
            <MemoryRulesView />
          ) : (
            <>
              <section
                id="view-workspaces"
                className={`view-panel${effectiveView !== 'workspaces' ? ' is-inactive' : ''}${workbenchMaximized && !diffPaneCollapsed ? ' is-workbench-maximized' : ''}`}
                aria-label="工作区对话与实时审阅"
                aria-hidden={effectiveView !== 'workspaces' ? 'true' : undefined}
                inert={effectiveView !== 'workspaces' ? true : undefined}
              >
                <CenterStream />
                <RightWorkbench />
              </section>

              <SettingsView />
            </>
          )}
        </main>
      </div>

      <WorkspaceImportDialog />
      <ReviewDialogs />
      <UnsavedChangesDialog />
      <TodoDrawer />
      <WorkspaceCommandPalette />

      {notificationStack}
    </div>
  );
}

export default App;
