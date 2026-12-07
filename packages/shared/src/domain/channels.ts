import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  DEFAULT_ROOM_MODE,
  IsolationModeSchema,
  MessageSenderTypeSchema,
  ReasoningEffortSchema,
  RequirementCardStatusSchema,
  RfcRuleSchema,
  RoomModeSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  RepoRelativeAllowPathSchema,
  SafeCliSessionIdSchema,
} from './primitives.js';

export const DEFAULT_GROUP_MAX_AUTO_TURNS = 5;

const BaseChannelFields = {
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  title: NonEmptyStringSchema,
  pinned: z.boolean().default(false),
  activeScenarioId: EntityIdSchema.nullable().default(null),
  isolationMode: IsolationModeSchema.default('worktree'),
  rfcRule: RfcRuleSchema.default('debate'),
  defaultRoleId: EntityIdSchema.nullable().default(null),
  sessionModelOverride: NonEmptyStringSchema.nullable().default(null),
  sessionEffortOverride: ReasoningEffortSchema.nullable().default(null),
  autoApprovePlans: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
};

const GroupRoomBaseSchema = z
  .object({
    ...BaseChannelFields,
    type: z.literal('group'),
    roomMode: RoomModeSchema.default(DEFAULT_ROOM_MODE),
    scenarioPrompt: z.string().nullable(),
    maxAutoTurns: z.number().int().safe().min(1).max(50).default(DEFAULT_GROUP_MAX_AUTO_TURNS),
    autoTurnsRemaining: z.number().int().safe().min(0).max(50).optional(),
    isPausedForUser: z.boolean().default(false),
    templateId: NonEmptyStringSchema.nullable(),
  })
  .superRefine((room, ctx) => {
    if (room.autoTurnsRemaining !== undefined && room.autoTurnsRemaining > room.maxAutoTurns) {
      ctx.addIssue({
        code: 'custom',
        path: ['autoTurnsRemaining'],
        message: 'autoTurnsRemaining must be less than or equal to maxAutoTurns.',
      });
    }
  });

/**
 * GroupRoom — multi-agent discussion, debate, or roleplay arena (strictly read-only in repo-bound Workspaces).
 */
export const GroupRoomSchema = GroupRoomBaseSchema.transform((room) => ({
  ...room,
  autoTurnsRemaining: room.autoTurnsRemaining ?? room.maxAutoTurns,
}));
export type GroupRoom = z.infer<typeof GroupRoomSchema>;

/**
 * PlannerChannel — dedicated delivery channel between the user and a single Planner.
 */
export const PlannerChannelSchema = z.object({
  ...BaseChannelFields,
  type: z.literal('planner'),
  plannerAgentId: EntityIdSchema.nullable(),
  activePlanId: EntityIdSchema.nullable(),
});
export type PlannerChannel = z.infer<typeof PlannerChannelSchema>;

/** Discriminated union mapping 1:1 to the `channels` table. */
export const ChannelSchema = z
  .discriminatedUnion('type', [PlannerChannelSchema, GroupRoomBaseSchema])
  .transform((ch) =>
    ch.type === 'group'
      ? { ...ch, autoTurnsRemaining: ch.autoTurnsRemaining ?? ch.maxAutoTurns }
      : ch,
  );
export type Channel = z.infer<typeof ChannelSchema>;

/** Relational membership row in `channel_members`. */
export const ChannelMemberSchema = z.object({
  channelId: EntityIdSchema,
  rosterAgentId: EntityIdSchema,
  roleInRoom: z.string().nullable(),
  stanceRole: NonEmptyStringSchema.nullable().default(null),
  addedAt: IsoDateTimeSchema,
});
export type ChannelMember = z.infer<typeof ChannelMemberSchema>;

/** Persistent `(channel_id, roster_agent_id)` session and delta transcript cursor in `room_agent_sessions`. */
export const RoomAgentSessionSchema = z.object({
  channelId: EntityIdSchema,
  rosterAgentId: EntityIdSchema,
  cliSessionId: SafeCliSessionIdSchema.nullable(),
  sandboxPath: NonEmptyStringSchema.nullable(),
  lastSeenMsgId: NonNegativeSafeIntSchema.default(0),
  updatedAt: IsoDateTimeSchema,
});
export type RoomAgentSession = z.infer<typeof RoomAgentSessionSchema>;

export const RebuttalTargetSchema = z.object({
  author: NonEmptyStringSchema,
  quote: NonEmptyStringSchema,
  messageId: PositiveSafeIntSchema.optional(),
});
export type RebuttalTarget = z.infer<typeof RebuttalTargetSchema>;

export const WorkTraceStepMetadataSchema = z.object({
  kind: NonEmptyStringSchema,
  text: NonEmptyStringSchema,
});
export type WorkTraceStepMetadata = z.infer<typeof WorkTraceStepMetadataSchema>;

export const MessageChangedFileRefSchema = z.object({
  path: NonEmptyStringSchema,
  status: z.enum(['added', 'modified', 'deleted']),
  added: NonNegativeSafeIntSchema,
  removed: NonNegativeSafeIntSchema,
  roleCode: NonEmptyStringSchema.optional(),
});
export type MessageChangedFileRef = z.infer<typeof MessageChangedFileRefSchema>;

/** Structured provenance metadata attached to a Message. */
export const MessageMetadataSchema = z.object({
  mentionedAgentIds: z.array(EntityIdSchema).optional(),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  inspectedFiles: z.array(NonEmptyStringSchema).optional(),
  thinking: z.string().optional(),
  planId: EntityIdSchema.optional(),
  permissionRequestId: EntityIdSchema.optional(),
  requirementCardId: EntityIdSchema.optional(),
  runId: EntityIdSchema.optional(),
  adapterId: AdapterIdSchema.optional(),
  model: NonEmptyStringSchema.optional(),
  stanceRole: NonEmptyStringSchema.optional(),
  rebuttalTarget: RebuttalTargetSchema.optional(),
  tier: z.enum(['tier0', 'tier1', 'tier2']).optional(),
  subtaskId: EntityIdSchema.optional(),
  workTraceSteps: z.array(WorkTraceStepMetadataSchema).optional(),
  effort: ReasoningEffortSchema.optional(),
  steered: z.boolean().optional(),
  changedFiles: z.array(MessageChangedFileRefSchema).optional(),
});
export type MessageMetadata = z.infer<typeof MessageMetadataSchema>;

/**
 * Channel message row in `messages` (`id` is a positive safe integer for `id > last_seen_msg_id` delta cursors).
 */
export const MessageSchema = z
  .object({
    id: PositiveSafeIntSchema,
    channelId: EntityIdSchema,
    senderType: MessageSenderTypeSchema,
    senderAgentId: EntityIdSchema.nullable(),
    content: NonEmptyStringSchema,
    metadata: MessageMetadataSchema.default({}),
    createdAt: IsoDateTimeSchema,
  })
  .superRefine((msg, ctx) => {
    if (msg.senderType === 'agent' && msg.senderAgentId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['senderAgentId'],
        message: 'senderAgentId is required when senderType is "agent".',
      });
    }
    if (msg.senderType !== 'agent' && msg.senderAgentId !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['senderAgentId'],
        message: 'senderAgentId must be null when senderType is not "agent".',
      });
    }
  });
export type Message = z.infer<typeof MessageSchema>;

/**
 * DirectorInstruction — out-of-character stage cue injected into a GroupRoom without direct dialogue reply.
 */
export const DirectorInstructionSchema = z.object({
  id: PositiveSafeIntSchema,
  channelId: EntityIdSchema,
  senderType: z.literal('director'),
  senderAgentId: z.null(),
  content: NonEmptyStringSchema,
  metadata: MessageMetadataSchema.default({}),
  createdAt: IsoDateTimeSchema,
});
export type DirectorInstruction = z.infer<typeof DirectorInstructionSchema>;

/**
 * RequirementCard — structured consensus summary distilled from a GroupRoom for handoff to a PlannerChannel.
 */
export const RequirementCardSchema = z
  .object({
    id: EntityIdSchema,
    workspaceId: EntityIdSchema,
    sourceGroupRoomId: EntityIdSchema,
    targetPlannerChannelId: EntityIdSchema.nullable(),
    sourceMessageIds: z.array(PositiveSafeIntSchema).default([]),
    title: NonEmptyStringSchema,
    backgroundGoal: NonEmptyStringSchema,
    agreedDecisions: z.array(NonEmptyStringSchema).default([]),
    excludedScope: z.array(NonEmptyStringSchema).default([]),
    relatedCodePaths: z.array(RepoRelativeAllowPathSchema).default([]),
    status: RequirementCardStatusSchema.default('draft'),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .superRefine((card, ctx) => {
    if (card.status === 'handed_off' && card.targetPlannerChannelId === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['targetPlannerChannelId'],
        message: 'targetPlannerChannelId is required when status is "handed_off".',
      });
    }
  });
export type RequirementCard = z.infer<typeof RequirementCardSchema>;

/** L1/L2 Group Moderator Router structured JSON decision. */
export const GroupRoutingDecisionSchema = z.object({
  nextSpeakerIds: z.array(EntityIdSchema),
  shouldPauseForUser: z.boolean(),
  reason: z.string(),
});
export type GroupRoutingDecision = z.infer<typeof GroupRoutingDecisionSchema>;
