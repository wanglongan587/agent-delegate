import fs from 'node:fs';
import {
  type AdapterId,
  ApprovePlanRequestSchema,
  type ApprovePlanResponse,
  ApprovePlanResponseSchema,
  CancelPlanRequestSchema,
  type CancelPlanResponse,
  CancelPlanResponseSchema,
  type Channel,
  ContinueSubtaskRequestSchema,
  CreatePlanPrRequestSchema,
  type CreatePlanPrResponse,
  CreatePlanPrResponseSchema,
  type DoctorReport,
  type DriversModelsResponse,
  EntityIdSchema,
  type ExecutionPlan,
  GetPlanDiffQuerySchema,
  GetSubtaskDiffQuerySchema,
  GetSubtaskLogsQuerySchema,
  type IntegrationWorktree,
  IntegrationWorktreeSchema,
  ListPlansQuerySchema,
  MergePlanRequestSchema,
  type MergePlanResponse,
  MergePlanResponseSchema,
  type Message,
  PausePlanRequestSchema,
  PauseSubtaskRequestSchema,
  type PlanDetailResponse,
  PlanDetailResponseSchema,
  type PlanDiffResponse,
  PlanDiffResponseSchema,
  type PlanStateMutationResponse,
  PlanStateMutationResponseSchema,
  type PlannerChannel,
  type ReasoningEffort,
  ReassignSubtaskRequestSchema,
  ResumePlanRequestSchema,
  type Subtask,
  type SubtaskLogsResponse,
  SubtaskLogsResponseSchema,
  type SubtaskMutationResponse,
  SubtaskMutationResponseSchema,
  type SubtaskRun,
  type SubtaskStatus,
  type SubtaskWorktree,
  SubtaskWorktreeSchema,
  type Workspace,
  type WorktreeStatus,
  type HunkDecision,
  HunkDecisionSchema,
  type PlanReviewStateResponse,
  PlanReviewStateResponseSchema,
  type SetHunkDecisionResponse,
  SetHunkDecisionResponseSchema,
  SetHunkDecisionRequestSchema,
  extractRejectedHunksPatch,
  parsePlanDiffToScopedDiff,
} from '@agent-delegate/contracts';
import type { EventBus } from '../bus/event-bus.js';
import type { ChannelsRepository, MessagesRepository } from '../db/repositories/channels.js';
import type {
  ExecutionPlansRepository,
  SubtaskRunsRepository,
  SubtasksRepository,
} from '../db/repositories/plans.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import { PlanHunkDecisionsRepository } from '../db/repositories/plan-hunk-decisions.js';
import type { SqliteStoreLike } from '../db/row-normalizer.js';
import { DaemonServiceError } from '../services/service-errors.js';
import {
  isPlanNonTerminalActiveStatus,
  isPlanResolvedForDelivery,
  isSubtaskReadyByDeps,
} from '../domain/plan/plan-readiness.js';
import type { RoutingGroupService } from '../routing/routing-group-service.js';
import { type DagOrchestrator, isTier1ExecutionPlan } from './dag-orchestrator.js';
import type { TaskTriageRouter } from '../routing/task-triage-router.js';
import { WorktreeManagerError } from '../ports/workspace-vcs.js';
import type { WorktreeManager } from './worktree-manager.js';
import {
  DEFAULT_WORKTREE_MAX_SLOTS,
  type WorktreeSnapshotService,
} from './worktree-snapshot-service.js';

export interface PlanServiceOptions {
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo?: MessagesRepository;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly orchestrator: DagOrchestrator;
  readonly routingGroups?: Pick<RoutingGroupService, 'findPersistedActiveGroup'>;
  readonly triageRouter?: TaskTriageRouter;
  readonly getDoctorReport?: () => DoctorReport | null;
  readonly getDriversModels?: (
    workspacePath?: string | null,
  ) => Promise<DriversModelsResponse | null>;
  readonly now?: () => string;
}

function rethrowWorktreeError(err: unknown): never {
  if (err instanceof WorktreeManagerError) {
    throw new DaemonServiceError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  throw err;
}

/**
 * Coordinates M5 ExecutionPlan & Subtask lifecycle REST operations, Git worktree integration,
 * and M4 PlannerChannel / RequirementCard handoff hooks.
 */
export class PlanService {
  private readonly store: SqliteStoreLike;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository;
  private readonly skillsIndexRepo: SkillsIndexRepository;
  private readonly channelsRepo: ChannelsRepository;
  private readonly messagesRepo: MessagesRepository | undefined;
  private readonly executionPlansRepo: ExecutionPlansRepository;
  private readonly subtasksRepo: SubtasksRepository;
  private readonly subtaskRunsRepo: SubtaskRunsRepository;
  private readonly eventBus: EventBus;
  private readonly worktreeManager: WorktreeManager;
  private readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  private readonly orchestrator: DagOrchestrator;
  private readonly routingGroups:
    | Pick<RoutingGroupService, 'findPersistedActiveGroup'>
    | undefined;
  private readonly triageRouter: TaskTriageRouter | undefined;
  private readonly getDoctorReport: (() => DoctorReport | null) | undefined;
  private readonly getDriversModels:
    | ((workspacePath?: string | null) => Promise<DriversModelsResponse | null>)
    | undefined;
  private readonly now: () => string;
  private readonly planHunkDecisionsRepo: PlanHunkDecisionsRepository;
  private readonly planLocks = new Map<string, Promise<void>>();

  constructor(options: PlanServiceOptions) {
    this.store = options.store;
    this.workspacesRepo = options.workspacesRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.skillsIndexRepo = options.skillsIndexRepo;
    this.channelsRepo = options.channelsRepo;
    this.messagesRepo = options.messagesRepo;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.subtaskRunsRepo = options.subtaskRunsRepo;
    this.eventBus = options.eventBus;
    this.worktreeManager = options.worktreeManager;
    this.worktreeSnapshotService = options.worktreeSnapshotService;
    this.orchestrator = options.orchestrator;
    this.routingGroups = options.routingGroups;
    this.triageRouter = options.triageRouter;
    this.getDoctorReport = options.getDoctorReport;
    this.getDriversModels = options.getDriversModels;
    this.now = options.now ?? (() => new Date().toISOString());
    this.planHunkDecisionsRepo = new PlanHunkDecisionsRepository(options.store);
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

  private assertPlanWorktreesAvailable(plan: ExecutionPlan): void {
    if (
      (plan.baseRef !== null || plan.approvedAt !== null) &&
      (plan.integrationBranch === null || plan.integrationWorktreePath === null)
    ) {
      throw new DaemonServiceError(
        409,
        'WORKTREE_CLEANED',
        `Worktrees for plan "${plan.id}" have already been cleaned up.`,
      );
    }
  }

  private parseEntityId(rawId: string, label: string): string {
    const parsed = EntityIdSchema.safeParse(rawId);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid ${label} id "${String(rawId)}".`, {
        details: parsed.error.issues,
      });
    }
    return parsed.data;
  }

  private requirePlan(planId: string): ExecutionPlan {
    const validId = this.parseEntityId(planId, 'plan');
    const plan = this.executionPlansRepo.findById(validId);
    if (plan === null) {
      throw new DaemonServiceError(404, 'PLAN_NOT_FOUND', `ExecutionPlan "${validId}" not found.`);
    }
    return plan;
  }

  private requireSubtask(subtaskId: string): Subtask {
    const validId = this.parseEntityId(subtaskId, 'subtask');
    const subtask = this.subtasksRepo.findById(validId);
    if (subtask === null) {
      throw new DaemonServiceError(404, 'SUBTASK_NOT_FOUND', `Subtask "${validId}" not found.`);
    }
    return subtask;
  }

  private requireWorkspace(workspaceId: string): Workspace {
    const validId = this.parseEntityId(workspaceId, 'workspace');
    const ws = this.workspacesRepo.findById(validId);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${validId}" not found.`);
    }
    return ws;
  }

  private buildIntegrationWorktree(
    plan: ExecutionPlan,
    workspace: Workspace,
  ): IntegrationWorktree | null {
    if (
      workspace.repoPath === null ||
      plan.targetBranch === null ||
      plan.baseRef === null ||
      plan.baselineMode === null ||
      plan.integrationBranch === null ||
      plan.integrationWorktreePath === null
    ) {
      return null;
    }

    const existsOnDisk = fs.existsSync(plan.integrationWorktreePath);
    let status: WorktreeStatus;
    if (plan.status === 'merged') {
      status = 'merged';
    } else if (plan.status === 'failed') {
      status = 'failed';
    } else if (!existsOnDisk) {
      status = 'cleaned';
    } else {
      status = 'active';
    }

    const cleanedAt =
      plan.mergedAt ?? (status === 'cleaned' ? plan.updatedAt : null);

    return IntegrationWorktreeSchema.parse({
      planId: plan.id,
      workspaceId: plan.workspaceId,
      repoPath: workspace.repoPath,
      targetBranch: plan.targetBranch,
      baseRef: plan.baseRef,
      baselineMode: plan.baselineMode,
      dirtySnapshotCommit: plan.dirtySnapshotCommit,
      branchName: plan.integrationBranch,
      worktreePath: plan.integrationWorktreePath,
      status,
      createdAt: plan.approvedAt ?? plan.createdAt,
      cleanedAt,
    });
  }

  private buildSubtaskWorktrees(
    plan: ExecutionPlan,
    subtasks: readonly Subtask[],
  ): SubtaskWorktree[] {
    if (plan.integrationBranch === null) {
      return [];
    }
    const out: SubtaskWorktree[] = [];
    for (const st of subtasks) {
      if (
        st.subtaskWorktreePath === null ||
        st.subtaskBranch === null ||
        st.baseCommit === null
      ) {
        continue;
      }
      const existsOnDisk = fs.existsSync(st.subtaskWorktreePath);
      let status: WorktreeStatus;
      if (!existsOnDisk) {
        status = 'cleaned';
      } else if (st.status === 'merge_conflict') {
        status = 'conflict';
      } else if (st.status === 'merged') {
        status = 'merged';
      } else if (st.status === 'failed') {
        status = 'failed';
      } else {
        status = 'active';
      }

      out.push(
        SubtaskWorktreeSchema.parse({
          subtaskId: st.id,
          planId: plan.id,
          integrationBranch: plan.integrationBranch,
          baseCommit: st.baseCommit,
          branchName: st.subtaskBranch,
          worktreePath: st.subtaskWorktreePath,
          allowPaths: st.allowPaths,
          status,
          createdAt: st.createdAt,
          cleanedAt: existsOnDisk ? null : st.updatedAt,
        }),
      );
    }
    return out;
  }

  listPlans(rawQuery?: unknown): ExecutionPlan[] {
    let query: { workspaceId?: string; plannerChannelId?: string; status?: ExecutionPlan['status'] } = {};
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
      const ch = this.channelsRepo.findById(query.plannerChannelId);
      if (ch === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${query.plannerChannelId}" not found.`,
        );
      }
      plans = this.executionPlansRepo.listByChannel(ch.id);
      if (query.workspaceId !== undefined) {
        plans = plans.filter((p) => p.workspaceId === query.workspaceId);
      }
    } else if (query.workspaceId !== undefined) {
      const ws = this.requireWorkspace(query.workspaceId);
      plans = this.executionPlansRepo.listByWorkspace(ws.id);
    } else {
      const allWorkspaces = this.workspacesRepo.list();
      plans = allWorkspaces.flatMap((ws) => this.executionPlansRepo.listByWorkspace(ws.id));
      plans.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    }

    if (query.status !== undefined) {
      plans = plans.filter((p) => p.status === query.status);
    }
    return plans;
  }

  getPlan(planId: string): PlanDetailResponse {
    const plan = this.requirePlan(planId);
    const workspace = this.requireWorkspace(plan.workspaceId);
    const subtasks = this.subtasksRepo.listByPlan(plan.id);
    const runs = subtasks.flatMap((st) => this.subtaskRunsRepo.listBySubtask(st.id));
    const integrationWorktree = this.buildIntegrationWorktree(plan, workspace);
    const subtaskWorktrees = this.buildSubtaskWorktrees(plan, subtasks);

    return PlanDetailResponseSchema.parse({
      plan,
      subtasks,
      runs,
      integrationWorktree,
      subtaskWorktrees,
    });
  }

  async approvePlan(planId: string, rawInput?: unknown): Promise<ApprovePlanResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    let body: { baselineMode?: 'clean_head' | 'dirty_snapshot'; targetBranch?: string } = {};
    if (rawInput !== undefined) {
      const parsed = ApprovePlanRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid approve plan request.', {
          details: parsed.error.issues,
        });
      }
      body = parsed.data;
    }

    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status !== 'awaiting_approval') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Plan "${plan.id}" cannot be approved while in status "${plan.status}".`,
        );
      }

      const workspace = this.requireWorkspace(plan.workspaceId);
      if (workspace.repoPath === null) {
        throw new DaemonServiceError(
          400,
          'NOT_GIT_BOUND',
          `Workspace "${workspace.id}" is not bound to a Git repository.`,
        );
      }

      const plannerAgent = this.rosterAgentsRepo.findById(plan.plannerAgentId);
      if (plannerAgent !== null) {
        this.orchestrator.assertPlannerAgentCompatible(plannerAgent);
      }

      if (workspace.kind === 'folder') {
        const timestamp = this.now();
        const { updatedPlan, newlyReadySubtasks } = this.store.withTransaction(() => {
          const freshPlan = this.executionPlansRepo.findById(plan.id);
          if (freshPlan === null) {
            throw new DaemonServiceError(
              404,
              'PLAN_NOT_FOUND',
              `ExecutionPlan "${plan.id}" not found.`,
            );
          }
          if (freshPlan.status !== 'awaiting_approval') {
            throw new DaemonServiceError(
              409,
              'INVALID_PLAN_STATUS',
              `Plan "${freshPlan.id}" cannot be approved while in status "${freshPlan.status}".`,
            );
          }

          const nextPlan = this.executionPlansRepo.update(plan.id, {
            status: 'running',
            targetBranch: null,
            baseRef: null,
            baselineMode: null,
            dirtySnapshotCommit: null,
            integrationBranch: null,
            integrationWorktreePath: null,
            approvedAt: timestamp,
            updatedAt: timestamp,
          });
          if (nextPlan === null) {
            throw new DaemonServiceError(
              404,
              'PLAN_NOT_FOUND',
              `ExecutionPlan "${plan.id}" not found.`,
            );
          }

          const readyList: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
          for (const st of this.subtasksRepo.listByPlan(plan.id)) {
            if (st.status === 'pending' && st.dependsOn.length === 0) {
              const updated = this.subtasksRepo.update(st.id, {
                status: 'ready',
                updatedAt: timestamp,
              });
              if (updated !== null) {
                readyList.push({ previousStatus: st.status, subtask: updated });
              }
            }
          }
          return { updatedPlan: nextPlan, newlyReadySubtasks: readyList };
        });

      const integrationWorktree = IntegrationWorktreeSchema.parse({
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          repoPath: workspace.repoPath,
          targetBranch: 'local',
          baseRef: 'local',
          baselineMode: 'clean_head',
          dirtySnapshotCommit: null,
          branchName: 'local',
          worktreePath: workspace.repoPath,
          status: 'active',
          createdAt: timestamp,
          cleanedAt: null,
        });

        this.eventBus.publish({
          event_type: 'plan.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            planId: updatedPlan.id,
            workspaceId: updatedPlan.workspaceId,
            plannerChannelId: updatedPlan.plannerChannelId,
            previousStatus: plan.status,
            status: updatedPlan.status,
          },
        });
        for (const item of newlyReadySubtasks) {
          this.eventBus.publish({
            event_type: 'subtask.status_changed',
            workspace_id: updatedPlan.workspaceId,
            channel_id: updatedPlan.plannerChannelId,
            payload: {
              planId: updatedPlan.id,
              subtask: item.subtask,
              previousStatus: item.previousStatus,
            },
          });
        }

        this.orchestrator.enqueueWakeup({
          plannerChannelId: updatedPlan.plannerChannelId,
          planId: updatedPlan.id,
          trigger: 'plan_approved',
          note: `Plan "${updatedPlan.title}" approved by user.`,
        });

        const dispatchedSubtaskIds = await this.orchestrator.scheduleReadySubtasks(updatedPlan.id);

        return ApprovePlanResponseSchema.parse({
          plan: updatedPlan,
          integrationWorktree,
          dispatchedSubtaskIds,
        });
      }

      let wt: Awaited<ReturnType<WorktreeManager['createIntegrationWorktree']>>;
      try {
        wt = await this.worktreeManager.createIntegrationWorktree({
          planId: plan.id,
          repoPath: workspace.repoPath,
          ...(body.targetBranch !== undefined
            ? { targetBranch: body.targetBranch }
            : workspace.defaultBranch !== null
              ? { targetBranch: workspace.defaultBranch }
              : {}),
          ...(body.baselineMode !== undefined ? { baselineMode: body.baselineMode } : {}),
          worktreeInitHook: workspace.worktreeInitHook,
          worktreeInclude: workspace.worktreeInclude,
        });
      } catch (err) {
        rethrowWorktreeError(err);
      }

      const timestamp = this.now();
      let updatedPlan: ExecutionPlan;
      let newlyReadySubtasks: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }>;
      try {
        const txResult = this.store.withTransaction(() => {
          const freshPlan = this.executionPlansRepo.findById(plan.id);
          if (freshPlan === null) {
            throw new DaemonServiceError(
              404,
              'PLAN_NOT_FOUND',
              `ExecutionPlan "${plan.id}" not found.`,
            );
          }
          if (freshPlan.status !== 'awaiting_approval') {
            throw new DaemonServiceError(
              409,
              'INVALID_PLAN_STATUS',
              `Plan "${freshPlan.id}" cannot be approved while in status "${freshPlan.status}".`,
            );
          }

          const nextPlan = this.executionPlansRepo.update(plan.id, {
            status: 'running',
            targetBranch: wt.targetBranch,
            baseRef: wt.baseCommit,
            baselineMode: wt.baselineMode,
            dirtySnapshotCommit: wt.dirtySnapshotCommit,
            integrationBranch: wt.integrationBranch,
            integrationWorktreePath: wt.integrationWorktreePath,
            approvedAt: timestamp,
            updatedAt: timestamp,
          });
          if (nextPlan === null) {
            throw new DaemonServiceError(
              404,
              'PLAN_NOT_FOUND',
              `ExecutionPlan "${plan.id}" not found.`,
            );
          }

          const readyList: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
          const subtasks = this.subtasksRepo.listByPlan(plan.id);
          for (const st of subtasks) {
            if (st.status === 'pending' && st.dependsOn.length === 0) {
              const updated = this.subtasksRepo.update(st.id, {
                status: 'ready',
                updatedAt: timestamp,
              });
              if (updated !== null) {
                readyList.push({ previousStatus: st.status, subtask: updated });
              }
            }
          }

          return { updatedPlan: nextPlan, newlyReadySubtasks: readyList };
        });
        updatedPlan = txResult.updatedPlan;
        newlyReadySubtasks = txResult.newlyReadySubtasks;
      } catch (err) {
        await this.worktreeManager
          .cleanupPlanWorktrees({
            planId: plan.id,
            repoPath: wt.repoPath,
            integrationWorktreePath: wt.integrationWorktreePath,
            integrationBranch: wt.integrationBranch,
          })
          .catch(() => {
            // Best-effort rollback of newly created integration worktree.
          });
        throw err;
      }

      if (this.worktreeSnapshotService !== undefined) {
        const intSnap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
          workspaceId: updatedPlan.workspaceId,
          planId: updatedPlan.id,
          channelId: updatedPlan.plannerChannelId,
          worktreePath: wt.integrationWorktreePath,
          baseCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
          headCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
          branchName: wt.integrationBranch,
          state: 'active',
        });
        await this.worktreeSnapshotService.enforceRollingRetentionLimit(
          updatedPlan.workspaceId,
          DEFAULT_WORKTREE_MAX_SLOTS,
          {
            repoPath: workspace.repoPath,
            protectedSnapshotIds: new Set([intSnap.id]),
          },
        );
      }

      const integrationWorktree = IntegrationWorktreeSchema.parse({
        planId: updatedPlan.id,
        workspaceId: updatedPlan.workspaceId,
        repoPath: wt.repoPath,
        targetBranch: wt.targetBranch,
        baseRef: wt.baseCommit,
        baselineMode: wt.baselineMode,
        dirtySnapshotCommit: wt.dirtySnapshotCommit,
        branchName: wt.integrationBranch,
        worktreePath: wt.integrationWorktreePath,
        status: 'active',
        createdAt: wt.createdAt,
        cleanedAt: null,
      });

      this.eventBus.publish({
        event_type: 'worktree.integration_created',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: wt.createdAt,
        payload: { integrationWorktree },
      });
      this.eventBus.publish({
        event_type: 'plan.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          plannerChannelId: updatedPlan.plannerChannelId,
          previousStatus: plan.status,
          status: updatedPlan.status,
        },
      });
      for (const item of newlyReadySubtasks) {
        this.eventBus.publish({
          event_type: 'subtask.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtask: item.subtask,
            previousStatus: item.previousStatus,
          },
        });
      }

      this.orchestrator.enqueueWakeup({
        plannerChannelId: updatedPlan.plannerChannelId,
        planId: updatedPlan.id,
        trigger: 'plan_approved',
        note: `Plan "${updatedPlan.title}" approved by user.`,
      });

      const dispatchedSubtaskIds = await this.orchestrator.scheduleReadySubtasks(updatedPlan.id);

      return ApprovePlanResponseSchema.parse({
        plan: updatedPlan,
        integrationWorktree,
        dispatchedSubtaskIds,
      });
    });
  }

  async pausePlan(planId: string, rawInput?: unknown): Promise<PlanStateMutationResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    let reason: string | undefined;
    let abortRunningSubtasks = false;
    if (rawInput !== undefined) {
      const parsed = PausePlanRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid pause plan request.', {
          details: parsed.error.issues,
        });
      }
      reason = parsed.data.reason;
      abortRunningSubtasks = parsed.data.abortRunningSubtasks;
    }

    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status !== 'running') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Plan "${plan.id}" cannot be paused while in status "${plan.status}".`,
        );
      }

      const timestamp = this.now();
      const updatedPlan =
        this.executionPlansRepo.update(plan.id, {
          status: 'paused',
          updatedAt: timestamp,
        }) ?? plan;

      await this.orchestrator.abortPlannerChannel(plan.plannerChannelId);

      if (abortRunningSubtasks) {
        await this.orchestrator.abortPlanExecutions(plan.id, 'pause');
        const currentSubtasks = this.subtasksRepo.listByPlan(plan.id);
        for (const st of currentSubtasks) {
          if (st.status === 'running') {
            const pausedSt = this.subtasksRepo.update(st.id, {
              status: 'paused',
              updatedAt: timestamp,
            });
            if (pausedSt !== null) {
              this.eventBus.publish({
                event_type: 'subtask.status_changed',
                workspace_id: updatedPlan.workspaceId,
                channel_id: updatedPlan.plannerChannelId,
                payload: {
                  planId: updatedPlan.id,
                  subtask: pausedSt,
                  previousStatus: st.status,
                },
              });
            }
          }
        }
      }

      this.eventBus.publish({
        event_type: 'plan.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          plannerChannelId: updatedPlan.plannerChannelId,
          previousStatus: plan.status,
          status: updatedPlan.status,
          ...(reason !== undefined ? { reason } : {}),
        },
      });

      const subtasks = this.subtasksRepo.listByPlan(updatedPlan.id);
      return PlanStateMutationResponseSchema.parse({
        plan: updatedPlan,
        subtasks,
      });
    });
  }

  async resumePlan(planId: string, rawInput?: unknown): Promise<PlanStateMutationResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    let note: string | undefined;
    if (rawInput !== undefined) {
      const parsed = ResumePlanRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid resume plan request.', {
          details: parsed.error.issues,
        });
      }
      note = parsed.data.note;
    }

    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status !== 'paused') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Plan "${plan.id}" cannot be resumed while in status "${plan.status}".`,
        );
      }

      const timestamp = this.now();
      const { updatedPlan, resumedSubtasks } = this.store.withTransaction(() => {
        const nextPlan =
          this.executionPlansRepo.update(plan.id, {
            status: 'running',
            updatedAt: timestamp,
          }) ?? plan;

        const all = this.subtasksRepo.listByPlan(plan.id);
        const byId = new Map(all.map((s) => [s.id, s]));
        const resumed: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];

        for (const st of all) {
          if (st.status === 'paused') {
            const targetStatus: SubtaskStatus = isSubtaskReadyByDeps(st, byId) ? 'ready' : 'pending';
            const updated = this.subtasksRepo.update(st.id, {
              status: targetStatus,
              updatedAt: timestamp,
            });
            if (updated !== null) {
              byId.set(updated.id, updated);
              resumed.push({ previousStatus: st.status, subtask: updated });
            }
          }
        }
        return { updatedPlan: nextPlan, resumedSubtasks: resumed };
      });

      this.eventBus.publish({
        event_type: 'plan.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          plannerChannelId: updatedPlan.plannerChannelId,
          previousStatus: plan.status,
          status: updatedPlan.status,
          ...(note !== undefined ? { reason: note } : {}),
        },
      });
      for (const item of resumedSubtasks) {
        this.eventBus.publish({
          event_type: 'subtask.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtask: item.subtask,
            previousStatus: item.previousStatus,
          },
        });
      }

      this.orchestrator.advanceReadySubtasks(updatedPlan.id);
      const dispatched = await this.orchestrator.scheduleReadySubtasks(updatedPlan.id);

      const subtasks = this.subtasksRepo.listByPlan(updatedPlan.id);
      const hasRunningSubtask = subtasks.some((st) => st.status === 'running');
      if (dispatched.length === 0 && !hasRunningSubtask && subtasks.length > 0) {
        const hasAwaitingReview = subtasks.some((st) => st.status === 'awaiting_review');
        const hasErrorOrConflict = subtasks.some(
          (st) =>
            st.status === 'merge_conflict' ||
            st.status === 'failed' ||
            st.status === 'rate_limited',
        );
        const allResolvedForDelivery = isPlanResolvedForDelivery(subtasks);
        if (hasAwaitingReview || hasErrorOrConflict || allResolvedForDelivery) {
          this.orchestrator.enqueueWakeup({
            plannerChannelId: updatedPlan.plannerChannelId,
            planId: updatedPlan.id,
            trigger:
              hasAwaitingReview || allResolvedForDelivery
                ? 'subtask_finished'
                : 'merge_conflict_or_error',
            note: note
              ? `Plan "${updatedPlan.title}" resumed (${note}); awaiting planner review/next step.`
              : `Plan "${updatedPlan.title}" resumed; awaiting planner review/next step.`,
          });
        }
      }

      return PlanStateMutationResponseSchema.parse({
        plan: updatedPlan,
        subtasks,
      });
    });
  }

  async cancelPlan(planId: string, rawInput?: unknown): Promise<CancelPlanResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    let reason: string | undefined;
    let cleanupWorktrees = true;
    if (rawInput !== undefined) {
      const parsed = CancelPlanRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid cancel plan request.', {
          details: parsed.error.issues,
        });
      }
      reason = parsed.data.reason;
      cleanupWorktrees = parsed.data.cleanupWorktrees;
    }

    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status === 'merged' || plan.status === 'cancelled') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Plan "${plan.id}" cannot be cancelled while in status "${plan.status}".`,
        );
      }

      this.orchestrator.beginPlanCancellation(plan.id);
      try {
        await this.orchestrator.abortPlannerChannel(plan.plannerChannelId);
        await this.orchestrator.abortPlanExecutions(plan.id, 'cancel');

        const preCancelSubtasks = this.subtasksRepo.listByPlan(plan.id);
        for (const st of preCancelSubtasks) {
          await this.orchestrator.disposeSubtaskSession(st);
        }

        const workspace = this.workspacesRepo.findById(plan.workspaceId);
        let cleanedWorktreePaths: string[] = [];
        if (
          cleanupWorktrees &&
          workspace !== null &&
          workspace.repoPath !== null &&
          (plan.integrationBranch !== null || plan.integrationWorktreePath !== null)
        ) {
          try {
            const cleanup = await this.worktreeManager.cleanupPlanWorktrees({
              planId: plan.id,
              repoPath: workspace.repoPath,
              integrationWorktreePath: plan.integrationWorktreePath,
              integrationBranch: plan.integrationBranch,
              subtaskWorktrees: preCancelSubtasks
                .filter((s) => s.subtaskWorktreePath !== null && s.subtaskBranch !== null)
                .map((s) => ({
                  subtaskWorktreePath: s.subtaskWorktreePath!,
                  subtaskBranch: s.subtaskBranch!,
                })),
            });
            cleanedWorktreePaths = [...cleanup.cleanedWorktreePaths];
            if (this.worktreeSnapshotService !== undefined) {
              this.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'abandoned');
            }
          } catch (err) {
            rethrowWorktreeError(err);
          }
        } else if (!cleanupWorktrees && this.worktreeSnapshotService !== undefined) {
          await this.worktreeSnapshotService.enforceRollingRetentionLimit(
            plan.workspaceId,
            DEFAULT_WORKTREE_MAX_SLOTS,
            { repoPath: workspace?.repoPath ?? null },
          );
        }

        const timestamp = this.now();
        const { updatedPlan, cancelledSubtasks, updatedChannel } = this.store.withTransaction(() => {
          const nextPlan =
            this.executionPlansRepo.update(plan.id, {
              status: 'cancelled',
              updatedAt: timestamp,
            }) ?? plan;

          const changed: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
          for (const st of this.subtasksRepo.listByPlan(plan.id)) {
            if (st.status !== 'merged' && st.status !== 'cancelled') {
              const updatedSt = this.subtasksRepo.update(st.id, {
                status: 'cancelled',
                updatedAt: timestamp,
              });
              if (updatedSt !== null) {
                changed.push({ previousStatus: st.status, subtask: updatedSt });
              }
            }
          }

          const ch = this.channelsRepo.findById(plan.plannerChannelId);
          const nextChannel =
            ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
              ? this.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
              : null;

          return { updatedPlan: nextPlan, cancelledSubtasks: changed, updatedChannel: nextChannel };
        });

        for (const item of cancelledSubtasks) {
          this.eventBus.publish({
            event_type: 'subtask.status_changed',
            workspace_id: updatedPlan.workspaceId,
            channel_id: updatedPlan.plannerChannelId,
            payload: {
              planId: updatedPlan.id,
              subtask: item.subtask,
              previousStatus: item.previousStatus,
            },
          });
        }

        for (const cleanedPath of cleanedWorktreePaths) {
          this.eventBus.publish({
            event_type: 'worktree.cleaned',
            workspace_id: updatedPlan.workspaceId,
            channel_id: updatedPlan.plannerChannelId,
            payload: {
              planId: updatedPlan.id,
              subtaskId: null,
              worktreePath: cleanedPath,
              branchName: null,
            },
          });
        }

        this.eventBus.publish({
          event_type: 'plan.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            planId: updatedPlan.id,
            workspaceId: updatedPlan.workspaceId,
            plannerChannelId: updatedPlan.plannerChannelId,
            previousStatus: plan.status,
            status: updatedPlan.status,
            ...(reason !== undefined ? { reason } : {}),
          },
        });

        if (updatedChannel !== null) {
          this.eventBus.publish({
            event_type: 'channel.updated',
            workspace_id: updatedChannel.workspaceId,
            channel_id: updatedChannel.id,
            created_at: timestamp,
            payload: { channel: updatedChannel },
          });
        }

        return CancelPlanResponseSchema.parse({
          plan: updatedPlan,
          subtasks: this.subtasksRepo.listByPlan(updatedPlan.id),
          cleanedWorktreePaths,
        });
      } finally {
        this.orchestrator.endPlanCancellation(plan.id);
      }
    });
  }

  async getPlanDiff(planId: string, rawQuery?: unknown): Promise<PlanDiffResponse> {
    const plan = this.requirePlan(planId);
    let query: { subtaskId?: string; statOnly: boolean } = { statOnly: false };
    if (rawQuery !== undefined) {
      const parsed = GetPlanDiffQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid plan diff query.', {
          details: parsed.error.issues,
        });
      }
      query = parsed.data;
    }

    if (query.subtaskId !== undefined) {
      const subtask = this.requireSubtask(query.subtaskId);
      if (subtask.planId !== plan.id) {
        throw new DaemonServiceError(
          404,
          'SUBTASK_NOT_FOUND',
          `Subtask "${subtask.id}" does not belong to plan "${plan.id}".`,
        );
      }
      return this.getSubtaskDiff(subtask.id, { statOnly: query.statOnly });
    }

    if (
      plan.integrationWorktreePath === null &&
      plan.integrationBranch === null &&
      plan.baseRef === null
    ) {
      return PlanDiffResponseSchema.parse({
        planId: plan.id,
        subtaskId: null,
        baseRef: 'local',
        headRef: 'local',
        dirtySnapshotCommit: null,
        files: [],
        unifiedDiff: query.statOnly ? null : '',
        truncated: false,
      });
    }

    this.assertPlanWorktreesAvailable(plan);
    const workspace = this.requireWorkspace(plan.workspaceId);
    if (
      workspace.repoPath === null ||
      plan.baseRef === null ||
      plan.integrationBranch === null
    ) {
      throw new DaemonServiceError(
        409,
        'WORKTREE_NOT_INITIALIZED',
        `Plan "${plan.id}" does not have an initialized Git integration worktree.`,
      );
    }

    try {
      const diff = await this.worktreeManager.getPlanDiff({
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: plan.baseRef,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch,
        statOnly: query.statOnly,
      });

      return PlanDiffResponseSchema.parse({
        planId: plan.id,
        subtaskId: null,
        baseRef: diff.baseRef,
        headRef: diff.headRef,
        dirtySnapshotCommit: diff.dirtySnapshotCommit,
        files: diff.files,
        unifiedDiff: diff.unifiedDiff,
        truncated: diff.truncated,
      });
    } catch (err) {
      rethrowWorktreeError(err);
    }
  }

  /**
   * M1（07 §7）：hunk 级接受/拒绝决定。语义 = 合入时跳过（被拒 hunk 仍留集成工作树）。
   * 仅 ready_to_merge 可写；键必须存在于当前计划 diff（否则 404）。
   */
  async setHunkDecision(
    planId: string,
    hunkKey: string,
    rawInput?: unknown,
  ): Promise<SetHunkDecisionResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    if (typeof hunkKey !== 'string' || hunkKey.trim().length === 0) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'hunkKey must be a non-empty string.');
    }
    const parsed = SetHunkDecisionRequestSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid hunk decision request.', {
        details: parsed.error.issues,
      });
    }
    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status !== 'ready_to_merge') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Hunk decisions can only be made while plan "${plan.id}" is "ready_to_merge" (current: "${plan.status}").`,
        );
      }
      const diff = await this.getPlanDiff(validPlanId, { statOnly: false });
      const scoped = parsePlanDiffToScopedDiff(plan.workspaceId, 'git', 'all_plan', diff);
      const exists = scoped.files.some((f) => f.hunks.some((h) => h.hunkKey === hunkKey));
      if (!exists) {
        throw new DaemonServiceError(
          404,
          'HUNK_NOT_FOUND',
          `Hunk "${hunkKey}" does not exist in the current plan diff.`,
          { details: { planId: validPlanId, hunkKey } },
        );
      }
      const timestamp = this.now();
      if (parsed.data.decision === null) {
        this.planHunkDecisionsRepo.delete(validPlanId, hunkKey);
      } else {
        this.planHunkDecisionsRepo.upsert(validPlanId, hunkKey, parsed.data.decision, timestamp, parsed.data.viaBulk);
      }
      const decisions = this.planHunkDecisionsRepo.listByPlan(validPlanId);
      return SetHunkDecisionResponseSchema.parse({
        planId: validPlanId,
        hunkKey,
        decision: parsed.data.decision,
        decisions,
      });
    });
  }

  /** M1（07 §7）：计划审阅态 = hunk 决定 + 合入前置检测（mainAhead / conflictFiles）。 */
  async getPlanReviewState(planId: string): Promise<PlanReviewStateResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    const plan = this.requirePlan(validPlanId);
    const decisions = this.planHunkDecisionsRepo.listByPlan(validPlanId);
    const workspace = this.workspacesRepo.findById(plan.workspaceId);
    const isGitPlan =
      workspace?.repoPath != null &&
      plan.integrationBranch !== null &&
      plan.targetBranch !== null &&
      plan.integrationWorktreePath !== null &&
      fs.existsSync(plan.integrationWorktreePath);
    let mergeReadiness: PlanReviewStateResponse['mergeReadiness'] = null;
    if (isGitPlan) {
      try {
        const readiness = await this.worktreeManager.getMergeReadiness({
          planId: validPlanId,
          repoPath: workspace!.repoPath!,
          targetBranch: plan.targetBranch!,
          integrationBranch: plan.integrationBranch!,
          integrationWorktreePath: plan.integrationWorktreePath,
        });
        mergeReadiness = {
          mainAhead: readiness.mainAhead,
          conflictFiles: [...readiness.conflictFiles],
          conflictCheckSupported: readiness.conflictCheckSupported,
          checkedAt: this.now(),
        };
      } catch {
        mergeReadiness = null;
      }
    }
    return PlanReviewStateResponseSchema.parse({
      planId: validPlanId,
      decisions,
      bulkAccepted: this.planHunkDecisionsRepo.hasBulkAccepted(validPlanId),
      mergeReadiness,
    });
  }

  async mergePlan(planId: string, rawInput?: unknown): Promise<MergePlanResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    let body: { strategy: 'squash' | 'merge_commit' | 'ff_only'; commitMessage?: string; cleanupWorktrees: boolean } = {
      strategy: 'merge_commit',
      cleanupWorktrees: true,
    };
    if (rawInput !== undefined) {
      const parsed = MergePlanRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid merge plan request.', {
          details: parsed.error.issues,
        });
      }
      body = parsed.data;
    }

    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status !== 'ready_to_merge') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Plan "${plan.id}" must be "ready_to_merge" before merging (current status: "${plan.status}").`,
        );
      }

      const isLocalFolderPlan =
        plan.integrationWorktreePath === null &&
        plan.integrationBranch === null &&
        plan.baseRef === null;

      if (isLocalFolderPlan) {
        for (const st of this.subtasksRepo.listByPlan(plan.id)) {
          await this.orchestrator.disposeSubtaskSession(st);
        }
        const timestamp = this.now();
        const { updatedPlan, updatedChannel } = this.store.withTransaction(() => {
          const nextPlan =
            this.executionPlansRepo.update(plan.id, {
              status: 'merged',
              mergedAt: timestamp,
              updatedAt: timestamp,
            }) ?? plan;
          const ch = this.channelsRepo.findById(plan.plannerChannelId);
          const nextCh =
            ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
              ? this.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
              : null;
          return { updatedPlan: nextPlan, updatedChannel: nextCh };
        });

        this.eventBus.publish({
          event_type: 'plan.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            planId: updatedPlan.id,
            workspaceId: updatedPlan.workspaceId,
            plannerChannelId: updatedPlan.plannerChannelId,
            previousStatus: plan.status,
            status: updatedPlan.status,
          },
        });
        this.eventBus.publish({
          event_type: 'plan.merged',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            plan: updatedPlan,
            mergedCommit: 'local',
            targetBranch: 'local',
          },
        });
        if (updatedChannel !== null) {
          this.eventBus.publish({
            event_type: 'channel.updated',
            workspace_id: updatedChannel.workspaceId,
            channel_id: updatedChannel.id,
            created_at: timestamp,
            payload: { channel: updatedChannel },
          });
        }
        return MergePlanResponseSchema.parse({
          plan: updatedPlan,
          mergedCommit: 'local',
          targetBranch: 'local',
          cleanedWorktreePaths: [],
        });
      }

      this.assertPlanWorktreesAvailable(plan);

      const workspace = this.requireWorkspace(plan.workspaceId);
      if (
        workspace.repoPath === null ||
        plan.targetBranch === null ||
        plan.integrationBranch === null ||
        plan.integrationWorktreePath === null
      ) {
        throw new DaemonServiceError(
          400,
          'NOT_GIT_BOUND',
          `Plan "${plan.id}" is missing Git target or integration worktree metadata.`,
        );
      }

      // M1（07 §7）：合入时跳过被拒 hunk。被拒 hunk 仍留在集成工作树（不丢弃）。
      const rejectedDecisions = this.planHunkDecisionsRepo
        .listByPlan(plan.id)
        .filter((d) => d.decision === 'rejected');
      let deliveryHeadSha: string | undefined;
      let skippedHunkCount = 0;
      let retainIntegrationWorktree = false;
      if (rejectedDecisions.length > 0) {
        if (body.strategy !== 'merge_commit' || plan.dirtySnapshotCommit !== null) {
          throw new DaemonServiceError(
            409,
            'HUNK_SKIP_UNSUPPORTED',
            'Skipping rejected hunks is only supported for merge_commit on a clean_head baseline.',
            { details: { strategy: body.strategy, dirtySnapshot: plan.dirtySnapshotCommit !== null } },
          );
        }
        const diff = await this.getPlanDiff(plan.id, { statOnly: false });
        const scoped = parsePlanDiffToScopedDiff(plan.workspaceId, 'git', 'all_plan', diff);
        const allKeys = new Set(scoped.files.flatMap((f) => f.hunks.map((h) => h.hunkKey)));
        const orphaned = rejectedDecisions.filter((d) => !allKeys.has(d.hunkKey));
        if (orphaned.length > 0) {
          throw new DaemonServiceError(
            409,
            'HUNK_DECISION_ORPHANED',
            `Rejected hunk decisions no longer match the current diff (${orphaned.map((o) => o.hunkKey).join(', ')}). Re-review before merging.`,
            { details: { orphanedHunkKeys: orphaned.map((o) => o.hunkKey) } },
          );
        }
        const patchText = extractRejectedHunksPatch(
          diff.unifiedDiff ?? '',
          new Set(rejectedDecisions.map((d) => d.hunkKey)),
        );
        if (patchText.trim().length === 0) {
          throw new DaemonServiceError(
            409,
            'HUNK_DECISION_ORPHANED',
            'Rejected hunks could not be extracted from the current diff. Re-review before merging.',
          );
        }
        const integrationHeadSha = await this.worktreeManager.resolvePlanRefOrHead(
          workspace.repoPath,
          plan.integrationWorktreePath,
          [`refs/delegate/plans/${plan.id}/integration`, `refs/heads/${plan.integrationBranch}`],
        );
        if (integrationHeadSha === null) {
          throw new DaemonServiceError(
            409,
            'WORKTREE_NOT_INITIALIZED',
            `Cannot resolve integration head for plan "${plan.id}".`,
          );
        }
        const delivery = await this.worktreeManager.buildDeliveryCommitWithSkippedHunks({
          planId: plan.id,
          repoPath: workspace.repoPath,
          integrationHeadSha,
          patchText,
        });
        deliveryHeadSha = delivery.deliveryHeadSha;
        skippedHunkCount = rejectedDecisions.length;
        retainIntegrationWorktree = true;
      }

      for (const st of this.subtasksRepo.listByPlan(plan.id)) {
        await this.orchestrator.disposeSubtaskSession(st);
      }

      let mergeRes: Awaited<ReturnType<WorktreeManager['mergeIntegrationToTarget']>>;
      try {
        mergeRes = await this.worktreeManager.mergeIntegrationToTarget({
          planId: plan.id,
          repoPath: workspace.repoPath,
          targetBranch: plan.targetBranch,
          integrationBranch: plan.integrationBranch,
          integrationWorktreePath: plan.integrationWorktreePath,
          dirtySnapshotCommit: plan.dirtySnapshotCommit,
          strategy: body.strategy,
          ...(body.commitMessage !== undefined ? { commitMessage: body.commitMessage } : {}),
          cleanupWorktrees: body.cleanupWorktrees,
          ...(deliveryHeadSha !== undefined ? { deliveryHeadSha } : {}),
          ...(retainIntegrationWorktree ? { retainIntegrationWorktree: true } : {}),
        });
      } catch (err) {
        rethrowWorktreeError(err);
      }

      if (this.worktreeSnapshotService !== undefined) {
        if (body.cleanupWorktrees && !retainIntegrationWorktree) {
          this.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'merged');
        } else {
          await this.worktreeSnapshotService.enforceRollingRetentionLimit(
            plan.workspaceId,
            DEFAULT_WORKTREE_MAX_SLOTS,
            { repoPath: workspace.repoPath },
          );
        }
      }

      const timestamp = this.now();
      const { updatedPlan, updatedChannel } = this.store.withTransaction(() => {
        const nextPlan =
          this.executionPlansRepo.update(plan.id, {
            status: 'merged',
            mergedAt: timestamp,
            updatedAt: timestamp,
          }) ?? plan;

        const ch = this.channelsRepo.findById(plan.plannerChannelId);
        const nextCh =
          ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
            ? this.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
            : null;

        return { updatedPlan: nextPlan, updatedChannel: nextCh };
      });

      this.eventBus.publish({
        event_type: 'plan.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          plannerChannelId: updatedPlan.plannerChannelId,
          previousStatus: plan.status,
          status: updatedPlan.status,
        },
      });
      this.eventBus.publish({
        event_type: 'plan.merged',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          plan: updatedPlan,
          mergedCommit: mergeRes.mergedCommit,
          targetBranch: mergeRes.targetBranch,
        },
      });
      if (updatedChannel !== null) {
        this.eventBus.publish({
          event_type: 'channel.updated',
          workspace_id: updatedChannel.workspaceId,
          channel_id: updatedChannel.id,
          created_at: timestamp,
          payload: { channel: updatedChannel },
        });
      }
      for (const cleanedPath of mergeRes.cleanedWorktreePaths) {
        this.eventBus.publish({
          event_type: 'worktree.cleaned',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtaskId: null,
            worktreePath: cleanedPath,
            branchName: null,
          },
        });
      }

      return MergePlanResponseSchema.parse({
        plan: updatedPlan,
        mergedCommit: mergeRes.mergedCommit,
        targetBranch: mergeRes.targetBranch,
        cleanedWorktreePaths: [...mergeRes.cleanedWorktreePaths],
        skippedHunkCount,
        retainedIntegrationWorktreePath: retainIntegrationWorktree ? plan.integrationWorktreePath : null,
      });
    });
  }

  async createPlanPr(planId: string, rawInput?: unknown): Promise<CreatePlanPrResponse> {
    const validPlanId = this.parseEntityId(planId, 'plan');
    let body: {
      title?: string;
      body?: string;
      baseBranch?: string;
      remote: string;
      draft: boolean;
      cleanupWorktrees: boolean;
    } = {
      remote: 'origin',
      draft: false,
      cleanupWorktrees: false,
    };
    if (rawInput !== undefined) {
      const parsed = CreatePlanPrRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create PR request.', {
          details: parsed.error.issues,
        });
      }
      body = parsed.data;
    }

    return this.withPlanLock(validPlanId, async () => {
      const plan = this.requirePlan(validPlanId);
      if (plan.status !== 'ready_to_merge') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Plan "${plan.id}" must be "ready_to_merge" before creating a PR (current status: "${plan.status}").`,
        );
      }

      this.assertPlanWorktreesAvailable(plan);

      const workspace = this.requireWorkspace(plan.workspaceId);
      if (
        workspace.repoPath === null ||
        plan.integrationBranch === null ||
        plan.targetBranch === null
      ) {
        throw new DaemonServiceError(
          400,
          'NOT_GIT_BOUND',
          `Plan "${plan.id}" is missing Git repository or branch metadata.`,
        );
      }

      const prTitle = body.title ?? plan.title;
      const prBody =
        body.body ??
        [
          plan.summary,
          plan.deliverySummary ?? '',
          plan.verificationNotes ? `Verification:\n${plan.verificationNotes}` : '',
        ]
          .filter((s) => s.length > 0)
          .join('\n\n');

      if (body.cleanupWorktrees) {
        for (const st of this.subtasksRepo.listByPlan(plan.id)) {
          await this.orchestrator.disposeSubtaskSession(st);
        }
      }

      let prRes: Awaited<ReturnType<WorktreeManager['createPullRequest']>>;
      try {
        prRes = await this.worktreeManager.createPullRequest({
          planId: plan.id,
          repoPath: workspace.repoPath,
          integrationBranch: plan.integrationBranch,
          baseBranch: body.baseBranch ?? plan.targetBranch,
          title: prTitle,
          body: prBody,
          remote: body.remote,
          draft: body.draft,
          cleanupWorktrees: body.cleanupWorktrees,
        });
      } catch (err) {
        rethrowWorktreeError(err);
      }

      if (this.worktreeSnapshotService !== undefined) {
        if (body.cleanupWorktrees) {
          this.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'merged');
        } else {
          await this.worktreeSnapshotService.enforceRollingRetentionLimit(
            plan.workspaceId,
            DEFAULT_WORKTREE_MAX_SLOTS,
            { repoPath: workspace.repoPath },
          );
        }
      }

      const timestamp = this.now();
      const { updatedPlan, updatedChannel } = this.store.withTransaction(() => {
        const nextPlan =
          this.executionPlansRepo.update(plan.id, {
            prUrl: prRes.prUrl,
            prNumber: prRes.prNumber,
            ...(body.cleanupWorktrees
              ? {
                  integrationWorktreePath: null,
                  integrationBranch: null,
                }
              : {}),
            updatedAt: timestamp,
          }) ?? plan;

        const ch = this.channelsRepo.findById(plan.plannerChannelId);
        const nextCh =
          ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
            ? this.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
            : null;
        return { updatedPlan: nextPlan, updatedChannel: nextCh };
      });

      if (body.cleanupWorktrees) {
        for (const cleanedPath of prRes.cleanedWorktreePaths) {
          this.eventBus.publish({
            event_type: 'worktree.cleaned',
            workspace_id: updatedPlan.workspaceId,
            channel_id: updatedPlan.plannerChannelId,
            payload: {
              planId: updatedPlan.id,
              subtaskId: null,
              worktreePath: cleanedPath,
              branchName: null,
            },
          });
        }
      }

      this.eventBus.publish({
        event_type: 'plan.updated',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          plan: updatedPlan,
          updatedSubtaskIds: [],
          cancelledSubtaskIds: [],
        },
      });

      if (updatedChannel !== null) {
        this.eventBus.publish({
          event_type: 'channel.updated',
          workspace_id: updatedChannel.workspaceId,
          channel_id: updatedChannel.id,
          created_at: timestamp,
          payload: { channel: updatedChannel },
        });
      }

      this.eventBus.publish({
        event_type: 'plan.pr_created',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          headBranch: prRes.headBranch,
          baseBranch: prRes.baseBranch,
          prUrl: prRes.prUrl,
          prNumber: prRes.prNumber,
        },
      });

      return CreatePlanPrResponseSchema.parse({
        plan: updatedPlan,
        headBranch: prRes.headBranch,
        baseBranch: prRes.baseBranch,
        remote: prRes.remote,
        prUrl: prRes.prUrl,
        prNumber: prRes.prNumber,
        commandRan: prRes.commandRan,
      });
    });
  }

  async pauseSubtask(subtaskId: string, rawInput?: unknown): Promise<SubtaskMutationResponse> {
    const validSubtaskId = this.parseEntityId(subtaskId, 'subtask');
    if (rawInput !== undefined) {
      const parsed = PauseSubtaskRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid pause subtask request.', {
          details: parsed.error.issues,
        });
      }
    }
    const initialSubtask = this.requireSubtask(validSubtaskId);

    return this.withPlanLock(initialSubtask.planId, async () => {
      const subtask = this.requireSubtask(validSubtaskId);
      const plan = this.requirePlan(subtask.planId);
      if (plan.status !== 'running' && plan.status !== 'paused') {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Cannot pause subtask "${subtask.id}" while plan "${plan.id}" is "${plan.status}".`,
        );
      }
      if (
        subtask.status !== 'ready' &&
        subtask.status !== 'running' &&
        subtask.status !== 'changes_requested'
      ) {
        throw new DaemonServiceError(
          409,
          'INVALID_SUBTASK_STATUS',
          `Subtask "${subtask.id}" cannot be paused while in status "${subtask.status}".`,
        );
      }

      await this.orchestrator.abortSubtaskExecution(subtask.id, 'pause');

      const fresh = this.requireSubtask(subtask.id);
      let finalSubtask = fresh;
      if (fresh.status === 'paused') {
        finalSubtask = fresh;
      } else if (
        fresh.status === 'ready' ||
        fresh.status === 'running' ||
        fresh.status === 'changes_requested'
      ) {
        const timestamp = this.now();
        finalSubtask =
          this.subtasksRepo.update(fresh.id, {
            status: 'paused',
            updatedAt: timestamp,
          }) ?? fresh;
        this.eventBus.publish({
          event_type: 'subtask.status_changed',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          payload: {
            planId: plan.id,
            subtask: finalSubtask,
            previousStatus: fresh.status,
          },
        });
      } else {
        throw new DaemonServiceError(
          409,
          'INVALID_SUBTASK_STATUS',
          `Subtask "${fresh.id}" cannot be paused while in status "${fresh.status}".`,
        );
      }

      const runs = this.subtaskRunsRepo.listBySubtask(finalSubtask.id);
      return SubtaskMutationResponseSchema.parse({
        subtask: finalSubtask,
        run: runs[runs.length - 1] ?? null,
      });
    });
  }

  async continueSubtask(subtaskId: string, rawInput?: unknown): Promise<SubtaskMutationResponse> {
    const validSubtaskId = this.parseEntityId(subtaskId, 'subtask');
    let body: { feedback?: string; prompt?: string; resetSession?: boolean } = {};
    if (rawInput !== undefined) {
      const parsed = ContinueSubtaskRequestSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid continue subtask request.', {
          details: parsed.error.issues,
        });
      }
      body = parsed.data;
    }
    const initialSubtask = this.requireSubtask(validSubtaskId);

    return this.withPlanLock(initialSubtask.planId, async () => {
      const subtask = this.requireSubtask(validSubtaskId);
      const plan = this.requirePlan(subtask.planId);
      // ready_to_merge 是对外可回退的交付态：用户从交付卡要求重跑/换人时，
      // 显式把计划重新打开为 running，再走既有的子任务继续与调度流程。
      const reopenFromReadyToMerge = plan.status === 'ready_to_merge';
      if (plan.status !== 'running' && !reopenFromReadyToMerge) {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Cannot continue subtask "${subtask.id}" while plan "${plan.id}" is "${plan.status}".`,
        );
      }

      if (
        subtask.status !== 'paused' &&
        subtask.status !== 'rate_limited' &&
        subtask.status !== 'failed' &&
        subtask.status !== 'changes_requested' &&
        subtask.status !== 'merge_conflict'
      ) {
        throw new DaemonServiceError(
          409,
          'INVALID_SUBTASK_STATUS',
          `Subtask "${subtask.id}" cannot be continued while in status "${subtask.status}".`,
        );
      }

      if (body.resetSession === true) {
        await this.orchestrator.disposeSubtaskSession(subtask);
      }

      const allSubtasks = this.subtasksRepo.listByPlan(plan.id);
      const byId = new Map(allSubtasks.map((s) => [s.id, s]));
      const depsSatisfied = isSubtaskReadyByDeps(subtask, byId);
      const nextStatus: SubtaskStatus = !depsSatisfied
        ? 'pending'
        : body.feedback !== undefined
          ? 'changes_requested'
          : 'ready';

      const timestamp = this.now();
      const { updatedPlan, updated } = this.store.withTransaction(() => {
        const nextPlan = reopenFromReadyToMerge
          ? this.executionPlansRepo.update(plan.id, {
              status: 'running',
              deliverySummary: null,
              verificationNotes: null,
              updatedAt: timestamp,
            }) ?? plan
          : plan;
        const nextSubtask =
          this.subtasksRepo.update(subtask.id, {
            ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
            ...(body.feedback !== undefined ? { latestReviewFeedback: body.feedback } : {}),
            ...(body.resetSession === true ? { cliSessionId: null, sandboxPath: null } : {}),
            status: nextStatus,
            updatedAt: timestamp,
          }) ?? subtask;
        return { updatedPlan: nextPlan, updated: nextSubtask };
      });

      if (reopenFromReadyToMerge) {
        this.eventBus.publish({
          event_type: 'plan.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            planId: updatedPlan.id,
            workspaceId: updatedPlan.workspaceId,
            plannerChannelId: updatedPlan.plannerChannelId,
            previousStatus: plan.status,
            status: updatedPlan.status,
            reason: `Subtask "${subtask.id}" re-run requested from delivery review.`,
          },
        });
        this.eventBus.publish({
          event_type: 'plan.updated',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            plan: updatedPlan,
            updatedSubtaskIds: [],
            cancelledSubtaskIds: [],
          },
        });
      }

      this.eventBus.publish({
        event_type: 'subtask.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        payload: {
          planId: updatedPlan.id,
          subtask: updated,
          previousStatus: subtask.status,
        },
      });

      await this.orchestrator.scheduleReadySubtasks(updatedPlan.id);

      const freshSubtask = this.requireSubtask(subtask.id);
      const runs = this.subtaskRunsRepo.listBySubtask(freshSubtask.id);
      return SubtaskMutationResponseSchema.parse({
        subtask: freshSubtask,
        run: runs[runs.length - 1] ?? null,
      });
    });
  }

  async reassignSubtask(subtaskId: string, rawInput: unknown): Promise<SubtaskMutationResponse> {
    const validSubtaskId = this.parseEntityId(subtaskId, 'subtask');
    const parsed = ReassignSubtaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid reassign subtask request.', {
        details: parsed.error.issues,
      });
    }
    const body = parsed.data;
    const initialSubtask = this.requireSubtask(validSubtaskId);

    return this.withPlanLock(initialSubtask.planId, async () => {
      const subtask = this.requireSubtask(validSubtaskId);
      const plan = this.requirePlan(subtask.planId);
      const reopenFromReadyToMerge = plan.status === 'ready_to_merge';
      if (
        plan.status !== 'awaiting_approval' &&
        plan.status !== 'running' &&
        plan.status !== 'paused' &&
        !reopenFromReadyToMerge
      ) {
        throw new DaemonServiceError(
          409,
          'INVALID_PLAN_STATUS',
          `Cannot reassign subtask "${subtask.id}" while plan "${plan.id}" is "${plan.status}".`,
        );
      }
      if (
        subtask.status === 'running' ||
        subtask.status === 'merged' ||
        subtask.status === 'cancelled'
      ) {
        throw new DaemonServiceError(
          409,
          'INVALID_SUBTASK_STATUS',
          `Subtask "${subtask.id}" cannot be reassigned while in status "${subtask.status}".`,
        );
      }

      if (body.assigneeRosterId !== undefined && body.assigneeRosterId !== null) {
        const agent = this.rosterAgentsRepo.findById(body.assigneeRosterId);
        if (agent === null) {
          throw new DaemonServiceError(
            404,
            'ROSTER_AGENT_NOT_FOUND',
            `RosterAgent "${body.assigneeRosterId}" not found.`,
          );
        }
        if (!agent.enabled) {
          throw new DaemonServiceError(
            400,
            'ROSTER_AGENT_DISABLED',
            `RosterAgent "${agent.id}" is disabled.`,
          );
        }
      }
      if (body.ephemeralSpec !== undefined && body.ephemeralSpec !== null) {
        for (const skillId of body.ephemeralSpec.skillIds) {
          if (this.skillsIndexRepo.findById(skillId) === null) {
            throw new DaemonServiceError(400, 'UNKNOWN_SKILL', `Unknown skill id "${skillId}".`);
          }
        }
      }

      await this.orchestrator.disposeSubtaskSession(subtask);

      const workspace = this.requireWorkspace(plan.workspaceId);
      let nextBaseCommit = subtask.baseCommit;
      let nextSubtaskBranch = subtask.subtaskBranch;
      let nextSubtaskWorktreePath = subtask.subtaskWorktreePath;

      if (
        !body.keepChanges &&
        workspace.repoPath !== null &&
        plan.integrationWorktreePath !== null &&
        plan.integrationBranch !== null &&
        subtask.subtaskWorktreePath !== null &&
        fs.existsSync(subtask.subtaskWorktreePath)
      ) {
        try {
          const resetRes = await this.worktreeManager.resetSubtaskWorktree({
            planId: plan.id,
            subtaskId: subtask.id,
            repoPath: workspace.repoPath,
            integrationWorktreePath: plan.integrationWorktreePath,
            integrationBranch: plan.integrationBranch,
            worktreeInitHook: workspace.worktreeInitHook,
            worktreeInclude: workspace.worktreeInclude,
          });
          nextBaseCommit = resetRes.baseCommit;
          nextSubtaskBranch = resetRes.subtaskBranch;
          nextSubtaskWorktreePath = resetRes.subtaskWorktreePath;
          if (this.worktreeSnapshotService !== undefined) {
            this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
              workspaceId: plan.workspaceId,
              planId: plan.id,
              channelId: plan.plannerChannelId,
              worktreePath: resetRes.subtaskWorktreePath,
              baseCommit: resetRes.baseCommit,
              headCommit: resetRes.baseCommit,
              branchName: resetRes.subtaskBranch,
              state: 'active',
            });
          }
        } catch (err) {
          rethrowWorktreeError(err);
        }
      }

      const allSubtasks = this.subtasksRepo.listByPlan(plan.id);
      const byId = new Map(allSubtasks.map((s) => [s.id, s]));
      const depsSatisfied = isSubtaskReadyByDeps(subtask, byId);
      // 与 running 语义一致：改派即进入重跑流程（换人重跑），因此交付态下改派会把计划重新打开。
      const effectivePlanStatus: ExecutionPlan['status'] = reopenFromReadyToMerge
        ? 'running'
        : plan.status;
      const nextStatus: SubtaskStatus =
        effectivePlanStatus === 'running'
          ? depsSatisfied
            ? 'ready'
            : 'pending'
          : subtask.status;

      const timestamp = this.now();
      const { updatedPlan, updated } = this.store.withTransaction(() => {
        const nextPlan = reopenFromReadyToMerge
          ? this.executionPlansRepo.update(plan.id, {
              status: 'running',
              deliverySummary: null,
              verificationNotes: null,
              updatedAt: timestamp,
            }) ?? plan
          : plan;
        const nextSubtask =
          this.subtasksRepo.update(subtask.id, {
            assigneeRosterId: body.assigneeRosterId ?? null,
            ephemeralSpec: body.ephemeralSpec ?? null,
            ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
            ...(body.verifyCommand !== undefined ? { verifyCommand: body.verifyCommand } : {}),
            ...(body.feedback !== undefined ? { latestReviewFeedback: body.feedback } : {}),
            cliSessionId: null,
            sandboxPath: null,
            baseCommit: nextBaseCommit,
            subtaskBranch: nextSubtaskBranch,
            subtaskWorktreePath: nextSubtaskWorktreePath,
            status: nextStatus,
            updatedAt: timestamp,
          }) ?? subtask;
        return { updatedPlan: nextPlan, updated: nextSubtask };
      });

      if (reopenFromReadyToMerge) {
        this.eventBus.publish({
          event_type: 'plan.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            planId: updatedPlan.id,
            workspaceId: updatedPlan.workspaceId,
            plannerChannelId: updatedPlan.plannerChannelId,
            previousStatus: plan.status,
            status: updatedPlan.status,
            reason: `Subtask "${subtask.id}" reassigned from delivery review.`,
          },
        });
        this.eventBus.publish({
          event_type: 'plan.updated',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: timestamp,
          payload: {
            plan: updatedPlan,
            updatedSubtaskIds: [],
            cancelledSubtaskIds: [],
          },
        });
      }

      if (updated.status !== subtask.status) {
        this.eventBus.publish({
          event_type: 'subtask.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtask: updated,
            previousStatus: subtask.status,
          },
        });
      }

      if (effectivePlanStatus === 'running') {
        await this.orchestrator.scheduleReadySubtasks(updatedPlan.id);
      }

      const freshSubtask = this.requireSubtask(subtask.id);
      const runs = this.subtaskRunsRepo.listBySubtask(freshSubtask.id);
      return SubtaskMutationResponseSchema.parse({
        subtask: freshSubtask,
        run: runs[runs.length - 1] ?? null,
      });
    });
  }

  async getSubtaskDiff(subtaskId: string, rawQuery?: unknown): Promise<PlanDiffResponse> {
    const subtask = this.requireSubtask(subtaskId);
    let statOnly = false;
    if (rawQuery !== undefined) {
      const parsed = GetSubtaskDiffQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid subtask diff query.', {
          details: parsed.error.issues,
        });
      }
      statOnly = parsed.data.statOnly;
    }

    const plan = this.requirePlan(subtask.planId);
    const workspace = this.requireWorkspace(plan.workspaceId);

    if (
      subtask.baseCommit === null ||
      subtask.subtaskBranch === null ||
      subtask.subtaskWorktreePath === null
    ) {
      return PlanDiffResponseSchema.parse({
        planId: plan.id,
        subtaskId: subtask.id,
        baseRef: 'local',
        headRef: 'local',
        dirtySnapshotCommit: null,
        files: [],
        unifiedDiff: statOnly ? null : '',
        truncated: false,
      });
    }

    try {
      const diff = await this.worktreeManager.getSubtaskDiff({
        ...(workspace.repoPath !== null ? { repoPath: workspace.repoPath } : {}),
        subtaskId: subtask.id,
        integrationWorktreePath: plan.integrationWorktreePath,
        subtaskWorktreePath: subtask.subtaskWorktreePath,
        subtaskBranch: subtask.subtaskBranch,
        baseCommit: subtask.baseCommit,
        mergedCommit: subtask.mergedCommit,
        ...(plan.integrationBranch !== null ? { integrationBranch: plan.integrationBranch } : {}),
        statOnly,
      });

      return PlanDiffResponseSchema.parse({
        planId: plan.id,
        subtaskId: subtask.id,
        baseRef: diff.baseRef,
        headRef: diff.headRef,
        dirtySnapshotCommit: null,
        files: diff.files,
        unifiedDiff: diff.unifiedDiff,
        truncated: diff.truncated,
      });
    } catch (err) {
      rethrowWorktreeError(err);
    }
  }

  getSubtaskLogs(subtaskId: string, rawQuery?: unknown): SubtaskLogsResponse {
    const subtask = this.requireSubtask(subtaskId);
    let query: { runId?: string; attemptNumber?: number; tailLines: number } = { tailLines: 200 };
    if (rawQuery !== undefined) {
      const parsed = GetSubtaskLogsQuerySchema.safeParse(rawQuery);
      if (!parsed.success) {
        throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid subtask logs query.', {
          details: parsed.error.issues,
        });
      }
      query = parsed.data;
    }

    const runs = this.subtaskRunsRepo.listBySubtask(subtask.id);
    let targetRun: SubtaskRun | null = null;
    if (query.runId !== undefined) {
      targetRun = runs.find((r) => r.id === query.runId) ?? null;
      if (targetRun === null) {
        throw new DaemonServiceError(
          404,
          'SUBTASK_RUN_NOT_FOUND',
          `SubtaskRun "${query.runId}" not found for subtask "${subtask.id}".`,
        );
      }
    } else if (query.attemptNumber !== undefined) {
      targetRun = runs.find((r) => r.attemptNumber === query.attemptNumber) ?? null;
      if (targetRun === null) {
        throw new DaemonServiceError(
          404,
          'SUBTASK_RUN_NOT_FOUND',
          `SubtaskRun attempt #${query.attemptNumber} not found for subtask "${subtask.id}".`,
        );
      }
    } else {
      targetRun = runs[runs.length - 1] ?? null;
    }

    const entries =
      targetRun !== null
        ? this.orchestrator.readSubtaskRunLogEntries(targetRun, query.tailLines)
        : [];

    return SubtaskLogsResponseSchema.parse({
      subtaskId: subtask.id,
      run: targetRun,
      entries,
      verifyOutputTail: targetRun?.verifyOutputTail ?? null,
    });
  }

  // ---------------------------------------------------------------------------
  // M4 GroupService & RequirementExtractor Hooks
  // ---------------------------------------------------------------------------

  async handlePlannerMessage(input: {
    readonly channel: PlannerChannel;
    readonly message: Message;
    readonly triggerTurnLoop: boolean;
    readonly roleId?: string | null;
    readonly mentionedAgentIds?: readonly string[];
    readonly modelOverride?: string | null;
    readonly effortOverride?: ReasoningEffort | null;
    readonly immediate?: boolean;
  }): Promise<boolean> {
    if (!input.triggerTurnLoop) {
      return false;
    }

    const skillIds =
      input.message.metadata.mentionedSkillIds !== undefined &&
      input.message.metadata.mentionedSkillIds.length > 0
        ? input.message.metadata.mentionedSkillIds
        : undefined;

    const activeRoutingGroup =
      this.routingGroups?.findPersistedActiveGroup(input.channel.workspaceId) ?? null;

    if (activeRoutingGroup !== null && this.triageRouter !== undefined) {
      const rosterAgents = this.rosterAgentsRepo.list();
      if (rosterAgents.length === 0) {
        return false;
      }
      const ws = this.workspacesRepo.findById(input.channel.workspaceId);
      const mentionedIds =
        input.mentionedAgentIds ?? input.message.metadata.mentionedAgentIds ?? [];
      const explicitRoleId =
        mentionedIds.length > 0
          ? null
          : input.roleId !== undefined && input.roleId !== null
            ? input.roleId
            : null;
      const driversModels = this.getDriversModels
        ? await this.getDriversModels(ws?.repoPath ?? null).catch(() => null)
        : null;

      const decision = await this.triageRouter.triage({
        workspaceId: input.channel.workspaceId,
        channel: input.channel,
        prompt: input.message.content,
        mentionedAgentIds: mentionedIds,
        explicitRoleId,
        hasImage: (input.message.metadata.attachments?.length ?? 0) > 0,
        routingGroup: activeRoutingGroup,
        rosterAgents,
        doctorReport: this.getDoctorReport?.() ?? null,
        driversModels,
        rateLimitedRoleIds: this.orchestrator.getRateLimitedRoleIds(),
      });

      this.eventBus.publish({
        event_type: 'routing.decided',
        workspace_id: input.channel.workspaceId,
        channel_id: input.channel.id,
        created_at: this.now(),
        payload: {
          workspaceId: input.channel.workspaceId,
          channelId: input.channel.id,
          messageId: input.message.id,
          receipt: decision.receipt,
        },
      });

      const resolvedEffort =
        input.effortOverride !== undefined ? input.effortOverride : decision.effectiveEffort;

      if (decision.executionMode === 'direct_specialist') {
        this.orchestrator.enqueueDirectSpecialistTurn({
          channel: input.channel,
          agent: decision.targetAgent,
          message: input.message,
          readOnlyOverride: decision.readOnly,
          routingReceipt: decision.receipt,
          verifyReviewerAgent: decision.verifyReviewerAgent,
          ...(skillIds !== undefined ? { skillIds } : {}),
          ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
          ...(resolvedEffort !== undefined && resolvedEffort !== null
            ? { effortOverride: resolvedEffort }
            : {}),
        });
        return true;
      }

      this.orchestrator.enqueueWakeup({
        plannerChannelId: input.channel.id,
        planId: input.channel.activePlanId,
        trigger: 'user_message',
        note: `User message #${input.message.id} routed to Main Planner (${decision.receipt.reason}).`,
        plannerAgentIdOverride: decision.targetAgent.id,
        orchestratorReadOnly: true,
        routingGroup: activeRoutingGroup,
        routingReceipt: decision.receipt,
        verifyReviewerAgent: decision.verifyReviewerAgent,
        ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
        ...(resolvedEffort !== undefined && resolvedEffort !== null
          ? { effortOverride: resolvedEffort }
          : {}),
        ...(input.immediate !== undefined ? { immediate: input.immediate } : {}),
        ...(skillIds !== undefined ? { skillIds } : {}),
      });
      return true;
    }

    const explicitRoleId =
      input.mentionedAgentIds?.[0] ??
      (input.roleId !== undefined && input.roleId !== null ? input.roleId : null);
    const targetRoleId = explicitRoleId ?? input.channel.defaultRoleId;
    // The per-channel engine override decides which runtime actually serves this thread, so
    // Planner-capability routing must judge that engine instead of the roster binding.
    const effectiveAdapterId = (agent: { readonly adapterId: AdapterId }): AdapterId =>
      input.channel.sessionAdapterOverride ?? agent.adapterId;

    if (targetRoleId !== null) {
      const targetAgent = this.rosterAgentsRepo.findById(targetRoleId);
      if (targetAgent === null || !targetAgent.enabled) {
        return false;
      }

      if (
        !targetAgent.canDelegate ||
        !this.orchestrator.isPlannerCompatibleAdapter(effectiveAdapterId(targetAgent))
      ) {
        this.orchestrator.enqueueDirectSpecialistTurn({
          channel: input.channel,
          agent: targetAgent,
          message: input.message,
          ...((targetAgent.permissionMode ?? 'workspace_write') === 'readonly_review'
            ? { readOnlyOverride: true }
            : {}),
          ...(skillIds !== undefined ? { skillIds } : {}),
          ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
          ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
        });
        return true;
      }

      this.orchestrator.enqueueWakeup({
        plannerChannelId: input.channel.id,
        planId: input.channel.activePlanId,
        trigger: 'user_message',
        note: `User message #${input.message.id} posted in planner channel.`,
        plannerAgentIdOverride: targetAgent.id,
        ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
        ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
        ...(input.immediate !== undefined ? { immediate: input.immediate } : {}),
        ...(skillIds !== undefined ? { skillIds } : {}),
      });
      return true;
    }

    if (input.channel.plannerAgentId === null) {
      return false;
    }
    const plannerAgent = this.rosterAgentsRepo.findById(input.channel.plannerAgentId);
    if (plannerAgent === null || !plannerAgent.enabled) {
      return false;
    }
    if (
      !plannerAgent.canDelegate ||
      !this.orchestrator.isPlannerCompatibleAdapter(effectiveAdapterId(plannerAgent))
    ) {
      this.orchestrator.enqueueDirectSpecialistTurn({
        channel: input.channel,
        agent: plannerAgent,
        message: input.message,
        ...((plannerAgent.permissionMode ?? 'workspace_write') === 'readonly_review'
          ? { readOnlyOverride: true }
          : {}),
        ...(skillIds !== undefined ? { skillIds } : {}),
        ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
        ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
      });
      return true;
    }

    this.orchestrator.enqueueWakeup({
      plannerChannelId: input.channel.id,
      planId: input.channel.activePlanId,
      trigger: 'user_message',
      note: `User message #${input.message.id} posted in planner channel.`,
      ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
      ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
      ...(input.immediate !== undefined ? { immediate: input.immediate } : {}),
      ...(skillIds !== undefined ? { skillIds } : {}),
    });
    return true;
  }

  async handlePlanProposed(planId: string): Promise<void> {
    const plan = this.executionPlansRepo.findById(planId);
    if (plan === null || plan.status !== 'awaiting_approval') {
      return;
    }
    const channel = this.channelsRepo.findById(plan.plannerChannelId);
    if (channel === null || channel.type !== 'planner' || !channel.autoApprovePlans) {
      return;
    }
    try {
      await this.approvePlan(plan.id);
    } catch (err) {
      const errCode =
        err instanceof DaemonServiceError || err instanceof WorktreeManagerError
          ? err.code
          : undefined;
      if (errCode === 'DIRTY_WORKING_TREE' && this.messagesRepo !== undefined) {
        const notice = this.messagesRepo.create({
          channelId: channel.id,
          senderType: 'system',
          senderAgentId: null,
          content: `[system] Auto-approve paused for plan "${plan.title}": working tree has uncommitted changes. Choose "clean_head" or "dirty_snapshot" on the approval card.`,
          metadata: { planId: plan.id },
          createdAt: this.now(),
        });
        this.eventBus.publish({
          event_type: 'message.created',
          workspace_id: channel.workspaceId,
          channel_id: channel.id,
          created_at: notice.createdAt,
          payload: { message: notice },
        });
      }
      // Leave plan in 'awaiting_approval' so PlanApprovalCard renders cleanly.
    }
  }

  async abortPlannerChannel(
    channelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    return this.orchestrator.abortPlannerChannel(channelId, {
      includeSubtasks: opts?.includeSubtasks ?? true,
    });
  }

  async ensureDirectChannelWorktreeForChannel(channel: Channel): Promise<void> {
    if (channel.type !== 'planner' || channel.isolationMode !== 'worktree') {
      return;
    }
    const workspace = this.workspacesRepo.findById(channel.workspaceId);
    if (workspace === null || workspace.kind !== 'git' || workspace.repoPath === null) {
      return;
    }
    const wt = await this.worktreeManager.ensureDirectChannelWorktree({
      workspaceId: workspace.id,
      workspace,
      channelId: channel.id,
      worktreeInclude: workspace.worktreeInclude,
    });
    if (this.worktreeSnapshotService !== undefined) {
      const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: workspace.id,
        channelId: channel.id,
        worktreePath: wt.worktreePath,
        baseCommit: wt.baseCommit,
        headCommit: wt.baseCommit,
        branchName: `refs/delegate/channels/${channel.id}`,
        state: 'active',
      });
      if (wt.created) {
        await this.worktreeSnapshotService.enforceRollingRetentionLimit(
          workspace.id,
          DEFAULT_WORKTREE_MAX_SLOTS,
          {
            repoPath: workspace.repoPath,
            protectedSnapshotIds: new Set([snap.id]),
          },
        );
      }
    }
  }

  async handleBeforeDeletePlannerChannel(channel: PlannerChannel): Promise<void> {
    const plans = this.executionPlansRepo.listByChannel(channel.id);
    const activeTier2Plan = plans.find(
      (p) =>
        !isTier1ExecutionPlan(p) &&
        isPlanNonTerminalActiveStatus(p.status) &&
        !(p.status === 'ready_to_merge' && (p.prUrl ?? null) !== null),
    );
    if (activeTier2Plan !== undefined) {
      throw new DaemonServiceError(
        409,
        'CHANNEL_IN_USE',
        `Planner channel "${channel.id}" has active plan "${activeTier2Plan.id}" in status "${activeTier2Plan.status}".`,
      );
    }

    await this.orchestrator.abortPlannerChannel(channel.id);

    for (const p of plans) {
      if (isTier1ExecutionPlan(p) && isPlanNonTerminalActiveStatus(p.status)) {
        await this.orchestrator.cancelTier1Plan(p.id, 'Planner channel deleted');
      }
    }

    await this.orchestrator.disposePlannerChannelSessions(channel.id);

    const workspace = this.workspacesRepo.findById(channel.workspaceId);
    const directRes = await this.worktreeManager
      .removeDirectChannelWorktree({
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        workspace,
      })
      .catch(() => ({ cleanedWorktreePaths: [] as string[] }));
    if (this.worktreeSnapshotService !== undefined) {
      for (const cleanedPath of directRes.cleanedWorktreePaths) {
        this.worktreeSnapshotService.markWorktreeStateByPath(
          channel.workspaceId,
          cleanedPath,
          'abandoned',
        );
      }
      try {
        const listed = await this.worktreeSnapshotService.listWorkspaceWorktrees(channel.workspaceId);
        for (const snap of listed.snapshots) {
          if (snap.channelId === channel.id && snap.state === 'active') {
            this.worktreeSnapshotService.markWorktreeStateByPath(
              channel.workspaceId,
              snap.worktreePath,
              'abandoned',
            );
          }
        }
      } catch {
        // Best-effort snapshot cleanup.
      }
    }
  }

  abortAll(): void {
    this.orchestrator.abortAll();
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const locks = [...this.planLocks.values()];
      if (locks.length > 0) {
        await Promise.allSettled(locks);
      }
      await this.orchestrator.whenIdle();
      if (this.planLocks.size === 0) {
        break;
      }
    }
  }
}
