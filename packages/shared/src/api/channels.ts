import { z } from 'zod/v4';
import {
  ChannelMemberSchema,
  ChannelSchema,
  DirectorInstructionSchema,
  GroupRoomSchema,
  MessageSchema,
  PlannerChannelSchema,
  RequirementCardSchema,
  RoomAgentSessionSchema,
} from '../domain/channels.js';
import {
  ChannelTypeSchema,
  IsolationModeSchema,
  ReasoningEffortSchema,
  RfcRuleSchema,
  RoomModeSchema,
} from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  RepoRelativeAllowPathSchema,
} from '../domain/primitives.js';

const OptionalV4ChannelFields = {
  pinned: z.boolean().optional(),
  activeScenarioId: EntityIdSchema.nullable().optional(),
  isolationMode: IsolationModeSchema.optional(),
  rfcRule: RfcRuleSchema.optional(),
  defaultRoleId: EntityIdSchema.nullable().optional(),
  sessionModelOverride: NonEmptyStringSchema.nullable().optional(),
  sessionEffortOverride: ReasoningEffortSchema.nullable().optional(),
  autoApprovePlans: z.boolean().optional(),
};

export const CreateChannelMemberInputSchema = z.object({
  rosterAgentId: EntityIdSchema,
  roleInRoom: z.string().nullable().optional(),
  stanceRole: NonEmptyStringSchema.nullable().optional(),
});
export type CreateChannelMemberInput = z.infer<typeof CreateChannelMemberInputSchema>;

export const CreateGroupRoomRequestSchema = z.object({
  type: z.literal('group').default('group'),
  title: NonEmptyStringSchema,
  roomMode: RoomModeSchema.optional(),
  scenarioPrompt: z.string().nullable().optional(),
  maxAutoTurns: z.number().int().safe().min(1).max(50).optional(),
  templateId: NonEmptyStringSchema.nullable().optional(),
  members: z.array(CreateChannelMemberInputSchema).optional(),
  ...OptionalV4ChannelFields,
});
export type CreateGroupRoomRequest = z.infer<typeof CreateGroupRoomRequestSchema>;
export type CreateGroupRoomRequestInput = z.input<typeof CreateGroupRoomRequestSchema>;

export const CreatePlannerChannelRequestSchema = z.object({
  type: z.literal('planner'),
  title: NonEmptyStringSchema,
  plannerAgentId: EntityIdSchema.nullable().optional(),
  ...OptionalV4ChannelFields,
});
export type CreatePlannerChannelRequest = z.infer<typeof CreatePlannerChannelRequestSchema>;

export const CreateChannelRequestSchema = z.union([
  CreateGroupRoomRequestSchema,
  CreatePlannerChannelRequestSchema,
]);
export type CreateChannelRequest = z.infer<typeof CreateChannelRequestSchema>;
export type CreateChannelRequestInput = z.input<typeof CreateChannelRequestSchema>;

export const UpdateGroupRoomRequestSchema = z
  .object({
    title: NonEmptyStringSchema.optional(),
    roomMode: RoomModeSchema.optional(),
    scenarioPrompt: z.string().nullable().optional(),
    maxAutoTurns: z.number().int().safe().min(1).max(50).optional(),
    isPausedForUser: z.boolean().optional(),
    ...OptionalV4ChannelFields,
  })
  .superRefine((patch, ctx) => {
    if (!Object.values(patch).some((v) => v !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field must be provided to update a GroupRoom.',
      });
    }
  });
export type UpdateGroupRoomRequest = z.infer<typeof UpdateGroupRoomRequestSchema>;

export const UpdatePlannerChannelRequestSchema = z
  .object({
    title: NonEmptyStringSchema.optional(),
    plannerAgentId: EntityIdSchema.nullable().optional(),
    ...OptionalV4ChannelFields,
  })
  .superRefine((patch, ctx) => {
    if (!Object.values(patch).some((v) => v !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field must be provided to update a PlannerChannel.',
      });
    }
  });
export type UpdatePlannerChannelRequest = z.infer<typeof UpdatePlannerChannelRequestSchema>;

export const UpdateChannelRequestSchema = z.union([
  UpdateGroupRoomRequestSchema,
  UpdatePlannerChannelRequestSchema,
]);
export type UpdateChannelRequest = z.infer<typeof UpdateChannelRequestSchema>;

export const ChannelResponseSchema = z.object({
  channel: ChannelSchema,
});
export type ChannelResponse = z.infer<typeof ChannelResponseSchema>;

export const GroupRoomDetailResponseSchema = z.object({
  channel: ChannelSchema,
  members: z.array(ChannelMemberSchema),
  sessions: z.array(RoomAgentSessionSchema),
});
export type GroupRoomDetailResponse = z.infer<typeof GroupRoomDetailResponseSchema>;

export const ListChannelsQuerySchema = z.object({
  type: ChannelTypeSchema.optional(),
});
export type ListChannelsQuery = z.infer<typeof ListChannelsQuerySchema>;

export const ListChannelsResponseSchema = z.object({
  channels: z.array(ChannelSchema),
});
export type ListChannelsResponse = z.infer<typeof ListChannelsResponseSchema>;

export const DeleteChannelResponseSchema = z.object({
  id: EntityIdSchema,
  deleted: z.literal(true),
});
export type DeleteChannelResponse = z.infer<typeof DeleteChannelResponseSchema>;

export const AddChannelMemberRequestSchema = CreateChannelMemberInputSchema;
export type AddChannelMemberRequest = z.infer<typeof AddChannelMemberRequestSchema>;

export const UpdateChannelMemberRequestSchema = z.object({
  roleInRoom: z.string().nullable(),
  stanceRole: NonEmptyStringSchema.nullable().optional(),
});
export type UpdateChannelMemberRequest = z.infer<typeof UpdateChannelMemberRequestSchema>;

export const ChannelMemberResponseSchema = z.object({
  member: ChannelMemberSchema,
});
export type ChannelMemberResponse = z.infer<typeof ChannelMemberResponseSchema>;

export const ListChannelMembersResponseSchema = z.object({
  members: z.array(ChannelMemberSchema),
});
export type ListChannelMembersResponse = z.infer<typeof ListChannelMembersResponseSchema>;

export const RemoveChannelMemberResponseSchema = z.object({
  channelId: EntityIdSchema,
  rosterAgentId: EntityIdSchema,
  removed: z.literal(true),
});
export type RemoveChannelMemberResponse = z.infer<typeof RemoveChannelMemberResponseSchema>;

const NonNegativeIntQueryParamSchema = z
  .union([
    NonNegativeSafeIntSchema,
    z
      .string()
      .regex(/^\d+$/, 'Must be a non-negative integer.')
      .transform((val) => Number(val)),
  ])
  .refine((n) => Number.isSafeInteger(n), { message: 'Must be a safe integer.' });

const PositiveIntQueryParamSchema = z
  .union([
    PositiveSafeIntSchema,
    z
      .string()
      .regex(/^[1-9]\d*$/, 'Must be a positive integer.')
      .transform((val) => Number(val)),
  ])
  .refine((n) => Number.isSafeInteger(n), { message: 'Must be a safe integer.' });

export const MAX_CHANNEL_MESSAGES_LIMIT = 500;

export const ListChannelMessagesQuerySchema = z.object({
  afterId: NonNegativeIntQueryParamSchema.optional(),
  limit: PositiveIntQueryParamSchema.pipe(
    z.number().int().safe().min(1).max(MAX_CHANNEL_MESSAGES_LIMIT),
  ).optional(),
});
export type ListChannelMessagesQuery = z.infer<typeof ListChannelMessagesQuerySchema>;
export type ListChannelMessagesQueryInput = z.input<typeof ListChannelMessagesQuerySchema>;

export const ListChannelMessagesResponseSchema = z.object({
  messages: z.array(MessageSchema),
});
export type ListChannelMessagesResponse = z.infer<typeof ListChannelMessagesResponseSchema>;

export const PostChannelMessageRequestSchema = z.object({
  content: NonEmptyStringSchema,
  senderType: z.enum(['user', 'director']).default('user'),
  mentionedAgentIds: z.array(EntityIdSchema).optional(),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  triggerTurnLoop: z.boolean().optional(),
});
export type PostChannelMessageRequest = z.infer<typeof PostChannelMessageRequestSchema>;
export type PostChannelMessageRequestInput = z.input<typeof PostChannelMessageRequestSchema>;

export const PostChannelMessageResponseSchema = z.object({
  message: MessageSchema,
  triggeredTurnLoop: z.boolean(),
  mentionedAgentIds: z.array(EntityIdSchema),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  autoTurnsRemaining: NonNegativeSafeIntSchema.nullable(),
});
export type PostChannelMessageResponse = z.infer<typeof PostChannelMessageResponseSchema>;

export const PostDirectorInstructionRequestSchema = z.object({
  content: NonEmptyStringSchema,
  triggerTurnLoop: z.boolean().default(false),
});
export type PostDirectorInstructionRequest = z.infer<typeof PostDirectorInstructionRequestSchema>;
export type PostDirectorInstructionRequestInput = z.input<
  typeof PostDirectorInstructionRequestSchema
>;

export const PostDirectorInstructionResponseSchema = z.object({
  message: DirectorInstructionSchema,
  triggeredTurnLoop: z.boolean(),
});
export type PostDirectorInstructionResponse = z.infer<
  typeof PostDirectorInstructionResponseSchema
>;

export const ContinueGroupRoomRequestSchema = z
  .object({
    turns: z.number().int().safe().min(1).max(50).optional(),
  })
  .optional();
export type ContinueGroupRoomRequest = z.infer<typeof ContinueGroupRoomRequestSchema>;

export const ContinueGroupRoomResponseSchema = z.object({
  channel: GroupRoomSchema,
  triggeredTurnLoop: z.boolean(),
});
export type ContinueGroupRoomResponse = z.infer<typeof ContinueGroupRoomResponseSchema>;

export const PauseGroupRoomResponseSchema = z.object({
  channel: GroupRoomSchema,
  abortedRunIds: z.array(NonEmptyStringSchema),
});
export type PauseGroupRoomResponse = z.infer<typeof PauseGroupRoomResponseSchema>;

export const ExtractRequirementCardRequestSchema = z
  .object({
    title: NonEmptyStringSchema.optional(),
    messageLimit: z.number().int().safe().min(1).max(500).optional(),
  })
  .optional();
export type ExtractRequirementCardRequest = z.infer<typeof ExtractRequirementCardRequestSchema>;

export const RequirementCardExtractionModeSchema = z.enum(['llm', 'fallback']);
export type RequirementCardExtractionMode = z.infer<typeof RequirementCardExtractionModeSchema>;

export const RequirementCardResponseSchema = z.object({
  card: RequirementCardSchema,
  extractionMode: RequirementCardExtractionModeSchema.optional(),
});
export type RequirementCardResponse = z.infer<typeof RequirementCardResponseSchema>;

export const ListRequirementCardsResponseSchema = z.object({
  cards: z.array(RequirementCardSchema),
});
export type ListRequirementCardsResponse = z.infer<typeof ListRequirementCardsResponseSchema>;

export const UpdateRequirementCardRequestSchema = z
  .object({
    title: NonEmptyStringSchema.optional(),
    backgroundGoal: NonEmptyStringSchema.optional(),
    agreedDecisions: z.array(NonEmptyStringSchema).optional(),
    excludedScope: z.array(NonEmptyStringSchema).optional(),
    relatedCodePaths: z.array(RepoRelativeAllowPathSchema).optional(),
    status: z.enum(['draft', 'confirmed', 'archived']).optional(),
  })
  .superRefine((patch, ctx) => {
    if (!Object.values(patch).some((v) => v !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field must be provided to update a RequirementCard.',
      });
    }
  });
export type UpdateRequirementCardRequest = z.infer<typeof UpdateRequirementCardRequestSchema>;

export const HandoffRequirementCardRequestSchema = z
  .object({
    targetPlannerChannelId: EntityIdSchema.optional(),
    startPlannerTurn: z.boolean().optional(),
    autoCreatePlannerChannel: z.boolean().optional(),
  })
  .optional();
export type HandoffRequirementCardRequest = z.infer<typeof HandoffRequirementCardRequestSchema>;

export const HandoffRequirementCardResponseSchema = z.object({
  card: RequirementCardSchema,
  plannerChannel: PlannerChannelSchema,
  handoffMessage: MessageSchema,
});
export type HandoffRequirementCardResponse = z.infer<typeof HandoffRequirementCardResponseSchema>;
