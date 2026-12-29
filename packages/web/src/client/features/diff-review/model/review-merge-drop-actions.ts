import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import { ApiClientError } from '../../../shared/api/api-client.js';
import {
  computeDecisionSetFingerprint,
  computeRawDiffTotals,
  computeReviewTotals,
  countVerifyFailures,
  isBulkAckSatisfied,
  resolveFullMergeGate,
  type DeliveryState,
} from '../../../shared/lib/merge-gate.js';
import { getSharedApiClient, useAppStore } from '../../../shared/state/app-store.js';
import { requestInboxRefresh } from '../../../shared/state/inbox-bridge.js';
import { useChatStore } from '../../thread-stream/model.js';
import { usePlanStore } from '../../plan-dag/model.js';
import {
  buildDecisionEntriesFromServer,
  deliveryFromStatus,
  effectiveDecisionEntries,
  findCachedPlanStatus,
  getPlanStatusFromState,
  type ReviewStore,
} from './review-types.js';

type SetReview = StoreApi<ReviewStore>['setState'];
type GetReview = StoreApi<ReviewStore>['getState'];

export function createReviewMergeDropActions(
  set: SetReview,
  get: GetReview,
  subscribeSelf: StoreApi<ReviewStore>['subscribe'],
  matchesContext: (
    gen: number,
    planId: string | null,
    workspaceId: string | null,
    channelId: string | null,
  ) => boolean,
): Pick<ReviewStore, 'confirmMerge' | 'confirmDrop'> {
  return {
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
        forceMergeReason,
        highRiskFuseAck,
        highRiskFuseAckFingerprint,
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
        const freshFuse = freshReview?.highRiskFuse ?? null;
        const freshFuseAckValid =
          freshFuse?.triggered === true &&
          highRiskFuseAck &&
          highRiskFuseAckFingerprint === freshFuse.fingerprint;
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
          ...(freshReadiness?.mainAhead !== undefined
            ? { mainAhead: freshReadiness.mainAhead }
            : {}),
          totals: freshTotals,
          verifyFailedCount: freshVerifyFailedCount,
          forceMerge,
          forceMergeReason,
          requireForceMergeReason: true,
          bulkAccepted: freshBulkAccepted,
          bulkAck: freshBulkAckValid,
          decisionFingerprint: freshFingerprint,
          bulkAckFingerprint: prevBulkAckFingerprint,
          highRiskFuseTriggered: freshFuse?.triggered === true,
          highRiskFuseSignedOff: freshFuseAckValid,
          truncated: freshDiff?.truncated === true,
          pendingWriteCount:
            Object.keys(get().pendingHunkKeys).length + (get().bulkAccepting ? 1 : 0),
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
          highRiskFuse: freshFuse,
          highRiskFuseAck: freshFuseAckValid,
          highRiskFuseAckFingerprint: freshFuseAckValid ? highRiskFuseAckFingerprint : null,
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
          (prevDetail !== undefined &&
            freshDetail.plan.targetBranch !== prevDetail.plan.targetBranch) ||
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
            ...(typeof freshReadiness?.integrationHeadSha === 'string'
              ? { expectedIntegrationHeadSha: freshReadiness.integrationHeadSha }
              : {}),
            ...(typeof freshReadiness?.targetHeadSha === 'string'
              ? { expectedTargetHeadSha: freshReadiness.targetHeadSha }
              : {}),
            ...(freshBulkAccepted
              ? {
                  bulkAck: freshBulkAckValid,
                  ...(freshFingerprint !== null ? { bulkAckFingerprint: freshFingerprint } : {}),
                }
              : {}),
            ...(freshVerifyFailedCount > 0 && forceMerge && forceMergeReason.trim().length > 0
              ? { forceMergeReason: forceMergeReason.trim() }
              : {}),
            ...(freshFuse?.triggered === true
              ? {
                  highRiskFuseAck: freshFuseAckValid,
                  highRiskFuseFingerprint: freshFuse.fingerprint,
                }
              : {}),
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

        void requestInboxRefresh().catch(() => {});
        void usePlanStore
          .getState()
          .loadWorkspacePlans(res.plan.workspaceId)
          .catch(() => {});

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
          requestInboxRefresh(),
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
        if (initialSelectedWorkspaceId !== null && curWs !== initialSelectedWorkspaceId)
          return false;
        if (workspaceId !== null && curWs !== null && curWs !== workspaceId) return false;
        return true;
      };

      const unsubChat = useChatStore.subscribe((state, prev) => {
        if (state.selectedChannelId !== prev.selectedChannelId) {
          if (
            (initialSelectedChannelId !== null &&
              state.selectedChannelId !== initialSelectedChannelId) ||
            (channelId !== null &&
              state.selectedChannelId !== null &&
              state.selectedChannelId !== channelId)
          ) {
            contextSwitched = true;
          }
        }
      });
      const unsubApp = useAppStore.subscribe((state, prev) => {
        if (state.selectedWorkspaceId !== prev.selectedWorkspaceId) {
          if (
            (initialSelectedWorkspaceId !== null &&
              state.selectedWorkspaceId !== initialSelectedWorkspaceId) ||
            (workspaceId !== null &&
              state.selectedWorkspaceId !== null &&
              state.selectedWorkspaceId !== workspaceId)
          ) {
            contextSwitched = true;
          }
        }
      });
      const unsubPlan = usePlanStore.subscribe((state) => {
        const nextStatus = getPlanStatusFromState(state, planId);
        if (nextStatus === 'merged') {
          externalTerminalStatus = 'merged';
        } else if (
          nextStatus === 'cancelled' &&
          state.mutatingPlan &&
          externalTerminalStatus === null
        ) {
          externalTerminalStatus = 'cancelled';
        }
      });
      const unsubReview = subscribeSelf((state) => {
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
        void requestInboxRefresh().catch(() => {});
        void usePlanStore
          .getState()
          .loadWorkspacePlans(res.plan.workspaceId)
          .catch(() => {});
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
            requestInboxRefresh(),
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
  };
}
