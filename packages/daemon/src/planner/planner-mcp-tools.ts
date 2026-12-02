import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  EntityIdSchema,
  type EphemeralAgentSpec,
  type ExecutionPlan,
  type InspectSubtaskInput,
  type InspectSubtaskOutput,
  type ListRosterAgentsInput,
  type ListRosterAgentsOutput,
  type ProposePlanInput,
  type ProposePlanOutput,
  type ProposedSubtaskSpec,
  type ReviewSubtaskInput,
  type ReviewSubtaskOutput,
  type RosterAgent,
  type RosterAgentPlannerSummary,
  type RosterAvailabilityStatus,
  type Subtask,
  type SubtaskStatus,
  type SubmitFinalDeliveryInput,
  type SubmitFinalDeliveryOutput,
  type UpdatePlanDagInput,
  type UpdatePlanDagOutput,
  validateFinalDeliveryReadiness,
  validatePlanDagUpdate,
  validateSubtaskDag,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import type {
  ChannelsRepository,
  MessagesRepository,
  RequirementCardsRepository,
} from '../db/repositories/channels.js';
import type {
  ExecutionPlansRepository,
  SubtaskRunsRepository,
  SubtasksRepository,
} from '../db/repositories/plans.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { SqliteStoreLike } from '../db/row-normalizer.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import type { ActiveMcpSession, PlannerMcpToolHandlers } from '../drivers/core/mcp-permission-server.js';
import {
  type DagOrchestrator,
  isPlanNonTerminalActiveStatus,
  isSubtaskReadyByDeps,
} from './dag-orchestrator.js';
import type { WorktreeManager } from './worktree-manager.js';

export interface PlannerMcpToolsDeps {
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly requirementCardsRepo?: RequirementCardsRepository;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly orchestrator: DagOrchestrator;
  readonly doctorService?: DoctorService;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

function formatPlanProposalMessage(plan: ExecutionPlan, subtasks: readonly Subtask[]): string {
  const lines: string[] = [
    `## Proposed Execution Plan: ${plan.title}`,
    `- Plan ID: \`${plan.id}\``,
    `- Status: \`${plan.status}\``,
    '',
    plan.summary,
    '',
    '### Subtasks',
  ];
  for (const st of subtasks) {
    const deps = st.dependsOn.length > 0 ? ` (depends on: ${st.dependsOn.join(', ')})` : '';
    const opt = st.optional ? ' [optional]' : '';
    lines.push(`- \`${st.id}\`: ${st.title}${opt}${deps}`);
  }
  return lines.join('\n');
}

export function createPlannerMcpToolHandlers(deps: PlannerMcpToolsDeps): PlannerMcpToolHandlers {
  const now = deps.now ?? (() => new Date().toISOString());
  const idGenerator = deps.idGenerator ?? (() => crypto.randomUUID());

  const validateAssigneeSpec = (spec: {
    readonly assigneeRosterId?: string | null;
    readonly ephemeralSpec?: EphemeralAgentSpec | null;
  }): void => {
    if (spec.assigneeRosterId !== undefined && spec.assigneeRosterId !== null) {
      const agent = deps.rosterAgentsRepo.findById(spec.assigneeRosterId);
      if (agent === null) {
        throw new Error(`Assigned RosterAgent "${spec.assigneeRosterId}" does not exist.`);
      }
      if (!agent.enabled) {
        throw new Error(`Assigned RosterAgent "${spec.assigneeRosterId}" is disabled.`);
      }
    }
    if (spec.ephemeralSpec !== undefined && spec.ephemeralSpec !== null) {
      for (const skillId of spec.ephemeralSpec.skillIds) {
        if (deps.skillsIndexRepo.findById(skillId) === null) {
          throw new Error(`Ephemeral skillId "${skillId}" does not exist.`);
        }
      }
    }
  };

  const resolveActivePlanForSession = (session: ActiveMcpSession): ExecutionPlan => {
    if (session.channelId === null) {
      throw new Error('Planner MCP session is not bound to a planner channel.');
    }
    const channel = deps.channelsRepo.findById(session.channelId);
    if (channel === null || channel.type !== 'planner') {
      throw new Error(`Planner channel "${session.channelId}" was not found.`);
    }
    if (channel.activePlanId !== null) {
      const activePlan = deps.executionPlansRepo.findById(channel.activePlanId);
      if (activePlan !== null) {
        return activePlan;
      }
    }
    const candidates = deps.executionPlansRepo
      .listByChannel(channel.id)
      .filter((p) => isPlanNonTerminalActiveStatus(p.status));
    if (candidates.length === 0) {
      throw new Error(`Planner channel "${channel.id}" has no active execution plan.`);
    }
    return candidates[candidates.length - 1]!;
  };

  const resolveSkillNames = (skillIds: readonly string[]): string[] => {
    return skillIds.map((skillId) => deps.skillsIndexRepo.findById(skillId)?.name ?? skillId);
  };

  return {
    async listRosterAgents(input: ListRosterAgentsInput): Promise<ListRosterAgentsOutput> {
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
          skillNames: resolveSkillNames(agent.skillIds),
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
    },

    async proposePlan(input: ProposePlanInput, session: ActiveMcpSession): Promise<ProposePlanOutput> {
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

      const plannerAgentId = session.agentId ?? channel.plannerAgentId;
      if (plannerAgentId === null) {
        throw new Error(`Planner channel "${channel.id}" has no assigned plannerAgentId.`);
      }
      const plannerAgent = deps.rosterAgentsRepo.findById(plannerAgentId);
      if (plannerAgent === null || !plannerAgent.enabled) {
        throw new Error(`Planner RosterAgent "${plannerAgentId}" was not found or is disabled.`);
      }
      deps.orchestrator.assertPlannerAgentCompatible(plannerAgent);

      const existingPlans = deps.executionPlansRepo.listByChannel(channel.id);
      const blockingPlan = existingPlans.find(
        (p) =>
          isPlanNonTerminalActiveStatus(p.status) &&
          !(
            p.status === 'ready_to_merge' &&
            (p.prUrl ?? null) !== null &&
            p.integrationWorktreePath === null
          ),
      );
      if (blockingPlan !== undefined) {
        throw new Error(
          `Planner channel "${channel.id}" already has an active plan "${blockingPlan.id}" in status "${blockingPlan.status}".`,
        );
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
        validateAssigneeSpec(spec);
      }

      const timestamp = now();
      const planId = EntityIdSchema.parse(`plan_${idGenerator()}`);

      let linkedRequirementCardId: string | null = null;
      if (deps.requirementCardsRepo !== undefined) {
        const linkedCardIds = new Set(
          existingPlans
            .map((p) => p.requirementCardId)
            .filter((id): id is string => id !== null),
        );
        const candidates = deps.requirementCardsRepo
          .listByWorkspace(channel.workspaceId)
          .filter(
            (card) =>
              card.targetPlannerChannelId === channel.id && card.status === 'handed_off',
          );
        const unlinked = candidates.filter((card) => !linkedCardIds.has(card.id));
        const pool = unlinked.length > 0 ? unlinked : candidates;
        if (pool.length > 0) {
          pool.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
          linkedRequirementCardId = pool[pool.length - 1]!.id;
        }
      }

      const txResult = deps.store.withTransaction(() => {
        const plan = deps.executionPlansRepo.create({
          id: planId,
          workspaceId: channel.workspaceId,
          plannerChannelId: channel.id,
          requirementCardId: linkedRequirementCardId,
          plannerAgentId: plannerAgent.id,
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
              verifyCommand: spec.verifyCommand ?? null,
              optional: spec.optional,
              status: 'pending',
              createdAt: timestamp,
              updatedAt: timestamp,
            }),
          );
        }

        const updatedChannel = deps.channelsRepo.update(channel.id, {
          activePlanId: plan.id,
          updatedAt: timestamp,
        });
        if (updatedChannel === null) {
          throw new Error(`Planner channel "${channel.id}" disappeared during propose_plan.`);
        }

        const planMessage = deps.messagesRepo.create({
          channelId: channel.id,
          senderType: 'system',
          senderAgentId: null,
          content: formatPlanProposalMessage(plan, subtasks),
          metadata: { planId: plan.id },
          createdAt: timestamp,
        });

        return { plan, subtasks, updatedChannel, planMessage };
      });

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

      return {
        planId: txResult.plan.id,
        status: 'awaiting_approval',
        subtaskCount: txResult.subtasks.length,
        topologicalOrder: dagResult.topologicalOrder,
        turnDirective: 'end_turn_and_await_wakeup',
      };
    },

    async updatePlanDag(input: UpdatePlanDagInput, session: ActiveMcpSession): Promise<UpdatePlanDagOutput> {
      const plan = resolveActivePlanForSession(session);
      if (
        plan.status !== 'awaiting_approval' &&
        plan.status !== 'running' &&
        plan.status !== 'paused'
      ) {
        throw new Error(
          `Cannot update DAG for plan "${plan.id}" while in status "${plan.status}".`,
        );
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
        validateAssigneeSpec(added);
      }
      for (const patch of input.update) {
        validateAssigneeSpec(patch);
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
            effectiveAssigneeRosterId !== undefined
              ? effectiveAssigneeRosterId
              : cur.assigneeRosterId;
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
            ...(effectiveEphemeralSpec !== undefined
              ? { ephemeralSpec: effectiveEphemeralSpec }
              : {}),
            ...(patch.allowPaths !== undefined ? { allowPaths: [...patch.allowPaths] } : {}),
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
            verifyCommand: added.verifyCommand ?? null,
            optional: added.optional,
            status: 'pending',
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          statusChanges.push({ previousStatus: 'pending', subtask: created });
        }

        return (
          deps.executionPlansRepo.update(plan.id, { updatedAt: timestamp }) ?? plan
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
    },

    async inspectSubtask(input: InspectSubtaskInput, session: ActiveMcpSession): Promise<InspectSubtaskOutput> {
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

      const logTail =
        latestRun !== null && input.logTailLines > 0
          ? deps.orchestrator
              .readSubtaskRunLogEntries(latestRun, input.logTailLines)
              .map((entry) => entry.text)
          : [];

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
        logTail,
      };
    },

    async reviewSubtask(input: ReviewSubtaskInput, session: ActiveMcpSession): Promise<ReviewSubtaskOutput> {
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
        throw new Error(
          `Cannot review subtask "${subtask.id}" while in status "${subtask.status}".`,
        );
      }

      const workspace = deps.workspacesRepo.findById(plan.workspaceId);
      if (
        workspace === null ||
        workspace.repoPath === null ||
        plan.integrationWorktreePath === null ||
        plan.integrationBranch === null
      ) {
        throw new Error(`Plan "${plan.id}" does not have an active integration worktree.`);
      }

      const timestamp = now();

      if (input.verdict === 'accept_and_merge') {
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
          repoPath: workspace.repoPath,
          integrationWorktreePath: plan.integrationWorktreePath,
          integrationBranch: plan.integrationBranch,
          subtaskWorktreePath: subtask.subtaskWorktreePath,
          subtaskBranch: subtask.subtaskBranch,
          baseCommit: subtask.baseCommit,
          allowPaths: subtask.allowPaths,
          cleanupSubtaskWorktree: true,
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
        if (mergeResult.worktreeCleaned) {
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
          worktreeCleaned: mergeResult.worktreeCleaned,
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
          subtask.status === 'merge_conflict' &&
          subtask.subtaskWorktreePath !== null &&
          subtask.subtaskBranch !== null &&
          fs.existsSync(subtask.subtaskWorktreePath)
        ) {
          const syncRes = await deps.worktreeManager.syncSubtaskWorktreeWithIntegration({
            planId: plan.id,
            subtaskId: subtask.id,
            repoPath: workspace.repoPath,
            integrationWorktreePath: plan.integrationWorktreePath,
            integrationBranch: plan.integrationBranch,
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

      // verdict === 'reassign'
      const reassignTo = input.reassignTo;
      if (reassignTo === undefined) {
        throw new Error('reassignTo is required when verdict is "reassign".');
      }
      const feedback = input.feedback?.trim() ?? '';
      if (feedback.length === 0) {
        throw new Error('Non-empty feedback is required when verdict is "reassign".');
      }
      validateAssigneeSpec(reassignTo);

      await deps.orchestrator.disposeSubtaskSession(subtask);

      const keepChanges = reassignTo.keepChanges ?? false;
      let nextBaseCommit = subtask.baseCommit;
      let nextSubtaskBranch = subtask.subtaskBranch;
      let nextSubtaskWorktreePath = subtask.subtaskWorktreePath;

      if (
        !keepChanges &&
        subtask.subtaskWorktreePath !== null &&
        fs.existsSync(subtask.subtaskWorktreePath)
      ) {
        const resetRes = await deps.worktreeManager.resetSubtaskWorktree({
          planId: plan.id,
          subtaskId: subtask.id,
          repoPath: workspace.repoPath,
          integrationWorktreePath: plan.integrationWorktreePath,
          integrationBranch: plan.integrationBranch,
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
    },

    async submitFinalDelivery(
      input: SubmitFinalDeliveryInput,
      session: ActiveMcpSession,
    ): Promise<SubmitFinalDeliveryOutput> {
      const plan = resolveActivePlanForSession(session);
      if (plan.status !== 'running') {
        throw new Error(
          `Cannot submit final delivery for plan "${plan.id}" while in status "${plan.status}".`,
        );
      }
      if (
        plan.integrationBranch === null ||
        plan.targetBranch === null ||
        plan.baseRef === null
      ) {
        throw new Error(`Plan "${plan.id}" does not have initialized Git integration branches.`);
      }
      const workspace = deps.workspacesRepo.findById(plan.workspaceId);
      if (workspace === null || workspace.repoPath === null) {
        throw new Error(`Workspace "${plan.workspaceId}" is not Git-bound.`);
      }

      const subtasks = deps.subtasksRepo.listByPlan(plan.id);
      const readiness = validateFinalDeliveryReadiness(subtasks);
      if (!readiness.ok) {
        throw new Error(readiness.message);
      }

      const diff = await deps.worktreeManager.getPlanDiff({
        repoPath: workspace.repoPath,
        integrationWorktreePath: plan.integrationWorktreePath,
        baseRef: plan.baseRef,
        dirtySnapshotCommit: plan.dirtySnapshotCommit,
        integrationBranch: plan.integrationBranch,
        statOnly: true,
      });

      const timestamp = now();
      const updatedPlan =
        deps.executionPlansRepo.update(plan.id, {
          status: 'ready_to_merge',
          deliverySummary: input.summary,
          verificationNotes: input.verificationNotes,
          updatedAt: timestamp,
        }) ?? plan;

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
        },
      });

      const mergedSubtaskIds = subtasks.filter((s) => s.status === 'merged').map((s) => s.id);

      return {
        planId: updatedPlan.id,
        status: 'ready_to_merge',
        integrationBranch: plan.integrationBranch,
        targetBranch: plan.targetBranch,
        mergedSubtaskIds,
        totalChangedFiles: diff.files.length,
        turnDirective: 'delivery_submitted',
      };
    },
  };
}
