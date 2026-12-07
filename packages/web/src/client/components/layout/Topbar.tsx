import {
  GitBranch,
  Monitor,
  Moon,
  PanelLeft,
  PanelRight,
  Search,
  Sun,
} from 'lucide-react';
import { type ReactElement, useMemo } from 'react';
import { getVocab } from '../../lib/vocab.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import type { SettingsSection } from '../../stores/types.js';

const SETTINGS_LABELS: Readonly<Record<SettingsSection, string>> = {
  scenarios: '业务场景',
  assets: '资产同步中心',
  roster: '角色工坊',
  engines: '本地引擎体检',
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
  const worktreesByWorkspace = useAppStore((s) => s.worktreesByWorkspace);

  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const cycleThemePreference = useAppStore((s) => s.cycleThemePreference);
  const setWorktreeGcOpen = useAppStore((s) => s.setWorktreeGcOpen);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);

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

  const activeWorktreeCount = useMemo(() => {
    let count = 0;
    for (const plans of Object.values(plansByWorkspace)) {
      for (const plan of plans) {
        if (plan.integrationWorktreePath !== null) {
          count += 1;
        }
      }
    }
    return count;
  }, [plansByWorkspace]);

  const selectedWorktrees =
    selectedWorkspaceId !== null ? worktreesByWorkspace[selectedWorkspaceId] : undefined;
  const displayWorktreeCount = selectedWorktrees?.activeCount ?? activeWorktreeCount;
  const maxWorktreeSlots = selectedWorktrees?.maxSlots ?? 15;

  function handleToggleSidebar(): void {
    const isNarrow =
      typeof globalThis.window !== 'undefined' && globalThis.window.innerWidth <= 1023;
    if (isNarrow) {
      setMobileDrawerOpen(!mobileDrawerOpen);
    } else {
      setSidebarCollapsed(!sidebarCollapsed);
    }
  }

  const hideWorktreeBtn =
    (activeView === 'workspaces' && vocab.isOffice) || activeView === 'settings';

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
          {activeView === 'workspaces' ? (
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
          ) : activeView === 'sessions' ? (
            <>
              <strong>外部会话库</strong>
              <span className="meta-dot muted">6 类本地工具只读索引</span>
            </>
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
        {activeView === 'workspaces' ? (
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
          id="btn-cmd-palette"
          type="button"
          className="btn"
          title="打开命令面板 (Ctrl+K)"
          onClick={() => setCommandPaletteOpen(true)}
        >
          <Search size={14} strokeWidth={1.5} />
          <span className="hide-compact">命令</span>
          <kbd className="kbd">Ctrl K</kbd>
        </button>

        {!hideWorktreeBtn ? (
          <button
            id="btn-worktree-gc"
            type="button"
            className="btn"
            title="管理隔离工作树槽位与快照回收"
            aria-label="管理隔离工作树与快照回收"
            onClick={() => setWorktreeGcOpen(true)}
          >
            <GitBranch size={14} strokeWidth={1.5} />
            <span id="top-wt-label" className="mono">
              {displayWorktreeCount}/{maxWorktreeSlots} WT
            </span>
          </button>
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

        {activeView === 'workspaces' ? (
          <button
            id="btn-toggle-diff"
            type="button"
            className="btn btn--ghost btn--icon hide-split"
            title="折叠或展开右侧审阅面板 (Ctrl+\)"
            aria-label="切换右侧审阅面板"
            aria-pressed={!diffPaneCollapsed}
            onClick={() => setDiffPaneCollapsed(!diffPaneCollapsed)}
          >
            <PanelRight size={14} strokeWidth={1.5} />
          </button>
        ) : null}
      </div>
    </header>
  );
}
