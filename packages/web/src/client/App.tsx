import { X } from 'lucide-react';
import { type ReactElement, useEffect, useRef } from 'react';
import { TokenGate } from './components/auth/TokenGate.js';
import { CenterStream } from './components/layout/CenterStream.js';
import { LeftSidebar } from './components/layout/LeftSidebar.js';
import { RightWorkbench } from './components/layout/RightWorkbench.js';
import { Badge, Button } from './components/ui/index.js';
import { useAppStore } from './stores/app-store.js';
import { useChatStore } from './stores/chat-store.js';
import { usePlanStore } from './stores/plan-store.js';

export function App(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const theme = useAppStore((s) => s.theme);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const loading = useAppStore((s) => s.loading);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const notifications = useAppStore((s) => s.notifications);

  const bootstrapAuth = useAppStore((s) => s.bootstrapAuth);
  const loadInitialData = useAppStore((s) => s.loadInitialData);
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

  const bootStartedRef = useRef(false);
  const initialLoadTriggeredRef = useRef(false);
  const loadedWorkspacesRef = useRef<Set<string>>(new Set());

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
          'Initial Load Failed',
          err instanceof Error ? err.message : 'Unable to load workbench data.',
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
        'Workspace Load Warning',
        err instanceof Error ? err.message : 'Unable to load workspace channels or plans.',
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
          'Plan Load Warning',
          err instanceof Error ? err.message : 'Unable to load channel active plan.',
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
      {rightPanelOpen ? <RightWorkbench /> : null}

      {notifications.length > 0 ? (
        <aside
          aria-label="Notifications"
          style={{
            position: 'fixed',
            right: 16,
            bottom: 16,
            zIndex: 70,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            maxWidth: 360,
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
                    {item.level}
                  </Badge>
                  <strong style={{ fontSize: 12 }}>{item.title}</strong>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.message}</span>
              </div>
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Dismiss ${item.title}`}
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
