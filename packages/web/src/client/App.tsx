import type { ScopedDiffResponse } from '@agent-delegate/shared';
import { X } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { TokenGate } from './components/auth/TokenGate.js';
import { CenterStream } from './components/layout/CenterStream.js';
import { LeftSidebar } from './components/layout/LeftSidebar.js';
import { RightWorkbench } from './components/layout/RightWorkbench.js';
import { Topbar } from './components/layout/Topbar.js';
import { WorkspaceImportDialog } from './components/layout/WorkspaceImportDialog.js';
import { MemoryRulesView } from './components/assets/MemoryRulesView.js';
import { FirstRunView } from './components/firstrun/FirstRunView.js';
import { InboxView } from './components/inbox/InboxView.js';
import { FullReviewSurface } from './components/review/FullReviewSurface.js';
import { ReviewDialogs } from './components/review/ReviewDialogs.js';
import { Badge, Button } from './components/ui/index.js';
import { SettingsView } from './components/views/SettingsView.js';
import { bootstrapTokenFromLocation, extractTokenFromHash } from './lib/auth.js';
import {
  applyThemePreferenceToDocument,
  makeScopedDiffKey,
  useAppStore,
} from './stores/app-store.js';
import { useChatStore } from './stores/chat-store.js';
import { useInboxStore } from './stores/inbox-store.js';
import { usePlanStore } from './stores/plan-store.js';
import { useReviewStore } from './stores/review-store.js';
import { useWorkbenchStore } from './stores/workbench-store.js';

const NARROW_VIEWPORT_QUERY = '(max-width: 1023px)';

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

function getNarrowMediaQueryList(): MediaQueryList | null {
  if (
    typeof globalThis.window === 'undefined' ||
    typeof globalThis.window.matchMedia !== 'function'
  ) {
    return null;
  }
  return globalThis.window.matchMedia(NARROW_VIEWPORT_QUERY);
}

export function App(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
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
  const reviewOpen = useReviewStore((s) => s.open);
  const firstRunActive = useInboxStore((s) => s.firstRunActive);

  const bootstrapAuth = useAppStore((s) => s.bootstrapAuth);
  const loadInitialData = useAppStore((s) => s.loadInitialData);
  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const loadWorkspaceWorktrees = useAppStore((s) => s.loadWorkspaceWorktrees);
  const loadWorkspaceDiff = useAppStore((s) => s.loadWorkspaceDiff);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const exitSettings = useAppStore((s) => s.exitSettings);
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
  const setWorkbenchMaximized = useWorkbenchStore((s) => s.setWorkbenchMaximized);
  const setQuickOpenPopoverOpen = useWorkbenchStore((s) => s.setQuickOpenPopoverOpen);

  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
    () => getNarrowMediaQueryList()?.matches ?? false,
  );

  const bootStartedRef = useRef(false);
  const initialLoadTriggeredRef = useRef(false);
  const loadedWorkspacesRef = useRef<Set<string>>(new Set());
  const prevNarrowRef = useRef<boolean | null>(null);
  const savedDesktopCollapsedRef = useRef<boolean>(diffPaneCollapsed);
  const lastChannelIdRef = useRef<string | null>(null);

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
        applyThemePreferenceToDocument('system');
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
    const mql = getNarrowMediaQueryList();
    if (mql === null) {
      return;
    }
    if (prevNarrowRef.current === null) {
      prevNarrowRef.current = mql.matches;
      setIsNarrowViewport(mql.matches);
      if (mql.matches) {
        savedDesktopCollapsedRef.current = useAppStore.getState().diffPaneCollapsed;
        setDiffPaneCollapsed(true);
      }
    }
    const syncNarrowState = (nextNarrow: boolean): void => {
      const prevNarrow = prevNarrowRef.current;
      if (prevNarrow !== nextNarrow) {
        if (!prevNarrow && nextNarrow) {
          savedDesktopCollapsedRef.current = useAppStore.getState().diffPaneCollapsed;
          setDiffPaneCollapsed(true);
        } else if (prevNarrow && !nextNarrow) {
          setDiffPaneCollapsed(savedDesktopCollapsedRef.current);
          setMobileDrawerOpen(false);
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
  }, [setDiffPaneCollapsed, setMobileDrawerOpen]);

  // Global Studio Keyboard Shortcuts (Ctrl+B, Ctrl+\, Ctrl+1, Esc)
  useEffect(() => {
    if (authStatus !== 'authenticated' || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const hasOpenDialog =
        typeof globalThis.document !== 'undefined' &&
        (globalThis.document.querySelector('[aria-modal="true"]') !== null ||
          globalThis.document.querySelector('dialog[open]') !== null);

      if (event.key === 'Escape' && !hasOpenDialog) {
        if (useReviewStore.getState().open) {
          useReviewStore.getState().closeReview();
          return;
        }
        const wbState = useWorkbenchStore.getState();
        if (wbState.quickOpenPopoverOpen) {
          setQuickOpenPopoverOpen(false);
          return;
        }
        if (wbState.workbenchMaximized) {
          setWorkbenchMaximized(false);
          return;
        }
        const state = useAppStore.getState();
        if (state.mobileDrawerOpen) {
          setMobileDrawerOpen(false);
          return;
        }
        if (state.activeView === 'inbox') {
          setActiveView('workspaces');
          return;
        }
        if (state.activeView === 'settings') {
          exitSettings();
          return;
        }
        if (isNarrowViewport && state.splitActivePane === 'diff') {
          setSplitActivePane('stream');
        }
        return;
      }

      const mod = event.ctrlKey || event.metaKey;
      if (!mod) {
        return;
      }

      // M1（07 §5.7）：⌘⇧\ 全宽审阅（守卫：当前线程有计划）。Shift+\ 在部分布局产 '|'，用 code 兼容。
      if (event.shiftKey && (event.key === '\\' || event.key === '|' || event.code === 'Backslash')) {
        event.preventDefault();
        const review = useReviewStore.getState();
        if (review.open) {
          review.closeReview();
          return;
        }
        const appState = useAppStore.getState();
        const chatState = useChatStore.getState();
        const planState = usePlanStore.getState();
        const wsId = appState.selectedWorkspaceId;
        const chId = chatState.selectedChannelId;
        const channels = wsId !== null ? (chatState.channelsByWorkspace[wsId] ?? []) : [];
        const ch = channels.find((c) => c.id === chId);
        const plans = wsId !== null ? (planState.plansByWorkspace[wsId] ?? []) : [];
        const planId =
          ch !== undefined && ch.type === 'planner'
            ? (ch.activePlanId ?? plans.find((p) => p.plannerChannelId === ch.id)?.id ?? null)
            : null;
        if (planId !== null && wsId !== null) {
          void review.openReview(planId, wsId, chId);
        } else {
          appState.pushNotification('warning', '这个线程还没有计划', '全宽审阅只在有计划的线程里可用。');
        }
        return;
      }

      const key = event.key.toLowerCase();
      if (key === 'b') {
        event.preventDefault();
        if (globalThis.window.innerWidth <= 1023) {
          setMobileDrawerOpen(!useAppStore.getState().mobileDrawerOpen);
        } else {
          setSidebarCollapsed(!useAppStore.getState().sidebarCollapsed);
        }
      } else if (event.key === '\\') {
        const state = useAppStore.getState();
        const chId = useChatStore.getState().selectedChannelId;
        const wsId = state.selectedWorkspaceId;
        const ws = wsId !== null ? state.workspaces.find((w) => w.id === wsId) : undefined;
        const cached =
          wsId !== null && chId !== null
            ? state.scopedDiffsByKey[makeScopedDiffKey(wsId, 'working_tree', chId)]
            : undefined;
        const hasChanges = Array.isArray(cached?.files) && cached.files.length > 0;
        const wb = useWorkbenchStore.getState();
        const hasOpenWorkbenchTabs =
          chId !== null && wb.getChannelState(chId).tabs.length > 0;
        const canToggleRightPane =
          !state.diffPaneCollapsed ||
          hasOpenWorkbenchTabs ||
          (ws !== undefined && ws.kind !== 'virtual' && hasChanges);
        if (
          state.activeView === 'workspaces' &&
          ws !== undefined &&
          canToggleRightPane
        ) {
          event.preventDefault();
          const nextOpen = state.diffPaneCollapsed;
          setDiffPaneCollapsed(!nextOpen);
          if (chId !== null) {
            wb.setChannelOpen(chId, nextOpen);
          }
        }
      } else if (key === '1') {
        event.preventDefault();
        setActiveView('workspaces');
      }
    };

    globalThis.window.addEventListener('keydown', onKeyDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    authStatus,
    isNarrowViewport,
    setMobileDrawerOpen,
    exitSettings,
    setSplitActivePane,
    setSidebarCollapsed,
    setDiffPaneCollapsed,
    setActiveView,
    setWorkbenchMaximized,
    setQuickOpenPopoverOpen,
  ]);

  useEffect(() => {
    if (authStatus !== 'authenticated') {
      initialLoadTriggeredRef.current = false;
      loadedWorkspacesRef.current.clear();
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
      return;
    }
    const alreadyLoaded =
      loadedWorkspacesRef.current.has(selectedWorkspaceId) &&
      channelsByWorkspace[selectedWorkspaceId] !== undefined &&
      plansByWorkspace[selectedWorkspaceId] !== undefined;
    if (alreadyLoaded) {
      return;
    }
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
      })
        .then((diff) => {
          if (diff === null || typeof diff !== 'object' || !Array.isArray(diff.files)) {
            useAppStore.setState((state) => {
              const cleaned: Record<string, ScopedDiffResponse> = {};
              for (const [k, v] of Object.entries(state.scopedDiffsByKey)) {
                if (v !== undefined && typeof v.scope === 'string' && Array.isArray(v.files)) {
                  cleaned[k] = v;
                }
              }
              return { scopedDiffsByKey: cleaned };
            });
          }
        })
        .catch(() => {});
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
      lastChannelIdRef.current = activeChannel.id;
      const wb = useWorkbenchStore.getState();
      wb.setWorkbenchMaximized(false);
      wb.setQuickOpenPopoverOpen(false);
      const savedOpen = wb.getChannelState(activeChannel.id).open;
      setDiffPaneCollapsed(!savedOpen);
      if (!savedOpen) {
        setSplitActivePane('stream');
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
  }, [
    authStatus,
    selectedWorkspaceId,
    channelsByWorkspace,
    selectedChannelId,
    selectedPlanId,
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
      <aside aria-label="Notifications" className="toast-stack">
        {notifications.slice(-4).map((item) => (
          <div key={item.id} role="status" className="toast-card">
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

  // M1 全宽审阅：侧栏与舞台让位，证据台拿满宽（07 §4 S3）。
  if (reviewOpen) {
    return (
      <div className="app-shell app-shell--review">
        <FullReviewSurface />
        <ReviewDialogs />
        {notificationStack}
      </div>
    );
  }

  return (
    <div className="app-shell" data-split-pane={splitActivePane}>
      <Topbar />

      <div className="app-body">
        <div
          id="sidebar-backdrop"
          className={`sidebar-backdrop${mobileDrawerOpen ? ' is-open' : ''}`}
          aria-hidden="true"
          onClick={() => setMobileDrawerOpen(false)}
        />

        <LeftSidebar />

        <main className="main-stage">
          {activeView === 'inbox' ? (
            <InboxView />
          ) : activeView === 'assets' ? (
            <MemoryRulesView />
          ) : (
            <>
              <section
                id="view-workspaces"
                className={`view-panel${activeView !== 'workspaces' ? ' is-inactive' : ''}${workbenchMaximized && !diffPaneCollapsed ? ' is-workbench-maximized' : ''}`}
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

      {notificationStack}
    </div>
  );
}

export default App;
