import {
  type Channel,
  type Workspace,
} from '@agent-delegate/shared';
import {
  AlertCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  GitBranch,
  Inbox,
  MessageSquare,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { type FormEvent, type ReactElement, useEffect, useMemo, useRef, useState } from 'react';
import {
  isNarrowViewportNow,
  restoreFocusToVisibleTarget,
  useIsNarrowViewport,
} from '../../hooks/useStudioNavigation.js';
import { useAppStore } from '../../stores/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';
import { resolveDefaultPlannerConfig } from '../../stores/channel-actions.js';
import { usePaletteStore } from '../../stores/palette-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useRoomCardsStore } from '../../stores/room-store.js';
import { rememberNavigationOrigin, switchSurface } from '../../stores/ui-actions.js';
import { formatModShortcut } from '../../lib/platform.js';
import { resolveChannelPlan } from '../../lib/plan-selector.js';
import { adapterDisplayName, getAgentAvailability } from '../../lib/engine-availability.js';
import { resolveWorkspaceHead } from '../../lib/vocab.js';
import { BrandMark, Button, Modal } from '../ui/index.js';
import { isElementFocusable, isNodeLike, registerOverlayLayer } from '../ui/dialog-a11y.js';
import { PresenceMark } from '../ui/PresenceMark.js';

export interface LeftSidebarProps {
  readonly className?: string;
}

/**
 * 工作区频道排序：最近更新/新建的排前面（置顶区独立，不参与）。
 * 刚转交出来的规划频道因此落在可见区顶部，而不是被追加到列表末尾掉出视口。
 * 时间戳相同或不可解析时返回 0，依赖 Array.prototype.sort 的稳定性保留原有顺序。
 */
function byRecency(a: Channel, b: Channel): number {
  const at = Date.parse(a.updatedAt);
  const bt = Date.parse(b.updatedAt);
  if (Number.isNaN(at) || Number.isNaN(bt) || at === bt) {
    return 0;
  }
  return bt - at;
}

export function LeftSidebar({ className }: LeftSidebarProps): ReactElement {
  const activeView = useAppStore((s) => s.activeView);
  const sidebarCollapsed = useAppStore((s) => s.sidebarCollapsed);
  const mobileDrawerOpen = useAppStore((s) => s.mobileDrawerOpen);
  const workspaces = useAppStore((s) => s.workspaces);
  const initialDataLoaded = useAppStore((s) => s.initialDataLoaded);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);

  const setActiveView = useAppStore((s) => s.setActiveView);
  const openSettings = useAppStore((s) => s.openSettings);
  const requestGuardedAction = useAppStore((s) => s.requestGuardedAction);
  const setSidebarCollapsed = useAppStore((s) => s.setSidebarCollapsed);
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
  const selectedSubtaskId = usePlanStore((s) => s.selectedSubtaskId);
  const loadWorkspacePlans = usePlanStore((s) => s.loadWorkspacePlans);
  const selectPlan = usePlanStore((s) => s.selectPlan);
  const selectSubtask = usePlanStore((s) => s.selectSubtask);

  const inboxModel = useInboxStore((s) => s.model);
  const inboxBrief = useInboxStore((s) => s.brief);

  // 转交出来的规划频道：需求卡的 targetPlannerChannelId 指向它（room-store 在转交成功时写入）。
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

  // 选中频道变化（含刚新建/刚转交出来的频道）时把活动行滚进视口，
  // 否则列表底部的行会静默地停在折叠线以下。happy-dom / SSR 里 scrollIntoView 可能不存在。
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

  // Minimal Group Chat checklist modal state
  const [groupModalWs, setGroupModalWs] = useState<Workspace | null>(null);
  const [groupTitle, setGroupTitle] = useState('群聊');
  const [selectedGroupAgentIds, setSelectedGroupAgentIds] = useState<readonly string[]>([]);
  const [creatingGroup, setCreatingGroup] = useState(false);

  // Reset transient inline rename / delete confirmation when switching channels (M05-009)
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

  useEffect(() => {
    if ((openMenuWsId === null && openRowActionsId === null) || typeof globalThis.window === 'undefined') {
      return;
    }
    const doc = globalThis.document;
    const layer = registerOverlayLayer(doc, {
      kind: 'popover',
      getRootElement: () =>
        doc?.querySelector<HTMLElement>(
          openRowActionsId !== null ? '.thread-row-actions' : '[role="menu"]',
        ) ?? null,
      baseZIndex: 45,
    });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (!layer.isTopmost()) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (openRowActionsId !== null) {
          const closedId = openRowActionsId;
          setOpenRowActionsId(null);
          const trigger = doc?.querySelector<HTMLElement>(
            `[data-row-more-for="${closedId}"]`,
          );
          if (isElementFocusable(trigger)) trigger.focus();
          return;
        }
        const closedWsId = openMenuWsId;
        setOpenMenuWsId(null);
        if (closedWsId !== null) {
          const trigger = doc?.querySelector<HTMLElement>(
            `[data-ws-add-for="${closedWsId}"]`,
          );
          if (isElementFocusable(trigger)) trigger.focus();
        }
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        const menuRoot = doc?.querySelector<HTMLElement>(
          openRowActionsId !== null ? '.thread-row-actions' : '[role="menu"]',
        );
        const items = Array.from(
          menuRoot?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [],
        );
        if (items.length === 0) return;
        event.preventDefault();
        const cur = items.indexOf(doc.activeElement as HTMLElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : cur < 0
                ? event.key === 'ArrowUp'
                  ? items.length - 1
                  : 0
                : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent | MouseEvent): void => {
      if (!layer.isTopmost()) {
        return;
      }
      const target = isNodeLike(event.target) ? (event.target as HTMLElement) : null;
      if (openMenuWsId !== null && target?.closest('[role="menu"], .ws-hover-actions') === null) {
        setOpenMenuWsId(null);
      }
      if (
        openRowActionsId !== null &&
        target?.closest('.thread-row-actions, .thread-more-btn') === null
      ) {
        setOpenRowActionsId(null);
      }
    };
    const keyTarget = doc.defaultView ?? globalThis.window ?? doc;
    keyTarget.addEventListener('keydown', onKeyDown, true);
    doc.addEventListener('pointerdown', onPointerDown);
    return () => {
      keyTarget.removeEventListener('keydown', onKeyDown, true);
      doc.removeEventListener('pointerdown', onPointerDown);
      layer.dispose();
    };
  }, [openMenuWsId, openRowActionsId]);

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

  // Sync checked group members immediately if an engine becomes unavailable while modal is open (M05-012)
  useEffect(() => {
    if (groupModalWs === null) {
      return;
    }
    setSelectedGroupAgentIds((prev) => {
      const next = prev.filter((id) => availableGroupAgentIdSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [groupModalWs, availableGroupAgentIdSet]);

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

  const threadCount = useMemo(
    () => allChannels.filter((ch) => ch.type !== 'group').length,
    [allChannels],
  );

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
    if (driversModels !== null && Array.isArray(driversModels.engines) && driversModels.engines.length > 0) {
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
      // 默认角色 + 可用引擎：与 ⌘N / 命令面板 / 收件箱同源（stores/channel-actions.ts）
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
    const selectedAvailableIds = effectiveSelectedGroupAgentIds;
    if (selectedAvailableIds.length < 2) {
      pushNotification(
        'warning',
        '可用成员不足 2 位',
        unavailableGroupAgents.length > 0
          ? `当前不可用的成员：${unavailableGroupAgents
              .map((entry) => `${entry.agent.displayName}（${entry.availability.label}）`)
              .join('、')}。请先检查引擎登录或切换可用引擎。`
          : '请至少选择 2 位可用成员。',
      );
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
        members: selectedAvailableIds.map((rosterAgentId) => ({ rosterAgentId })),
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

  async function loadWorkspaceData(workspaceId: string, notifyOnError: boolean): Promise<void> {
    setLoadingWsIds((prev) => {
      const next = new Set(prev);
      next.add(workspaceId);
      return next;
    });
    setFailedWsIds((prev) => {
      if (!prev.has(workspaceId)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(workspaceId);
      return next;
    });
    try {
      await Promise.all([
        loadWorkspaceChannels(workspaceId),
        loadWorkspacePlans(workspaceId),
      ]);
    } catch (err) {
      setFailedWsIds((prev) => {
        const next = new Set(prev);
        next.add(workspaceId);
        return next;
      });
      if (notifyOnError) {
        pushNotification(
          'warning',
          '工作空间加载警告',
          err instanceof Error ? err.message : '无法加载工作空间数据。',
        );
      }
    } finally {
      setLoadingWsIds((prev) => {
        if (!prev.has(workspaceId)) {
          return prev;
        }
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
        if (next.has(workspaceId)) {
          next.delete(workspaceId);
        } else {
          next.add(workspaceId);
        }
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
    if (renamingBusy) {
      return;
    }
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

  const activeWs = workspaces.find((w) => w.id === selectedWorkspaceId) ?? workspaces[0] ?? null;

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
    const planDetail = resolvedRowPlan.detail;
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
              ref={renameInputRef}
              autoFocus
              aria-label={`重命名对话 ${ch.title}`}
              className="input"
              value={renameDraft}
              disabled={renamingBusy}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) {
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSaveRename(ch);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenamingChannelId(null);
                }
              }}
            />
            <button
              type="button"
              className="ws-mini-btn"
              aria-label="保存对话标题"
              disabled={renamingBusy}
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
              disabled={renamingBusy}
              onClick={() => setRenamingChannelId(null)}
            >
              <X size={14} strokeWidth={1.5} />
            </button>
          </div>
        ) : (
          <div
            className={`thread-row${isPinnedSection ? ' thread-row--pinned' : ''}${isActive ? ' is-active' : ''}${openRowActionsId === `${isPinnedSection ? 'pin-' : ''}${ch.id}` ? ' is-actions-open' : ''}`}
          >
            <button
              type="button"
              className="thread-item"
              title={ch.title}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => {
                setOpenRowActionsId(null);
                handleSelectChannel(ch);
              }}
            >
              <span className="thread-item-left">
                <PresenceMark state={presence} showDone />
                <span className="thread-title">{ch.title}</span>
                {ch.type === 'group' ? (
                  <span className="thread-room-tag">圆桌</span>
                ) : planningChannelIds.has(ch.id) ? (
                  <span className="thread-plan-tag">规划</span>
                ) : isWorktreeThread ? (
                  <GitBranch
                    size={13}
                    strokeWidth={1.6}
                    className="thread-wt-tag shrink-0"
                    aria-label="工作树对话"
                  />
                ) : null}
              </span>
            </button>

            <button
              type="button"
              className="thread-more-btn"
              data-row-more-for={`${isPinnedSection ? 'pin-' : ''}${ch.id}`}
              aria-label={`更多操作 ${ch.title}`}
              aria-expanded={openRowActionsId === `${isPinnedSection ? 'pin-' : ''}${ch.id}`}
              title={`更多操作 ${ch.title}`}
              onClick={(e) => {
                e.stopPropagation();
                const rowKey = `${isPinnedSection ? 'pin-' : ''}${ch.id}`;
                setOpenRowActionsId((prev) => (prev === rowKey ? null : rowKey));
              }}
            >
              <MoreHorizontal size={14} strokeWidth={1.5} />
            </button>

            <div className="thread-row-actions">
              <button
                type="button"
                className={`thread-pin-btn${ch.pinned ? ' is-pinned' : ''}`}
                title={ch.pinned ? '取消置顶' : '置顶对话'}
                aria-label={ch.pinned ? `取消置顶 ${ch.title}` : `置顶 ${ch.title}`}
                onClick={() => {
                  setOpenRowActionsId(null);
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
                      setOpenRowActionsId(null);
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
                      setOpenRowActionsId(null);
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
            <div className="thread-confirm-copy">
              <strong className="thread-confirm-title text-danger">删除「{ch.title}」？</strong>
              <span className="thread-confirm-note">
                {ch.type === 'group'
                  ? '将永久清除该圆桌的对话记录与成员配置，此操作不可撤销。'
                  : isWorktreeThread
                    ? '将永久清除该对话记录并清理关联工作树，此操作不可撤销。'
                    : '将永久清除该对话的消息与执行记录，此操作不可撤销。'}
              </span>
            </div>
            <div className="thread-confirm-actions">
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
                确认删除
              </button>
            </div>
          </div>
        ) : null}
      </div>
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
      <div className="v6-brand">
        <BrandMark size={32} className="v6-brand-logo" />
        <span className="v6-brand-name">Agent Delegate</span>
        <button
          type="button"
          className="btn btn--ghost btn--icon sidebar-collapse-btn"
          aria-label="收起左侧导航栏"
          title={`收起左侧导航栏 (${formatModShortcut('B')})`}
          onClick={() => {
            if (isNarrowViewportNow()) {
              setMobileDrawerOpen(false);
            } else {
              setSidebarCollapsed(true);
            }
            restoreFocusToVisibleTarget(
              null,
              '#center-header #btn-toggle-sidebar, #stage-header #btn-toggle-sidebar, .desk-head #btn-toggle-sidebar',
            );
          }}
        >
          <PanelLeftClose size={14} strokeWidth={1.5} />
        </button>
      </div>

      <div id="sidebar-top" className="sidebar-top sidebar-top--row">
        {/* 07 §8.2 #19 / 契约 3.6：侧栏顶部「搜索 + 阻塞待办入口」 */}
        <button
          type="button"
          id="btn-sidebar-search"
          className="sidebar-action-btn"
          aria-label="搜索待办、线程、文件、动作"
          onClick={() => usePaletteStore.getState().openPalette()}
        >
          <span className="sidebar-action-left">
            <Search size={14} strokeWidth={1.5} />
            <span>搜索或跳转</span>
          </span>
          <kbd className="kbd">{formatModShortcut('K')}</kbd>
        </button>
        {inboxModel.attentionCount > 0 ? (
          <button
            type="button"
            id="btn-sidebar-attend"
            className="sidebar-attend-pill"
            data-testid="sidebar-attend-pill"
            aria-label={`待你处理 ${inboxModel.attentionCount} 项，打开待办详情`}
            title={`查看待你处理的 ${inboxModel.attentionCount} 项阻塞待办`}
            onClick={() => useInboxStore.getState().openTodoDrawer(null)}
          >
            <span className="mark mark--attend" aria-hidden="true" />
            <span>待处理</span>
            <span className="mono">{inboxModel.attentionCount}</span>
          </button>
        ) : null}
        {inboxModel.running.length > 0 || inboxModel.later.length > 0 || inboxBrief !== null ? (
          <button
            type="button"
            id="btn-sidebar-activity"
            className="sidebar-activity-pill"
            data-testid="sidebar-activity-pill"
            aria-label="打开后台运行与待办详情"
            title={`后台运行 ${inboxModel.running.length} · 稍后查看 ${inboxModel.later.length}${inboxBrief !== null ? ' · 有返回简报' : ''}`}
            onClick={() => useInboxStore.getState().openTodoDrawer(null)}
          >
            {inboxModel.running.length > 0 ? (
              <span className="sidebar-activity-seg">
                <PresenceMark state="run" />
                <span>运行</span>
                <span className="mono">{inboxModel.running.length}</span>
              </span>
            ) : null}
            {inboxBrief !== null ? <span className="sidebar-activity-seg">简报</span> : null}
            {inboxModel.later.length > 0 ? (
              <span className="sidebar-activity-seg">
                <span>稍后</span>
                <span className="mono">{inboxModel.later.length}</span>
              </span>
            ) : null}
          </button>
        ) : null}
      </div>

      <div id="sidebar-content" className="sidebar-scroll scroller">
        <nav className="v6-surfaces" aria-label="主工作区导航">
          <button
            type="button"
            id="nav-surface-inbox"
            data-surface-nav="inbox"
            className={`sidebar-nav-item v6-surface-btn${activeView === 'inbox' ? ' is-active' : ''}`}
            aria-current={activeView === 'inbox' ? 'page' : undefined}
            onClick={() => {
              requestGuardedAction(() => {
                setActiveView('inbox');
                setMobileDrawerOpen(false);
              });
            }}
          >
            <Inbox size={16} strokeWidth={1.6} className="shrink-0" />
            <span>收件箱</span>
            {inboxModel.running.length > 0 ? (
              <span
                className="v6-surface-run"
                title={`后台运行 ${inboxModel.running.length} 项`}
                aria-label={`后台运行 ${inboxModel.running.length} 项`}
              >
                <PresenceMark state="run" />
                <span className="mono">{inboxModel.running.length}</span>
              </span>
            ) : null}
            {inboxModel.attentionCount > 0 ? (
              <span className="attend-count" aria-label={`${inboxModel.attentionCount} 项需要你处理`}>
                {inboxModel.attentionCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            id="nav-surface-threads"
            data-surface-nav="threads"
            className={`sidebar-nav-item v6-surface-btn${activeView === 'workspaces' && activeChannelObj?.type !== 'group' ? ' is-active' : ''}`}
            aria-current={
              activeView === 'workspaces' && activeChannelObj?.type !== 'group' ? 'page' : undefined
            }
            onClick={() => {
              setMobileDrawerOpen(false);
              switchSurface(2);
            }}
          >
            <MessageSquare size={16} strokeWidth={1.6} className="shrink-0" />
            <span>线程</span>
            <span className="v6-surface-count mono">{threadCount}</span>
          </button>

          <button
            type="button"
            id="nav-surface-rooms"
            data-surface-nav="rooms"
            className={`sidebar-nav-item v6-surface-btn${activeView === 'workspaces' && activeChannelObj?.type === 'group' ? ' is-active' : ''}`}
            aria-current={
              activeView === 'workspaces' && activeChannelObj?.type === 'group' ? 'page' : undefined
            }
            onClick={() => {
              setMobileDrawerOpen(false);
              switchSurface(3);
            }}
          >
            <Users size={16} strokeWidth={1.6} className="shrink-0" />
            <span>圆桌</span>
            <span className="v6-surface-count mono">{roomCount}</span>
          </button>

          <button
            type="button"
            id="sidebar-assets"
            className={`sidebar-nav-item v6-surface-btn${activeView === 'assets' ? ' is-active' : ''}`}
            aria-current={activeView === 'assets' ? 'page' : undefined}
            onClick={() => {
              if (activeView === 'assets') {
                setMobileDrawerOpen(false);
                return;
              }
              requestGuardedAction(() => {
                rememberNavigationOrigin();
                setActiveView('assets');
                setMobileDrawerOpen(false);
              });
            }}
          >
            <BookOpen size={16} strokeWidth={1.6} className="shrink-0" />
            <span>记忆与规则</span>
          </button>
        </nav>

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

      <footer id="sidebar-footer" className="sidebar-footer v6-sidebar-footer">
        <div className="v6-sidebar-footer-row">
          <button
            type="button"
            id="btn-sidebar-settings"
            className="sidebar-settings-trigger"
            onClick={() => {
              requestGuardedAction(() => {
                rememberNavigationOrigin();
                openSettings('engines');
              });
            }}
          >
            <Settings size={15} strokeWidth={1.6} />
            <span>设置</span>
          </button>
          {engineReadiness !== null ? (
            <button
              type="button"
              className="v6-engine-pill"
              data-ready={
                engineReadiness.ready === 0
                  ? 'none'
                  : engineReadiness.ready < engineReadiness.total
                    ? 'partial'
                    : 'all'
              }
              title={`已就绪 ${engineReadiness.ready}/${engineReadiness.total} 个本地引擎，点击检查引擎状态`}
              onClick={() => {
                requestGuardedAction(() => {
                  rememberNavigationOrigin();
                  openSettings('engines');
                });
              }}
            >
              {engineReadiness.ready === 0 ? (
                <AlertCircle
                  size={14}
                  strokeWidth={1.8}
                  className="v6-engine-pill-ic is-none"
                  aria-hidden="true"
                />
              ) : (
                <Check size={14} strokeWidth={2} className="v6-engine-pill-ic" aria-hidden="true" />
              )}
              <span className="mono">
                {engineReadiness.ready}/{engineReadiness.total}
              </span>
              <span>引擎可用</span>
            </button>
          ) : null}
        </div>
        <div
          className="v6-trust-foot"
          title="工作区文件、会话与状态均保存在本机；仅在向外部 CLI 引擎发起推理时由对应 CLI 联网处理"
        >
          <Monitor size={13} strokeWidth={1.6} aria-hidden="true" />
          <span>本地工作区 · 状态存本机</span>
        </div>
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
              disabled={creatingGroup || effectiveSelectedGroupAgentIds.length < 2}
            >
              创建群聊（{effectiveSelectedGroupAgentIds.length}）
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
              <>
                {unavailableGroupAgents.length > 0 ? (
                  <div className="form-hint" role="status" data-group-availability-warning="true">
                    当前不可用（创建后发言会被自动跳过，已禁止勾选）：
                    {unavailableGroupAgents
                      .map((entry) => `${entry.agent.displayName}（${entry.availability.label}）`)
                      .join('、')}
                  </div>
                ) : null}
                {availableGroupAgents.length < 2 ? (
                  <div className="form-hint" role="status">
                    当前可用角色不足 2 位（{availableGroupAgents.length}/2）。请先到「设置 → 本地引擎体检」检查登录状态或切换可用引擎。
                  </div>
                ) : null}
                <div className="stack-xs">
                  {groupAgentAvailability.map(({ agent, availability }) => {
                    const unavailable = !availability.available;
                    const checked = !unavailable && effectiveSelectedGroupAgentIds.includes(agent.id);
                    return (
                      <label key={agent.id} className="check-row" aria-disabled={unavailable}>
                        <span className="row-sm min-w-0">
                          <input
                            type="checkbox"
                            className="matrix-check"
                            checked={checked}
                            disabled={creatingGroup || unavailable}
                            onChange={() => {
                              if (unavailable) {
                                return;
                              }
                              setSelectedGroupAgentIds((prev) =>
                                prev.includes(agent.id)
                                  ? prev.filter((id) => id !== agent.id)
                                  : [...prev, agent.id],
                              );
                            }}
                          />
                          <span className="font-semibold truncate">{agent.displayName}</span>
                          {unavailable ? <span className="chip">{availability.label}</span> : null}
                        </span>
                        <span className="muted text-xs">
                          {adapterDisplayName(agent.adapterId)}
                          {unavailable ? ` · ${availability.detail}` : ''}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </form>
      </Modal>
    </aside>
  );
}
