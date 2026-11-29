import { z } from 'zod/v4';
import { AgentMemoSchema, RosterAgentSchema, SkillSchema } from '../domain/agents.js';
import {
  ChannelMemberSchema,
  ChannelSchema,
  GroupRoutingDecisionSchema,
  MessageSchema,
  RequirementCardSchema,
} from '../domain/channels.js';
import { AdapterIdSchema, TurnFailureReasonSchema } from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { WorkspaceMemorySchema, WorkspaceSchema } from '../domain/workspace.js';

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
  z.object({ event_type: z.literal('roster_agent.created'), payload: RosterAgentCreatedPayloadSchema }),
  z.object({ event_type: z.literal('roster_agent.updated'), payload: RosterAgentUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('roster_agent.deleted'), payload: RosterAgentDeletedPayloadSchema }),
  z.object({
    event_type: z.literal('roster_agent.memo_updated'),
    payload: RosterAgentMemoUpdatedPayloadSchema,
  }),
  z.object({ event_type: z.literal('skill.created'), payload: SkillCreatedPayloadSchema }),
  z.object({ event_type: z.literal('skill.updated'), payload: SkillUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('skill.deleted'), payload: SkillDeletedPayloadSchema }),
  z.object({ event_type: z.literal('skill.imported'), payload: SkillImportedPayloadSchema }),
  z.object({ event_type: z.literal('presets.initialized'), payload: PresetsInitializedPayloadSchema }),
] as const;

export const M3DomainEventSchema = z.discriminatedUnion('event_type', [...M3_DOMAIN_EVENT_VARIANTS]);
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
  'group.paused_for_user',
  'group.resumed',
  'requirement_card.created',
  'requirement_card.updated',
  'requirement_card.handed_off',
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
  autoTurnsRemaining: NonNegativeSafeIntSchema,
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
  autoTurnsRemaining: NonNegativeSafeIntSchema,
});
export type GroupTurnStatePayload = z.infer<typeof GroupTurnStatePayloadSchema>;

export const GroupPausedForUserPayloadSchema = z.object({
  channelId: EntityIdSchema,
  reason: z.string(),
  autoTurnsRemaining: NonNegativeSafeIntSchema,
});
export type GroupPausedForUserPayload = z.infer<typeof GroupPausedForUserPayloadSchema>;

export const GroupResumedPayloadSchema = z.object({
  channelId: EntityIdSchema,
  autoTurnsRemaining: NonNegativeSafeIntSchema,
});
export type GroupResumedPayload = z.infer<typeof GroupResumedPayloadSchema>;

export const RequirementCardCreatedPayloadSchema = z.object({ card: RequirementCardSchema });
export type RequirementCardCreatedPayload = z.infer<typeof RequirementCardCreatedPayloadSchema>;

export const RequirementCardUpdatedPayloadSchema = z.object({ card: RequirementCardSchema });
export type RequirementCardUpdatedPayload = z.infer<typeof RequirementCardUpdatedPayloadSchema>;

export const RequirementCardHandedOffPayloadSchema = z.object({
  card: RequirementCardSchema,
  targetPlannerChannelId: EntityIdSchema,
  handoffMessageId: PositiveSafeIntSchema,
});
export type RequirementCardHandedOffPayload = z.infer<typeof RequirementCardHandedOffPayloadSchema>;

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
  z.object({
    event_type: z.literal('group.paused_for_user'),
    payload: GroupPausedForUserPayloadSchema,
  }),
  z.object({ event_type: z.literal('group.resumed'), payload: GroupResumedPayloadSchema }),
  z.object({
    event_type: z.literal('requirement_card.created'),
    payload: RequirementCardCreatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('requirement_card.updated'),
    payload: RequirementCardUpdatedPayloadSchema,
  }),
  z.object({
    event_type: z.literal('requirement_card.handed_off'),
    payload: RequirementCardHandedOffPayloadSchema,
  }),
] as const;

export const M4DomainEventSchema = z.discriminatedUnion('event_type', [...M4_DOMAIN_EVENT_VARIANTS]);
export type M4DomainEvent = z.infer<typeof M4DomainEventSchema>;

export const DOMAIN_EVENT_TYPES = [...M3_DOMAIN_EVENT_TYPES, ...M4_DOMAIN_EVENT_TYPES] as const;
export const DomainEventTypeSchema = z.enum(DOMAIN_EVENT_TYPES);
export type DomainEventType = z.infer<typeof DomainEventTypeSchema>;

export const DomainEventSchema = z.discriminatedUnion('event_type', [
  ...M3_DOMAIN_EVENT_VARIANTS,
  ...M4_DOMAIN_EVENT_VARIANTS,
]);
export type DomainEvent = z.infer<typeof DomainEventSchema>;
