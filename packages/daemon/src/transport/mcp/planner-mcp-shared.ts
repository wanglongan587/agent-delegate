import {
  type AllowPathOverlapPair,
  type EphemeralAgentSpec,
  type ExecutionPlan,
  formatAllowPathOverlaps,
  type PlannerChannel,
  type Subtask,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type {
  EventsLogRepositoryPort as EventsLogRepository,
  MessagesRepositoryPort as MessagesRepository,
  PermissionRequestsRepositoryPort as PermissionRequestsRepository,
} from '../../ports/repositories.js';
import type {
  DeliberateDecisionsRepositoryPort,
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtaskRunsRepositoryPort as SubtaskRunsRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { RequirementCardsRepositoryPort as RequirementCardsRepository } from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { SqliteTransactionStorePort as SqliteStoreLike } from '../../ports/repositories.js';
import type { ColdStartReviewInvocation } from '../../application/plans/adversarial-review-gate.js';
import type { DoctorService } from '../../application/doctor/doctor-service.js';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { isPlanNonTerminalActiveStatus } from '../../domain/plan/plan-readiness.js';
import type { ActiveMcpSessionPort as ActiveMcpSession } from '../../ports/runtime.js';
import type { DagOrchestrator } from '../../application/plans/dag-orchestrator.js';
import type { ReadonlyFileReadAuditEntry } from '../../application/plans/readonly-file-reader.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { BrowserReceiptRunnerPort } from '../../ports/verification.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import type { IntegrationVerifyGatePort } from '../../ports/worktree-isolation.js';

export class AllowPathOverlapError extends Error {
  readonly code = 'ALLOW_PATHS_OVERLAP';

  constructor(
    readonly overlaps: readonly AllowPathOverlapPair[],
    message = formatAllowPathOverlaps(overlaps),
  ) {
    super(message);
    this.name = 'AllowPathOverlapError';
  }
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
  readonly requirementCardsRepo?: RequirementCardsRepository;
  readonly deliberateDecisionsRepo?: DeliberateDecisionsRepositoryPort;
  readonly eventsLogRepo?: EventsLogRepository;
  readonly permissionRequestsRepo?: PermissionRequestsRepository;
  readonly eventBus: EventBus;
  readonly worktreeManager: WorktreeManager;
  readonly integrationVerifyGate?: IntegrationVerifyGatePort;
  readonly browserReceiptRunner?: BrowserReceiptRunnerPort;
  readonly reviewMounter?: Pick<
    import('../../ports/session-overlay.js').SessionOverlayFullPort,
    'captureWorkspaceBaseline' | 'verifyAllowPaths'
  >;
  readonly orchestrator: DagOrchestrator;
  readonly doctorService?: DoctorService;
  readonly currentGroup?: (
    workspaceId: string,
  ) => import('@agent-delegate/contracts').TaskRoutingGroup | null;
  readonly invokeColdStartReviewer?: (
    inv: ColdStartReviewInvocation & {
      readonly planId?: string;
      readonly workspaceId?: string;
      readonly channelId?: string;
    },
  ) => Promise<{ readonly rawText: string; readonly runId?: string | null }>;
  readonly onPlanProposed?: (
    planId: string,
    context: { readonly plan: ExecutionPlan; readonly channel: PlannerChannel },
  ) => Promise<void> | void;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  readonly localFs?: LocalFsPort;
  readonly onReadonlyFileAudit?: (entry: ReadonlyFileReadAuditEntry) => void;
  readonly getExtraSecrets?: () => readonly (string | undefined)[];
}

export interface PlannerMcpRuntimeContext {
  readonly deps: PlannerMcpToolsDeps;
  readonly now: () => string;
  readonly idGenerator: () => string;
}

export function rejectProposalForAllowPathOverlap(
  deps: PlannerMcpToolsDeps,
  input: {
    readonly channelId: string;
    readonly workspaceId: string;
    readonly plannerAgentId: string | null;
    readonly overlaps: readonly AllowPathOverlapPair[];
    readonly planStillExists: boolean;
    readonly now: () => string;
  },
): never {
  const hasWholeWorkspaceConflict = input.overlaps.some((pair) =>
    pair.paths.some(([a, b]) => a === '.' || b === '.'),
  );
  const baseMessage = formatAllowPathOverlaps(input.overlaps);
  const message = hasWholeWorkspaceConflict
    ? `${baseMessage}（并行可写子任务禁止留空 allowPaths: []，请声明互不重叠路径或通过 dependsOn 串行化）`
    : baseMessage;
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
    content: `提案被拦：${message}。${input.planStillExists ? '计划没有改动。' : '计划没有创建。'}`,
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

  throw new AllowPathOverlapError(input.overlaps, message);
}

export function isNonBlockingDeliveredPrPlan(plan: ExecutionPlan): boolean {
  return plan.status === 'ready_to_merge' && (plan.prUrl ?? null) !== null;
}

export function isUnstartedAwaitingApprovalPlan(plan: ExecutionPlan): boolean {
  return (
    !isTier1ExecutionPlan(plan) &&
    plan.status === 'awaiting_approval' &&
    plan.approvedAt === null &&
    plan.integrationWorktreePath === null
  );
}

export function formatPlanProposalMessage(
  plan: ExecutionPlan,
  subtasks: readonly Subtask[],
): string {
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

export function validateAssigneeSpec(
  deps: PlannerMcpToolsDeps,
  spec: {
    readonly assigneeRosterId?: string | null;
    readonly ephemeralSpec?: EphemeralAgentSpec | null;
  },
): void {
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
}

export function resolveActivePlanForSession(
  deps: PlannerMcpToolsDeps,
  session: ActiveMcpSession,
): ExecutionPlan {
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
}

export function resolveSkillNames(
  deps: PlannerMcpToolsDeps,
  skillIds: readonly string[],
): string[] {
  return skillIds.map((skillId) => deps.skillsIndexRepo.findById(skillId)?.name ?? skillId);
}

export function isSubtaskAssigneeReadOnly(
  rosterAgentsRepo: RosterAgentsRepository,
  assigneeRosterId?: string | null,
): boolean {
  if (assigneeRosterId === undefined || assigneeRosterId === null) {
    return false;
  }
  return (
    (rosterAgentsRepo.findById(assigneeRosterId)?.permissionMode ?? 'workspace_write') ===
    'readonly_review'
  );
}
