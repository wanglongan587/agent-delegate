import {
  type AdapterId,
  type ApprovePlanResponse,
  type CancelPlanResponse,
  type Channel,
  type CreatePlanPrResponse,
  type ExecutionPlan,
  ListPlansQuerySchema,
  type MergePlanResponse,
  type Message,
  type PlanDetailResponse,
  PlanDetailResponseSchema,
  type PlanDiffResponse,
  type PlannerChannel,
  type PlanReviewStateResponse,
  type PlanStateMutationResponse,
  type ReasoningEffort,
  type SetHunkDecisionResponse,
  type SubtaskLogsResponse,
  type SubtaskMutationResponse,
} from '@agent-delegate/contracts';
import { requireLocalFs } from '../../ports/local-fs.js';
import type {
  PermissionRequestsRepositoryPort as PermissionRequestsRepository,
  PlanHunkDecisionsRepositoryPort as PlanHunkDecisionsRepository,
} from '../../ports/repositories.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  ensureDirectChannelWorktreeForChannelImpl,
  handleBeforeDeletePlannerChannelImpl,
  handlePlannerMessageImpl,
  handlePlanProposedImpl,
} from './plan-channel-hooks.js';
import {
  createPlanPrImpl,
  getPlanDiffImpl,
  getPlanReviewStateImpl,
  mergePlanImpl,
  setHunkDecisionImpl,
} from './plan-delivery-actions.js';
import {
  approvePlanImpl,
  cancelPlanImpl,
  pausePlanImpl,
  resumePlanImpl,
} from './plan-lifecycle-actions.js';
import {
  buildIntegrationWorktree,
  buildSubtaskWorktrees,
  type PlanServiceContext,
  type PlanServiceOptions,
  requirePlan,
  requireWorkspace,
} from './plan-service-helpers.js';
import {
  continueSubtaskImpl,
  getSubtaskDiffImpl,
  getSubtaskLogsImpl,
  pauseSubtaskImpl,
  reassignSubtaskImpl,
} from './plan-subtask-actions.js';

export class PlanService {
  private readonly ctx: PlanServiceContext;
  private readonly planLocks = new Map<string, Promise<void>>();

  constructor(options: PlanServiceOptions) {
    this.ctx = {
      store: options.store,
      workspacesRepo: options.workspacesRepo,
      rosterAgentsRepo: options.rosterAgentsRepo,
      skillsIndexRepo: options.skillsIndexRepo,
      channelsRepo: options.channelsRepo,
      messagesRepo: options.messagesRepo,
      executionPlansRepo: options.executionPlansRepo,
      subtasksRepo: options.subtasksRepo,
      subtaskRunsRepo: options.subtaskRunsRepo,
      eventBus: options.eventBus,
      worktreeManager: options.worktreeManager,
      localFs: requireLocalFs(options.localFs, 'PlanService'),
      worktreeSnapshotService: options.worktreeSnapshotService,
      orchestrator: options.orchestrator,
      routingGroups: options.routingGroups,
      triageRouter: options.triageRouter,
      getDoctorReport: options.getDoctorReport,
      getDriversModels: options.getDriversModels,
      now: options.now ?? (() => new Date().toISOString()),
      planHunkDecisionsRepo:
        options.planHunkDecisionsRepo ??
        (options.store as unknown as { repos: { planHunkDecisions: PlanHunkDecisionsRepository } })
          .repos.planHunkDecisions,
      permissionRequestsRepo:
        options.permissionRequestsRepo ??
        (
          options.store as unknown as {
            repos?: { permissionRequests?: PermissionRequestsRepository };
          }
        ).repos?.permissionRequests,
      withPlanLock: (planId, fn) => this.withPlanLock(planId, fn),
      getSubtaskDiff: (subtaskId, rawQuery) => this.getSubtaskDiff(subtaskId, rawQuery),
    };
  }

  private async withPlanLock<T>(planId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.planLocks.get(planId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.planLocks.set(planId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.planLocks.get(planId) === chained) {
        this.planLocks.delete(planId);
      }
    }
  }

  listPlans(rawQuery?: unknown): ExecutionPlan[] {
    let query: {
      workspaceId?: string;
      plannerChannelId?: string;
      status?: ExecutionPlan['status'];
    } = {};
    if (rawQuery !== undefined) {
      const parsed = ListPlansQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid list plans query.', {
          details: parsed.error.issues,
        });
      }
      query = parsed.data;
    }

    let plans: ExecutionPlan[];
    if (query.plannerChannelId !== undefined) {
      const ch = this.ctx.channelsRepo.findById(query.plannerChannelId);
      if (ch === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${query.plannerChannelId}" not found.`,
        );
      }
      plans = this.ctx.executionPlansRepo.listByChannel(ch.id);
      if (query.workspaceId !== undefined) {
        plans = plans.filter((p) => p.workspaceId === query.workspaceId);
      }
    } else if (query.workspaceId !== undefined) {
      const ws = requireWorkspace(this.ctx, query.workspaceId);
      plans = this.ctx.executionPlansRepo.listByWorkspace(ws.id);
    } else {
      const allWorkspaces = this.ctx.workspacesRepo.list();
      plans = allWorkspaces.flatMap((ws) => this.ctx.executionPlansRepo.listByWorkspace(ws.id));
      plans.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    }

    if (query.status !== undefined) {
      plans = plans.filter((p) => p.status === query.status);
    }
    return plans;
  }

  getPlan(planId: string): PlanDetailResponse {
    const plan = requirePlan(this.ctx, planId);
    const workspace = requireWorkspace(this.ctx, plan.workspaceId);
    const subtasks = this.ctx.subtasksRepo.listByPlan(plan.id);
    const runs = subtasks.flatMap((st) => this.ctx.subtaskRunsRepo.listBySubtask(st.id));
    const integrationWorktree = buildIntegrationWorktree(plan, workspace, this.ctx.localFs);
    const subtaskWorktrees = buildSubtaskWorktrees(plan, subtasks, this.ctx.localFs);

    return PlanDetailResponseSchema.parse({
      plan,
      subtasks,
      runs,
      integrationWorktree,
      subtaskWorktrees,
    });
  }

  async approvePlan(planId: string, rawInput?: unknown): Promise<ApprovePlanResponse> {
    return approvePlanImpl(this.ctx, planId, rawInput);
  }

  async pausePlan(planId: string, rawInput?: unknown): Promise<PlanStateMutationResponse> {
    return pausePlanImpl(this.ctx, planId, rawInput);
  }

  async resumePlan(planId: string, rawInput?: unknown): Promise<PlanStateMutationResponse> {
    return resumePlanImpl(this.ctx, planId, rawInput);
  }

  async cancelPlan(planId: string, rawInput?: unknown): Promise<CancelPlanResponse> {
    return cancelPlanImpl(this.ctx, planId, rawInput);
  }

  async getPlanDiff(planId: string, rawQuery?: unknown): Promise<PlanDiffResponse> {
    return getPlanDiffImpl(this.ctx, planId, rawQuery);
  }

  async setHunkDecision(
    planId: string,
    hunkKey: string,
    rawInput?: unknown,
  ): Promise<SetHunkDecisionResponse> {
    return setHunkDecisionImpl(this.ctx, planId, hunkKey, rawInput);
  }

  async getPlanReviewState(planId: string): Promise<PlanReviewStateResponse> {
    return getPlanReviewStateImpl(this.ctx, planId);
  }

  async mergePlan(planId: string, rawInput?: unknown): Promise<MergePlanResponse> {
    return mergePlanImpl(this.ctx, planId, rawInput);
  }

  async createPlanPr(planId: string, rawInput?: unknown): Promise<CreatePlanPrResponse> {
    return createPlanPrImpl(this.ctx, planId, rawInput);
  }

  async pauseSubtask(subtaskId: string, rawInput?: unknown): Promise<SubtaskMutationResponse> {
    return pauseSubtaskImpl(this.ctx, subtaskId, rawInput);
  }

  async continueSubtask(subtaskId: string, rawInput?: unknown): Promise<SubtaskMutationResponse> {
    return continueSubtaskImpl(this.ctx, subtaskId, rawInput);
  }

  async reassignSubtask(subtaskId: string, rawInput: unknown): Promise<SubtaskMutationResponse> {
    return reassignSubtaskImpl(this.ctx, subtaskId, rawInput);
  }

  async getSubtaskDiff(subtaskId: string, rawQuery?: unknown): Promise<PlanDiffResponse> {
    return getSubtaskDiffImpl(this.ctx, subtaskId, rawQuery);
  }

  getSubtaskLogs(subtaskId: string, rawQuery?: unknown): SubtaskLogsResponse {
    return getSubtaskLogsImpl(this.ctx, subtaskId, rawQuery);
  }

  async handlePlannerMessage(input: {
    readonly channel: PlannerChannel;
    readonly message: Message;
    readonly triggerTurnLoop: boolean;
    readonly roleId?: string | null;
    readonly mentionedAgentIds?: readonly string[];
    readonly adapterOverride?: AdapterId | null;
    readonly modelOverride?: string | null;
    readonly effortOverride?: ReasoningEffort | null;
    readonly immediate?: boolean;
  }): Promise<boolean> {
    return handlePlannerMessageImpl(this.ctx, input);
  }

  async handlePlanProposed(planId: string): Promise<void> {
    return handlePlanProposedImpl(this.ctx, planId, (id) => this.approvePlan(id));
  }

  async abortPlannerChannel(
    channelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    return this.ctx.orchestrator.abortPlannerChannel(channelId, {
      includeSubtasks: opts?.includeSubtasks ?? true,
    });
  }

  async ensureDirectChannelWorktreeForChannel(channel: Channel): Promise<void> {
    return ensureDirectChannelWorktreeForChannelImpl(this.ctx, channel);
  }

  async handleBeforeDeletePlannerChannel(channel: PlannerChannel): Promise<void> {
    return handleBeforeDeletePlannerChannelImpl(this.ctx, channel);
  }

  abortAll(): void {
    this.ctx.orchestrator.abortAll();
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const locks = [...this.planLocks.values()];
      if (locks.length > 0) {
        await Promise.allSettled(locks);
      }
      await this.ctx.orchestrator.whenIdle();
      if (this.planLocks.size === 0) {
        break;
      }
    }
  }
}
