import {
  ApprovePlanRequestSchema,
  type ApprovePlanResponse,
  ApprovePlanResponseSchema,
  CancelPlanRequestSchema,
  type CancelPlanResponse,
  CancelPlanResponseSchema,
  type ExecutionPlan,
  IntegrationWorktreeSchema,
  PausePlanRequestSchema,
  type PlanStateMutationResponse,
  PlanStateMutationResponseSchema,
  ResumePlanRequestSchema,
  type Subtask,
  type SubtaskStatus,
} from '@agent-delegate/contracts';
import { getErrnoCode } from '../../domain/paths/state-paths-policy.js';
import { computePausedSubtaskResumeTargets } from '../../domain/plan/dag-reducer.js';
import { isPlanResolvedForDelivery } from '../../domain/plan/plan-readiness.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import {
  parsePlanEntityId,
  type PlanServiceContext,
  requirePlan,
  requireWorkspace,
  rethrowWorktreeError,
} from './plan-service-helpers.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

export async function approvePlanImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawInput?: unknown,
): Promise<ApprovePlanResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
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

  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
    if (plan.status !== 'awaiting_approval') {
      throw new DaemonServiceError(
        409,
        'INVALID_PLAN_STATUS',
        `Plan "${plan.id}" cannot be approved while in status "${plan.status}".`,
      );
    }

    const workspace = requireWorkspace(ctx, plan.workspaceId);
    if (workspace.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        `Workspace "${workspace.id}" is not bound to a Git repository.`,
      );
    }

    const plannerAgent = ctx.rosterAgentsRepo.findById(plan.plannerAgentId);
    if (plannerAgent !== null) {
      ctx.orchestrator.assertPlannerAgentCompatible(plannerAgent);
    }

    if (workspace.kind === 'folder') {
      const timestamp = ctx.now();
      const { updatedPlan, newlyReadySubtasks } = ctx.store.withTransaction(() => {
        const freshPlan = ctx.executionPlansRepo.findById(plan.id);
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

        const nextPlan = ctx.executionPlansRepo.update(plan.id, {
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
        for (const st of ctx.subtasksRepo.listByPlan(plan.id)) {
          if (st.status === 'pending' && st.dependsOn.length === 0) {
            const updated = ctx.subtasksRepo.update(st.id, {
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
        },
      });
      for (const item of newlyReadySubtasks) {
        ctx.eventBus.publish({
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

      ctx.orchestrator.enqueueWakeup({
        plannerChannelId: updatedPlan.plannerChannelId,
        planId: updatedPlan.id,
        trigger: 'plan_approved',
        note: `Plan "${updatedPlan.title}" approved by user.`,
      });

      const dispatchedSubtaskIds = await ctx.orchestrator.scheduleReadySubtasks(updatedPlan.id);

      return ApprovePlanResponseSchema.parse({
        plan: updatedPlan,
        integrationWorktree,
        dispatchedSubtaskIds,
      });
    }

    let wt: Awaited<ReturnType<WorktreeManager['createIntegrationWorktree']>>;
    try {
      wt = await ctx.worktreeManager.createIntegrationWorktree({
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

    const timestamp = ctx.now();
    let updatedPlan: ExecutionPlan;
    let newlyReadySubtasks: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }>;
    try {
      const txResult = ctx.store.withTransaction(() => {
        const freshPlan = ctx.executionPlansRepo.findById(plan.id);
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

        const nextPlan = ctx.executionPlansRepo.update(plan.id, {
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
        const subtasks = ctx.subtasksRepo.listByPlan(plan.id);
        for (const st of subtasks) {
          if (st.status === 'pending' && st.dependsOn.length === 0) {
            const updated = ctx.subtasksRepo.update(st.id, {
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
      await ctx.worktreeManager
        .cleanupPlanWorktrees({
          planId: plan.id,
          repoPath: wt.repoPath,
          integrationWorktreePath: wt.integrationWorktreePath,
          integrationBranch: wt.integrationBranch,
        })
        .catch(() => {});
      throw err;
    }

    if (ctx.worktreeSnapshotService !== undefined) {
      const intSnap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: updatedPlan.workspaceId,
        planId: updatedPlan.id,
        channelId: updatedPlan.plannerChannelId,
        worktreePath: wt.integrationWorktreePath,
        baseCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
        headCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
        branchName: wt.integrationBranch,
        state: 'active',
      });
      await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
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

    ctx.eventBus.publish({
      event_type: 'worktree.integration_created',
      workspace_id: updatedPlan.workspaceId,
      channel_id: updatedPlan.plannerChannelId,
      created_at: wt.createdAt,
      payload: { integrationWorktree },
    });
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
      },
    });
    for (const item of newlyReadySubtasks) {
      ctx.eventBus.publish({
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

    ctx.orchestrator.enqueueWakeup({
      plannerChannelId: updatedPlan.plannerChannelId,
      planId: updatedPlan.id,
      trigger: 'plan_approved',
      note: `Plan "${updatedPlan.title}" approved by user.`,
    });

    const dispatchedSubtaskIds = await ctx.orchestrator.scheduleReadySubtasks(updatedPlan.id);

    return ApprovePlanResponseSchema.parse({
      plan: updatedPlan,
      integrationWorktree,
      dispatchedSubtaskIds,
    });
  });
}

export async function pausePlanImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawInput?: unknown,
): Promise<PlanStateMutationResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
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

  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
    if (plan.status !== 'running') {
      throw new DaemonServiceError(
        409,
        'INVALID_PLAN_STATUS',
        `Plan "${plan.id}" cannot be paused while in status "${plan.status}".`,
      );
    }

    const timestamp = ctx.now();
    const updatedPlan =
      ctx.executionPlansRepo.update(plan.id, {
        status: 'paused',
        updatedAt: timestamp,
      }) ?? plan;

    await ctx.orchestrator.abortPlannerChannel(plan.plannerChannelId);

    if (abortRunningSubtasks) {
      await ctx.orchestrator.abortPlanExecutions(plan.id, 'pause');
      const currentSubtasks = ctx.subtasksRepo.listByPlan(plan.id);
      for (const st of currentSubtasks) {
        if (st.status === 'running') {
          const pausedSt = ctx.subtasksRepo.update(st.id, {
            status: 'paused',
            updatedAt: timestamp,
          });
          if (pausedSt !== null) {
            ctx.eventBus.publish({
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
        ...(reason !== undefined ? { reason } : {}),
      },
    });

    const subtasks = ctx.subtasksRepo.listByPlan(updatedPlan.id);
    return PlanStateMutationResponseSchema.parse({
      plan: updatedPlan,
      subtasks,
    });
  });
}

export async function resumePlanImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawInput?: unknown,
): Promise<PlanStateMutationResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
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

  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
    if (plan.status !== 'paused') {
      throw new DaemonServiceError(
        409,
        'INVALID_PLAN_STATUS',
        `Plan "${plan.id}" cannot be resumed while in status "${plan.status}".`,
      );
    }

    const timestamp = ctx.now();
    const { updatedPlan, resumedSubtasks } = ctx.store.withTransaction(() => {
      const nextPlan =
        ctx.executionPlansRepo.update(plan.id, {
          status: 'running',
          updatedAt: timestamp,
        }) ?? plan;

      const all = ctx.subtasksRepo.listByPlan(plan.id);
      const byId = new Map(all.map((s) => [s.id, s]));
      const targets = computePausedSubtaskResumeTargets(all);
      const resumed: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];

      for (const target of targets) {
        const prev = byId.get(target.subtaskId);
        const updated = ctx.subtasksRepo.update(target.subtaskId, {
          status: target.targetStatus,
          updatedAt: timestamp,
        });
        if (updated !== null && prev !== undefined) {
          resumed.push({ previousStatus: prev.status, subtask: updated });
        }
      }
      return { updatedPlan: nextPlan, resumedSubtasks: resumed };
    });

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
        ...(note !== undefined ? { reason: note } : {}),
      },
    });
    for (const item of resumedSubtasks) {
      ctx.eventBus.publish({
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

    ctx.orchestrator.advanceReadySubtasks(updatedPlan.id);
    const dispatched = await ctx.orchestrator.scheduleReadySubtasks(updatedPlan.id);

    const subtasks = ctx.subtasksRepo.listByPlan(updatedPlan.id);
    const hasRunningSubtask = subtasks.some((st) => st.status === 'running');
    if (dispatched.length === 0 && !hasRunningSubtask && subtasks.length > 0) {
      const hasAwaitingReview = subtasks.some((st) => st.status === 'awaiting_review');
      const hasErrorOrConflict = subtasks.some(
        (st) =>
          st.status === 'merge_conflict' ||
          st.status === 'failed' ||
          st.status === 'rate_limited' ||
          st.status === 'blocked_escalated',
      );
      const allResolvedForDelivery = isPlanResolvedForDelivery(subtasks);
      if (hasAwaitingReview || hasErrorOrConflict || allResolvedForDelivery) {
        ctx.orchestrator.enqueueWakeup({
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

export async function cancelPlanImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawInput?: unknown,
): Promise<CancelPlanResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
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

  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
    if (plan.status === 'merged' || plan.status === 'cancelled') {
      throw new DaemonServiceError(
        409,
        'INVALID_PLAN_STATUS',
        `Plan "${plan.id}" cannot be cancelled while in status "${plan.status}".`,
      );
    }

    ctx.orchestrator.beginPlanCancellation(plan.id);
    try {
      await ctx.orchestrator.abortPlannerChannel(plan.plannerChannelId);
      await ctx.orchestrator.abortPlanExecutions(plan.id, 'cancel');

      const preCancelSubtasks = ctx.subtasksRepo.listByPlan(plan.id);
      for (const st of preCancelSubtasks) {
        await ctx.orchestrator.disposeSubtaskSession(st);
      }

      const workspace = ctx.workspacesRepo.findById(plan.workspaceId);
      let cleanedWorktreePaths: string[] = [];
      if (
        cleanupWorktrees &&
        workspace !== null &&
        workspace.repoPath !== null &&
        (plan.integrationBranch !== null || plan.integrationWorktreePath !== null)
      ) {
        try {
          const cleanup = await ctx.worktreeManager.cleanupPlanWorktrees({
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
          if (ctx.worktreeSnapshotService !== undefined) {
            ctx.worktreeSnapshotService.markPlanWorktreesState(
              plan.workspaceId,
              plan.id,
              'abandoned',
            );
          }
        } catch (err) {
          const errno = getErrnoCode(err);
          const isRecoverableCleanupFailure =
            errno === 'EBUSY' ||
            errno === 'EPERM' ||
            errno === 'ENOTEMPTY' ||
            errno === 'EACCES' ||
            (err instanceof WorktreeManagerError && err.code === 'NOT_GIT_BOUND');
          if (!isRecoverableCleanupFailure) {
            rethrowWorktreeError(err);
          }
          if (ctx.worktreeSnapshotService !== undefined) {
            ctx.worktreeSnapshotService.markPlanWorktreesState(
              plan.workspaceId,
              plan.id,
              'abandoned',
            );
          }
        }
      } else if (!cleanupWorktrees && ctx.worktreeSnapshotService !== undefined) {
        await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
          plan.workspaceId,
          DEFAULT_WORKTREE_MAX_SLOTS,
          { repoPath: workspace?.repoPath ?? null },
        );
      }

      const timestamp = ctx.now();
      const { updatedPlan, cancelledSubtasks, updatedChannel, cancelledFusePerms } =
        ctx.store.withTransaction(() => {
          const nextPlan =
            ctx.executionPlansRepo.update(plan.id, {
              status: 'cancelled',
              updatedAt: timestamp,
            }) ?? plan;

          const changed: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
          for (const st of ctx.subtasksRepo.listByPlan(plan.id)) {
            if (st.status !== 'merged' && st.status !== 'cancelled') {
              const updatedSt = ctx.subtasksRepo.update(st.id, {
                status: 'cancelled',
                updatedAt: timestamp,
              });
              if (updatedSt !== null) {
                changed.push({ previousStatus: st.status, subtask: updatedSt });
              }
            }
          }

          const ch = ctx.channelsRepo.findById(plan.plannerChannelId);
          const nextChannel =
            ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
              ? ctx.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
              : null;

          const cancelledFusePerms: Array<{
            readonly id: string;
            readonly runId: string;
            readonly sessionId: string;
          }> = [];
          if (ctx.permissionRequestsRepo !== undefined) {
            for (const perm of ctx.permissionRequestsRepo.list({
              status: 'pending',
              sessionId: `fuse_${plan.id}`,
            })) {
              if (perm.toolName !== 'high_risk_diff_fuse') continue;
              const out = ctx.permissionRequestsRepo.resolve(perm.id, {
                decision: 'deny',
                resolutionReason: reason ?? 'Plan cancelled.',
                resolvedAt: timestamp,
              });
              if (out.outcome === 'resolved') {
                cancelledFusePerms.push({
                  id: out.request.id,
                  runId: out.request.runId,
                  sessionId: out.request.sessionId,
                });
              }
            }
          }

          return {
            updatedPlan: nextPlan,
            cancelledSubtasks: changed,
            updatedChannel: nextChannel,
            cancelledFusePerms,
          };
        });

      for (const perm of cancelledFusePerms) {
        ctx.eventBus.publishCanonicalAgentEvent(
          {
            type: 'permission_resolved',
            runId: perm.runId,
            sessionId: perm.sessionId,
            timestamp,
            requestId: perm.id,
            decision: 'deny',
            reason: reason ?? 'Plan cancelled.',
          },
          { workspace_id: updatedPlan.workspaceId, channel_id: updatedPlan.plannerChannelId },
        );
      }

      for (const item of cancelledSubtasks) {
        ctx.eventBus.publish({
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
        ctx.eventBus.publish({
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
          ...(reason !== undefined ? { reason } : {}),
        },
      });

      if (updatedChannel !== null) {
        ctx.eventBus.publish({
          event_type: 'channel.updated',
          workspace_id: updatedChannel.workspaceId,
          channel_id: updatedChannel.id,
          created_at: timestamp,
          payload: { channel: updatedChannel },
        });
      }

      return CancelPlanResponseSchema.parse({
        plan: updatedPlan,
        subtasks: ctx.subtasksRepo.listByPlan(updatedPlan.id),
        cleanedWorktreePaths,
      });
    } finally {
      ctx.orchestrator.endPlanCancellation(plan.id);
    }
  });
}
