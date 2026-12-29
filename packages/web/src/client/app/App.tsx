import { RefreshCw, WifiOff, X } from 'lucide-react';
import { type ReactElement, useRef } from 'react';
import { ReviewDialogs } from '../features/diff-review/index.js';
import { MemoryRulesView } from '../features/roster-library/index.js';
import { SettingsView } from '../features/settings-doctor/index.js';
import { restoreFocusToVisibleTarget } from '../shared/lib/viewport-focus.js';
import { getSharedWsClient, useAppStore } from '../shared/state/app-store.js';
import { Button } from '../shared/ui/index.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';
import { AppTopologyModal } from './AppTopologyModal.js';
import { AppTopologySidebar } from './AppTopologySidebar.js';
import { CenterStream } from './CenterStream.js';
import { FirstRunView } from './FirstRunView.js';
import { AwayLandingBanner } from './inbox/AwayLandingBanner.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { InboxView } from './inbox/InboxView.js';
import { TodoDrawer } from './inbox/TodoDrawer.js';
import { LeftSidebar } from './LeftSidebar.js';
import { RightWorkbench } from './RightWorkbench.js';
import { StageHeader } from './StageHeader.js';
import { TokenGate } from './TokenGate.js';
import { UnsavedChangesDialog } from './UnsavedChangesDialog.js';
import { useAppBootstrapAndSync } from './useAppBootstrapAndSync.js';
import { useStudioNavigation } from './useStudioNavigation.js';
import { WorkspaceCommandPalette } from './WorkspaceCommandPalette.js';
import { WorkspaceImportDialog } from './WorkspaceImportDialog.js';

export function App(): ReactElement {
  const authStatus = useAppStore((s) => s.authStatus);
  const token = useAppStore((s) => s.token);
  const wsStatus = useAppStore((s) => s.wsStatus);
  const activeView = useAppStore((s) => s.activeView);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const notifications = useAppStore((s) => s.notifications);
  const firstRunActive = useInboxStore((s) => s.firstRunActive);

  const loadInitialData = useAppStore((s) => s.loadInitialData);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const dismissNotification = useAppStore((s) => s.dismissNotification);

  const workbenchMaximized = useWorkbenchStore((s) => s.workbenchMaximized);

  const { isNarrowViewport } = useStudioNavigation();
  const toastStackRef = useRef<HTMLElement | null>(null);
  const { wsEverConnected, browserOffline } = useAppBootstrapAndSync({
    isNarrowViewport,
    toastStackRef,
  });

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
                  void useInboxStore
                    .getState()
                    .refresh()
                    .catch(() => {});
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
                <AppTopologySidebar />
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
      <AppTopologyModal />

      {notificationStack}
    </div>
  );
}
