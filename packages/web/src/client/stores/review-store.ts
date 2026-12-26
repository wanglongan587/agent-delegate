// M1 验收台（07-FINAL-DESIGN §4 S3 全宽审阅）的数据层。
// 自包含：进入时加载计划 diff + 审阅态（hunk 决定 + 冲突前置检测）；hunk 决定真实写回 daemon。
// 数字同源：totals 由 computeReviewTotals 从真实 diff + 真实决定推导。
import type {
  ExecutionPlanStatus,
  MergePlanResponse,
  PlanMergeReadiness,
  ScopedDiffResponse,
} from '@agent-delegate/contracts';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import { create } from 'zustand';
import { ApiClientError } from '../shared/api/api-client.js';
import { getSharedApiClient, useAppStore } from './app-store.js';
import { useChatStore } from './chat-store.js';
import { useInboxStore } from './inbox-store.js';
import { usePlanStore } from './plan-store.js';
import { useWorkbenchStore } from './workbench-store.js';
import {
  computeDecisionSetFingerprint,
  computeRawDiffTotals,
  computeReviewTotals,
  countVerifyFailures,
  isBulkAckSatisfied,
  resolveFullMergeGate,
  type DeliveryState,
  type HunkDecisionFingerprintEntry,
  type HunkDecisions,
  type ReviewTotals,
} from '../shared/lib/merge-gate.js';

export interface ReviewPendingNavTarget {
  readonly workspaceId: string;
  readonly channelId: string | null;
  readonly maximize: boolean;
}

export type ReviewLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';

export interface ReviewStore {
  readonly open: boolean;
  readonly openGeneration: number;
  readonly planId: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly pendingNavTarget: ReviewPendingNavTarget | null;
  readonly diff: ScopedDiffResponse | null;
  readonly decisions: HunkDecisions;
  readonly decisionEntries: readonly HunkDecisionFingerprintEntry[];
  readonly decisionFingerprint: string | null;
  readonly readiness: PlanMergeReadiness | null;
  readonly readinessKnown: boolean;
  readonly loadStatus: ReviewLoadStatus;
  readonly loading: boolean;
  readonly error: string | null;
  readonly fileFilter: string;
  readonly focusedFilePath: string | null;
  readonly viewMode: 'unified' | 'split';
  readonly bulkAccepted: boolean;
  readonly bulkAck: boolean;
  readonly bulkAckFingerprint: string | null;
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
  loadReview(expectedGeneration?: number): Promise<void>;
  refreshReadiness(expectedGeneration?: number): Promise<void>;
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
  openDropDialog(): boolean;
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

function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

type RawServerDecision = {
  readonly hunkKey: string;
  readonly decision: 'accepted' | 'rejected';
  readonly updatedAt?: string | null;
  readonly viaBulk?: boolean | null;
};

function effectiveDecisionEntries(
  state: Pick<ReviewStore, 'decisions' | 'decisionEntries'>,
): readonly HunkDecisionFingerprintEntry[] {
  const prevMap = new Map<string, HunkDecisionFingerprintEntry>();
  for (const entry of state.decisionEntries) {
    prevMap.set(entry.hunkKey, entry);
  }
  return Object.keys(state.decisions)
    .sort(compareUtf16)
    .map((hunkKey) => {
      const decision = state.decisions[hunkKey]!;
      const prev = prevMap.get(hunkKey);
      if (prev !== undefined && prev.decision === decision) {
        return {
          hunkKey,
          decision,
          viaBulk: prev.viaBulk ?? null,
          updatedAt: prev.updatedAt ?? null,
        };
      }
      return {
        hunkKey,
        decision,
        viaBulk: null,
        updatedAt: null,
      };
    });
}

function buildDecisionEntriesFromServer(
  serverList: readonly RawServerDecision[],
  prevEntries: readonly HunkDecisionFingerprintEntry[],
  options?: {
    readonly pendingHunkKeys?: Readonly<Record<string, boolean>>;
    readonly optimisticDecisions?: HunkDecisions;
    readonly completedWrite?: {
      readonly hunkKey: string;
      readonly decision: 'accepted' | 'rejected' | null;
      readonly viaBulk: boolean;
    };
  },
): {
  readonly decisions: Record<string, 'accepted' | 'rejected'>;
  readonly decisionEntries: readonly HunkDecisionFingerprintEntry[];
} {
  const prevMap = new Map<string, HunkDecisionFingerprintEntry>();
  for (const entry of prevEntries) {
    prevMap.set(entry.hunkKey, entry);
  }
  const decisions: Record<string, 'accepted' | 'rejected'> = {};
  const entryMap = new Map<string, HunkDecisionFingerprintEntry>();
  for (const d of serverList) {
    decisions[d.hunkKey] = d.decision;
    const prev = prevMap.get(d.hunkKey);
    const updatedAt = d.updatedAt ?? null;
    let viaBulk: boolean | null;
    if (
      options?.completedWrite !== undefined &&
      options.completedWrite.hunkKey === d.hunkKey &&
      options.completedWrite.decision === d.decision
    ) {
      viaBulk = options.completedWrite.viaBulk;
    } else if (typeof d.viaBulk === 'boolean') {
      viaBulk = d.viaBulk;
    } else if (
      prev !== undefined &&
      prev.decision === d.decision &&
      prev.updatedAt === updatedAt
    ) {
      // daemon GET /review omits per-hunk viaBulk; preserve client-known provenance only on exact match.
      viaBulk = prev.viaBulk ?? null;
    } else {
      viaBulk = null;
    }
    entryMap.set(d.hunkKey, {
      hunkKey: d.hunkKey,
      decision: d.decision,
      viaBulk,
      updatedAt,
    });
  }
  if (options?.pendingHunkKeys && options.optimisticDecisions) {
    for (const [k, isPending] of Object.entries(options.pendingHunkKeys)) {
      if (isPending && k !== options.completedWrite?.hunkKey) {
        const optimistic = options.optimisticDecisions[k];
        if (optimistic === undefined) {
          delete decisions[k];
          entryMap.delete(k);
        } else {
          decisions[k] = optimistic;
          const prev = prevMap.get(k);
          entryMap.set(k, {
            hunkKey: k,
            decision: optimistic,
            viaBulk: prev !== undefined && prev.decision === optimistic ? (prev.viaBulk ?? null) : null,
            updatedAt: null,
          });
        }
      }
    }
  }
  const decisionEntries = [...entryMap.values()].sort((a, b) => compareUtf16(a.hunkKey, b.hunkKey));
  return { decisions, decisionEntries };
}

function getPlanStatusFromState(
  state: Pick<ReturnType<typeof usePlanStore.getState>, 'planDetailsById' | 'plansByWorkspace'>,
  planId: string,
): ExecutionPlanStatus | null {
  const detailStatus = state.planDetailsById[planId]?.plan.status;
  if (detailStatus !== undefined) {
    return detailStatus;
  }
  for (const list of Object.values(state.plansByWorkspace)) {
    const found = list.find((p) => p.id === planId);
    if (found !== undefined) {
      return found.status;
    }
  }
  return null;
}

function findCachedPlanStatus(planId: string): ExecutionPlanStatus | null {
  return getPlanStatusFromState(usePlanStore.getState(), planId);
}

const INITIAL = {
  open: false,
  openGeneration: 0,
  planId: null,
  workspaceId: null,
  channelId: null,
  pendingNavTarget: null as ReviewPendingNavTarget | null,
  diff: null,
  decisions: {} as HunkDecisions,
  decisionEntries: [] as readonly HunkDecisionFingerprintEntry[],
  decisionFingerprint: null as string | null,
  readiness: null,
  readinessKnown: false,
  loadStatus: 'idle' as ReviewLoadStatus,
  loading: false,
  error: null,
  fileFilter: '',
  focusedFilePath: null as string | null,
  viewMode: 'unified' as const,
  bulkAccepted: false,
  bulkAck: false,
  bulkAckFingerprint: null as string | null,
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

let inFlightPrepare: {
  readonly key: string;
  readonly generation: number;
  readonly promise: Promise<void>;
} | null = null;

let prevWorkbenchSnapshot: {
  readonly channelId: string;
  readonly activeTabId: string | null;
} | null = null;

// O-2/CU-10: monotonic revision bumped on every optimistic hunk decision write, response merge,
// or rollback so in-flight loadReview/refreshReadiness snapshots cannot clobber fresher decisions.
let hunkDecisionRevision = 0;

export const useReviewStore = create<ReviewStore>()((set, get) => {
  const matchesContext = (
    gen: number,
    planId: string | null,
    workspaceId: string | null,
    channelId: string | null,
  ): boolean => {
    const s = get();
    return (
      s.openGeneration === gen &&
      s.planId === planId &&
      s.workspaceId === workspaceId &&
      s.channelId === channelId
    );
  };

  return {
  ...INITIAL,

  async openReview(planId, workspaceId, channelId, options) {
    const shouldMaximize = options?.maximize !== false;
    const nextGen = get().openGeneration + 1;
    inFlightPrepare = null;
    set({
      ...INITIAL,
      openGeneration: nextGen,
      open: true,
      planId,
      workspaceId,
      channelId,
      pendingNavTarget: {
        workspaceId,
        channelId,
        maximize: shouldMaximize,
      },
      focusedFilePath: options?.focusFilePath ?? null,
      loadStatus: 'loading',
      loading: true,
    });
    const app = useAppStore.getState();
    app.setActiveView('workspaces');
    if (app.selectedWorkspaceId !== workspaceId) {
      app.selectWorkspace(workspaceId);
    }
    if (channelId !== null) {
      await useChatStore
        .getState()
        .selectChannel(channelId)
        .catch(() => {});
    }
    if (!get().open || !matchesContext(nextGen, planId, workspaceId, channelId)) {
      return;
    }
    const latestApp = useAppStore.getState();
    const latestChat = useChatStore.getState();
    const wb = useWorkbenchStore.getState();
    usePlanStore.getState().selectSubtask(null);
    latestApp.setActiveDiffScope('all_plan');
    if (options?.focusFilePath) {
      latestApp.setFocusedDiffFilePath(options.focusFilePath);
    }
    const targetChannelKey = channelId ?? latestChat.selectedChannelId ?? '__default__';
    const prevChannelWb = wb.getChannelState(targetChannelKey);
    prevWorkbenchSnapshot = {
      channelId: targetChannelKey,
      activeTabId: prevChannelWb.activeTabId,
    };
    wb.openAllChangesTab(targetChannelKey);
    if (shouldMaximize) {
      wb.setWorkbenchMaximized(true);
    }
    set({ pendingNavTarget: null });
    await get().loadReview(nextGen);
  },

  closeReview() {
    inFlightPrepare = null;
    const savedWb = prevWorkbenchSnapshot;
    prevWorkbenchSnapshot = null;
    set((s) => ({
      open: false,
      openGeneration: s.openGeneration + 1,
      pendingNavTarget: null,
      bulkAck: false,
      bulkAckFingerprint: null,
      mergeDialogOpen: false,
      dropDialogOpen: false,
      applying: false,
    }));
    const wb = useWorkbenchStore.getState();
    if (wb.workbenchMaximized) {
      wb.setWorkbenchMaximized(false);
    }
    if (savedWb !== null && savedWb.activeTabId !== null) {
      const currentChannelKey = useChatStore.getState().selectedChannelId ?? '__default__';
      if (currentChannelKey === savedWb.channelId) {
        const chState = wb.getChannelState(savedWb.channelId);
        if (chState.tabs.some((t) => t.id === savedWb.activeTabId)) {
          wb.activateTab(savedWb.channelId, savedWb.activeTabId);
        }
      }
    }
  },

  async prepare(planId, workspaceId, channelId) {
    const key = `${planId}:${workspaceId}:${channelId ?? ''}`;
    const cur = get();
    // H1: Never let a background prepare() hijack or abort an active open review session.
    if (cur.open) {
      const sameTarget =
        cur.planId === planId &&
        cur.workspaceId === workspaceId &&
        cur.channelId === channelId;
      if (!sameTarget) {
        return;
      }
      if (
        cur.loading ||
        cur.pendingNavTarget !== null ||
        (cur.diff !== null && cur.diff.files.length > 0)
      ) {
        return;
      }
    }
    if (
      inFlightPrepare !== null &&
      inFlightPrepare.key === key &&
      inFlightPrepare.generation === cur.openGeneration &&
      cur.loading
    ) {
      return inFlightPrepare.promise;
    }
    // 空 diff 不作为有效缓存：计划从待批准→待验收时工作树才产生变更，必须重加载。
    if (
      cur.planId === planId &&
      cur.workspaceId === workspaceId &&
      cur.channelId === channelId &&
      cur.diff !== null &&
      cur.diff.files.length > 0 &&
      !cur.loading
    ) {
      return;
    }
    const nextGen = cur.openGeneration + 1;
    set({
      openGeneration: nextGen,
      planId,
      workspaceId,
      channelId,
      diff: null,
      decisions: {},
      decisionEntries: [],
      decisionFingerprint: null,
      readiness: null,
      readinessKnown: false,
      error: null,
      bulkAccepted: false,
      bulkAck: false,
      bulkAckFingerprint: null,
      forceMerge: false,
      commentsByFile: {},
      applying: false,
      bulkAccepting: false,
      pendingHunkKeys: {},
      delivery: 'pending',
      lastMergeResult: null,
      loadStatus: 'loading',
      loading: true,
    });
    const run = get()
      .loadReview(nextGen)
      .finally(() => {
        if (inFlightPrepare?.generation === nextGen) {
          inFlightPrepare = null;
        }
      });
    inFlightPrepare = { key, generation: nextGen, promise: run };
    await run;
  },

  async loadReview(expectedGeneration) {
    const snap = get();
    const gen = expectedGeneration ?? snap.openGeneration;
    const { planId, workspaceId, channelId } = snap;
    if (planId === null || workspaceId === null) {
      return;
    }
    if (!matchesContext(gen, planId, workspaceId, channelId)) {
      return;
    }
    const revisionAtStart = hunkDecisionRevision;
    set({ loadStatus: 'loading', loading: true, error: null });
    try {
      // 先加载 detail（会 upsert 最新 plan 到 plansByWorkspace，刷新 integrationWorktreePath），
      // 再加载 diff——否则 loadPlanDiff 可能读到提案期的陈旧 plan（工作树路径为 null）而误判已回收。
      const detail = await usePlanStore.getState().loadPlanDetail(planId);
      if (!matchesContext(gen, planId, workspaceId, channelId)) {
        return;
      }
      let planDiff = await usePlanStore.getState().loadPlanDiff(planId);
      if (!matchesContext(gen, planId, workspaceId, channelId)) {
        return;
      }
      let diff =
        planDiff !== null
          ? parsePlanDiffToScopedDiff(workspaceId, 'git', 'all_plan', planDiff)
          : null;
      // 待验收计划的集成工作树 HEAD 可能短暂落后于 ref（子任务合入用 update-ref），
      // 导致 diff 瞬时为空；有界重试直到变更 settled，避免交付卡闪现 +0。
      if (detail.plan.status === 'ready_to_merge') {
        for (let attempt = 0; attempt < 5 && (diff === null || diff.files.length === 0); attempt += 1) {
          await new Promise((r) => setTimeout(r, 400));
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return;
          }
          planDiff = await usePlanStore.getState().loadPlanDiff(planId);
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return;
          }
          diff =
            planDiff !== null
              ? parsePlanDiffToScopedDiff(workspaceId, 'git', 'all_plan', planDiff)
              : null;
        }
      }
      const ws = getSharedApiClient();
      const review = await ws.getPlanReviewState(planId);
      if (!matchesContext(gen, planId, workspaceId, channelId)) {
        return;
      }
      const nextBulkAccepted = review.bulkAccepted === true;
      const nextReadiness = review.mergeReadiness ?? null;
      const hydratedComments: Record<string, string[]> = {};
      if (channelId !== null) {
        const msgs = useChatStore.getState().messagesByChannel[channelId] ?? [];
        for (const msg of msgs) {
          if (msg.senderType !== 'user') continue;
          const m = /^【审阅意见】([^\n：]+)：([\s\S]+)$/.exec(msg.content);
          if (m) {
            const fp = m[1]!.trim();
            const body = m[2]!.trim();
            if (fp.length > 0 && body.length > 0) {
              const arr = hydratedComments[fp] ?? [];
              arr.push(body);
              hydratedComments[fp] = arr;
            }
          }
        }
      }
      set((s) => {
        if (!matchesContext(gen, planId, workspaceId, channelId)) {
          return s;
        }
        if (hunkDecisionRevision !== revisionAtStart) {
          // O-2/CU-10: preserve fresher in-flight or completed hunk decisions made during loadReview.
          return {
            diff,
            commentsByFile: hydratedComments,
            readiness: nextReadiness,
            readinessKnown: nextReadiness !== null,
            delivery: deliveryFromStatus(detail.plan.status),
            loadStatus: 'loaded',
            loading: false,
          };
        }
        const prevEntriesForPlan = s.planId === planId ? s.decisionEntries : [];
        const { decisions, decisionEntries } = buildDecisionEntriesFromServer(
          Array.isArray(review.decisions) ? review.decisions : [],
          prevEntriesForPlan,
          {
            pendingHunkKeys: s.pendingHunkKeys,
            optimisticDecisions: s.decisions,
          },
        );
        const nextFingerprint = computeDecisionSetFingerprint({
          planId,
          bulkAccepted: nextBulkAccepted,
          decisions: decisionEntries,
        });
        const prevAckFp = s.bulkAckFingerprint;
        const nextBulkAck =
          nextBulkAccepted &&
          isBulkAckSatisfied({
            bulkAccepted: nextBulkAccepted,
            bulkAck: s.bulkAck,
            decisionFingerprint: nextFingerprint,
            bulkAckFingerprint: prevAckFp,
          });
        return {
          diff,
          decisions,
          decisionEntries,
          decisionFingerprint: nextFingerprint,
          commentsByFile: hydratedComments,
          bulkAccepted: nextBulkAccepted,
          bulkAck: nextBulkAck,
          bulkAckFingerprint: nextBulkAck ? prevAckFp : null,
          readiness: nextReadiness,
          readinessKnown: nextReadiness !== null,
          delivery: deliveryFromStatus(detail.plan.status),
          loadStatus: 'loaded',
          loading: false,
        };
      });
    } catch (err) {
      if (!matchesContext(gen, planId, workspaceId, channelId)) return;
      set({
        loadStatus: 'error',
        loading: false,
        error: err instanceof Error ? err.message : '无法加载计划审阅数据。',
      });
    }
  },

  async refreshReadiness(expectedGeneration) {
    const snap = get();
    const gen = expectedGeneration ?? snap.openGeneration;
    const { planId, workspaceId, channelId } = snap;
    if (planId === null) return;
    if (!matchesContext(gen, planId, workspaceId, channelId)) return;
    const revisionAtStart = hunkDecisionRevision;
    try {
      const review = await getSharedApiClient().getPlanReviewState(planId);
      if (!matchesContext(gen, planId, workspaceId, channelId)) return;
      set((s) => {
        if (!matchesContext(gen, planId, workspaceId, channelId)) {
          return s;
        }
        const nextReadiness = review.mergeReadiness ?? null;
        if (hunkDecisionRevision !== revisionAtStart) {
          // O-2/CU-10: do not let a stale review snapshot overwrite fresher hunk decisions.
          return {
            readiness: nextReadiness,
            readinessKnown: nextReadiness !== null,
          };
        }
        const serverList = Array.isArray(review.decisions) ? review.decisions : [];
        const nextBulkAccepted = review.bulkAccepted === true;
        const { decisions: nextDecisions, decisionEntries: nextDecisionEntries } =
          buildDecisionEntriesFromServer(serverList, s.decisionEntries, {
            pendingHunkKeys: s.pendingHunkKeys,
            optimisticDecisions: s.decisions,
          });
        const nextFingerprint = computeDecisionSetFingerprint({
          planId,
          bulkAccepted: nextBulkAccepted,
          decisions: nextDecisionEntries,
        });
        const nextAckValid =
          nextBulkAccepted &&
          isBulkAckSatisfied({
            bulkAccepted: nextBulkAccepted,
            bulkAck: s.bulkAck,
            decisionFingerprint: nextFingerprint,
            bulkAckFingerprint: s.bulkAckFingerprint,
          });
        return {
          decisions: nextDecisions,
          decisionEntries: nextDecisionEntries,
          decisionFingerprint: nextFingerprint,
          bulkAccepted: nextBulkAccepted,
          bulkAck: nextAckValid,
          bulkAckFingerprint: nextAckValid ? s.bulkAckFingerprint : null,
          readiness: nextReadiness,
          readinessKnown: nextReadiness !== null,
        };
      });
    } catch {
      if (!matchesContext(gen, planId, workspaceId, channelId)) return;
      set({ readinessKnown: false, bulkAck: false, bulkAckFingerprint: null });
    }
  },

  async setHunkDecision(hunkKey, decision, viaBulk = false) {
    const snap = get();
    const {
      openGeneration: gen,
      planId,
      workspaceId,
      channelId,
      delivery,
      applying,
      pendingHunkKeys,
    } = snap;
    if (planId === null || delivery !== 'pending' || applying || pendingHunkKeys[hunkKey]) return;
    const hadPrev = Object.prototype.hasOwnProperty.call(snap.decisions, hunkKey);
    const prevDecision = snap.decisions[hunkKey];
    const prevEntry = effectiveDecisionEntries(snap).find((e) => e.hunkKey === hunkKey);
    set((s) => {
      if (!matchesContext(gen, planId, workspaceId, channelId)) {
        return s;
      }
      const nextDecisions: Record<string, 'accepted' | 'rejected'> = { ...s.decisions };
      const entryMap = new Map<string, HunkDecisionFingerprintEntry>();
      for (const entry of effectiveDecisionEntries(s)) {
        entryMap.set(entry.hunkKey, entry);
      }
      if (decision === null) {
        delete nextDecisions[hunkKey];
        entryMap.delete(hunkKey);
      } else {
        nextDecisions[hunkKey] = decision;
        entryMap.set(hunkKey, { hunkKey, decision, viaBulk, updatedAt: null });
      }
      const nextEntries = [...entryMap.values()].sort((a, b) => compareUtf16(a.hunkKey, b.hunkKey));
      hunkDecisionRevision += 1;
      return {
        decisions: nextDecisions,
        decisionEntries: nextEntries,
        decisionFingerprint: computeDecisionSetFingerprint({
          planId,
          bulkAccepted: s.bulkAccepted,
          decisions: nextEntries,
        }),
        bulkAck: false,
        bulkAckFingerprint: null,
        pendingHunkKeys: { ...s.pendingHunkKeys, [hunkKey]: true },
        error: null,
      };
    });
    try {
      const res = await getSharedApiClient().setHunkDecision(planId, hunkKey, { decision, viaBulk });
      if (!matchesContext(gen, planId, workspaceId, channelId)) return;
      set((s) => {
        if (!matchesContext(gen, planId, workspaceId, channelId)) {
          return s;
        }
        const serverList = Array.isArray(res.decisions) ? res.decisions : [];
        const { decisions: next, decisionEntries: nextEntries } = buildDecisionEntriesFromServer(
          serverList,
          s.decisionEntries,
          {
            pendingHunkKeys: s.pendingHunkKeys,
            optimisticDecisions: s.decisions,
            completedWrite: { hunkKey, decision, viaBulk },
          },
        );
        const nextBulkAccepted = s.bulkAccepted || (decision === 'accepted' && viaBulk);
        hunkDecisionRevision += 1;
        return {
          decisions: next,
          decisionEntries: nextEntries,
          bulkAccepted: nextBulkAccepted,
          decisionFingerprint: computeDecisionSetFingerprint({
            planId,
            bulkAccepted: nextBulkAccepted,
            decisions: nextEntries,
          }),
          bulkAck: false,
          bulkAckFingerprint: null,
        };
      });
      if (!viaBulk) {
        // Re-fetch authoritative review state + mergeReadiness for single-hunk updates;
        // acceptAllPending calls refreshReadiness once after the bulk loop completes.
        await get().refreshReadiness(gen);
      }
    } catch (err) {
      if (matchesContext(gen, planId, workspaceId, channelId)) {
        set((s) => {
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return s;
          }
          const rolledBack: Record<string, 'accepted' | 'rejected'> = { ...s.decisions };
          const entryMap = new Map<string, HunkDecisionFingerprintEntry>();
          for (const entry of effectiveDecisionEntries(s)) {
            entryMap.set(entry.hunkKey, entry);
          }
          if (hadPrev && prevDecision !== undefined) {
            rolledBack[hunkKey] = prevDecision;
            entryMap.set(
              hunkKey,
              prevEntry ?? { hunkKey, decision: prevDecision, viaBulk: null, updatedAt: null },
            );
          } else {
            delete rolledBack[hunkKey];
            entryMap.delete(hunkKey);
          }
          const rolledBackEntries = [...entryMap.values()].sort((a, b) =>
            compareUtf16(a.hunkKey, b.hunkKey),
          );
          hunkDecisionRevision += 1;
          return {
            decisions: rolledBack,
            decisionEntries: rolledBackEntries,
            decisionFingerprint: computeDecisionSetFingerprint({
              planId,
              bulkAccepted: s.bulkAccepted,
              decisions: rolledBackEntries,
            }),
            bulkAck: false,
            bulkAckFingerprint: null,
            error: err instanceof Error ? err.message : '保存审阅决定失败，请重试。',
          };
        });
      }
      throw err;
    } finally {
      if (matchesContext(gen, planId, workspaceId, channelId)) {
        set((s) => {
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return s;
          }
          const nextPending = { ...s.pendingHunkKeys };
          delete nextPending[hunkKey];
          return { pendingHunkKeys: nextPending };
        });
      }
    }
  },

  async acceptAllPending() {
    const snap = get();
    const {
      openGeneration: gen,
      planId,
      workspaceId,
      channelId,
      diff,
      decisions,
      delivery,
      applying,
      bulkAccepting,
      pendingHunkKeys,
    } = snap;
    if (diff === null || planId === null || delivery !== 'pending' || applying || bulkAccepting) return;
    const pendingKeys: string[] = [];
    for (const f of diff.files) {
      for (const h of f.hunks) {
        if (decisions[h.hunkKey] === undefined && !pendingHunkKeys[h.hunkKey]) {
          pendingKeys.push(h.hunkKey);
        }
      }
    }
    if (pendingKeys.length === 0) return;
    // Bind bulk acknowledgment strictly to this decision set: reset bulkAck when issuing a new bulk pass.
    set({ bulkAccepting: true, bulkAck: false, bulkAckFingerprint: null, error: null });
    let succeeded = 0;
    const failedKeys: string[] = [];
    try {
      for (const key of pendingKeys) {
        if (
          !matchesContext(gen, planId, workspaceId, channelId) ||
          get().delivery !== 'pending' ||
          get().applying
        ) {
          break;
        }
        if (get().pendingHunkKeys[key]) {
          continue;
        }
        try {
          await get().setHunkDecision(key, 'accepted', true);
          succeeded += 1;
        } catch {
          failedKeys.push(key);
        }
      }
      if (failedKeys.length > 0 && matchesContext(gen, planId, workspaceId, channelId)) {
        set({
          error: `批量接受部分完成：${succeeded} 项已保存，${failedKeys.length} 项失败待重试。`,
        });
      }
    } finally {
      if (matchesContext(gen, planId, workspaceId, channelId)) {
        // 批量标记服务端持久化（P2-1）：无论中途是否失败都刷新审阅态，避免半 bulk 态本会话绕过确认。
        try {
          if (pendingKeys.length > 0) {
            await get().refreshReadiness(gen);
          }
        } finally {
          if (matchesContext(gen, planId, workspaceId, channelId)) {
            set({ bulkAccepting: false });
          }
        }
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
    if (!value) {
      set({ bulkAck: false, bulkAckFingerprint: null });
      return;
    }
    set((s) => {
      if (
        !s.bulkAccepted ||
        s.planId === null ||
        s.bulkAccepting ||
        Object.keys(s.pendingHunkKeys).length > 0
      ) {
        return { bulkAck: false, bulkAckFingerprint: null };
      }
      const entries = effectiveDecisionEntries(s);
      const fp =
        s.decisionFingerprint ??
        computeDecisionSetFingerprint({
          planId: s.planId,
          bulkAccepted: s.bulkAccepted,
          decisions: entries,
        });
      if (fp === null) {
        return { bulkAck: false, bulkAckFingerprint: null };
      }
      return {
        decisionEntries: entries,
        decisionFingerprint: fp,
        bulkAck: true,
        bulkAckFingerprint: fp,
      };
    });
  },
  setForceMerge(value) {
    set({ forceMerge: value });
  },

  async addComment(filePath, text) {
    const { openGeneration: gen, planId, workspaceId, channelId } = get();
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    if (channelId === null) {
      const msg = '当前审阅未绑定频道，无法发送审阅意见。';
      set({ error: msg });
      throw new Error(msg);
    }
    try {
      // 评论作为真实消息发给规划频道（规划者下一轮可见）；仅在服务端确认后落入展示态。
      await getSharedApiClient().postMessage(channelId, {
        content: `【审阅意见】${filePath}：${trimmed}`,
      });
      if (!matchesContext(gen, planId, workspaceId, channelId)) {
        return;
      }
      set((s) => {
        if (!matchesContext(gen, planId, workspaceId, channelId)) {
          return s;
        }
        const existing = s.commentsByFile[filePath] ?? [];
        return {
          commentsByFile: { ...s.commentsByFile, [filePath]: [...existing, trimmed] },
          error: null,
        };
      });
    } catch (err) {
      if (matchesContext(gen, planId, workspaceId, channelId)) {
        set({
          error: err instanceof Error ? err.message : '发送审阅意见失败。',
        });
      }
      throw err;
    }
  },

  openMergeDialog() {
    const { openGeneration: gen, planId } = get();
    set({ mergeDialogOpen: true, error: null });
    if (planId !== null) {
      void get().refreshReadiness(gen);
      void usePlanStore.getState().loadPlanDetail(planId).catch(() => {});
    }
  },
  closeMergeDialog() {
    if (get().applying) return;
    set({ mergeDialogOpen: false, error: null });
  },
  openDropDialog() {
    const s = get();
    const hasDetail = s.planId !== null && usePlanStore.getState().planDetailsById[s.planId] !== undefined;
    if (s.planId === null || s.loading || s.loadStatus !== 'loaded' || !hasDetail) {
      const msg =
        s.error ??
        (s.loading || s.loadStatus === 'loading'
          ? '审阅数据仍在加载中，请稍候再操作。'
          : '审阅数据尚未就绪，请先重试加载后再操作。');
      set({
        dropDialogOpen: false,
        error: msg,
        loadStatus: s.loadStatus === 'loading' ? 'loading' : 'error',
      });
      return false;
    }
    set({ dropDialogOpen: true, error: null });
    return true;
  },
  closeDropDialog() {
    if (get().applying) return;
    set({ dropDialogOpen: false, error: null });
  },

  async confirmMerge() {
    const snap = get();
    const {
      openGeneration: gen,
      planId,
      workspaceId,
      channelId,
      applying,
      bulkAccepting,
      pendingHunkKeys,
      bulkAck,
      forceMerge,
    } = snap;
    if (applying) {
      throw new Error('正在合入中，请勿重复提交。');
    }
    if (planId === null) {
      throw new Error('没有可合入的计划。');
    }
    if (bulkAccepting || Object.keys(pendingHunkKeys).length > 0) {
      const msg = '审阅决定仍在保存中，请等待保存完成后再合入。';
      set({ error: msg });
      throw new Error(msg);
    }

    const planStateBefore = usePlanStore.getState();
    const prevDetail = planStateBefore.planDetailsById[planId];
    const prevVerifyFailedCount =
      prevDetail !== undefined ? countVerifyFailures(prevDetail.subtasks, prevDetail.runs) : 0;
    const prevConflictCount = snap.readiness?.conflictFiles.length ?? 0;
    const prevTotals = computeReviewTotals(snap.diff?.files ?? [], snap.decisions);
    const prevEntries = effectiveDecisionEntries(snap);
    const prevFingerprint =
      snap.decisionFingerprint ??
      computeDecisionSetFingerprint({
        planId,
        bulkAccepted: snap.bulkAccepted,
        decisions: prevEntries,
      });
    const prevBulkAck = bulkAck;
    const prevBulkAckFingerprint = snap.bulkAckFingerprint;
    const prevDecisionsSnap = { ...snap.decisions };

    set({ applying: true, error: null });
    try {
      const ws = getSharedApiClient();
      const [freshDetail, freshPlanDiff, freshReview] = await Promise.all([
        usePlanStore.getState().loadPlanDetail(planId),
        usePlanStore.getState().loadPlanDiff(planId),
        ws.getPlanReviewState(planId),
      ]);

      if (!matchesContext(gen, planId, workspaceId, channelId)) {
        throw new Error('审阅目标已切换，已取消本次合入。');
      }
      if (get().bulkAccepting || Object.keys(get().pendingHunkKeys).length > 0) {
        const msg = '审阅决定仍在保存中，请等待保存完成后再合入。';
        set({ applying: false, error: msg });
        throw new Error(msg);
      }

      // C1: Fail closed — never substitute stale client snap.diff or snap.decisions for authoritative server state.
      const freshDiff =
        freshPlanDiff !== null
          ? parsePlanDiffToScopedDiff(
              workspaceId ?? freshDetail.plan.workspaceId,
              'git',
              'all_plan',
              freshPlanDiff,
            )
          : null;
      const serverList = Array.isArray(freshReview?.decisions) ? freshReview.decisions : [];
      const { decisions: freshDecisions, decisionEntries: freshDecisionEntries } =
        buildDecisionEntriesFromServer(serverList, prevEntries);

      const freshTotals = computeReviewTotals(freshDiff?.files ?? [], freshDecisions);
      const freshRawTotals = computeRawDiffTotals(freshDiff?.files ?? []);
      const freshVerifyFailedCount = countVerifyFailures(
        freshDetail?.subtasks ?? [],
        freshDetail?.runs ?? [],
      );
      const freshDelivery = deliveryFromStatus(freshDetail?.plan?.status);
      const freshReadiness = freshReview?.mergeReadiness ?? null;
      const freshReadinessKnown = freshReadiness !== null;
      const freshBulkAccepted = freshReview?.bulkAccepted === true;
      const freshFingerprint = computeDecisionSetFingerprint({
        planId,
        bulkAccepted: freshBulkAccepted,
        decisions: freshDecisionEntries,
      });
      const freshBulkAckValid =
        freshBulkAccepted &&
        isBulkAckSatisfied({
          bulkAccepted: freshBulkAccepted,
          bulkAck: prevBulkAck,
          decisionFingerprint: freshFingerprint,
          bulkAckFingerprint: prevBulkAckFingerprint,
        });
      const freshGate = resolveFullMergeGate({
        delivery: freshDelivery,
        planStatus: freshDetail?.plan?.status ?? null,
        readinessKnown: freshReadinessKnown,
        conflictCheckSupported: freshReadiness?.conflictCheckSupported ?? false,
        conflictFiles: freshReadiness?.conflictFiles ?? [],
        ...(freshReadiness?.mainAhead !== undefined ? { mainAhead: freshReadiness.mainAhead } : {}),
        totals: freshTotals,
        verifyFailedCount: freshVerifyFailedCount,
        forceMerge,
        bulkAccepted: freshBulkAccepted,
        bulkAck: freshBulkAckValid,
        decisionFingerprint: freshFingerprint,
        bulkAckFingerprint: prevBulkAckFingerprint,
        truncated: freshDiff?.truncated === true,
        pendingWriteCount: Object.keys(get().pendingHunkKeys).length + (get().bulkAccepting ? 1 : 0),
        baselineMode: freshDetail?.plan?.baselineMode ?? null,
        dirtySnapshotCommit: freshDetail?.plan?.dirtySnapshotCommit ?? null,
        targetBranch: freshDetail?.plan?.targetBranch ?? null,
      });

      set({
        diff: freshDiff,
        decisions: freshDecisions,
        decisionEntries: freshDecisionEntries,
        decisionFingerprint: freshFingerprint,
        bulkAccepted: freshBulkAccepted,
        bulkAck: freshBulkAckValid,
        bulkAckFingerprint: freshBulkAckValid ? prevBulkAckFingerprint : null,
        readiness: freshReadiness,
        readinessKnown: freshReadinessKnown,
        delivery: freshDelivery,
      });

      if (!freshGate.canMerge) {
        const msg = freshGate.reason ?? '合入条件已发生变化，请重新确认。';
        set({ applying: false, error: msg });
        throw new Error(msg);
      }

      const decisionKeysChanged =
        Object.keys(prevDecisionsSnap).length !== Object.keys(freshDecisions).length ||
        Object.entries(prevDecisionsSnap).some(([k, v]) => freshDecisions[k] !== v);
      const decisionFingerprintChanged =
        snap.decisionFingerprint !== null && freshFingerprint !== prevFingerprint;
      const degraded =
        (prevConflictCount === 0 && (freshReadiness?.conflictFiles.length ?? 0) > 0) ||
        freshVerifyFailedCount > prevVerifyFailedCount ||
        (prevDetail !== undefined && freshDetail.plan.targetBranch !== prevDetail.plan.targetBranch) ||
        decisionKeysChanged ||
        decisionFingerprintChanged ||
        (snap.diff !== null &&
          (freshTotals.add !== prevTotals.add ||
            freshTotals.del !== prevTotals.del ||
            freshTotals.all !== prevTotals.all ||
            freshTotals.accepted !== prevTotals.accepted ||
            freshTotals.rejected !== prevTotals.rejected));
      if (degraded) {
        const msg = '变更或检查状态已更新，请核对回执后重新确认合入。';
        set({ applying: false, error: msg });
        throw new Error(msg);
      }

      const res = await usePlanStore.getState().mergePlan(
        planId,
        {
          strategy: 'merge_commit',
          cleanupWorktrees: true,
        },
        {
          targetBranch: freshDetail.plan.targetBranch,
          integrationBranch: freshDetail.plan.integrationBranch,
          rawTotals: { add: freshRawTotals.add, del: freshRawTotals.del },
          plannedTotals: {
            add: freshTotals.add,
            del: freshTotals.del,
            accepted: freshTotals.accepted,
            rejected: freshTotals.rejected,
          },
          subtaskCount: freshDetail.subtasks.length,
        },
      );

      void useInboxStore.getState().refresh().catch(() => {});
      void usePlanStore.getState().loadWorkspacePlans(res.plan.workspaceId).catch(() => {});

      if (matchesContext(gen, planId, workspaceId, channelId)) {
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
      }
      return res;
    } catch (err) {
      if (matchesContext(gen, planId, workspaceId, channelId)) {
        set({
          applying: false,
          error: err instanceof Error ? err.message : '合入主分支失败。',
        });
      }
      throw err;
    }
  },

  async confirmDrop() {
    const snap = get();
    const { openGeneration: gen, planId, workspaceId, channelId, applying } = snap;
    if (applying) {
      throw new Error('正在放弃交付，请勿重复提交。');
    }
    if (planId === null) throw new Error('没有可放弃的计划。');

    const cachedStatus = findCachedPlanStatus(planId);
    if (
      snap.delivery !== 'pending' ||
      cachedStatus === 'merged' ||
      cachedStatus === 'cancelled'
    ) {
      const terminalDelivery: DeliveryState =
        cachedStatus === 'merged' || snap.delivery === 'merged' ? 'merged' : 'dropped';
      const msg =
        terminalDelivery === 'merged'
          ? '计划已合入，无法放弃这次交付。'
          : '计划已取消，无需重复放弃。';
      set({ applying: false, delivery: terminalDelivery, error: msg });
      await Promise.allSettled([
        useInboxStore.getState().refresh(),
        usePlanStore.getState().loadPlanDetail(planId),
        ...(workspaceId !== null
          ? [usePlanStore.getState().loadWorkspacePlans(workspaceId)]
          : []),
      ]);
      throw new Error(msg);
    }

    const initialSelectedChannelId = useChatStore.getState().selectedChannelId;
    const initialSelectedWorkspaceId = useAppStore.getState().selectedWorkspaceId;
    let contextSwitched = false;
    let externalTerminalStatus: 'merged' | 'cancelled' | null = null;

    const isStillActiveContext = (): boolean => {
      if (contextSwitched) return false;
      if (!matchesContext(gen, planId, workspaceId, channelId)) return false;
      const curCh = useChatStore.getState().selectedChannelId;
      const curWs = useAppStore.getState().selectedWorkspaceId;
      if (initialSelectedChannelId !== null && curCh !== initialSelectedChannelId) return false;
      if (channelId !== null && curCh !== null && curCh !== channelId) return false;
      if (initialSelectedWorkspaceId !== null && curWs !== initialSelectedWorkspaceId) return false;
      if (workspaceId !== null && curWs !== null && curWs !== workspaceId) return false;
      return true;
    };

    const unsubChat = useChatStore.subscribe((state, prev) => {
      if (state.selectedChannelId !== prev.selectedChannelId) {
        if (
          (initialSelectedChannelId !== null && state.selectedChannelId !== initialSelectedChannelId) ||
          (channelId !== null && state.selectedChannelId !== null && state.selectedChannelId !== channelId)
        ) {
          contextSwitched = true;
        }
      }
    });
    const unsubApp = useAppStore.subscribe((state, prev) => {
      if (state.selectedWorkspaceId !== prev.selectedWorkspaceId) {
        if (
          (initialSelectedWorkspaceId !== null && state.selectedWorkspaceId !== initialSelectedWorkspaceId) ||
          (workspaceId !== null && state.selectedWorkspaceId !== null && state.selectedWorkspaceId !== workspaceId)
        ) {
          contextSwitched = true;
        }
      }
    });
    const unsubPlan = usePlanStore.subscribe((state) => {
      const nextStatus = getPlanStatusFromState(state, planId);
      if (nextStatus === 'merged') {
        externalTerminalStatus = 'merged';
      } else if (nextStatus === 'cancelled' && state.mutatingPlan && externalTerminalStatus === null) {
        externalTerminalStatus = 'cancelled';
      }
    });
    const unsubReview = useReviewStore.subscribe((state) => {
      if (matchesContext(gen, planId, workspaceId, channelId) && state.delivery !== 'pending') {
        externalTerminalStatus = state.delivery === 'merged' ? 'merged' : 'cancelled';
      }
    });

    const detail = usePlanStore.getState().planDetailsById[planId];
    const totals = computeReviewTotals(snap.diff?.files ?? [], snap.decisions);
    const rawTotals = computeRawDiffTotals(snap.diff?.files ?? []);
    set({ applying: true, error: null });
    try {
      const res = await usePlanStore.getState().cancelPlan(
        planId,
        { cleanupWorktrees: true },
        {
          targetBranch: detail?.plan.targetBranch ?? null,
          integrationBranch: detail?.plan.integrationBranch ?? null,
          rawTotals: snap.diff !== null ? { add: rawTotals.add, del: rawTotals.del } : null,
          plannedTotals:
            snap.diff !== null
              ? {
                  add: totals.add,
                  del: totals.del,
                  accepted: totals.accepted,
                  rejected: totals.rejected,
                }
              : null,
          subtaskCount: detail?.subtasks.length ?? null,
        },
      );
      void useInboxStore.getState().refresh().catch(() => {});
      void usePlanStore.getState().loadWorkspacePlans(res.plan.workspaceId).catch(() => {});
      if (!isStillActiveContext()) {
        return;
      }
      if (externalTerminalStatus !== null || get().delivery !== 'pending') {
        const nextDelivery =
          externalTerminalStatus !== null
            ? deliveryFromStatus(externalTerminalStatus)
            : get().delivery;
        set({
          applying: false,
          dropDialogOpen: false,
          delivery: nextDelivery,
          bulkAck: false,
          bulkAckFingerprint: null,
        });
        return;
      }
      set({
        applying: false,
        dropDialogOpen: false,
        delivery: 'dropped',
        bulkAck: false,
        bulkAckFingerprint: null,
      });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : '放弃交付失败。';
      const isTerminalConflict =
        err instanceof ApiClientError &&
        (err.status === 409 ||
          err.code === 'INVALID_PLAN_STATUS' ||
          err.code === 'PLAN_ALREADY_MERGED' ||
          err.code === 'PLAN_ALREADY_CANCELLED');
      if (isStillActiveContext()) {
        if (!isTerminalConflict && externalTerminalStatus !== null) {
          set({
            applying: false,
            dropDialogOpen: false,
            delivery: deliveryFromStatus(externalTerminalStatus),
          });
        } else {
          set({
            applying: false,
            error: errorMsg,
          });
        }
      }
      if (isTerminalConflict) {
        const [, detailRes] = await Promise.allSettled([
          useInboxStore.getState().refresh(),
          usePlanStore.getState().loadPlanDetail(planId),
          ...(workspaceId !== null
            ? [usePlanStore.getState().loadWorkspacePlans(workspaceId)]
            : []),
        ]);
        if (isStillActiveContext()) {
          const refreshedStatus =
            detailRes.status === 'fulfilled'
              ? detailRes.value.plan.status
              : findCachedPlanStatus(planId);
          set({
            applying: false,
            error: errorMsg,
            ...(refreshedStatus === 'merged' || refreshedStatus === 'cancelled'
              ? { delivery: deliveryFromStatus(refreshedStatus) }
              : {}),
          });
        }
      }
      throw err;
    } finally {
      unsubChat();
      unsubApp();
      unsubPlan();
      unsubReview();
    }
  },

  totals() {
    const { diff, decisions } = get();
    return computeReviewTotals(diff?.files ?? [], decisions);
  },

  reset() {
    inFlightPrepare = null;
    prevWorkbenchSnapshot = null;
    set((s) => ({ ...INITIAL, openGeneration: s.openGeneration + 1 }));
  },
};
});

function detachReviewOnContextSwitch(
  nextWsId: string | null,
  nextChId: string | null,
  kind: 'ws' | 'ch',
): void {
  const r = useReviewStore.getState();
  if (r.planId === null) {
    return;
  }
  if (kind === 'ch') {
    if (nextChId === null || r.channelId === null || nextChId === r.channelId) {
      return;
    }
    if (
      r.pendingNavTarget !== null &&
      (r.pendingNavTarget.channelId === null || r.pendingNavTarget.channelId === nextChId)
    ) {
      return;
    }
  } else {
    if (nextWsId === null || r.workspaceId === null || nextWsId === r.workspaceId) {
      return;
    }
    if (r.pendingNavTarget !== null && r.pendingNavTarget.workspaceId === nextWsId) {
      return;
    }
  }
  useReviewStore.setState({
    openGeneration: r.openGeneration + 1,
    bulkAck: false,
    bulkAckFingerprint: null,
    mergeDialogOpen: false,
    dropDialogOpen: false,
    applying: false,
  });
}

useChatStore.subscribe((state, prev) => {
  if (state.selectedChannelId !== prev.selectedChannelId) {
    detachReviewOnContextSwitch(
      useAppStore.getState().selectedWorkspaceId,
      state.selectedChannelId,
      'ch',
    );
  }
});

useAppStore.subscribe((state, prev) => {
  if (state.selectedWorkspaceId !== prev.selectedWorkspaceId) {
    detachReviewOnContextSwitch(
      state.selectedWorkspaceId,
      useChatStore.getState().selectedChannelId,
      'ws',
    );
  }
});