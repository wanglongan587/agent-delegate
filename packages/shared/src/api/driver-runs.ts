import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  DriverRunStatusSchema,
  ReasoningEffortSchema,
  TrustModeSchema,
} from '../domain/enums.js';
import {
  EntityIdSchema,
  IsoTimestampSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
  RelativeAllowPathSchema,
  SafeNativeSessionIdSchema,
  SafeSessionIdSchema,
} from '../domain/primitives.js';
import { ContextDeliveryReceiptSchema } from '../domain/receipts.js';
import { CanonicalAgentEventSchema } from '../events/canonical-agent-event.js';

/** `POST /api/driver-runs` request body. */
export const CreateDriverRunRequestSchema = z
  .object({
    adapterId: AdapterIdSchema.optional(),
    rosterAgentId: EntityIdSchema.optional(),
    prompt: NonEmptyStringSchema,
    cwd: NonEmptyStringSchema.optional(),
    sessionId: SafeSessionIdSchema.optional(),
    resumeNativeSessionId: SafeNativeSessionIdSchema.optional(),
    forkSession: z.boolean().optional(),
    trustMode: TrustModeSchema.optional(),
    readOnly: z.boolean().optional(),
    workspaceBound: z.boolean().optional(),
    allowPaths: z.array(RelativeAllowPathSchema).optional(),
    model: NonEmptyStringSchema.optional(),
    effort: ReasoningEffortSchema.optional(),
    systemPrompt: z.string().optional(),
    skillPaths: z.array(NonEmptyStringSchema).optional(),
    skillIds: z.array(EntityIdSchema).optional(),
    disableAllTools: z.boolean().optional(),
    timeoutMs: PositiveSafeIntSchema.optional(),
    workspaceId: NonEmptyStringSchema.optional(),
    channelId: NonEmptyStringSchema.optional(),
  })
  .superRefine((req, ctx) => {
    if (req.adapterId === undefined && req.rosterAgentId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['adapterId'],
        message: 'Either adapterId or rosterAgentId must be provided.',
      });
    }
  });
export type CreateDriverRunRequest = z.infer<typeof CreateDriverRunRequestSchema>;

/** `POST /api/driver-runs` -> `202 Accepted` response body. */
export const CreateDriverRunResponseSchema = z.object({
  runId: NonEmptyStringSchema,
  sessionId: SafeSessionIdSchema,
  adapterId: AdapterIdSchema,
  status: DriverRunStatusSchema,
});
export type CreateDriverRunResponse = z.infer<typeof CreateDriverRunResponseSchema>;

/** `GET /api/driver-runs/:runId` -> `200` response body. */
export const DriverRunDetailResponseSchema = z.object({
  runId: NonEmptyStringSchema,
  sessionId: SafeSessionIdSchema,
  adapterId: AdapterIdSchema,
  status: DriverRunStatusSchema,
  nativeSessionId: SafeNativeSessionIdSchema.nullable(),
  processRunId: NonEmptyStringSchema.nullable(),
  logPath: NonEmptyStringSchema.nullable(),
  stderrPath: NonEmptyStringSchema.nullable(),
  events: z.array(CanonicalAgentEventSchema),
  startedAt: IsoTimestampSchema,
  finishedAt: IsoTimestampSchema.nullable(),
  error: z.string().nullable(),
  contextReceipt: ContextDeliveryReceiptSchema.nullable().optional(),
});
export type DriverRunDetailResponse = z.infer<typeof DriverRunDetailResponseSchema>;

/** `GET /api/driver-runs/:runId/receipt` -> `200` response body. */
export const DriverRunReceiptResponseSchema = z.object({
  runId: NonEmptyStringSchema,
  processRunId: NonEmptyStringSchema.nullable(),
  receipt: ContextDeliveryReceiptSchema.nullable(),
});
export type DriverRunReceiptResponse = z.infer<typeof DriverRunReceiptResponseSchema>;

/** `POST /api/driver-runs/:runId/abort` -> `200` response body. */
export const AbortDriverRunResponseSchema = z.object({
  runId: NonEmptyStringSchema,
  aborted: z.boolean(),
  status: DriverRunStatusSchema,
});
export type AbortDriverRunResponse = z.infer<typeof AbortDriverRunResponseSchema>;
