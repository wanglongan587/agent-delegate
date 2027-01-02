import { create, type UseBoundStore, type StoreApi } from 'zustand';
import {
  computeDecisionSetFingerprint,
  computeReviewTotals,
} from '../../../shared/lib/merge-gate.js';
import { registerDomainEventListener, useAppStore } from '../../../shared/state/app-store.js';
import { registerReviewStatsReader } from '../../../shared/state/review-bridge.js';
import { useChatStore } from '../../thread-stream/model.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { createReviewDecisionActions } from './review-decision-actions.js';
import { createReviewLoadActions } from './review-load-actions.js';
import { createReviewMergeDropActions } from './review-merge-drop-actions.js';
import {
  effectiveDecisionEntries,
  INITIAL_REVIEW_STATE,
  type ReviewRuntimeContext,
  type ReviewStore,
} from './review-types.js';

const reviewCtx: ReviewRuntimeContext = {
  inFlightPrepare: null,
  prevWorkbenchSnapshot: null,
  hunkDecisionRevision: 0,
};

export const useReviewStore: UseBoundStore<StoreApi<ReviewStore>> = create<ReviewStore>()((
  set,
  get,
) => {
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
    ...INITIAL_REVIEW_STATE,
    ...createReviewLoadActions(set, get, reviewCtx, matchesContext),
    ...createReviewDecisionActions(set, get, reviewCtx, matchesContext),
    ...createReviewMergeDropActions(
      set,
      get,
      (listener: Parameters<StoreApi<ReviewStore>['subscribe']>[0]) =>
        useReviewStore.subscribe(listener),
      matchesContext,
    ),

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
      set({ forceMerge: value, ...(value ? {} : { forceMergeReason: '' }) });
    },
    setForceMergeReason(value) {
      set({ forceMergeReason: value });
    },
    setHighRiskFuseAck(value) {
      if (!value) {
        set({ highRiskFuseAck: false, highRiskFuseAckFingerprint: null });
        return;
      }
      set((s) => {
        if (s.highRiskFuse?.triggered !== true || !s.highRiskFuse.fingerprint) {
          return { highRiskFuseAck: false, highRiskFuseAckFingerprint: null };
        }
        return {
          highRiskFuseAck: true,
          highRiskFuseAckFingerprint: s.highRiskFuse.fingerprint,
        };
      });
    },

    openMergeDialog() {
      const { openGeneration: gen, planId } = get();
      set({ mergeDialogOpen: true, error: null });
      if (planId !== null) {
        void get().refreshReadiness(gen);
        void usePlanStore
          .getState()
          .loadPlanDetail(planId)
          .catch(() => {});
      }
    },
    closeMergeDialog() {
      if (get().applying) return;
      set({ mergeDialogOpen: false, error: null });
    },
    openDropDialog() {
      const s = get();
      const hasDetail =
        s.planId !== null && usePlanStore.getState().planDetailsById[s.planId] !== undefined;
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

    totals() {
      const { diff, decisions } = get();
      return computeReviewTotals(diff?.files ?? [], decisions);
    },

    reset() {
      reviewCtx.inFlightPrepare = null;
      reviewCtx.prevWorkbenchSnapshot = null;
      set((s) => ({ ...INITIAL_REVIEW_STATE, openGeneration: s.openGeneration + 1 }));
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
    highRiskFuseAck: false,
    highRiskFuseAckFingerprint: null,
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

registerReviewStatsReader(() => {
  const s = useReviewStore.getState();
  return {
    planId: s.planId,
    diff: s.diff,
    decisions: s.decisions,
    delivery: s.delivery,
  };
});

registerDomainEventListener((event) => {
  if (event.event_type !== 'workspace.deleted') {
    return;
  }
  const payload = event.payload;
  const workspaceId =
    typeof payload === 'object' &&
    payload !== null &&
    'workspaceId' in payload &&
    typeof (payload as { workspaceId?: unknown }).workspaceId === 'string'
      ? (payload as { workspaceId: string }).workspaceId
      : event.workspace_id;
  if (typeof workspaceId === 'string' && useReviewStore.getState().workspaceId === workspaceId) {
    useReviewStore.getState().closeReview();
  }
});
