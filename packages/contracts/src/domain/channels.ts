import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  DEFAULT_CHANNEL_ISOLATION_MODE,
  DefaultResponderModeSchema,
  GROUP_ROUTE_EVERYONE,
  IsolationModeSchema,
  MessageSenderTypeSchema,
  ReasoningEffortSchema,
  RoomModeSchema,
  ToolCategorySchema,
  TurnFailureReasonSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  SafeCliSessionIdSchema,
} from './primitives.js';
import { TaskRoutingReceiptSchema } from './routing.js';

const BaseChannelFields = {
  id: EntityIdSchema,
  workspaceId: EntityIdSchema,
  title: NonEmptyStringSchema,
  pinned: z.boolean().default(false),
  isolationMode: IsolationModeSchema.default(DEFAULT_CHANNEL_ISOLATION_MODE),
  defaultRoleId: EntityIdSchema.nullable().default(null),
  sessionAdapterOverride: AdapterIdSchema.nullable().optional(),
  sessionModelOverride: NonEmptyStringSchema.nullable().default(null),
  sessionEffortOverride: ReasoningEffortSchema.nullable().default(null),
  autoApprovePlans: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
};

/**
 * GroupRoom — OpenMaus multi-agent collaborative group chat.
 */
export const GroupRoomSchema = z.object({
  ...BaseChannelFields,
  type: z.literal('group'),
  defaultResponderMode: DefaultResponderModeSchema.default('auto'),
  defaultResponderMemberId: EntityIdSchema.nullable().default(null),
  /**
   * M5 ④（07 §7「房间调性：Channel.roomMode + 提示词分支 + 可区分性测试」）。
   * **可选**：旧载荷（无 roomMode）继续通过；DB 列本来就存在（group 行恒有值）。
   */
  roomMode: RoomModeSchema.optional(),
});
export type GroupRoom = z.infer<typeof GroupRoomSchema>;

/**
 * PlannerChannel — dedicated delivery channel between the user and a single agent.
 */
export const PlannerChannelSchema = z.object({
  ...BaseChannelFields,
  type: z.literal('planner'),
  plannerAgentId: EntityIdSchema.nullable(),
  activePlanId: EntityIdSchema.nullable(),
  recoveryHold: z.string().optional(),
  pendingLead: z
    .object({
      roleId: EntityIdSchema,
      groupId: EntityIdSchema,
      revision: z.number().int().positive(),
      timing: z.enum(['now', 'after_step']),
      requestedAt: z.string(),
      waitingReason: z.string().optional(),
    })
    .nullable()
    .optional(),
});
export type PlannerChannel = z.infer<typeof PlannerChannelSchema>;

/** Discriminated union mapping 1:1 to the `channels` table. */
export const ChannelSchema = z.discriminatedUnion('type', [PlannerChannelSchema, GroupRoomSchema]);
export type Channel = z.infer<typeof ChannelSchema>;

/** Relational membership row in `channel_members`. */
export const ChannelMemberSchema = z.object({
  channelId: EntityIdSchema,
  rosterAgentId: EntityIdSchema,
  roleInRoom: z.string().nullable(),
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

export const WorkTraceStepMetadataSchema = z.object({
  kind: NonEmptyStringSchema,
  text: NonEmptyStringSchema,
});
export type WorkTraceStepMetadata = z.infer<typeof WorkTraceStepMetadataSchema>;

/**
 * M5 ①（07 §6 / §7）：计划期 allowPaths 重叠的冲突对。
 * 事件载荷（`plan.proposal_rejected`）与卡片消息 metadata 共用同一 schema，保证「同一组数字」。
 */
export const AllowPathOverlapSchema = z.object({
  subtaskIds: z.tuple([NonEmptyStringSchema, NonEmptyStringSchema]),
  paths: z.array(z.tuple([NonEmptyStringSchema, NonEmptyStringSchema])),
});
export type AllowPathOverlap = z.infer<typeof AllowPathOverlapSchema>;

/**
 * M5 ①：`senderType:'system'` 卡片消息上的 metadata（提案被拦）。
 * 前端据此渲染「提案被拦」卡；消息正文只是同一事实的中文摘要，不含任何内部枚举。
 */
export const PlanProposalRejectedMetadataSchema = z.object({
  reason: z.literal('allow_paths_overlap'),
  overlaps: z.array(AllowPathOverlapSchema),
  plannerAgentId: EntityIdSchema.nullable().optional(),
  /** `propose_plan` 被拒 = false（计划没有创建）；`update_plan_dag` 被拒 = true（计划仍在、没被改）。 */
  planStillExists: z.boolean().optional(),
});
export type PlanProposalRejectedMetadata = z.infer<typeof PlanProposalRejectedMetadataSchema>;

export const MessageChangedFileRefSchema = z.object({
  path: NonEmptyStringSchema,
  status: z.enum(['added', 'modified', 'deleted']),
  added: NonNegativeSafeIntSchema,
  removed: NonNegativeSafeIntSchema,
  roleCode: NonEmptyStringSchema.optional(),
});
export type MessageChangedFileRef = z.infer<typeof MessageChangedFileRefSchema>;

export const TurnTimelineTextItemSchema = z.object({
  kind: z.literal('text'),
  text: z.string().min(1),
});
export type TurnTimelineTextItem = z.infer<typeof TurnTimelineTextItemSchema>;

export const TurnTimelineToolCallItemSchema = z.object({
  kind: z.literal('tool_call'),
  toolCallId: NonEmptyStringSchema,
  toolName: NonEmptyStringSchema,
  category: ToolCategorySchema,
  summary: z.string().min(1),
  command: z.string().optional(),
  targetPaths: z.array(NonEmptyStringSchema).optional(),
  outputPreview: z.string().optional(),
  outputTruncated: z.boolean().optional(),
  inputTruncated: z.boolean().optional(),
  isError: z.boolean(),
});
export type TurnTimelineToolCallItem = z.infer<typeof TurnTimelineToolCallItemSchema>;

export const TurnTimelineItemSchema = z.discriminatedUnion('kind', [
  TurnTimelineTextItemSchema,
  TurnTimelineToolCallItemSchema,
]);
export type TurnTimelineItem = z.infer<typeof TurnTimelineItemSchema>;

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export const AllowedImageMimeTypeSchema = z.enum(ALLOWED_IMAGE_MIME_TYPES);
export type AllowedImageMimeType = z.infer<typeof AllowedImageMimeTypeSchema>;

export const MAX_MESSAGE_ATTACHMENTS = 8;
export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const IMAGE_ONLY_FALLBACK_CONTENT = '请查看附带的图片';

export const MessageAttachmentSchema = z.object({
  id: EntityIdSchema,
  kind: z.literal('image'),
  name: NonEmptyStringSchema,
  mimeType: AllowedImageMimeTypeSchema,
  sizeBytes: PositiveSafeIntSchema,
  width: PositiveSafeIntSchema.optional(),
  height: PositiveSafeIntSchema.optional(),
});
export type MessageAttachment = z.infer<typeof MessageAttachmentSchema>;

/** Structured provenance metadata attached to a Message. */
export const MessageMetadataSchema = z.object({
  mentionedAgentIds: z.array(EntityIdSchema).optional(),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  attachments: z.array(MessageAttachmentSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
  inspectedFiles: z.array(NonEmptyStringSchema).optional(),
  thinking: z.string().optional(),
  sourceTaskId: z.number().int().positive().optional(),
  planId: EntityIdSchema.optional(),
  permissionRequestId: EntityIdSchema.optional(),
  runId: EntityIdSchema.optional(),
  adapterId: AdapterIdSchema.optional(),
  model: NonEmptyStringSchema.optional(),
  tier: z.enum(['tier0', 'tier1', 'tier2']).optional(),
  subtaskId: EntityIdSchema.optional(),
  workTraceSteps: z.array(WorkTraceStepMetadataSchema).optional(),
  effort: ReasoningEffortSchema.optional(),
  /** Explicit terminal failure reason copied from the run completion, when known. */
  failureReason: TurnFailureReasonSchema.optional(),
  steered: z.boolean().optional(),
  changedFiles: z.array(MessageChangedFileRefSchema).optional(),
  relayHop: PositiveSafeIntSchema.optional(),
  timeline: z.array(TurnTimelineItemSchema).max(200).optional(),
  durationMs: NonNegativeSafeIntSchema.optional(),
  toolOnlyTurn: z.boolean().optional(),
  /** Set on the single message that carries a handed-off RequirementCard into a clean planner channel. */
  requirementCardId: EntityIdSchema.optional(),
  /** M5 ①：提案被拦卡片（可选；旧消息无此字段照常解析）。 */
  planProposalRejected: PlanProposalRejectedMetadataSchema.optional(),
  /** Product-level system notice code (e.g. planner disabled in a no-repo workspace). */
  noticeCode: z.enum(['PLANNER_NO_REPO_WORKSPACE']).optional(),
  /**
   * M5 ⑤（07 §7）：场外标记。导演指令（`senderType:'director'`）落库时置 true——
   * 不触发回合、不进入「谁在说话」推导；可选，旧消息无此字段照常解析。
   */
  offstage: z.boolean().optional(),
  /** Task routing triage receipt recorded for transparent in-stream routing disclosure. */
  routingReceipt: TaskRoutingReceiptSchema.optional(),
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

export const GroupRouteTargetSchema = z.union([EntityIdSchema, z.literal(GROUP_ROUTE_EVERYONE)]);
export type GroupRouteTarget = z.infer<typeof GroupRouteTargetSchema>;

export const OpenMausRouteModelOutputSchema = z.object({
  target: GroupRouteTargetSchema,
  confidence: z.enum(['high', 'low']),
  reason: z.string(),
});
export type OpenMausRouteModelOutput = z.infer<typeof OpenMausRouteModelOutputSchema>;

/**
 * Structured routing reason codes (M3 C2-A).
 *
 * The router's `reason` string stays untouched (English, model-generated for L1/L2); `reasonCode`
 * is an **optional, additive** machine-readable companion so the client can render an honest
 * Chinese explanation without parsing English prose. Legacy payloads without `reasonCode` stay valid.
 */
export const GROUP_ROUTING_REASON_CODES = [
  'everyone_mention',
  'agent_mention',
  'relay_mention',
  'default_responder',
  'default_responder_unavailable',
  'member_unavailable_skipped',
  'lead_unavailable',
  'router_model',
  'lead_fallback',
  'single_member',
  'no_members',
  'router_disposed',
] as const;
export const GroupRoutingReasonCodeSchema = z.enum(GROUP_ROUTING_REASON_CODES);
export type GroupRoutingReasonCode = z.infer<typeof GroupRoutingReasonCodeSchema>;

/** OpenMaus Group Router structured decision. */
export const GroupRoutingDecisionSchema = z.object({
  target: GroupRouteTargetSchema.optional(),
  confidence: z.enum(['high', 'low']).optional(),
  nextSpeakerIds: z.array(EntityIdSchema).max(50),
  reason: z.string(),
  reasonCode: GroupRoutingReasonCodeSchema.optional(),
  isLeadFallback: z.boolean().optional(),
});
export type GroupRoutingDecision = z.infer<typeof GroupRoutingDecisionSchema>;
