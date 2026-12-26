import { ArrowLeft, PanelLeft, Search } from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { isNarrowViewportNow, useIsNarrowViewport } from '../../shared/lib/viewport-focus.js';
import { formatModShortcut } from '../../shared/lib/platform.js';
import { getVocab } from '../../shared/lib/vocab.js';
import { makeScopedDiffKey, useAppStore } from '../../shared/state/app-store.js';
import {
  openInboxTodoDrawer,
  useInboxBridgeStore,
} from '../../shared/state/inbox-bridge.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import type { SettingsSection } from '../../shared/state/types.js';
import { useChatStore } from '../../stores/chat-store.js';
import { returnToNavigationOrigin } from '../../stores/ui-actions.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';

const SETTINGS_LABELS: Readonly<Record<SettingsSection, string>> = {
  engines: '引擎',
  roster: '角色工坊',
  general: '通用',
};

const COMPACT_SETTINGS_HEADER_QUERY = '(max-width: 520px)';

function useCompactSettingsHeader(): boolean {
  const read = (): boolean =>
    typeof globalThis.window !== 'undefined' &&
    typeof globalThis.window.matchMedia === 'function' &&
    globalThis.window.matchMedia(COMPACT_SETTINGS_HEADER_QUERY).matches;
  const [compact, setCompact] = useState(read);

  useEffect(() => {
    const mql =
      typeof globalThis.window !== 'undefined' &&
      typeof globalThis.window.matchMedia === 'function'
        ? globalThis.window.matchMedia(COMPACT_SETTINGS_HEADER_QUERY)
        : null;
    const sync = (): void => setCompact(read());
    sync();
    mql?.addEventListener('change', sync);
    globalThis.window?.addEventListener('resize', sync);
    return () => {
      mql?.removeEventListener('change', sync);
      globalThis.window?.removeEventListener('resize', sync);
    };
  }, []);

  return compact;
}

export function SidebarToggleButton({ id = 'btn-toggle-sidebar' }: { readonly id?: string }): ReactElement {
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
  const openTodoDrawer = openInboxTodoDrawer;

  const hasAttend = attentionCount > 0;
  const hasActivity = runningCount > 0 || laterCount > 0 || brief !== null;

  if (!hasAttend && !hasActivity) {
    return null;
  }

  // Visible on desktop when sidebar is collapsed or forced (e.g. settings), and always on narrow <=1023px via CSS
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
          onClick={() => openTodoDrawer(null)}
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
          onClick={() => openTodoDrawer(null)}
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

  // 设置页隐藏应用侧栏，顶部需要自带可发现的「搜索 ⌘K」标签入口（对齐原型 .page-head .head-actions）。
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
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);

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

export interface NarrowSplitSwitchProps {
  readonly channelId: string | null;
  readonly workspaceKind: string | null;
  readonly splitTabLabel: string;
  readonly changedFileCount: number;
}

export function NarrowSplitSwitch({
  channelId,
  workspaceKind,
  splitTabLabel,
  changedFileCount,
}: NarrowSplitSwitchProps): ReactElement | null {
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);

  if (channelId === null || workspaceKind === 'virtual') {
    return null;
  }

  function handleSelectDiffPane(): void {
    if (channelId !== null) {
      const wb = useWorkbenchStore.getState();
      const chState = wb.getChannelState(channelId);
      if (changedFileCount > 0 && chState.tabs.length === 0) {
        wb.openAllChangesTab(channelId);
      } else {
        wb.setChannelOpen(channelId, true);
      }
    }
    setSplitActivePane('diff');
  }

  return (
    <div
      id="split-pane-switch"
      className="segmented split-only"
      role="group"
      aria-label="窄窗视图切换"
    >
      <button
        type="button"
        className="segmented-btn"
        aria-pressed={splitActivePane === 'stream'}
        onClick={() => setSplitActivePane('stream')}
      >
        对话
      </button>
      <button
        type="button"
        className="segmented-btn"
        aria-pressed={splitActivePane === 'diff'}
        title={
          changedFileCount > 0
            ? `${splitTabLabel}（${changedFileCount} 个改动文件）`
            : `打开文件与${splitTabLabel}面板`
        }
        onClick={handleSelectDiffPane}
      >
        {splitTabLabel}
      </button>
    </div>
  );
}

export interface StageHeaderProps {
  readonly mode?: 'auto' | 'standalone';
}

/**
 * Single 44px stage header used for Settings / Inbox / Assets views and narrow-viewport Diff pane.
 * Never stacked on top of #center-header in the live workspace stream view.
 */
export function StageHeader({ mode = 'auto' }: StageHeaderProps): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const settingsSection = useAppStore((s) => s.settingsSection);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const setActiveView = useAppStore((s) => s.setActiveView);
  const exitSettings = useAppStore((s) => s.exitSettings);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const compactSettingsHeader = useCompactSettingsHeader();
  const narrowViewport = useIsNarrowViewport();

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);

  const selectedWorkspace = useMemo(
    () => workspaces.find((w) => w.id === selectedWorkspaceId) ?? null,
    [workspaces, selectedWorkspaceId],
  );

  const activeChannel = useMemo(() => {
    if (selectedChannelId === null) {
      return null;
    }
    for (const list of Object.values(channelsByWorkspace)) {
      const found = list.find((c) => c.id === selectedChannelId);
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  }, [channelsByWorkspace, selectedChannelId]);

  const vocab = useMemo(() => getVocab(selectedWorkspace), [selectedWorkspace]);

  const changedFileCount = useMemo(() => {
    if (
      selectedWorkspace === null ||
      selectedWorkspace.kind === 'virtual' ||
      activeChannel === null
    ) {
      return 0;
    }
    const diff =
      scopedDiffsByKey[makeScopedDiffKey(selectedWorkspace.id, 'working_tree', activeChannel.id)];
    return Array.isArray(diff?.files) ? diff.files.length : 0;
  }, [selectedWorkspace, activeChannel, scopedDiffsByKey]);

  function handleBackToWorkspace(): void {
    requestGuardedAction(() => {
      if (activeView === 'settings') {
        exitSettings();
        return;
      }
      if (!returnToNavigationOrigin()) {
        setActiveView('workspaces');
      }
    });
  }

  const utilities = activeView === 'settings' || sidebarCollapsed || narrowViewport ? (
    <div className="stage-header__utilities">
      <HeaderSearchCompactButton
        forceVisible={activeView === 'settings'}
        labeled={activeView === 'settings'}
      />
      <HeaderAttendPill
        forceVisible={activeView === 'settings' ? true : mode === 'standalone' ? false : undefined}
      />
    </div>
  ) : null;

  const crumb = (
    <div id="topbar-breadcrumb" className="stage-header__crumb">
      {activeView === 'assets' ? (
        <>
          <strong>记忆与规则</strong>
          {selectedWorkspace !== null ? (
            <span className="meta-dot muted mono">{selectedWorkspace.name}</span>
          ) : null}
        </>
      ) : activeView === 'settings' ? (
        <>
          <span className="muted">设置</span>
          <span className="muted" aria-hidden="true">/</span>
          <strong>{SETTINGS_LABELS[settingsSection]}</strong>
        </>
      ) : selectedWorkspace !== null ? (
        <>
          <span
            className={`stage-header__repo mono${vocab.headInfo.isError ? ' text-danger' : ''}`}
            title={`${selectedWorkspace.name} / ${vocab.headInfo.detail}`}
          >
            {selectedWorkspace.name} / {vocab.envMeta}
          </span>
          {activeChannel !== null ? (
            <>
              <span className="center-header-sep muted" aria-hidden="true">
                /
              </span>
              <strong className="truncate" title={activeChannel.title}>
                {activeChannel.title}
              </strong>
            </>
          ) : null}
        </>
      ) : (
        <>
          <strong>工作区</strong>
          <span className="meta-dot muted">尚未导入本地目录</span>
        </>
      )}
    </div>
  );

  const settingsBackButton = (
    <button
      type="button"
      id="btn-stage-back"
      className="btn btn--ghost btn--sm stage-return-btn"
      onClick={handleBackToWorkspace}
    >
      <kbd className="kbd">Esc</kbd>
      <span>返回</span>
    </button>
  );

  return (
    <header id="stage-header" className="stage-header" aria-label="工作台视图标题栏">
      {activeView === 'settings' && compactSettingsHeader ? (
        <div className="stage-header__left">
          {crumb}
          <div className="stage-header__right">{settingsBackButton}</div>
          {utilities}
        </div>
      ) : (
        <>
          <div className="stage-header__left">
            {activeView !== 'settings' ? <SidebarToggleButton /> : null}
            {utilities}
            {crumb}
          </div>

          <div className="stage-header__right">
            {activeView === 'workspaces' ? (
              <NarrowSplitSwitch
                channelId={activeChannel?.id ?? null}
                workspaceKind={selectedWorkspace?.kind ?? null}
                splitTabLabel={vocab.splitTabLabel}
                changedFileCount={changedFileCount}
              />
            ) : activeView === 'settings' ? (
              settingsBackButton
            ) : (
              <button
                type="button"
                id="btn-stage-back"
                className="btn btn--ghost btn--sm stage-return-btn"
                onClick={handleBackToWorkspace}
              >
                <ArrowLeft size={14} strokeWidth={1.5} />
                <span>返回工作区</span>
              </button>
            )}
          </div>
        </>
      )}
    </header>
  );
}
