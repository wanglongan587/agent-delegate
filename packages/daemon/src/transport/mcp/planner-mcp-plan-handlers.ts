import { taskOrigin } from '../../application/plans/executor-record.js';
import {
  EntityIdSchema,
  type ExecutionPlan,
  findAllowPathOverlaps,
  findSerializationGuidance,
  formatSerializationGuidance,
  type ListRosterAgentsInput,
  type ListRosterAgentsOutput,
  type PlannerChannel,
  type ProposePlanInput,
  type ProposePlanOutput,
  type ProposedSubtaskSpec,
  type RosterAgentPlannerSummary,
  type RosterAvailabilityStatus,
  type Subtask,
  type SubtaskStatus,
  type UpdatePlanDagInput,
  type UpdatePlanDagOutput,
  validatePlanDagUpdate,
  validateSubtaskDag,
} from '@agent-delegate/contracts';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import { evaluateClauseTraceMatrix } from '../../domain/plan/spec-trace-policy.js';
import type { ActiveMcpSessionPort as ActiveMcpSession } from '../../ports/runtime.js';
import { resolveChannelRequirementCardId } from '../../application/plans/dag-orchestrator-types.js';
import {
  formatPlanProposalMessage,
  isNonBlockingDeliveredPrPlan,
  isSubtaskAssigneeReadOnly,
  isUnstartedAwaitingApprovalPlan,
  type PlannerMcpRuntimeContext,
  rejectProposalForAllowPathOverlap,
  resolveActivePlanForSession,
  resolveSkillNames,
  validateAssigneeSpec,
} from './planner-mcp-shared.js';

export async function handleListRosterAgents(
  ctx: PlannerMcpRuntimeContext,
  input: ListRosterAgentsInput,
): Promise<ListRosterAgentsOutput> {
  const { deps } = ctx;
  const allAgents = deps.rosterAgentsRepo.list();
  const hasCodex = allAgents.some((a) => a.adapterId === 'codex');
  const codexQuota = hasCodex ? await deps.orchestrator.getCodexQuotaSnapshot() : null;
  const runSummary = deps.orchestrator.getActiveRunSummary();
  const doctorReport = deps.doctorService?.getCachedReport() ?? null;

  const agents: RosterAgentPlannerSummary[] = [];
  for (const agent of allAgents) {
    const capabilities = deps.orchestrator.getAdapterCapabilities(agent.adapterId);
    const doctorEntry = doctorReport?.adapters.find((a) => a.adapterId === agent.adapterId);
    const activeRuns = runSummary.activeRunsByAgent.get(agent.id) ?? 0;

    let maxParallel: number | null = agent.enabled ? deps.orchestrator.globalMaxParallel : null;
    let quotaSummary: RosterAgentPlannerSummary['quotaSummary'] = null;
    let availability: RosterAvailabilityStatus = 'available';
    let unavailableReason: string | null = null;

    if (agent.adapterId === 'codex' && codexQuota !== null) {
      const quotaWin = codexQuota.primary ?? codexQuota.secondary;
      if (quotaWin !== null) {
        quotaSummary = {
          usedPercent: quotaWin.usedPercent,
          resetsAt: quotaWin.resetsAt,
          windowMinutes: quotaWin.windowDurationMins,
        };
      }
      if (codexQuota.blocked === true || codexQuota.recommendedMaxParallel === 0) {
        maxParallel = null;
      } else if (agent.enabled) {
        maxParallel = Math.min(
          deps.orchestrator.globalMaxParallel,
          codexQuota.recommendedMaxParallel ?? deps.orchestrator.globalMaxParallel,
        );
      }
    }

    if (!agent.enabled) {
      availability = 'unavailable';
      unavailableReason = 'RosterAgent is disabled.';
    } else if (doctorEntry !== undefined && !doctorEntry.installed) {
      availability = 'unavailable';
      unavailableReason = doctorEntry.error ?? `Adapter "${agent.adapterId}" is not installed.`;
    } else if (agent.adapterId === 'codex' && codexQuota?.blocked === true) {
      availability = 'rate_limited';
      unavailableReason = codexQuota.blockedReason ?? 'Codex quota limit reached.';
    } else if (
      runSummary.activeTotalRuns >= deps.orchestrator.globalMaxParallel ||
      (maxParallel !== null && activeRuns >= maxParallel)
    ) {
      availability = 'busy';
    }

    if (!input.includeUnavailable && availability === 'unavailable') {
      continue;
    }

    agents.push({
      id: agent.id,
      displayName: agent.displayName,
      specialtySummary: agent.specialtySummary,
      adapterId: agent.adapterId,
      model: agent.model,
      skillNames: resolveSkillNames(deps, agent.skillIds),
      capabilities,
      availability,
      activeRuns,
      maxParallel,
      quotaSummary,
      unavailableReason,
    });
  }

  return {
    agents,
    activeTotalRuns: runSummary.activeTotalRuns,
    globalMaxParallel: deps.orchestrator.globalMaxParallel,
  };
}

export async function handleProposePlan(
  ctx: PlannerMcpRuntimeContext,
  input: ProposePlanInput,
  session: ActiveMcpSession,
): Promise<ProposePlanOutput> {
  const { deps, now, idGenerator } = ctx;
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

  const origin = taskOrigin(deps.messagesRepo, channel, session);
  const plannerAgentId = session.agentId ?? channel.plannerAgentId ?? channel.defaultRoleId;
  if (plannerAgentId === null) {
    throw new Error(`Planner channel "${channel.id}" has no assigned plannerAgentId.`);
  }
  const plannerAgent = deps.rosterAgentsRepo.findById(plannerAgentId);
  if (plannerAgent === null || !plannerAgent.enabled) {
    throw new Error(`Planner RosterAgent "${plannerAgentId}" was not found or is disabled.`);
  }
  deps.orchestrator.assertPlannerAgentCompatible(plannerAgent);

  const overlapNodes = input.subtasks.map((st) => ({
    id: st.id,
    allowPaths: st.allowPaths,
    dependsOn: st.dependsOn,
    readOnly: isSubtaskAssigneeReadOnly(deps.rosterAgentsRepo, st.assigneeRosterId),
  }));
  const overlaps = findAllowPathOverlaps(overlapNodes);
  if (overlaps.length > 0) {
    const serializationGuidance = findSerializationGuidance(overlapNodes, overlaps);
    try {
      rejectProposalForAllowPathOverlap(deps, {
        channelId: channel.id,
        workspaceId: channel.workspaceId,
        plannerAgentId,
        overlaps,
        planStillExists: false,
        now,
      });
    } catch (err) {
      if (err instanceof Error && serializationGuidance.length > 0) {
        Object.assign(err, {
          serializationGuidance,
          serializationGuidanceSummary: formatSerializationGuidance(serializationGuidance),
        });
      }
      throw err;
    }
  }

  const existingPlans = deps.executionPlansRepo.listByChannel(channel.id);
  const blockingTier2Plan = existingPlans.find(
    (p) =>
      !isTier1ExecutionPlan(p) &&
      isPlanNonTerminalActiveStatus(p.status) &&
      !isUnstartedAwaitingApprovalPlan(p) &&
      !isNonBlockingDeliveredPrPlan(p),
  );
  if (blockingTier2Plan !== undefined) {
    throw new Error(
      `Planner channel "${channel.id}" already has an active plan "${blockingTier2Plan.id}" in status "${blockingTier2Plan.status}".`,
    );
  }

  for (const tier1Plan of existingPlans) {
    if (isTier1ExecutionPlan(tier1Plan) && isPlanNonTerminalActiveStatus(tier1Plan.status)) {
      await deps.orchestrator.cancelTier1Plan(
        tier1Plan.id,
        'Superseded by Tier-2 propose_plan escalation',
      );
    }
  }

  const dagResult = validateSubtaskDag(input.subtasks, { allowExternalDeps: false });
  if (!dagResult.ok) {
    throw new Error(dagResult.message);
  }

  for (const spec of input.subtasks) {
    if (deps.subtasksRepo.findById(spec.id) !== null) {
      throw new Error(
        `Subtask ID "${spec.id}" already exists in the database; choose distinct subtask IDs.`,
      );
    }
    validateAssigneeSpec(deps, spec);
  }

  const timestamp = now();
  const planId = EntityIdSchema.parse(`plan_${idGenerator()}`);

  const txResult = deps.store.withTransaction(() => {
    const supersededPlans: Array<{
      previousStatus: ExecutionPlan['status'];
      plan: ExecutionPlan;
      cancelledSubtasks: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }>;
    }> = [];

    const currentPlans = deps.executionPlansRepo.listByChannel(channel.id);
    for (const prior of currentPlans) {
      if (isUnstartedAwaitingApprovalPlan(prior)) {
        const cancelledPlan =
          deps.executionPlansRepo.update(prior.id, {
            status: 'cancelled',
            updatedAt: timestamp,
          }) ?? prior;
        const cancelledSubtasks: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
        for (const st of deps.subtasksRepo.listByPlan(prior.id)) {
          if (st.status === 'pending' || (st.status !== 'merged' && st.status !== 'cancelled')) {
            const updatedSt = deps.subtasksRepo.update(st.id, {
              status: 'cancelled',
              updatedAt: timestamp,
            });
            if (updatedSt !== null) {
              cancelledSubtasks.push({ previousStatus: st.status, subtask: updatedSt });
            }
          }
        }
        supersededPlans.push({
          previousStatus: prior.status,
          plan: cancelledPlan,
          cancelledSubtasks,
        });
      }
    }

    const previousPlan =
      supersededPlans.length > 0 ? supersededPlans[supersededPlans.length - 1]!.plan : null;
    const previousPlanId = previousPlan?.id ?? null;
    const requirementCardId = resolveChannelRequirementCardId(
      deps.requirementCardsRepo,
      channel.id,
      previousPlan?.requirementCardId ?? null,
    );

    const plan = deps.executionPlansRepo.create({
      id: planId,
      workspaceId: channel.workspaceId,
      plannerChannelId: channel.id,
      requirementCardId,
      plannerAgentId: plannerAgent.id,
      previousPlanId,
      title: input.title,
      summary: input.summary,
      status: 'awaiting_approval',
      createdAt: timestamp,
      updatedAt: timestamp,
    });

    const subtasks: Subtask[] = [];
    for (const spec of input.subtasks) {
      subtasks.push(
        deps.subtasksRepo.create({
          id: spec.id,
          planId: plan.id,
          title: spec.title,
          prompt: spec.prompt,
          dependsOn: [...spec.dependsOn],
          assigneeRosterId: spec.assigneeRosterId ?? null,
          ephemeralSpec: spec.ephemeralSpec ?? null,
          allowPaths: [...spec.allowPaths],
          readonlyPaths: [...(spec.readonlyPaths ?? [])],
          clauseIds: [...(spec.clauseIds ?? [])],
          verifyCommand: spec.verifyCommand ?? null,
          optional: spec.optional,
          status: 'pending',
          createdAt: timestamp,
          updatedAt: timestamp,
        }),
      );
    }

    const linkedCard =
      requirementCardId !== null
        ? (deps.requirementCardsRepo?.findById(requirementCardId) ?? null)
        : null;
    const initialTrace = evaluateClauseTraceMatrix({
      card: linkedCard,
      subtasks,
      runs: [],
      evaluatedAt: timestamp,
    });
    const finalPlan =
      initialTrace !== null
        ? (deps.executionPlansRepo.update(plan.id, {
            clauseTraceMatrix: initialTrace,
            updatedAt: timestamp,
          }) ?? plan)
        : plan;

    const updatedChannel = deps.channelsRepo.update(channel.id, {
      activePlanId: finalPlan.id,
      updatedAt: timestamp,
    });
    if (updatedChannel === null) {
      throw new Error(`Planner channel "${channel.id}" disappeared during propose_plan.`);
    }

    const planMessage = deps.messagesRepo.create({
      channelId: channel.id,
      senderType: 'system',
      senderAgentId: null,
      content: formatPlanProposalMessage(finalPlan, subtasks),
      metadata: { planId: finalPlan.id, ...origin },
      createdAt: timestamp,
    });

    return { plan: finalPlan, subtasks, updatedChannel, planMessage, supersededPlans };
  });

  for (const superseded of txResult.supersededPlans) {
    for (const item of superseded.cancelledSubtasks) {
      deps.eventBus.publish({
        event_type: 'subtask.status_changed',
        workspace_id: superseded.plan.workspaceId,
        channel_id: superseded.plan.plannerChannelId,
        payload: {
          planId: superseded.plan.id,
          subtask: item.subtask,
          previousStatus: item.previousStatus,
        },
      });
    }
    deps.eventBus.publish({
      event_type: 'plan.status_changed',
      workspace_id: superseded.plan.workspaceId,
      channel_id: superseded.plan.plannerChannelId,
      created_at: timestamp,
      payload: {
        planId: superseded.plan.id,
        workspaceId: superseded.plan.workspaceId,
        plannerChannelId: superseded.plan.plannerChannelId,
        previousStatus: superseded.previousStatus,
        status: superseded.plan.status,
        reason: 'Superseded by revised plan proposal',
      },
    });
    deps.eventBus.publish({
      event_type: 'plan.updated',
      workspace_id: superseded.plan.workspaceId,
      channel_id: superseded.plan.plannerChannelId,
      created_at: timestamp,
      payload: {
        plan: superseded.plan,
        updatedSubtaskIds: [],
        cancelledSubtaskIds: superseded.cancelledSubtasks.map((item) => item.subtask.id),
      },
    });
  }

  deps.eventBus.publish({
    event_type: 'plan.created',
    workspace_id: txResult.plan.workspaceId,
    channel_id: txResult.plan.plannerChannelId,
    created_at: txResult.plan.createdAt,
    payload: {
      plan: txResult.plan,
      subtasks: txResult.subtasks,
    },
  });
  deps.eventBus.publish({
    event_type: 'channel.updated',
    workspace_id: txResult.updatedChannel.workspaceId,
    channel_id: txResult.updatedChannel.id,
    created_at: timestamp,
    payload: { channel: txResult.updatedChannel },
  });
  deps.eventBus.publish({
    event_type: 'message.created',
    workspace_id: txResult.plan.workspaceId,
    channel_id: txResult.plan.plannerChannelId,
    created_at: txResult.planMessage.createdAt,
    payload: { message: txResult.planMessage },
  });

  if (deps.onPlanProposed !== undefined) {
    try {
      await deps.onPlanProposed(txResult.plan.id, {
        plan: txResult.plan,
        channel: txResult.updatedChannel as PlannerChannel,
      });
    } catch {
      // Never fail propose_plan if post-proposal hook throws.
    }
  }

  return {
    planId: txResult.plan.id,
    status: 'awaiting_approval',
    subtaskCount: txResult.subtasks.length,
    topologicalOrder: dagResult.topologicalOrder,
    turnDirective: 'end_turn_and_await_wakeup',
  };
}

export async function handleUpdatePlanDag(
  ctx: PlannerMcpRuntimeContext,
  input: UpdatePlanDagInput,
  session: ActiveMcpSession,
): Promise<UpdatePlanDagOutput> {
  const { deps, now } = ctx;
  const plan = resolveActivePlanForSession(deps, session);
  if (
    plan.status !== 'awaiting_approval' &&
    plan.status !== 'running' &&
    plan.status !== 'paused'
  ) {
    throw new Error(`Cannot update DAG for plan "${plan.id}" while in status "${plan.status}".`);
  }

  const existingSubtasks = deps.subtasksRepo.listByPlan(plan.id);
  const dagValidation = validatePlanDagUpdate(existingSubtasks, {
    add: input.add,
    update: input.update,
    cancel: input.cancel,
  });
  if (!dagValidation.ok) {
    throw new Error(dagValidation.message);
  }

  for (const added of input.add) {
    if (deps.subtasksRepo.findById(added.id) !== null) {
      throw new Error(
        `Subtask ID "${added.id}" already exists in the database; choose distinct subtask IDs.`,
      );
    }
    validateAssigneeSpec(deps, added);
  }
  for (const patch of input.update) {
    validateAssigneeSpec(deps, patch);
  }

  const cancelledIds = new Set(input.cancel);
  const patchById = new Map(input.update.map((p) => [p.id, p] as const));
  const resulting = [
    ...existingSubtasks
      .filter((s) => !cancelledIds.has(s.id))
      .map((s) => {
        const patch = patchById.get(s.id);
        let effectiveAssigneeRosterId = patch?.assigneeRosterId;
        if (
          patch?.ephemeralSpec !== undefined &&
          patch.ephemeralSpec !== null &&
          effectiveAssigneeRosterId === undefined
        ) {
          effectiveAssigneeRosterId = null;
        }
        const resolvedAssigneeRosterId =
          effectiveAssigneeRosterId !== undefined ? effectiveAssigneeRosterId : s.assigneeRosterId;
        return {
          id: s.id,
          allowPaths: patch?.allowPaths ?? s.allowPaths,
          dependsOn: patch?.dependsOn ?? s.dependsOn,
          readOnly: isSubtaskAssigneeReadOnly(deps.rosterAgentsRepo, resolvedAssigneeRosterId),
        };
      }),
    ...input.add.map((a) => ({
      id: a.id,
      allowPaths: a.allowPaths,
      dependsOn: a.dependsOn,
      readOnly: isSubtaskAssigneeReadOnly(deps.rosterAgentsRepo, a.assigneeRosterId),
    })),
  ];
  const dagOverlaps = findAllowPathOverlaps(resulting);
  if (dagOverlaps.length > 0) {
    const serializationGuidance = findSerializationGuidance(resulting, dagOverlaps);
    try {
      rejectProposalForAllowPathOverlap(deps, {
        channelId: plan.plannerChannelId,
        workspaceId: plan.workspaceId,
        plannerAgentId: plan.plannerAgentId,
        overlaps: dagOverlaps,
        planStillExists: true,
        now,
      });
    } catch (err) {
      if (err instanceof Error && serializationGuidance.length > 0) {
        Object.assign(err, {
          serializationGuidance,
          serializationGuidanceSummary: formatSerializationGuidance(serializationGuidance),
        });
      }
      throw err;
    }
  }

  const workspace = deps.workspacesRepo.findById(plan.workspaceId);
  const existingById = new Map(existingSubtasks.map((s) => [s.id, s]));

  for (const cancelId of input.cancel) {
    await deps.orchestrator.abortSubtaskExecution(cancelId, 'cancel');
  }

  const timestamp = now();
  const statusChanges: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
  const cancelledSubtasks: Subtask[] = [];

  const updatedPlan = deps.store.withTransaction(() => {
    for (const cancelId of input.cancel) {
      const cur = existingById.get(cancelId)!;
      const updated = deps.subtasksRepo.update(cancelId, {
        status: 'cancelled',
        updatedAt: timestamp,
      });
      if (updated !== null) {
        cancelledSubtasks.push(updated);
        if (cur.status !== 'cancelled') {
          statusChanges.push({ previousStatus: cur.status, subtask: updated });
        }
      }
    }

    for (const patch of input.update) {
      const cur = existingById.get(patch.id)!;
      let effectiveAssigneeRosterId = patch.assigneeRosterId;
      let effectiveEphemeralSpec = patch.ephemeralSpec;
      if (
        effectiveAssigneeRosterId !== undefined &&
        effectiveAssigneeRosterId !== null &&
        effectiveEphemeralSpec === undefined
      ) {
        effectiveEphemeralSpec = null;
      } else if (
        effectiveEphemeralSpec !== undefined &&
        effectiveEphemeralSpec !== null &&
        effectiveAssigneeRosterId === undefined
      ) {
        effectiveAssigneeRosterId = null;
      }

      const nextAssigneeRosterId =
        effectiveAssigneeRosterId !== undefined ? effectiveAssigneeRosterId : cur.assigneeRosterId;
      const nextEphemeralSpec =
        effectiveEphemeralSpec !== undefined ? effectiveEphemeralSpec : cur.ephemeralSpec;

      const assigneeChanged =
        nextAssigneeRosterId !== cur.assigneeRosterId ||
        JSON.stringify(nextEphemeralSpec) !== JSON.stringify(cur.ephemeralSpec);

      let nextStatus: SubtaskStatus = cur.status;
      if (
        plan.status === 'running' &&
        (cur.status === 'failed' ||
          cur.status === 'rate_limited' ||
          cur.status === 'merge_conflict' ||
          cur.status === 'paused' ||
          cur.status === 'blocked_escalated' ||
          cur.status === 'ready')
      ) {
        nextStatus = 'pending';
      }

      const updated = deps.subtasksRepo.update(patch.id, {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
        ...(patch.dependsOn !== undefined ? { dependsOn: [...patch.dependsOn] } : {}),
        ...(effectiveAssigneeRosterId !== undefined
          ? { assigneeRosterId: effectiveAssigneeRosterId }
          : {}),
        ...(effectiveEphemeralSpec !== undefined ? { ephemeralSpec: effectiveEphemeralSpec } : {}),
        ...(patch.allowPaths !== undefined ? { allowPaths: [...patch.allowPaths] } : {}),
        ...(patch.readonlyPaths !== undefined ? { readonlyPaths: [...patch.readonlyPaths] } : {}),
        ...(patch.clauseIds !== undefined ? { clauseIds: [...patch.clauseIds] } : {}),
        ...(patch.verifyCommand !== undefined ? { verifyCommand: patch.verifyCommand } : {}),
        ...(patch.optional !== undefined ? { optional: patch.optional } : {}),
        ...(assigneeChanged ? { cliSessionId: null, sandboxPath: null } : {}),
        ...(nextStatus !== cur.status ? { status: nextStatus } : {}),
        updatedAt: timestamp,
      });
      if (updated !== null && updated.status !== cur.status) {
        statusChanges.push({ previousStatus: cur.status, subtask: updated });
      }
    }

    for (const added of input.add) {
      const created = deps.subtasksRepo.create({
        id: added.id,
        planId: plan.id,
        title: added.title,
        prompt: added.prompt,
        dependsOn: [...added.dependsOn],
        assigneeRosterId: added.assigneeRosterId ?? null,
        ephemeralSpec: added.ephemeralSpec ?? null,
        allowPaths: [...added.allowPaths],
        readonlyPaths: [...(added.readonlyPaths ?? [])],
        clauseIds: [...(added.clauseIds ?? [])],
        verifyCommand: added.verifyCommand ?? null,
        optional: added.optional,
        status: 'pending',
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      statusChanges.push({ previousStatus: 'pending', subtask: created });
    }

    const refreshedCard =
      plan.requirementCardId !== null
        ? (deps.requirementCardsRepo?.findById(plan.requirementCardId) ?? null)
        : null;
    const refreshedSubtasks = deps.subtasksRepo.listByPlan(plan.id);
    const refreshedTrace = evaluateClauseTraceMatrix({
      card: refreshedCard,
      subtasks: refreshedSubtasks,
      runs: refreshedSubtasks.flatMap((st) => deps.subtaskRunsRepo.listBySubtask(st.id)),
      evaluatedAt: timestamp,
    });
    return (
      deps.executionPlansRepo.update(plan.id, {
        ...(refreshedTrace !== null ? { clauseTraceMatrix: refreshedTrace } : {}),
        updatedAt: timestamp,
      }) ?? plan
    );
  });

  for (const cancelled of cancelledSubtasks) {
    await deps.orchestrator.disposeSubtaskSession(cancelled);
    if (
      workspace?.repoPath !== null &&
      workspace?.repoPath !== undefined &&
      cancelled.subtaskWorktreePath !== null &&
      cancelled.subtaskBranch !== null
    ) {
      const cleanup = await deps.worktreeManager.cleanupSubtaskWorktree({
        planId: plan.id,
        subtaskId: cancelled.id,
        repoPath: workspace.repoPath,
        subtaskWorktreePath: cancelled.subtaskWorktreePath,
        subtaskBranch: cancelled.subtaskBranch,
      });
      for (const cleanedPath of cleanup.cleanedWorktreePaths) {
        deps.eventBus.publish({
          event_type: 'worktree.cleaned',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          payload: {
            planId: plan.id,
            subtaskId: cancelled.id,
            worktreePath: cleanedPath,
            branchName: cancelled.subtaskBranch,
          },
        });
      }
    }
  }

  const newlyReady =
    updatedPlan.status === 'running' ? deps.orchestrator.advanceReadySubtasks(updatedPlan.id) : [];
  const newlyReadyIds = new Set(newlyReady.map((s) => s.id));

  deps.eventBus.publish({
    event_type: 'plan.updated',
    workspace_id: updatedPlan.workspaceId,
    channel_id: updatedPlan.plannerChannelId,
    created_at: timestamp,
    payload: {
      plan: updatedPlan,
      updatedSubtaskIds: input.update.map((u) => u.id),
      cancelledSubtaskIds: input.cancel,
    },
  });

  for (const change of statusChanges) {
    if (newlyReadyIds.has(change.subtask.id)) {
      continue;
    }
    deps.eventBus.publish({
      event_type: 'subtask.status_changed',
      workspace_id: updatedPlan.workspaceId,
      channel_id: updatedPlan.plannerChannelId,
      payload: {
        planId: updatedPlan.id,
        subtask: change.subtask,
        previousStatus: change.previousStatus,
      },
    });
  }

  if (updatedPlan.status === 'running') {
    await deps.orchestrator.scheduleReadySubtasks(updatedPlan.id);
  }

  return {
    planId: updatedPlan.id,
    status: updatedPlan.status,
    addedIds: input.add.map((s: ProposedSubtaskSpec) => s.id),
    updatedIds: input.update.map((u) => u.id),
    cancelledIds: [...input.cancel],
    topologicalOrder: dagValidation.topologicalOrder,
    turnDirective: 'end_turn_and_await_wakeup',
  };
}
