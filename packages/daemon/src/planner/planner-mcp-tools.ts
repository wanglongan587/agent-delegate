import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  type AllowPathOverlapPair,
  type DelegateSubtaskInput,
  DelegateSubtaskInputSchema,
  type DelegateSubtaskOutput,
  EntityIdSchema,
  type EphemeralAgentSpec,
  type ExecutionPlan,
  type InspectSubtaskInput,
  type InspectSubtaskOutput,
  type ListRosterAgentsInput,
  type ListRosterAgentsOutput,
  type PlannerChannel,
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
  findAllowPathOverlaps,
  formatAllowPathOverlaps,
  validateFinalDeliveryReadiness,
  validatePlanDagUpdate,
  validateSubtaskDag,
} from '@agent-delegate/contracts';
import type { EventBus } from '../bus/event-bus.js';
import type {
  ChannelsRepository,
  MessagesRepository,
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
import { isPlanNonTerminalActiveStatus, isSubtaskReadyByDeps } from '../domain/plan/plan-readiness.js';
import { type DagOrchestrator, isTier1ExecutionPlan } from './dag-orchestrator.js';
import type { WorktreeManager } from './worktree-manager.js';

/**
 * M5 ①（07 §7 / §6）：计划期 allowPaths 重叠被拒。
 * 携带冲突对，让规划者 agent 能据此改计划（合并 / 串行化 / 缩小允许路径）。
 */
export class AllowPathOverlapError extends Error {
  readonly code = 'ALLOW_PATHS_OVERLAP';

  constructor(readonly overlaps: readonly AllowPathOverlapPair[]) {
    super(formatAllowPathOverlaps(overlaps));
    this.name = 'AllowPathOverlapError';
  }
}

/**
 * M5 ①（07 §6 / §7）：提案被拦的统一出口。
 * 1) 发布 `plan.proposal_rejected` 事件（实时上屏依据）；
 * 2) 落一条 `senderType:'system'` 消息（`metadata.planProposalRejected`）——**重载不丢**；
 * 3) 抛出携带冲突对的结构化错误，让规划者 agent 能据此改计划（合并 / 串行化 / 缩小路径）。
 *
 * 卡片正文是中文事实摘要，不含任何内部枚举 / 工具回执 / JSON（07 P5）。
 */
function rejectProposalForAllowPathOverlap(
  deps: PlannerMcpToolsDeps,
  input: {
    readonly channelId: string;
    readonly workspaceId: string;
    readonly plannerAgentId: string | null;
    readonly overlaps: readonly AllowPathOverlapPair[];
    /** update_plan_dag 被拒时，计划本身仍在（只是没被改）。 */
    readonly planStillExists: boolean;
    /** 与 createPlannerMcpToolHandlers 同源的时钟（测试可注入）。 */
    readonly now: () => string;
  },
): never {
  const message = formatAllowPathOverlaps(input.overlaps);
  const timestamp = input.now();
  deps.eventBus.publish({
    event_type: 'plan.proposal_rejected',
    workspace_id: input.workspaceId,
    channel_id: input.channelId,
    created_at: timestamp,
    payload: {
      channelId: input.channelId,
      plannerAgentId: input.plannerAgentId,
      reason: 'allow_paths_overlap',
      overlaps: input.overlaps,
      message,
    },
  });

  const cardMessage = deps.messagesRepo.create({
    channelId: input.channelId,
    senderType: 'system',
    senderAgentId: null,
    content: `提案被拦：${message}。${
      input.planStillExists ? '计划没有改动。' : '计划没有创建。'
    }`,
    metadata: {
      planProposalRejected: {
        reason: 'allow_paths_overlap',
        overlaps: input.overlaps.map((pair) => ({
          subtaskIds: [pair.subtaskIds[0], pair.subtaskIds[1]] as [string, string],
          paths: pair.paths.map((p) => [p[0], p[1]] as [string, string]),
        })),
        plannerAgentId: input.plannerAgentId,
        planStillExists: input.planStillExists,
      },
    },
    createdAt: timestamp,
  });
  deps.eventBus.publish({
    event_type: 'message.created',
    workspace_id: input.workspaceId,
    channel_id: input.channelId,
    created_at: cardMessage.createdAt,
    payload: { message: cardMessage },
  });

  throw new AllowPathOverlapError(input.overlaps);
}

export interface PlannerMcpToolsDeps {
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly orchestrator: DagOrchestrator;
  readonly doctorService?: DoctorService;
  readonly onPlanProposed?: (
    planId: string,
    context: { readonly plan: ExecutionPlan; readonly channel: PlannerChannel },
  ) => Promise<void> | void;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

function isNonBlockingDeliveredPrPlan(plan: ExecutionPlan): boolean {
  return plan.status === 'ready_to_merge' && (plan.prUrl ?? null) !== null;
}

function isUnstartedAwaitingApprovalPlan(plan: ExecutionPlan): boolean {
  return (
    !isTier1ExecutionPlan(plan) &&
    plan.status === 'awaiting_approval' &&
    plan.approvedAt === null &&
    plan.integrationWorktreePath === null
  );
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

      const plannerAgentId = session.agentId ?? channel.plannerAgentId ?? channel.defaultRoleId;
      if (plannerAgentId === null) {
        throw new Error(`Planner channel "${channel.id}" has no assigned plannerAgentId.`);
      }
      const plannerAgent = deps.rosterAgentsRepo.findById(plannerAgentId);
      if (plannerAgent === null || !plannerAgent.enabled) {
        throw new Error(`Planner RosterAgent "${plannerAgentId}" was not found or is disabled.`);
      }
      deps.orchestrator.assertPlannerAgentCompatible(plannerAgent);

      // M5 ①（07 §7）：计划期重叠检测——两两求交，命中则拒绝并返回冲突对。
      // 放在**任何副作用之前**：被拒提案不得读计划列表、不得取消 tier1 计划、不得写计划/子任务。
      // （唯一副作用是“提案被拦”卡片消息：它是用户能看到的失败态，07 §6「不能不管」。）
      const overlaps = findAllowPathOverlaps(input.subtasks);
      if (overlaps.length > 0) {
        rejectProposalForAllowPathOverlap(deps, {
          channelId: channel.id,
          workspaceId: channel.workspaceId,
          plannerAgentId,
          overlaps,
          planStillExists: false,
          now,
        });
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
        validateAssigneeSpec(spec);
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

        const previousPlanId =
          supersededPlans.length > 0
            ? supersededPlans[supersededPlans.length - 1]!.plan.id
            : null;

        const plan = deps.executionPlansRepo.create({
          id: planId,
          workspaceId: channel.workspaceId,
          plannerChannelId: channel.id,
          requirementCardId: null,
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

        return { plan, subtasks, updatedChannel, planMessage, supersededPlans };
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
          // Never fail propose_plan if post-proposal hook (e.g. autoApprovePlans on 409 DIRTY_WORKING_TREE) throws.
        }
      }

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

      // M5 ①：update_plan_dag 同样不得制造重叠（否则可绕过 propose_plan 的计划期拦截）。
      // 在任何副作用（取消子任务 / 写库）之前检查；只看**变更后仍存活**的子任务。
      const cancelledIds = new Set(input.cancel);
      const patchById = new Map(input.update.map((p) => [p.id, p] as const));
      const resulting = [
        ...existingSubtasks
          .filter((s) => !cancelledIds.has(s.id))
          .map((s) => {
            const patch = patchById.get(s.id);
            return {
              id: s.id,
              allowPaths: patch?.allowPaths ?? s.allowPaths,
              dependsOn: patch?.dependsOn ?? s.dependsOn,
            };
          }),
        ...input.add.map((a) => ({ id: a.id, allowPaths: a.allowPaths, dependsOn: a.dependsOn })),
      ];
      const dagOverlaps = findAllowPathOverlaps(resulting);
      if (dagOverlaps.length > 0) {
        rejectProposalForAllowPathOverlap(deps, {
          channelId: plan.plannerChannelId,
          workspaceId: plan.workspaceId,
          plannerAgentId: plan.plannerAgentId,
          overlaps: dagOverlaps,
          planStillExists: true,
          now,
        });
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
      if (workspace === null) {
        throw new Error(`Workspace "${plan.workspaceId}" was not found.`);
      }
      const isWorktreePlan =
        workspace.repoPath !== null &&
        plan.integrationWorktreePath !== null &&
        plan.integrationBranch !== null;

      const timestamp = now();

      if (input.verdict === 'accept_and_merge') {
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
      const workspace = deps.workspacesRepo.findById(plan.workspaceId);
      if (workspace === null || workspace.repoPath === null) {
        throw new Error(`Workspace "${plan.workspaceId}" has no bound directory.`);
      }

      const isWorktreePlan =
        plan.integrationBranch !== null &&
        plan.targetBranch !== null &&
        plan.baseRef !== null;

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

      // M5 ②（07 §7）：进入待验收时就把合入前置检测带进事件里（与 /review 同一组数字，
      // 供非 Web 消费者 / 审计使用；Web 侧仍以 /review 为权威）。
      // 检测失败（git 不可用 / 非 Git 计划）就**不发**这个字段，不编造「无冲突」。
      let eventReadiness:
        | { mainAhead: number; conflictFiles: string[]; conflictCheckSupported: boolean }
        | undefined;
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
    },

    async delegateSubtask(
      input: DelegateSubtaskInput,
      session: ActiveMcpSession,
    ): Promise<DelegateSubtaskOutput> {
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

      validateAssigneeSpec({ assigneeRosterId: parsed.assigneeRosterId });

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
          // Unscoped exploratory Tier-1 delegation supersedes prior Tier-1 plans as before.
          for (const tier1Plan of activeTier1Plans) {
            await deps.orchestrator.cancelTier1Plan(
              tier1Plan.id,
              'Superseded by unscoped delegate_subtask call',
            );
          }
        } else {
          const runningScopedNodes: Array<{ readonly id: string; readonly allowPaths: readonly string[] }> = [];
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
              // Prior unscoped running Tier-1 cannot safely run alongside a scoped write without risk of collision.
              await deps.orchestrator.cancelTier1Plan(
                tier1Plan.id,
                'Superseded by scoped delegate_subtask call',
              );
              continue;
            }
            for (const s of activeSubs) {
              runningScopedNodes.push({ id: s.id, allowPaths: s.allowPaths });
            }
          }

          if (runningScopedNodes.length > 0) {
            const overlaps = findAllowPathOverlaps([
              ...runningScopedNodes,
              { id: 'incoming_delegate_subtask', allowPaths: parsed.allowPaths },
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
    },
  };
}
