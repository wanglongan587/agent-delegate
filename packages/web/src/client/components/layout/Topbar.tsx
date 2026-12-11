import {
  Monitor,
  Moon,
  PanelLeft,
  PanelRight,
  Sun,
} from 'lucide-react';
import { type ReactElement, useMemo } from 'react';
import { getVocab } from '../../lib/vocab.js';
import { makeScopedDiffKey, useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import type { SettingsSection } from '../../stores/types.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';

const SETTINGS_LABELS: Readonly<Record<SettingsSection, string>> = {
  engines: '引擎管理',
  roster: '智能体角色',
};

export function Topbar(): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const splitActivePane = useAppStore((s) => s.splitActivePane);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const themePreference = useAppStore((s) => s.themePreference);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);

  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const cycleThemePreference = useAppStore((s) => s.cycleThemePreference);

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

  const showDiffToggleButton =
    activeView === 'workspaces' &&
    activeChannel !== null &&
    selectedWorkspace !== null &&
    selectedWorkspace.kind !== 'virtual' &&
    (changedFileCount > 0 || !diffPaneCollapsed);

  function handleToggleSidebar(): void {
    const isNarrow =
      typeof globalThis.window !== 'undefined' && globalThis.window.innerWidth <= 1023;
    if (isNarrow) {
      setMobileDrawerOpen(!mobileDrawerOpen);
    } else {
      setSidebarCollapsed(!sidebarCollapsed);
    }
  }

  const themeTitle =
    themePreference === 'system'
      ? '外观：跟随系统（点击切换为亮色）'
      : themePreference === 'light'
        ? '外观：亮色模式（点击切换为暗色）'
        : '外观：暗色模式（点击恢复跟随系统）';

  return (
    <header className="topbar" aria-label="顶部工作台栏">
      <div className="topbar-group">
        <button
          id="btn-toggle-sidebar"
          type="button"
          className="btn btn--ghost btn--icon"
          title="切换左侧导航栏 (Ctrl+B)"
          aria-label="切换左侧导航栏"
          onClick={handleToggleSidebar}
        >
          <PanelLeft size={14} strokeWidth={1.5} />
        </button>

        <div className="brand-mark">
          <span className="brand-square">AD</span>
          <span className="brand-wordmark">agent-delegate</span>
          <span className="brand-version mono">v4</span>
        </div>

        <span className="topbar-sep" aria-hidden="true" />

        <div id="topbar-breadcrumb" className="topbar-crumb">
          {activeView === 'inbox' ? (
            <>
              <strong>收件箱</strong>
              <span className="meta-dot muted">只有需要你的事会打断你</span>
            </>
          ) : activeView === 'workspaces' ? (
            selectedWorkspace !== null ? (
              <>
                <strong>{selectedWorkspace.name}</strong>
                {activeChannel !== null ? (
                  <>
                    <span className="muted">/</span>
                    <span className="truncate">{activeChannel.title}</span>
                  </>
                ) : null}
                <span className="meta-dot muted mono">{vocab.envMeta}</span>
              </>
            ) : (
              <>
                <strong>工作区</strong>
                <span className="meta-dot muted">尚未导入本地目录</span>
              </>
            )
          ) : (
            <>
              <strong>设置</strong>
              <span className="muted">/</span>
              <span>{SETTINGS_LABELS[settingsSection]}</span>
            </>
          )}
        </div>
      </div>

      <div className="topbar-group">
        {showDiffToggleButton ? (
          <div
            id="split-pane-switch"
            className="segmented split-only"
            role="group"
            aria-label="半屏视图切换"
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
              onClick={() => setSplitActivePane('diff')}
            >
              {vocab.splitTabLabel}
            </button>
          </div>
        ) : null}

        <button
          id="btn-toggle-theme"
          type="button"
          className="btn btn--ghost btn--icon"
          title={themeTitle}
          aria-label="切换外观模式"
          onClick={cycleThemePreference}
        >
          {themePreference === 'system' ? (
            <Monitor size={14} strokeWidth={1.5} />
          ) : themePreference === 'light' ? (
            <Sun size={14} strokeWidth={1.5} />
          ) : (
            <Moon size={14} strokeWidth={1.5} />
          )}
        </button>

        {showDiffToggleButton ? (
          <button
            id="btn-toggle-diff"
            type="button"
            className="btn btn--sm hide-split"
            title="查看或收起代码变更面板 (Ctrl+\)"
            aria-label={diffPaneCollapsed ? '查看变更' : '收起变更'}
            aria-pressed={!diffPaneCollapsed}
            onClick={() => {
              if (diffPaneCollapsed) {
                useWorkbenchStore
                  .getState()
                  .openAllChangesTab(activeChannel?.id ?? '__default__');
              } else {
                if (activeChannel !== null) {
                  useWorkbenchStore.getState().setChannelOpen(activeChannel.id, false);
                }
                setDiffPaneCollapsed(true);
              }
            }}
          >
            <PanelRight size={14} strokeWidth={1.5} />
            <span>{diffPaneCollapsed ? '查看变更' : '收起变更'}</span>
            {changedFileCount > 0 ? (
              <span className="badge mono">{changedFileCount}</span>
            ) : null}
          </button>
        ) : null}
      </div>
    </header>
  );
}
