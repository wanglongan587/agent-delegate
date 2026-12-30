import { taskOrigin } from './executor-record.js';
import {
  type DelegateSubtaskOutput,
  DelegateSubtaskOutputSchema,
  EntityIdSchema,
  type ExecutionPlan,
  type IsolationMode,
  type PlannerChannel,
  type Subtask,
  type SubtaskStatus,
} from '@agent-delegate/contracts';
import { isTier1ExecutionPlan, TIER1_PLAN_SUMMARY_PREFIX } from '../../domain/plan/dag-reducer.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import { evaluateClauseTraceMatrix } from '../../domain/plan/spec-trace-policy.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  type DagOrchestratorContext,
  resolveChannelRequirementCardId,
  type StartTier1DelegationInput,
} from './dag-orchestrator-types.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

export async function startTier1DelegationImpl(
  ctx: DagOrchestratorContext,
  params: StartTier1DelegationInput,
): Promise<DelegateSubtaskOutput> {
  const { channel, workspace, plannerAgent, input } = params;
  if (workspace.repoPath === null) {
    throw new DaemonServiceError(
      400,
      'NOT_GIT_BOUND',
      `Workspace "${workspace.id}" has no directory path for subtask delegation.`,
    );
  }

  const planId = EntityIdSchema.parse(`plan_${ctx.idGenerator()}`);
  const subtaskId = EntityIdSchema.parse(`st_${ctx.idGenerator()}`);
  const timestamp = ctx.now();

  const assignee = ctx.rosterAgentsRepo.findById(input.assigneeRosterId);
  const isReadOnlyAssignee = (assignee?.permissionMode ?? 'workspace_write') === 'readonly_review';
  const isChannelWorktree =
    channel.isolationMode === 'worktree' && workspace.kind === 'git' && workspace.repoPath !== null;
  const useWorktree =
    !isChannelWorktree &&
    !isReadOnlyAssignee &&
    input.isolationPreference === 'worktree' &&
    workspace.kind === 'git' &&
    workspace.repoPath !== null;

  let channelWorktreePath: string | null = null;
  if (isChannelWorktree) {
    const channelWt = await ctx.worktreeManager.ensureDirectChannelWorktree({
      workspaceId: workspace.id,
      workspace,
      channelId: channel.id,
      worktreeInclude: workspace.worktreeInclude,
    });
    channelWorktreePath = channelWt.worktreePath;
    if (ctx.worktreeSnapshotService !== undefined) {
      const snap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: workspace.id,
        channelId: channel.id,
        worktreePath: channelWt.worktreePath,
        baseCommit: channelWt.baseCommit,
        headCommit: channelWt.baseCommit,
        branchName: `refs/delegate/channels/${channel.id}`,
        state: 'active',
      });
      if (channelWt.created) {
        await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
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

  let wt: Awaited<ReturnType<WorktreeManager['createIntegrationWorktree']>> | null = null;
  if (useWorktree) {
    const repoState = await ctx.worktreeManager.inspectRepoState(
      workspace.repoPath,
      workspace.defaultBranch ?? undefined,
    );
    const autoBaselineMode = repoState.changedFiles.length > 0 ? 'dirty_snapshot' : 'clean_head';
    wt = await ctx.worktreeManager.createIntegrationWorktree({
      planId,
      repoPath: workspace.repoPath,
      targetBranch: repoState.targetBranch,
      baselineMode: autoBaselineMode,
      worktreeInitHook: workspace.worktreeInitHook,
      worktreeInclude: workspace.worktreeInclude,
    });
  }

  const summaryText = input.parentContextSummary?.trim()
    ? `${TIER1_PLAN_SUMMARY_PREFIX}${input.parentContextSummary.trim()}`
    : `${TIER1_PLAN_SUMMARY_PREFIX}${input.title}`;

  let createdPlan: ExecutionPlan;
  let createdSubtask: Subtask;
  let updatedChannel: PlannerChannel | null;

  try {
    const requirementCardId = resolveChannelRequirementCardId(ctx.requirementCardsRepo, channel.id);
    const tx = ctx.store.withTransaction(() => {
      const plan = ctx.executionPlansRepo.create({
        id: planId,
        workspaceId: channel.workspaceId,
        plannerChannelId: channel.id,
        requirementCardId,
        plannerAgentId: plannerAgent.id,
        title: input.title,
        summary: summaryText,
        status: 'running',
        targetBranch: wt?.targetBranch ?? null,
        baseRef: wt?.baseCommit ?? null,
        baselineMode: wt?.baselineMode ?? null,
        dirtySnapshotCommit: wt?.dirtySnapshotCommit ?? null,
        integrationBranch: wt?.integrationBranch ?? null,
        integrationWorktreePath: wt?.integrationWorktreePath ?? null,
        approvedAt: timestamp,
        createdAt: timestamp,
        updatedAt: timestamp,
      });

      if (ctx.currentGroup?.(channel.workspaceId)?.classifierConfig.sources) {
        const origin = taskOrigin(ctx.messagesRepo, plan, channel);
        if (origin.sourceTaskId)
          ctx.messagesRepo.create({
            channelId: channel.id,
            senderType: 'system',
            senderAgentId: null,
            content: '已关联委派任务原文',
            metadata: { ...origin, planId: plan.id, offstage: true },
            createdAt: timestamp,
          });
      }
      const subtask = ctx.subtasksRepo.create({
        id: subtaskId,
        planId: plan.id,
        title: input.title,
        prompt: input.prompt,
        dependsOn: [],
        assigneeRosterId: input.assigneeRosterId,
        ephemeralSpec: null,
        allowPaths: [...input.allowPaths],
        verifyCommand: input.verifyCommand ?? null,
        optional: false,
        status: 'ready',
        createdAt: timestamp,
        updatedAt: timestamp,
      });

      const linkedCard =
        requirementCardId !== null
          ? (ctx.requirementCardsRepo?.findById(requirementCardId) ?? null)
          : null;
      const traceMatrix = evaluateClauseTraceMatrix({
        card: linkedCard,
        subtasks: [subtask],
        runs: [],
        evaluatedAt: timestamp,
      });
      const finalPlan =
        traceMatrix !== null
          ? (ctx.executionPlansRepo.update(plan.id, {
              clauseTraceMatrix: traceMatrix,
              updatedAt: timestamp,
            }) ?? plan)
          : plan;

      const ch = ctx.channelsRepo.update(channel.id, {
        activePlanId: finalPlan.id,
        updatedAt: timestamp,
      });

      return {
        plan: finalPlan,
        subtask,
        updatedChannel: ch !== null && ch.type === 'planner' ? ch : null,
      };
    });
    createdPlan = tx.plan;
    createdSubtask = tx.subtask;
    updatedChannel = tx.updatedChannel;
  } catch (err) {
    if (wt !== null) {
      await ctx.worktreeManager
        .cleanupPlanWorktrees({
          planId,
          repoPath: wt.repoPath,
          integrationWorktreePath: wt.integrationWorktreePath,
          integrationBranch: wt.integrationBranch,
        })
        .catch(() => {});
    }
    throw err;
  }

  if (wt !== null) {
    if (ctx.worktreeSnapshotService !== undefined) {
      const intSnap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: createdPlan.workspaceId,
        planId: createdPlan.id,
        channelId: createdPlan.plannerChannelId,
        worktreePath: wt.integrationWorktreePath,
        baseCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
        headCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
        branchName: wt.integrationBranch,
        state: 'active',
      });
      await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
        createdPlan.workspaceId,
        DEFAULT_WORKTREE_MAX_SLOTS,
        {
          repoPath: workspace.repoPath,
          protectedSnapshotIds: new Set([intSnap.id]),
        },
      );
    }
    ctx.safePublish({
      event_type: 'worktree.integration_created',
      workspace_id: createdPlan.workspaceId,
      channel_id: createdPlan.plannerChannelId,
      created_at: wt.createdAt,
      payload: {
        integrationWorktree: {
          planId: createdPlan.id,
          workspaceId: createdPlan.workspaceId,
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
        },
      },
    });
  }

  ctx.safePublish({
    event_type: 'plan.created',
    workspace_id: createdPlan.workspaceId,
    channel_id: createdPlan.plannerChannelId,
    created_at: createdPlan.createdAt,
    payload: {
      plan: createdPlan,
      subtasks: [createdSubtask],
    },
  });
  if (updatedChannel !== null) {
    ctx.safePublish({
      event_type: 'channel.updated',
      workspace_id: updatedChannel.workspaceId,
      channel_id: updatedChannel.id,
      created_at: timestamp,
      payload: { channel: updatedChannel },
    });
  }

  await ctx.scheduleReadySubtasks(createdPlan.id);

  const freshSubtask = ctx.subtasksRepo.findById(createdSubtask.id) ?? createdSubtask;
  const isolationUsed: IsolationMode = isChannelWorktree || useWorktree ? 'worktree' : 'local';

  return DelegateSubtaskOutputSchema.parse({
    delegationId: createdPlan.id,
    subtaskId: freshSubtask.id,
    status: freshSubtask.status,
    assigneeRosterId: input.assigneeRosterId,
    isolationUsed,
    summary: `Delegated "${input.title}" (${isolationUsed}) as subtask ${freshSubtask.id} in plan ${createdPlan.id}.`,
    worktreePath:
      freshSubtask.subtaskWorktreePath ??
      (isChannelWorktree
        ? channelWorktreePath
        : isolationUsed === 'local'
          ? workspace.repoPath
          : null),
  });
}

export async function cancelTier1PlanImpl(
  ctx: DagOrchestratorContext,
  planId: string,
  reason = 'Cancelled unfinished Tier-1 delegation',
): Promise<void> {
  const plan = ctx.executionPlansRepo.findById(planId);
  if (plan === null || !isTier1ExecutionPlan(plan) || !isPlanNonTerminalActiveStatus(plan.status)) {
    return;
  }

  ctx.beginPlanCancellation(plan.id);
  try {
    await ctx.abortPlanExecutions(plan.id, 'cancel');
    const subtasks = ctx.subtasksRepo.listByPlan(plan.id);
    for (const st of subtasks) {
      await ctx.disposeSubtaskSession(st);
    }

    const workspace = ctx.workspacesRepo.findById(plan.workspaceId);
    let cleanedWorktreePaths: string[] = [];
    if (
      workspace !== null &&
      workspace.repoPath !== null &&
      (plan.integrationBranch !== null || plan.integrationWorktreePath !== null)
    ) {
      const cleanup = await ctx.worktreeManager.cleanupPlanWorktrees({
        planId: plan.id,
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        integrationBranch: plan.integrationBranch,
        subtaskWorktrees: subtasks
          .filter((s) => s.subtaskWorktreePath !== null && s.subtaskBranch !== null)
          .map((s) => ({
            subtaskWorktreePath: s.subtaskWorktreePath!,
            subtaskBranch: s.subtaskBranch!,
          })),
      });
      cleanedWorktreePaths = [...cleanup.cleanedWorktreePaths];
      if (ctx.worktreeSnapshotService !== undefined) {
        ctx.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'abandoned');
      }
    }

    const timestamp = ctx.now();
    const { updatedPlan, cancelledSubtasks, updatedChannel } = ctx.store.withTransaction(() => {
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
      const nextCh =
        ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
          ? ctx.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
          : null;

      return { updatedPlan: nextPlan, cancelledSubtasks: changed, updatedChannel: nextCh };
    });

    for (const item of cancelledSubtasks) {
      ctx.safePublish({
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
      ctx.safePublish({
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
    ctx.safePublish({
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
        reason,
      },
    });
    if (updatedChannel !== null) {
      ctx.safePublish({
        event_type: 'channel.updated',
        workspace_id: updatedChannel.workspaceId,
        channel_id: updatedChannel.id,
        created_at: timestamp,
        payload: { channel: updatedChannel },
      });
    }
  } finally {
    ctx.endPlanCancellation(plan.id);
  }
}
