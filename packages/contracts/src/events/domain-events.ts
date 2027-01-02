import { z } from 'zod/v4';
import { AgentMemoSchema, RosterAgentSchema, SkillSchema } from '../domain/agents.js';
import {
  AllowPathOverlapSchema,
  ChannelMemberSchema,
  ChannelSchema,
  GroupRoutingDecisionSchema,
  GroupRoutingReasonCodeSchema,
  MessageSchema,
} from '../domain/channels.js';
import {
  AdapterIdSchema,
  ExecutionPlanStatusSchema,
  PlannerWakeupTriggerSchema,
  ReviewSubtaskVerdictSchema,
  SubtaskStatusSchema,
  TurnFailureReasonSchema,
  WorktreeSnapshotStateSchema,
} from '../domain/enums.js';
import {
  ExecutionPlanSchema,
  IntegrationWorktreeSchema,
  PrototypeTournamentSchema,
  SubtaskRunSchema,
  SubtaskSchema,
  SubtaskWorktreeSchema,
  VerificationEvidenceBundleSchema,
} from '../domain/plans.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  SafeSessionIdSchema,
} from '../domain/primitives.js';
import { LessonPromotionInboxCardSchema, WorkspaceLessonSchema } from '../api/workspace-lessons.js';
import { HighRiskDiffFuseReportSchema } from '../domain/high-risk-diff.js';
import { WorkspaceMemorySchema, WorkspaceSchema } from '../domain/workspace.js';
import { TaskRoutingGroupSchema, TaskRoutingReceiptSchema } from '../domain/routing.js';
import { CanonicalAgentEventSchema } from './canonical-agent-event.js';

export const M3_DOMAIN_EVENT_TYPES = [
  'workspace.created',
  'workspace.updated',
  'workspace.deleted',
  'workspace.memory_updated',
  'roster_agent.created',
  'roster_agent.updated',
  'roster_agent.deleted',
  'roster_agent.memo_updated',
  'skill.created',
  'skill.updated',
  'skill.deleted',
  'skill.imported',
  'presets.initialized',
] as const;
export const M3DomainEventTypeSchema = z.enum(M3_DOMAIN_EVENT_TYPES);
export type M3DomainEventType = z.infer<typeof M3DomainEventTypeSchema>;

export const WORKSPACE_MEMORY_UPDATED_ACTIONS = [
  'updated',
  'synced_from_repo',
  'synced_to_repo',
] as const;
export const WorkspaceMemoryUpdatedActionSchema = z.enum(WORKSPACE_MEMORY_UPDATED_ACTIONS);
export type WorkspaceMemoryUpdatedAction = z.infer<typeof WorkspaceMemoryUpdatedActionSchema>;

export const WorkspaceCreatedPayloadSchema = z.object({ workspace: WorkspaceSchema });
export type WorkspaceCreatedPayload = z.infer<typeof WorkspaceCreatedPayloadSchema>;

export const WorkspaceUpdatedPayloadSchema = z.object({ workspace: WorkspaceSchema });
export type WorkspaceUpdatedPayload = z.infer<typeof WorkspaceUpdatedPayloadSchema>;

export const WorkspaceDeletedPayloadSchema = z.object({ workspaceId: EntityIdSchema });
export type WorkspaceDeletedPayload = z.infer<typeof WorkspaceDeletedPayloadSchema>;

export const WorkspaceMemoryUpdatedPayloadSchema = z.object({
  memory: WorkspaceMemorySchema,
  action: WorkspaceMemoryUpdatedActionSchema,
});
export type WorkspaceMemoryUpdatedPayload = z.infer<typeof WorkspaceMemoryUpdatedPayloadSchema>;

export const RosterAgentCreatedPayloadSchema = z.object({ agent: RosterAgentSchema });
export type RosterAgentCreatedPayload = z.infer<typeof RosterAgentCreatedPayloadSchema>;

export const RosterAgentUpdatedPayloadSchema = z.object({ agent: RosterAgentSchema });
export type RosterAgentUpdatedPayload = z.infer<typeof RosterAgentUpdatedPayloadSchema>;

export const RosterAgentDeletedPayloadSchema = z.object({ rosterAgentId: EntityIdSchema });
export type RosterAgentDeletedPayload = z.infer<typeof RosterAgentDeletedPayloadSchema>;

export const RosterAgentMemoUpdatedPayloadSchema = z.object({ memo: AgentMemoSchema });
export type RosterAgentMemoUpdatedPayload = z.infer<typeof RosterAgentMemoUpdatedPayloadSchema>;

export const SkillCreatedPayloadSchema = z.object({ skill: SkillSchema });
export type SkillCreatedPayload = z.infer<typeof SkillCreatedPayloadSchema>;

export const SkillUpdatedPayloadSchema = z.object({ skill: SkillSchema });
export type SkillUpdatedPayload = z.infer<typeof SkillUpdatedPayloadSchema>;

export const SkillDeletedPayloadSchema = z.object({ skillId: EntityIdSchema });
export type SkillDeletedPayload = z.infer<typeof SkillDeletedPayloadSchema>;

export const SkillImportedPayloadSchema = z.object({ skill: SkillSchema });
export type SkillImportedPayload = z.infer<typeof SkillImportedPayloadSchema>;

export const PresetsInitializedPayloadSchema = z.object({
  createdSkillIds: z.array(EntityIdSchema),
  createdAgentIds: z.array(EntityIdSchema),
  updatedAgentIds: z.array(EntityIdSchema),
});
export type PresetsInitializedPayload = z.infer<typeof PresetsInitializedPayloadSchema>;

const M3_DOMAIN_EVENT_VARIANTS = [
  z.object({ event_type: z.literal('workspace.created'), payload: WorkspaceCreatedPayloadSchema }),
  z.object({ event_type: z.literal('workspace.updated'), payload: WorkspaceUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('workspace.deleted'), payload: WorkspaceDeletedPayloadSchema }),
  z.object({
    event_type: z.literal('workspace.memory_updated'),
    payload: WorkspaceMemoryUpdatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('roster_agent.created'),
    payload: RosterAgentCreatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('roster_agent.updated'),
    payload: RosterAgentUpdatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('roster_agent.deleted'),
    payload: RosterAgentDeletedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('roster_agent.memo_updated'),
    payload: RosterAgentMemoUpdatedPayloadSchema,
  }),
  z.object({ event_type: z.literal('skill.created'), payload: SkillCreatedPayloadSchema }),
  z.object({ event_type: z.literal('skill.updated'), payload: SkillUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('skill.deleted'), payload: SkillDeletedPayloadSchema }),
  z.object({ event_type: z.literal('skill.imported'), payload: SkillImportedPayloadSchema }),
  z.object({
    event_type: z.literal('presets.initialized'),
    payload: PresetsInitializedPayloadSchema,
  }),
] as const;

export const M3DomainEventSchema = z.discriminatedUnion('event_type', [
  ...M3_DOMAIN_EVENT_VARIANTS,
]);
export type M3DomainEvent = z.infer<typeof M3DomainEventSchema>;

export const M4_DOMAIN_EVENT_TYPES = [
  'channel.created',
  'channel.updated',
  'channel.deleted',
  'channel.member_added',
  'channel.member_updated',
  'channel.member_removed',
  'message.created',
  'group.routing_decision',
  'group.turn_state',
] as const;
export const M4DomainEventTypeSchema = z.enum(M4_DOMAIN_EVENT_TYPES);
export type M4DomainEventType = z.infer<typeof M4DomainEventTypeSchema>;

export const GROUP_ROUTING_TIERS = ['L0', 'L1', 'L2', 'fallback'] as const;
export const GroupRoutingTierSchema = z.enum(GROUP_ROUTING_TIERS);
export type GroupRoutingTier = z.infer<typeof GroupRoutingTierSchema>;

export const GROUP_TURN_STATES = ['started', 'completed', 'failed', 'idle'] as const;
export const GroupTurnStateSchema = z.enum(GROUP_TURN_STATES);
export type GroupTurnState = z.infer<typeof GroupTurnStateSchema>;

export const ChannelCreatedPayloadSchema = z.object({ channel: ChannelSchema });
export type ChannelCreatedPayload = z.infer<typeof ChannelCreatedPayloadSchema>;

export const ChannelUpdatedPayloadSchema = z.object({ channel: ChannelSchema });
export type ChannelUpdatedPayload = z.infer<typeof ChannelUpdatedPayloadSchema>;

export const ChannelDeletedPayloadSchema = z.object({
  channelId: EntityIdSchema,
  workspaceId: EntityIdSchema,
});
export type ChannelDeletedPayload = z.infer<typeof ChannelDeletedPayloadSchema>;

export const ChannelMemberAddedPayloadSchema = z.object({ member: ChannelMemberSchema });
export type ChannelMemberAddedPayload = z.infer<typeof ChannelMemberAddedPayloadSchema>;

export const ChannelMemberUpdatedPayloadSchema = z.object({ member: ChannelMemberSchema });
export type ChannelMemberUpdatedPayload = z.infer<typeof ChannelMemberUpdatedPayloadSchema>;

export const ChannelMemberRemovedPayloadSchema = z.object({
  channelId: EntityIdSchema,
  rosterAgentId: EntityIdSchema,
});
export type ChannelMemberRemovedPayload = z.infer<typeof ChannelMemberRemovedPayloadSchema>;

export const MessageCreatedPayloadSchema = z.object({ message: MessageSchema });
export type MessageCreatedPayload = z.infer<typeof MessageCreatedPayloadSchema>;

export const GroupRoutingDecisionPayloadSchema = z.object({
  channelId: EntityIdSchema,
  tier: GroupRoutingTierSchema,
  decision: GroupRoutingDecisionSchema,
  adapterId: AdapterIdSchema.nullable().optional(),
  latencyMs: NonNegativeSafeIntSchema.optional(),
});
export type GroupRoutingDecisionPayload = z.infer<typeof GroupRoutingDecisionPayloadSchema>;

export const GroupTurnStatePayloadSchema = z.object({
  channelId: EntityIdSchema,
  state: GroupTurnStateSchema,
  rosterAgentId: EntityIdSchema.nullable().optional(),
  runId: NonEmptyStringSchema.nullable().optional(),
  sessionId: NonEmptyStringSchema.nullable().optional(),
  adapterId: AdapterIdSchema.nullable().optional(),
  messageId: PositiveSafeIntSchema.nullable().optional(),
  error: z.string().nullable().optional(),
  failureReason: TurnFailureReasonSchema.nullable().optional(),
  /**
   * M3 C2-A (07 §7「路由理由」): the speaker plus the routing reason that selected it.
   * Additive & optional — legacy emitters without these fields stay valid.
   */
  speakerId: EntityIdSchema.nullable().optional(),
  reasonCode: GroupRoutingReasonCodeSchema.nullable().optional(),
  reason: z.string().nullable().optional(),
});
export type GroupTurnStatePayload = z.infer<typeof GroupTurnStatePayloadSchema>;

const M4_DOMAIN_EVENT_VARIANTS = [
  z.object({ event_type: z.literal('channel.created'), payload: ChannelCreatedPayloadSchema }),
  z.object({ event_type: z.literal('channel.updated'), payload: ChannelUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('channel.deleted'), payload: ChannelDeletedPayloadSchema }),
  z.object({
    event_type: z.literal('channel.member_added'),
    payload: ChannelMemberAddedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('channel.member_updated'),
    payload: ChannelMemberUpdatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('channel.member_removed'),
    payload: ChannelMemberRemovedPayloadSchema,
  }),
  z.object({ event_type: z.literal('message.created'), payload: MessageCreatedPayloadSchema }),
  z.object({
    event_type: z.literal('group.routing_decision'),
    payload: GroupRoutingDecisionPayloadSchema,
  }),
  z.object({ event_type: z.literal('group.turn_state'), payload: GroupTurnStatePayloadSchema }),
] as const;

export const M4DomainEventSchema = z.discriminatedUnion('event_type', [
  ...M4_DOMAIN_EVENT_VARIANTS,
]);
export type M4DomainEvent = z.infer<typeof M4DomainEventSchema>;

export const M5_DOMAIN_EVENT_TYPES = [
  'plan.created',
  'plan.proposal_rejected',
  'plan.updated',
  'plan.status_changed',
  'plan.merged',
  'plan.pr_created',
  'plan.planner_wakeup',
  'plan.high_risk_fuse_triggered',
  'subtask.status_changed',
  'subtask.review_recorded',
  'subtask_run.started',
  'subtask_run.finished',
  'subtask_run.output',
  'worktree.integration_created',
  'worktree.subtask_created',
  'worktree.merge_conflict',
  'worktree.cleaned',
  'tournament.updated',
] as const;
export const M5DomainEventTypeSchema = z.enum(M5_DOMAIN_EVENT_TYPES);
export type M5DomainEventType = z.infer<typeof M5DomainEventTypeSchema>;

/** M5 ①：提案被拒（计划期拦截）。载荷只含拒绝原因与冲突对，不含任何可执行计划。 */
export { AllowPathOverlapSchema };
export type { AllowPathOverlap } from '../domain/channels.js';

export const PlanProposalRejectedPayloadSchema = z.object({
  channelId: EntityIdSchema,
  plannerAgentId: EntityIdSchema.nullable().optional(),
  reason: z.literal('allow_paths_overlap'),
  overlaps: z.array(AllowPathOverlapSchema),
  message: NonEmptyStringSchema,
});
export type PlanProposalRejectedPayload = z.infer<typeof PlanProposalRejectedPayloadSchema>;

export const PlanCreatedPayloadSchema = z.object({
  plan: ExecutionPlanSchema,
  subtasks: z.array(SubtaskSchema),
});
export type PlanCreatedPayload = z.infer<typeof PlanCreatedPayloadSchema>;

export const PlanUpdatedPayloadSchema = z.object({
  plan: ExecutionPlanSchema,
  updatedSubtaskIds: z.array(EntityIdSchema),
  cancelledSubtaskIds: z.array(EntityIdSchema),
});
export type PlanUpdatedPayload = z.infer<typeof PlanUpdatedPayloadSchema>;

/**
 * M5 ②（07 §7「plan 事件带 mainAhead、conflictFiles」）：合入前置检测结果。
 * **可选**：进入 `ready_to_merge` 时由 daemon 计算并发出；旧载荷（无此字段）继续通过。
 * 与 REST 的 `PlanMergeReadinessSchema` 同字段（事件侧不带 checkedAt）。
 */
export const PlanStatusReadinessSchema = z.object({
  mainAhead: NonNegativeSafeIntSchema,
  conflictFiles: z.array(NonEmptyStringSchema),
  conflictCheckSupported: z.boolean(),
});
export type PlanStatusReadiness = z.infer<typeof PlanStatusReadinessSchema>;

export const PlanStatusChangedPayloadSchema = z.object({
  planId: EntityIdSchema,
  workspaceId: EntityIdSchema,
  plannerChannelId: EntityIdSchema,
  previousStatus: ExecutionPlanStatusSchema,
  status: ExecutionPlanStatusSchema,
  reason: NonEmptyStringSchema.optional(),
  /** M5 ②：仅在进入 ready_to_merge 时计算并发出（可选）。 */
  readiness: PlanStatusReadinessSchema.optional(),
  verificationEvidence: VerificationEvidenceBundleSchema.optional(),
});
export type PlanStatusChangedPayload = z.infer<typeof PlanStatusChangedPayloadSchema>;

export const PlanMergedPayloadSchema = z.object({
  plan: ExecutionPlanSchema,
  mergedCommit: NonEmptyStringSchema,
  targetBranch: NonEmptyStringSchema,
});
export type PlanMergedPayload = z.infer<typeof PlanMergedPayloadSchema>;

export const PlanPrCreatedPayloadSchema = z.object({
  planId: EntityIdSchema,
  workspaceId: EntityIdSchema,
  headBranch: NonEmptyStringSchema,
  baseBranch: NonEmptyStringSchema,
  prUrl: NonEmptyStringSchema.nullable(),
  prNumber: PositiveSafeIntSchema.nullable(),
});
export type PlanPrCreatedPayload = z.infer<typeof PlanPrCreatedPayloadSchema>;

export const PlanPlannerWakeupPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  plannerChannelId: EntityIdSchema,
  planId: EntityIdSchema.nullable(),
  trigger: PlannerWakeupTriggerSchema,
  subtaskId: EntityIdSchema.optional(),
  summary: NonEmptyStringSchema.optional(),
});
export type PlanPlannerWakeupPayload = z.infer<typeof PlanPlannerWakeupPayloadSchema>;

export const PlanHighRiskFuseTriggeredPayloadSchema = z.object({
  planId: EntityIdSchema,
  workspaceId: EntityIdSchema,
  subtaskId: EntityIdSchema.nullable().optional(),
  stage: z.enum(['pre_verify', 'pre_merge', 'pre_pr']),
  permissionRequestId: EntityIdSchema.nullable().optional(),
  report: HighRiskDiffFuseReportSchema,
});
export type PlanHighRiskFuseTriggeredPayload = z.infer<
  typeof PlanHighRiskFuseTriggeredPayloadSchema
>;

export const SubtaskStatusChangedPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtask: SubtaskSchema,
  previousStatus: SubtaskStatusSchema,
});
export type SubtaskStatusChangedPayload = z.infer<typeof SubtaskStatusChangedPayloadSchema>;

export const SubtaskReviewRecordedPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtask: SubtaskSchema,
  verdict: ReviewSubtaskVerdictSchema,
  reviewerFeedback: NonEmptyStringSchema.nullable(),
  mergedCommit: NonEmptyStringSchema.nullable(),
});
export type SubtaskReviewRecordedPayload = z.infer<typeof SubtaskReviewRecordedPayloadSchema>;

export const SubtaskRunStartedPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  run: SubtaskRunSchema,
});
export type SubtaskRunStartedPayload = z.infer<typeof SubtaskRunStartedPayloadSchema>;

export const SubtaskRunFinishedPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  run: SubtaskRunSchema,
});
export type SubtaskRunFinishedPayload = z.infer<typeof SubtaskRunFinishedPayloadSchema>;

export const SubtaskRunOutputPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  runId: EntityIdSchema,
  event: CanonicalAgentEventSchema,
});
export type SubtaskRunOutputPayload = z.infer<typeof SubtaskRunOutputPayloadSchema>;

export const WorktreeIntegrationCreatedPayloadSchema = z.object({
  integrationWorktree: IntegrationWorktreeSchema,
});
export type WorktreeIntegrationCreatedPayload = z.infer<
  typeof WorktreeIntegrationCreatedPayloadSchema
>;

export const WorktreeSubtaskCreatedPayloadSchema = z.object({
  subtaskWorktree: SubtaskWorktreeSchema,
});
export type WorktreeSubtaskCreatedPayload = z.infer<typeof WorktreeSubtaskCreatedPayloadSchema>;

export const WorktreeMergeConflictPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  integrationBranch: NonEmptyStringSchema,
  subtaskBranch: NonEmptyStringSchema,
  conflictFiles: z.array(NonEmptyStringSchema),
});
export type WorktreeMergeConflictPayload = z.infer<typeof WorktreeMergeConflictPayloadSchema>;

export const WorktreeCleanedPayloadSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema.nullable(),
  worktreePath: NonEmptyStringSchema,
  branchName: NonEmptyStringSchema.nullable(),
});
export type WorktreeCleanedPayload = z.infer<typeof WorktreeCleanedPayloadSchema>;

export const TournamentUpdatedPayloadSchema = z.object({
  tournament: PrototypeTournamentSchema,
});
export type TournamentUpdatedPayload = z.infer<typeof TournamentUpdatedPayloadSchema>;

const M5_DOMAIN_EVENT_VARIANTS = [
  z.object({ event_type: z.literal('plan.created'), payload: PlanCreatedPayloadSchema }),
  z.object({
    event_type: z.literal('plan.proposal_rejected'),
    payload: PlanProposalRejectedPayloadSchema,
  }),
  z.object({ event_type: z.literal('plan.updated'), payload: PlanUpdatedPayloadSchema }),
  z.object({
    event_type: z.literal('plan.status_changed'),
    payload: PlanStatusChangedPayloadSchema,
  }),
  z.object({ event_type: z.literal('plan.merged'), payload: PlanMergedPayloadSchema }),
  z.object({ event_type: z.literal('plan.pr_created'), payload: PlanPrCreatedPayloadSchema }),
  z.object({
    event_type: z.literal('plan.planner_wakeup'),
    payload: PlanPlannerWakeupPayloadSchema,
  }),
  z.object({
    event_type: z.literal('plan.high_risk_fuse_triggered'),
    payload: PlanHighRiskFuseTriggeredPayloadSchema,
  }),
  z.object({
    event_type: z.literal('subtask.status_changed'),
    payload: SubtaskStatusChangedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('subtask.review_recorded'),
    payload: SubtaskReviewRecordedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('subtask_run.started'),
    payload: SubtaskRunStartedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('subtask_run.finished'),
    payload: SubtaskRunFinishedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('subtask_run.output'),
    payload: SubtaskRunOutputPayloadSchema,
  }),
  z.object({
    event_type: z.literal('worktree.integration_created'),
    payload: WorktreeIntegrationCreatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('worktree.subtask_created'),
    payload: WorktreeSubtaskCreatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('worktree.merge_conflict'),
    payload: WorktreeMergeConflictPayloadSchema,
  }),
  z.object({ event_type: z.literal('worktree.cleaned'), payload: WorktreeCleanedPayloadSchema }),
  z.object({
    event_type: z.literal('tournament.updated'),
    payload: TournamentUpdatedPayloadSchema,
  }),
] as const;

export const M5DomainEventSchema = z.discriminatedUnion('event_type', [
  ...M5_DOMAIN_EVENT_VARIANTS,
]);
export type M5DomainEvent = z.infer<typeof M5DomainEventSchema>;

export const V4_DOMAIN_EVENT_TYPES = [
  'workspace.files_changed',
  'workspace.prompt_budget_evaluated',
  'workspace.prompt_budget_exceeded',
  'workspace.lesson_promotion_ready',
  'workspace.memory_conflict',
  'channel.queue_updated',
  'worktree.snapshot_updated',
] as const;
export const V4DomainEventTypeSchema = z.enum(V4_DOMAIN_EVENT_TYPES);
export type V4DomainEventType = z.infer<typeof V4DomainEventTypeSchema>;

export const WorkspaceFilesChangedPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  channelId: EntityIdSchema.nullable(),
  runId: EntityIdSchema.nullable(),
  paths: z.array(z.string()),
  sourceTool: NonEmptyStringSchema.nullable(),
});
export type WorkspaceFilesChangedPayload = z.infer<typeof WorkspaceFilesChangedPayloadSchema>;

export const WorkspacePromptBudgetEvaluatedPayloadSchema = z.object({
  workspaceId: EntityIdSchema.nullable(),
  channelId: EntityIdSchema.nullable(),
  runId: NonEmptyStringSchema,
  sessionId: SafeSessionIdSchema,
  adapterId: AdapterIdSchema,
  systemPromptBytes: NonNegativeSafeIntSchema,
  softBudgetBytes: PositiveSafeIntSchema,
  overBudget: z.boolean(),
  offloadedSections: z.array(NonEmptyStringSchema),
  mountedSkillNames: z.array(NonEmptyStringSchema),
  mountedSkillPaths: z.array(NonEmptyStringSchema),
  onDemandDocPaths: z.array(NonEmptyStringSchema),
});
export type WorkspacePromptBudgetEvaluatedPayload = z.infer<
  typeof WorkspacePromptBudgetEvaluatedPayloadSchema
>;

export const WorkspacePromptBudgetExceededPayloadSchema = z.object({
  workspaceId: EntityIdSchema.nullable(),
  channelId: EntityIdSchema.nullable(),
  runId: NonEmptyStringSchema,
  sessionId: SafeSessionIdSchema,
  adapterId: AdapterIdSchema,
  systemPromptBytes: NonNegativeSafeIntSchema,
  softBudgetBytes: PositiveSafeIntSchema,
  excessBytes: PositiveSafeIntSchema,
  offloadedSections: z.array(NonEmptyStringSchema),
  onDemandRoutingCount: NonNegativeSafeIntSchema,
});
export type WorkspacePromptBudgetExceededPayload = z.infer<
  typeof WorkspacePromptBudgetExceededPayloadSchema
>;

export const WorkspaceLessonPromotionReadyPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  lesson: WorkspaceLessonSchema,
  inboxCardDraft: LessonPromotionInboxCardSchema,
  suggestedCheckScript: NonEmptyStringSchema,
  howToFix: NonEmptyStringSchema,
});
export type WorkspaceLessonPromotionReadyPayload = z.infer<
  typeof WorkspaceLessonPromotionReadyPayloadSchema
>;

export const WorkspaceMemoryConflictPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  entryId: EntityIdSchema,
  resolved: z.boolean(),
});

export const ChannelQueueUpdatedPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  channelId: EntityIdSchema,
  queuedCount: NonNegativeSafeIntSchema,
  queuedRunIds: z.array(EntityIdSchema),
});
export type ChannelQueueUpdatedPayload = z.infer<typeof ChannelQueueUpdatedPayloadSchema>;

export const WorktreeSnapshotUpdatedPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  snapshotId: EntityIdSchema,
  state: WorktreeSnapshotStateSchema,
  activeCount: NonNegativeSafeIntSchema,
});
export type WorktreeSnapshotUpdatedPayload = z.infer<typeof WorktreeSnapshotUpdatedPayloadSchema>;

const V4_DOMAIN_EVENT_VARIANTS = [
  z.object({
    event_type: z.literal('workspace.files_changed'),
    payload: WorkspaceFilesChangedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('workspace.prompt_budget_evaluated'),
    payload: WorkspacePromptBudgetEvaluatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('workspace.prompt_budget_exceeded'),
    payload: WorkspacePromptBudgetExceededPayloadSchema,
  }),
  z.object({
    event_type: z.literal('workspace.lesson_promotion_ready'),
    payload: WorkspaceLessonPromotionReadyPayloadSchema,
  }),
  z.object({
    event_type: z.literal('workspace.memory_conflict'),
    payload: WorkspaceMemoryConflictPayloadSchema,
  }),
  z.object({
    event_type: z.literal('channel.queue_updated'),
    payload: ChannelQueueUpdatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('worktree.snapshot_updated'),
    payload: WorktreeSnapshotUpdatedPayloadSchema,
  }),
] as const;

export const V4DomainEventSchema = z.discriminatedUnion('event_type', [
  ...V4_DOMAIN_EVENT_VARIANTS,
]);
export type V4DomainEvent = z.infer<typeof V4DomainEventSchema>;

export const DOMAIN_EVENT_TYPES = [
  ...M3_DOMAIN_EVENT_TYPES,
  ...M4_DOMAIN_EVENT_TYPES,
  ...M5_DOMAIN_EVENT_TYPES,
  ...V4_DOMAIN_EVENT_TYPES,
] as const;
export const DomainEventTypeSchema = z.enum(DOMAIN_EVENT_TYPES);
export type DomainEventType = z.infer<typeof DomainEventTypeSchema>;

export const DOMAIN_EVENT_PAYLOAD_SCHEMAS: Readonly<Record<DomainEventType, z.ZodType>> = {
  'workspace.created': WorkspaceCreatedPayloadSchema,
  'workspace.updated': WorkspaceUpdatedPayloadSchema,
  'workspace.deleted': WorkspaceDeletedPayloadSchema,
  'workspace.memory_updated': WorkspaceMemoryUpdatedPayloadSchema,
  'roster_agent.created': RosterAgentCreatedPayloadSchema,
  'roster_agent.updated': RosterAgentUpdatedPayloadSchema,
  'roster_agent.deleted': RosterAgentDeletedPayloadSchema,
  'roster_agent.memo_updated': RosterAgentMemoUpdatedPayloadSchema,
  'skill.created': SkillCreatedPayloadSchema,
  'skill.updated': SkillUpdatedPayloadSchema,
  'skill.deleted': SkillDeletedPayloadSchema,
  'skill.imported': SkillImportedPayloadSchema,
  'presets.initialized': PresetsInitializedPayloadSchema,
  'channel.created': ChannelCreatedPayloadSchema,
  'channel.updated': ChannelUpdatedPayloadSchema,
  'channel.deleted': ChannelDeletedPayloadSchema,
  'channel.member_added': ChannelMemberAddedPayloadSchema,
  'channel.member_updated': ChannelMemberUpdatedPayloadSchema,
  'channel.member_removed': ChannelMemberRemovedPayloadSchema,
  'message.created': MessageCreatedPayloadSchema,
  'group.routing_decision': GroupRoutingDecisionPayloadSchema,
  'group.turn_state': GroupTurnStatePayloadSchema,
  'plan.created': PlanCreatedPayloadSchema,
  'plan.proposal_rejected': PlanProposalRejectedPayloadSchema,
  'plan.updated': PlanUpdatedPayloadSchema,
  'plan.status_changed': PlanStatusChangedPayloadSchema,
  'plan.merged': PlanMergedPayloadSchema,
  'plan.pr_created': PlanPrCreatedPayloadSchema,
  'plan.planner_wakeup': PlanPlannerWakeupPayloadSchema,
  'plan.high_risk_fuse_triggered': PlanHighRiskFuseTriggeredPayloadSchema,
  'subtask.status_changed': SubtaskStatusChangedPayloadSchema,
  'subtask.review_recorded': SubtaskReviewRecordedPayloadSchema,
  'subtask_run.started': SubtaskRunStartedPayloadSchema,
  'subtask_run.finished': SubtaskRunFinishedPayloadSchema,
  'subtask_run.output': SubtaskRunOutputPayloadSchema,
  'worktree.integration_created': WorktreeIntegrationCreatedPayloadSchema,
  'worktree.subtask_created': WorktreeSubtaskCreatedPayloadSchema,
  'worktree.merge_conflict': WorktreeMergeConflictPayloadSchema,
  'worktree.cleaned': WorktreeCleanedPayloadSchema,
  'tournament.updated': TournamentUpdatedPayloadSchema,
  'workspace.files_changed': WorkspaceFilesChangedPayloadSchema,
  'workspace.prompt_budget_evaluated': WorkspacePromptBudgetEvaluatedPayloadSchema,
  'workspace.prompt_budget_exceeded': WorkspacePromptBudgetExceededPayloadSchema,
  'workspace.lesson_promotion_ready': WorkspaceLessonPromotionReadyPayloadSchema,
  'workspace.memory_conflict': WorkspaceMemoryConflictPayloadSchema,
  'channel.queue_updated': ChannelQueueUpdatedPayloadSchema,
  'worktree.snapshot_updated': WorktreeSnapshotUpdatedPayloadSchema,
};

export const DomainEventSchema = z.discriminatedUnion('event_type', [
  ...M3_DOMAIN_EVENT_VARIANTS,
  ...M4_DOMAIN_EVENT_VARIANTS,
  ...M5_DOMAIN_EVENT_VARIANTS,
  ...V4_DOMAIN_EVENT_VARIANTS,
]);
export type DomainEvent = z.infer<typeof DomainEventSchema>;

export const ROUTING_DOMAIN_EVENT_TYPES = ['routing.decided', 'routing.group_updated'] as const;
export const RoutingDomainEventTypeSchema = z.enum(ROUTING_DOMAIN_EVENT_TYPES);
export type RoutingDomainEventType = z.infer<typeof RoutingDomainEventTypeSchema>;

export const RoutingDecidedPayloadSchema = z.object({
  workspaceId: EntityIdSchema,
  channelId: EntityIdSchema,
  messageId: PositiveSafeIntSchema.nullable().default(null),
  receipt: TaskRoutingReceiptSchema,
});
export type RoutingDecidedPayload = z.infer<typeof RoutingDecidedPayloadSchema>;

export const RoutingGroupUpdatedPayloadSchema = z.object({
  workspaceId: EntityIdSchema.nullable(),
  group: TaskRoutingGroupSchema,
});
export type RoutingGroupUpdatedPayload = z.infer<typeof RoutingGroupUpdatedPayloadSchema>;

export const RoutingDomainEventSchema = z.discriminatedUnion('event_type', [
  z.object({ event_type: z.literal('routing.decided'), payload: RoutingDecidedPayloadSchema }),
  z.object({
    event_type: z.literal('routing.group_updated'),
    payload: RoutingGroupUpdatedPayloadSchema,
  }),
]);
export type RoutingDomainEvent = z.infer<typeof RoutingDomainEventSchema>;
