import { resumePendingReviews } from './review-recovery.js';
import {
  type AdapterId,
  type ApprovePlanResponse,
  type CancelPlanResponse,
  type Channel,
  type CreatePlanPrResponse,
  type ExecutionPlan,
  ListDeliberateDecisionsQuerySchema,
  ListDeliberateDecisionsResponseSchema,
  ListPlansQuerySchema,
  type MergePlanResponse,
  type Message,
  type PlanDetailResponse,
  PlanDetailResponseSchema,
  type PlanDiffResponse,
  type PlannerChannel,
  type PlanReviewStateResponse,
  type PlanStateMutationResponse,
  PlanTraceResponseSchema,
  type ReasoningEffort,
  type SetHunkDecisionResponse,
  type SubtaskLogsResponse,
  type SubtaskMutationResponse,
  UpsertDeliberateDecisionRequestSchema,
  UpsertDeliberateDecisionResponseSchema,
} from '@agent-delegate/contracts';
import { evaluateClauseTraceMatrix } from '../../domain/plan/spec-trace-policy.js';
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
  preparePlannerRouteImpl,
  type PlannerRouteInput,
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
import type { PrototypeTournamentService } from './prototype-tournament-service.js';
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
  private tournamentService: PrototypeTournamentService | undefined;

  constructor(options: PlanServiceOptions) {
    this.tournamentService = options.tournamentService;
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
      requirementCardsRepo: options.requirementCardsRepo ?? options.store.repos?.requirementCards,
      deliberateDecisionsRepo:
        options.deliberateDecisionsRepo ?? options.store.repos?.deliberateDecisions,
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

  getPlanTrace(planId: string) {
    const plan = requirePlan(this.ctx, planId);
    const subtasks = this.ctx.subtasksRepo.listByPlan(plan.id);
    const runs = subtasks.flatMap((st) => this.ctx.subtaskRunsRepo.listBySubtask(st.id));
    const rc = this.ctx.requirementCardsRepo;
    const card =
      (plan.requirementCardId ? rc?.findById(plan.requirementCardId) : null) ??
      rc?.listByTargetChannel(plan.plannerChannelId).at(-1) ??
      null;
    return PlanTraceResponseSchema.parse({
      planId: plan.id,
      requirementCard: card,
      clauseTraceMatrix: card
        ? evaluateClauseTraceMatrix({ card, subtasks, runs, evaluatedAt: this.ctx.now() })
        : (plan.clauseTraceMatrix ?? null),
      deliberateDecisions:
        this.ctx.deliberateDecisionsRepo?.listByWorkspace(plan.workspaceId, { status: 'active' }) ??
        [],
    });
  }

  listDeliberateDecisions(workspaceId: string, rawQuery?: unknown) {
    const ws = requireWorkspace(this.ctx, workspaceId);
    const q =
      rawQuery !== undefined ? ListDeliberateDecisionsQuerySchema.safeParse(rawQuery) : null;
    if (q && !q.success)
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid query.', {
        details: q.error.issues,
      });
    return ListDeliberateDecisionsResponseSchema.parse({
      workspaceId: ws.id,
      decisions: this.ctx.deliberateDecisionsRepo?.listByWorkspace(ws.id, q?.data ?? {}) ?? [],
    });
  }

  upsertDeliberateDecision(workspaceId: string, rawInput: unknown) {
    const ws = requireWorkspace(this.ctx, workspaceId);
    const repo = this.ctx.deliberateDecisionsRepo;
    if (!repo) throw new DaemonServiceError(503, 'DECISIONS_UNAVAILABLE', 'Unavailable.');
    const p = UpsertDeliberateDecisionRequestSchema.safeParse(rawInput);
    if (!p.success)
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid body.', {
        details: p.error.issues,
      });
    const b = p.data;
    if (b.planId != null && this.ctx.executionPlansRepo.findById(b.planId)?.workspaceId !== ws.id)
      throw new DaemonServiceError(404, 'PLAN_NOT_FOUND', `ExecutionPlan "${b.planId}" not found.`);
    if (
      b.requirementCardId != null &&
      this.ctx.requirementCardsRepo?.findById(b.requirementCardId)?.workspaceId !== ws.id
    )
      throw new DaemonServiceError(
        404,
        'REQUIREMENT_CARD_NOT_FOUND',
        `RequirementCard "${b.requirementCardId}" not found.`,
      );
    return UpsertDeliberateDecisionResponseSchema.parse({
      decision: repo.upsert({ ...b, workspaceId: ws.id, updatedAt: this.ctx.now() }),
    });
  }

  setTournamentService(service: PrototypeTournamentService): void {
    this.tournamentService = service;
  }

  private get tournaments(): PrototypeTournamentService {
    if (!this.tournamentService)
      throw new DaemonServiceError(
        503,
        'TOURNAMENT_UNAVAILABLE',
        'Tournament service unavailable.',
      );
    return this.tournamentService;
  }

  listTournaments = (workspaceId: string) => this.tournaments.listTournaments(workspaceId);
  createTournament = (workspaceId: string, raw: unknown) =>
    this.tournaments.createAndRunTournament(workspaceId, raw);
  promoteTournamentCandidate = (id: string, raw: unknown) =>
    this.tournaments.promoteCandidate(id, raw);
  discardTournament = (id: string, raw?: unknown) => this.tournaments.discardTournament(id, raw);

  handoffAfterStep(channel: PlannerChannel) {
    const group = this.ctx.routingGroups?.findPersistedActiveGroup(channel.workspaceId);
    if (!group || !this.ctx.orchestrator.isChannelBusy(channel.id)) return;
    const id = channel.defaultRoleId;
    if (id === null || id !== channel.plannerAgentId) return;
    const lead = this.ctx.rosterAgentsRepo.findById(id);
    if (
      !lead?.enabled ||
      !lead.canDelegate ||
      !this.ctx.orchestrator.isPlannerCompatibleAdapter(lead.adapterId)
    )
      return;
    if (
      group.classifierConfig.sources &&
      !group.classifierConfig.sources.some(
        (s) => s.roleId === lead.id && s.adapterId === lead.adapterId && s.model === lead.model,
      )
    )
      return;
    if (channel.activePlanId) return; // Running plans wake naturally after the subtask boundary.
    this.ctx.orchestrator.enqueueWakeup({
      plannerChannelId: channel.id,
      trigger: 'user_message',
      handoffOnly: true,
      routingGroup: group,
      orchestratorReadOnly: true,
      note: '当前步骤结束后交接。先核对原始要求、已完成修改、测试及独立审核状态。仅推进尚未完成且已授权的工作，已完成的步骤、已排队指令与已有复核不要重复执行。',
    });
  }

  resumePendingReviews() {
    resumePendingReviews(this.ctx);
  }
  preparePlannerRoute(input: PlannerRouteInput) {
    return preparePlannerRouteImpl(this.ctx, input);
  }
  async handlePlannerMessage(input: {
    readonly preparedRoute?: Awaited<ReturnType<typeof preparePlannerRouteImpl>>;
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
    this.tournamentService?.abortAll();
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
