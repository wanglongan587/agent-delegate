import type { ExecutionPlan } from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import { ApiClientError } from '../../../shared/api/api-client.js';
import {
  dedupeInFlightDiffRequest,
  isValidPlanDiffPayload,
  makeDiffInFlightKey,
} from '../../../shared/lib/diff-adapter.js';
import {
  findPlanById,
  isObjectRecord,
  isWorktreeCleanedState,
  makePlanDiffKey,
  markPlanWorktreeCleaned,
  reopenReadyToMergePlanLocally,
  stabilizeCleanedPlan,
  upsertPlan,
  upsertSubtask,
  upsertSubtaskRun,
  type PlanStore,
  type PlanStoreActions,
  type PlanStoreDeps,
  type PlanStoreExtendedSnapshot,
} from './plan-store-types.js';

type SetPlan = StoreApi<PlanStore>['setState'];
type GetPlan = StoreApi<PlanStore>['getState'];

export function createPlanSubtaskActions(
  set: SetPlan,
  get: GetPlan,
  deps: PlanStoreDeps,
): Pick<
  PlanStoreActions,
  | 'loadPlanDiff'
  | 'pauseSubtask'
  | 'continueSubtask'
  | 'clearSubtaskActionError'
  | 'reassignSubtask'
  | 'loadSubtaskDiff'
  | 'loadSubtaskLogs'
  | 'syncAfterWorkspaceApply'
  | 'resyncAfterReplayTruncated'
> {
  return {
    async loadPlanDiff(planId, query) {
      const state = get();
      const plan = findPlanById(state.plansByWorkspace, state.planDetailsById, planId);
      const detail = state.planDetailsById[planId];
      if (
        plan?.status === 'merged' ||
        plan?.status === 'cancelled' ||
        isWorktreeCleanedState(plan, detail, state.worktreeCleanedByPlanId)
      ) {
        return null;
      }
      const isStatOnly = query?.statOnly === true;
      const inFlightKey = makeDiffInFlightKey({
        workspaceId: plan?.workspaceId ?? '',
        scope: 'all_plan',
        planId,
        subtaskId: query?.subtaskId ?? null,
        granularity: isStatOnly ? 'stat' : 'full',
      });
      return dedupeInFlightDiffRequest(inFlightKey, async () => {
        try {
          const diff = await deps.getApiClient().getPlanDiff(planId, query);
          if (!isValidPlanDiffPayload(diff)) {
            throw new Error('计划对比返回了无效数据格式，请重试。');
          }
          const key = makePlanDiffKey(planId, query?.subtaskId);
          set((s) =>
            isStatOnly
              ? { planDiffStatsByKey: { ...s.planDiffStatsByKey, [key]: diff } }
              : { planDiffsByKey: { ...s.planDiffsByKey, [key]: diff } },
          );
          return diff;
        } catch (err) {
          if (
            err instanceof ApiClientError &&
            err.status === 409 &&
            err.code === 'WORKTREE_CLEANED'
          ) {
            set((s) => markPlanWorktreeCleaned(s, planId));
            return null;
          }
          throw err;
        }
      });
    },

    async pauseSubtask(subtaskId, body) {
      if (get().pendingSubtaskActionById[subtaskId] !== undefined) return;
      set((state) => ({
        pendingSubtaskActionById: { ...state.pendingSubtaskActionById, [subtaskId]: 'pause' },
        subtaskActionErrorById: { ...state.subtaskActionErrorById, [subtaskId]: null },
      }));
      try {
        const res = await deps.getApiClient().pauseSubtask(subtaskId, body);
        set((state) => {
          const prev = state.planDetailsById[res.subtask.planId];
          if (prev === undefined) return state;
          return {
            planDetailsById: {
              ...state.planDetailsById,
              [res.subtask.planId]: {
                ...prev,
                subtasks: upsertSubtask(prev.subtasks, res.subtask),
                runs: res.run !== null ? upsertSubtaskRun(prev.runs, res.run) : prev.runs,
              },
            },
          };
        });
      } catch (err) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : '暂停子任务失败，请重试。';
        set((state) => ({
          subtaskActionErrorById: { ...state.subtaskActionErrorById, [subtaskId]: msg },
        }));
        throw err;
      } finally {
        set((state) => {
          const next = { ...state.pendingSubtaskActionById };
          delete next[subtaskId];
          return { pendingSubtaskActionById: next };
        });
      }
    },

    async continueSubtask(subtaskId, body) {
      if (get().pendingSubtaskActionById[subtaskId] !== undefined) return;
      set((state) => ({
        pendingSubtaskActionById: { ...state.pendingSubtaskActionById, [subtaskId]: 'continue' },
        subtaskActionErrorById: { ...state.subtaskActionErrorById, [subtaskId]: null },
      }));
      try {
        const res = await deps.getApiClient().continueSubtask(subtaskId, body);
        set((state) => {
          const planId = res.subtask.planId;
          const reopened = reopenReadyToMergePlanLocally(
            state.plansByWorkspace,
            state.planDetailsById,
            planId,
          );
          const prev = reopened.planDetailsById[planId];
          if (prev === undefined) return reopened;
          return {
            ...reopened,
            planDetailsById: {
              ...reopened.planDetailsById,
              [planId]: {
                ...prev,
                subtasks: upsertSubtask(prev.subtasks, res.subtask),
                runs: res.run !== null ? upsertSubtaskRun(prev.runs, res.run) : prev.runs,
              },
            },
          };
        });
      } catch (err) {
        const msg =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : '续跑子任务失败，请重试。';
        set((state) => ({
          subtaskActionErrorById: { ...state.subtaskActionErrorById, [subtaskId]: msg },
        }));
        throw err;
      } finally {
        set((state) => {
          const next = { ...state.pendingSubtaskActionById };
          delete next[subtaskId];
          return { pendingSubtaskActionById: next };
        });
      }
    },

    clearSubtaskActionError(subtaskId) {
      set((state) => {
        if (!(subtaskId in state.subtaskActionErrorById)) return state;
        const next = { ...state.subtaskActionErrorById };
        delete next[subtaskId];
        return { subtaskActionErrorById: next };
      });
    },

    async reassignSubtask(subtaskId, body) {
      const res = await deps.getApiClient().reassignSubtask(subtaskId, body);
      set((state) => {
        const planId = res.subtask.planId;
        const reopened = reopenReadyToMergePlanLocally(
          state.plansByWorkspace,
          state.planDetailsById,
          planId,
        );
        const prev = reopened.planDetailsById[planId];
        if (prev === undefined) return reopened;
        return {
          ...reopened,
          planDetailsById: {
            ...reopened.planDetailsById,
            [planId]: {
              ...prev,
              subtasks: upsertSubtask(prev.subtasks, res.subtask),
              runs: res.run !== null ? upsertSubtaskRun(prev.runs, res.run) : prev.runs,
            },
          },
        };
      });
    },

    async loadSubtaskDiff(subtaskId, query) {
      const isStatOnly = query?.statOnly === true;
      const inFlightKey = makeDiffInFlightKey({
        workspaceId: '',
        scope: 'all_plan',
        subtaskId,
        granularity: isStatOnly ? 'stat' : 'full',
      });
      return dedupeInFlightDiffRequest(inFlightKey, async () => {
        const diff = await deps.getApiClient().getSubtaskDiff(subtaskId, query);
        if (!isValidPlanDiffPayload(diff)) {
          throw new Error('子任务变更返回了无效数据格式，请重试或返回计划总计。');
        }
        const key = makePlanDiffKey(diff.planId, subtaskId);
        set((state) =>
          isStatOnly
            ? { planDiffStatsByKey: { ...state.planDiffStatsByKey, [key]: diff } }
            : { planDiffsByKey: { ...state.planDiffsByKey, [key]: diff } },
        );
        return diff;
      });
    },

    async loadSubtaskLogs(subtaskId, query) {
      const logs = await deps.getApiClient().getSubtaskLogs(subtaskId, query);
      set((state) => ({
        subtaskLogsById: { ...state.subtaskLogsById, [subtaskId]: logs },
      }));
      return logs;
    },

    syncAfterWorkspaceApply(res, req) {
      if (!res.applied) return;
      if (
        res.mode !== 'merge_commit' &&
        res.mode !== 'squash' &&
        res.mode !== 'ff_only' &&
        res.mode !== 'create_pr'
      ) {
        return;
      }
      set((state) => {
        const wsPlans = state.plansByWorkspace[res.workspaceId] ?? [];
        const candidatePlanId = req?.planId ?? res.diff.activePlanId ?? null;
        if (candidatePlanId === null) return state;
        const existingPlan = findPlanById(
          state.plansByWorkspace,
          state.planDetailsById,
          candidatePlanId,
        );
        if (existingPlan === null || existingPlan.workspaceId !== res.workspaceId) return state;

        const nowIso = new Date().toISOString();
        const isMerge =
          res.mode === 'merge_commit' || res.mode === 'squash' || res.mode === 'ff_only';
        const nextPlan: ExecutionPlan = isMerge
          ? {
              ...existingPlan,
              status: res.diff.planStatus ?? 'merged',
              mergedAt: existingPlan.mergedAt ?? nowIso,
              updatedAt: nowIso,
            }
          : {
              ...existingPlan,
              ...(res.diff.planStatus ? { status: res.diff.planStatus } : {}),
              ...(res.prUrl !== undefined ? { prUrl: res.prUrl } : {}),
              ...(res.prNumber !== undefined ? { prNumber: res.prNumber } : {}),
              updatedAt: nowIso,
            };

        const prevDetail = state.planDetailsById[candidatePlanId];
        const nextState: PlanStoreExtendedSnapshot = {
          ...state,
          plansByWorkspace: {
            ...state.plansByWorkspace,
            [res.workspaceId]: upsertPlan(wsPlans, nextPlan),
          },
          ...(prevDetail !== undefined
            ? {
                planDetailsById: {
                  ...state.planDetailsById,
                  [candidatePlanId]: { ...prevDetail, plan: nextPlan },
                },
              }
            : {}),
        };

        const shouldClean =
          res.cleanedWorktreePaths.length > 0 || (isMerge && req?.cleanupWorktrees !== false);
        return shouldClean
          ? { ...nextState, ...markPlanWorktreeCleaned(nextState, candidatePlanId, nowIso) }
          : nextState;
      });
    },

    async resyncAfterReplayTruncated(workspaceId) {
      const api = deps.getApiClient();
      const state = get();
      const selectedPlan =
        state.selectedPlanId !== null
          ? findPlanById(state.plansByWorkspace, state.planDetailsById, state.selectedPlanId)
          : null;
      const targetWorkspaceId = workspaceId ?? selectedPlan?.workspaceId ?? null;

      const tasks: Array<Promise<unknown>> = [];
      if (targetWorkspaceId !== null) {
        tasks.push(
          api
            .listPlans(targetWorkspaceId)
            .then((res) => {
              if (Array.isArray(res?.plans)) {
                set((s) => {
                  const prevPlans = s.plansByWorkspace[targetWorkspaceId] ?? [];
                  const prevById = new Map(prevPlans.map((p) => [p.id, p]));
                  return {
                    plansByWorkspace: {
                      ...s.plansByWorkspace,
                      [targetWorkspaceId]: res.plans.map((p) =>
                        stabilizeCleanedPlan(
                          p,
                          s.worktreeCleanedByPlanId,
                          prevById.get(p.id) ?? null,
                        ),
                      ),
                    },
                  };
                });
              }
            })
            .catch(() => {}),
        );
      }

      const planIdsToRefresh = new Set<string>();
      if (state.selectedPlanId !== null) planIdsToRefresh.add(state.selectedPlanId);
      for (const [planId, detail] of Object.entries(state.planDetailsById)) {
        if (targetWorkspaceId === null || detail.plan.workspaceId === targetWorkspaceId) {
          planIdsToRefresh.add(planId);
        }
      }

      for (const planId of planIdsToRefresh) {
        tasks.push(
          api
            .getPlan(planId)
            .then((detail) => {
              if (isObjectRecord(detail) && isObjectRecord(detail.plan)) {
                set((s) => {
                  const prevPlan = findPlanById(s.plansByWorkspace, s.planDetailsById, planId);
                  const stabilizedPlan = stabilizeCleanedPlan(
                    detail.plan,
                    s.worktreeCleanedByPlanId,
                    prevPlan,
                  );
                  const stabilizedDetail =
                    s.worktreeCleanedByPlanId[planId] !== undefined &&
                    detail.integrationWorktree !== null
                      ? {
                          ...detail,
                          plan: stabilizedPlan,
                          integrationWorktree: {
                            ...detail.integrationWorktree,
                            status: 'cleaned' as const,
                            cleanedAt:
                              detail.integrationWorktree.cleanedAt ??
                              s.worktreeCleanedByPlanId[planId]!,
                          },
                        }
                      : { ...detail, plan: stabilizedPlan };
                  return {
                    plansByWorkspace: {
                      ...s.plansByWorkspace,
                      [stabilizedPlan.workspaceId]: upsertPlan(
                        s.plansByWorkspace[stabilizedPlan.workspaceId] ?? [],
                        stabilizedPlan,
                      ),
                    },
                    planDetailsById: {
                      ...s.planDetailsById,
                      [planId]: stabilizedDetail,
                    },
                  };
                });
              }
            })
            .catch(() => {}),
        );
      }

      await Promise.all(tasks);
    },
  };
}
