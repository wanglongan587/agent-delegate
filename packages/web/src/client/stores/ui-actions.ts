// 全局 UI 动作（⌘⇧\ 全宽审阅 / ⌘\ 证据台 / ⌘1–4 surface / ⌘N）——键盘与命令面板同源，不各写一份。
import type { Channel } from '@agent-delegate/shared';
import { resolveChannelPlan } from '../lib/plan-selector.js';
import { isNarrowViewportNow, restoreFocusToVisibleTarget } from '../hooks/useStudioNavigation.js';
import { useAppStore, makeScopedDiffKey } from './app-store.js';
import { useChatStore } from './chat-store.js';
import { usePlanStore } from './plan-store.js';
import { useReviewStore } from './review-store.js';
import { useSystemLogStore } from './system-log-store.js';
import { useWorkbenchStore } from './workbench-store.js';
import { createPlannerChannel, createRoomChannel } from './channel-actions.js';

const recentThreadByWorkspace = new Map<string, string>();
const recentRoomByWorkspace = new Map<string, string>();

function syncRecentChannelFromChatState(state: {
  readonly channelsByWorkspace: Readonly<Record<string, readonly Channel[]>>;
  readonly selectedChannelId: string | null;
}): void {
  const entries = Object.entries(state.channelsByWorkspace);
  if (entries.length === 0 && state.selectedChannelId === null) {
    recentThreadByWorkspace.clear();
    recentRoomByWorkspace.clear();
    return;
  }
  if (state.selectedChannelId === null) {
    return;
  }
  for (const [wsId, list] of entries) {
    const match = list.find((c) => c.id === state.selectedChannelId);
    if (match !== undefined) {
      if (match.type === 'group') {
        recentRoomByWorkspace.set(wsId, match.id);
      } else {
        recentThreadByWorkspace.set(wsId, match.id);
      }
      return;
    }
  }
}

syncRecentChannelFromChatState(useChatStore.getState());
useChatStore.subscribe((state) => {
  syncRecentChannelFromChatState(state);
});

function pickMostRecentFallbackChannel(list: readonly Channel[]): Channel | undefined {
  if (list.length === 0) {
    return undefined;
  }
  let best = list[list.length - 1]!;
  for (const ch of list) {
    if (ch.updatedAt > best.updatedAt) {
      best = ch;
    }
  }
  return best;
}

let pendingScrollRestore: { readonly channelId: string; readonly scrollTop: number } | null = null;

export function consumePendingScrollRestore(channelId: string): number | null {
  if (pendingScrollRestore !== null && pendingScrollRestore.channelId === channelId) {
    const scrollTop = pendingScrollRestore.scrollTop;
    pendingScrollRestore = null;
    return scrollTop;
  }
  return null;
}

/** 当前线程的活跃计划（统一走 resolveChannelPlan：(workspaceId, channelId, planId) 严格归属）。 */
export function resolveCurrentPlan(): {
  readonly planId: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly isPlanReviewable: boolean;
  readonly planReviewReadOnly: boolean;
} {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const plans = usePlanStore.getState();
  const resolved = resolveChannelPlan({
    workspaceId: app.selectedWorkspaceId,
    channelId: chat.selectedChannelId,
    channelsByWorkspace: chat.channelsByWorkspace,
    plansByWorkspace: plans.plansByWorkspace,
    planDetailsById: plans.planDetailsById,
  });
  return {
    planId: resolved.planId,
    workspaceId: resolved.workspaceId,
    channelId: resolved.channelId,
    isPlanReviewable: resolved.isPlanReviewable,
    planReviewReadOnly: resolved.planReviewReadOnly,
  };
}

/** 审阅最大化切换（Mod+Shift+\：统一进入 RightWorkbench 计划审阅最大化，有计划时可用）。 */
export function openFullReview(): void {
  const review = useReviewStore.getState();
  const wb = useWorkbenchStore.getState();
  const app = useAppStore.getState();
  if (review.open || (wb.workbenchMaximized && !app.diffPaneCollapsed)) {
    review.closeReview();
    wb.setWorkbenchMaximized(false);
    if (isNarrowViewportNow()) {
      app.setDiffPaneCollapsed(true, { explicit: false });
      app.setSplitActivePane('stream');
    }
    restoreFocusToVisibleTarget(
      null,
      '#center-pane textarea, #center-header #btn-toggle-sidebar, #btn-sidebar-search',
    );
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

/** 显式打开系统日志停靠面板（若处于全宽审阅 / settings / assets，则退出全宽并切回目标工作区线程）。 */
export function openSystemLogDock(): void {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const wb = useWorkbenchStore.getState();
  const review = useReviewStore.getState();

  const wsId = app.selectedWorkspaceId ?? app.workspaces[0]?.id ?? null;
  if (wsId === null) {
    app.pushNotification(
      'warning',
      '还没有工作区',
      '先导入一个项目文件夹并选择对话后，才能查看系统日志。',
    );
    return;
  }
  const channels = chat.channelsByWorkspace[wsId] ?? [];
  const targetChannelId = chat.selectedChannelId ?? channels[0]?.id ?? null;
  if (targetChannelId === null) {
    app.pushNotification(
      'warning',
      '当前工作区还没有对话',
      '新建或打开一条对话后，才能查看系统日志。',
    );
    return;
  }

  app.requestGuardedAction(() => {
    if (app.selectedWorkspaceId !== wsId) {
      app.selectWorkspace(wsId);
    }
    if (chat.selectedChannelId !== targetChannelId) {
      void chat.selectChannel(targetChannelId).catch(() => {});
    }
    if (app.activeView !== 'workspaces') {
      app.setActiveView('workspaces');
    }
    if (review.open) {
      review.closeReview();
    }
    if (wb.workbenchMaximized) {
      wb.setWorkbenchMaximized(false);
    }
    if (app.splitActivePane === 'diff') {
      app.setSplitActivePane('stream');
    }
    useSystemLogStore.getState().openDock();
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

/** Mod+1–4：收件箱 / 线程 / 圆桌 / 记忆与规则（D1-A + 契约 3.6 + M18-007）。 */
export function switchSurface(index: 1 | 2 | 3 | 4): void {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  syncRecentChannelFromChatState(chat);

  if (index === 1) {
    if (app.activeView === 'inbox') {
      return;
    }
    app.requestGuardedAction(() => {
      app.setActiveView('inbox');
    });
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
    const threads = channels.filter((c) => c.type !== 'group');
    const recentId = wsId !== null ? recentThreadByWorkspace.get(wsId) : undefined;
    const recentThread =
      recentId !== undefined ? threads.find((c) => c.id === recentId) : undefined;
    const targetThread =
      current !== undefined && current.type !== 'group'
        ? current
        : (recentThread ?? pickMostRecentFallbackChannel(threads));

    app.requestGuardedAction(() => {
      app.setActiveView('workspaces');
      if (targetThread !== undefined && targetThread.id !== chat.selectedChannelId) {
        void chat.selectChannel(targetThread.id).catch(() => {});
      }
    });
    return;
  }

  // Mod+3 圆桌：切到当前工作区最近访问的圆桌（含回退）；没有就如实说明，不替用户新建。
  const rooms = channels.filter((c) => c.type === 'group');
  const recentRoomId = wsId !== null ? recentRoomByWorkspace.get(wsId) : undefined;
  const recentRoom =
    recentRoomId !== undefined ? rooms.find((c) => c.id === recentRoomId) : undefined;
  const targetRoom =
    current !== undefined && current.type === 'group'
      ? current
      : (recentRoom ?? pickMostRecentFallbackChannel(rooms));

  if (targetRoom === undefined) {
    app.pushNotification(
      'warning',
      '这个工作区还没有圆桌',
      '用命令面板的「新圆桌」或待办面板入口开一个。',
    );
    return;
  }

  app.requestGuardedAction(() => {
    app.setActiveView('workspaces');
    if (targetRoom.id !== chat.selectedChannelId) {
      void chat.selectChannel(targetRoom.id).catch(() => {});
    }
  });
}

/** ⌘N：新对话（显式校验已选中工作区，不静默回退到首个工作区）。 */
export function createNewThread(): void {
  const app = useAppStore.getState();
  const wsId = app.selectedWorkspaceId;
  if (wsId === null) {
    app.pushNotification(
      'warning',
      app.workspaces.length === 0 ? '还没有工作区' : '尚未选择工作区',
      app.workspaces.length === 0
        ? '先导入一个项目文件夹，才能新建对话。'
        : '先在左侧选择一个工作区，才能新建对话。',
    );
    return;
  }
  app.requestGuardedAction(() => {
    void createPlannerChannel(wsId);
  });
}

export function createNewRoom(): void {
  const app = useAppStore.getState();
  const wsId = app.selectedWorkspaceId;
  if (wsId === null) {
    app.pushNotification(
      'warning',
      app.workspaces.length === 0 ? '还没有工作区' : '尚未选择工作区',
      app.workspaces.length === 0
        ? '先导入一个项目文件夹，才能开圆桌。'
        : '先在左侧选择一个工作区，才能开圆桌。',
    );
    return;
  }
  app.requestGuardedAction(() => {
    void createRoomChannel(wsId);
  });
}
