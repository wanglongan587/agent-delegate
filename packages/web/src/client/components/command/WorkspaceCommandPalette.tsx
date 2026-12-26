import { type ReactElement, useEffect, useMemo } from 'react';
import { adapterDisplayName } from '../../shared/lib/engine-availability.js';
import type { InboxCard } from '../../shared/lib/inbox-model.js';
import {
  applyRecents,
  buildPaletteItems,
  filterPaletteItems,
  groupPaletteItems,
  isActivatable,
  type PaletteInboxEntry,
  type PaletteItem,
  type PaletteRunningEntry,
  type PaletteSource,
} from '../../shared/lib/palette-model.js';
import { isMacPlatform } from '../../shared/lib/platform.js';
import { resolveChannelPlan } from '../../shared/lib/plan-selector.js';
import { makeScopedDiffKey, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { useInboxStore } from '../../stores/inbox-store.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { useReviewStore } from '../../stores/review-store.js';
import { useSystemLogStore } from '../../stores/system-log-store.js';
import type { SettingsSection } from '../../shared/state/types.js';
import { useWorkbenchStore } from '../../stores/workbench-store.js';
import {
  createNewRoom,
  createNewThread,
  openFullReview,
  openSystemLogDock,
  rememberNavigationOrigin,
  switchSurface,
  toggleEvidencePane,
} from '../../stores/ui-actions.js';
import { CommandDialog, type CommandGroup } from '../../shared/ui/CommandDialog.js';

function formatCardLabel(card: InboxCard): string {
  switch (card.kind) {
    case 'permission':
      return `权限审批 · ${card.what}`;
    case 'plan':
      return `计划审批 · ${card.title}`;
    case 'delivery':
      return `交付验收 · ${card.title}`;
    case 'conflict':
      return `合入冲突 · ${card.title}`;
    case 'stalled':
      return `无进展 (${card.idleMinutes}m) · ${card.threadTitle ?? card.agentLabel ?? '后台运行'}`;
    case 'escape':
      return `越界记录 · ${card.subtaskTitle}`;
  }
}

function formatCardMeta(
  card: InboxCard,
  workspaceNameById: ReadonlyMap<string, string>,
): string {
  const wsName = card.workspaceId !== null ? workspaceNameById.get(card.workspaceId) : undefined;
  const parts: string[] = [];
  if (wsName !== undefined) {
    parts.push(wsName);
  }
  if (card.threadTitle !== null && card.threadTitle.trim().length > 0) {
    parts.push(card.threadTitle);
  } else if (card.channelId === null) {
    parts.push('无关联会话 · 在待办详情处理');
  }
  return parts.join(' / ');
}

export function WorkspaceCommandPalette(): ReactElement | null {
  const open = usePaletteStore((s) => s.open);
  const query = usePaletteStore((s) => s.query);
  const activeIndex = usePaletteStore((s) => s.activeIndex);
  const recentIds = usePaletteStore((s) => s.recentIds);
  const setQuery = usePaletteStore((s) => s.setQuery);
  const setActiveIndex = usePaletteStore((s) => s.setActiveIndex);
  const clampActiveIndex = usePaletteStore((s) => s.clampActiveIndex);
  const closePalette = usePaletteStore((s) => s.closePalette);
  const pushRecent = usePaletteStore((s) => s.pushRecent);

  const activeView = useAppStore((s) => s.activeView);
  const workspaces = useAppStore((s) => s.workspaces);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const diffPaneCollapsed = useAppStore((s) => s.diffPaneCollapsed);
  const activeDiffScope = useAppStore((s) => s.activeDiffScope);
  const scopedDiffsByKey = useAppStore((s) => s.scopedDiffsByKey);
  const scopedDiffFullByKey = useAppStore((s) => s.scopedDiffFullByKey);
  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const selectedChannelId = useChatStore((s) => s.selectedChannelId);
  const plansByWorkspace = usePlanStore((s) => s.plansByWorkspace);
  const planDetailsById = usePlanStore((s) => s.planDetailsById);
  const reviewPlanId = useReviewStore((s) => s.planId);
  const reviewWorkspaceId = useReviewStore((s) => s.workspaceId);
  const reviewChannelId = useReviewStore((s) => s.channelId);
  const reviewDiff = useReviewStore((s) => s.diff);

  const inboxModel = useInboxStore((s) => s.model);
  const brief = useInboxStore((s) => s.brief);

  const source = useMemo<PaletteSource>(() => {
    const resolved = resolveChannelPlan({
      workspaceId: selectedWorkspaceId,
      channelId: selectedChannelId,
      channelsByWorkspace,
      plansByWorkspace,
      planDetailsById,
    });
    const { planId, workspaceId, channelId } = resolved;
    const workspaceNameById = new Map(workspaces.map((ws) => [ws.id, ws.name]));

    const channels =
      selectedWorkspaceId !== null
        ? (channelsByWorkspace[selectedWorkspaceId] ?? [])
        : workspaces.flatMap((ws) => channelsByWorkspace[ws.id] ?? []);

    const planFiles: string[] = [];
    if (planId !== null) {
      if (
        reviewPlanId === planId &&
        reviewWorkspaceId === workspaceId &&
        reviewChannelId !== null &&
        reviewChannelId === channelId &&
        reviewDiff !== null
      ) {
        for (const file of reviewDiff.files) {
          planFiles.push(file.filePath);
        }
      } else if (workspaceId !== null && channelId !== null) {
        const planKey = makeScopedDiffKey(workspaceId, 'all_plan', channelId, { planId });
        const legacyKey = makeScopedDiffKey(workspaceId, 'all_plan', channelId);
        const cached =
          scopedDiffFullByKey[planKey] ??
          scopedDiffsByKey[planKey] ??
          scopedDiffFullByKey[legacyKey] ??
          scopedDiffsByKey[legacyKey];
        if (cached !== undefined && Array.isArray(cached.files)) {
          for (const file of cached.files) {
            planFiles.push(file.filePath);
          }
        }
      }
    }

    const channelFiles: string[] = [];
    if (selectedWorkspaceId !== null && selectedChannelId !== null) {
      const chScopeKey = makeScopedDiffKey(
        selectedWorkspaceId,
        activeDiffScope === 'last_turn' ? 'last_turn' : 'working_tree',
        selectedChannelId,
      );
      const chDiff = scopedDiffFullByKey[chScopeKey] ?? scopedDiffsByKey[chScopeKey];
      if (chDiff !== undefined && Array.isArray(chDiff.files)) {
        for (const file of chDiff.files) {
          channelFiles.push(file.filePath);
        }
      }
    }

    const blockingItems: PaletteInboxEntry[] = inboxModel.blocking.map((card) => ({
      id: card.id,
      kind: card.kind,
      label: formatCardLabel(card),
      meta: formatCardMeta(card, workspaceNameById),
    }));

    const laterItems: PaletteInboxEntry[] = inboxModel.later.map((card) => ({
      id: card.id,
      kind: card.kind,
      label: formatCardLabel(card),
      meta: formatCardMeta(card, workspaceNameById),
    }));

    const runningItems: PaletteRunningEntry[] = inboxModel.running.map((row) => ({
      id: row.id,
      label: `${row.agentLabel} · ${row.threadTitle}`,
      meta: row.stalled
        ? `无进展 ${row.idleMinutes}m`
        : row.channelId === null
          ? `${row.verb} · 待办详情查看`
          : row.verb,
    }));

    const briefSummary =
      brief !== null && brief.lines.length > 0
        ? {
            awayMinutes: brief.awayMinutes,
            summaryText: brief.lines.map((line) => line.text).join(' · '),
          }
        : null;

    const activeChannel =
      selectedChannelId !== null
        ? channels.find((c) => c.id === selectedChannelId) ?? null
        : null;

    const inWorkspaceView = activeView === 'workspaces';

    return {
      hasPlan: inWorkspaceView && planId !== null,
      planFiles: inWorkspaceView ? planFiles : [],
      channelFiles: inWorkspaceView ? channelFiles : [],
      threads: channels
        .filter((c) => c.type !== 'group')
        .map((c) => ({ id: c.id, title: c.title })),
      rooms: channels
        .filter((c) => c.type === 'group')
        .map((c) => ({ id: c.id, title: c.title })),
      roles: rosterAgents.map((a) => ({
        id: a.id,
        name: a.displayName,
        engine: adapterDisplayName(a.adapterId),
      })),
      evidenceOpen: !diffPaneCollapsed,
      canCreateThread: selectedWorkspaceId !== null,
      hasWorkspaces: workspaces.length > 0,
      inWorkspaceView,
      isGroupChannel: inWorkspaceView && activeChannel?.type === 'group',
      blockingItems,
      laterItems,
      runningItems,
      brief: briefSummary,
      attentionCount: inboxModel.attentionCount,
      includeNavigationActions: true,
      modPrefix: isMacPlatform() ? '⌘' : 'Ctrl+',
    };
  }, [
    activeDiffScope,
    activeView,
    brief,
    channelsByWorkspace,
    diffPaneCollapsed,
    inboxModel,
    planDetailsById,
    plansByWorkspace,
    reviewChannelId,
    reviewDiff,
    reviewPlanId,
    reviewWorkspaceId,
    rosterAgents,
    scopedDiffFullByKey,
    scopedDiffsByKey,
    selectedChannelId,
    selectedWorkspaceId,
    workspaces,
  ]);

  const items = useMemo(() => {
    const base = buildPaletteItems(source);
    const filtered = filterPaletteItems(base, query);
    return query.trim().length === 0 ? applyRecents(filtered, recentIds) : filtered;
  }, [source, query, recentIds]);

  const rawGroups = useMemo(() => groupPaletteItems(items), [items]);

  const { dialogGroups, itemByCompositeId, compositeIds } = useMemo(() => {
    const byId = new Map<string, { readonly item: PaletteItem; readonly index: number }>();
    const ids: string[] = [];
    let idx = -1;
    const mapped: CommandGroup[] = rawGroups.map((g) => ({
      id: g.group,
      heading:
        g.group === '待你处理'
          ? `待你处理 ${inboxModel.attentionCount || g.items.length}`
          : g.group,
      items: g.items.map((item) => {
        idx += 1;
        const compositeId = `${g.group}::${idx}::${item.id}`;
        byId.set(compositeId, { item, index: idx });
        ids.push(compositeId);
        return {
          id: compositeId,
          dataId: item.id,
          label: item.label,
          meta: item.meta,
          shortcut: item.shortcut,
          disabled: item.disabled,
          disabledReason: item.disabledReason,
        };
      }),
    }));
    return { dialogGroups: mapped, itemByCompositeId: byId, compositeIds: ids };
  }, [inboxModel.attentionCount, rawGroups]);

  function openInboxCardTarget(cardId: string): void {
    const inbox = useInboxStore.getState();
    const app = useAppStore.getState();
    const card = inbox.model.cards.find((c) => c.id === cardId);
    if (card === undefined) {
      // 目标已消失/过期：在待办详情展示失效说明与刷新，禁止借用当前会话
      inbox.openTodoDrawer(cardId);
      return;
    }

    // Never borrow the current session when channelId is null (Contract 3.6)
    if (card.channelId === null) {
      inbox.openTodoDrawer(card.id);
      return;
    }

    // Non-blocking items (stalled / escape) open their dedicated detail drawer with
    // last-output / steer / stop / post-hoc facts & direct jump to session/subtask.
    if (card.kind === 'stalled' || card.kind === 'escape') {
      inbox.openTodoDrawer(card.id);
      return;
    }

    const knownWorkspace =
      card.workspaceId !== null && app.workspaces.some((ws) => ws.id === card.workspaceId);
    const knownChannel = inbox.hasKnownChannel(card.channelId);

    if (!knownChannel && !knownWorkspace) {
      // 目标会话/工作区不存在（已删除或过期）：走独立详情兜底，禁止借用当前会话
      inbox.openTodoDrawer(card.id);
      return;
    }

    const targetChannelId = card.channelId;
    app.requestGuardedAction(() => {
      rememberNavigationOrigin();
      inbox.openThread(targetChannelId, card.workspaceId);
      if (card.kind === 'permission') {
        inbox.focusStreamCard({
          cardId: card.id,
          requestId: card.requestId,
          channelId: targetChannelId,
        });
        if (!useAppStore.getState().pendingPermissions.some((p) => p.requestId === card.requestId)) {
          void useAppStore
            .getState()
            .refreshPendingPermissions()
            .then(() => {
              const latest = useAppStore.getState().pendingPermissions;
              if (!latest.some((p) => p.requestId === card.requestId)) {
                const latestInbox = useInboxStore.getState();
                if (latestInbox.targetStreamCard?.cardId === card.id) {
                  latestInbox.focusStreamCard(null);
                }
                latestInbox.markPermissionExpired(card.requestId);
                latestInbox.openTodoDrawer(card.id);
                void latestInbox.refresh().catch(() => {});
              }
            })
            .catch(() => {
              const latestInbox = useInboxStore.getState();
              if (latestInbox.targetStreamCard?.cardId === card.id) {
                latestInbox.focusStreamCard(null);
              }
              latestInbox.openTodoDrawer(card.id);
            });
        }
      }
    });
  }

  function openRunningRowTarget(rowId: string): void {
    const inbox = useInboxStore.getState();
    const app = useAppStore.getState();
    const row = inbox.model.running.find((r) => r.id === rowId);
    if (row === undefined || row.channelId === null) {
      inbox.openTodoDrawer(null);
      return;
    }
    app.requestGuardedAction(() => {
      rememberNavigationOrigin();
      inbox.openThread(row.channelId);
      if (row.subtaskId !== null) {
        inbox.openSubtask(row.subtaskId, row.planId);
      }
    });
  }

  function runItem(item: PaletteItem): void {
    if (!isActivatable(item)) {
      return;
    }
    if (
      item.group !== '待你处理' &&
      item.group !== '返回简报' &&
      item.group !== '后台运行' &&
      item.group !== '稍后查看'
    ) {
      pushRecent(item.id);
    }
    closePalette();
    const app = useAppStore.getState();
    const chat = useChatStore.getState();
    switch (item.action) {
      case 'new-thread':
        createNewThread();
        return;
      case 'new-room':
        createNewRoom();
        return;
      case 'import-workspace':
        app.requestGuardedAction(() => {
          app.setWorkspaceImportOpen(true);
        });
        return;
      case 'toggle-evidence':
        app.requestGuardedAction(() => {
          app.setActiveView('workspaces');
          toggleEvidencePane();
        });
        return;
      case 'open-review':
        openFullReview();
        return;
      case 'toggle-syslog':
        openSystemLogDock();
        return;
      case 'toggle-theme':
        app.cycleThemePreference();
        return;
      case 'open-inbox':
        switchSurface(1);
        return;
      case 'open-assets':
        if (app.activeView === 'assets') {
          return;
        }
        app.requestGuardedAction(() => {
          rememberNavigationOrigin();
          app.setActiveView('assets');
        });
        return;
      case 'open-settings': {
        const section = (item.arg ?? 'engines') as SettingsSection;
        if (app.activeView === 'settings' && app.settingsSection === section) {
          return;
        }
        app.requestGuardedAction(() => {
          rememberNavigationOrigin();
          app.openSettings(section);
        });
        return;
      }
      case 'open-room-members':
        app.requestGuardedAction(() => {
          app.setActiveView('workspaces');
          app.setRoomMembersModalOpen(true);
        });
        return;
      case 'open-inbox-card':
        if (item.arg !== undefined) {
          openInboxCardTarget(item.arg);
        }
        return;
      case 'open-running':
        if (item.arg !== undefined) {
          openRunningRowTarget(item.arg);
        }
        return;
      case 'dismiss-brief':
        useInboxStore.getState().dismissBrief();
        return;
      case 'open-thread':
        if (item.arg !== undefined) {
          const targetChannelId = item.arg;
          app.requestGuardedAction(() => {
            app.setActiveView('workspaces');
            void chat.selectChannel(targetChannelId).catch(() => {});
          });
        }
        return;
      case 'open-file': {
        if (item.arg === undefined || item.arg.trim().length === 0) {
          return;
        }
        const targetPath = item.arg;
        const targetWorkspaceId = app.selectedWorkspaceId;
        const targetChannelId = chat.selectedChannelId ?? '__default__';
        const targetWorkspace = app.workspaces.find((w) => w.id === targetWorkspaceId) ?? null;
        app.requestGuardedAction(() => {
          app.setActiveView('workspaces');
          app.setFocusedDiffFilePath(targetPath);
          useReviewStore.getState().setFocusedFilePath(targetPath);
          useWorkbenchStore.getState().openFileTab({
            channelId: targetChannelId,
            ...(targetWorkspaceId !== null ? { workspaceId: targetWorkspaceId } : {}),
            path: targetPath,
            intent: 'diff',
            source: 'quick_open',
            pin: true,
            effectiveRoot: targetWorkspace?.repoPath ?? null,
          });
        });
        return;
      }
      case 'open-role': {
        const roleId = item.arg;
        app.requestGuardedAction(() => {
          rememberNavigationOrigin();
          app.openSettings('roster', roleId !== undefined ? { roleId } : undefined);
        });
        return;
      }
      default:
        return;
    }
  }

  useEffect(() => {
    if (open) {
      clampActiveIndex(compositeIds.length);
    }
  }, [open, compositeIds.length, clampActiveIndex]);

  const clampedIndex =
    compositeIds.length === 0 ? 0 : Math.min(Math.max(0, activeIndex), compositeIds.length - 1);
  const activeItemId = compositeIds[clampedIndex] ?? null;

  return (
    <CommandDialog
      open={open}
      query={query}
      placeholder="搜索待办、线程、文件、角色或动作…"
      groups={dialogGroups}
      activeItemId={activeItemId}
      emptyText="没有匹配项：换个关键词，或清空搜索看全部。"
      onQueryChange={setQuery}
      onActiveItemChange={(compositeId) => {
        const entry = itemByCompositeId.get(compositeId);
        if (entry !== undefined) {
          setActiveIndex(entry.index);
        }
      }}
      onSelectItem={(compositeId) => {
        const entry = itemByCompositeId.get(compositeId);
        if (entry !== undefined) {
          runItem(entry.item);
        }
      }}
      onClose={closePalette}
    />
  );
}
