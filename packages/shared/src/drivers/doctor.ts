import { z } from 'zod/v4';
import {
  type AdapterId,
  AdapterAuthStatusSchema,
  AdapterIdSchema,
  ProcessBackendSchema,
} from '../domain/enums.js';
import {
  IsoTimestampSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
} from '../domain/primitives.js';
import { DriverCapabilitiesSchema } from './capabilities.js';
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
