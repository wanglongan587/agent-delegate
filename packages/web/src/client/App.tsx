import { X } from 'lucide-react';
import { type ReactElement, useEffect, useRef, useState } from 'react';
import { TokenGate } from './components/auth/TokenGate.js';
import { CenterStream } from './components/layout/CenterStream.js';
import { LeftSidebar } from './components/layout/LeftSidebar.js';
import { RightWorkbench } from './components/layout/RightWorkbench.js';
import { Badge, Button } from './components/ui/index.js';
import { extractTokenFromHash } from './lib/auth.js';
import { useAppStore } from './stores/app-store.js';
import { useChatStore } from './stores/chat-store.js';
import { usePlanStore } from './stores/plan-store.js';

const NARROW_VIEWPORT_QUERY = '(max-width: 1080px)';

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
  const theme = useAppStore((s) => s.theme);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const loading = useAppStore((s) => s.loading);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const notifications = useAppStore((s) => s.notifications);

  const bootstrapAuth = useAppStore((s) => s.bootstrapAuth);
  const loadInitialData = useAppStore((s) => s.loadInitialData);
  const setRightPanelOpen = useAppStore((s) => s.setRightPanelOpen);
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
  const savedDesktopPanelOpenRef = useRef<boolean>(rightPanelOpen);

  useEffect(() => {
    if (typeof globalThis.document !== 'undefined') {
      globalThis.document.documentElement.setAttribute('data-theme', theme);
    }
  }, [theme]);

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
      const state = useAppStore.getState();
      if (state.authStatus === 'authenticated' || state.authStatus === 'checking') {
        return;
      }
      const hash = globalThis.location?.hash ?? '';
      if (extractTokenFromHash(hash) !== null) {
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
        savedDesktopPanelOpenRef.current = useAppStore.getState().rightPanelOpen;
        setRightPanelOpen(false);
      }
    }
    const onChange = (event: MediaQueryListEvent): void => {
      const nextNarrow = event.matches;
      const prevNarrow = prevNarrowRef.current;
      if (prevNarrow !== nextNarrow) {
        if (!prevNarrow && nextNarrow) {
          savedDesktopPanelOpenRef.current = useAppStore.getState().rightPanelOpen;
          setRightPanelOpen(false);
        } else if (prevNarrow && !nextNarrow) {
          setRightPanelOpen(savedDesktopPanelOpenRef.current);
        }
        prevNarrowRef.current = nextNarrow;
      }
      setIsNarrowViewport(nextNarrow);
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => {
        mql.removeEventListener('change', onChange);
      };
    }
    return undefined;
  }, [setRightPanelOpen]);

  useEffect(() => {
    if (!isNarrowViewport || !rightPanelOpen || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') {
        return;
      }
      if (
        typeof globalThis.document !== 'undefined' &&
        globalThis.document.querySelector('[aria-modal="true"]') !== null
      ) {
        return;
      }
      setRightPanelOpen(false);
    };
    globalThis.window.addEventListener('keydown', onKeyDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown);
    };
  }, [isNarrowViewport, rightPanelOpen, setRightPanelOpen]);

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
    }
  }, [authStatus, loading, loadInitialData, pushNotification]);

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

  useEffect(() => {
    if (authStatus !== 'authenticated' || selectedWorkspaceId === null) {
      return;
    }
    const channels = channelsByWorkspace[selectedWorkspaceId] ?? [];
    const activeChannel = channels.find((c) => c.id === selectedChannelId);
    if (
      activeChannel?.type === 'planner' &&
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
    selectPlan,
    pushNotification,
  ]);

  if (authStatus !== 'authenticated') {
    return (
      <div className="app-shell" style={{ display: 'block' }}>
        <TokenGate />
      </div>
    );
  }

  return (
    <div className={rightPanelOpen ? 'app-shell' : 'app-shell workbench-collapsed'}>
      <LeftSidebar />
      <CenterStream />
      {isNarrowViewport && rightPanelOpen ? (
        <div
          className="workbench-drawer-backdrop"
          aria-hidden="true"
          onClick={() => setRightPanelOpen(false)}
        />
      ) : null}
      {rightPanelOpen ? <RightWorkbench /> : null}

      {notifications.length > 0 ? (
        <aside
          aria-label="Notifications"
          style={{
            position: 'fixed',
            top: 60,
            right: 16,
            zIndex: 70,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            maxWidth: 360,
            pointerEvents: 'none',
          }}
        >
          {notifications.slice(-4).map((item) => (
            <div
              key={item.id}
              role="status"
              style={{
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                border: '1px solid var(--border-default)',
                background: 'var(--bg-elevated)',
                boxShadow: 'var(--shadow-md)',
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: 8,
                pointerEvents: 'auto',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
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
                  <strong style={{ fontSize: 12 }}>{item.title}</strong>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.message}</span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`关闭通知：${item.title}`}
                onClick={() => dismissNotification(item.id)}
              >
                <X size={12} />
              </Button>
            </div>
          ))}
        </aside>
      ) : null}
    </div>
  );
}

export default App;
