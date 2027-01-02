import { activity } from './task-context.js';
import { continuingTask, missingDesign } from './delegation-record.js';
import type {
  AdapterId,
  ApprovePlanResponse,
  Channel,
  Message,
  PlannerChannel,
  ReasoningEffort,
} from '@agent-delegate/contracts';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { PlanServiceContext } from './plan-service-helpers.js';
import { DEFAULT_WORKTREE_MAX_SLOTS } from '../../ports/worktree.js';

export interface PlannerRouteInput {
  readonly request?: import('../../ports/task-bindings.js').TaskRequest;
  readonly channel: PlannerChannel;
  readonly message: Pick<Message, 'content' | 'metadata'>;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
}

export async function preparePlannerRouteImpl(ctx: PlanServiceContext, input: PlannerRouteInput) {
  const activeRoutingGroup = input.request
    ? input.request.group
    : (ctx.routingGroups?.findPersistedActiveGroup(input.channel.workspaceId) ?? null);

  if (activeRoutingGroup !== null && ctx.triageRouter !== undefined) {
    const rosterAgents = ctx.rosterAgentsRepo.list();
    if (rosterAgents.length === 0) {
      throw new DaemonServiceError(409, 'ROUTING_UNAVAILABLE', '没有可用角色，已保留请求。');
    }
    const ws = ctx.workspacesRepo.findById(input.channel.workspaceId);
    const mentionedIds = input.mentionedAgentIds ?? input.message.metadata.mentionedAgentIds ?? [];
    const explicitRoleId =
      mentionedIds.length > 0
        ? null
        : input.roleId !== undefined && input.roleId !== null
          ? input.roleId
          : null;
    const driversModels = ctx.getDriversModels
      ? await ctx.getDriversModels(ws?.repoPath ?? null).catch(() => null)
      : null;

    const decision = await ctx.triageRouter.triage({
      workspaceId: input.channel.workspaceId,
      channel: input.channel,
      prompt: input.message.content,
      mentionedAgentIds: mentionedIds,
      explicitRoleId,
      hasImage: (input.message.metadata.attachments?.length ?? 0) > 0,
      ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
      ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
      ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
      routingGroup: activeRoutingGroup,
      rosterAgents,
      doctorReport: ctx.getDoctorReport?.() ?? null,
      driversModels,
      rateLimitedRoleIds: ctx.orchestrator.getRateLimitedRoleIds(),
    });

    if (
      input.channel.recoveryHold &&
      (!decision.readOnly || decision.executionMode !== 'direct_specialist')
    )
      throw new DaemonServiceError(409, 'ROUTING_UNAVAILABLE', '请先在主 Agent 菜单核对中断现场。');
    const latest = input.request
      ? input.request.group
      : ctx.routingGroups?.findPersistedActiveGroup(input.channel.workspaceId);
    const current = ctx.rosterAgentsRepo.findById(decision.targetAgent.id);
    if (
      !current?.enabled ||
      current.adapterId !== decision.targetAgent.adapterId ||
      current.model !== decision.targetAgent.model ||
      current.permissionMode !== decision.targetAgent.permissionMode ||
      latest?.id !== activeRoutingGroup.id ||
      latest.revision !== activeRoutingGroup.revision
    ) {
      throw new DaemonServiceError(409, 'ROUTING_UNAVAILABLE', '分工已变更，请重新发送。');
    }
    const prior = input.request
      ? (input.request.targetId ?? undefined)
      : activeRoutingGroup.classifierConfig.sources && ctx.messagesRepo
        ? continuingTask(
            activity(ctx.messagesRepo, input.channel.id, { latestUser: true }),
            input.channel.id,
            input.message.content,
          )
        : undefined;
    if (
      prior &&
      (!decision.readOnly || decision.executionMode !== 'direct_specialist') &&
      ctx.messagesRepo &&
      missingDesign(
        activity(ctx.messagesRepo, input.channel.id, { taskId: prior }),
        input.channel.id,
        prior,
      )
    ) {
      throw new DaemonServiceError(
        409,
        'ROUTING_UNAVAILABLE',
        '前一步没有交付方案，已保留请求。请先重新生成方案。',
      );
    }
    return {
      decision:
        prior || input.request
          ? {
              ...decision,
              receipt: {
                ...decision.receipt,
                ...(prior ? { taskMessageId: prior } : {}),
                ...(input.request ? { bindingVersion: input.request.bindingVersion } : {}),
              },
            }
          : decision,
      activeRoutingGroup,
    };
  }
  return null;
}

export async function handlePlannerMessageImpl(
  ctx: PlanServiceContext,
  input: {
    readonly channel: PlannerChannel;
    readonly preparedRoute?: Awaited<ReturnType<typeof preparePlannerRouteImpl>>;
    readonly message: Message;
    readonly triggerTurnLoop: boolean;
    readonly roleId?: string | null;
    readonly mentionedAgentIds?: readonly string[];
    readonly adapterOverride?: AdapterId | null;
    readonly modelOverride?: string | null;
    readonly effortOverride?: ReasoningEffort | null;
    readonly immediate?: boolean;
  },
): Promise<boolean> {
  if (!input.triggerTurnLoop) {
    return false;
  }

  const skillIds =
    input.message.metadata.mentionedSkillIds !== undefined &&
    input.message.metadata.mentionedSkillIds.length > 0
      ? input.message.metadata.mentionedSkillIds
      : undefined;

  const prepared =
    input.preparedRoute === undefined
      ? await preparePlannerRouteImpl(ctx, input)
      : input.preparedRoute;
  if (prepared) {
    const { decision, activeRoutingGroup } = prepared;
    const receipt = {
      ...decision.receipt,
      taskMessageId: decision.receipt.taskMessageId ?? input.message.id,
    };
    ctx.eventBus.publish({
      event_type: 'routing.decided',
      workspace_id: input.channel.workspaceId,
      channel_id: input.channel.id,
      created_at: ctx.now(),
      payload: {
        workspaceId: input.channel.workspaceId,
        channelId: input.channel.id,
        messageId: input.message.id,
        receipt,
      },
    });

    const resolvedAdapterOverride =
      input.adapterOverride !== undefined ? input.adapterOverride : undefined;
    const resolvedModelOverride =
      input.modelOverride !== undefined ? input.modelOverride : undefined;
    const resolvedEffort =
      input.effortOverride !== undefined ? input.effortOverride : decision.effectiveEffort;

    if (decision.executionMode === 'direct_specialist') {
      ctx.orchestrator.enqueueDirectSpecialistTurn({
        channel: input.channel,
        agent: decision.targetAgent,
        message: input.message,
        readOnlyOverride: decision.readOnly,
        routingReceipt: receipt,
        verifyReviewerAgent: decision.verifyReviewerAgent,
        ...(skillIds !== undefined ? { skillIds } : {}),
        ...(resolvedAdapterOverride !== undefined
          ? { adapterOverride: resolvedAdapterOverride }
          : {}),
        ...(resolvedModelOverride !== undefined ? { modelOverride: resolvedModelOverride } : {}),
        ...(resolvedEffort !== undefined && resolvedEffort !== null
          ? { effortOverride: resolvedEffort }
          : {}),
      });
      return true;
    }

    ctx.orchestrator.enqueueWakeup({
      plannerChannelId: input.channel.id,
      planId: input.channel.activePlanId,
      trigger: 'user_message',
      note: `User message #${input.message.id} routed to Main Planner (${decision.receipt.reason}).`,
      plannerAgentIdOverride: decision.targetAgent.id,
      orchestratorReadOnly: true,
      routingGroup: activeRoutingGroup,
      routingReceipt: receipt,
      verifyReviewerAgent: decision.verifyReviewerAgent,
      ...(resolvedAdapterOverride !== undefined
        ? { adapterOverride: resolvedAdapterOverride }
        : {}),
      ...(resolvedModelOverride !== undefined ? { modelOverride: resolvedModelOverride } : {}),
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
  const effectiveAdapterId = (agent: { readonly adapterId: AdapterId }): AdapterId =>
    input.adapterOverride ?? input.channel.sessionAdapterOverride ?? agent.adapterId;

  if (targetRoleId !== null) {
    const targetAgent = ctx.rosterAgentsRepo.findById(targetRoleId);
    if (targetAgent === null || !targetAgent.enabled) {
      return false;
    }

    if (
      !targetAgent.canDelegate ||
      !ctx.orchestrator.isPlannerCompatibleAdapter(effectiveAdapterId(targetAgent))
    ) {
      ctx.orchestrator.enqueueDirectSpecialistTurn({
        channel: input.channel,
        agent: targetAgent,
        message: input.message,
        ...((targetAgent.permissionMode ?? 'workspace_write') === 'readonly_review'
          ? { readOnlyOverride: true }
          : {}),
        ...(skillIds !== undefined ? { skillIds } : {}),
        ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
        ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
        ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
      });
      return true;
    }

    ctx.orchestrator.enqueueWakeup({
      plannerChannelId: input.channel.id,
      planId: input.channel.activePlanId,
      trigger: 'user_message',
      note: `User message #${input.message.id} posted in planner channel.`,
      plannerAgentIdOverride: targetAgent.id,
      ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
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
  const plannerAgent = ctx.rosterAgentsRepo.findById(input.channel.plannerAgentId);
  if (plannerAgent === null || !plannerAgent.enabled) {
    return false;
  }
  if (
    !plannerAgent.canDelegate ||
    !ctx.orchestrator.isPlannerCompatibleAdapter(effectiveAdapterId(plannerAgent))
  ) {
    ctx.orchestrator.enqueueDirectSpecialistTurn({
      channel: input.channel,
      agent: plannerAgent,
      message: input.message,
      ...((plannerAgent.permissionMode ?? 'workspace_write') === 'readonly_review'
        ? { readOnlyOverride: true }
        : {}),
      ...(skillIds !== undefined ? { skillIds } : {}),
      ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
      ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
      ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
    });
    return true;
  }

  ctx.orchestrator.enqueueWakeup({
    plannerChannelId: input.channel.id,
    planId: input.channel.activePlanId,
    trigger: 'user_message',
    note: `User message #${input.message.id} posted in planner channel.`,
    ...(input.adapterOverride !== undefined ? { adapterOverride: input.adapterOverride } : {}),
    ...(input.modelOverride !== undefined ? { modelOverride: input.modelOverride } : {}),
    ...(input.effortOverride !== undefined ? { effortOverride: input.effortOverride } : {}),
    ...(input.immediate !== undefined ? { immediate: input.immediate } : {}),
    ...(skillIds !== undefined ? { skillIds } : {}),
  });
  return true;
}

export async function handlePlanProposedImpl(
  ctx: PlanServiceContext,
  planId: string,
  approvePlanFn: (planId: string) => Promise<ApprovePlanResponse>,
): Promise<void> {
  const plan = ctx.executionPlansRepo.findById(planId);
  if (plan === null || plan.status !== 'awaiting_approval') {
    return;
  }
  const channel = ctx.channelsRepo.findById(plan.plannerChannelId);
  if (channel === null || channel.type !== 'planner' || !channel.autoApprovePlans) {
    return;
  }
  try {
    await approvePlanFn(plan.id);
  } catch (err) {
    const errCode =
      err instanceof DaemonServiceError || err instanceof WorktreeManagerError
        ? err.code
        : undefined;
    if (errCode === 'DIRTY_WORKING_TREE' && ctx.messagesRepo !== undefined) {
      const notice = ctx.messagesRepo.create({
        channelId: channel.id,
        senderType: 'system',
        senderAgentId: null,
        content: `[system] Auto-approve paused for plan "${plan.title}": working tree has uncommitted changes. Choose "clean_head" or "dirty_snapshot" on the approval card.`,
        metadata: { planId: plan.id },
        createdAt: ctx.now(),
      });
      ctx.eventBus.publish({
        event_type: 'message.created',
        workspace_id: channel.workspaceId,
        channel_id: channel.id,
        created_at: notice.createdAt,
        payload: { message: notice },
      });
    }
  }
}

export async function ensureDirectChannelWorktreeForChannelImpl(
  ctx: PlanServiceContext,
  channel: Channel,
): Promise<void> {
  if (channel.type !== 'planner' || channel.isolationMode !== 'worktree') {
    return;
  }
  const workspace = ctx.workspacesRepo.findById(channel.workspaceId);
  if (workspace === null || workspace.kind !== 'git' || workspace.repoPath === null) {
    return;
  }
  const wt = await ctx.worktreeManager.ensureDirectChannelWorktree({
    workspaceId: workspace.id,
    workspace,
    channelId: channel.id,
    worktreeInclude: workspace.worktreeInclude,
  });
  if (ctx.worktreeSnapshotService !== undefined) {
    const snap = ctx.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
      workspaceId: workspace.id,
      channelId: channel.id,
      worktreePath: wt.worktreePath,
      baseCommit: wt.baseCommit,
      headCommit: wt.baseCommit,
      branchName: `refs/delegate/channels/${channel.id}`,
      state: 'active',
    });
    if (wt.created) {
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

export async function handleBeforeDeletePlannerChannelImpl(
  ctx: PlanServiceContext,
  channel: PlannerChannel,
): Promise<void> {
  const plans = ctx.executionPlansRepo.listByChannel(channel.id);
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

  await ctx.orchestrator.abortPlannerChannel(channel.id);

  for (const p of plans) {
    if (isTier1ExecutionPlan(p) && isPlanNonTerminalActiveStatus(p.status)) {
      await ctx.orchestrator.cancelTier1Plan(p.id, 'Planner channel deleted');
    }
  }

  await ctx.orchestrator.disposePlannerChannelSessions(channel.id);

  const workspace = ctx.workspacesRepo.findById(channel.workspaceId);
  const directRes = await ctx.worktreeManager
    .removeDirectChannelWorktree({
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      workspace,
    })
    .catch(() => ({ cleanedWorktreePaths: [] as string[] }));
  if (ctx.worktreeSnapshotService !== undefined) {
    for (const cleanedPath of directRes.cleanedWorktreePaths) {
      ctx.worktreeSnapshotService.markWorktreeStateByPath(
        channel.workspaceId,
        cleanedPath,
        'abandoned',
      );
    }
    try {
      const listed = await ctx.worktreeSnapshotService.listWorkspaceWorktrees(channel.workspaceId);
      for (const snap of listed.snapshots) {
        if (snap.channelId === channel.id && snap.state === 'active') {
          ctx.worktreeSnapshotService.markWorktreeStateByPath(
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
