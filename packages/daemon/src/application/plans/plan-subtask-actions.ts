import fs from 'node:fs';
import {
  ContinueSubtaskRequestSchema,
  type ExecutionPlan,
  GetSubtaskDiffQuerySchema,
  GetSubtaskLogsQuerySchema,
  PauseSubtaskRequestSchema,
  type PlanDiffResponse,
  PlanDiffResponseSchema,
  ReassignSubtaskRequestSchema,
  type Subtask,
  type SubtaskLogsResponse,
  SubtaskLogsResponseSchema,
  type SubtaskMutationResponse,
  SubtaskMutationResponseSchema,
  type SubtaskRun,
  type SubtaskStatus,
} from '@agent-delegate/contracts';
import { computeContinueSubtaskTargetStatus } from '../../domain/plan/dag-reducer.js';
import { isSubtaskReadyByDeps } from '../../domain/plan/plan-readiness.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import {
  parsePlanEntityId,
  type PlanServiceContext,
  requirePlan,
  requireSubtask,
  requireWorkspace,
  rethrowWorktreeError,
} from './plan-service-helpers.js';

export async function pauseSubtaskImpl(
  ctx: PlanServiceContext,
  subtaskId: string,
  rawInput?: unknown,
): Promise<SubtaskMutationResponse> {
  const validSubtaskId = parsePlanEntityId(subtaskId, 'subtask');
  if (rawInput !== undefined) {
    const parsed = PauseSubtaskRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid pause subtask request.', {
        details: parsed.error.issues,
      });
    }
  }
  const initialSubtask = requireSubtask(ctx, validSubtaskId);

  return ctx.withPlanLock(initialSubtask.planId, async () => {
    const subtask = requireSubtask(ctx, validSubtaskId);
    const plan = requirePlan(ctx, subtask.planId);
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

    await ctx.orchestrator.abortSubtaskExecution(subtask.id, 'pause');

    const fresh = requireSubtask(ctx, subtask.id);
    let finalSubtask: Subtask;
    if (fresh.status === 'paused') {
      finalSubtask = fresh;
    } else if (
      fresh.status === 'ready' ||
      fresh.status === 'running' ||
      fresh.status === 'changes_requested'
    ) {
      const timestamp = ctx.now();
      finalSubtask =
        ctx.subtasksRepo.update(fresh.id, {
          status: 'paused',
          updatedAt: timestamp,
        }) ?? fresh;
      ctx.eventBus.publish({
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

    const runs = ctx.subtaskRunsRepo.listBySubtask(finalSubtask.id);
    return SubtaskMutationResponseSchema.parse({
      subtask: finalSubtask,
      run: runs[runs.length - 1] ?? null,
    });
  });
}

export async function continueSubtaskImpl(
  ctx: PlanServiceContext,
  subtaskId: string,
  rawInput?: unknown,
): Promise<SubtaskMutationResponse> {
  const validSubtaskId = parsePlanEntityId(subtaskId, 'subtask');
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
  const initialSubtask = requireSubtask(ctx, validSubtaskId);

  return ctx.withPlanLock(initialSubtask.planId, async () => {
    const subtask = requireSubtask(ctx, validSubtaskId);
    const plan = requirePlan(ctx, subtask.planId);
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
      await ctx.orchestrator.disposeSubtaskSession(subtask);
    }

    const allSubtasks = ctx.subtasksRepo.listByPlan(plan.id);
    const nextStatus: SubtaskStatus = computeContinueSubtaskTargetStatus(
      subtask,
      allSubtasks,
      body.feedback !== undefined,
    );

    const timestamp = ctx.now();
    const { updatedPlan, updated } = ctx.store.withTransaction(() => {
      const nextPlan = reopenFromReadyToMerge
        ? (ctx.executionPlansRepo.update(plan.id, {
            status: 'running',
            deliverySummary: null,
            verificationNotes: null,
            updatedAt: timestamp,
          }) ?? plan)
        : plan;
      const nextSubtask =
        ctx.subtasksRepo.update(subtask.id, {
          ...(body.prompt !== undefined ? { prompt: body.prompt } : {}),
          ...(body.feedback !== undefined ? { latestReviewFeedback: body.feedback } : {}),
          ...(body.resetSession === true ? { cliSessionId: null, sandboxPath: null } : {}),
          status: nextStatus,
          updatedAt: timestamp,
        }) ?? subtask;
      return { updatedPlan: nextPlan, updated: nextSubtask };
    });

    if (reopenFromReadyToMerge) {
      ctx.eventBus.publish({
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
      ctx.eventBus.publish({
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

    ctx.eventBus.publish({
      event_type: 'subtask.status_changed',
      workspace_id: updatedPlan.workspaceId,
      channel_id: updatedPlan.plannerChannelId,
      payload: {
        planId: updatedPlan.id,
        subtask: updated,
        previousStatus: subtask.status,
      },
    });

    await ctx.orchestrator.scheduleReadySubtasks(updatedPlan.id);

    const freshSubtask = requireSubtask(ctx, subtask.id);
    const runs = ctx.subtaskRunsRepo.listBySubtask(freshSubtask.id);
    return SubtaskMutationResponseSchema.parse({
      subtask: freshSubtask,
      run: runs[runs.length - 1] ?? null,
    });
  });
}

export async function reassignSubtaskImpl(
  ctx: PlanServiceContext,
  subtaskId: string,
  rawInput: unknown,
): Promise<SubtaskMutationResponse> {
  const validSubtaskId = parsePlanEntityId(subtaskId, 'subtask');
  const parsed = ReassignSubtaskRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid reassign subtask request.', {
      details: parsed.error.issues,
    });
  }
  const body = parsed.data;
  const initialSubtask = requireSubtask(ctx, validSubtaskId);

  return ctx.withPlanLock(initialSubtask.planId, async () => {
    const subtask = requireSubtask(ctx, validSubtaskId);
    const plan = requirePlan(ctx, subtask.planId);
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
      const agent = ctx.rosterAgentsRepo.findById(body.assigneeRosterId);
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
        if (ctx.skillsIndexRepo.findById(skillId) === null) {
          throw new DaemonServiceError(400, 'UNKNOWN_SKILL', `Unknown skill id "${skillId}".`);
        }
      }
    }

    await ctx.orchestrator.disposeSubtaskSession(subtask);

    const workspace = requireWorkspace(ctx, plan.workspaceId);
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
        const resetRes = await ctx.worktreeManager.resetSubtaskWorktree({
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
        if (ctx.worktreeSnapshotService !== undefined) {
          ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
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

    const allSubtasks = ctx.subtasksRepo.listByPlan(plan.id);
    const byId = new Map(allSubtasks.map((s) => [s.id, s]));
    const depsSatisfied = isSubtaskReadyByDeps(subtask, byId);
    const effectivePlanStatus: ExecutionPlan['status'] = reopenFromReadyToMerge
      ? 'running'
      : plan.status;
    const nextStatus: SubtaskStatus =
      effectivePlanStatus === 'running' ? (depsSatisfied ? 'ready' : 'pending') : subtask.status;

    const timestamp = ctx.now();
    const { updatedPlan, updated } = ctx.store.withTransaction(() => {
      const nextPlan = reopenFromReadyToMerge
        ? (ctx.executionPlansRepo.update(plan.id, {
            status: 'running',
            deliverySummary: null,
            verificationNotes: null,
            updatedAt: timestamp,
          }) ?? plan)
        : plan;
      const nextSubtask =
        ctx.subtasksRepo.update(subtask.id, {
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
      ctx.eventBus.publish({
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
      ctx.eventBus.publish({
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
      ctx.eventBus.publish({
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
      await ctx.orchestrator.scheduleReadySubtasks(updatedPlan.id);
    }

    const freshSubtask = requireSubtask(ctx, subtask.id);
    const runs = ctx.subtaskRunsRepo.listBySubtask(freshSubtask.id);
    return SubtaskMutationResponseSchema.parse({
      subtask: freshSubtask,
      run: runs[runs.length - 1] ?? null,
    });
  });
}

export async function getSubtaskDiffImpl(
  ctx: PlanServiceContext,
  subtaskId: string,
  rawQuery?: unknown,
): Promise<PlanDiffResponse> {
  const subtask = requireSubtask(ctx, subtaskId);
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

  const plan = requirePlan(ctx, subtask.planId);
  const workspace = requireWorkspace(ctx, plan.workspaceId);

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
    const diff = await ctx.worktreeManager.getSubtaskDiff({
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

export function getSubtaskLogsImpl(
  ctx: PlanServiceContext,
  subtaskId: string,
  rawQuery?: unknown,
): SubtaskLogsResponse {
  const subtask = requireSubtask(ctx, subtaskId);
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

  const runs = ctx.subtaskRunsRepo.listBySubtask(subtask.id);
  let targetRun: SubtaskRun | null;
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
    targetRun !== null ? ctx.orchestrator.readSubtaskRunLogEntries(targetRun, query.tailLines) : [];

  return SubtaskLogsResponseSchema.parse({
    subtaskId: subtask.id,
    run: targetRun,
    entries,
    verifyOutputTail: targetRun?.verifyOutputTail ?? null,
  });
}
