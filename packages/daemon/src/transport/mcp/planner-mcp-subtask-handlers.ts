import fs from 'node:fs';
import {
  type DelegateSubtaskInput,
  DelegateSubtaskInputSchema,
  type DelegateSubtaskOutput,
  findAllowPathOverlaps,
  formatAllowPathOverlaps,
  type InspectSubtaskInput,
  type InspectSubtaskOutput,
  type ReportSubtaskImpedimentInput,
  type ReportSubtaskImpedimentOutput,
  type ReviewSubtaskInput,
  type ReviewSubtaskOutput,
  type RosterAgent,
  type SubmitFinalDeliveryInput,
  type SubmitFinalDeliveryOutput,
  validateFinalDeliveryReadiness,
} from '@agent-delegate/contracts';
import { reportSubtaskImpedimentImpl } from '../../application/plans/plan-subtask-actions.js';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import type { ActiveMcpSessionPort as ActiveMcpSession } from '../../ports/runtime.js';
import {
  isNonBlockingDeliveredPrPlan,
  isSubtaskAssigneeReadOnly,
  type PlannerMcpRuntimeContext,
  resolveActivePlanForSession,
  validateAssigneeSpec,
} from './planner-mcp-shared.js';

export async function handleInspectSubtask(
  ctx: PlannerMcpRuntimeContext,
  input: InspectSubtaskInput,
  session: ActiveMcpSession,
): Promise<InspectSubtaskOutput> {
  const { deps } = ctx;
  const subtask = deps.subtasksRepo.findById(input.subtaskId);
  if (subtask === null) {
    throw new Error(`Subtask "${input.subtaskId}" was not found.`);
  }
  const plan = deps.executionPlansRepo.findById(subtask.planId);
  if (plan === null) {
    throw new Error(`ExecutionPlan "${subtask.planId}" was not found.`);
  }
  if (session.channelId !== null && plan.plannerChannelId !== session.channelId) {
    throw new Error(
      `Subtask "${subtask.id}" does not belong to planner channel "${session.channelId}".`,
    );
  }
  const workspace = deps.workspacesRepo.findById(plan.workspaceId);
  if (workspace === null) {
    throw new Error(`Workspace "${plan.workspaceId}" was not found.`);
  }

  let assignee: InspectSubtaskOutput['assignee'];
  if (subtask.assigneeRosterId !== null) {
    const agent: RosterAgent | null = deps.rosterAgentsRepo.findById(subtask.assigneeRosterId);
    if (agent === null) {
      throw new Error(`RosterAgent "${subtask.assigneeRosterId}" was not found.`);
    }
    assignee = {
      kind: 'roster',
      rosterAgentId: agent.id,
      displayName: agent.displayName,
      adapterId: agent.adapterId,
    };
  } else {
    assignee = {
      kind: 'ephemeral',
      spec: subtask.ephemeralSpec!,
    };
  }

  const runs = deps.subtaskRunsRepo.listBySubtask(subtask.id);
  const latestRun = runs[runs.length - 1] ?? null;

  let changedPaths: string[] = [];
  let gitDiff: string | null = null;
  let diffTruncated = false;

  if (
    subtask.baseCommit !== null &&
    subtask.subtaskBranch !== null &&
    subtask.subtaskWorktreePath !== null &&
    (fs.existsSync(subtask.subtaskWorktreePath) ||
      workspace.repoPath !== null ||
      plan.integrationWorktreePath !== null)
  ) {
    const diff = await deps.worktreeManager.getSubtaskDiff({
      ...(workspace.repoPath !== null ? { repoPath: workspace.repoPath } : {}),
      subtaskId: subtask.id,
      integrationWorktreePath: plan.integrationWorktreePath,
      subtaskWorktreePath: subtask.subtaskWorktreePath,
      subtaskBranch: subtask.subtaskBranch,
      baseCommit: subtask.baseCommit,
      mergedCommit: subtask.mergedCommit,
      ...(plan.integrationBranch !== null ? { integrationBranch: plan.integrationBranch } : {}),
      statOnly: !input.includeDiff,
    });
    changedPaths = diff.files.map((f) => f.path);
    gitDiff = input.includeDiff ? diff.unifiedDiff : null;
    diffTruncated = diff.truncated;
  }

  const logPage =
    latestRun !== null
      ? deps.orchestrator.readSubtaskRunLogPage(latestRun, {
          tailLines: input.logTailLines,
          ...(input.logOffsetLines !== undefined ? { offsetLines: input.logOffsetLines } : {}),
        })
      : { entries: [], logPath: null, totalLines: 0, hasMore: false };

  return {
    subtaskId: subtask.id,
    planId: subtask.planId,
    title: subtask.title,
    status: subtask.status,
    assignee,
    allowPaths: [...subtask.allowPaths],
    attemptCount: runs.length,
    summary: subtask.latestSummary ?? latestRun?.summary ?? null,
    verifyCommand: subtask.verifyCommand,
    verifyExitCode: latestRun?.verifyExitCode ?? null,
    verifyOutputTail: latestRun?.verifyOutputTail ?? null,
    changedPaths,
    outOfScopePaths: latestRun !== null ? [...latestRun.outOfScopePaths] : [],
    gitDiff,
    diffTruncated,
    logTail: logPage.entries.map((entry) => entry.text),
    logPath: logPage.logPath,
    logTotalLines: logPage.totalLines,
    logHasMore: logPage.hasMore,
  };
}

export async function handleReportSubtaskImpediment(
  ctx: PlannerMcpRuntimeContext,
  input: ReportSubtaskImpedimentInput,
  session: ActiveMcpSession,
): Promise<ReportSubtaskImpedimentOutput> {
  return reportSubtaskImpedimentImpl(
    {
      ...ctx.deps,
      permissionRequestsRepo: ctx.deps.orchestrator.getPermissionRequestsRepo(),
      now: ctx.now,
    },
    input,
    session,
  );
}

export async function handleReviewSubtask(
  ctx: PlannerMcpRuntimeContext,
  input: ReviewSubtaskInput,
  session: ActiveMcpSession,
): Promise<ReviewSubtaskOutput> {
  const { deps, now } = ctx;
  const subtask = deps.subtasksRepo.findById(input.subtaskId);
  if (subtask === null) {
    throw new Error(`Subtask "${input.subtaskId}" was not found.`);
  }
  const plan = deps.executionPlansRepo.findById(subtask.planId);
  if (plan === null) {
    throw new Error(`ExecutionPlan "${subtask.planId}" was not found.`);
  }
  if (session.channelId !== null && plan.plannerChannelId !== session.channelId) {
    throw new Error(
      `Subtask "${subtask.id}" does not belong to planner channel "${session.channelId}".`,
    );
  }
  if (plan.status !== 'running') {
    throw new Error(
      `Cannot review subtask "${subtask.id}" while plan "${plan.id}" is in status "${plan.status}".`,
    );
  }
  if (subtask.status !== 'awaiting_review' && subtask.status !== 'merge_conflict') {
    throw new Error(`Cannot review subtask "${subtask.id}" while in status "${subtask.status}".`);
  }

  const workspace = deps.workspacesRepo.findById(plan.workspaceId);
  if (workspace === null) {
    throw new Error(`Workspace "${plan.workspaceId}" was not found.`);
  }
  const isWorktreePlan =
    workspace.repoPath !== null &&
    plan.integrationWorktreePath !== null &&
    plan.integrationBranch !== null;

  const timestamp = now();

  if (input.verdict === 'accept_and_merge') {
    const runs = deps.subtaskRunsRepo.listBySubtask(subtask.id);
    const latestRun = runs[runs.length - 1] ?? null;
    const hasVerifyCommand =
      subtask.verifyCommand !== null && subtask.verifyCommand.trim().length > 0;
    if (hasVerifyCommand) {
      if (latestRun === null) {
        throw new Error(
          `Cannot accept_and_merge subtask "${subtask.id}": configured verifyCommand has not run yet.`,
        );
      }
      if (latestRun.verifyExitCode !== 0) {
        throw new Error(
          `Cannot accept_and_merge subtask "${subtask.id}": latest verification failed (verifyExitCode=${String(latestRun.verifyExitCode)}). Use verdict="request_changes" or "reassign" instead.`,
        );
      }
    }
    if (
      latestRun !== null &&
      (latestRun.status === 'failed' ||
        (latestRun.verifyExitCode !== null && latestRun.verifyExitCode !== 0))
    ) {
      throw new Error(
        `Cannot accept_and_merge subtask "${subtask.id}": latest run failed or returned non-zero verifyExitCode (${String(latestRun.verifyExitCode)}).`,
      );
    }

    if (!isWorktreePlan) {
      const feedback = input.feedback?.trim() ? input.feedback.trim() : null;
      const mergedSubtask =
        deps.subtasksRepo.update(subtask.id, {
          status: 'merged',
          latestReviewFeedback: feedback ?? subtask.latestReviewFeedback,
          updatedAt: timestamp,
        }) ?? subtask;

      await deps.orchestrator.disposeSubtaskSession(subtask);
      deps.eventBus.publish({
        event_type: 'subtask.review_recorded',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtask: mergedSubtask,
          verdict: 'accept_and_merge',
          reviewerFeedback: feedback,
          mergedCommit: null,
        },
      });
      deps.eventBus.publish({
        event_type: 'subtask.status_changed',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtask: mergedSubtask,
          previousStatus: subtask.status,
        },
      });

      deps.orchestrator.advanceReadySubtasks(plan.id);
      await deps.orchestrator.scheduleReadySubtasks(plan.id);

      return {
        outcome: 'merged',
        subtaskId: subtask.id,
        subtaskStatus: 'merged',
        mergedCommit: 'local',
        worktreeCleaned: false,
      };
    }

    if (
      subtask.subtaskWorktreePath === null ||
      subtask.subtaskBranch === null ||
      subtask.baseCommit === null
    ) {
      throw new Error(`Subtask "${subtask.id}" has no worktree metadata to merge.`);
    }

    const mergeResult = await deps.worktreeManager.acceptAndMergeSubtask({
      planId: plan.id,
      subtaskId: subtask.id,
      repoPath: workspace.repoPath!,
      integrationWorktreePath: plan.integrationWorktreePath!,
      integrationBranch: plan.integrationBranch!,
      subtaskWorktreePath: subtask.subtaskWorktreePath,
      subtaskBranch: subtask.subtaskBranch,
      baseCommit: subtask.baseCommit,
      allowPaths: subtask.allowPaths,
      cleanupSubtaskWorktree: false,
    });

    if (mergeResult.outcome === 'allow_paths_violation') {
      const message = `Out-of-scope edits detected outside allowPaths: ${mergeResult.outOfScopePaths.join(', ')}`;
      const updated =
        deps.subtasksRepo.update(subtask.id, {
          status: 'merge_conflict',
          latestReviewFeedback: message,
          updatedAt: timestamp,
        }) ?? subtask;

      deps.eventBus.publish({
        event_type: 'subtask.status_changed',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtask: updated,
          previousStatus: subtask.status,
        },
      });

      return {
        outcome: 'allow_paths_violation',
        subtaskId: subtask.id,
        subtaskStatus: 'merge_conflict',
        outOfScopePaths: [...mergeResult.outOfScopePaths],
        message,
      };
    }

    if (mergeResult.outcome === 'merge_conflict') {
      const updated =
        deps.subtasksRepo.update(subtask.id, {
          status: 'merge_conflict',
          latestReviewFeedback: mergeResult.conflictDetails,
          updatedAt: timestamp,
        }) ?? subtask;

      deps.eventBus.publish({
        event_type: 'worktree.merge_conflict',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtaskId: subtask.id,
          integrationBranch: plan.integrationBranch,
          subtaskBranch: subtask.subtaskBranch,
          conflictFiles: [...mergeResult.conflictFiles],
        },
      });
      deps.eventBus.publish({
        event_type: 'subtask.status_changed',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtask: updated,
          previousStatus: subtask.status,
        },
      });

      return {
        outcome: 'merge_conflict',
        subtaskId: subtask.id,
        subtaskStatus: 'merge_conflict',
        conflictFiles: [...mergeResult.conflictFiles],
        conflictDetails: mergeResult.conflictDetails,
      };
    }

    const feedback = input.feedback?.trim() ? input.feedback.trim() : null;
    const mergedSubtask =
      deps.subtasksRepo.update(subtask.id, {
        status: 'merged',
        mergedCommit: mergeResult.mergedCommit,
        latestReviewFeedback: feedback ?? subtask.latestReviewFeedback,
        updatedAt: timestamp,
      }) ?? subtask;

    await deps.orchestrator.disposeSubtaskSession(subtask);
    const cleanupRes = await deps.worktreeManager.cleanupSubtaskWorktree({
      planId: plan.id,
      subtaskId: subtask.id,
      repoPath: workspace.repoPath!,
      subtaskWorktreePath: subtask.subtaskWorktreePath,
      subtaskBranch: subtask.subtaskBranch,
    });
    const worktreeCleaned = cleanupRes.cleanedWorktreePaths.length > 0;

    deps.eventBus.publish({
      event_type: 'subtask.review_recorded',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtask: mergedSubtask,
        verdict: 'accept_and_merge',
        reviewerFeedback: feedback,
        mergedCommit: mergeResult.mergedCommit,
      },
    });
    deps.eventBus.publish({
      event_type: 'subtask.status_changed',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtask: mergedSubtask,
        previousStatus: subtask.status,
      },
    });
    if (worktreeCleaned) {
      deps.eventBus.publish({
        event_type: 'worktree.cleaned',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtaskId: subtask.id,
          worktreePath: subtask.subtaskWorktreePath,
          branchName: subtask.subtaskBranch,
        },
      });
    }

    deps.orchestrator.advanceReadySubtasks(plan.id);
    await deps.orchestrator.scheduleReadySubtasks(plan.id);

    return {
      outcome: 'merged',
      subtaskId: subtask.id,
      subtaskStatus: 'merged',
      mergedCommit: mergeResult.mergedCommit,
      worktreeCleaned,
    };
  }

  if (input.verdict === 'request_changes') {
    const feedback = input.feedback?.trim() ?? '';
    if (feedback.length === 0) {
      throw new Error('Non-empty feedback is required when verdict is "request_changes".');
    }

    let effectiveFeedback = feedback;
    let nextBaseCommit = subtask.baseCommit;

    if (
      isWorktreePlan &&
      subtask.status === 'merge_conflict' &&
      subtask.subtaskWorktreePath !== null &&
      subtask.subtaskBranch !== null &&
      fs.existsSync(subtask.subtaskWorktreePath)
    ) {
      const syncRes = await deps.worktreeManager.syncSubtaskWorktreeWithIntegration({
        planId: plan.id,
        subtaskId: subtask.id,
        repoPath: workspace.repoPath!,
        integrationWorktreePath: plan.integrationWorktreePath!,
        integrationBranch: plan.integrationBranch!,
        subtaskWorktreePath: subtask.subtaskWorktreePath,
        subtaskBranch: subtask.subtaskBranch,
        allowPaths: subtask.allowPaths,
      });
      if (syncRes.outcome === 'merged_clean') {
        nextBaseCommit = syncRes.newBaseCommit;
        effectiveFeedback = `${feedback}\n\n[Worktree Sync] Merged latest "${plan.integrationBranch}" (${syncRes.newBaseCommit.slice(0, 12)}) cleanly into your subtask branch; verify changes and tests before finishing.`;
      } else if (syncRes.outcome === 'conflict_marked') {
        nextBaseCommit = syncRes.newBaseCommit;
        const filesLabel = syncRes.conflictFiles.join(', ') || '(see git status)';
        effectiveFeedback = `${feedback}\n\n[Worktree Sync] Merged latest "${plan.integrationBranch}" (${syncRes.newBaseCommit.slice(0, 12)}) into your subtask branch with conflict markers in: ${filesLabel}. Resolve all <<<<<<< / ======= / >>>>>>> conflict markers cleanly within your allow_paths and re-run verification.`;
      } else {
        const filesLabel = syncRes.conflictFiles.join(', ') || '(unknown)';
        effectiveFeedback = `${feedback}\n\n[Worktree Sync] Merge with latest "${plan.integrationBranch}" (${syncRes.newBaseCommit.slice(0, 12)}) hit conflicts outside allow_paths (${filesLabel}); please align your changes within allow_paths.`;
      }
    }

    const updated =
      deps.subtasksRepo.update(subtask.id, {
        status: 'changes_requested',
        ...(nextBaseCommit !== subtask.baseCommit ? { baseCommit: nextBaseCommit } : {}),
        latestReviewFeedback: effectiveFeedback,
        updatedAt: timestamp,
      }) ?? subtask;

    deps.eventBus.publish({
      event_type: 'subtask.review_recorded',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtask: updated,
        verdict: 'request_changes',
        reviewerFeedback: effectiveFeedback,
        mergedCommit: null,
      },
    });
    deps.eventBus.publish({
      event_type: 'subtask.status_changed',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtask: updated,
        previousStatus: subtask.status,
      },
    });

    await deps.orchestrator.scheduleReadySubtasks(plan.id);

    return {
      outcome: 'scheduled_changes',
      subtaskId: subtask.id,
      subtaskStatus: 'changes_requested',
      turnDirective: 'end_turn_and_await_wakeup',
    };
  }

  const reassignTo = input.reassignTo;
  if (reassignTo === undefined) {
    throw new Error('reassignTo is required when verdict is "reassign".');
  }
  const feedback = input.feedback?.trim() ?? '';
  if (feedback.length === 0) {
    throw new Error('Non-empty feedback is required when verdict is "reassign".');
  }
  validateAssigneeSpec(deps, reassignTo);

  await deps.orchestrator.disposeSubtaskSession(subtask);

  const keepChanges = reassignTo.keepChanges ?? false;
  let nextBaseCommit = subtask.baseCommit;
  let nextSubtaskBranch = subtask.subtaskBranch;
  let nextSubtaskWorktreePath = subtask.subtaskWorktreePath;

  if (
    isWorktreePlan &&
    !keepChanges &&
    subtask.subtaskWorktreePath !== null &&
    fs.existsSync(subtask.subtaskWorktreePath)
  ) {
    const resetRes = await deps.worktreeManager.resetSubtaskWorktree({
      planId: plan.id,
      subtaskId: subtask.id,
      repoPath: workspace.repoPath!,
      integrationWorktreePath: plan.integrationWorktreePath!,
      integrationBranch: plan.integrationBranch!,
      worktreeInitHook: workspace.worktreeInitHook,
    });
    nextBaseCommit = resetRes.baseCommit;
    nextSubtaskBranch = resetRes.subtaskBranch;
    nextSubtaskWorktreePath = resetRes.subtaskWorktreePath;
  }

  const updated =
    deps.subtasksRepo.update(subtask.id, {
      assigneeRosterId: reassignTo.assigneeRosterId ?? null,
      ephemeralSpec: reassignTo.ephemeralSpec ?? null,
      cliSessionId: null,
      sandboxPath: null,
      baseCommit: nextBaseCommit,
      subtaskBranch: nextSubtaskBranch,
      subtaskWorktreePath: nextSubtaskWorktreePath,
      latestReviewFeedback: feedback,
      status: 'changes_requested',
      updatedAt: timestamp,
    }) ?? subtask;

  deps.eventBus.publish({
    event_type: 'subtask.review_recorded',
    workspace_id: plan.workspaceId,
    channel_id: plan.plannerChannelId,
    payload: {
      planId: plan.id,
      subtask: updated,
      verdict: 'reassign',
      reviewerFeedback: feedback,
      mergedCommit: null,
    },
  });
  deps.eventBus.publish({
    event_type: 'subtask.status_changed',
    workspace_id: plan.workspaceId,
    channel_id: plan.plannerChannelId,
    payload: {
      planId: plan.id,
      subtask: updated,
      previousStatus: subtask.status,
    },
  });

  await deps.orchestrator.scheduleReadySubtasks(plan.id);

  return {
    outcome: 'scheduled_reassign',
    subtaskId: subtask.id,
    subtaskStatus: 'changes_requested',
    keepChanges,
    turnDirective: 'end_turn_and_await_wakeup',
  };
}

export async function handleSubmitFinalDelivery(
  ctx: PlannerMcpRuntimeContext,
  input: SubmitFinalDeliveryInput,
  session: ActiveMcpSession,
): Promise<SubmitFinalDeliveryOutput> {
  const { deps, now } = ctx;
  const plan = resolveActivePlanForSession(deps, session);
  if (plan.status !== 'running') {
    throw new Error(
      `Cannot submit final delivery for plan "${plan.id}" while in status "${plan.status}".`,
    );
  }
  const workspace = deps.workspacesRepo.findById(plan.workspaceId);
  if (workspace === null || workspace.repoPath === null) {
    throw new Error(`Workspace "${plan.workspaceId}" has no bound directory.`);
  }

  const isWorktreePlan =
    plan.integrationBranch !== null && plan.targetBranch !== null && plan.baseRef !== null;

  const subtasks = deps.subtasksRepo.listByPlan(plan.id);
  const readiness = validateFinalDeliveryReadiness(subtasks);
  if (!readiness.ok) {
    throw new Error(readiness.message);
  }

  const diff = isWorktreePlan
    ? await deps.worktreeManager.getPlanDiff({
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: plan.baseRef!,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch!,
        statOnly: true,
      })
    : null;

  const timestamp = now();
  const updatedPlan =
    deps.executionPlansRepo.update(plan.id, {
      status: 'ready_to_merge',
      deliverySummary: input.summary,
      verificationNotes: input.verificationNotes,
      updatedAt: timestamp,
    }) ?? plan;

  let eventReadiness:
    { mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean } | undefined;
  if (isWorktreePlan && plan.integrationWorktreePath !== null) {
    try {
      const computed = await deps.worktreeManager.getMergeReadiness({
        planId: plan.id,
        repoPath: workspace.repoPath,
        targetBranch: plan.targetBranch!,
        integrationBranch: plan.integrationBranch!,
        integrationWorktreePath: plan.integrationWorktreePath,
      });
      eventReadiness = {
        mainAhead: computed.mainAhead,
        conflictFiles: [...computed.conflictFiles],
        conflictCheckSupported: computed.conflictCheckSupported,
      };
    } catch {
      eventReadiness = undefined;
    }
  }

  deps.eventBus.publish({
    event_type: 'plan.status_changed',
    workspace_id: updatedPlan.workspaceId,
    channel_id: updatedPlan.plannerChannelId,
    created_at: timestamp,
    payload: {
      planId: updatedPlan.id,
      workspaceId: updatedPlan.workspaceId,
      plannerChannelId: updatedPlan.plannerChannelId,
      previousStatus: plan.status,
      status: 'ready_to_merge',
      ...(eventReadiness !== undefined ? { readiness: eventReadiness } : {}),
    },
  });

  const mergedSubtaskIds = subtasks.filter((s) => s.status === 'merged').map((s) => s.id);

  return {
    planId: updatedPlan.id,
    status: 'ready_to_merge',
    integrationBranch: plan.integrationBranch ?? 'local',
    targetBranch: plan.targetBranch ?? 'local',
    mergedSubtaskIds,
    totalChangedFiles: diff?.files.length ?? 0,
    turnDirective: 'delivery_submitted',
  };
}

export async function handleDelegateSubtask(
  ctx: PlannerMcpRuntimeContext,
  input: DelegateSubtaskInput,
  session: ActiveMcpSession,
): Promise<DelegateSubtaskOutput> {
  const { deps } = ctx;
  const parsed = DelegateSubtaskInputSchema.parse(input);
  if (session.channelId === null) {
    throw new Error('Planner MCP session must be bound to a planner channel.');
  }
  const channel = deps.channelsRepo.findById(session.channelId);
  if (channel === null || channel.type !== 'planner') {
    throw new Error(`Planner channel "${session.channelId}" was not found.`);
  }
  if (session.workspaceId !== null && channel.workspaceId !== session.workspaceId) {
    throw new Error('Planner MCP session workspace mismatch.');
  }
  const workspace = deps.workspacesRepo.findById(channel.workspaceId);
  if (workspace === null) {
    throw new Error(`Workspace "${channel.workspaceId}" was not found.`);
  }

  const plannerAgentId = session.agentId ?? channel.plannerAgentId ?? channel.defaultRoleId;
  if (plannerAgentId === null) {
    throw new Error(`Planner channel "${channel.id}" has no assigned plannerAgentId.`);
  }
  const plannerAgent = deps.rosterAgentsRepo.findById(plannerAgentId);
  if (plannerAgent === null || !plannerAgent.enabled) {
    throw new Error(`Planner RosterAgent "${plannerAgentId}" was not found or is disabled.`);
  }
  deps.orchestrator.assertPlannerAgentCompatible(plannerAgent);

  validateAssigneeSpec(deps, { assigneeRosterId: parsed.assigneeRosterId });

  const existingPlans = deps.executionPlansRepo.listByChannel(channel.id);
  const blockingTier2Plan = existingPlans.find(
    (p) =>
      !isTier1ExecutionPlan(p) &&
      isPlanNonTerminalActiveStatus(p.status) &&
      !isNonBlockingDeliveredPrPlan(p),
  );
  if (blockingTier2Plan !== undefined) {
    throw new Error(
      `Planner channel "${channel.id}" already has an active Tier-2 plan "${blockingTier2Plan.id}" in status "${blockingTier2Plan.status}".`,
    );
  }

  const activeTier1Plans = existingPlans.filter(
    (p) => isTier1ExecutionPlan(p) && isPlanNonTerminalActiveStatus(p.status),
  );

  if (activeTier1Plans.length > 0) {
    if (parsed.allowPaths.length === 0) {
      for (const tier1Plan of activeTier1Plans) {
        await deps.orchestrator.cancelTier1Plan(
          tier1Plan.id,
          'Superseded by unscoped delegate_subtask call',
        );
      }
    } else {
      const runningScopedNodes: Array<{
        readonly id: string;
        readonly allowPaths: readonly string[];
        readonly readOnly: boolean;
      }> = [];
      for (const tier1Plan of activeTier1Plans) {
        const subs = deps.subtasksRepo.listByPlan(tier1Plan.id);
        const activeSubs = subs.filter(
          (s) =>
            deps.orchestrator.isSubtaskActive(s.id) ||
            s.status === 'pending' ||
            s.status === 'ready' ||
            s.status === 'running' ||
            s.status === 'changes_requested',
        );
        if (activeSubs.length === 0) {
          continue;
        }
        if (activeSubs.some((s) => s.allowPaths.length === 0)) {
          await deps.orchestrator.cancelTier1Plan(
            tier1Plan.id,
            'Superseded by scoped delegate_subtask call',
          );
          continue;
        }
        for (const s of activeSubs) {
          runningScopedNodes.push({
            id: s.id,
            allowPaths: s.allowPaths,
            readOnly: isSubtaskAssigneeReadOnly(deps.rosterAgentsRepo, s.assigneeRosterId),
          });
        }
      }

      if (runningScopedNodes.length > 0) {
        const overlaps = findAllowPathOverlaps([
          ...runningScopedNodes,
          {
            id: 'incoming_delegate_subtask',
            allowPaths: parsed.allowPaths,
            readOnly: isSubtaskAssigneeReadOnly(deps.rosterAgentsRepo, parsed.assigneeRosterId),
          },
        ]);
        if (overlaps.length > 0) {
          throw new Error(
            `Concurrent delegate_subtask allowPaths overlap with active Tier-1 subtask: ${formatAllowPathOverlaps(overlaps)}. Combine overlapping edits into one subtask or wait for the active subtask to finish.`,
          );
        }
      }
    }
  }

  return deps.orchestrator.startTier1Delegation({
    channel,
    workspace,
    plannerAgent,
    input: parsed,
  });
}
