import { z } from 'zod/v4';
import { MessageSchema, PlannerChannelSchema, RequirementCardSchema } from '../domain/channels.js';
import { AdapterIdSchema, ReasoningEffortSchema, RfcRuleSchema } from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { RequirementCardExtractionModeSchema } from './channels.js';

/** `POST /api/channels/:id/steer` request body. */
export const SteerChannelRequestSchema = z.object({
  prompt: NonEmptyStringSchema,
  modelOverride: NonEmptyStringSchema.nullable().optional(),
  effortOverride: ReasoningEffortSchema.nullable().optional(),
});
export type SteerChannelRequest = z.infer<typeof SteerChannelRequestSchema>;

/** `POST /api/channels/:id/steer` response body. */
export const SteerChannelResponseSchema = z.object({
  channelId: EntityIdSchema,
  runId: EntityIdSchema,
  adapterId: AdapterIdSchema,
  mode: z.enum(['native', 'abort_resume']),
  newRunId: EntityIdSchema.nullable().optional(),
});
export type SteerChannelResponse = z.infer<typeof SteerChannelResponseSchema>;

/** `POST /api/channels/:id/queue` request body. */
export const QueueChannelMessageRequestSchema = z.object({
  content: NonEmptyStringSchema,
  mentionedAgentIds: z.array(EntityIdSchema).optional(),
  mentionedSkillIds: z.array(EntityIdSchema).optional(),
  roleId: EntityIdSchema.nullable().optional(),
  modelOverride: NonEmptyStringSchema.nullable().optional(),
  effortOverride: ReasoningEffortSchema.nullable().optional(),
});
export type QueueChannelMessageRequest = z.infer<typeof QueueChannelMessageRequestSchema>;

/** `POST /api/channels/:id/queue` response body. */
export const QueueChannelMessageResponseSchema = z.object({
  channelId: EntityIdSchema,
  queueItemId: EntityIdSchema,
  position: PositiveSafeIntSchema,
  queuedCount: NonNegativeSafeIntSchema,
  queuedRunIds: z.array(EntityIdSchema),
});
export type QueueChannelMessageResponse = z.infer<typeof QueueChannelMessageResponseSchema>;

/** `POST /api/channels/:id/abort` response body. */
export const AbortChannelResponseSchema = z.object({
  channelId: EntityIdSchema,
  abortedRunIds: z.array(EntityIdSchema),
  clearedQueueCount: NonNegativeSafeIntSchema,
  status: z.enum(['aborted', 'idle']),
});
export type AbortChannelResponse = z.infer<typeof AbortChannelResponseSchema>;

/** `POST /api/channels/:id/rfc-synthesize` request body. */
export const RfcSynthesizeRequestSchema = z
  .object({
    title: NonEmptyStringSchema.optional(),
    messageLimit: z.number().int().safe().min(1).max(500).optional(),
    lock: z.boolean().optional().default(true),
  })
  .optional();
export type RfcSynthesizeRequest = z.infer<typeof RfcSynthesizeRequestSchema>;
export type RfcSynthesizeRequestInput = z.input<typeof RfcSynthesizeRequestSchema>;

/** `POST /api/channels/:id/rfc-synthesize` response body. */
export const RfcSynthesizeResponseSchema = z.object({
  channelId: EntityIdSchema,
  card: RequirementCardSchema,
  extractionMode: RequirementCardExtractionModeSchema,
  rfcRule: RfcRuleSchema,
  consensusLocked: z.boolean(),
});
export type RfcSynthesizeResponse = z.infer<typeof RfcSynthesizeResponseSchema>;

/** `POST /api/plans/from-rfc` request body. */
export const CreatePlanFromRfcRequestSchema = z.object({
  requirementCardId: EntityIdSchema,
  plannerAgentId: EntityIdSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  startPlannerTurn: z.boolean().optional().default(true),
});
export type CreatePlanFromRfcRequest = z.infer<typeof CreatePlanFromRfcRequestSchema>;
export type CreatePlanFromRfcRequestInput = z.input<typeof CreatePlanFromRfcRequestSchema>;

/** `POST /api/plans/from-rfc` response body. */
export const CreatePlanFromRfcResponseSchema = z.object({
  card: RequirementCardSchema,
  plannerChannel: PlannerChannelSchema,
  handoffMessage: MessageSchema,
  inheritedScenarioId: EntityIdSchema.nullable(),
});
export type CreatePlanFromRfcResponse = z.infer<typeof CreatePlanFromRfcResponseSchema>;
