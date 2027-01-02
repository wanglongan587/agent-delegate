import { z } from 'zod/v4';
import {
  type AdapterId,
  AdapterAuthStatusSchema,
  AdapterIdSchema,
  ProcessBackendSchema,
  ReasoningEffortSchema,
} from '../domain/enums.js';
import {
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
} from '../domain/primitives.js';
import { DEFAULT_DRIVER_CAPABILITIES, DriverCapabilitiesSchema } from './capabilities.js';
import { QuotaSnapshotSchema } from './quota.js';

export const GitDoctorStatusSchema = z.object({
  installed: z.boolean(),
  executablePath: NonEmptyStringSchema.nullable(),
  version: NonEmptyStringSchema.nullable(),
  error: z.string().optional(),
});
export type GitDoctorStatus = z.infer<typeof GitDoctorStatusSchema>;

export const AdapterDoctorStatusSchema = z.object({
  adapterId: AdapterIdSchema,
  installed: z.boolean(),
  executablePath: NonEmptyStringSchema.nullable(),
  version: NonEmptyStringSchema.nullable(),
  authStatus: AdapterAuthStatusSchema,
  credentialSource: NonEmptyStringSchema.nullable().optional(),
  availableModels: z.array(NonEmptyStringSchema),
  capabilities: DriverCapabilitiesSchema,
  quota: QuotaSnapshotSchema.optional(),
  error: z.string().optional(),
});
export type AdapterDoctorStatus = z.infer<typeof AdapterDoctorStatusSchema>;

export const DoctorHostInfoSchema = z.object({
  platform: NonEmptyStringSchema,
  arch: NonEmptyStringSchema,
  release: NonEmptyStringSchema,
  nodeVersion: NonEmptyStringSchema,
  isWsl: z.boolean(),
});
export type DoctorHostInfo = z.infer<typeof DoctorHostInfoSchema>;

export const DoctorReportSchema = z.object({
  ok: z.boolean(),
  scannedAt: IsoTimestampSchema,
  host: DoctorHostInfoSchema,
  supervisorBackend: ProcessBackendSchema,
  sqliteWal: z.boolean(),
  stateDir: NonEmptyStringSchema,
  git: GitDoctorStatusSchema,
  adapters: z.array(AdapterDoctorStatusSchema),
  readyAdapterCount: NonNegativeSafeIntSchema.optional(),
  totalAdapterCount: NonNegativeSafeIntSchema.optional(),
});
export type DoctorReport = z.infer<typeof DoctorReportSchema>;

export function findAdapterDoctorStatus(
  report: DoctorReport,
  adapterId: AdapterId,
): AdapterDoctorStatus | undefined {
  return report.adapters.find((entry) => entry.adapterId === adapterId);
}

export function supportsPlannerMcp(adapterId: AdapterId, report?: DoctorReport | null): boolean {
  const capabilities =
    (Array.isArray(report?.adapters)
      ? report.adapters.find((entry) => entry.adapterId === adapterId)?.capabilities
      : undefined) ?? DEFAULT_DRIVER_CAPABILITIES[adapterId];
  return capabilities.mcpStreamableHttp || capabilities.mcpStdio;
}

export const ModelProbeEngineEntrySchema = z.object({
  adapterId: AdapterIdSchema,
  displayName: NonEmptyStringSchema,
  executable: z.literal(true),
  installed: z.boolean(),
  executablePath: NonEmptyStringSchema.nullable(),
  version: NonEmptyStringSchema.nullable(),
  authStatus: AdapterAuthStatusSchema,
  credentialSource: NonEmptyStringSchema.nullable(),
  models: z.array(NonEmptyStringSchema),
  defaultModel: NonEmptyStringSchema.nullable(),
  modelVariants: z.record(z.string(), z.array(NonEmptyStringSchema)).default({}),
  supportedEfforts: z.array(ReasoningEffortSchema),
  defaultEffort: ReasoningEffortSchema.nullable(),
  supportsManualModel: z.boolean(),
  configSources: z.array(NonEmptyStringSchema).default([]),
  quota: QuotaSnapshotSchema.nullable().default(null),
  probedAt: IsoTimestampSchema,
  error: z.string().nullable().default(null),
});
export type ModelProbeEngineEntry = z.infer<typeof ModelProbeEngineEntrySchema>;

export const ReadonlyEngineProbeSchema = z.object({
  source: z.enum(['cursor', 'antigravity']),
  displayName: NonEmptyStringSchema,
  executable: z.literal(false),
  detected: z.boolean(),
  version: NonEmptyStringSchema.nullable(),
  binaryAvailable: z.boolean(),
  executablePath: NonEmptyStringSchema.nullable(),
  configPath: NonEmptyStringSchema.nullable(),
  configExists: z.boolean(),
  dbPath: NonEmptyStringSchema.nullable(),
  dbExists: z.boolean(),
  probedAt: IsoTimestampSchema,
  error: z.string().nullable().default(null),
});
export type ReadonlyEngineProbe = z.infer<typeof ReadonlyEngineProbeSchema>;

export const MagpieCatalogModelSchema = z.object({
  id: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  provider: NonEmptyStringSchema,
  providerName: z.string().optional(),
  description: z.string().optional(),
  isRoutingGroup: z.boolean().default(false),
  supportedEfforts: z.array(ReasoningEffortSchema).default([]),
  supportsVision: z.boolean().default(false),
});
export type MagpieCatalogModel = z.infer<typeof MagpieCatalogModelSchema>;

export const MagpieProviderSummarySchema = z.object({
  id: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  modelCount: NonNegativeSafeIntSchema,
});
export type MagpieProviderSummary = z.infer<typeof MagpieProviderSummarySchema>;

export const MagpieRoutingGroupSummarySchema = z.object({
  id: NonEmptyStringSchema,
  displayName: NonEmptyStringSchema,
  description: z.string().optional(),
  routing: z.string().optional(),
  memberCount: NonNegativeSafeIntSchema.optional(),
});
export type MagpieRoutingGroupSummary = z.infer<typeof MagpieRoutingGroupSummarySchema>;

export const MagpieAccountStatusSchema = z.object({
  provider: NonEmptyStringSchema,
  accountCount: NonNegativeSafeIntSchema,
  healthy: z.boolean(),
  note: z.string().optional(),
});
export type MagpieAccountStatus = z.infer<typeof MagpieAccountStatusSchema>;

export const MagpieCatalogProbeSchema = z.object({
  detected: z.boolean(),
  gatewayReachable: z.boolean().default(false),
  endpointUrl: NonEmptyStringSchema.nullable().default(null),
  models: z.array(MagpieCatalogModelSchema).default([]),
  routingGroups: z.array(NonEmptyStringSchema).default([]),
  routingGroupDetails: z.array(MagpieRoutingGroupSummarySchema).default([]),
  providers: z.array(MagpieProviderSummarySchema).default([]),
  accounts: z.array(MagpieAccountStatusSchema).default([]),
  doubleRoutingHint: z.string().nullable().default(null),
});
export type MagpieCatalogProbe = z.infer<typeof MagpieCatalogProbeSchema>;

export const DriversModelsResponseSchema = z.object({
  probedAt: IsoTimestampSchema,
  cached: z.boolean(),
  engines: z.array(ModelProbeEngineEntrySchema),
  readonlyIntegrations: z.array(ReadonlyEngineProbeSchema),
  magpieCatalog: MagpieCatalogProbeSchema.nullable().optional(),
});
export type DriversModelsResponse = z.infer<typeof DriversModelsResponseSchema>;
