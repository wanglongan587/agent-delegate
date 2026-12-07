import type { ScopedDiffResponse } from '@agent-delegate/shared';
import { X } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { TokenGate } from './components/auth/TokenGate.js';
import { WorktreeGcDialog } from './components/diff/WorktreeGcDialog.js';
import { CenterStream } from './components/layout/CenterStream.js';
import { CommandPalette } from './components/layout/CommandPalette.js';
import { LeftSidebar } from './components/layout/LeftSidebar.js';
import { RightWorkbench } from './components/layout/RightWorkbench.js';
import { Topbar } from './components/layout/Topbar.js';
import { WorkspaceImportDialog } from './components/layout/WorkspaceImportDialog.js';
import { Badge, Button } from './components/ui/index.js';
import { SessionsView } from './components/views/SessionsView.js';
import { SettingsView } from './components/views/SettingsView.js';
import { bootstrapTokenFromLocation, extractTokenFromHash } from './lib/auth.js';
import { applyThemePreferenceToDocument, useAppStore } from './stores/app-store.js';
import { useChatStore } from './stores/chat-store.js';
import { usePlanStore } from './stores/plan-store.js';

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
  const openSettings = useAppStore((s) => s.openSettings);
  const exitSettings = useAppStore((s) => s.exitSettings);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const setThemePreference = useAppStore((s) => s.setThemePreference);
  const dismissNotification = useAppStore((s) => s.dismissNotification);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const loadRequirementCards = useChatStore((s) => s.loadRequirementCards);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const selectedPlanId = usePlanStore((s) => s.selectedPlanId);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(
    () => getNarrowMediaQueryList()?.matches ?? false,
  );

  const bootStartedRef = useRef(false);
  const initialLoadTriggeredRef = useRef(false);
  const loadedWorkspacesRef = useRef<Set<string>>(new Set());
  const prevNarrowRef = useRef<boolean | null>(null);
  const savedDesktopCollapsedRef = useRef<boolean>(diffPaneCollapsed);
  const lastAutoChannelIdRef = useRef<string | null>(null);

  // Sync themePreference to <meta name="color-scheme"> and data-theme
  useEffect(() => {
    applyThemePreferenceToDocument(themePreference);
  }, [themePreference]);

  // Listen for OS prefers-color-scheme and cross-tab storage changes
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
        // Always scrub `#token=` from URL even when already authenticated (AD-06 D03).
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

  // Global Studio Keyboard Shortcuts (Ctrl+K, Ctrl+B, Ctrl+\, Ctrl+1..4, Esc)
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
        const state = useAppStore.getState();
        if (state.mobileDrawerOpen) {
          setMobileDrawerOpen(false);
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

      const key = event.key.toLowerCase();
      if (key === 'k') {
        event.preventDefault();
        const current = useAppStore.getState().commandPaletteOpen;
        setCommandPaletteOpen(!current);
      } else if (key === 'b') {
        event.preventDefault();
        if (globalThis.window.innerWidth <= 1023) {
          setMobileDrawerOpen(!useAppStore.getState().mobileDrawerOpen);
        } else {
          setSidebarCollapsed(!useAppStore.getState().sidebarCollapsed);
        }
      } else if (event.key === '\\') {
        event.preventDefault();
        setDiffPaneCollapsed(!useAppStore.getState().diffPaneCollapsed);
      } else if (event.key === '1') {
        event.preventDefault();
        setActiveView('workspaces');
      } else if (event.key === '2') {
        event.preventDefault();
        setActiveView('sessions');
      } else if (event.key === '3') {
        event.preventDefault();
        openSettings('scenarios');
      } else if (event.key === '4') {
        event.preventDefault();
        openSettings('roster');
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
    setCommandPaletteOpen,
    setSidebarCollapsed,
    setDiffPaneCollapsed,
    setActiveView,
    openSettings,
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
      loadRequirementCards(selectedWorkspaceId),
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
    loadRequirementCards,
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
      const requestedScope = useAppStore.getState().activeDiffScope;
      void loadWorkspaceDiff(selectedWorkspaceId, {
        scope: requestedScope,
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
    loadWorkspaceWorktrees,
    loadWorkspaceDiff,
  ]);

  // Smart auto-collapse: collapse Diff pane on empty threads or RFC group rooms; expand on active plan threads
  useEffect(() => {
    if (authStatus !== 'authenticated' || selectedWorkspaceId === null) {
      return;
    }
    const channels = channelsByWorkspace[selectedWorkspaceId] ?? [];
    const activeChannel = channels.find((c) => c.id === selectedChannelId);
    if (activeChannel === undefined) {
      lastAutoChannelIdRef.current = null;
      setDiffPaneCollapsed(true);
      return;
    }

    if (lastAutoChannelIdRef.current !== activeChannel.id) {
      lastAutoChannelIdRef.current = activeChannel.id;
      if (activeChannel.type === 'group') {
        setDiffPaneCollapsed(true);
      } else if (activeChannel.type === 'planner') {
        if (activeChannel.activePlanId !== null && !isNarrowViewport) {
          setDiffPaneCollapsed(false);
        } else {
          setDiffPaneCollapsed(true);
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
  }, [
    authStatus,
    selectedWorkspaceId,
    channelsByWorkspace,
    selectedChannelId,
    selectedPlanId,
    isNarrowViewport,
    setDiffPaneCollapsed,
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
          <section
            id="view-workspaces"
            className={`view-panel${activeView !== 'workspaces' ? ' is-inactive' : ''}`}
            aria-label="工作区对话与实时审阅"
          >
            <CenterStream />
            <RightWorkbench />
          </section>

          <SessionsView />
          <SettingsView />
        </main>
      </div>

      <CommandPalette />
      <WorkspaceImportDialog />
      <WorktreeGcDialog />

      {notifications.length > 0 ? (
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
      ) : null}
    </div>
  );
}

export default App;
