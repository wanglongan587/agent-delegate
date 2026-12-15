import type {
  ApprovePlanRequest,
  CancelPlanRequestInput,
  CancelPlanResponse,
  CanonicalAgentEvent,
  ContinueSubtaskRequest,
  CreatePlanPrRequestInput,
  CreatePlanPrResponse,
  EventEnvelope,
  ExecutionPlan,
  GetPlanDiffQueryInput,
  GetSubtaskDiffQueryInput,
  GetSubtaskLogsQueryInput,
  IntegrationWorktree,
  MergePlanRequestInput,
  MergePlanResponse,
  PausePlanRequestInput,
  PauseSubtaskRequest,
  PlanCreatedPayload,
  PlanDetailResponse,
  PlanDiffResponse,
  PlanMergedPayload,
  PlanPrCreatedPayload,
  PlanStatusChangedPayload,
  PlanUpdatedPayload,
  ReassignSubtaskRequestInput,
  ResumePlanRequest,
  Subtask,
  SubtaskLogsResponse,
  SubtaskReviewRecordedPayload,
  SubtaskRun,
  SubtaskRunFinishedPayload,
  SubtaskRunOutputPayload,
  SubtaskRunStartedPayload,
  SubtaskStatusChangedPayload,
  SubtaskWorktree,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
  WorktreeCleanedPayload,
  WorktreeIntegrationCreatedPayload,
  WorktreeMergeConflictPayload,
  WorktreeSubtaskCreatedPayload,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import { ApiClient, ApiClientError } from '../lib/api-client.js';
import {
  dedupeInFlightDiffRequest,
  isValidPlanDiffPayload,
  makeDiffInFlightKey,
} from '../lib/diff-adapter.js';
import {
  getSharedApiClient,
  registerDomainEventListener,
  registerReplayTruncatedListener,
  registerWorkspaceAppliedListener,
} from './app-store.js';
import type { ApprovePlanOutcome, PlanStoreSnapshot } from './types.js';

export type SubtaskActionKind = 'pause' | 'continue';

export interface PlanStoreExtendedSnapshot extends PlanStoreSnapshot {
  readonly planDiffStatsByKey: Readonly<Record<string, PlanDiffResponse>>;
  readonly pendingSubtaskActionById: Readonly<Record<string, SubtaskActionKind>>;
  readonly subtaskActionErrorById: Readonly<Record<string, string | null>>;
}

export interface PlanStoreActions {
  loadWorkspacePlans(workspaceId: string): Promise<readonly ExecutionPlan[]>;
  loadPlanDetail(planId: string): Promise<PlanDetailResponse>;
  selectPlan(planId: string | null): Promise<PlanDetailResponse | null>;
  selectSubtask(subtaskId: string | null): void;
  approvePlan(planId: string, body?: ApprovePlanRequest): Promise<ApprovePlanOutcome>;
  clearDirtyTreeConflict(): void;
  pausePlan(planId: string, body?: PausePlanRequestInput): Promise<void>;
  resumePlan(planId: string, body?: ResumePlanRequest): Promise<void>;
  cancelPlan(planId: string, body?: CancelPlanRequestInput): Promise<CancelPlanResponse>;
  loadPlanDiff(planId: string, query?: GetPlanDiffQueryInput): Promise<PlanDiffResponse | null>;
  mergePlan(planId: string, body?: MergePlanRequestInput): Promise<MergePlanResponse>;
  createPlanPr(planId: string, body?: CreatePlanPrRequestInput): Promise<CreatePlanPrResponse>;
  pauseSubtask(subtaskId: string, body?: PauseSubtaskRequest): Promise<void>;
  continueSubtask(subtaskId: string, body?: ContinueSubtaskRequest): Promise<void>;
  clearSubtaskActionError(subtaskId: string): void;
  reassignSubtask(subtaskId: string, body: ReassignSubtaskRequestInput): Promise<void>;
  loadSubtaskDiff(
    subtaskId: string,
    query?: GetSubtaskDiffQueryInput,
  ): Promise<PlanDiffResponse>;
  loadSubtaskLogs(
    subtaskId: string,
    query?: GetSubtaskLogsQueryInput,
  ): Promise<SubtaskLogsResponse>;
  syncAfterWorkspaceApply(res: WorkspaceApplyResponse, req?: WorkspaceApplyRequestInput): void;
  resyncAfterReplayTruncated(workspaceId: string | null): Promise<void>;
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

export type PlanStore = PlanStoreExtendedSnapshot & PlanStoreActions;

export interface PlanStoreDeps {
  getApiClient: () => ApiClient;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function upsertPlan(list: readonly ExecutionPlan[], plan: ExecutionPlan): readonly ExecutionPlan[] {
  const idx = list.findIndex((p) => p.id === plan.id);
  if (idx === -1) {
    return [...list, plan];
  }
  const next = [...list];
  next[idx] = plan;
  return next;
}

function upsertSubtask(list: readonly Subtask[], subtask: Subtask): Subtask[] {
  const idx = list.findIndex((s) => s.id === subtask.id);
  if (idx === -1) {
    return [...list, subtask];
  }
  const next = [...list];
  next[idx] = subtask;
  return next;
}

function upsertSubtaskRun(list: readonly SubtaskRun[], run: SubtaskRun): SubtaskRun[] {
  const idx = list.findIndex((r) => r.id === run.id);
  if (idx === -1) {
    return [...list, run];
  }
  const next = [...list];
  next[idx] = run;
  return next;
}

function upsertSubtaskWorktree(
  list: readonly SubtaskWorktree[],
  wt: SubtaskWorktree,
): SubtaskWorktree[] {
  const idx = list.findIndex((item) => item.subtaskId === wt.subtaskId);
  if (idx === -1) {
    return [...list, wt];
  }
  const next = [...list];
  next[idx] = wt;
  return next;
}

function findPlanById(
  plansByWorkspace: Readonly<Record<string, readonly ExecutionPlan[]>>,
  planDetailsById: Readonly<Record<string, PlanDetailResponse>>,
  planId: string,
): ExecutionPlan | null {
  const detail = planDetailsById[planId];
  if (detail !== undefined) {
    return detail.plan;
  }
  for (const plans of Object.values(plansByWorkspace)) {
    const found = plans.find((p) => p.id === planId);
    if (found !== undefined) {
      return found;
    }
  }
  return null;
}

function makePlanDiffKey(planId: string, subtaskId?: string): string {
  return subtaskId !== undefined ? `${planId}:${subtaskId}` : planId;
}

function isWorktreeCleanedState(
  plan: ExecutionPlan | null | undefined,
  detail: PlanDetailResponse | undefined,
): boolean {
  return (
    detail?.integrationWorktree?.status === 'cleaned' ||
    (plan !== null &&
      plan !== undefined &&
      plan.approvedAt !== null &&
      plan.baselineMode !== null &&
      (plan.integrationWorktreePath === null || plan.integrationBranch === null))
  );
}

function markPlanWorktreeCleaned(
  state: PlanStoreSnapshot,
  planId: string,
  cleanedAt?: string,
): Partial<PlanStoreSnapshot> {
  const ts = cleanedAt ?? new Date().toISOString();
  const prevDetail = state.planDetailsById[planId];
  const nextPlanDetailsById =
    prevDetail !== undefined
      ? {
          ...state.planDetailsById,
          [planId]: {
            ...prevDetail,
            plan: {
              ...prevDetail.plan,
              integrationWorktreePath: null,
              integrationBranch: null,
            },
            integrationWorktree:
              prevDetail.integrationWorktree !== null
                ? {
                    ...prevDetail.integrationWorktree,
                    status: 'cleaned' as const,
                    cleanedAt: prevDetail.integrationWorktree.cleanedAt ?? ts,
                  }
                : null,
            subtaskWorktrees: prevDetail.subtaskWorktrees.map((wt) =>
              wt.status === 'cleaned'
                ? wt
                : { ...wt, status: 'cleaned' as const, cleanedAt: wt.cleanedAt ?? ts },
            ),
          },
        }
      : state.planDetailsById;

  let nextPlansByWorkspace = state.plansByWorkspace;
  for (const [wsId, plans] of Object.entries(state.plansByWorkspace)) {
    if (plans.some((p) => p.id === planId)) {
      nextPlansByWorkspace = {
        ...nextPlansByWorkspace,
        [wsId]: plans.map((p) =>
          p.id === planId
            ? { ...p, integrationWorktreePath: null, integrationBranch: null }
            : p,
        ),
      };
    }
  }

  return {
    plansByWorkspace: nextPlansByWorkspace,
    planDetailsById: nextPlanDetailsById,
  };
}

function toInitialPlanSnapshot(): PlanStoreExtendedSnapshot {
  return {
    plansByWorkspace: {},
    selectedPlanId: null,
    planDetailsById: {},
    selectedSubtaskId: null,
    planDiffsByKey: {},
    planDiffStatsByKey: {},
    subtaskLogsById: {},
    liveSubtaskEventsByRunId: {},
    dirtyTreeConflictPlanId: null,
    mergeConflictsByPlanId: {},
    pendingSubtaskActionById: {},
    subtaskActionErrorById: {},
    loadingPlans: false,
    loadingPlanDetail: false,
    mutatingPlan: false,
    error: null,
  };
}

export function createPlanStore(deps: PlanStoreDeps) {
  return create<PlanStore>()((set, get) => ({
    ...toInitialPlanSnapshot(),

    async loadWorkspacePlans(workspaceId) {
      set({ loadingPlans: true, error: null });
      try {
        const res = await deps.getApiClient().listPlans(workspaceId);
        set((state) => ({
          plansByWorkspace: {
            ...state.plansByWorkspace,
            [workspaceId]: res.plans,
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
      set((state) => ({
        plansByWorkspace: {
          ...state.plansByWorkspace,
          [detail.plan.workspaceId]: upsertPlan(
            state.plansByWorkspace[detail.plan.workspaceId] ?? [],
            detail.plan,
          ),
        },
        planDetailsById: {
          ...state.planDetailsById,
          [planId]: detail,
        },
      }));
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
        set((state) => ({
          plansByWorkspace: {
            ...state.plansByWorkspace,
            [detail.plan.workspaceId]: upsertPlan(
              state.plansByWorkspace[detail.plan.workspaceId] ?? [],
              detail.plan,
            ),
          },
          planDetailsById: {
            ...state.planDetailsById,
            [planId]: detail,
          },
          loadingPlanDetail: false,
        }));
        return detail;
      } catch (err) {
        set({
          loadingPlanDetail: false,
          error: err instanceof Error ? err.message : '加载执行计划详情失败。',
        });
        throw err;
      }
    },

    selectSubtask(selectedSubtaskId) {
      set({ selectedSubtaskId });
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
        if (err instanceof ApiClientError && err.status === 409 && err.code === 'DIRTY_WORKING_TREE') {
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

    clearDirtyTreeConflict() {
      set({ dirtyTreeConflictPlanId: null });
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
        set({ mutatingPlan: false, error: err instanceof Error ? err.message : '暂停执行计划失败。' });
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
        set({ mutatingPlan: false, error: err instanceof Error ? err.message : '继续执行计划失败。' });
        throw err;
      }
    },

    async cancelPlan(planId, body) {
      set({ mutatingPlan: true, error: null });
      try {
        const res = await deps.getApiClient().cancelPlan(planId, body);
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
        return res;
      } catch (err) {
        set({ mutatingPlan: false, error: err instanceof Error ? err.message : '取消执行计划失败。' });
        throw err;
      }
    },

    async loadPlanDiff(planId, query) {
      const state = get();
      const plan = findPlanById(state.plansByWorkspace, state.planDetailsById, planId);
      const detail = state.planDetailsById[planId];
      if (
        plan?.status === 'merged' ||
        plan?.status === 'cancelled' ||
        isWorktreeCleanedState(plan, detail)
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
              ? {
                  planDiffStatsByKey: {
                    ...s.planDiffStatsByKey,
                    [key]: diff,
                  },
                }
              : {
                  planDiffsByKey: {
                    ...s.planDiffsByKey,
                    [key]: diff,
                  },
                },
          );
          return diff;
        } catch (err) {
          if (err instanceof ApiClientError && err.status === 409 && err.code === 'WORKTREE_CLEANED') {
            set((s) => markPlanWorktreeCleaned(s, planId));
            return null;
          }
          throw err;
        }
      });
    },

    async mergePlan(planId, body) {
      set({ mutatingPlan: true, error: null });
      try {
        const res = await deps.getApiClient().mergePlan(planId, body);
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
                    [planId]: { ...prev, plan: res.plan },
                  },
                }
              : {}),
            mutatingPlan: false,
          };
        });
        return res;
      } catch (err) {
        if (err instanceof ApiClientError && err.status === 409 && err.code === 'WORKTREE_CLEANED') {
          set((s) => ({
            ...markPlanWorktreeCleaned(s, planId),
            mutatingPlan: false,
            error: err.message,
          }));
          throw err;
        }
        set({ mutatingPlan: false, error: err instanceof Error ? err.message : '合入执行计划失败。' });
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
            ? { ...res.plan, integrationWorktreePath: null, integrationBranch: null }
            : res.plan;
          const baseUpdate: PlanStoreSnapshot = {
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
        if (err instanceof ApiClientError && err.status === 409 && err.code === 'WORKTREE_CLEANED') {
          set((s) => ({
            ...markPlanWorktreeCleaned(s, planId),
            mutatingPlan: false,
            error: err.message,
          }));
          throw err;
        }
        set({ mutatingPlan: false, error: err instanceof Error ? err.message : '创建 PR 失败。' });
        throw err;
      }
    },

    async pauseSubtask(subtaskId, body) {
      if (get().pendingSubtaskActionById[subtaskId] !== undefined) {
        return;
      }
      set((state) => ({
        pendingSubtaskActionById: {
          ...state.pendingSubtaskActionById,
          [subtaskId]: 'pause',
        },
        subtaskActionErrorById: {
          ...state.subtaskActionErrorById,
          [subtaskId]: null,
        },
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
          subtaskActionErrorById: {
            ...state.subtaskActionErrorById,
            [subtaskId]: msg,
          },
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
      if (get().pendingSubtaskActionById[subtaskId] !== undefined) {
        return;
      }
      set((state) => ({
        pendingSubtaskActionById: {
          ...state.pendingSubtaskActionById,
          [subtaskId]: 'continue',
        },
        subtaskActionErrorById: {
          ...state.subtaskActionErrorById,
          [subtaskId]: null,
        },
      }));
      try {
        const res = await deps.getApiClient().continueSubtask(subtaskId, body);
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
            : '续跑子任务失败，请重试。';
        set((state) => ({
          subtaskActionErrorById: {
            ...state.subtaskActionErrorById,
            [subtaskId]: msg,
          },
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
        if (!(subtaskId in state.subtaskActionErrorById)) {
          return state;
        }
        const next = { ...state.subtaskActionErrorById };
        delete next[subtaskId];
        return { subtaskActionErrorById: next };
      });
    },

    async reassignSubtask(subtaskId, body) {
      const res = await deps.getApiClient().reassignSubtask(subtaskId, body);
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
            ? {
                planDiffStatsByKey: {
                  ...state.planDiffStatsByKey,
                  [key]: diff,
                },
              }
            : {
                planDiffsByKey: {
                  ...state.planDiffsByKey,
                  [key]: diff,
                },
              },
        );
        return diff;
      });
    },

    async loadSubtaskLogs(subtaskId, query) {
      const logs = await deps.getApiClient().getSubtaskLogs(subtaskId, query);
      set((state) => ({
        subtaskLogsById: {
          ...state.subtaskLogsById,
          [subtaskId]: logs,
        },
      }));
      return logs;
    },

    syncAfterWorkspaceApply(res, req) {
      if (!res.applied) {
        return;
      }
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
        const candidatePlanId =
          req?.planId ??
          res.diff.activePlanId ??
          (state.selectedPlanId !== null && wsPlans.some((p) => p.id === state.selectedPlanId)
            ? state.selectedPlanId
            : null) ??
          wsPlans.find((p) => p.status === 'ready_to_merge')?.id ??
          null;
        if (candidatePlanId === null) {
          return state;
        }
        const existingPlan = findPlanById(
          state.plansByWorkspace,
          state.planDetailsById,
          candidatePlanId,
        );
        if (existingPlan === null || existingPlan.workspaceId !== res.workspaceId) {
          return state;
        }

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
        const nextState: PlanStoreSnapshot = {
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
        if (shouldClean) {
          return {
            ...nextState,
            ...markPlanWorktreeCleaned(nextState, candidatePlanId, nowIso),
          };
        }
        return nextState;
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
                set((s) => ({
                  plansByWorkspace: {
                    ...s.plansByWorkspace,
                    [targetWorkspaceId]: res.plans,
                  },
                }));
              }
            })
            .catch(() => {}),
        );
      }

      const planIdsToRefresh = new Set<string>();
      if (state.selectedPlanId !== null) {
        planIdsToRefresh.add(state.selectedPlanId);
      }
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
                set((s) => ({
                  plansByWorkspace: {
                    ...s.plansByWorkspace,
                    [detail.plan.workspaceId]: upsertPlan(
                      s.plansByWorkspace[detail.plan.workspaceId] ?? [],
                      detail.plan,
                    ),
                  },
                  planDetailsById: {
                    ...s.planDetailsById,
                    [planId]: detail,
                  },
                }));
              }
            })
            .catch(() => {}),
        );
      }

      await Promise.all(tasks);
    },

    handleDomainEvent(event) {
      const payload = event.payload;
      switch (event.event_type) {
        case 'plan.created': {
          if (isObjectRecord(payload) && isObjectRecord(payload['plan'])) {
            const created = payload as PlanCreatedPayload;
            set((state) => ({
              plansByWorkspace: {
                ...state.plansByWorkspace,
                [created.plan.workspaceId]: upsertPlan(
                  state.plansByWorkspace[created.plan.workspaceId] ?? [],
                  created.plan,
                ),
              },
              planDetailsById: {
                ...state.planDetailsById,
                [created.plan.id]: {
                  plan: created.plan,
                  subtasks: created.subtasks,
                  runs: state.planDetailsById[created.plan.id]?.runs ?? [],
                  integrationWorktree:
                    state.planDetailsById[created.plan.id]?.integrationWorktree ?? null,
                  subtaskWorktrees: state.planDetailsById[created.plan.id]?.subtaskWorktrees ?? [],
                },
              },
              selectedPlanId: state.selectedPlanId ?? created.plan.id,
            }));
          }
          break;
        }
        case 'plan.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['plan'])) {
            const updated = payload as PlanUpdatedPayload;
            const plan = updated.plan;
            set((state) => ({
              plansByWorkspace: {
                ...state.plansByWorkspace,
                [plan.workspaceId]: upsertPlan(
                  state.plansByWorkspace[plan.workspaceId] ?? [],
                  plan,
                ),
              },
            }));
            if (get().planDetailsById[plan.id] !== undefined) {
              void get().selectPlan(plan.id).catch(() => {
                // Keep previous detail if background refresh fails transiently.
              });
            }
          }
          break;
        }
        case 'plan.status_changed': {
          if (
            isObjectRecord(payload) &&
            typeof payload['planId'] === 'string' &&
            typeof payload['workspaceId'] === 'string'
          ) {
            const changed = payload as PlanStatusChangedPayload;
            set((state) => {
              const wsPlans = (state.plansByWorkspace[changed.workspaceId] ?? []).map((p) =>
                p.id === changed.planId ? { ...p, status: changed.status } : p,
              );
              const prevDetail = state.planDetailsById[changed.planId];
              return {
                plansByWorkspace: {
                  ...state.plansByWorkspace,
                  [changed.workspaceId]: wsPlans,
                },
                ...(prevDetail !== undefined
                  ? {
                      planDetailsById: {
                        ...state.planDetailsById,
                        [changed.planId]: {
                          ...prevDetail,
                          plan: { ...prevDetail.plan, status: changed.status },
                        },
                      },
                    }
                  : {}),
              };
            });
          }
          break;
        }
        case 'plan.merged': {
          if (isObjectRecord(payload) && isObjectRecord(payload['plan'])) {
            const merged = payload as PlanMergedPayload;
            set((state) => {
              const prevDetail = state.planDetailsById[merged.plan.id];
              return {
                plansByWorkspace: {
                  ...state.plansByWorkspace,
                  [merged.plan.workspaceId]: upsertPlan(
                    state.plansByWorkspace[merged.plan.workspaceId] ?? [],
                    merged.plan,
                  ),
                },
                ...(prevDetail !== undefined
                  ? {
                      planDetailsById: {
                        ...state.planDetailsById,
                        [merged.plan.id]: { ...prevDetail, plan: merged.plan },
                      },
                    }
                  : {}),
              };
            });
          }
          break;
        }
        case 'plan.pr_created': {
          if (
            isObjectRecord(payload) &&
            typeof payload['planId'] === 'string' &&
            typeof payload['workspaceId'] === 'string'
          ) {
            const prCreated = payload as PlanPrCreatedPayload;
            set((state) => {
              const existingPlan = findPlanById(
                state.plansByWorkspace,
                state.planDetailsById,
                prCreated.planId,
              );
              if (existingPlan === null) {
                return state;
              }
              const nextPlan: ExecutionPlan = {
                ...existingPlan,
                prUrl: prCreated.prUrl,
                prNumber: prCreated.prNumber,
                updatedAt: event.created_at,
              };
              const prevDetail = state.planDetailsById[prCreated.planId];
              return {
                plansByWorkspace: {
                  ...state.plansByWorkspace,
                  [prCreated.workspaceId]: upsertPlan(
                    state.plansByWorkspace[prCreated.workspaceId] ?? [],
                    nextPlan,
                  ),
                },
                ...(prevDetail !== undefined
                  ? {
                      planDetailsById: {
                        ...state.planDetailsById,
                        [prCreated.planId]: { ...prevDetail, plan: nextPlan },
                      },
                    }
                  : {}),
              };
            });
          }
          break;
        }
        case 'subtask.status_changed':
        case 'subtask.review_recorded': {
          if (
            isObjectRecord(payload) &&
            typeof payload['planId'] === 'string' &&
            isObjectRecord(payload['subtask'])
          ) {
            const typed = payload as SubtaskStatusChangedPayload | SubtaskReviewRecordedPayload;
            set((state) => {
              const prev = state.planDetailsById[typed.planId];
              if (prev === undefined) return state;
              return {
                planDetailsById: {
                  ...state.planDetailsById,
                  [typed.planId]: {
                    ...prev,
                    subtasks: upsertSubtask(prev.subtasks, typed.subtask),
                  },
                },
              };
            });
          }
          break;
        }
        case 'subtask_run.started':
        case 'subtask_run.finished': {
          if (
            isObjectRecord(payload) &&
            typeof payload['planId'] === 'string' &&
            isObjectRecord(payload['run'])
          ) {
            const typed = payload as SubtaskRunStartedPayload | SubtaskRunFinishedPayload;
            set((state) => {
              const prev = state.planDetailsById[typed.planId];
              if (prev === undefined) return state;
              return {
                planDetailsById: {
                  ...state.planDetailsById,
                  [typed.planId]: {
                    ...prev,
                    runs: upsertSubtaskRun(prev.runs, typed.run),
                  },
                },
              };
            });
          }
          break;
        }
        case 'subtask_run.output': {
          if (
            isObjectRecord(payload) &&
            typeof payload['runId'] === 'string' &&
            isObjectRecord(payload['event'])
          ) {
            const typed = payload as SubtaskRunOutputPayload;
            set((state) => {
              const prevEvents = state.liveSubtaskEventsByRunId[typed.runId] ?? [];
              return {
                liveSubtaskEventsByRunId: {
                  ...state.liveSubtaskEventsByRunId,
                  [typed.runId]: [...prevEvents.slice(-199), typed.event],
                },
              };
            });
          }
          break;
        }
        case 'worktree.integration_created': {
          if (isObjectRecord(payload) && isObjectRecord(payload['integrationWorktree'])) {
            const typed = payload as WorktreeIntegrationCreatedPayload;
            const wt: IntegrationWorktree = typed.integrationWorktree;
            set((state) => {
              const prev = state.planDetailsById[wt.planId];
              if (prev === undefined) return state;
              return {
                planDetailsById: {
                  ...state.planDetailsById,
                  [wt.planId]: { ...prev, integrationWorktree: wt },
                },
              };
            });
          }
          break;
        }
        case 'worktree.subtask_created': {
          if (isObjectRecord(payload) && isObjectRecord(payload['subtaskWorktree'])) {
            const typed = payload as WorktreeSubtaskCreatedPayload;
            const wt: SubtaskWorktree = typed.subtaskWorktree;
            set((state) => {
              const prev = state.planDetailsById[wt.planId];
              if (prev === undefined) return state;
              return {
                planDetailsById: {
                  ...state.planDetailsById,
                  [wt.planId]: {
                    ...prev,
                    subtaskWorktrees: upsertSubtaskWorktree(prev.subtaskWorktrees, wt),
                  },
                },
              };
            });
          }
          break;
        }
        case 'worktree.merge_conflict': {
          if (isObjectRecord(payload) && typeof payload['planId'] === 'string') {
            const typed = payload as WorktreeMergeConflictPayload;
            set((state) => {
              const existing = state.mergeConflictsByPlanId[typed.planId] ?? [];
              return {
                mergeConflictsByPlanId: {
                  ...state.mergeConflictsByPlanId,
                  [typed.planId]: [...existing, typed],
                },
              };
            });
          }
          break;
        }
        case 'worktree.cleaned': {
          if (isObjectRecord(payload) && typeof payload['planId'] === 'string') {
            const typed = payload as WorktreeCleanedPayload;
            set((state) => {
              const prev = state.planDetailsById[typed.planId];
              if (prev === undefined) return state;
              if (typed.subtaskId === null) {
                return markPlanWorktreeCleaned(state, typed.planId, event.created_at);
              }
              return {
                planDetailsById: {
                  ...state.planDetailsById,
                  [typed.planId]: {
                    ...prev,
                    subtaskWorktrees: prev.subtaskWorktrees.map((wt) =>
                      wt.subtaskId === typed.subtaskId
                        ? { ...wt, status: 'cleaned', cleanedAt: wt.cleanedAt ?? event.created_at }
                        : wt,
                    ),
                  },
                },
              };
            });
          }
          break;
        }
        default:
          break;
      }
    },

    reset() {
      set(toInitialPlanSnapshot());
    },
  }));
}

export const usePlanStore = createPlanStore({
  getApiClient: getSharedApiClient,
});

registerDomainEventListener((event) => {
  usePlanStore.getState().handleDomainEvent(event);
});

registerWorkspaceAppliedListener((res, req) => {
  usePlanStore.getState().syncAfterWorkspaceApply(res, req);
});

registerReplayTruncatedListener((workspaceId) =>
  usePlanStore.getState().resyncAfterReplayTruncated(workspaceId),
);
