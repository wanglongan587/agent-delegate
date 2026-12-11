import {
  type Channel,
  type Workspace,
} from '@agent-delegate/shared';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  GitBranch,
  Inbox,
  MessageSquare,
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
import { type FormEvent, type ReactElement, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import type { SettingsSection } from '../../stores/types.js';
import {
  defaultModelForEngine,
  getEngineAvailability,
  selectAvailableEngine,
} from '../../lib/engine-availability.js';
import { Badge, Button, Modal } from '../ui/index.js';
import { PresenceMark } from '../ui/PresenceMark.js';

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

  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);

  const inboxModel = useInboxStore((s) => s.model);

  const [collapsedWsIds, setCollapsedWsIds] = useState<ReadonlySet<string>>(() => new Set());
  const [renamingChannelId, setRenamingChannelId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmDeleteChannelId, setConfirmDeleteChannelId] = useState<string | null>(null);
  const [deletingChannelId, setDeletingChannelId] = useState<string | null>(null);
  const [openMenuWsId, setOpenMenuWsId] = useState<string | null>(null);
  const [creatingInWsId, setCreatingInWsId] = useState<string | null>(null);

  // Minimal Group Chat checklist modal state
  const [groupModalWs, setGroupModalWs] = useState<Workspace | null>(null);
  const [groupTitle, setGroupTitle] = useState('群聊');
  const [selectedGroupAgentIds, setSelectedGroupAgentIds] = useState<readonly string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);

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

  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);
  const defaultAgentId = useMemo(() => {
    const preferred = enabledAgents.find((a) => a.canDelegate) ?? enabledAgents[0];
    return preferred?.id ?? null;
  }, [enabledAgents]);
  const defaultAdapterOverride = useMemo(() => {
    if (driversModels === null || defaultAgentId === null) {
      return null;
    }
    const defaultAgent = enabledAgents.find((agent) => agent.id === defaultAgentId);
    if (defaultAgent === undefined) {
      return null;
    }
    const selected = selectAvailableEngine(driversModels.engines, defaultAgent.adapterId);
    return selected !== null && selected.adapterId !== defaultAgent.adapterId
      ? selected.adapterId
      : null;
  }, [driversModels, defaultAgentId, enabledAgents]);
  const defaultFallbackEngine = useMemo(() => {
    if (driversModels === null || defaultAdapterOverride === null) {
      return undefined;
    }
    return driversModels.engines.find((engine) => engine.adapterId === defaultAdapterOverride);
  }, [driversModels, defaultAdapterOverride]);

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
      ? driversModels.engines.filter((engine) => getEngineAvailability(engine).usable).length
      : null;
  const readyCount = readyFromModels ?? readyFromDoctor ?? 0;
  const totalCount =
    doctorReport?.totalAdapterCount ??
    doctorReport?.adapters.length ??
    driversModels?.engines.length ??
    4;

  async function handleCreateDirectChannel(
    workspace: Workspace,
    isolationMode: 'local' | 'worktree',
  ): Promise<void> {
    if (creatingInWsId !== null) {
      return;
    }
    setCreatingInWsId(workspace.id);
    setOpenMenuWsId(null);
    setCollapsedWsIds((prev) => {
      if (!prev.has(workspace.id)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(workspace.id);
      return next;
    });
    try {
      const title = isolationMode === 'worktree' ? '工作树对话' : '新对话';
      const ch = await createChannel(workspace.id, {
        type: 'planner',
        title,
        isolationMode,
        ...(defaultAgentId !== null ? { plannerAgentId: defaultAgentId } : {}),
        ...(defaultAdapterOverride !== null
          ? { sessionAdapterOverride: defaultAdapterOverride }
          : {}),
        ...(defaultFallbackEngine !== undefined
          ? {
              sessionModelOverride: defaultModelForEngine(defaultFallbackEngine),
              sessionEffortOverride: defaultFallbackEngine.defaultEffort,
            }
          : {}),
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

  function openGroupChatModal(workspace: Workspace): void {
    setOpenMenuWsId(null);
    setGroupModalWs(workspace);
    setGroupTitle('群聊');
    setSelectedGroupAgentIds([]);
    setCreatingGroup(false);
  }

  async function handleCreateGroupSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (groupModalWs === null || selectedGroupAgentIds.length < 2 || creatingGroup) {
      return;
    }
    setCreatingGroup(true);
    try {
      const title = groupTitle.trim() || '群聊';
      const ch = await createChannel(groupModalWs.id, {
        type: 'group',
        title,
        isolationMode: 'local',
        defaultResponderMode: 'auto',
        members: selectedGroupAgentIds.map((rosterAgentId) => ({ rosterAgentId })),
      });
      setCollapsedWsIds((prev) => {
        if (!prev.has(groupModalWs.id)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(groupModalWs.id);
        return next;
      });
      selectWorkspace(groupModalWs.id);
      setActiveView('workspaces');
      setMobileDrawerOpen(false);
      setGroupModalWs(null);
      await selectChannel(ch.id);
    } catch (err) {
      pushNotification(
        'error',
        '创建群聊失败',
        err instanceof Error ? err.message : '无法创建群聊。',
      );
    } finally {
      setCreatingGroup(false);
    }
  }

  function handleToggleWorkspace(workspaceId: string): void {
    selectWorkspace(workspaceId);
    setActiveView('workspaces');
    setOpenMenuWsId(null);
    setConfirmDeleteChannelId(null);
    setRenamingChannelId(null);

    setCollapsedWsIds((prev) => {
      const next = new Set(prev);
      if (next.has(workspaceId)) {
        next.delete(workspaceId);
      } else {
        next.add(workspaceId);
      }
      return next;
    });

    if (channelsByWorkspace[workspaceId] === undefined) {
      void Promise.all([
        loadWorkspaceChannels(workspaceId),
        loadWorkspacePlans(workspaceId),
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
    const items: ReadonlyArray<{
      readonly id: SettingsSection;
      readonly label: string;
      readonly Icon: typeof Terminal;
    }> = [
      { id: 'engines', label: '引擎管理', Icon: Terminal },
      { id: 'roster', label: '智能体角色', Icon: Users },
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
          <div className="settings-nav-group">
            <div className="settings-nav-title">系统设置</div>
            {items.map(({ id, label, Icon }) => (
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
    // 在场三态（07 §3.3 / §5.2）：需要你 > 进行中 > 已完成。
    // 收件箱模型与本地 run 状态取并集：任何一侧报「在跑」都不隐藏；选中项也不例外。
    const derivedPresence = inboxModel.presenceByChannelId[ch.id];
    const presence =
      derivedPresence === 'attend'
        ? 'attend'
        : hasRunning || derivedPresence === 'run'
          ? 'run'
          : 'done';
    const isWorktreeThread = ch.type === 'planner' && ch.isolationMode === 'worktree';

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
                  <Users size={14} strokeWidth={1.5} className="shrink-0" />
                ) : isWorktreeThread ? (
                  <GitBranch
                    size={14}
                    strokeWidth={1.5}
                    className="shrink-0"
                    aria-label="工作树对话"
                  />
                ) : (
                  <MessageSquare size={14} strokeWidth={1.5} className="shrink-0" />
                )}
                <PresenceMark state={presence} />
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
          disabled={!initialDataLoaded || creatingInWsId !== null}
          aria-busy={!initialDataLoaded || creatingInWsId !== null}
          onClick={() => {
            if (activeWs === null) {
              setWorkspaceImportOpen(true);
            } else {
              void handleCreateDirectChannel(activeWs, 'local');
            }
          }}
        >
          <span className="sidebar-action-left">
            <SquarePen size={14} strokeWidth={1.5} />
            <span>新建对话</span>
          </span>
        </button>
      </div>

      <div id="sidebar-content" className="sidebar-scroll scroller">
        <button
          type="button"
          id="sidebar-inbox"
          className={`sidebar-nav-item${activeView === 'inbox' ? ' is-active' : ''}`}
          aria-current={activeView === 'inbox' ? 'page' : undefined}
          onClick={() => {
            setActiveView('inbox');
            setMobileDrawerOpen(false);
          }}
        >
          <Inbox size={14} strokeWidth={1.5} className="shrink-0" />
          <span>收件箱</span>
          {inboxModel.attentionCount > 0 ? (
            <span className="attend-count" data-testid="sidebar-attend-count">
              {inboxModel.attentionCount}
            </span>
          ) : null}
        </button>

        <button
          type="button"
          id="sidebar-assets"
          className={`sidebar-nav-item${activeView === 'assets' ? ' is-active' : ''}`}
          aria-current={activeView === 'assets' ? 'page' : undefined}
          onClick={() => {
            setActiveView('assets');
            setMobileDrawerOpen(false);
          }}
        >
          <BookOpen size={14} strokeWidth={1.5} className="shrink-0" />
          <span>记忆与规则</span>
        </button>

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
            title="零配置导入本地项目或目录"
            onClick={() => setWorkspaceImportOpen(true)}
          >
            <Plus size={14} strokeWidth={1.5} />
            <span>导入</span>
          </button>
        </div>

        {workspaces.length === 0 ? (
          <div className="muted text-xs" style={{ padding: '10px 8px' }}>
            {initialDataLoaded
              ? '尚未导入项目或目录，点击右上角「导入」开始。'
              : '正在加载工作空间…'}
          </div>
        ) : (
          workspaces.map((ws) => {
            const wsChannels = channelsByWorkspace[ws.id] ?? [];
            const isExpanded = !collapsedWsIds.has(ws.id);
            const menuOpen = openMenuWsId === ws.id;

            return (
              <div key={ws.id} className="ws-block">
                <div className="ws-header-row">
                  <button
                    type="button"
                    className="ws-header"
                    title={ws.repoPath ?? ws.name}
                    aria-expanded={isExpanded}
                    onClick={() => handleToggleWorkspace(ws.id)}
                  >
                    <span className="ws-header-main">
                      {isExpanded ? (
                        <ChevronDown size={13} strokeWidth={1.5} className="shrink-0 muted" />
                      ) : (
                        <ChevronRight size={13} strokeWidth={1.5} className="shrink-0 muted" />
                      )}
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
                      className="ws-mini-btn ws-add-btn"
                      title={`新建 ${ws.name} 协作`}
                      aria-label={`新建 ${ws.name} 协作`}
                      aria-expanded={menuOpen}
                      aria-haspopup="menu"
                      disabled={creatingInWsId === ws.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpenMenuWsId(menuOpen ? null : ws.id);
                      }}
                    >
                      <Plus size={14} strokeWidth={1.5} />
                    </button>
                  </div>
                </div>

                {menuOpen ? (
                  <div
                    className="surface-card ws-create-menu"
                    style={{ margin: '4px 0 6px 12px', padding: '6px' }}
                    role="menu"
                    aria-label={`${ws.name} 新建菜单`}
                  >
                    <button
                      type="button"
                      className="pop-item"
                      role="menuitem"
                      onClick={() => {
                        void handleCreateDirectChannel(ws, 'local');
                      }}
                    >
                      <span className="row-sm">
                        <MessageSquare size={14} strokeWidth={1.5} />
                        <span>新建对话</span>
                      </span>
                    </button>
                    {ws.kind === 'git' ? (
                      <button
                        type="button"
                        className="pop-item"
                        role="menuitem"
                        onClick={() => {
                          void handleCreateDirectChannel(ws, 'worktree');
                        }}
                      >
                        <span className="row-sm">
                          <GitBranch size={14} strokeWidth={1.5} />
                          <span>新建工作树</span>
                        </span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="pop-item"
                      role="menuitem"
                      onClick={() => openGroupChatModal(ws)}
                    >
                      <span className="row-sm">
                        <Users size={14} strokeWidth={1.5} />
                        <span>新建群聊</span>
                      </span>
                    </button>
                  </div>
                ) : null}

                {isExpanded ? wsChannels.map((ch) => renderChannelRow(ch, false)) : null}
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
            onClick={() => openSettings('engines')}
          >
            <Settings size={14} strokeWidth={1.5} />
            <span>设置</span>
          </button>
        </div>

        <button
          type="button"
          className="sidebar-health-trigger"
          title="查看引擎管理与就绪状态"
          onClick={() => {
            openSettings('engines');
            if (driversModels === null) {
              void loadDriversModels(false).catch(() => {});
            }
          }}
        >
          <span
            className={`status-dot ${activeRuns > 0 ? 'status-dot--run status-dot--pulse' : readyCount > 0 ? 'status-dot--ok' : 'status-dot--err'}`}
          />
          <span>
            {activeRuns > 0 ? `${activeRuns} 运行中` : `${readyCount}/${totalCount} 引擎可用`}
          </span>
        </button>
      </footer>

      <Modal
        open={groupModalWs !== null}
        onClose={() => {
          if (!creatingGroup) {
            setGroupModalWs(null);
          }
        }}
        title="新建群聊"
        subtitle={groupModalWs ? `工作空间：${groupModalWs.name}` : undefined}
        maxWidth={440}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={creatingGroup}
              onClick={() => setGroupModalWs(null)}
            >
              取消
            </Button>
            <Button
              type="submit"
              form="sidebar-create-group-form"
              variant="primary"
              loading={creatingGroup}
              disabled={creatingGroup || selectedGroupAgentIds.length < 2}
            >
              创建群聊（{selectedGroupAgentIds.length}）
            </Button>
          </>
        }
      >
        <form
          id="sidebar-create-group-form"
          className="stack-md"
          onSubmit={(e) => {
            void handleCreateGroupSubmit(e);
          }}
        >
          <div className="field">
            <label htmlFor="new-group-title-input">群聊名称</label>
            <input
              id="new-group-title-input"
              className="input"
              value={groupTitle}
              onChange={(e) => setGroupTitle(e.target.value)}
              placeholder="群聊"
              disabled={creatingGroup}
            />
          </div>

          <div className="field">
            <label>选择群成员（至少 2 位，首位为默认 Lead）</label>
            {enabledAgents.length < 2 ? (
              <div className="form-hint">
                当前已启用的智能体角色不足 2 位，请先在「设置 → 智能体角色」中添加并启用角色。
              </div>
            ) : (
              <div className="stack-xs">
                {enabledAgents.map((agent) => {
                  const checked = selectedGroupAgentIds.includes(agent.id);
                  return (
                    <label key={agent.id} className="check-row">
                      <span className="row-sm min-w-0">
                        <input
                          type="checkbox"
                          className="matrix-check"
                          checked={checked}
                          disabled={creatingGroup}
                          onChange={() => {
                            setSelectedGroupAgentIds((prev) =>
                              prev.includes(agent.id)
                                ? prev.filter((id) => id !== agent.id)
                                : [...prev, agent.id],
                            );
                          }}
                        />
                        <span className="font-semibold truncate">{agent.displayName}</span>
                      </span>
                      <Badge adapterId={agent.adapterId}>{agent.adapterId}</Badge>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </form>
      </Modal>
    </aside>
  );
}
