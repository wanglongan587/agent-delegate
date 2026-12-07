import {
  type Channel,
  type Workspace,
} from '@agent-delegate/shared';
import {
  ArrowLeft,
  Bot,
  Check,
  Folder,
  FolderGit2,
  History,
  Layers,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Settings,
  SquarePen,
  Terminal,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import type { SettingsSection } from '../../stores/types.js';

export interface LeftSidebarProps {
  readonly className?: string;
}

function subtaskDotClass(status: string): string {
  if (status === 'merged') {
    return 'status-dot--ok';
  }
  if (status === 'running') {
    return 'status-dot--run status-dot--pulse';
  }
  if (status === 'failed' || status === 'merge_conflict' || status === 'cancelled') {
    return 'status-dot--err';
  }
  if (
    status === 'paused' ||
    status === 'rate_limited' ||
    status === 'awaiting_review' ||
    status === 'changes_requested'
  ) {
    return 'status-dot--warn';
  }
  return 'status-dot--muted';
}

function subtaskStatusText(status: string): string {
  switch (status) {
    case 'merged':
      return '完成';
    case 'running':
      return '运行中';
    case 'paused':
      return '暂停';
    case 'awaiting_review':
      return '待验收';
    case 'changes_requested':
      return '需返工';
    case 'rate_limited':
      return '限流';
    case 'failed':
      return '失败';
    case 'merge_conflict':
      return '冲突';
    case 'cancelled':
      return '已取消';
    default:
      return '排队';
  }
}

export function LeftSidebar({ className }: LeftSidebarProps): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const settingsSection = useAppStore((s) => s.settingsSection);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const driversModels = useAppStore((s) => s.driversModels);
  const runtimeStatus = useAppStore((s) => s.runtimeStatus);

  const setActiveView = useAppStore((s) => s.setActiveView);
  const openSettings = useAppStore((s) => s.openSettings);
  const exitSettings = useAppStore((s) => s.exitSettings);
  const loadDriversModels = useAppStore((s) => s.loadDriversModels);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const toggleChannelPin = useAppStore((s) => s.toggleChannelPin);
  const setDiffPaneCollapsed = useAppStore((s) => s.setDiffPaneCollapsed);
  const setSplitActivePane = useAppStore((s) => s.setSplitActivePane);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const createChannel = useChatStore((s) => s.createChannel);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const deleteChannel = useChatStore((s) => s.deleteChannel);
  const loadRequirementCards = useChatStore((s) => s.loadRequirementCards);

  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);

  const [renamingChannelId, setRenamingChannelId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteChannelId, setConfirmDeleteChannelId] = useState<string | null>(null);
  const [deletingChannelId, setDeletingChannelId] = useState<string | null>(null);
  const [openMenuWsId, setOpenMenuWsId] = useState<string | null>(null);
  const [creatingInWsId, setCreatingInWsId] = useState<string | null>(null);

  useEffect(() => {
    if (openMenuWsId === null || typeof globalThis.window === 'undefined') {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpenMenuWsId(null);
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[role="menu"], .ws-hover-actions') === null) {
        setOpenMenuWsId(null);
      }
    };
    globalThis.window.addEventListener('keydown', onKeyDown, true);
    globalThis.window.addEventListener('pointerdown', onPointerDown);
    return () => {
      globalThis.window.removeEventListener('keydown', onKeyDown, true);
      globalThis.window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [openMenuWsId]);

  const rosterMap = useMemo(() => {
    const map = new Map<string, (typeof rosterAgents)[number]>();
    for (const agent of rosterAgents) {
      map.set(agent.id, agent);
    }
    return map;
  }, [rosterAgents]);

  const allChannels = useMemo(() => {
    const list: Channel[] = [];
    for (const ws of workspaces) {
      const wsChannels = channelsByWorkspace[ws.id] ?? [];
      for (const ch of wsChannels) {
        list.push(ch);
      }
    }
    return list;
  }, [workspaces, channelsByWorkspace]);

  const pinnedChannels = useMemo(
    () => allChannels.filter((ch) => ch.pinned),
    [allChannels],
  );

  const activeRuns = runtimeStatus?.activeRuns ?? 0;
  const readyFromDoctor =
    doctorReport !== null
      ? (doctorReport.readyAdapterCount ??
          doctorReport.adapters.filter((a) => a.installed && !a.error).length)
      : null;
  const readyFromModels =
    driversModels && driversModels.engines.length > 0
      ? driversModels.engines.filter((e) => e.installed && !e.error).length
      : null;
  const readyCount = readyFromDoctor ?? readyFromModels ?? 0;

  async function handleCreateThread(
    workspace: Workspace,
    type: 'planner' | 'group',
  ): Promise<void> {
    if (creatingInWsId !== null) {
      return;
    }
    setCreatingInWsId(workspace.id);
    setOpenMenuWsId(null);
    try {
      const existing = channelsByWorkspace[workspace.id] ?? [];
      const count = existing.filter((c) => c.type === type).length + 1;
      const isOffice = workspace.kind === 'folder';
      const title =
        type === 'group'
          ? `${isOffice ? '文档评审室' : '方案评审室'} ${count}`
          : `新对话 · ${workspace.name}`;
      const ch = await createChannel(workspace.id, {
        type,
        title,
        isolationMode: isOffice || workspace.repoPath === null ? 'local' : 'worktree',
      });
      selectWorkspace(workspace.id);
      setActiveView('workspaces');
      setMobileDrawerOpen(false);
      await selectChannel(ch.id);
    } catch (err) {
      pushNotification(
        'error',
        '创建对话失败',
        err instanceof Error ? err.message : '无法创建新对话。',
      );
    } finally {
      setCreatingInWsId(null);
    }
  }

  function handleSelectWorkspace(workspaceId: string): void {
    selectWorkspace(workspaceId);
    setActiveView('workspaces');
    setOpenMenuWsId(null);
    setConfirmDeleteChannelId(null);
    setRenamingChannelId(null);

    const wsChannels = channelsByWorkspace[workspaceId] ?? [];
    if (wsChannels.length > 0 && wsChannels[0] !== undefined) {
      handleSelectChannel(wsChannels[0]);
    } else {
      void selectChannel(null);
      void selectPlan(null);
      void Promise.all([
        loadWorkspaceChannels(workspaceId),
        loadWorkspacePlans(workspaceId),
        loadRequirementCards(workspaceId),
      ]).catch((err) => {
        pushNotification(
          'warning',
          '工作空间加载警告',
          err instanceof Error ? err.message : '无法加载工作空间数据。',
        );
      });
    }
  }

  function handleSelectChannel(ch: Channel): void {
    selectWorkspace(ch.workspaceId);
    setActiveView('workspaces');
    setMobileDrawerOpen(false);
    setConfirmDeleteChannelId(null);
    setOpenMenuWsId(null);
    void selectChannel(ch.id).catch((err) => {
      pushNotification(
        'error',
        '对话加载失败',
        err instanceof Error ? err.message : '无法打开该对话。',
      );
    });
    if (ch.type === 'planner' && ch.activePlanId !== null) {
      void selectPlan(ch.activePlanId).catch(() => {});
    }
  }

  async function handleSaveRename(ch: Channel): Promise<void> {
    const trimmed = renameDraft.trim();
    if (trimmed.length === 0 || trimmed === ch.title) {
      setRenamingChannelId(null);
      return;
    }
    try {
      await updateChannel(ch.id, { title: trimmed });
      setRenamingChannelId(null);
    } catch (err) {
      pushNotification(
        'error',
        '重命名失败',
        err instanceof Error ? err.message : '无法更新对话标题。',
      );
    }
  }

  async function handleConfirmDeleteChannel(ch: Channel): Promise<void> {
    setDeletingChannelId(ch.id);
    try {
      await deleteChannel(ch.id);
      setConfirmDeleteChannelId(null);
      pushNotification('info', '对话已删除', `已删除「${ch.title}」。`);
    } catch (err) {
      pushNotification(
        'error',
        '删除对话失败',
        err instanceof Error ? err.message : '无法删除该对话。',
      );
    } finally {
      setDeletingChannelId(null);
    }
  }

  async function handleTogglePin(ch: Channel): Promise<void> {
    try {
      await toggleChannelPin(ch.id, !ch.pinned);
    } catch (err) {
      pushNotification(
        'error',
        '置顶操作失败',
        err instanceof Error ? err.message : '无法更新置顶状态。',
      );
    }
  }

  const sidebarClasses = [
    'sidebar',
    'left-sidebar',
    sidebarCollapsed ? 'is-collapsed' : '',
    mobileDrawerOpen ? 'is-drawer-open' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  if (activeView === 'settings') {
    const groups: ReadonlyArray<{
      readonly title: string;
      readonly items: ReadonlyArray<{
        readonly id: SettingsSection;
        readonly label: string;
        readonly Icon: typeof Bot;
      }>;
    }> = [
      {
        title: '工作流与上下文',
        items: [
          { id: 'scenarios', label: '业务场景', Icon: Bot },
          { id: 'assets', label: '资产同步中心', Icon: Layers },
        ],
      },
      {
        title: '智能体与运行环境',
        items: [
          { id: 'roster', label: '角色工坊', Icon: Users },
          { id: 'engines', label: '本地引擎体检', Icon: Terminal },
        ],
      },
    ];

    return (
      <aside id="left-sidebar" className={sidebarClasses} aria-label="设置导航栏">
        <div id="sidebar-top" className="sidebar-top">
          <button
            type="button"
            className="sidebar-back-btn"
            onClick={exitSettings}
          >
            <span className="sidebar-action-left">
              <ArrowLeft size={14} strokeWidth={1.5} />
              <span>返回工作区</span>
            </span>
            <kbd className="kbd">Esc</kbd>
          </button>
        </div>

        <div id="sidebar-content" className="sidebar-scroll scroller">
          {groups.map((group) => (
            <div key={group.title} className="settings-nav-group">
              <div className="settings-nav-title">{group.title}</div>
              {group.items.map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`settings-nav-item${settingsSection === id ? ' is-active' : ''}`}
                  onClick={() => openSettings(id)}
                >
                  <Icon size={14} strokeWidth={1.5} />
                  <span>{label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>

        <div id="sidebar-footer" className="sidebar-footer">
          <span className="muted text-xs">本地运行 · 零云端上传</span>
          <span className="muted mono text-xs">v4</span>
        </div>
      </aside>
    );
  }

  const activeWs = workspaces.find((w) => w.id === selectedWorkspaceId) ?? workspaces[0] ?? null;

  function renderChannelRow(ch: Channel, isPinnedSection: boolean): ReactElement {
    const isActive = activeView === 'workspaces' && selectedChannelId === ch.id;
    const isRenaming = !isPinnedSection && renamingChannelId === ch.id;
    const isConfirming = !isPinnedSection && confirmDeleteChannelId === ch.id;
    const activeRunsForChannel = activeRunIdsByChannel[ch.id] ?? [];
    const planDetail =
      ch.type === 'planner' && ch.activePlanId !== null
        ? planDetailsById[ch.activePlanId]
        : undefined;
    const subtasks = planDetail?.subtasks ?? [];
    const hasRunning =
      activeRunsForChannel.length > 0 || subtasks.some((s) => s.status === 'running');

    return (
      <div key={`${isPinnedSection ? 'pin-' : ''}${ch.id}`}>
        {isRenaming ? (
          <div className="thread-inline-edit">
            <input
              aria-label={`重命名对话 ${ch.title}`}
              className="input"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveRename(ch);
                } else if (e.key === 'Escape') {
                  setRenamingChannelId(null);
                }
              }}
            />
            <button
              type="button"
              className="ws-mini-btn"
              aria-label="保存对话标题"
              onClick={() => {
                void handleSaveRename(ch);
              }}
            >
              <Check size={14} strokeWidth={1.5} />
            </button>
            <button
              type="button"
              className="ws-mini-btn"
              aria-label="取消重命名"
              onClick={() => setRenamingChannelId(null)}
            >
              <X size={14} strokeWidth={1.5} />
            </button>
          </div>
        ) : (
          <div
            className={`thread-row${isPinnedSection ? ' thread-row--pinned' : ''}${isActive ? ' is-active' : ''}`}
          >
            <button
              type="button"
              className="thread-item"
              title={ch.title}
              onClick={() => handleSelectChannel(ch)}
            >
              <span className="thread-item-left">
                {ch.type === 'group' ? (
                  <MessageSquare size={14} strokeWidth={1.5} className="shrink-0" />
                ) : hasRunning ? (
                  <span
                    className="status-dot status-dot--run status-dot--pulse"
                    aria-hidden="true"
                  />
                ) : null}
                <span className="thread-title">{ch.title}</span>
              </span>
            </button>

            <div className="thread-row-actions">
              <button
                type="button"
                className={`thread-pin-btn${ch.pinned ? ' is-pinned' : ''}`}
                title={ch.pinned ? '取消置顶' : '置顶对话'}
                aria-label={ch.pinned ? `取消置顶 ${ch.title}` : `置顶 ${ch.title}`}
                onClick={() => {
                  void handleTogglePin(ch);
                }}
              >
                <Pin size={14} strokeWidth={1.5} />
              </button>
              {!isPinnedSection ? (
                <>
                  <button
                    type="button"
                    className="thread-pin-btn"
                    title="重命名对话"
                    aria-label={`重命名对话 ${ch.title}`}
                    onClick={() => {
                      setConfirmDeleteChannelId(null);
                      setRenamingChannelId(ch.id);
                      setRenameDraft(ch.title);
                    }}
                  >
                    <Pencil size={14} strokeWidth={1.5} />
                  </button>
                  <button
                    type="button"
                    className="thread-pin-btn"
                    title="删除对话"
                    aria-label={`删除对话 ${ch.title}`}
                    onClick={() => {
                      setRenamingChannelId(null);
                      setConfirmDeleteChannelId(isConfirming ? null : ch.id);
                    }}
                  >
                    <Trash2 size={14} strokeWidth={1.5} />
                  </button>
                </>
              ) : null}
            </div>
          </div>
        )}

        {isConfirming ? (
          <div className="thread-confirm-strip" role="alert">
            <span className="text-danger truncate">删除「{ch.title}」？</span>
            <div className="row-xs shrink-0">
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={deletingChannelId === ch.id}
                onClick={() => setConfirmDeleteChannelId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger btn--sm"
                aria-label={`确认删除对话 ${ch.title}`}
                disabled={deletingChannelId === ch.id}
                onClick={() => {
                  void handleConfirmDeleteChannel(ch);
                }}
              >
                确认
              </button>
            </div>
          </div>
        ) : null}

        {!isPinnedSection &&
        subtasks.length > 0 &&
        isActive &&
        planDetail?.plan.status !== 'cancelled' ? (
          <div className="subagent-tree" aria-label="委派子角色状态">
            {subtasks.map((sub) => {
              const assignee =
                sub.assigneeRosterId !== null ? rosterMap.get(sub.assigneeRosterId) : undefined;
              const assigneeName =
                assignee?.displayName ?? sub.ephemeralSpec?.displayName ?? '执行者';
              const mono =
                assignee?.monogram ??
                assigneeName.slice(0, 2).toUpperCase();
              const label = sub.title || assigneeName;
              const focused = selectedSubtaskId === sub.id;

              return (
                <button
                  key={sub.id}
                  type="button"
                  title={`${assigneeName} · ${sub.title}`}
                  className={`subagent-node${focused ? ' is-focused' : ''}`}
                  onClick={() => {
                    if (ch.type === 'planner' && ch.activePlanId !== null) {
                      void selectPlan(ch.activePlanId).catch(() => {});
                    }
                    selectSubtask(sub.id);
                    setDiffPaneCollapsed(false);
                    setSplitActivePane('diff');
                  }}
                >
                  <span className="subagent-node-left">
                    <span className="monogram monogram--specialist monogram--sm">{mono}</span>
                    <span className="thread-title">{label}</span>
                  </span>
                  <span className="subagent-status">
                    <span className={`status-dot ${subtaskDotClass(sub.status)}`} />
                    <span>{subtaskStatusText(sub.status)}</span>
                  </span>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <aside id="left-sidebar" className={sidebarClasses} aria-label="主导航与工作空间列表">
      <div id="sidebar-top" className="sidebar-top">
        <button
          type="button"
          className="sidebar-action-btn"
          onClick={() => {
            if (activeWs === null) {
              setWorkspaceImportOpen(true);
            } else {
              void handleCreateThread(activeWs, 'planner');
            }
          }}
        >
          <span className="sidebar-action-left">
            <SquarePen size={14} strokeWidth={1.5} />
            <span>新建对话</span>
          </span>
        </button>

        <button
          type="button"
          className={`sidebar-action-btn${activeView === 'sessions' ? ' is-active' : ''}`}
          onClick={() => setActiveView('sessions')}
        >
          <span className="sidebar-action-left">
            <History size={14} strokeWidth={1.5} />
            <span>外部会话库</span>
          </span>
        </button>
      </div>

      <div id="sidebar-content" className="sidebar-scroll scroller">
        {pinnedChannels.length > 0 ? (
          <>
            <div className="sidebar-section-head">
              <span>置顶</span>
            </div>
            <div className="ws-block">
              {pinnedChannels.map((ch) => renderChannelRow(ch, true))}
            </div>
          </>
        ) : null}

        <div className="sidebar-section-head">
          <span>项目工作空间</span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            style={{ height: '26px', padding: '0 6px' }}
            title="零配置导入本地项目或文档目录"
            onClick={() => setWorkspaceImportOpen(true)}
          >
            <Plus size={14} strokeWidth={1.5} />
            <span>导入</span>
          </button>
        </div>

        {workspaces.length === 0 ? (
          <div className="muted text-xs" style={{ padding: '10px 8px' }}>
            {initialDataLoaded
              ? '尚未导入项目或文档目录，点击右上角「导入」开始。'
              : '正在加载工作空间…'}
          </div>
        ) : (
          workspaces.map((ws) => {
            const wsChannels = channelsByWorkspace[ws.id] ?? [];
            const menuOpen = openMenuWsId === ws.id;

            return (
              <div key={ws.id} className="ws-block">
                <div className="ws-header-row">
                  <button
                    type="button"
                    className="ws-header"
                    title={ws.repoPath ?? ws.name}
                    onClick={() => handleSelectWorkspace(ws.id)}
                  >
                    <span className="ws-header-main">
                      {ws.kind === 'git' ? (
                        <FolderGit2 size={14} strokeWidth={1.5} className="shrink-0" />
                      ) : (
                        <Folder size={14} strokeWidth={1.5} className="shrink-0" />
                      )}
                      <span className="ws-name">{ws.name}</span>
                    </span>
                  </button>

                  <div className="ws-hover-actions">
                    <button
                      type="button"
                      className="ws-mini-btn"
                      title="在此工作空间新建对话"
                      aria-label={`在 ${ws.name} 新建对话`}
                      disabled={creatingInWsId === ws.id}
                      onClick={() => {
                        void handleCreateThread(ws, 'planner');
                      }}
                    >
                      <Plus size={14} strokeWidth={1.5} />
                    </button>
                    <button
                      type="button"
                      className="ws-mini-btn"
                      title="更多操作（含方案评审室）"
                      aria-label={`${ws.name} 更多操作`}
                      aria-expanded={menuOpen}
                      onClick={() => setOpenMenuWsId(menuOpen ? null : ws.id)}
                    >
                      <MoreHorizontal size={14} strokeWidth={1.5} />
                    </button>
                  </div>
                </div>

                {menuOpen ? (
                  <div
                    className="surface-card"
                    style={{ margin: '4px 0 6px 12px', padding: '6px' }}
                    role="menu"
                  >
                    <button
                      type="button"
                      className="pop-item"
                      role="menuitem"
                      onClick={() => {
                        void handleCreateThread(ws, 'planner');
                      }}
                    >
                      <span className="row-sm">
                        <SquarePen size={14} strokeWidth={1.5} />
                        <span>新建普通对话</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="pop-item"
                      role="menuitem"
                      onClick={() => {
                        void handleCreateThread(ws, 'group');
                      }}
                    >
                      <span className="row-sm">
                        <MessageSquare size={14} strokeWidth={1.5} />
                        <span>新建方案评审室</span>
                      </span>
                    </button>
                  </div>
                ) : null}

                {wsChannels.map((ch) => renderChannelRow(ch, false))}
              </div>
            );
          })
        )}
      </div>

      <footer id="sidebar-footer" className="sidebar-footer">
        <div className="sidebar-footer-left">
          <button
            type="button"
            className="sidebar-settings-trigger"
            onClick={() => openSettings('scenarios')}
          >
            <Settings size={14} strokeWidth={1.5} />
            <span>设置</span>
          </button>

          <button
            type="button"
            className="sidebar-assets-trigger"
            title="打开资产同步中心（Skills · MCP · 记忆）"
            onClick={() => openSettings('assets')}
          >
            <Layers size={14} strokeWidth={1.5} />
            <span>资产同步</span>
          </button>
        </div>

        <button
          type="button"
          className="sidebar-health-trigger"
          title="查看本地 CLI 引擎与模型体检"
          onClick={() => {
            openSettings('engines');
            if (driversModels === null) {
              void loadDriversModels(false).catch(() => {});
            }
          }}
        >
          <span
            className={`status-dot ${activeRuns > 0 ? 'status-dot--run status-dot--pulse' : 'status-dot--ok'}`}
          />
          <span>{activeRuns > 0 ? `${activeRuns} 运行中` : `${readyCount} 引擎就绪`}</span>
        </button>
      </footer>
    </aside>
  );
}
