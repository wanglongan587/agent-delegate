import { ArrowLeft, PanelLeft, Search } from 'lucide-react';
import type { ReactElement } from 'react';
import { formatModShortcut } from '../lib/platform.js';
import { isNarrowViewportNow, useIsNarrowViewport } from '../lib/viewport-focus.js';
import { useAppStore } from '../state/app-store.js';
import { openInboxTodoDrawer, useInboxBridgeStore } from '../state/inbox-bridge.js';
import { returnToNavigationOrigin } from '../state/navigation-origin.js';
import { useNavigationSelectedChannelId } from '../state/navigation-channel.js';
import { usePaletteStore } from '../state/palette-store.js';

export function SidebarToggleButton({
  id = 'btn-toggle-sidebar',
}: {
  readonly id?: string;
}): ReactElement {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const isNarrow = useIsNarrowViewport();

  function handleToggleSidebar(): void {
    if (isNarrowViewportNow()) {
      setMobileDrawerOpen(!mobileDrawerOpen);
    } else {
      setSidebarCollapsed(!sidebarCollapsed);
    }
  }

  const isExpanded = isNarrow ? mobileDrawerOpen : !sidebarCollapsed;
  const label = isExpanded ? '切换左侧导航栏' : '展开左侧导航栏';

  return (
    <button
      id={id}
      type="button"
      className="btn btn--ghost btn--icon stage-nav-toggle"
      title={`${label} (${formatModShortcut('B')})`}
      aria-label={label}
      aria-controls="left-sidebar"
      aria-expanded={isExpanded}
      onClick={handleToggleSidebar}
    >
      <PanelLeft size={14} strokeWidth={1.5} />
    </button>
  );
}

export function HeaderAttendPill({
  forceVisible = false,
}: {
  readonly forceVisible?: boolean;
}): ReactElement | null {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const attentionCount = useInboxBridgeStore((s) => s.model.attentionCount);
  const runningCount = useInboxBridgeStore((s) => s.model.running.length);
  const laterCount = useInboxBridgeStore((s) => s.model.later.length);
  const brief = useInboxBridgeStore((s) => s.brief);

  const hasAttend = attentionCount > 0;
  const hasActivity = runningCount > 0 || laterCount > 0 || brief !== null;

  if (!hasAttend && !hasActivity) {
    return null;
  }

  const attendClass =
    forceVisible || sidebarCollapsed ? 'header-attend-pill' : 'header-attend-pill split-only';
  const activityClass =
    forceVisible || sidebarCollapsed ? 'header-activity-pill' : 'header-activity-pill split-only';

  return (
    <>
      {hasAttend ? (
        <button
          type="button"
          className={attendClass}
          data-testid="header-attend-pill"
          aria-label={`待你处理 ${attentionCount} 项，打开待办详情`}
          title={`查看待你处理的 ${attentionCount} 项阻塞待办`}
          onClick={() => openInboxTodoDrawer(null)}
        >
          <span className="mark mark--attend" aria-hidden="true" />
          <span>待处理</span>
          <span className="mono">{attentionCount}</span>
        </button>
      ) : null}
      {hasActivity ? (
        <button
          type="button"
          className={activityClass}
          data-testid="header-activity-pill"
          aria-label="打开后台运行与待办详情"
          title={`后台运行 ${runningCount} · 稍后查看 ${laterCount}${brief !== null ? ' · 有返回简报' : ''}`}
          onClick={() => openInboxTodoDrawer(null)}
        >
          {runningCount > 0 ? (
            <span className="header-activity-seg">
              <span className="mark mark--run" aria-hidden="true" />
              <span>运行</span>
              <span className="mono">{runningCount}</span>
            </span>
          ) : null}
          {brief !== null ? <span className="header-activity-seg">简报</span> : null}
          {laterCount > 0 ? (
            <span className="header-activity-seg">
              <span>稍后</span>
              <span className="mono">{laterCount}</span>
            </span>
          ) : null}
        </button>
      ) : null}
    </>
  );
}

export function HeaderSearchCompactButton({
  forceVisible = false,
  labeled = false,
}: {
  readonly forceVisible?: boolean;
  readonly labeled?: boolean;
}): ReactElement | null {
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const openPalette = usePaletteStore((s) => s.openPalette);

  if (!forceVisible && !sidebarCollapsed) {
    return null;
  }

  return (
    <button
      type="button"
      className={labeled ? 'btn btn--ghost btn--sm stage-search-btn' : 'btn btn--ghost btn--icon'}
      aria-label="打开搜索与命令面板"
      title={`搜索与命令 (${formatModShortcut('K')})`}
      onClick={() => openPalette()}
    >
      <Search size={14} strokeWidth={1.5} />
      {labeled ? (
        <>
          <span>搜索</span>
          <kbd className="kbd">{formatModShortcut('K')}</kbd>
        </>
      ) : null}
    </button>
  );
}

export function HeaderReturnOriginButton(): ReactElement | null {
  const navigationOrigin = useAppStore((s) => s.navigationOrigin);
  const activeView = useAppStore((s) => s.activeView);
  const selectedChannelId = useNavigationSelectedChannelId();

  if (navigationOrigin === null) {
    return null;
  }
  if (
    activeView === navigationOrigin.activeView &&
    (navigationOrigin.activeView === 'inbox' || selectedChannelId === navigationOrigin.channelId)
  ) {
    return null;
  }

  const label = navigationOrigin.activeView === 'inbox' ? '返回收件箱' : '回原会话';
  const title = navigationOrigin.activeView === 'inbox' ? '返回收件箱' : '返回跳转前的原会话';

  return (
    <button
      type="button"
      id="btn-return-origin-session"
      className="btn btn--ghost btn--sm stage-return-btn"
      title={title}
      onClick={() => {
        returnToNavigationOrigin();
      }}
    >
      <ArrowLeft size={14} strokeWidth={1.5} />
      <span>{label}</span>
    </button>
  );
}
