import { RefreshCw, WifiOff, X } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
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
import { Badge, Button } from './components/ui/index.js';
import { SettingsView } from './components/views/SettingsView.js';
import { restoreFocusToVisibleTarget, useStudioNavigation } from './hooks/useStudioNavigation.js';
import { bootstrapTokenFromLocation, extractTokenFromHash } from './lib/auth.js';
import { applyThemePreferenceToDocument, getSharedWsClient, useAppStore } from './stores/app-store.js';
import { useChatStore } from './stores/chat-store.js';
import { useInboxStore } from './stores/inbox-store.js';
import { usePlanStore } from './stores/plan-store.js';
import { useReviewStore } from './stores/review-store.js';
import { useWorkbenchStore } from './stores/workbench-store.js';

function notificationLevelLabel(level: 'info' | 'success' | 'warning' | 'error'): string {
  switch (level) {
    case 'info':
      return '提示';
    case 'success':
      return '成功';
    case 'warning':
      return '警告';
    case 'error':
      return '错误';
  }
}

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
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);

  const { isNarrowViewport } = useStudioNavigation();

  const bootStartedRef = useRef(false);
  const initialLoadTriggeredRef = useRef(false);
  const loadedWorkspacesRef = useRef<Set<string>>(new Set());
  const lastAttemptedWorkspaceRef = useRef<string | null>(null);
  const lastChannelIdRef = useRef<string | null>(null);
  const autoExpandedDeliveryRef = useRef<Set<string>>(new Set());
  const [wsEverConnected, setWsEverConnected] = useState(false);
  const [browserOffline, setBrowserOffline] = useState<boolean>(
    () => typeof globalThis.navigator !== 'undefined' && globalThis.navigator.onLine === false,
  );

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
    const onVisibility = (): void => {
      if (globalThis.document.visibilityState === 'visible') {
        inbox.noteReturnFromAway();
      } else {
        inbox.noteHidden();
      }
    };
    globalThis.document.addEventListener('visibilitychange', onVisibility);
    const timer = setInterval(() => {
      if (globalThis.document.visibilityState === 'visible') {
        inbox.markActive();
      }
    }, 60_000);
    return () => {
      globalThis.document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(timer);
    };
  }, [authStatus]);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      initialLoadTriggeredRef.current = false;
      loadedWorkspacesRef.current.clear();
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
    lastAttemptedWorkspaceRef.current = selectedWorkspaceId;
    loadedWorkspacesRef.current.add(selectedWorkspaceId);
    void Promise.all([
      loadWorkspaceChannels(selectedWorkspaceId),
      loadWorkspacePlans(selectedWorkspaceId),
    ]).catch((err) => {
      loadedWorkspacesRef.current.delete(selectedWorkspaceId);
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
    const channels = channelsByWorkspace[selectedWorkspaceId] ?? [];
    const activeChannel = channels.find((c) => c.id === selectedChannelId);
    if (activeChannel === undefined) {
      lastChannelIdRef.current = null;
      const wb = useWorkbenchStore.getState();
      wb.setWorkbenchMaximized(false);
      wb.setQuickOpenPopoverOpen(false);
      setDiffPaneCollapsed(true);
      setSplitActivePane('stream');
      return;
    }

    if (lastChannelIdRef.current !== activeChannel.id) {
      const prevChannelId = lastChannelIdRef.current;
      lastChannelIdRef.current = activeChannel.id;
      const wb = useWorkbenchStore.getState();
      wb.setWorkbenchMaximized(false);
      wb.setQuickOpenPopoverOpen(false);
      if (prevChannelId !== null) {
        if (usePlanStore.getState().selectedSubtaskId !== null) {
          usePlanStore.getState().selectSubtask(null);
        }
        if (useAppStore.getState().activeDiffSnapshotId !== null) {
          useAppStore.getState().setActiveDiffSnapshotId(null);
        }
        const reviewState = useReviewStore.getState();
        if (reviewState.open && reviewState.channelId !== activeChannel.id) {
          reviewState.closeReview();
        }
      }
      const savedOpen = wb.getChannelState(activeChannel.id).open;
      if (isNarrowViewport) {
        setDiffPaneCollapsed(true);
        setSplitActivePane('stream');
      } else {
        setDiffPaneCollapsed(!savedOpen);
        if (!savedOpen) {
          setSplitActivePane('stream');
        }
      }
    }

    if (
      activeChannel.type === 'planner' &&
      activeChannel.activePlanId !== null &&
      selectedPlanId !== activeChannel.activePlanId
    ) {
      void selectPlan(activeChannel.activePlanId).catch((err) => {
        pushNotification(
          'warning',
          '执行计划加载警告',
          err instanceof Error ? err.message : '无法加载当前频道的执行计划。',
        );
      });
    }

    // 宽屏 (>=1660px) 待验收交付线程：未手动折叠过证据台时自动展开到计划变更（07 §2 / v6 README）
    if (
      !isNarrowViewport &&
      activeChannel.type === 'planner' &&
      activeChannel.activePlanId !== null &&
      typeof globalThis.window !== 'undefined' &&
      globalThis.window.innerWidth >= 1660 &&
      !autoExpandedDeliveryRef.current.has(activeChannel.id)
    ) {
      const wsPlans = plansByWorkspace[selectedWorkspaceId] ?? [];
      const activePlan = wsPlans.find((p) => p.id === activeChannel.activePlanId);
      const wb = useWorkbenchStore.getState();
      if (
        activePlan?.status === 'ready_to_merge' &&
        wb.channels[activeChannel.id] === undefined
      ) {
        autoExpandedDeliveryRef.current.add(activeChannel.id);
        useAppStore.getState().setActiveDiffScope('all_plan');
        wb.openAllChangesTab(activeChannel.id);
      }
    }
  }, [
    authStatus,
    selectedWorkspaceId,
    channelsByWorkspace,
    plansByWorkspace,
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
      <aside aria-label="Notifications" className="toast-stack v6-toasts">
        {notifications.slice(-4).map((item) => (
          <div
            key={item.id}
            role="status"
            className="toast toast-card v6-toast"
            data-level={item.level === 'warning' || item.level === 'error' ? 'attend' : 'info'}
          >
            <span
              className={`mark ${item.level === 'warning' || item.level === 'error' ? 'mark--attend' : 'mark--done'}`}
              aria-hidden="true"
            />
            <div className="stack-xs min-w-0">
              <div className="row-sm">
                <Badge
                  variant={
                    item.level === 'error'
                      ? 'danger'
                      : item.level === 'warning'
                        ? 'warning'
                        : item.level === 'success'
                          ? 'success'
                          : 'info'
                  }
                >
                  {notificationLevelLabel(item.level)}
                </Badge>
                <strong className="text-sm">{item.title}</strong>
              </div>
              <span className="text-sm text-secondary">{item.message}</span>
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
        ))}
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
  const showStageHeader =
    effectiveView === 'assets' ||
    effectiveView === 'settings' ||
    (effectiveView === 'workspaces' && isNarrowViewport && splitActivePane === 'diff');

  const isFullWidthReview =
    effectiveView === 'workspaces' && workbenchMaximized && !diffPaneCollapsed;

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
