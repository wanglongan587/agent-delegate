import type {
  ApprovePlanRequest,
  CancelPlanRequestInput,
  CancelPlanResponse,
  CreatePlanPrRequestInput,
  CreatePlanPrResponse,
  ContinueSubtaskRequest,
  EventEnvelope,
  ExecutionPlan,
  GetPlanDiffQueryInput,
  GetSubtaskDiffQueryInput,
  GetSubtaskLogsQueryInput,
  MergePlanRequestInput,
  MergePlanResponse,
  PausePlanRequestInput,
  PauseSubtaskRequest,
  PlanDetailResponse,
  PlanDiffResponse,
  ReassignSubtaskRequestInput,
  ResumePlanRequest,
  Subtask,
  SubtaskLogsResponse,
  SubtaskRun,
  SubtaskWorktree,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
} from '@agent-delegate/contracts';
import type { ApiClient } from '../../../shared/api/api-client.js';
import type { ApprovePlanOutcome, PlanStoreSnapshot } from '../../../shared/state/types.js';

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

interface PlanExecutionReceiptHint {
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
  loadSubtaskDiff(subtaskId: string, query?: GetSubtaskDiffQueryInput): Promise<PlanDiffResponse>;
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

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function upsertPlan(
  list: readonly ExecutionPlan[],
  plan: ExecutionPlan,
): readonly ExecutionPlan[] {
  const idx = list.findIndex((p) => p.id === plan.id);
  if (idx === -1) return [...list, plan];
  const next = [...list];
  next[idx] = plan;
  return next;
}

export function upsertSubtask(list: readonly Subtask[], subtask: Subtask): Subtask[] {
  const idx = list.findIndex((s) => s.id === subtask.id);
  if (idx === -1) return [...list, subtask];
  const next = [...list];
  next[idx] = subtask;
  return next;
}

export function upsertSubtaskRun(list: readonly SubtaskRun[], run: SubtaskRun): SubtaskRun[] {
  const idx = list.findIndex((r) => r.id === run.id);
  if (idx === -1) return [...list, run];
  const next = [...list];
  next[idx] = run;
  return next;
}

export function upsertSubtaskWorktree(
  list: readonly SubtaskWorktree[],
  wt: SubtaskWorktree,
): SubtaskWorktree[] {
  const idx = list.findIndex((item) => item.subtaskId === wt.subtaskId);
  if (idx === -1) return [...list, wt];
  const next = [...list];
  next[idx] = wt;
  return next;
}

export function findPlanById(
  plansByWorkspace: Readonly<Record<string, readonly ExecutionPlan[]>>,
  planDetailsById: Readonly<Record<string, PlanDetailResponse>>,
  planId: string,
): ExecutionPlan | null {
  const detail = planDetailsById[planId];
  if (detail !== undefined) return detail.plan;
  for (const plans of Object.values(plansByWorkspace)) {
    const found = plans.find((p) => p.id === planId);
    if (found !== undefined) return found;
  }
  return null;
}

export function reopenReadyToMergePlanLocally(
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

export function makePlanDiffKey(planId: string, subtaskId?: string): string {
  return subtaskId !== undefined ? `${planId}:${subtaskId}` : planId;
}

export function isWorktreeCleanedState(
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

export function stabilizeCleanedPlan(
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

export function markPlanWorktreeCleaned(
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

export function toInitialPlanSnapshot(): PlanStoreExtendedSnapshot {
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
