import type { ExecutionPlan, PlanDetailResponse } from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import { ApiClientError } from '../../../shared/api/api-client.js';
import { useAppStore } from '../../../shared/state/app-store.js';
import {
  findPlanById,
  markPlanWorktreeCleaned,
  stabilizeCleanedPlan,
  upsertPlan,
  type PlanDeliveryReceipt,
  type PlanStore,
  type PlanStoreActions,
  type PlanStoreDeps,
  type PlanStoreExtendedSnapshot,
} from './plan-store-types.js';

type SetPlan = StoreApi<PlanStore>['setState'];
type GetPlan = StoreApi<PlanStore>['getState'];

export function createPlanLifecycleActions(
  set: SetPlan,
  get: GetPlan,
  deps: PlanStoreDeps,
): Pick<
  PlanStoreActions,
  | 'loadWorkspacePlans'
  | 'loadPlanDetail'
  | 'selectPlan'
  | 'approvePlan'
  | 'pausePlan'
  | 'resumePlan'
  | 'cancelPlan'
  | 'mergePlan'
  | 'createPlanPr'
> {
  return {
    async loadWorkspacePlans(workspaceId) {
      set({ loadingPlans: true, error: null });
      try {
        const res = await deps.getApiClient().listPlans(workspaceId);
        if (useAppStore.getState().isWorkspaceUnavailable(workspaceId)) {
          set({ loadingPlans: false });
          return [];
        }
        set((state) => ({
          plansByWorkspace: {
            ...state.plansByWorkspace,
            [workspaceId]: res.plans.map((p) =>
              stabilizeCleanedPlan(
                p,
                state.worktreeCleanedByPlanId,
                state.plansByWorkspace[workspaceId]?.find((prev) => prev.id === p.id),
              ),
            ),
          },
          loadingPlans: false,
        }));
        return res.plans;
      } catch (err) {
        set({
          loadingPlans: false,
          error: err instanceof Error ? err.message : '加载工作空间执行计划失败。',
        });
        throw err;
      }
    },

    async loadPlanDetail(planId) {
      const detail = await deps.getApiClient().getPlan(planId);
      if (useAppStore.getState().isWorkspaceUnavailable(detail.plan.workspaceId)) {
        return detail;
      }
      set((state) => {
        const cleanedAt = state.worktreeCleanedByPlanId[planId];
        const prevDetail = state.planDetailsById[planId];
        const stabilizedPlan = stabilizeCleanedPlan(
          detail.plan,
          state.worktreeCleanedByPlanId,
          prevDetail?.plan,
        );
        const stabilizedDetail: PlanDetailResponse =
          cleanedAt !== undefined
            ? {
                ...detail,
                plan: stabilizedPlan,
                integrationWorktree:
                  detail.integrationWorktree !== null
                    ? {
                        ...detail.integrationWorktree,
                        status: 'cleaned' as const,
                        cleanedAt: detail.integrationWorktree.cleanedAt ?? cleanedAt,
                      }
                    : null,
                subtaskWorktrees: detail.subtaskWorktrees.map((wt) => ({
                  ...wt,
                  status: 'cleaned' as const,
                  cleanedAt: wt.cleanedAt ?? cleanedAt,
                })),
              }
            : { ...detail, plan: stabilizedPlan };
        return {
          plansByWorkspace: {
            ...state.plansByWorkspace,
            [stabilizedPlan.workspaceId]: upsertPlan(
              state.plansByWorkspace[stabilizedPlan.workspaceId] ?? [],
              stabilizedPlan,
            ),
          },
          planDetailsById: {
            ...state.planDetailsById,
            [planId]: stabilizedDetail,
          },
        };
      });
      return detail;
    },

    async selectPlan(planId) {
      set({ selectedPlanId: planId });
      if (planId === null) {
        return null;
      }
      set({ loadingPlanDetail: true, error: null });
      try {
        const detail = await deps.getApiClient().getPlan(planId);
        set((state) => {
          const prevPlan = findPlanById(state.plansByWorkspace, state.planDetailsById, planId);
          const stabilizedPlan = stabilizeCleanedPlan(
            detail.plan,
            state.worktreeCleanedByPlanId,
            prevPlan,
          );
          const stabilizedDetail =
            state.worktreeCleanedByPlanId[planId] !== undefined &&
            detail.integrationWorktree !== null
              ? {
                  ...detail,
                  plan: stabilizedPlan,
                  integrationWorktree: {
                    ...detail.integrationWorktree,
                    status: 'cleaned' as const,
                    cleanedAt:
                      detail.integrationWorktree.cleanedAt ??
                      state.worktreeCleanedByPlanId[planId]!,
                  },
                }
              : { ...detail, plan: stabilizedPlan };
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [stabilizedPlan.workspaceId]: upsertPlan(
                state.plansByWorkspace[stabilizedPlan.workspaceId] ?? [],
                stabilizedPlan,
              ),
            },
            planDetailsById: {
              ...state.planDetailsById,
              [planId]: stabilizedDetail,
            },
            loadingPlanDetail: false,
          };
        });
        return detail;
      } catch (err) {
        set({
          loadingPlanDetail: false,
          error: err instanceof Error ? err.message : '加载执行计划详情失败。',
        });
        throw err;
      }
    },

    async approvePlan(planId, body) {
      set({ mutatingPlan: true, error: null });
      try {
        const res = await deps.getApiClient().approvePlan(planId, body);
        set((state) => {
          const prevDetail = state.planDetailsById[planId];
          const updatedDetail: PlanDetailResponse | undefined =
            prevDetail !== undefined
              ? {
                  ...prevDetail,
                  plan: res.plan,
                  integrationWorktree: res.integrationWorktree,
                }
              : undefined;
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [res.plan.workspaceId]: upsertPlan(
                state.plansByWorkspace[res.plan.workspaceId] ?? [],
                res.plan,
              ),
            },
            ...(updatedDetail !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [planId]: updatedDetail,
                  },
                }
              : {}),
            dirtyTreeConflictPlanId:
              state.dirtyTreeConflictPlanId === planId ? null : state.dirtyTreeConflictPlanId,
            mutatingPlan: false,
          };
        });
        return { ok: true, dirtyWorkingTree: false };
      } catch (err) {
        if (
          err instanceof ApiClientError &&
          err.status === 409 &&
          err.code === 'DIRTY_WORKING_TREE'
        ) {
          set({
            dirtyTreeConflictPlanId: planId,
            mutatingPlan: false,
            error: err.message,
          });
          return { ok: false, dirtyWorkingTree: true, error: err };
        }
        set({
          mutatingPlan: false,
          error: err instanceof Error ? err.message : '批准执行计划失败。',
        });
        throw err;
      }
    },

    async pausePlan(planId, body) {
      set({ mutatingPlan: true, error: null });
      try {
        const res = await deps.getApiClient().pausePlan(planId, body);
        set((state) => {
          const prev = state.planDetailsById[planId];
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [res.plan.workspaceId]: upsertPlan(
                state.plansByWorkspace[res.plan.workspaceId] ?? [],
                res.plan,
              ),
            },
            ...(prev !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [planId]: { ...prev, plan: res.plan, subtasks: res.subtasks },
                  },
                }
              : {}),
            mutatingPlan: false,
          };
        });
      } catch (err) {
        set({
          mutatingPlan: false,
          error: err instanceof Error ? err.message : '暂停执行计划失败。',
        });
        throw err;
      }
    },

    async resumePlan(planId, body) {
      set({ mutatingPlan: true, error: null });
      try {
        const res = await deps.getApiClient().resumePlan(planId, body);
        set((state) => {
          const prev = state.planDetailsById[planId];
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [res.plan.workspaceId]: upsertPlan(
                state.plansByWorkspace[res.plan.workspaceId] ?? [],
                res.plan,
              ),
            },
            ...(prev !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [planId]: { ...prev, plan: res.plan, subtasks: res.subtasks },
                  },
                }
              : {}),
            mutatingPlan: false,
          };
        });
      } catch (err) {
        set({
          mutatingPlan: false,
          error: err instanceof Error ? err.message : '继续执行计划失败。',
        });
        throw err;
      }
    },

    async cancelPlan(planId, body, receiptHint) {
      set({ mutatingPlan: true, error: null });
      const snapState = get();
      const snapDetail = snapState.planDetailsById[planId];
      const snapPlan = findPlanById(snapState.plansByWorkspace, snapState.planDetailsById, planId);
      const snapIntegrationBranch =
        receiptHint?.integrationBranch ??
        snapPlan?.integrationBranch ??
        snapDetail?.integrationWorktree?.branchName ??
        null;
      const snapTargetBranch =
        receiptHint?.targetBranch ??
        snapPlan?.targetBranch ??
        snapDetail?.integrationWorktree?.targetBranch ??
        null;
      const hadLiveWorktreeBeforeCancel =
        (snapPlan?.approvedAt ?? null) !== null ||
        (snapPlan?.integrationWorktreePath ?? null) !== null ||
        snapIntegrationBranch !== null ||
        (snapDetail?.integrationWorktree ?? null) !== null;
      try {
        const res = await deps.getApiClient().cancelPlan(planId, body);
        const ts = new Date().toISOString();
        const cleanedPaths = Array.isArray(res.cleanedWorktreePaths)
          ? res.cleanedWorktreePaths
          : [];
        const resSubtasks = Array.isArray(res.subtasks) ? res.subtasks : undefined;
        const cleanedSet = new Set(cleanedPaths);
        const cleanedAny = cleanedPaths.length > 0;
        const wasPreApproval = !hadLiveWorktreeBeforeCancel && !cleanedAny;
        set((state) => {
          const prev = state.planDetailsById[planId];
          const nextPlan: ExecutionPlan = {
            ...res.plan,
            integrationBranch: res.plan.integrationBranch ?? snapIntegrationBranch,
            integrationWorktreePath: cleanedAny ? null : res.plan.integrationWorktreePath,
          };
          const integrationCleaned =
            cleanedAny &&
            (prev?.integrationWorktree?.worktreePath === undefined ||
              cleanedSet.has(prev.integrationWorktree.worktreePath) ||
              res.plan.integrationWorktreePath === null);
          const nextReceipt: PlanDeliveryReceipt = {
            planId,
            kind: wasPreApproval ? 'cancelled_pre_approval' : 'dropped',
            targetBranch: nextPlan.targetBranch ?? snapTargetBranch,
            integrationBranch: nextPlan.integrationBranch,
            rawTotals: receiptHint?.rawTotals ?? null,
            plannedTotals: receiptHint?.plannedTotals ?? null,
            mergedCommit: null,
            skippedHunkCount: 0,
            retainedIntegrationWorktreePath: null,
            cleanedWorktreePaths: [...cleanedPaths],
            subtaskCount:
              receiptHint?.subtaskCount ?? prev?.subtasks.length ?? resSubtasks?.length ?? null,
            worktreeCleanedAt: cleanedAny ? ts : null,
          };
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [nextPlan.workspaceId]: upsertPlan(
                state.plansByWorkspace[nextPlan.workspaceId] ?? [],
                nextPlan,
              ),
            },
            ...(prev !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [planId]: {
                      ...prev,
                      plan: nextPlan,
                      subtasks: resSubtasks ?? prev.subtasks,
                      integrationWorktree:
                        prev.integrationWorktree !== null && integrationCleaned
                          ? {
                              ...prev.integrationWorktree,
                              status: 'cleaned' as const,
                              cleanedAt: prev.integrationWorktree.cleanedAt ?? ts,
                            }
                          : prev.integrationWorktree,
                      subtaskWorktrees: cleanedAny
                        ? prev.subtaskWorktrees.map((wt) =>
                            cleanedSet.has(wt.worktreePath)
                              ? { ...wt, status: 'cleaned' as const, cleanedAt: wt.cleanedAt ?? ts }
                              : wt,
                          )
                        : prev.subtaskWorktrees,
                    },
                  },
                }
              : {}),
            ...(integrationCleaned
              ? {
                  worktreeCleanedByPlanId: {
                    ...state.worktreeCleanedByPlanId,
                    [planId]: state.worktreeCleanedByPlanId[planId] ?? ts,
                  },
                }
              : {}),
            deliveryReceiptsByPlanId: {
              ...state.deliveryReceiptsByPlanId,
              [planId]: nextReceipt,
            },
            mutatingPlan: false,
          };
        });
        return res;
      } catch (err) {
        set({
          mutatingPlan: false,
          error: err instanceof Error ? err.message : '取消执行计划失败。',
        });
        throw err;
      }
    },

    async mergePlan(planId, body, receiptHint) {
      set({ mutatingPlan: true, error: null });
      const snapState = get();
      const snapDetail = snapState.planDetailsById[planId];
      const snapPlan = findPlanById(snapState.plansByWorkspace, snapState.planDetailsById, planId);
      const snapIntegrationBranch =
        receiptHint?.integrationBranch ??
        snapPlan?.integrationBranch ??
        snapDetail?.integrationWorktree?.branchName ??
        null;
      try {
        const res = await deps.getApiClient().mergePlan(planId, body);
        const ts = new Date().toISOString();
        const cleanedPaths = Array.isArray(res.cleanedWorktreePaths)
          ? res.cleanedWorktreePaths
          : [];
        const cleanedSet = new Set(cleanedPaths);
        const retainedPath = res.retainedIntegrationWorktreePath ?? null;
        const integrationCleaned =
          retainedPath === null &&
          (cleanedPaths.length > 0 || res.plan.integrationWorktreePath === null);
        set((state) => {
          const prev = state.planDetailsById[planId];
          const nextPlan: ExecutionPlan = {
            ...res.plan,
            integrationBranch: res.plan.integrationBranch ?? snapIntegrationBranch,
          };
          const nextReceipt: PlanDeliveryReceipt = {
            planId,
            kind: 'merged',
            targetBranch: res.targetBranch,
            integrationBranch: nextPlan.integrationBranch,
            rawTotals: receiptHint?.rawTotals ?? null,
            plannedTotals: receiptHint?.plannedTotals ?? null,
            mergedCommit: res.mergedCommit,
            skippedHunkCount: res.skippedHunkCount ?? 0,
            retainedIntegrationWorktreePath: retainedPath,
            cleanedWorktreePaths: [...cleanedPaths],
            subtaskCount: receiptHint?.subtaskCount ?? prev?.subtasks.length ?? null,
            worktreeCleanedAt: integrationCleaned ? ts : null,
          };
          return {
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [nextPlan.workspaceId]: upsertPlan(
                state.plansByWorkspace[nextPlan.workspaceId] ?? [],
                nextPlan,
              ),
            },
            ...(prev !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [planId]: {
                      ...prev,
                      plan: nextPlan,
                      integrationWorktree:
                        prev.integrationWorktree !== null && integrationCleaned
                          ? {
                              ...prev.integrationWorktree,
                              status: 'cleaned' as const,
                              cleanedAt: prev.integrationWorktree.cleanedAt ?? ts,
                            }
                          : prev.integrationWorktree,
                      subtaskWorktrees: prev.subtaskWorktrees.map((wt) =>
                        cleanedSet.has(wt.worktreePath)
                          ? { ...wt, status: 'cleaned' as const, cleanedAt: wt.cleanedAt ?? ts }
                          : wt,
                      ),
                    },
                  },
                }
              : {}),
            ...(integrationCleaned
              ? {
                  worktreeCleanedByPlanId: {
                    ...state.worktreeCleanedByPlanId,
                    [planId]: state.worktreeCleanedByPlanId[planId] ?? ts,
                  },
                }
              : retainedPath !== null && state.worktreeCleanedByPlanId[planId] !== undefined
                ? (() => {
                    const nextCleaned = { ...state.worktreeCleanedByPlanId };
                    delete nextCleaned[planId];
                    return { worktreeCleanedByPlanId: nextCleaned };
                  })()
                : {}),
            deliveryReceiptsByPlanId: {
              ...state.deliveryReceiptsByPlanId,
              [planId]: nextReceipt,
            },
            mutatingPlan: false,
          };
        });
        return res;
      } catch (err) {
        if (
          err instanceof ApiClientError &&
          err.status === 409 &&
          err.code === 'WORKTREE_CLEANED'
        ) {
          set((s) => ({
            ...markPlanWorktreeCleaned(s, planId),
            mutatingPlan: false,
            error: err.message,
          }));
          throw err;
        }
        set({
          mutatingPlan: false,
          error: err instanceof Error ? err.message : '合入执行计划失败。',
        });
        throw err;
      }
    },

    async createPlanPr(planId, body) {
      set({ mutatingPlan: true, error: null });
      try {
        const res = await deps.getApiClient().createPlanPr(planId, body);
        const shouldMarkCleaned =
          body?.cleanupWorktrees === true ||
          (res.plan.approvedAt !== null &&
            (res.plan.integrationWorktreePath === null || res.plan.integrationBranch === null));
        set((state) => {
          const prev = state.planDetailsById[planId];
          const normalizedPlan: ExecutionPlan = shouldMarkCleaned
            ? {
                ...res.plan,
                integrationWorktreePath: null,
                integrationBranch:
                  res.plan.integrationBranch ?? prev?.plan.integrationBranch ?? null,
              }
            : res.plan;
          const baseUpdate: PlanStoreExtendedSnapshot = {
            ...state,
            plansByWorkspace: {
              ...state.plansByWorkspace,
              [normalizedPlan.workspaceId]: upsertPlan(
                state.plansByWorkspace[normalizedPlan.workspaceId] ?? [],
                normalizedPlan,
              ),
            },
            ...(prev !== undefined
              ? {
                  planDetailsById: {
                    ...state.planDetailsById,
                    [planId]: { ...prev, plan: normalizedPlan },
                  },
                }
              : {}),
            mutatingPlan: false,
          };
          if (shouldMarkCleaned) {
            return {
              ...baseUpdate,
              ...markPlanWorktreeCleaned(baseUpdate, planId),
            };
          }
          return baseUpdate;
        });
        return res;
      } catch (err) {
        if (
          err instanceof ApiClientError &&
          err.status === 409 &&
          err.code === 'WORKTREE_CLEANED'
        ) {
          set((s) => ({
            ...markPlanWorktreeCleaned(s, planId),
            mutatingPlan: false,
            error: err.message,
          }));
          throw err;
        }
        set({
          mutatingPlan: false,
          error: err instanceof Error ? err.message : '创建 PR 失败。',
        });
        throw err;
      }
    },
  };
}
