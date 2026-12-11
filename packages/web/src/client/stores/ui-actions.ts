// 全局 UI 动作（⌘⇧\ 全宽审阅 / ⌘\ 证据台 / ⌘1–4 surface / ⌘N）——键盘与命令面板同源，不各写一份。
import { useAppStore, makeScopedDiffKey } from './app-store.js';
import { useChatStore } from './chat-store.js';
import { usePlanStore } from './plan-store.js';
import { useReviewStore } from './review-store.js';
import { useWorkbenchStore } from './workbench-store.js';
import { createPlannerChannel, createRoomChannel } from './channel-actions.js';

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

/** 全宽审阅（07 §4 S3 作用域守卫：只在当前线程有计划时可用）。 */
export function openFullReview(): void {
  const review = useReviewStore.getState();
  if (review.open) {
    review.closeReview();
    return;
  }
  const { planId, workspaceId, channelId } = resolveCurrentPlan();
  if (planId === null || workspaceId === null) {
    useAppStore
      .getState()
      .pushNotification('warning', '这个线程还没有计划', '全宽审阅只在有计划的线程里可用。');
    return;
  }
  void review.openReview(planId, workspaceId, channelId);
}

/** 证据台开关（⌘\）：与既有语义一致——虚拟空间/无改动且无标签时不动作。 */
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
  const canToggle =
    !state.diffPaneCollapsed || hasOpenWorkbenchTabs || (ws !== undefined && ws.kind !== 'virtual' && hasChanges);
  if (state.activeView !== 'workspaces' || ws === undefined || !canToggle) {
    return;
  }
  const nextOpen = state.diffPaneCollapsed;
  state.setDiffPaneCollapsed(!nextOpen);
  if (chId !== null) {
    wb.setChannelOpen(chId, nextOpen);
  }
}

/** ⌘1–4：收件箱 / 线程 / 圆桌 / 记忆与规则（07 §5.7；C1/C2 见 M4-WORKNOTES §4）。 */
export function switchSurface(index: 1 | 2 | 3 | 4): void {
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  if (index === 1) {
    app.setActiveView('inbox');
    return;
  }
  if (index === 4) {
    app.setActiveView('assets');
    return;
  }
  const wsId = app.selectedWorkspaceId;
  const channels = wsId !== null ? (chat.channelsByWorkspace[wsId] ?? []) : [];
  const current = channels.find((c) => c.id === chat.selectedChannelId);

  if (index === 2) {
    // ⌘2 线程：当前已是线程就只切视图；当前在圆桌则切到最近一条线程。
    app.setActiveView('workspaces');
    if (current !== undefined && current.type !== 'group') {
      return;
    }
    const threads = channels.filter((c) => c.type !== 'group');
    const thread = threads[threads.length - 1];
    if (thread !== undefined) {
      void chat.selectChannel(thread.id).catch(() => {});
    }
    return;
  }

  // ⌘3 圆桌：切到当前工作区最近一条圆桌；没有就如实说明，不替用户新建。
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
      '用 ⌘K 的「新圆桌」或收件箱头部入口开一个。',
    );
    return;
  }
  void chat.selectChannel(room.id).catch(() => {});
}

/** ⌘N：新对话（没有工作区时如实提示）。 */
export function createNewThread(): void {
  const app = useAppStore.getState();
  const wsId = app.selectedWorkspaceId ?? app.workspaces[0]?.id ?? null;
  if (wsId === null) {
    app.pushNotification('warning', '还没有工作区', '先导入一个项目文件夹，才能新建对话。');
    return;
  }
  void createPlannerChannel(wsId);
}

export function createNewRoom(): void {
  const app = useAppStore.getState();
  const wsId = app.selectedWorkspaceId ?? app.workspaces[0]?.id ?? null;
  if (wsId === null) {
    app.pushNotification('warning', '还没有工作区', '先导入一个项目文件夹，才能开圆桌。');
    return;
  }
  void createRoomChannel(wsId);
}
