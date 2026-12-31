import type { LocalFsPort } from '../../ports/local-fs.js';
import {
  type DoctorReport,
  type DriversModelsResponse,
  EntityIdSchema,
  type ExecutionPlan,
  type IntegrationWorktree,
  IntegrationWorktreeSchema,
  type PlanDiffResponse,
  type Subtask,
  type SubtaskWorktree,
  SubtaskWorktreeSchema,
  type Workspace,
  type WorktreeStatus,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type { PlanHunkDecisionsRepositoryPort as PlanHunkDecisionsRepository } from '../../ports/repositories.js';
import type {
  DeliberateDecisionsRepositoryPort,
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  PermissionRequestsRepositoryPort as PermissionRequestsRepository,
  RequirementCardsRepositoryPort,
  SubtaskRunsRepositoryPort as SubtaskRunsRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { SqliteTransactionStorePort as SqliteStoreLike } from '../../ports/repositories.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import type { RoutingGroupService } from '../routing/routing-group-service.js';
import type { TaskTriageRouter } from '../routing/task-triage-router.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { DagOrchestrator } from './dag-orchestrator.js';
import type { PrototypeTournamentService } from './prototype-tournament-service.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import type { WorktreeSnapshotServicePort as WorktreeSnapshotService } from '../../ports/worktree.js';

export interface PlanServiceOptions {
  readonly store: SqliteStoreLike;
  readonly planHunkDecisionsRepo?: PlanHunkDecisionsRepository;
  readonly permissionRequestsRepo?: PermissionRequestsRepository;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo?: MessagesRepository;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly requirementCardsRepo?: RequirementCardsRepositoryPort;
  readonly deliberateDecisionsRepo?: DeliberateDecisionsRepositoryPort;
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly localFs?: LocalFsPort;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly orchestrator: DagOrchestrator;
  readonly routingGroups?: Pick<RoutingGroupService, 'findPersistedActiveGroup'>;
  readonly triageRouter?: TaskTriageRouter;
  readonly getDoctorReport?: () => DoctorReport | null;
  readonly getDriversModels?: (
    workspacePath?: string | null,
  ) => Promise<DriversModelsResponse | null>;
  readonly tournamentService?: PrototypeTournamentService;
  readonly now?: () => string;
}

export interface PlanServiceContext {
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo: MessagesRepository | undefined;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly requirementCardsRepo: RequirementCardsRepositoryPort | undefined;
  readonly deliberateDecisionsRepo: DeliberateDecisionsRepositoryPort | undefined;
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly localFs: LocalFsPort;
  readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  readonly orchestrator: DagOrchestrator;
  readonly routingGroups: Pick<RoutingGroupService, 'findPersistedActiveGroup'> | undefined;
  readonly triageRouter: TaskTriageRouter | undefined;
  readonly getDoctorReport: (() => DoctorReport | null) | undefined;
  readonly getDriversModels:
    ((workspacePath?: string | null) => Promise<DriversModelsResponse | null>) | undefined;
  readonly now: () => string;
  readonly planHunkDecisionsRepo: PlanHunkDecisionsRepository;
  readonly permissionRequestsRepo: PermissionRequestsRepository | undefined;
  readonly withPlanLock: <T>(planId: string, fn: () => Promise<T>) => Promise<T>;
  readonly getSubtaskDiff: (subtaskId: string, rawQuery?: unknown) => Promise<PlanDiffResponse>;
}

export function rethrowWorktreeError(err: unknown): never {
  if (err instanceof WorktreeManagerError) {
    throw new DaemonServiceError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  throw err;
}

export function assertPlanWorktreesAvailable(plan: ExecutionPlan): void {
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

export function parsePlanEntityId(rawId: string, label: string): string {
  const parsed = EntityIdSchema.safeParse(rawId);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_ID', `Invalid ${label} id "${String(rawId)}".`, {
      details: parsed.error.issues,
    });
  }
  return parsed.data;
}

export function requirePlan(ctx: PlanServiceContext, planId: string): ExecutionPlan {
  const validId = parsePlanEntityId(planId, 'plan');
  const plan = ctx.executionPlansRepo.findById(validId);
  if (plan === null) {
    throw new DaemonServiceError(404, 'PLAN_NOT_FOUND', `ExecutionPlan "${validId}" not found.`);
  }
  return plan;
}

export function requireSubtask(ctx: PlanServiceContext, subtaskId: string): Subtask {
  const validId = parsePlanEntityId(subtaskId, 'subtask');
  const subtask = ctx.subtasksRepo.findById(validId);
  if (subtask === null) {
    throw new DaemonServiceError(404, 'SUBTASK_NOT_FOUND', `Subtask "${validId}" not found.`);
  }
  return subtask;
}

export function requireWorkspace(ctx: PlanServiceContext, workspaceId: string): Workspace {
  const validId = parsePlanEntityId(workspaceId, 'workspace');
  const ws = ctx.workspacesRepo.findById(validId);
  if (ws === null) {
    throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${validId}" not found.`);
  }
  return ws;
}

export function buildIntegrationWorktree(
  plan: ExecutionPlan,
  workspace: Workspace,
  localFs: LocalFsPort,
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

  const existsOnDisk = localFs.exists(plan.integrationWorktreePath);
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

  const cleanedAt = plan.mergedAt ?? (status === 'cleaned' ? plan.updatedAt : null);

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

export function buildSubtaskWorktrees(
  plan: ExecutionPlan,
  subtasks: readonly Subtask[],
  localFs: LocalFsPort,
): SubtaskWorktree[] {
  if (plan.integrationBranch === null) {
    return [];
  }
  const out: SubtaskWorktree[] = [];
  for (const st of subtasks) {
    if (st.subtaskWorktreePath === null || st.subtaskBranch === null || st.baseCommit === null) {
      continue;
    }
    const existsOnDisk = localFs.exists(st.subtaskWorktreePath);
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
