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
} from '@agent-delegate/contracts';
import { create } from 'zustand';
import { ApiClient, ApiClientError } from '../shared/api/api-client.js';
import {
  dedupeInFlightDiffRequest,
  isValidPlanDiffPayload,
  makeDiffInFlightKey,
} from '../shared/lib/diff-adapter.js';
import {
  getSharedApiClient,
  registerDomainEventListener,
  registerReplayTruncatedListener,
  registerWorkspaceAppliedListener,
} from '../shared/state/app-store.js';
import type { ApprovePlanOutcome, PlanStoreSnapshot } from '../shared/state/types.js';

export type SubtaskActionKind = 'pause' | 'continue';

export interface PlanDeliveryReceipt {
  readonly planId: string;
  readonly kind: 'merged' | 'dropped' | 'cancelled_pre_approval';
  readonly targetBranch: string | null;
  readonly integrationBranch: string | null;
  readonly rawTotals: { readonly add: number; readonly del: number } | null;
  readonly plannedTotals: {
    readonly add: number;
    readonly del: number;
    readonly accepted: number;
    readonly rejected: number;
  } | null;
  readonly mergedCommit: string | null;
  readonly skippedHunkCount: number;
  readonly retainedIntegrationWorktreePath: string | null;
  readonly cleanedWorktreePaths: readonly string[] | null;
  readonly subtaskCount: number | null;
  readonly worktreeCleanedAt: string | null;
}

export interface PlanExecutionReceiptHint {
  readonly targetBranch?: string | null;
  readonly integrationBranch?: string | null;
  readonly rawTotals?: { readonly add: number; readonly del: number } | null;
  readonly plannedTotals?: {
    readonly add: number;
    readonly del: number;
    readonly accepted: number;
    readonly rejected: number;
  } | null;
  readonly subtaskCount?: number | null;
}

export interface PlanStoreExtendedSnapshot extends PlanStoreSnapshot {
  readonly planDiffStatsByKey: Readonly<Record<string, PlanDiffResponse>>;
  readonly pendingSubtaskActionById: Readonly<Record<string, SubtaskActionKind>>;
  readonly subtaskActionErrorById: Readonly<Record<string, string | null>>;
  readonly worktreeCleanedByPlanId: Readonly<Record<string, string>>;
  readonly deliveryReceiptsByPlanId: Readonly<Record<string, PlanDeliveryReceipt>>;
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
  cancelPlan(
    planId: string,
    body?: CancelPlanRequestInput,
    receiptHint?: PlanExecutionReceiptHint,
  ): Promise<CancelPlanResponse>;
  loadPlanDiff(planId: string, query?: GetPlanDiffQueryInput): Promise<PlanDiffResponse | null>;
  mergePlan(
    planId: string,
    body?: MergePlanRequestInput,
    receiptHint?: PlanExecutionReceiptHint,
  ): Promise<MergePlanResponse>;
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

/**
 * 交付态（ready_to_merge）下成功继续/改派子任务时，daemon 会把计划重新打开为 running
 * 并广播 plan.status_changed / plan.updated。这里先做一次本地状态收敛，
 * 避免 WS 事件到达前交付卡仍停留在「待你验收」态。
 */
function reopenReadyToMergePlanLocally(
  plansByWorkspace: Readonly<Record<string, readonly ExecutionPlan[]>>,
  planDetailsById: Readonly<Record<string, PlanDetailResponse>>,
  planId: string,
): {
  readonly plansByWorkspace: Readonly<Record<string, readonly ExecutionPlan[]>>;
  readonly planDetailsById: Readonly<Record<string, PlanDetailResponse>>;
} {
  const detail = planDetailsById[planId];
  const plansEntry = Object.entries(plansByWorkspace).find(([, list]) =>
    list.some((p) => p.id === planId),
  );
  const existingPlan = detail?.plan ?? plansEntry?.[1].find((p) => p.id === planId);
  if (existingPlan === undefined || existingPlan.status !== 'ready_to_merge') {
    return { plansByWorkspace, planDetailsById };
  }
  const reopened: ExecutionPlan = {
    ...existingPlan,
    status: 'running',
    deliverySummary: null,
    verificationNotes: null,
  };
  return {
    plansByWorkspace: {
      ...plansByWorkspace,
      [reopened.workspaceId]: upsertPlan(plansByWorkspace[reopened.workspaceId] ?? [], reopened),
    },
    planDetailsById:
      detail !== undefined
        ? { ...planDetailsById, [planId]: { ...detail, plan: reopened } }
        : planDetailsById,
  };
}

function makePlanDiffKey(planId: string, subtaskId?: string): string {
  return subtaskId !== undefined ? `${planId}:${subtaskId}` : planId;
}

function isWorktreeCleanedState(
  plan: ExecutionPlan | null | undefined,
  detail: PlanDetailResponse | undefined,
  worktreeCleanedByPlanId?: Readonly<Record<string, string>>,
): boolean {
  return (
    (plan !== null && plan !== undefined && worktreeCleanedByPlanId?.[plan.id] !== undefined) ||
    detail?.integrationWorktree?.status === 'cleaned' ||
    (plan !== null &&
      plan !== undefined &&
      plan.approvedAt !== null &&
      plan.baselineMode !== null &&
      (plan.integrationWorktreePath === null || plan.integrationBranch === null))
  );
}

function stabilizeCleanedPlan(
  plan: ExecutionPlan,
  cleanedByPlanId: Readonly<Record<string, string>>,
  prevPlan?: ExecutionPlan | null,
): ExecutionPlan {
  const preservedBranch = plan.integrationBranch ?? prevPlan?.integrationBranch ?? null;
  if (cleanedByPlanId[plan.id] !== undefined) {
    return {
      ...plan,
      integrationWorktreePath: null,
      integrationBranch: preservedBranch,
    };
  }
  return preservedBranch !== plan.integrationBranch
    ? { ...plan, integrationBranch: preservedBranch }
    : plan;
}

function markPlanWorktreeCleaned(
  state: Pick<
    PlanStoreExtendedSnapshot,
    'plansByWorkspace' | 'planDetailsById' | 'worktreeCleanedByPlanId' | 'deliveryReceiptsByPlanId'
  >,
  planId: string,
  cleanedAt?: string,
): Partial<PlanStoreExtendedSnapshot> {
  const ts = cleanedAt ?? new Date().toISOString();
  const prevDetail = state.planDetailsById[planId];
  const existingPlan = findPlanById(state.plansByWorkspace, state.planDetailsById, planId);
  const prevReceipt = state.deliveryReceiptsByPlanId[planId];
  const preservedIntegrationBranch =
    prevDetail?.plan.integrationBranch ??
    existingPlan?.integrationBranch ??
    prevReceipt?.integrationBranch ??
    prevDetail?.integrationWorktree?.branchName ??
    null;
  const preservedTargetBranch =
    prevDetail?.plan.targetBranch ??
    existingPlan?.targetBranch ??
    prevReceipt?.targetBranch ??
    prevDetail?.integrationWorktree?.targetBranch ??
    null;

  const nextPlanDetailsById =
    prevDetail !== undefined
      ? {
          ...state.planDetailsById,
          [planId]: {
            ...prevDetail,
            plan: {
              ...prevDetail.plan,
              integrationWorktreePath: null,
              integrationBranch: preservedIntegrationBranch,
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
            ? {
                ...p,
                integrationWorktreePath: null,
                integrationBranch: p.integrationBranch ?? preservedIntegrationBranch,
              }
            : p,
        ),
      };
    }
  }

  const nextReceipt: PlanDeliveryReceipt | undefined =
    prevReceipt !== undefined
      ? {
          ...prevReceipt,
          targetBranch: prevReceipt.targetBranch ?? preservedTargetBranch,
          integrationBranch: prevReceipt.integrationBranch ?? preservedIntegrationBranch,
          worktreeCleanedAt: prevReceipt.worktreeCleanedAt ?? ts,
        }
      : existingPlan?.status === 'merged' || existingPlan?.status === 'cancelled'
        ? {
            planId,
            kind:
              existingPlan.status === 'merged'
                ? 'merged'
                : existingPlan.approvedAt === null && preservedIntegrationBranch === null
                  ? 'cancelled_pre_approval'
                  : 'dropped',
            targetBranch: preservedTargetBranch,
            integrationBranch: preservedIntegrationBranch,
            rawTotals: null,
            plannedTotals: null,
            mergedCommit: null,
            skippedHunkCount: 0,
            retainedIntegrationWorktreePath: null,
            cleanedWorktreePaths: null,
            subtaskCount: prevDetail?.subtasks.length ?? null,
            worktreeCleanedAt: ts,
          }
        : undefined;

  return {
    plansByWorkspace: nextPlansByWorkspace,
    planDetailsById: nextPlanDetailsById,
    worktreeCleanedByPlanId: {
      ...state.worktreeCleanedByPlanId,
      [planId]: state.worktreeCleanedByPlanId[planId] ?? ts,
    },
    ...(nextReceipt !== undefined
      ? {
          deliveryReceiptsByPlanId: {
            ...state.deliveryReceiptsByPlanId,
            [planId]: nextReceipt,
          },
        }
      : {}),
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
    worktreeCleanedByPlanId: {},
    deliveryReceiptsByPlanId: {},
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
            state.worktreeCleanedByPlanId[planId] !== undefined && detail.integrationWorktree !== null
              ? {
                  ...detail,
                  plan: stabilizedPlan,
                  integrationWorktree: {
                    ...detail.integrationWorktree,
                    status: 'cleaned' as const,
                    cleanedAt:
                      detail.integrationWorktree.cleanedAt ?? state.worktreeCleanedByPlanId[planId]!,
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
        const cleanedPaths = Array.isArray(res.cleanedWorktreePaths) ? res.cleanedWorktreePaths : [];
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
        const cleanedPaths = Array.isArray(res.cleanedWorktreePaths) ? res.cleanedWorktreePaths : [];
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
            ? {
                ...res.plan,
                integrationWorktreePath: null,
                integrationBranch: res.plan.integrationBranch ?? prev?.plan.integrationBranch ?? null,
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
        // H3: Never fall back to selectedPlanId or an arbitrary ready_to_merge plan on standalone worktree apply.
        const candidatePlanId = req?.planId ?? res.diff.activePlanId ?? null;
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
                set((s) => {
                  const prevPlans = s.plansByWorkspace[targetWorkspaceId] ?? [];
                  const prevById = new Map(prevPlans.map((p) => [p.id, p]));
                  return {
                    plansByWorkspace: {
                      ...s.plansByWorkspace,
                      [targetWorkspaceId]: res.plans.map((p) =>
                        stabilizeCleanedPlan(p, s.worktreeCleanedByPlanId, prevById.get(p.id) ?? null),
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
                set((s) => {
                  const prevPlan = findPlanById(s.plansByWorkspace, s.planDetailsById, planId);
                  const stabilizedPlan = stabilizeCleanedPlan(
                    detail.plan,
                    s.worktreeCleanedByPlanId,
                    prevPlan,
                  );
                  const stabilizedDetail =
                    s.worktreeCleanedByPlanId[planId] !== undefined && detail.integrationWorktree !== null
                      ? {
                          ...detail,
                          plan: stabilizedPlan,
                          integrationWorktree: {
                            ...detail.integrationWorktree,
                            status: 'cleaned' as const,
                            cleanedAt:
                              detail.integrationWorktree.cleanedAt ?? s.worktreeCleanedByPlanId[planId]!,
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
            set((state) => {
              const prevPlan = findPlanById(state.plansByWorkspace, state.planDetailsById, plan.id);
              const stabilizedPlan = stabilizeCleanedPlan(
                plan,
                state.worktreeCleanedByPlanId,
                prevPlan,
              );
              return {
                plansByWorkspace: {
                  ...state.plansByWorkspace,
                  [stabilizedPlan.workspaceId]: upsertPlan(
                    state.plansByWorkspace[stabilizedPlan.workspaceId] ?? [],
                    stabilizedPlan,
                  ),
                },
              };
            });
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
              const prevReceipt = state.deliveryReceiptsByPlanId[merged.plan.id];
              const nextPlan = stabilizeCleanedPlan(
                merged.plan,
                state.worktreeCleanedByPlanId,
                prevDetail?.plan,
              );
              const nextReceipt: PlanDeliveryReceipt = {
                planId: nextPlan.id,
                kind: 'merged',
                targetBranch: merged.targetBranch ?? prevReceipt?.targetBranch ?? nextPlan.targetBranch,
                integrationBranch: nextPlan.integrationBranch ?? prevReceipt?.integrationBranch ?? null,
                rawTotals: prevReceipt?.rawTotals ?? null,
                plannedTotals: prevReceipt?.plannedTotals ?? null,
                mergedCommit: merged.mergedCommit ?? prevReceipt?.mergedCommit ?? null,
                skippedHunkCount: prevReceipt?.skippedHunkCount ?? 0,
                retainedIntegrationWorktreePath: prevReceipt?.retainedIntegrationWorktreePath ?? null,
                cleanedWorktreePaths: prevReceipt?.cleanedWorktreePaths ?? null,
                subtaskCount: prevReceipt?.subtaskCount ?? prevDetail?.subtasks.length ?? null,
                worktreeCleanedAt: prevReceipt?.worktreeCleanedAt ?? state.worktreeCleanedByPlanId[nextPlan.id] ?? null,
              };
              return {
                plansByWorkspace: {
                  ...state.plansByWorkspace,
                  [nextPlan.workspaceId]: upsertPlan(
                    state.plansByWorkspace[nextPlan.workspaceId] ?? [],
                    nextPlan,
                  ),
                },
                ...(prevDetail !== undefined
                  ? {
                      planDetailsById: {
                        ...state.planDetailsById,
                        [nextPlan.id]: { ...prevDetail, plan: nextPlan },
                      },
                    }
                  : {}),
                deliveryReceiptsByPlanId: {
                  ...state.deliveryReceiptsByPlanId,
                  [nextPlan.id]: nextReceipt,
                },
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
              if (state.worktreeCleanedByPlanId[wt.planId] !== undefined) {
                return state;
              }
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
            const cleanedPath =
              typeof typed.worktreePath === 'string' && typed.worktreePath.length > 0
                ? typed.worktreePath
                : null;
            set((state) => {
              if (typed.subtaskId === null) {
                const existingPlan = findPlanById(
                  state.plansByWorkspace,
                  state.planDetailsById,
                  typed.planId,
                );
                const prevReceipt = state.deliveryReceiptsByPlanId[typed.planId];
                const prevDetail = state.planDetailsById[typed.planId];
                const knownIntPath =
                  prevReceipt?.retainedIntegrationWorktreePath ??
                  existingPlan?.integrationWorktreePath ??
                  prevDetail?.integrationWorktree?.worktreePath ??
                  null;
                const isForeignSubtaskCleanup =
                  (prevReceipt?.retainedIntegrationWorktreePath != null &&
                    cleanedPath !== prevReceipt.retainedIntegrationWorktreePath) ||
                  (knownIntPath !== null &&
                    cleanedPath !== null &&
                    cleanedPath !== knownIntPath);
                if (isForeignSubtaskCleanup) {
                  if (prevDetail === undefined || cleanedPath === null) {
                    return state;
                  }
                  return {
                    planDetailsById: {
                      ...state.planDetailsById,
                      [typed.planId]: {
                        ...prevDetail,
                        subtaskWorktrees: prevDetail.subtaskWorktrees.map((wt) =>
                          wt.worktreePath === cleanedPath
                            ? { ...wt, status: 'cleaned' as const, cleanedAt: wt.cleanedAt ?? event.created_at }
                            : wt,
                        ),
                      },
                    },
                  };
                }
                return markPlanWorktreeCleaned(state, typed.planId, event.created_at);
              }
              const prev = state.planDetailsById[typed.planId];
              if (prev === undefined) return state;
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
