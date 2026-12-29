import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import {
  computeDecisionSetFingerprint,
  isBulkAckSatisfied,
} from '../../../shared/lib/merge-gate.js';
import { getSharedApiClient, useAppStore } from '../../../shared/state/app-store.js';
import { useChatStore } from '../../thread-stream/model.js';
import { usePlanStore } from '../../plan-dag/model.js';
import { useWorkbenchStore } from '../../file-workbench/model.js';
import {
  buildDecisionEntriesFromServer,
  deliveryFromStatus,
  INITIAL_REVIEW_STATE,
  type ReviewRuntimeContext,
  type ReviewStore,
} from './review-types.js';

function fuseAckPatch(nextFuse: ReviewStore['highRiskFuse'], s: ReviewStore) {
  const keep =
    nextFuse?.triggered === true &&
    s.highRiskFuseAck &&
    s.highRiskFuseAckFingerprint === nextFuse.fingerprint;
  return {
    highRiskFuse: nextFuse,
    highRiskFuseAck: keep,
    highRiskFuseAckFingerprint: keep ? s.highRiskFuseAckFingerprint : null,
  };
}

type SetReview = StoreApi<ReviewStore>['setState'];
type GetReview = StoreApi<ReviewStore>['getState'];

export function createReviewLoadActions(
  set: SetReview,
  get: GetReview,
  ctx: ReviewRuntimeContext,
  matchesContext: (
    gen: number,
    planId: string | null,
    workspaceId: string | null,
    channelId: string | null,
  ) => boolean,
): Pick<ReviewStore, 'openReview' | 'closeReview' | 'prepare' | 'loadReview' | 'refreshReadiness'> {
  return {
    async openReview(planId, workspaceId, channelId, options) {
      const shouldMaximize = options?.maximize !== false;
      const nextGen = get().openGeneration + 1;
      ctx.inFlightPrepare = null;
      set({
        ...INITIAL_REVIEW_STATE,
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
      ctx.prevWorkbenchSnapshot = {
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
      ctx.inFlightPrepare = null;
      const savedWb = ctx.prevWorkbenchSnapshot;
      ctx.prevWorkbenchSnapshot = null;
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
      if (cur.open) {
        const sameTarget =
          cur.planId === planId && cur.workspaceId === workspaceId && cur.channelId === channelId;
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
        ctx.inFlightPrepare !== null &&
        ctx.inFlightPrepare.key === key &&
        ctx.inFlightPrepare.generation === cur.openGeneration &&
        cur.loading
      ) {
        return ctx.inFlightPrepare.promise;
      }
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
        forceMergeReason: '',
        highRiskFuse: null,
        highRiskFuseAck: false,
        highRiskFuseAckFingerprint: null,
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
          if (ctx.inFlightPrepare?.generation === nextGen) {
            ctx.inFlightPrepare = null;
          }
        });
      ctx.inFlightPrepare = { key, generation: nextGen, promise: run };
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
      const revisionAtStart = ctx.hunkDecisionRevision;
      set({ loadStatus: 'loading', loading: true, error: null });
      try {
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
        if (detail.plan.status === 'ready_to_merge') {
          for (
            let attempt = 0;
            attempt < 5 && (diff === null || diff.files.length === 0);
            attempt += 1
          ) {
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
        const nextFuse = review.highRiskFuse ?? null;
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
          if (ctx.hunkDecisionRevision !== revisionAtStart) {
            return {
              diff,
              commentsByFile: hydratedComments,
              readiness: nextReadiness,
              readinessKnown: nextReadiness !== null,
              ...fuseAckPatch(nextFuse, s),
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
            ...fuseAckPatch(nextFuse, s),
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
      const revisionAtStart = ctx.hunkDecisionRevision;
      try {
        const review = await getSharedApiClient().getPlanReviewState(planId);
        if (!matchesContext(gen, planId, workspaceId, channelId)) return;
        set((s) => {
          if (!matchesContext(gen, planId, workspaceId, channelId)) {
            return s;
          }
          const nextReadiness = review.mergeReadiness ?? null,
            nextFuse = review.highRiskFuse ?? null;
          if (ctx.hunkDecisionRevision !== revisionAtStart) {
            return {
              readiness: nextReadiness,
              readinessKnown: nextReadiness !== null,
              ...fuseAckPatch(nextFuse, s),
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
            ...fuseAckPatch(nextFuse, s),
          };
        });
      } catch {
        if (!matchesContext(gen, planId, workspaceId, channelId)) return;
        set({ readinessKnown: false, bulkAck: false, bulkAckFingerprint: null });
      }
    },
  };
}
