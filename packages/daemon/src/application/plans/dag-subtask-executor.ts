import { isExecutionSource } from '../routing/delegation-policy.js';
import { planGroup, workerDuty } from './delegation-checkpoint.js';
import {
  EntityIdSchema,
  type ExecutionPlan,
  type RosterAgent,
  type Subtask,
  type Workspace,
} from '@agent-delegate/contracts';
import {
  type ActiveSubtaskExecution,
  buildSubtaskSessionId,
  type DagOrchestratorContext,
  type StartingSubtaskExecution,
} from './dag-orchestrator-types.js';
import { runSubtaskLifecycleImpl } from './dag-subtask-lifecycle.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

export async function startSubtaskExecutionImpl(
  ctx: DagOrchestratorContext,
  plan: ExecutionPlan,
  workspace: Workspace,
  subtask: Subtask,
  startEntry?: StartingSubtaskExecution,
): Promise<boolean> {
  const isStartInvalidated = (): boolean => {
    if (
      ctx.isDisposed() ||
      !ctx.isStoreOpen() ||
      ctx.cancellingPlans.has(plan.id) ||
      startEntry?.aborted === true
    ) {
      return true;
    }
    const owner = ctx.channelsRepo.findById(plan.plannerChannelId);
    if (owner?.type === 'planner' && (owner.pendingLead || owner.recoveryHold)) return true;
    const freshPlan = ctx.executionPlansRepo.findById(plan.id);
    const freshSubtask = ctx.subtasksRepo.findById(subtask.id);
    return (
      freshPlan === null ||
      freshPlan.status !== 'running' ||
      freshSubtask === null ||
      (freshSubtask.status !== 'ready' && freshSubtask.status !== 'changes_requested')
    );
  };

  if (workspace.repoPath === null || isStartInvalidated()) {
    return false;
  }

  let currentSubtask = ctx.subtasksRepo.findById(subtask.id) ?? subtask;

  let rosterAgent: RosterAgent | null = null;
  const group = planGroup(ctx, plan);
  const restricted = group?.classifierConfig.sources !== undefined;
  if (currentSubtask.assigneeRosterId !== null || restricted) {
    rosterAgent = currentSubtask.assigneeRosterId
      ? ctx.rosterAgentsRepo.findById(currentSubtask.assigneeRosterId)
      : null;
    const outside =
      restricted &&
      (currentSubtask.ephemeralSpec !== null ||
        !rosterAgent ||
        !isExecutionSource(group, rosterAgent, workerDuty(currentSubtask)));
    if (outside || rosterAgent === null || !rosterAgent.enabled) {
      const failed = ctx.subtasksRepo.update(currentSubtask.id, {
        status: 'failed',
        latestSummary: outside
          ? '当前子任务未绑定已授权的开发或测试模型，请按分工重新指派。'
          : `Assigned RosterAgent "${currentSubtask.assigneeRosterId}" is missing or disabled.`,
        updatedAt: ctx.now(),
      });
      if (failed !== null) {
        ctx.safePublish({
          event_type: 'subtask.status_changed',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          payload: { planId: plan.id, subtask: failed, previousStatus: currentSubtask.status },
        });
        ctx.enqueueWakeup({
          plannerChannelId: plan.plannerChannelId,
          planId: plan.id,
          subtaskId: failed.id,
          trigger: 'merge_conflict_or_error',
          note: `Subtask "${failed.title}" failed: assignee missing or disabled.`,
        });
      }
      return false;
    }
  }

  const adapterId =
    currentSubtask.ephemeralSpec !== null
      ? currentSubtask.ephemeralSpec.adapterId
      : rosterAgent!.adapterId;
  const model =
    currentSubtask.ephemeralSpec !== null
      ? (currentSubtask.ephemeralSpec.model ?? undefined)
      : (rosterAgent!.model ?? undefined);

  const isWorktreeMode =
    workspace.kind === 'git' &&
    plan.integrationWorktreePath !== null &&
    plan.integrationBranch !== null;

  const hasExistingWorktree =
    currentSubtask.subtaskWorktreePath !== null &&
    currentSubtask.subtaskBranch !== null &&
    currentSubtask.baseCommit !== null &&
    ctx.localFs.exists(currentSubtask.subtaskWorktreePath);

  if (isWorktreeMode && !hasExistingWorktree) {
    try {
      const wt = await ctx.worktreeManager.createSubtaskWorktree({
        planId: plan.id,
        subtaskId: currentSubtask.id,
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath!,
        integrationBranch: plan.integrationBranch!,
        worktreeInitHook: workspace.worktreeInitHook,
        worktreeInclude: workspace.worktreeInclude,
      });

      if (isStartInvalidated()) {
        try {
          await ctx.worktreeManager.cleanupSubtaskWorktree({
            planId: plan.id,
            subtaskId: currentSubtask.id,
            repoPath: workspace.repoPath,
            subtaskWorktreePath: wt.subtaskWorktreePath,
            subtaskBranch: wt.subtaskBranch,
          });
        } catch {
          // Best-effort rollback; cancelPlan or workspace deletion may already have removed it.
        }
        return false;
      }

      const updatedWt = ctx.subtasksRepo.update(currentSubtask.id, {
        baseCommit: wt.baseCommit,
        subtaskBranch: wt.subtaskBranch,
        subtaskWorktreePath: wt.subtaskWorktreePath,
        updatedAt: wt.createdAt,
      });
      if (updatedWt !== null) {
        currentSubtask = updatedWt;
      }
      ctx.safePublish({
        event_type: 'worktree.subtask_created',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          subtaskWorktree: {
            subtaskId: currentSubtask.id,
            planId: plan.id,
            integrationBranch: plan.integrationBranch!,
            baseCommit: wt.baseCommit,
            branchName: wt.subtaskBranch,
            worktreePath: wt.subtaskWorktreePath,
            allowPaths: currentSubtask.allowPaths,
            status: 'active',
            createdAt: wt.createdAt,
            cleanedAt: null,
          },
        },
      });
    } catch (err) {
      if (isStartInvalidated()) {
        return false;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const failed = ctx.subtasksRepo.update(currentSubtask.id, {
        status: 'failed',
        latestSummary: `Worktree setup failed: ${msg}`,
        updatedAt: ctx.now(),
      });
      if (failed !== null) {
        ctx.safePublish({
          event_type: 'subtask.status_changed',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          payload: { planId: plan.id, subtask: failed, previousStatus: currentSubtask.status },
        });
        ctx.enqueueWakeup({
          plannerChannelId: plan.plannerChannelId,
          planId: plan.id,
          subtaskId: failed.id,
          trigger: 'merge_conflict_or_error',
          note: `Subtask "${failed.title}" worktree setup failed: ${msg}`,
        });
      }
      return false;
    }
  }

  if (isStartInvalidated()) {
    return false;
  }

  let subtaskWorktreeSnapshotId: string | null = null;
  if (
    isWorktreeMode &&
    ctx.worktreeSnapshotService !== undefined &&
    currentSubtask.subtaskWorktreePath !== null &&
    currentSubtask.baseCommit !== null
  ) {
    const subSnap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
      workspaceId: plan.workspaceId,
      planId: plan.id,
      channelId: plan.plannerChannelId,
      worktreePath: currentSubtask.subtaskWorktreePath,
      baseCommit: currentSubtask.baseCommit,
      headCommit: currentSubtask.baseCommit,
      branchName: currentSubtask.subtaskBranch,
      state: 'active',
    });
    subtaskWorktreeSnapshotId = subSnap.id;
    if (!hasExistingWorktree) {
      await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
        plan.workspaceId,
        DEFAULT_WORKTREE_MAX_SLOTS,
        {
          repoPath: workspace.repoPath,
          protectedSnapshotIds: new Set([subSnap.id]),
        },
      );
    }
  }

  const existingRuns = ctx.subtaskRunsRepo.listBySubtask(currentSubtask.id);
  const maxAttempt = existingRuns.reduce((m, r) => Math.max(m, r.attemptNumber), 0);
  const attemptNumber = maxAttempt + 1;
  const subtaskRunId = EntityIdSchema.parse(`sr_${ctx.idGenerator()}`);
  const sessionId = buildSubtaskSessionId(currentSubtask);
  const startedAt = ctx.now();

  const subtaskRun = ctx.subtaskRunsRepo.create({
    id: subtaskRunId,
    subtaskId: currentSubtask.id,
    processRunId: null,
    attemptNumber,
    adapterId,
    cliSessionId: currentSubtask.cliSessionId,
    status: 'running',
    reviewerFeedback: currentSubtask.latestReviewFeedback,
    startedAt,
  });

  const previousStatus = currentSubtask.status;
  const runningSubtask =
    ctx.subtasksRepo.update(currentSubtask.id, {
      status: 'running',
      updatedAt: startedAt,
    }) ?? currentSubtask;

  ctx.safePublish({
    event_type: 'subtask.status_changed',
    workspace_id: plan.workspaceId,
    channel_id: plan.plannerChannelId,
    payload: {
      planId: plan.id,
      subtask: runningSubtask,
      previousStatus,
    },
  });
  ctx.safePublish({
    event_type: 'subtask_run.started',
    workspace_id: plan.workspaceId,
    channel_id: plan.plannerChannelId,
    payload: {
      planId: plan.id,
      subtaskId: currentSubtask.id,
      run: subtaskRun,
    },
  });

  const abortController = new AbortController();
  const exec: ActiveSubtaskExecution = {
    planId: plan.id,
    subtaskId: currentSubtask.id,
    subtaskRunId: subtaskRun.id,
    sessionId,
    adapterId,
    runId: null,
    awaitingPermission: false,
    controlAction: null,
    abortController,
    verifyAbortController: null,
    promise: Promise.resolve(),
  };

  const runPromise = runSubtaskLifecycleImpl(
    ctx,
    plan,
    runningSubtask,
    subtaskRun,
    exec,
    model,
    workspace.repoPath,
    rosterAgent?.monogram ?? null,
    subtaskWorktreeSnapshotId,
  )
    .catch(() => {
      if (!ctx.isStoreOpen() || ctx.isDisposed()) return;
      const step = ctx.ledger?.list(plan.plannerChannelId).find((s) => s.attempt === subtaskRunId);
      if (!step || ctx.subtasksRepo.findById(currentSubtask.id)?.status !== 'running') return;
      const reason = '未收到完整的运行或验证回执，已暂停并保留现场。';
      if (!ctx.ledger?.advance(step, { phase: 'blocked', reason })) return;
      ctx.subtaskRunsRepo.update(subtaskRunId, {
        status: 'failed',
        failureReason: 'error',
        errorMessage: reason,
        finishedAt: ctx.now(),
      });
      const paused = ctx.subtasksRepo.update(currentSubtask.id, {
        status: 'paused',
        latestSummary: reason,
        updatedAt: ctx.now(),
      });
      if (paused)
        ctx.safePublish({
          event_type: 'subtask.status_changed',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          payload: { planId: plan.id, subtask: paused, previousStatus: 'running' },
        });
    })
    .finally(() => {
      if (ctx.activeSubtasks.get(currentSubtask.id) === exec) {
        ctx.activeSubtasks.delete(currentSubtask.id);
      }
      ctx.scheduleAsyncReschedule();
      ctx.notifyChannelTurnIdleIfReady(plan.plannerChannelId);
    });

  exec.promise = runPromise;
  ctx.activeSubtasks.set(currentSubtask.id, exec);
  return true;
}
