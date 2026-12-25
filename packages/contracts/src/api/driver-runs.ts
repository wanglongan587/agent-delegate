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
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  RelativeAllowPathSchema,
  SafeNativeSessionIdSchema,
  SafeSessionIdSchema,
} from '../domain/primitives.js';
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
  /** How the driver ran the turn (Pi): JSON legacy (no pre-execution approval) or RPC + approval hook. Optional: older clients ignore it. */
  executionMode: z.enum(['json-legacy', 'rpc-hook']).optional(),
  executionDiagnostic: z.string().optional(),
});
export type DriverRunDetailResponse = z.infer<typeof DriverRunDetailResponseSchema>;

/** `POST /api/driver-runs/:runId/abort` -> `200` response body. */
export const AbortDriverRunResponseSchema = z.object({
  runId: NonEmptyStringSchema,
  aborted: z.boolean(),
  status: DriverRunStatusSchema,
});
export type AbortDriverRunResponse = z.infer<typeof AbortDriverRunResponseSchema>;

/** `GET /api/driver-runs/:runId/tool-calls/:toolCallId/output` -> `200` response body. */
export const ToolCallFullOutputResponseSchema = z.object({
  runId: NonEmptyStringSchema,
  toolCallId: NonEmptyStringSchema,
  output: z.string(),
  outputBytes: NonNegativeSafeIntSchema,
  truncated: z.boolean(),
  toolName: NonEmptyStringSchema.optional(),
  command: z.string().optional(),
  isError: z.boolean().optional(),
});
export type ToolCallFullOutputResponse = z.infer<typeof ToolCallFullOutputResponseSchema>;
