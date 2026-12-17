// M1 验收台（07-FINAL-DESIGN §4 S3 全宽审阅）的数据层。
// 自包含：进入时加载计划 diff + 审阅态（hunk 决定 + 冲突前置检测）；hunk 决定真实写回 daemon。
// 数字同源：totals 由 computeReviewTotals 从真实 diff + 真实决定推导。
import type {
  MergePlanResponse,
  PlanMergeReadiness,
  PlanReviewStateResponse,
  ScopedDiffResponse,
} from '@agent-delegate/shared';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/shared';
import { create } from 'zustand';
import { getSharedApiClient, useAppStore } from './app-store.js';
import { useChatStore } from './chat-store.js';
import { usePlanStore } from './plan-store.js';
import { useWorkbenchStore } from './workbench-store.js';
import {
  computeReviewTotals,
  type DeliveryState,
  type HunkDecisions,
  type ReviewTotals,
} from '../lib/merge-gate.js';

export interface ReviewStore {
  readonly open: boolean;
  readonly planId: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly diff: ScopedDiffResponse | null;
  readonly decisions: HunkDecisions;
  readonly readiness: PlanMergeReadiness | null;
  readonly readinessKnown: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  readonly fileFilter: string;
  readonly focusedFilePath: string | null;
  readonly viewMode: 'unified' | 'split';
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  readonly forceMerge: boolean;
  readonly commentsByFile: Readonly<Record<string, readonly string[]>>;
  readonly mergeDialogOpen: boolean;
  readonly dropDialogOpen: boolean;
  readonly applying: boolean;
  readonly bulkAccepting: boolean;
  readonly pendingHunkKeys: Readonly<Record<string, boolean>>;
  readonly delivery: DeliveryState;
  readonly lastMergeResult: {
    readonly skippedHunkCount: number;
    readonly mergedCommit: string;
    readonly retainedIntegrationWorktreePath: string | null;
  } | null;

  openReview(
    planId: string,
    workspaceId: string,
    channelId: string | null,
    options?: { readonly focusFilePath?: string | null; readonly maximize?: boolean },
  ): Promise<void>;
  /** 交付卡（线程）预加载审阅数据，不打开全宽 surface。 */
  prepare(planId: string, workspaceId: string, channelId: string | null): Promise<void>;
  closeReview(): void;
  loadReview(): Promise<void>;
  refreshReadiness(): Promise<void>;
  setHunkDecision(hunkKey: string, decision: 'accepted' | 'rejected' | null, viaBulk?: boolean): Promise<void>;
  acceptAllPending(): Promise<void>;
  setFileFilter(value: string): void;
  setFocusedFilePath(path: string | null): void;
  setViewMode(mode: 'unified' | 'split'): void;
  setBulkAck(value: boolean): void;
  setForceMerge(value: boolean): void;
  addComment(filePath: string, text: string): Promise<void>;
  openMergeDialog(): void;
  closeMergeDialog(): void;
  openDropDialog(): void;
  closeDropDialog(): void;
  confirmMerge(): Promise<MergePlanResponse>;
  confirmDrop(): Promise<void>;
  totals(): ReviewTotals;
  reset(): void;
}

function deliveryFromStatus(status: string | null | undefined): DeliveryState {
  if (status === 'merged') return 'merged';
  if (status === 'cancelled') return 'dropped';
  return 'pending';
}

function decisionsFromReview(review: PlanReviewStateResponse): Record<string, 'accepted' | 'rejected'> {
  const decisions: Record<string, 'accepted' | 'rejected'> = {};
  for (const d of review.decisions) {
    decisions[d.hunkKey] = d.decision;
  }
  return decisions;
}

// O-2/CU-10：hunk 决定写入的单调版本号。乐观更新 / 回滚都会 bump；
// loadReview 与 refreshReadiness 用它判断自己在途期间是否有更新鲜的决定写入，
// 避免用 fetch 前的陈旧快照覆盖用户刚提交的决定（否则合计/合入门禁要刷新后才恢复）。
let hunkDecisionRevision = 0;

const INITIAL = {
  open: false,
  planId: null,
  workspaceId: null,
  channelId: null,
  diff: null,
  decisions: {} as HunkDecisions,
  readiness: null,
  readinessKnown: false,
  loading: false,
  error: null,
  fileFilter: '',
  focusedFilePath: null as string | null,
  viewMode: 'unified' as const,
  bulkAccepted: false,
  bulkAck: false,
  forceMerge: false,
  commentsByFile: {},
  mergeDialogOpen: false,
  dropDialogOpen: false,
  applying: false,
  bulkAccepting: false,
  pendingHunkKeys: {} as Readonly<Record<string, boolean>>,
  delivery: 'pending' as DeliveryState,
  lastMergeResult: null,
};

export const useReviewStore = create<ReviewStore>()((set, get) => ({
  ...INITIAL,

  async openReview(planId, workspaceId, channelId, options) {
    set({
      ...INITIAL,
      open: true,
      planId,
      workspaceId,
      channelId,
      focusedFilePath: options?.focusFilePath ?? null,
      loading: true,
    });
    const app = useAppStore.getState();
    const chat = useChatStore.getState();
    const wb = useWorkbenchStore.getState();
    app.setActiveView('workspaces');
    if (app.selectedWorkspaceId !== workspaceId) {
      app.selectWorkspace(workspaceId);
    }
    if (channelId !== null && chat.selectedChannelId !== channelId) {
      void chat.selectChannel(channelId).catch(() => {});
    }
    usePlanStore.getState().selectSubtask(null);
    app.setActiveDiffScope('all_plan');
    if (options?.focusFilePath) {
      app.setFocusedDiffFilePath(options.focusFilePath);
    }
    const targetChannelKey = channelId ?? chat.selectedChannelId ?? '__default__';
    wb.openAllChangesTab(targetChannelKey);
    if (options?.maximize !== false) {
      wb.setWorkbenchMaximized(true);
    }
    await get().loadReview();
  },

  closeReview() {
    set({ open: false, mergeDialogOpen: false, dropDialogOpen: false });
    if (useWorkbenchStore.getState().workbenchMaximized) {
      useWorkbenchStore.getState().setWorkbenchMaximized(false);
    }
  },

  async prepare(planId, workspaceId, channelId) {
    const cur = get();
    // 空 diff 不作为有效缓存：计划从待批准→待验收时工作树才产生变更，必须重加载。
    if (cur.planId === planId && cur.diff !== null && cur.diff.files.length > 0 && !cur.loading) {
      return;
    }
    set({
      planId,
      workspaceId,
      channelId,
      diff: null,
      decisions: {},
      readiness: null,
      readinessKnown: false,
      error: null,
      bulkAccepted: false,
      bulkAck: false,
      forceMerge: false,
      commentsByFile: {},
      delivery: 'pending',
      lastMergeResult: null,
      loading: true,
    });
    await get().loadReview();
  },

  async loadReview() {
    const { planId, workspaceId } = get();
    if (planId === null || workspaceId === null) {
      return;
    }
    const revisionAtStart = hunkDecisionRevision;
    set({ loading: true, error: null });
    try {
      // 先加载 detail（会 upsert 最新 plan 到 plansByWorkspace，刷新 integrationWorktreePath），
      // 再加载 diff——否则 loadPlanDiff 可能读到提案期的陈旧 plan（工作树路径为 null）而误判已回收。
      const detail = await usePlanStore.getState().loadPlanDetail(planId);
      let planDiff = await usePlanStore.getState().loadPlanDiff(planId);
      let diff =
        planDiff !== null
          ? parsePlanDiffToScopedDiff(workspaceId, 'git', 'all_plan', planDiff)
          : null;
      // 待验收计划的集成工作树 HEAD 可能短暂落后于 ref（子任务合入用 update-ref），
      // 导致 diff 瞬时为空；有界重试直到变更 settled，避免交付卡闪现 +0。
      if (detail.plan.status === 'ready_to_merge') {
        for (let attempt = 0; attempt < 5 && (diff === null || diff.files.length === 0); attempt += 1) {
          await new Promise((r) => setTimeout(r, 400));
          planDiff = await usePlanStore.getState().loadPlanDiff(planId);
          diff =
            planDiff !== null
              ? parsePlanDiffToScopedDiff(workspaceId, 'git', 'all_plan', planDiff)
              : null;
        }
      }
      const ws = getSharedApiClient();
      const review = await ws.getPlanReviewState(planId);
      const decisions = decisionsFromReview(review);
      // P3-2：并发 prepare/loadReview 竞态——set 前校验 planId 仍相同，避免 A 的结果写进 B。
      if (get().planId !== planId) {
        return;
      }
      // O-2/CU-10：在途期间若有更新鲜的 hunk 决定写入，保留那份决定，不覆盖。
      const decisionsSnapshot =
        hunkDecisionRevision === revisionAtStart ? decisions : get().decisions;
      set({
        diff,
        decisions: decisionsSnapshot,
        bulkAccepted: review.bulkAccepted,
        readiness: review.mergeReadiness,
        readinessKnown: review.mergeReadiness !== null,
        delivery: deliveryFromStatus(detail.plan.status),
        loading: false,
      });
    } catch (err) {
      if (get().planId !== planId) return;
      set({
        loading: false,
        error: err instanceof Error ? err.message : '无法加载计划审阅数据。',
      });
    }
  },

  async refreshReadiness() {
    const { planId } = get();
    if (planId === null) return;
    const revisionAtStart = hunkDecisionRevision;
    try {
      const review = await getSharedApiClient().getPlanReviewState(planId);
      if (get().planId !== planId) return;
      set({
        decisions: hunkDecisionRevision === revisionAtStart ? decisionsFromReview(review) : get().decisions,
        bulkAccepted: review.bulkAccepted,
        readiness: review.mergeReadiness,
        readinessKnown: review.mergeReadiness !== null,
      });
    } catch {
      set({ readinessKnown: false });
    }
  },

  async setHunkDecision(hunkKey, decision, viaBulk = false) {
    const { planId, delivery, pendingHunkKeys, decisions: prevDecisions } = get();
    if (planId === null || delivery !== 'pending' || pendingHunkKeys[hunkKey]) return;
    // O-2/CU-10：乐观更新本地决定，让合计 / 合入门禁在点击后立即刷新，不等网络往返。
    const optimistic: Record<string, 'accepted' | 'rejected'> = { ...prevDecisions };
    if (decision === null) {
      delete optimistic[hunkKey];
    } else {
      optimistic[hunkKey] = decision;
    }
    hunkDecisionRevision += 1;
    // 记录本次乐观写入的版本号：成功后的审阅态重拉若在途期间又有更新鲜的决定
    // （另一 hunk 的乐观更新），不得用这次 fetch 前的陈旧快照覆盖它。
    const revisionAtOptimistic = hunkDecisionRevision;
    set((s) => ({
      decisions: optimistic,
      pendingHunkKeys: { ...s.pendingHunkKeys, [hunkKey]: true },
      error: null,
    }));
    try {
      await getSharedApiClient().setHunkDecision(planId, hunkKey, { decision, viaBulk });
      if (get().planId !== planId) return;
      // 成功后重拉权威审阅态（hunk 决定 + 冲突前置检测 + bulkAccepted），
      // 让 readiness 与 totals 同源刷新。viaBulk 由 acceptAllPending 统一收尾刷新，避免逐 hunk 重复重算。
      if (!viaBulk) {
        try {
          const review = await getSharedApiClient().getPlanReviewState(planId);
          if (get().planId === planId) {
            set({
              decisions:
                hunkDecisionRevision === revisionAtOptimistic
                  ? decisionsFromReview(review)
                  : get().decisions,
              bulkAccepted: review.bulkAccepted,
              readiness: review.mergeReadiness,
              readinessKnown: review.mergeReadiness !== null,
            });
          }
        } catch {
          // 决定已落库；readiness 重拉失败时保留乐观决定与既有 readiness，
          // 不把门禁误判为「冲突检测尚未完成」而锁死合入按钮。
        }
      }
    } catch (err) {
      if (get().planId === planId) {
        hunkDecisionRevision += 1;
        set((s) => {
          // 只回滚本 hunk 到提交前的值：保留在途期间其它 hunk 的并发乐观决定，
          // 不能用整个提交前的陈旧快照覆盖当前决定表。
          const restored: Record<string, 'accepted' | 'rejected'> = { ...s.decisions };
          const prev = prevDecisions[hunkKey];
          if (prev === undefined) {
            delete restored[hunkKey];
          } else {
            restored[hunkKey] = prev;
          }
          return {
            decisions: restored,
            error: err instanceof Error ? err.message : '保存审阅决定失败，请重试。',
          };
        });
      }
      throw err;
    } finally {
      set((s) => {
        const nextPending = { ...s.pendingHunkKeys };
        delete nextPending[hunkKey];
        return { pendingHunkKeys: nextPending };
      });
    }
  },

  async acceptAllPending() {
    const { diff, decisions, delivery, bulkAccepting } = get();
    if (diff === null || delivery !== 'pending' || bulkAccepting) return;
    const pendingKeys: string[] = [];
    for (const f of diff.files) {
      for (const h of f.hunks) {
        if (decisions[h.hunkKey] === undefined) pendingKeys.push(h.hunkKey);
      }
    }
    if (pendingKeys.length === 0) return;
    set({ bulkAccepting: true, error: null });
    try {
      for (const key of pendingKeys) {
        await get().setHunkDecision(key, 'accepted', true);
      }
    } finally {
      set({ bulkAccepting: false });
      // 批量标记服务端持久化（P2-1）：无论中途是否失败都刷新审阅态，避免半 bulk 态本会话绕过确认。
      if (pendingKeys.length > 0) {
        await get().refreshReadiness();
      }
    }
  },

  setFileFilter(value) {
    set({ fileFilter: value });
  },
  setFocusedFilePath(focusedFilePath) {
    set({ focusedFilePath });
  },
  setViewMode(mode) {
    set({ viewMode: mode });
  },
  setBulkAck(value) {
    set({ bulkAck: value });
  },
  setForceMerge(value) {
    set({ forceMerge: value });
  },

  async addComment(filePath, text) {
    const { channelId, commentsByFile } = get();
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const existing = commentsByFile[filePath] ?? [];
    set({
      commentsByFile: { ...commentsByFile, [filePath]: [...existing, trimmed] },
    });
    if (channelId !== null) {
      // 评论作为真实消息发给规划频道（规划者下一轮可见）。
      await getSharedApiClient().postMessage(channelId, {
        content: `【审阅意见】${filePath}：${trimmed}`,
      });
    }
  },

  openMergeDialog() {
    set({ mergeDialogOpen: true, error: null });
  },
  closeMergeDialog() {
    if (get().applying) return;
    set({ mergeDialogOpen: false, error: null });
  },
  openDropDialog() {
    set({ dropDialogOpen: true, error: null });
  },
  closeDropDialog() {
    if (get().applying) return;
    set({ dropDialogOpen: false, error: null });
  },

  async confirmMerge() {
    const { planId, applying } = get();
    if (applying) {
      throw new Error('正在合入中，请勿重复提交。');
    }
    if (planId === null) throw new Error('没有可合入的计划。');
    set({ applying: true, error: null });
    try {
      const res = await usePlanStore.getState().mergePlan(planId, {
        strategy: 'merge_commit',
        cleanupWorktrees: true,
      });
      set({
        applying: false,
        mergeDialogOpen: false,
        delivery: 'merged',
        lastMergeResult: {
          skippedHunkCount: res.skippedHunkCount,
          mergedCommit: res.mergedCommit,
          retainedIntegrationWorktreePath: res.retainedIntegrationWorktreePath,
        },
      });
      return res;
    } catch (err) {
      set({
        applying: false,
        error: err instanceof Error ? err.message : '合入主分支失败。',
      });
      throw err;
    }
  },

  async confirmDrop() {
    const { planId, applying } = get();
    if (applying) {
      throw new Error('正在放弃交付，请勿重复提交。');
    }
    if (planId === null) throw new Error('没有可放弃的计划。');
    set({ applying: true, error: null });
    try {
      await usePlanStore.getState().cancelPlan(planId, { cleanupWorktrees: true });
      set({ applying: false, dropDialogOpen: false, delivery: 'dropped' });
    } catch (err) {
      set({
        applying: false,
        error: err instanceof Error ? err.message : '放弃交付失败。',
      });
      throw err;
    }
  },

  totals() {
    const { diff, decisions } = get();
    return computeReviewTotals(diff?.files ?? [], decisions);
  },

  reset() {
    hunkDecisionRevision = 0;
    set({ ...INITIAL });
  },
}));