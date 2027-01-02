import {
  countVerifyFailures,
  type CreatePlanPrRequest,
  CreatePlanPrRequestSchema,
  type CreatePlanPrResponse,
  CreatePlanPrResponseSchema,
  extractRejectedHunksPatch,
  GetPlanDiffQuerySchema,
  type HighRiskDiffFuseReport,
  type MergePlanRequest,
  MergePlanRequestSchema,
  type MergePlanResponse,
  MergePlanResponseSchema,
  parsePlanDiffToScopedDiff,
  type PlanDiffResponse,
  PlanDiffResponseSchema,
  type PlanReviewStateResponse,
  PlanReviewStateResponseSchema,
  SetHunkDecisionRequestSchema,
  type SetHunkDecisionResponse,
  SetHunkDecisionResponseSchema,
} from '@agent-delegate/contracts';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { computeFuse, enforceDeliveryGates, resolveHeadShas } from './plan-delivery-gates.js';
import {
  assertPlanWorktreesAvailable,
  parsePlanEntityId,
  type PlanServiceContext,
  requirePlan,
  requireSubtask,
  requireWorkspace,
  rethrowWorktreeError,
} from './plan-service-helpers.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

export async function getPlanDiffImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawQuery?: unknown,
): Promise<PlanDiffResponse> {
  const plan = requirePlan(ctx, planId);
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
    const subtask = requireSubtask(ctx, query.subtaskId);
    if (subtask.planId !== plan.id) {
      throw new DaemonServiceError(
        404,
        'SUBTASK_NOT_FOUND',
        `Subtask "${subtask.id}" does not belong to plan "${plan.id}".`,
      );
    }
    return ctx.getSubtaskDiff(subtask.id, { statOnly: query.statOnly });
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

  assertPlanWorktreesAvailable(plan);
  const workspace = requireWorkspace(ctx, plan.workspaceId);
  if (workspace.repoPath === null || plan.baseRef === null || plan.integrationBranch === null) {
    throw new DaemonServiceError(
      409,
      'WORKTREE_NOT_INITIALIZED',
      `Plan "${plan.id}" does not have an initialized Git integration worktree.`,
    );
  }

  try {
    const diff = await ctx.worktreeManager.getPlanDiff({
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

export async function setHunkDecisionImpl(
  ctx: PlanServiceContext,
  planId: string,
  hunkKey: string,
  rawInput?: unknown,
): Promise<SetHunkDecisionResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
  if (typeof hunkKey !== 'string' || hunkKey.trim().length === 0) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'hunkKey must be a non-empty string.');
  }
  const parsed = SetHunkDecisionRequestSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid hunk decision request.', {
      details: parsed.error.issues,
    });
  }
  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
    if (plan.status !== 'ready_to_merge') {
      throw new DaemonServiceError(
        409,
        'INVALID_PLAN_STATUS',
        `Hunk decisions can only be made while plan "${plan.id}" is "ready_to_merge" (current: "${plan.status}").`,
      );
    }
    const diff = await getPlanDiffImpl(ctx, validPlanId, { statOnly: false });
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
    const timestamp = ctx.now();
    if (parsed.data.decision === null) {
      ctx.planHunkDecisionsRepo.delete(validPlanId, hunkKey);
    } else {
      ctx.planHunkDecisionsRepo.upsert(
        validPlanId,
        hunkKey,
        parsed.data.decision,
        timestamp,
        parsed.data.viaBulk,
      );
    }
    const decisions = ctx.planHunkDecisionsRepo.listByPlan(validPlanId);
    return SetHunkDecisionResponseSchema.parse({
      planId: validPlanId,
      hunkKey,
      decision: parsed.data.decision,
      decisions,
    });
  });
}

export async function getPlanReviewStateImpl(
  ctx: PlanServiceContext,
  planId: string,
): Promise<PlanReviewStateResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
  const plan = requirePlan(ctx, validPlanId);
  const decisions = ctx.planHunkDecisionsRepo.listByPlan(validPlanId);
  const workspace = ctx.workspacesRepo.findById(plan.workspaceId);
  const isGitPlan =
    workspace?.repoPath != null &&
    plan.integrationBranch !== null &&
    plan.targetBranch !== null &&
    plan.integrationWorktreePath !== null &&
    ctx.localFs.exists(plan.integrationWorktreePath);
  let mergeReadiness: PlanReviewStateResponse['mergeReadiness'] = null;
  let highRiskFuse: HighRiskDiffFuseReport | null = null;
  if (isGitPlan) {
    try {
      const [readiness, shas] = await Promise.all([
        ctx.worktreeManager.getMergeReadiness({
          planId: validPlanId,
          repoPath: workspace!.repoPath!,
          targetBranch: plan.targetBranch!,
          integrationBranch: plan.integrationBranch!,
          integrationWorktreePath: plan.integrationWorktreePath,
        }),
        resolveHeadShas(ctx, workspace!.repoPath!, plan),
      ]);
      mergeReadiness = {
        mainAhead: readiness.mainAhead,
        conflictFiles: [...readiness.conflictFiles],
        conflictCheckSupported: readiness.conflictCheckSupported,
        checkedAt: ctx.now(),
        integrationHeadSha: shas.integrationHeadSha,
        targetHeadSha: shas.targetHeadSha,
      };
      highRiskFuse = await computeFuse(
        ctx,
        workspace!.repoPath!,
        plan.dirtySnapshotCommit ?? plan.baseRef,
        shas.integrationHeadSha,
      );
    } catch {
      mergeReadiness = null;
      highRiskFuse = null;
    }
  }
  return PlanReviewStateResponseSchema.parse({
    planId: validPlanId,
    decisions,
    bulkAccepted: ctx.planHunkDecisionsRepo.hasBulkAccepted(validPlanId),
    mergeReadiness,
    highRiskFuse,
  });
}

export async function mergePlanImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawInput?: unknown,
): Promise<MergePlanResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
  const parsed = MergePlanRequestSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid merge plan request.', {
      details: parsed.error.issues,
    });
  }
  const body: MergePlanRequest = parsed.data;

  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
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
      const localSubs = ctx.subtasksRepo.listByPlan(plan.id);
      const localFail = countVerifyFailures(
        localSubs,
        localSubs.flatMap((s) => ctx.subtaskRunsRepo.listBySubtask(s.id)),
      );
      if (localFail > 0 && !body.forceMergeReason?.trim()) {
        throw new DaemonServiceError(
          409,
          'MERGE_GATE_BLOCKED',
          `${localFail} 个子任务验证失败，必须填写 forceMergeReason。`,
        );
      }
      for (const st of localSubs) {
        await ctx.orchestrator.disposeSubtaskSession(st);
      }
      const timestamp = ctx.now();
      const { updatedPlan, updatedChannel } = ctx.store.withTransaction(() => {
        const nextPlan =
          ctx.executionPlansRepo.update(plan.id, {
            status: 'merged',
            mergedAt: timestamp,
            updatedAt: timestamp,
          }) ?? plan;
        const ch = ctx.channelsRepo.findById(plan.plannerChannelId);
        const nextCh =
          ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
            ? ctx.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
            : null;
        return { updatedPlan: nextPlan, updatedChannel: nextCh };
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
      ctx.eventBus.publish({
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
        ctx.eventBus.publish({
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

    assertPlanWorktreesAvailable(plan);

    const workspace = requireWorkspace(ctx, plan.workspaceId);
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

    const allDecisions = ctx.planHunkDecisionsRepo.listByPlan(plan.id);
    const rejectedDecisions = allDecisions.filter((d) => d.decision === 'rejected');
    let deliveryHeadSha: string | undefined;
    let skippedHunkCount = 0;
    let retainIntegrationWorktree = false;
    let diff: PlanDiffResponse | undefined;
    let patchText = '';
    if (rejectedDecisions.length > 0) {
      if (body.strategy !== 'merge_commit' || plan.dirtySnapshotCommit !== null) {
        throw new DaemonServiceError(
          409,
          'HUNK_SKIP_UNSUPPORTED',
          'Skipping rejected hunks is only supported for merge_commit on a clean_head baseline.',
          {
            details: { strategy: body.strategy, dirtySnapshot: plan.dirtySnapshotCommit !== null },
          },
        );
      }
      diff = await getPlanDiffImpl(ctx, plan.id, { statOnly: false });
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
      patchText = extractRejectedHunksPatch(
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
    }
    diff ??= await getPlanDiffImpl(ctx, plan.id, { statOnly: false });
    const rd = await ctx.worktreeManager.getMergeReadiness({
      planId: plan.id,
      repoPath: workspace.repoPath,
      targetBranch: plan.targetBranch,
      integrationBranch: plan.integrationBranch,
      integrationWorktreePath: plan.integrationWorktreePath,
    });
    if (!rd.conflictCheckSupported || rd.conflictFiles.length > 0) {
      throw new DaemonServiceError(
        409,
        'MERGE_CONFLICT',
        `Merge conflict with "${plan.targetBranch}": ${rd.conflictFiles.join(', ')}`,
        {
          details: { conflictFiles: rd.conflictFiles },
        },
      );
    }
    const integrationHeadSha = await enforceDeliveryGates(
      ctx,
      'pre_merge',
      plan,
      workspace.repoPath,
      diff,
      allDecisions,
      body,
    );
    if (rejectedDecisions.length > 0) {
      const delivery = await ctx.worktreeManager.buildDeliveryCommitWithSkippedHunks({
        planId: plan.id,
        repoPath: workspace.repoPath,
        integrationHeadSha,
        patchText,
      });
      deliveryHeadSha = delivery.deliveryHeadSha;
      skippedHunkCount = rejectedDecisions.length;
      retainIntegrationWorktree = true;
    }

    for (const st of ctx.subtasksRepo.listByPlan(plan.id)) {
      await ctx.orchestrator.disposeSubtaskSession(st);
    }

    let mergeRes: Awaited<ReturnType<WorktreeManager['mergeIntegrationToTarget']>>;
    try {
      mergeRes = await ctx.worktreeManager.mergeIntegrationToTarget({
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

    const timestamp = ctx.now();
    const { updatedPlan, updatedChannel, resolvedFusePerms } = ctx.store.withTransaction(() => {
      const nextPlan =
        ctx.executionPlansRepo.update(plan.id, {
          status: 'merged',
          mergedAt: timestamp,
          updatedAt: timestamp,
        }) ?? plan;

      const ch = ctx.channelsRepo.findById(plan.plannerChannelId);
      const nextCh =
        ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
          ? ctx.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
          : null;

      const resolvedPerms: Array<{
        readonly id: string;
        readonly runId: string;
        readonly sessionId: string;
      }> = [];
      if (ctx.permissionRequestsRepo !== undefined) {
        const pendingFuse = ctx.permissionRequestsRepo.list({
          status: 'pending',
          sessionId: `fuse_${plan.id}`,
        });
        for (const perm of pendingFuse) {
          if (perm.toolName !== 'high_risk_diff_fuse') continue;
          const out = ctx.permissionRequestsRepo.resolve(perm.id, {
            decision: 'allow_once',
            resolutionReason: 'High-risk diff fuse signed off and merged.',
            resolvedAt: timestamp,
          });
          if (out.outcome === 'resolved') {
            resolvedPerms.push({
              id: out.request.id,
              runId: out.request.runId,
              sessionId: out.request.sessionId,
            });
          }
        }
      }

      return { updatedPlan: nextPlan, updatedChannel: nextCh, resolvedFusePerms: resolvedPerms };
    });

    if (ctx.worktreeSnapshotService !== undefined) {
      try {
        if (body.cleanupWorktrees && !retainIntegrationWorktree) {
          ctx.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'merged');
        } else {
          await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
            plan.workspaceId,
            DEFAULT_WORKTREE_MAX_SLOTS,
            { repoPath: workspace.repoPath },
          );
        }
      } catch {
        // Best-effort post-merge snapshot housekeeping; never fail after Git + DB merged.
      }
    }

    for (const perm of resolvedFusePerms) {
      ctx.eventBus.publishCanonicalAgentEvent(
        {
          type: 'permission_resolved',
          runId: perm.runId,
          sessionId: perm.sessionId,
          timestamp,
          requestId: perm.id,
          decision: 'allow_once',
          reason: 'High-risk diff fuse signed off and merged.',
        },
        { workspace_id: updatedPlan.workspaceId, channel_id: updatedPlan.plannerChannelId },
      );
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
      },
    });
    ctx.eventBus.publish({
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
      ctx.eventBus.publish({
        event_type: 'channel.updated',
        workspace_id: updatedChannel.workspaceId,
        channel_id: updatedChannel.id,
        created_at: timestamp,
        payload: { channel: updatedChannel },
      });
    }
    for (const cleanedPath of mergeRes.cleanedWorktreePaths) {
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

    return MergePlanResponseSchema.parse({
      plan: updatedPlan,
      mergedCommit: mergeRes.mergedCommit,
      targetBranch: mergeRes.targetBranch,
      cleanedWorktreePaths: [...mergeRes.cleanedWorktreePaths],
      skippedHunkCount,
      retainedIntegrationWorktreePath: retainIntegrationWorktree
        ? plan.integrationWorktreePath
        : null,
    });
  });
}

export async function createPlanPrImpl(
  ctx: PlanServiceContext,
  planId: string,
  rawInput?: unknown,
): Promise<CreatePlanPrResponse> {
  const validPlanId = parsePlanEntityId(planId, 'plan');
  const parsed = CreatePlanPrRequestSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid create PR request.', {
      details: parsed.error.issues,
    });
  }
  const body: CreatePlanPrRequest = parsed.data;

  return ctx.withPlanLock(validPlanId, async () => {
    const plan = requirePlan(ctx, validPlanId);
    if (plan.status !== 'ready_to_merge') {
      throw new DaemonServiceError(
        409,
        'INVALID_PLAN_STATUS',
        `Plan "${plan.id}" must be "ready_to_merge" before creating a PR (current status: "${plan.status}").`,
      );
    }

    assertPlanWorktreesAvailable(plan);

    const workspace = requireWorkspace(ctx, plan.workspaceId);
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

    const prDiff = await getPlanDiffImpl(ctx, plan.id, { statOnly: false });
    await enforceDeliveryGates(
      ctx,
      'pre_pr',
      plan,
      workspace.repoPath,
      prDiff,
      ctx.planHunkDecisionsRepo.listByPlan(plan.id),
      body,
    );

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
      for (const st of ctx.subtasksRepo.listByPlan(plan.id)) {
        await ctx.orchestrator.disposeSubtaskSession(st);
      }
    }

    let prRes: Awaited<ReturnType<WorktreeManager['createPullRequest']>>;
    try {
      prRes = await ctx.worktreeManager.createPullRequest({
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

    if (ctx.worktreeSnapshotService !== undefined) {
      if (body.cleanupWorktrees) {
        ctx.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'merged');
      } else {
        await ctx.worktreeSnapshotService.enforceRollingRetentionLimit(
          plan.workspaceId,
          DEFAULT_WORKTREE_MAX_SLOTS,
          { repoPath: workspace.repoPath },
        );
      }
    }

    const timestamp = ctx.now();
    const { updatedPlan, updatedChannel } = ctx.store.withTransaction(() => {
      const nextPlan =
        ctx.executionPlansRepo.update(plan.id, {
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

      const ch = ctx.channelsRepo.findById(plan.plannerChannelId);
      const nextCh =
        ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
          ? ctx.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
          : null;
      return { updatedPlan: nextPlan, updatedChannel: nextCh };
    });

    if (body.cleanupWorktrees) {
      for (const cleanedPath of prRes.cleanedWorktreePaths) {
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
    }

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

    if (updatedChannel !== null) {
      ctx.eventBus.publish({
        event_type: 'channel.updated',
        workspace_id: updatedChannel.workspaceId,
        channel_id: updatedChannel.id,
        created_at: timestamp,
        payload: { channel: updatedChannel },
      });
    }

    ctx.eventBus.publish({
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
