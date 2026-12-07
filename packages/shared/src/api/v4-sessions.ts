import { z } from 'zod/v4';
import { ChannelSchema, MessageSchema } from '../domain/channels.js';
import {
  AdapterIdSchema,
  IsolationModeSchema,
  NativeAgentSourceSchema,
  NativeSessionEndReasonSchema,
} from '../domain/enums.js';
import {
  ContextBriefingPayloadSchema,
  NativeSessionBranchSchema,
  NativeSessionScanDiagnosticSchema,
  NativeSessionSummarySchema,
  NormalizedSessionNodeSchema,
} from '../domain/native-sessions.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';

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

export const DEFAULT_NATIVE_SESSIONS_LIMIT = 50;
export const MAX_NATIVE_SESSIONS_LIMIT = 200;

/** `GET /api/native-sessions` query parameters. */
export const ListNativeSessionsQuerySchema = z.object({
  q: z.string().optional(),
  source: NativeAgentSourceSchema.optional(),
  endReason: NativeSessionEndReasonSchema.optional(),
  limit: PositiveIntQueryParamSchema.pipe(
    z.number().int().safe().min(1).max(MAX_NATIVE_SESSIONS_LIMIT),
  ).default(DEFAULT_NATIVE_SESSIONS_LIMIT),
  offset: NonNegativeIntQueryParamSchema.default(0),
});
export type ListNativeSessionsQuery = z.infer<typeof ListNativeSessionsQuerySchema>;
export type ListNativeSessionsQueryInput = z.input<typeof ListNativeSessionsQuerySchema>;

/** `GET /api/native-sessions` -> `200` response body. */
export const ListNativeSessionsResponseSchema = z.object({
  sessions: z.array(NativeSessionSummarySchema),
  total: NonNegativeSafeIntSchema,
  bySourceCount: z.record(NativeAgentSourceSchema, NonNegativeSafeIntSchema),
  ftsReady: z.boolean(),
  lastScannedAt: IsoDateTimeSchema.nullable(),
});
export type ListNativeSessionsResponse = z.infer<typeof ListNativeSessionsResponseSchema>;

/** `POST /api/native-sessions/reindex` optional request body. */
export const ReindexNativeSessionsRequestSchema = z
  .object({
    sources: z.array(NativeAgentSourceSchema).optional(),
    fullRescan: z.boolean().optional().default(false),
  })
  .optional();
export type ReindexNativeSessionsRequest = z.infer<typeof ReindexNativeSessionsRequestSchema>;
export type ReindexNativeSessionsRequestInput = z.input<typeof ReindexNativeSessionsRequestSchema>;

export const ReindexSourceStatsSchema = z.object({
  discovered: NonNegativeSafeIntSchema,
  upserted: NonNegativeSafeIntSchema,
  skipped: NonNegativeSafeIntSchema,
  removed: NonNegativeSafeIntSchema,
});
export type ReindexSourceStats = z.infer<typeof ReindexSourceStatsSchema>;

/** `POST /api/native-sessions/reindex` -> `200` response body. */
export const ReindexNativeSessionsResponseSchema = z.object({
  upsertedCount: NonNegativeSafeIntSchema,
  skippedCount: NonNegativeSafeIntSchema,
  removedCount: NonNegativeSafeIntSchema,
  totalIndexed: NonNegativeSafeIntSchema,
  bySource: z.record(NativeAgentSourceSchema, ReindexSourceStatsSchema),
  diagnostics: z.array(NativeSessionScanDiagnosticSchema),
  scannedAt: IsoDateTimeSchema,
});
export type ReindexNativeSessionsResponse = z.infer<typeof ReindexNativeSessionsResponseSchema>;

/** `GET /api/native-sessions/:id/transcript` query parameters. */
export const GetNativeSessionTranscriptQuerySchema = z.object({
  branchId: NonEmptyStringSchema.optional(),
});
export type GetNativeSessionTranscriptQuery = z.infer<typeof GetNativeSessionTranscriptQuerySchema>;

/** `GET /api/native-sessions/:id/transcript` -> `200` response body. */
export const GetNativeSessionTranscriptResponseSchema = z.object({
  session: NativeSessionSummarySchema,
  branches: z.array(NativeSessionBranchSchema),
  activeBranchId: NonEmptyStringSchema,
  nodes: z.array(NormalizedSessionNodeSchema),
  redactedZdrCount: NonNegativeSafeIntSchema,
  compactionFilteredCount: NonNegativeSafeIntSchema,
  warnings: z.array(z.string()),
});
export type GetNativeSessionTranscriptResponse = z.infer<
  typeof GetNativeSessionTranscriptResponseSchema
>;

/** `GET /api/native-sessions/:id/briefing` query parameters. */
export const GetNativeSessionBriefingQuerySchema = z.object({
  targetWorkspaceId: EntityIdSchema.optional(),
  branchId: NonEmptyStringSchema.optional(),
});
export type GetNativeSessionBriefingQuery = z.infer<typeof GetNativeSessionBriefingQuerySchema>;

/** `GET /api/native-sessions/:id/briefing` -> `200` response body. */
export const GetNativeSessionBriefingResponseSchema = z.object({
  briefing: ContextBriefingPayloadSchema,
});
export type GetNativeSessionBriefingResponse = z.infer<
  typeof GetNativeSessionBriefingResponseSchema
>;

/** `POST /api/native-sessions/:id/fork` request body. */
export const ForkNativeSessionRequestSchema = z.object({
  targetWorkspaceId: EntityIdSchema,
  branchId: NonEmptyStringSchema.optional(),
  isolationMode: IsolationModeSchema.optional(),
  targetChannelId: EntityIdSchema.optional(),
  rosterAgentId: EntityIdSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  prompt: NonEmptyStringSchema.optional(),
  autoStartRun: z.boolean().optional().default(false),
});
export type ForkNativeSessionRequest = z.infer<typeof ForkNativeSessionRequestSchema>;
export type ForkNativeSessionRequestInput = z.input<typeof ForkNativeSessionRequestSchema>;

/** `POST /api/native-sessions/:id/fork` -> `200` / `201` response body. */
export const ForkNativeSessionResponseSchema = z.object({
  sourceSessionId: EntityIdSchema,
  source: NativeAgentSourceSchema,
  channel: ChannelSchema,
  targetCwd: NonEmptyStringSchema,
  isolationMode: IsolationModeSchema,
  adapterId: AdapterIdSchema.nullable(),
  forkedNativeSessionId: NonEmptyStringSchema,
  resumeCommand: NonEmptyStringSchema,
  launchedExternalApp: z.boolean().default(false),
  runTriggered: z.boolean().default(false),
  runId: EntityIdSchema.nullable().optional(),
});
export type ForkNativeSessionResponse = z.infer<typeof ForkNativeSessionResponseSchema>;

/** `POST /api/native-sessions/:id/handoff` request body. */
export const HandoffNativeSessionRequestSchema = z.object({
  targetWorkspaceId: EntityIdSchema,
  targetChannelId: EntityIdSchema.optional(),
  targetRoleId: EntityIdSchema.optional(),
  scenarioProfileId: EntityIdSchema.nullable().optional(),
  branchId: NonEmptyStringSchema.optional(),
  isolationMode: IsolationModeSchema.optional(),
  title: NonEmptyStringSchema.optional(),
  briefingMarkdown: NonEmptyStringSchema.optional(),
  extraNote: z.string().optional(),
  autoSend: z.boolean().optional().default(true),
});
export type HandoffNativeSessionRequest = z.infer<typeof HandoffNativeSessionRequestSchema>;
export type HandoffNativeSessionRequestInput = z.input<typeof HandoffNativeSessionRequestSchema>;

/** `POST /api/native-sessions/:id/handoff` -> `200` / `201` response body. */
export const HandoffNativeSessionResponseSchema = z.object({
  channel: ChannelSchema,
  message: MessageSchema,
  briefing: ContextBriefingPayloadSchema,
  runTriggered: z.boolean(),
});
export type HandoffNativeSessionResponse = z.infer<typeof HandoffNativeSessionResponseSchema>;

export const MAX_NATIVE_SESSION_EXTRA_ROOTS = 32;

/** `GET /api/native-sessions/scan-roots` response & stored scan-roots configuration. */
export const NativeSessionScanRootsConfigSchema = z.object({
  includeDefaultWindowsRoots: z.boolean().default(true),
  extraRoots: z.array(NonEmptyStringSchema).max(MAX_NATIVE_SESSION_EXTRA_ROOTS).default([]),
  diagnostics: z.array(NativeSessionScanDiagnosticSchema).optional(),
});
export type NativeSessionScanRootsConfig = z.infer<typeof NativeSessionScanRootsConfigSchema>;
export type NativeSessionScanRootsConfigInput = z.input<typeof NativeSessionScanRootsConfigSchema>;

/** `PUT /api/native-sessions/scan-roots` request body. */
export const UpdateNativeSessionScanRootsRequestSchema = z.object({
  includeDefaultWindowsRoots: z.boolean().default(true),
  extraRoots: z.array(NonEmptyStringSchema).max(MAX_NATIVE_SESSION_EXTRA_ROOTS).default([]),
});
export type UpdateNativeSessionScanRootsRequest = z.infer<
  typeof UpdateNativeSessionScanRootsRequestSchema
>;
export type UpdateNativeSessionScanRootsRequestInput = z.input<
  typeof UpdateNativeSessionScanRootsRequestSchema
>;
