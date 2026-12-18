// 全局 UI 动作（⌘⇧\ 全宽审阅 / ⌘\ 证据台 / ⌘1–4 surface / ⌘N）——键盘与命令面板同源，不各写一份。
import { useAppStore, makeScopedDiffKey } from './app-store.js';
import { useChatStore } from './chat-store.js';
import { useInboxStore } from './inbox-store.js';
import { usePlanStore } from './plan-store.js';
import { useReviewStore } from './review-store.js';
import { useWorkbenchStore } from './workbench-store.js';
import { createPlannerChannel, createRoomChannel } from './channel-actions.js';

let pendingScrollRestore: { readonly channelId: string; readonly scrollTop: number } | null = null;

export function consumePendingScrollRestore(channelId: string): number | null {
  if (pendingScrollRestore !== null && pendingScrollRestore.channelId === channelId) {
    const scrollTop = pendingScrollRestore.scrollTop;
    pendingScrollRestore = null;
    return scrollTop;
  }
  return null;
}

/** 当前线程的活跃计划（与线程视图一致：频道 activePlanId → 否则按 plannerChannelId 找）。 */
export function resolveCurrentPlan(): {
  readonly planId: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
} {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const plans = usePlanStore.getState();
  const wsId = app.selectedWorkspaceId;
  const chId = chat.selectedChannelId;
  const channels = wsId !== null ? (chat.channelsByWorkspace[wsId] ?? []) : [];
  const channel = channels.find((c) => c.id === chId);
  const wsPlans = wsId !== null ? (plans.plansByWorkspace[wsId] ?? []) : [];
  const planId =
    channel !== undefined && channel.type === 'planner'
      ? (channel.activePlanId ?? wsPlans.find((p) => p.plannerChannelId === channel.id)?.id ?? null)
      : null;
  return { planId, workspaceId: wsId, channelId: chId };
}

/** 审阅最大化切换（Mod+Shift+\：统一进入 RightWorkbench 计划审阅最大化，有计划时可用）。 */
export function openFullReview(): void {
  const review = useReviewStore.getState();
  const wb = useWorkbenchStore.getState();
  const app = useAppStore.getState();
  if (review.open || (wb.workbenchMaximized && !app.diffPaneCollapsed)) {
    review.closeReview();
    wb.setWorkbenchMaximized(false);
    return;
  }
  const { planId, workspaceId, channelId } = resolveCurrentPlan();
  if (planId === null || workspaceId === null) {
    app.pushNotification('warning', '这个线程还没有计划', '全宽审阅只在有计划的线程里可用。');
    return;
  }
  app.requestGuardedAction(() => {
    void review.openReview(planId, workspaceId, channelId, { maximize: true });
  });
}

/** 证据台 / 文件工作台开关（Mod+\）：非虚拟工作区无变更时也可打开文件，窄窗同步切对话/审阅。 */
export function toggleEvidencePane(): void {
  const state = useAppStore.getState();
  const chId = useChatStore.getState().selectedChannelId;
  const wsId = state.selectedWorkspaceId;
  const ws = wsId !== null ? state.workspaces.find((w) => w.id === wsId) : undefined;
  const cached =
    wsId !== null && chId !== null
      ? state.scopedDiffsByKey[makeScopedDiffKey(wsId, 'working_tree', chId)]
      : undefined;
  const hasChanges = Array.isArray(cached?.files) && cached.files.length > 0;
  const wb = useWorkbenchStore.getState();
  const hasOpenWorkbenchTabs = chId !== null && wb.getChannelState(chId).tabs.length > 0;
  const isNarrow =
    typeof globalThis.window !== 'undefined' && globalThis.window.innerWidth <= 1023;
  const canToggle =
    !state.diffPaneCollapsed ||
    hasOpenWorkbenchTabs ||
    (ws !== undefined && ws.kind !== 'virtual');
  if (state.activeView !== 'workspaces' || ws === undefined || !canToggle) {
    return;
  }

  if (isNarrow) {
    const nextPane = state.splitActivePane === 'diff' ? 'stream' : 'diff';
    if (nextPane === 'diff' && chId !== null) {
      if (hasChanges && !hasOpenWorkbenchTabs) {
        wb.openAllChangesTab(chId);
      } else {
        wb.setChannelOpen(chId, true);
      }
    }
    state.setSplitActivePane(nextPane);
    return;
  }

  const nextOpen = state.diffPaneCollapsed;
  if (nextOpen && chId !== null && hasChanges && !hasOpenWorkbenchTabs) {
    wb.openAllChangesTab(chId);
    return;
  }
  state.setDiffPaneCollapsed(!nextOpen);
  if (chId !== null) {
    wb.setChannelOpen(chId, nextOpen);
  }
}

/** 从待办/跨会话跳转时记住原会话与阅读位置，便于返回原会话（契约 3.6）。 */
export function rememberNavigationOrigin(): void {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  if (app.activeView === 'inbox') {
    app.setNavigationOrigin({
      workspaceId: app.selectedWorkspaceId,
      channelId: null,
      activeView: 'inbox',
    });
    return;
  }
  if (app.activeView === 'workspaces' && chat.selectedChannelId !== null) {
    const streamEl =
      typeof globalThis.document !== 'undefined'
        ? globalThis.document.getElementById('center-stream')
        : null;
    const scrollTop = streamEl !== null ? streamEl.scrollTop : undefined;
    app.setNavigationOrigin({
      workspaceId: app.selectedWorkspaceId,
      channelId: chat.selectedChannelId,
      activeView: 'workspaces',
      ...(scrollTop !== undefined ? { scrollTop } : {}),
    });
  }
}

export function returnToNavigationOrigin(): boolean {
  const app = useAppStore.getState();
  const origin = app.navigationOrigin;
  if (origin === null) {
    return false;
  }
  return app.requestGuardedAction(() => {
    const latestApp = useAppStore.getState();
    latestApp.setNavigationOrigin(null);
    if (origin.channelId !== null && origin.scrollTop !== undefined) {
      pendingScrollRestore = { channelId: origin.channelId, scrollTop: origin.scrollTop };
    }
    if (origin.workspaceId !== null) {
      latestApp.selectWorkspace(origin.workspaceId);
    }
    latestApp.setActiveView(origin.activeView);
    if (origin.channelId !== null) {
      void useChatStore.getState().selectChannel(origin.channelId).catch(() => {});
    }
  });
}

/** Mod+1–4：待办与后台运行 / 线程 / 圆桌 / 记忆与规则（契约 3.6）。 */
export function switchSurface(index: 1 | 2 | 3 | 4): void {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  if (index === 1) {
    useInboxStore.getState().openTodoDrawer(null);
    return;
  }
  if (index === 4) {
    if (app.activeView === 'assets') {
      return;
    }
    app.requestGuardedAction(() => {
      app.setActiveView('assets');
    });
    return;
  }
  const wsId = app.selectedWorkspaceId;
  const channels = wsId !== null ? (chat.channelsByWorkspace[wsId] ?? []) : [];
  const current = channels.find((c) => c.id === chat.selectedChannelId);

  if (index === 2) {
    app.requestGuardedAction(() => {
      // Mod+2 线程：当前已是线程就只切视图；当前在圆桌则切到最近一条线程。
      app.setActiveView('workspaces');
      if (current !== undefined && current.type !== 'group') {
        return;
      }
      const threads = channels.filter((c) => c.type !== 'group');
      const thread = threads[threads.length - 1];
      if (thread !== undefined) {
        void chat.selectChannel(thread.id).catch(() => {});
      }
    });
    return;
  }

  // Mod+3 圆桌：切到当前工作区最近一条圆桌；没有就如实说明，不替用户新建。
  app.requestGuardedAction(() => {
    app.setActiveView('workspaces');
    if (current !== undefined && current.type === 'group') {
      return;
    }
    const rooms = channels.filter((c) => c.type === 'group');
    const room = rooms[rooms.length - 1];
    if (room === undefined) {
      app.pushNotification(
        'warning',
        '这个工作区还没有圆桌',
        '用命令面板的「新圆桌」或待办面板入口开一个。',
      );
      return;
    }
    void chat.selectChannel(room.id).catch(() => {});
  });
}

/** ⌘N：新对话（没有工作区时如实提示）。 */
export function createNewThread(): void {
  const app = useAppStore.getState();
  const wsId = app.selectedWorkspaceId ?? app.workspaces[0]?.id ?? null;
  if (wsId === null) {
    app.pushNotification('warning', '还没有工作区', '先导入一个项目文件夹，才能新建对话。');
    return;
  }
  app.requestGuardedAction(() => {
    void createPlannerChannel(wsId);
  });
}

export function createNewRoom(): void {
  const app = useAppStore.getState();
  const wsId = app.selectedWorkspaceId ?? app.workspaces[0]?.id ?? null;
  if (wsId === null) {
    app.pushNotification('warning', '还没有工作区', '先导入一个项目文件夹，才能开圆桌。');
    return;
  }
  app.requestGuardedAction(() => {
    void createRoomChannel(wsId);
  });
}
