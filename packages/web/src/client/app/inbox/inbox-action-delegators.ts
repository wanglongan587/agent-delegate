import type { Channel } from '@agent-delegate/contracts';
import type {
  ConflictInboxCard,
  DeliveryInboxCard,
  InboxCard,
  PlanInboxCard,
} from '../../shared/lib/inbox-model.js';
import { resolveChannelPlan } from '../../shared/lib/plan-selector.js';
import { useAppStore } from '../../shared/state/app-store.js';
import type { ApprovePlanOutcome } from '../../shared/state/types.js';
import { useChatStore } from '../../features/thread-stream/model.js';
import { usePlanStore } from '../../features/plan-dag/model.js';
import { useReviewStore } from '../../features/diff-review/model.js';

export interface InboxDelegatorDeps {
  readonly getCards: () => readonly InboxCard[];
  readonly getRawChannels: () => readonly Channel[];
  readonly recordResolved: (card: InboxCard, outcome: string) => void;
  readonly refresh: () => Promise<void>;
  readonly closeTodoDrawerState: () => void;
}

export async function executeInboxApprovePlan(
  deps: InboxDelegatorDeps,
  planId: string,
  baselineMode?: 'clean_head' | 'dirty_snapshot',
): Promise<ApprovePlanOutcome> {
  const targetCard = deps.getCards().find((c) => c.kind === 'plan' && c.planId === planId);
  const outcome = await usePlanStore
    .getState()
    .approvePlan(planId, baselineMode !== undefined ? { baselineMode } : undefined);
  if (!outcome.ok) {
    useAppStore
      .getState()
      .pushNotification(
        'warning',
        '工作树有未提交改动',
        '批准被拦下：需要先选择基线（干净 HEAD 或脏树快照）。',
      );
    await deps.refresh();
    return outcome;
  }
  if (targetCard !== undefined) deps.recordResolved(targetCard, '已批准执行');
  useAppStore
    .getState()
    .pushNotification(
      'success',
      '计划已批准',
      '子任务已派工；具体操作是否需确认取决于执行者信任档位与工作区边界，任务结束后会检查改动是否超出子任务允许路径。',
    );
  await deps.refresh();
  return outcome;
}

export async function executeInboxCancelPlan(
  deps: InboxDelegatorDeps,
  planId: string,
): Promise<void> {
  const targetCard = deps.getCards().find((c) => c.kind === 'plan' && c.planId === planId);
  await usePlanStore.getState().cancelPlan(planId, { cleanupWorktrees: true });
  if (targetCard !== undefined) deps.recordResolved(targetCard, '已取消计划');
  const receipt = usePlanStore.getState().deliveryReceiptsByPlanId[planId];
  const targetLabel =
    receipt?.targetBranch === 'local' ? '本地目录' : (receipt?.targetBranch ?? 'main');
  const body =
    receipt?.kind === 'cancelled_pre_approval'
      ? '计划在批准前已取消，未创建工作树。'
      : (receipt?.cleanedWorktreePaths?.length ?? 0) > 0
        ? `工作树已回收，${targetLabel} 未被改动。`
        : `计划已取消；工作树清理状态未知或尚未清理，${targetLabel} 未被改动。`;
  useAppStore.getState().pushNotification('info', '计划已取消', body);
  await deps.refresh();
}

export function executeInboxRequestPlanAdjust(
  deps: InboxDelegatorDeps,
  openThreadFn: (channelId: string | null, workspaceId?: string | null) => void,
  card: PlanInboxCard,
): void {
  if (card.channelId === null) return;
  const targetChannelId = card.channelId;
  deps.closeTodoDrawerState();
  openThreadFn(targetChannelId, card.workspaceId);
  const existing = useChatStore.getState().draftByChannelId[targetChannelId] ?? '';
  if (existing.trim().length === 0) {
    useChatStore.getState().setChannelDraft(targetChannelId, `请调整执行计划「${card.title}」：`);
  }
}

export async function executeInboxAskAgentResolveConflict(
  deps: InboxDelegatorDeps,
  card: ConflictInboxCard,
): Promise<void> {
  if (card.channelId === null) return;
  await useChatStore.getState().sendMessage(card.channelId, {
    content: `集成工作树与 main 有冲突（${card.conflictFiles.join('、') || '未知文件'}）。请解决冲突后重新提交交付。`,
  });
  deps.recordResolved(card, '已委派 agent 解决冲突');
  useAppStore.getState().pushNotification('info', '已让 agent 解冲突', '解完会重新进入待你验收。');
  await deps.refresh();
}

export async function executeInboxOpenReview(
  card: DeliveryInboxCard | ConflictInboxCard,
): Promise<void> {
  if (card.planId === null || card.workspaceId === null) return;
  const focusFilePath =
    card.kind === 'conflict' && card.conflictFiles.length > 0 ? card.conflictFiles[0] : null;
  await useReviewStore.getState().openReview(card.planId, card.workspaceId, card.channelId, {
    focusFilePath,
    maximize: true,
  });
}

export async function executeInboxOpenDropDialog(
  card: DeliveryInboxCard | ConflictInboxCard,
): Promise<void> {
  if (card.planId === null || card.workspaceId === null) return;
  await useReviewStore.getState().prepare(card.planId, card.workspaceId, card.channelId);
  const rev = useReviewStore.getState();
  const hasDetail = usePlanStore.getState().planDetailsById[card.planId] !== undefined;
  if (rev.planId !== card.planId || rev.loading || rev.loadStatus !== 'loaded' || !hasDetail) {
    throw new Error(rev.error ?? '审阅数据加载失败，请重试后再决定是否放弃交付。');
  }
  if (!rev.openDropDialog()) {
    throw new Error(useReviewStore.getState().error ?? '审阅数据尚未就绪，请重试加载后再操作。');
  }
}

export async function executeInboxSteer(
  deps: InboxDelegatorDeps,
  channelId: string,
  prompt: string,
): Promise<void> {
  const trimmed = prompt.trim();
  if (trimmed.length === 0) return;
  const res = await useChatStore.getState().steerChannel(channelId, { prompt: trimmed });
  if (res?.mode === 'abort_resume') {
    useAppStore
      .getState()
      .pushNotification(
        'info',
        '已插话（已中止原回合并续跑）',
        '当前引擎不支持回合内直接插话，已中止原回合并带着新说明续跑。',
      );
  } else {
    useAppStore.getState().pushNotification('info', '已插话', '当前回合会收到这条补充说明。');
  }
  await deps.refresh();
}

export async function executeInboxStop(deps: InboxDelegatorDeps, channelId: string): Promise<void> {
  const res = await useChatStore.getState().abortChannel(channelId);
  const clearedMsg =
    typeof res?.clearedQueueCount === 'number' && res.clearedQueueCount > 0
      ? `回合已中止并已清空 ${res.clearedQueueCount} 条待发消息；已产生的改动留在工作树，不会自动回滚。`
      : '回合已中止；已产生的改动留在工作树，不会自动回滚。';
  useAppStore.getState().pushNotification('info', '已停止', clearedMsg);
  await deps.refresh();
}

export function executeInboxOpenThread(
  deps: InboxDelegatorDeps,
  channelId: string | null,
  workspaceId?: string | null,
): void {
  if (channelId === null) return;
  const app = useAppStore.getState();
  const chat = useChatStore.getState();
  const channel =
    Object.values(chat.channelsByWorkspace)
      .flat()
      .find((c) => c.id === channelId) ?? deps.getRawChannels().find((c) => c.id === channelId);
  const targetWorkspaceId = channel?.workspaceId ?? workspaceId ?? null;
  if (targetWorkspaceId !== null) app.selectWorkspace(targetWorkspaceId);
  app.setActiveView('workspaces');
  void chat.selectChannel(channelId).catch((err) => {
    app.pushNotification(
      'warning',
      '目标会话不可用',
      err instanceof Error ? err.message : '无法打开目标会话，可能已被删除或已归档。',
    );
  });
  const planState = usePlanStore.getState();
  const resolved = resolveChannelPlan({
    workspaceId: targetWorkspaceId,
    channelId,
    channelsByWorkspace: chat.channelsByWorkspace,
    plansByWorkspace: planState.plansByWorkspace,
    planDetailsById: planState.planDetailsById,
  });
  void planState.selectPlan(resolved.planId).catch(() => {});
}

export function executeInboxOpenSubtask(subtaskId: string | null, planId?: string | null): void {
  if (subtaskId !== null) {
    const app = useAppStore.getState();
    if (app.activeView !== 'workspaces') app.setActiveView('workspaces');
    if (planId && usePlanStore.getState().planDetailsById[planId] === undefined) {
      void usePlanStore
        .getState()
        .loadPlanDetail(planId)
        .catch(() => {});
    }
  }
  useChatStore.getState().openSubtaskDrawer(subtaskId);
}
