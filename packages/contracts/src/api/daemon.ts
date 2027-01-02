import { z } from 'zod/v4';
import { AdapterIdSchema, ProcessBackendSchema } from '../domain/enums.js';
import {
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeFiniteNumberSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import { QuotaSnapshotSchema } from '../drivers/quota.js';
import { type EventEnvelope, EventEnvelopeSchema } from '../events/bus.js';

/** Persisted at `<stateDir>/daemon.json` (mode `0600`) once loopback port is bound. */
export const DaemonInfoSchema = z.object({
  pid: PositiveSafeIntSchema,
  host: NonEmptyStringSchema,
  port: z.number().int().safe().min(1).max(65535),
  startedAt: IsoTimestampSchema,
  version: NonEmptyStringSchema,
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;

/** Single-line JSON banner printed to stdout by `agent-delegate daemon serve` once bound. */
export const DaemonListeningBannerSchema = z.object({
  status: z.literal('listening'),
  host: NonEmptyStringSchema,
  port: z.number().int().safe().min(1).max(65535),
  pid: PositiveSafeIntSchema,
  stateDir: NonEmptyStringSchema,
});
export type DaemonListeningBanner = z.infer<typeof DaemonListeningBannerSchema>;

/** Output schema for `agent-delegate daemon status --json`. */
export const DaemonStatusResponseSchema = z.object({
  running: z.boolean(),
  stateDir: NonEmptyStringSchema,
  pid: PositiveSafeIntSchema.nullable(),
  host: NonEmptyStringSchema.nullable(),
  port: z.number().int().safe().min(1).max(65535).nullable(),
  startedAt: IsoTimestampSchema.nullable(),
  version: NonEmptyStringSchema.nullable(),
});
export type DaemonStatusResponse = z.infer<typeof DaemonStatusResponseSchema>;

/** `GET /api/health` -> `200` response body. */
export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  pid: PositiveSafeIntSchema,
  version: NonEmptyStringSchema,
  uptimeMs: NonNegativeFiniteNumberSchema,
  sqliteWal: z.boolean(),
  supervisorBackend: ProcessBackendSchema,
  latestSeqId: NonNegativeSafeIntSchema,
  daemonInstanceId: NonEmptyStringSchema.optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

/** `POST /api/doctor/scan` optional request body. */
export const DoctorScanRequestSchema = z
  .object({
    includeQuota: z.boolean().optional(),
    timeoutMs: z.number().int().safe().positive().max(120_000).optional(),
  })
  .optional();
export type DoctorScanRequest = z.infer<typeof DoctorScanRequestSchema>;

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

export const DEFAULT_EVENTS_PAGE_LIMIT = 500;
export const MAX_EVENTS_PAGE_LIMIT = 5000;

/** `GET /api/events?after_seq=<n>&limit=<n>` query parameters. */
export const EventsQuerySchema = z.object({
  after_seq: NonNegativeIntQueryParamSchema.default(0),
  limit: PositiveIntQueryParamSchema.pipe(
    z.number().int().safe().min(1).max(MAX_EVENTS_PAGE_LIMIT),
  ).default(DEFAULT_EVENTS_PAGE_LIMIT),
});
export type EventsQuery = z.infer<typeof EventsQuerySchema>;
export type EventsQueryInput = z.input<typeof EventsQuerySchema>;

/** `GET /api/events` -> `200` response body. */
export const EventsPageResponseSchema = z.object({
  events: z.array(EventEnvelopeSchema),
  latestSeqId: NonNegativeSafeIntSchema,
});
export type EventsPageResponse = {
  events: EventEnvelope[];
  latestSeqId: number;
};

/** Symmetric REST alias for `EventsPageResponseSchema` (`GET /api/events`). */
export const EventsResponseSchema = EventsPageResponseSchema;
export type EventsResponse = EventsPageResponse;

/** Standard REST error envelope for HTTP 4xx / 5xx responses. */
export const ApiErrorResponseSchema = z.object({
  code: NonEmptyStringSchema,
  message: NonEmptyStringSchema,
  error: NonEmptyStringSchema.optional(),
  details: z.unknown().optional(),
});
export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

/** Cumulative token & turn usage counters across daemon driver runs. */
export const RuntimeUsageSummarySchema = z.object({
  inputTokens: NonNegativeSafeIntSchema,
  outputTokens: NonNegativeSafeIntSchema,
  totalTokens: NonNegativeSafeIntSchema,
  turns: NonNegativeSafeIntSchema,
});
export type RuntimeUsageSummary = z.infer<typeof RuntimeUsageSummarySchema>;

/** Active mobile HTTPS approval gateway pairing metadata (exposed only to authenticated daemon clients). */
export const MobileGatewayStatusSchema = z.object({
  enabled: z.literal(true),
  origin: NonEmptyStringSchema,
  url: NonEmptyStringSchema,
  pairingCode: NonEmptyStringSchema,
  pairingExpiresAtMs: PositiveSafeIntSchema,
  fingerprintSha256: NonEmptyStringSchema,
  startedAt: IsoTimestampSchema,
});
export type MobileGatewayStatus = z.infer<typeof MobileGatewayStatusSchema>;

/** `GET /api/runtime/status` -> `200` response body. */
export const RuntimeStatusResponseSchema = z.object({
  activeRuns: NonNegativeSafeIntSchema,
  globalMaxParallel: PositiveSafeIntSchema,
  perAdapterActive: z.record(AdapterIdSchema, NonNegativeSafeIntSchema),
  codexQuota: QuotaSnapshotSchema.nullable(),
  usage: RuntimeUsageSummarySchema,
  latestSeqId: NonNegativeSafeIntSchema,
  activePlanRuns: NonNegativeSafeIntSchema.optional(),
  mobileGateway: MobileGatewayStatusSchema.nullable().optional(),
});
export type RuntimeStatusResponse = z.infer<typeof RuntimeStatusResponseSchema>;
