import { z } from 'zod/v4';
import {
  AllowedImageMimeTypeSchema,
  ChannelMemberSchema,
  ChannelSchema,
  MAX_MESSAGE_ATTACHMENTS,
  MessageAttachmentSchema,
  MessageSchema,
  RoomAgentSessionSchema,
} from '../domain/channels.js';
import {
  ChannelTypeSchema,
  AdapterIdSchema,
  DEFAULT_CHANNEL_ISOLATION_MODE,
  DefaultResponderModeSchema,
  IsolationModeSchema,
  ReasoningEffortSchema,
  RoomModeSchema,
} from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { BooleanQueryParamSchema } from './plans.js';

const OptionalV4ChannelFields = {
  pinned: z.boolean().optional(),
  isolationMode: IsolationModeSchema.optional(),
  defaultRoleId: EntityIdSchema.nullable().optional(),
  sessionAdapterOverride: AdapterIdSchema.nullable().optional(),
  sessionModelOverride: NonEmptyStringSchema.nullable().optional(),
  sessionEffortOverride: ReasoningEffortSchema.nullable().optional(),
  autoApprovePlans: z.boolean().optional(),
};

export const CreateChannelMemberInputSchema = z.object({
  rosterAgentId: EntityIdSchema,
  roleInRoom: z.string().nullable().optional(),
});
export type CreateChannelMemberInput = z.infer<typeof CreateChannelMemberInputSchema>;

export const CreateGroupRoomRequestSchema = z.object({
  type: z.literal('group').default('group'),
  title: NonEmptyStringSchema,
  members: z.array(CreateChannelMemberInputSchema).optional(),
  defaultResponderMode: DefaultResponderModeSchema.optional(),
  defaultResponderMemberId: EntityIdSchema.nullable().optional(),
  /** M5 ④（07 §7）：可选；不传则沿用 DB 默认（consensus）。 */
  roomMode: RoomModeSchema.optional(),
  ...OptionalV4ChannelFields,
  isolationMode: IsolationModeSchema.default(DEFAULT_CHANNEL_ISOLATION_MODE),
});
export type CreateGroupRoomRequest = z.infer<typeof CreateGroupRoomRequestSchema>;
export type CreateGroupRoomRequestInput = z.input<typeof CreateGroupRoomRequestSchema>;

export const CreatePlannerChannelRequestSchema = z.object({
  type: z.literal('planner'),
  title: NonEmptyStringSchema,
  plannerAgentId: EntityIdSchema.nullable().optional(),
  ...OptionalV4ChannelFields,
  isolationMode: IsolationModeSchema.default(DEFAULT_CHANNEL_ISOLATION_MODE),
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
    defaultResponderMode: DefaultResponderModeSchema.optional(),
    defaultResponderMemberId: EntityIdSchema.nullable().optional(),
    /** M5 ④（07 §7）：可选。 */
    roomMode: RoomModeSchema.optional(),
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
    acknowledgeRecovery: z.boolean().optional(),
    handoff: z.enum(['after_step', 'now', 'cancel']).optional(),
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
  includeTimelineOutput: BooleanQueryParamSchema.optional(),
});
export type ListChannelMessagesQuery = z.infer<typeof ListChannelMessagesQuerySchema>;
export type ListChannelMessagesQueryInput = z.input<typeof ListChannelMessagesQuerySchema>;

export const ListChannelMessagesResponseSchema = z.object({
  messages: z.array(MessageSchema),
});
export type ListChannelMessagesResponse = z.infer<typeof ListChannelMessagesResponseSchema>;

export const UploadChannelAttachmentRequestSchema = z.object({
  name: NonEmptyStringSchema,
  mimeType: AllowedImageMimeTypeSchema,
  dataBase64: NonEmptyStringSchema,
  width: PositiveSafeIntSchema.optional(),
  height: PositiveSafeIntSchema.optional(),
});
export type UploadChannelAttachmentRequest = z.infer<typeof UploadChannelAttachmentRequestSchema>;

export const UploadChannelAttachmentResponseSchema = z.object({
  attachment: MessageAttachmentSchema,
});
export type UploadChannelAttachmentResponse = z.infer<typeof UploadChannelAttachmentResponseSchema>;

export const PostChannelMessageRequestSchema = z
  .object({
    requestId: EntityIdSchema.optional(),
    targetTaskId: z.number().int().positive().safe().nullable().optional(),
    content: z.string().default(''),
    /**
     * M5 ⑤（07 §7「导演指令」）：`director` = 场外指令——消息落库、信封标场外
     * （`metadata.offstage`），但**不触发回合**、不进入「谁在说话」推导。
     * `agent` / `system` 仍然只由服务端产生，写侧继续拒绝。
     */
    senderType: z.enum(['user', 'director']).default('user'),
    mentionedAgentIds: z.array(EntityIdSchema).optional(),
    mentionedSkillIds: z.array(EntityIdSchema).optional(),
    attachmentIds: z.array(EntityIdSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
    adapterOverride: AdapterIdSchema.nullable().optional(),
    modelOverride: NonEmptyStringSchema.nullable().optional(),
    effortOverride: ReasoningEffortSchema.nullable().optional(),
    triggerTurnLoop: z.boolean().optional(),
  })
  .superRefine((val, ctx) => {
    const hasText = val.content.trim().length > 0;
    const hasAttachments = (val.attachmentIds?.length ?? 0) > 0;
    if (!hasText && !hasAttachments) {
      ctx.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Message content or at least one image attachment is required.',
      });
    }
  });
export type PostChannelMessageRequest = z.infer<typeof PostChannelMessageRequestSchema>;
export type PostChannelMessageRequestInput = z.input<typeof PostChannelMessageRequestSchema>;

export const PostChannelMessageResponseSchema = z.object({
  message: MessageSchema,
  triggeredTurnLoop: z.boolean(),
  mentionedAgentIds: z.array(EntityIdSchema),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
});
export type PostChannelMessageResponse = z.infer<typeof PostChannelMessageResponseSchema>;
