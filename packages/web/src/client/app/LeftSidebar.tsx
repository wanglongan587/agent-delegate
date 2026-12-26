import type { Channel, Workspace } from '@agent-delegate/contracts';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  GitBranch,
  MessageSquare,
  Plus,
  Users,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import { useRoomCardsStore } from '../features/rfc-room/model.js';
import { getAgentAvailability } from '../shared/lib/engine-availability.js';
import { resolveChannelPlan } from '../shared/lib/plan-selector.js';
import {
  isNarrowViewportNow,
  restoreFocusToVisibleTarget,
  useIsNarrowViewport,
} from '../shared/lib/viewport-focus.js';
import { resolveWorkspaceHead } from '../shared/lib/vocab.js';
import { useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { resolveDefaultPlannerConfig } from './channel-actions.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { LeftSidebarChannelRow } from './LeftSidebarChannelRow.js';
import {
  LeftSidebarBrandAndSearch,
  LeftSidebarFooter,
  LeftSidebarSurfaceNav,
  useSidebarOverlayMenus,
} from './LeftSidebarChrome.js';
import { LeftSidebarGroupModal } from './LeftSidebarGroupModal.js';

function byRecency(a: Channel, b: Channel): number {
  const at = Date.parse(a.updatedAt);
  const bt = Date.parse(b.updatedAt);
  if (Number.isNaN(at) || Number.isNaN(bt) || at === bt) {
    return 0;
  }
  return bt - at;
}

export function LeftSidebar({ className }: { readonly className?: string }): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const rosterAgents = useAppStore((s) => s.rosterAgents);

  const setActiveView = useAppStore((s) => s.setActiveView);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const setMobileDrawerOpen = useAppStore((s) => s.setMobileDrawerOpen);
  const setWorkspaceImportOpen = useAppStore((s) => s.setWorkspaceImportOpen);
  const selectWorkspace = useAppStore((s) => s.selectWorkspace);
  const toggleChannelPin = useAppStore((s) => s.toggleChannelPin);
  const pushNotification = useAppStore((s) => s.pushNotification);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const activeRunIdsByChannel = useChatStore((s) => s.activeRunIdsByChannel);
  const loadWorkspaceChannels = useChatStore((s) => s.loadWorkspaceChannels);
  const selectChannel = useChatStore((s) => s.selectChannel);
  const createChannel = useChatStore((s) => s.createChannel);
  const updateChannel = useChatStore((s) => s.updateChannel);
  const deleteChannel = useChatStore((s) => s.deleteChannel);

  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);

  const inboxModel = useInboxStore((s) => s.model);
  const inboxBrief = useInboxStore((s) => s.brief);

  const roomCardsByChannelId = useRoomCardsStore((s) => s.cardsByChannelId);
  const planningChannelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [channelId, cards] of Object.entries(roomCardsByChannelId)) {
      if (cards.some((card) => card.targetPlannerChannelId === channelId)) {
        ids.add(channelId);
      }
    }
    return ids;
  }, [roomCardsByChannelId]);

  const sidebarRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const row = sidebarRef.current?.querySelector<HTMLElement>('.thread-row.is-active') ?? null;
    if (row === null || typeof row.scrollIntoView !== 'function') {
      return;
    }
    row.scrollIntoView({ block: 'nearest' });
  }, [selectedChannelId, activeView]);

  const [collapsedWsIds, setCollapsedWsIds] = useState<ReadonlySet<string>>(() => new Set());
  const [loadingWsIds, setLoadingWsIds] = useState<ReadonlySet<string>>(() => new Set());
  const [failedWsIds, setFailedWsIds] = useState<ReadonlySet<string>>(() => new Set());
  const [renamingChannelId, setRenamingChannelId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingBusy, setRenamingBusy] = useState(false);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmDeleteChannelId, setConfirmDeleteChannelId] = useState<string | null>(null);
  const [deletingChannelId, setDeletingChannelId] = useState<string | null>(null);
  const [openMenuWsId, setOpenMenuWsId] = useState<string | null>(null);
  const [openRowActionsId, setOpenRowActionsId] = useState<string | null>(null);
  const [creatingInWsId, setCreatingInWsId] = useState<string | null>(null);

  const [groupModalWs, setGroupModalWs] = useState<Workspace | null>(null);
  const [groupTitle, setGroupTitle] = useState('群聊');
  const [selectedGroupAgentIds, setSelectedGroupAgentIds] = useState<readonly string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);

  useEffect(() => {
    setRenamingChannelId(null);
    setRenamingBusy(false);
    setConfirmDeleteChannelId(null);
  }, [selectedChannelId]);

  useEffect(() => {
    if (renamingChannelId === null) {
      return;
    }
    const input = renameInputRef.current;
    if (input !== null) {
      input.focus();
      if (typeof input.select === 'function') {
        input.select();
      }
    }
  }, [renamingChannelId]);

  useSidebarOverlayMenus(openMenuWsId, openRowActionsId, setOpenMenuWsId, setOpenRowActionsId);

  const driversModels = useAppStore((s) => s.driversModels);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const enabledAgents = useMemo(() => rosterAgents.filter((a) => a.enabled), [rosterAgents]);
  const groupAgentAvailability = useMemo(
    () =>
      enabledAgents.map((agent) => ({
        agent,
        availability: getAgentAvailability(agent, driversModels),
      })),
    [enabledAgents, driversModels],
  );
  const availableGroupAgents = useMemo(
    () => groupAgentAvailability.filter((entry) => entry.availability.available),
    [groupAgentAvailability],
  );
  const unavailableGroupAgents = useMemo(
    () => groupAgentAvailability.filter((entry) => !entry.availability.available),
    [groupAgentAvailability],
  );
  const availableGroupAgentIdSet = useMemo(
    () => new Set(availableGroupAgents.map((entry) => entry.agent.id)),
    [availableGroupAgents],
  );
  const effectiveSelectedGroupAgentIds = useMemo(
    () => selectedGroupAgentIds.filter((id) => availableGroupAgentIdSet.has(id)),
    [selectedGroupAgentIds, availableGroupAgentIdSet],
  );

  useEffect(() => {
    if (groupModalWs === null) {
      return;
    }
    setSelectedGroupAgentIds((prev) => {
      const next = prev.filter((id) => availableGroupAgentIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [groupModalWs, availableGroupAgentIdSet]);

  const allChannels = useMemo(() => {
    const list: Channel[] = [];
    for (const ws of workspaces) {
      for (const ch of channelsByWorkspace[ws.id] ?? []) {
        list.push(ch);
      }
    }
    return list;
  }, [workspaces, channelsByWorkspace]);

  const pinnedChannels = useMemo(() => allChannels.filter((ch) => ch.pinned), [allChannels]);
  const roomCount = useMemo(
    () => allChannels.filter((ch) => ch.type === 'group').length,
    [allChannels],
  );
  const activeChannelObj = useMemo(
    () => allChannels.find((ch) => ch.id === selectedChannelId) ?? null,
    [allChannels, selectedChannelId],
  );

  const engineReadiness = useMemo(() => {
    if (
      doctorReport !== null &&
      typeof doctorReport.totalAdapterCount === 'number' &&
      doctorReport.totalAdapterCount > 0
    ) {
      return {
        ready: doctorReport.readyAdapterCount ?? 0,
        total: doctorReport.totalAdapterCount,
      };
    }
    if (
      driversModels !== null &&
      Array.isArray(driversModels.engines) &&
      driversModels.engines.length > 0
    ) {
      const ready = driversModels.engines.filter(
        (e) => e.installed && e.authStatus === 'authenticated',
      ).length;
      return { ready, total: driversModels.engines.length };
    }
    return null;
  }, [doctorReport, driversModels]);

  async function handleCreateDirectChannel(
    workspace: Workspace,
    isolationMode: 'local' | 'worktree',
  ): Promise<void> {
    if (creatingInWsId !== null) return;
    setCreatingInWsId(workspace.id);
    setOpenMenuWsId(null);
    setCollapsedWsIds((prev) => {
      if (!prev.has(workspace.id)) return prev;
      const next = new Set(prev);
      next.delete(workspace.id);
      return next;
    });
    try {
      const title = isolationMode === 'worktree' ? '工作树对话' : '新对话';
      const defaults = resolveDefaultPlannerConfig();
      const ch = await createChannel(workspace.id, {
        type: 'planner',
        title,
        isolationMode,
        ...(defaults.plannerAgentId !== null ? { plannerAgentId: defaults.plannerAgentId } : {}),
        ...(defaults.sessionAdapterOverride !== null
          ? { sessionAdapterOverride: defaults.sessionAdapterOverride }
          : {}),
        ...(defaults.sessionModelOverride !== null
          ? { sessionModelOverride: defaults.sessionModelOverride }
          : {}),
        ...(defaults.sessionEffortOverride !== null
          ? { sessionEffortOverride: defaults.sessionEffortOverride }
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
    if (groupModalWs === null || effectiveSelectedGroupAgentIds.length < 2 || creatingGroup) {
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
        members: effectiveSelectedGroupAgentIds.map((rosterAgentId) => ({ rosterAgentId })),
      });
      setCollapsedWsIds((prev) => {
        if (!prev.has(groupModalWs.id)) return prev;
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

  async function loadWorkspaceData(workspaceId: string, notifyOnError: boolean): Promise<void> {
    setLoadingWsIds((prev) => new Set(prev).add(workspaceId));
    setFailedWsIds((prev) => {
      if (!prev.has(workspaceId)) return prev;
      const next = new Set(prev);
      next.delete(workspaceId);
      return next;
    });
    try {
      await Promise.all([loadWorkspaceChannels(workspaceId), loadWorkspacePlans(workspaceId)]);
    } catch (err) {
      setFailedWsIds((prev) => new Set(prev).add(workspaceId));
      if (notifyOnError) {
        pushNotification(
          'warning',
          '工作空间加载警告',
          err instanceof Error ? err.message : '无法加载工作空间数据。',
        );
      }
    } finally {
      setLoadingWsIds((prev) => {
        if (!prev.has(workspaceId)) return prev;
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
    }
  }

  function handleToggleWorkspace(workspaceId: string): void {
    requestGuardedAction(() => {
      selectWorkspace(workspaceId);
      setActiveView('workspaces');
      setOpenMenuWsId(null);
      setConfirmDeleteChannelId(null);
      setRenamingChannelId(null);

      setCollapsedWsIds((prev) => {
        const next = new Set(prev);
        if (next.has(workspaceId)) next.delete(workspaceId);
        else next.add(workspaceId);
        return next;
      });

      if (channelsByWorkspace[workspaceId] === undefined) {
        void loadWorkspaceData(workspaceId, true);
      }
    });
  }

  function handleSelectChannel(ch: Channel): void {
    requestGuardedAction(() => {
      const closingNarrowDrawer = isNarrowViewportNow() && mobileDrawerOpen;
      selectWorkspace(ch.workspaceId);
      setActiveView('workspaces');
      setMobileDrawerOpen(false);
      if (closingNarrowDrawer) {
        restoreFocusToVisibleTarget(
          null,
          '#center-header #btn-toggle-sidebar, #stage-header #btn-toggle-sidebar, #composer-input',
        );
      }
      setConfirmDeleteChannelId(null);
      setOpenMenuWsId(null);
      void selectChannel(ch.id).catch((err) => {
        pushNotification(
          'error',
          '对话加载失败',
          err instanceof Error ? err.message : '无法打开该对话。',
        );
      });
      const resolved = resolveChannelPlan({
        workspaceId: ch.workspaceId,
        channelId: ch.id,
        channelsByWorkspace,
        plansByWorkspace,
        planDetailsById,
      });
      if (resolved.planId !== null) {
        void selectPlan(resolved.planId).catch(() => {});
      } else {
        void selectPlan(null);
      }
    });
  }

  async function handleSaveRename(ch: Channel): Promise<void> {
    if (renamingBusy) return;
    const trimmed = renameDraft.trim();
    if (trimmed.length === 0 || trimmed === ch.title) {
      setRenamingChannelId(null);
      return;
    }
    setRenamingBusy(true);
    try {
      await updateChannel(ch.id, { title: trimmed });
      setRenamingChannelId(null);
    } catch (err) {
      pushNotification(
        'error',
        '重命名失败',
        err instanceof Error ? err.message : '无法更新对话标题。',
      );
    } finally {
      setRenamingBusy(false);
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

  const isNarrowViewport = useIsNarrowViewport();
  const isSidebarHidden = isNarrowViewport ? !mobileDrawerOpen : sidebarCollapsed;

  function renderChannelRow(ch: Channel, isPinnedSection: boolean): ReactElement {
    const isActive = activeView === 'workspaces' && selectedChannelId === ch.id;
    const isRenaming = !isPinnedSection && renamingChannelId === ch.id;
    const isConfirming = !isPinnedSection && confirmDeleteChannelId === ch.id;
    const activeRunsForChannel = activeRunIdsByChannel[ch.id] ?? [];
    const resolvedRowPlan = resolveChannelPlan({
      workspaceId: ch.workspaceId,
      channelId: ch.id,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    });
    const subtasks = resolvedRowPlan.detail?.subtasks ?? [];
    const hasRunning =
      activeRunsForChannel.length > 0 || subtasks.some((s) => s.status === 'running');
    const derivedPresence = inboxModel.presenceByChannelId[ch.id];
    const presence =
      derivedPresence === 'attend'
        ? 'attend'
        : hasRunning || derivedPresence === 'run'
          ? 'run'
          : 'done';

    return (
      <LeftSidebarChannelRow
        key={`${isPinnedSection ? 'pin-' : ''}${ch.id}`}
        channel={ch}
        isPinnedSection={isPinnedSection}
        isActive={isActive}
        isRenaming={isRenaming}
        isConfirmingDelete={isConfirming}
        deletingChannelId={deletingChannelId}
        presence={presence}
        isPlanningChannel={planningChannelIds.has(ch.id)}
        openRowActionsId={openRowActionsId}
        renameDraft={renameDraft}
        renamingBusy={renamingBusy}
        renameInputRef={renameInputRef}
        onRenameDraftChange={setRenameDraft}
        onSaveRename={(target) => {
          void handleSaveRename(target);
        }}
        onCancelRename={() => setRenamingChannelId(null)}
        onStartRename={(target) => {
          setConfirmDeleteChannelId(null);
          setRenamingChannelId(target.id);
          setRenameDraft(target.title);
        }}
        onSelectChannel={handleSelectChannel}
        onToggleRowActions={(rowKey) =>
          setOpenRowActionsId((prev) => (prev === rowKey ? null : rowKey))
        }
        onCloseRowActions={() => setOpenRowActionsId(null)}
        onTogglePin={(target) => {
          void handleTogglePin(target);
        }}
        onToggleDeleteConfirm={(target) => {
          setRenamingChannelId(null);
          setConfirmDeleteChannelId(isConfirming ? null : target.id);
        }}
        onCancelDeleteConfirm={() => setConfirmDeleteChannelId(null)}
        onConfirmDelete={(target) => {
          void handleConfirmDeleteChannel(target);
        }}
      />
    );
  }

  return (
    <aside
      id="left-sidebar"
      ref={sidebarRef}
      className={sidebarClasses}
      aria-label="主导航与工作空间列表"
      aria-hidden={isSidebarHidden || undefined}
      inert={isSidebarHidden ? true : undefined}
    >
      <LeftSidebarBrandAndSearch inboxModel={inboxModel} inboxBrief={inboxBrief} />

      <div id="sidebar-content" className="sidebar-scroll scroller">
        <LeftSidebarSurfaceNav
          activeChannelObj={activeChannelObj}
          roomCount={roomCount}
          inboxModel={inboxModel}
        />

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

        <div className="sidebar-section-head v6-sidebar-divider">
          <span>工作区</span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            style={{ height: '26px', padding: '0 6px' }}
            title="零配置导入本地项目或目录"
            onClick={() => {
              requestGuardedAction(() => {
                setWorkspaceImportOpen(true);
              });
            }}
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
            const wsChannels = [...(channelsByWorkspace[ws.id] ?? [])].sort(byRecency);
            const isExpanded = !collapsedWsIds.has(ws.id);
            const menuOpen = openMenuWsId === ws.id;
            const wsHead = resolveWorkspaceHead(ws);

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
                      {ws.kind === 'git' ? (
                        <span
                          className={`ws-branch mono${wsHead.isError ? ' text-danger' : ' muted'}`}
                          title={wsHead.detail}
                        >
                          {wsHead.label}
                        </span>
                      ) : null}
                    </span>
                  </button>

                  <div className="ws-hover-actions">
                    <button
                      type="button"
                      className="ws-mini-btn ws-add-btn"
                      data-ws-add-for={ws.id}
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
                        requestGuardedAction(() => {
                          void handleCreateDirectChannel(ws, 'local');
                        });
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
                          requestGuardedAction(() => {
                            void handleCreateDirectChannel(ws, 'worktree');
                          });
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
                      onClick={() => {
                        requestGuardedAction(() => {
                          openGroupChatModal(ws);
                        });
                      }}
                    >
                      <span className="row-sm">
                        <Users size={14} strokeWidth={1.5} />
                        <span>新建群聊</span>
                      </span>
                    </button>
                  </div>
                ) : null}

                {isExpanded ? (
                  channelsByWorkspace[ws.id] === undefined ? (
                    failedWsIds.has(ws.id) ? (
                      <button
                        type="button"
                        className="ws-empty-state ws-retry-btn text-xs"
                        data-ws-unloaded={ws.id}
                        onClick={() => {
                          void loadWorkspaceData(ws.id, true);
                        }}
                      >
                        频道未加载，点击重试
                      </button>
                    ) : (
                      <div className="ws-empty-state muted text-xs" data-ws-unloaded={ws.id}>
                        {loadingWsIds.has(ws.id) ? '正在加载频道…' : '正在同步频道…'}
                      </div>
                    )
                  ) : (
                    wsChannels.map((ch) => renderChannelRow(ch, false))
                  )
                ) : null}
              </div>
            );
          })
        )}
      </div>

      <LeftSidebarFooter engineReadiness={engineReadiness} />

      <LeftSidebarGroupModal
        workspace={groupModalWs}
        groupTitle={groupTitle}
        creatingGroup={creatingGroup}
        enabledAgentsCount={enabledAgents.length}
        groupAgentAvailability={groupAgentAvailability}
        availableGroupAgents={availableGroupAgents}
        unavailableGroupAgents={unavailableGroupAgents}
        effectiveSelectedGroupAgentIds={effectiveSelectedGroupAgentIds}
        onGroupTitleChange={setGroupTitle}
        onToggleAgent={(agentId) =>
          setSelectedGroupAgentIds((prev) =>
            prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId],
          )
        }
        onClose={() => setGroupModalWs(null)}
        onSubmit={(e) => {
          void handleCreateGroupSubmit(e);
        }}
      />
    </aside>
  );
}
