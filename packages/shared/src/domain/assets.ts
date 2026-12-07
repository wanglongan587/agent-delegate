import { z } from 'zod/v4';
import {
  AssetKindSchema,
  AssetSyncModeSchema,
  AssetSyncStatusSchema,
  AssetTargetCliIdSchema,
  McpAssetLifecycleSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  SafeIntSchema,
} from './primitives.js';

export const McpAssetTransportSchema = z.enum(['stdio', 'streamable_http']);
export type McpAssetTransport = z.infer<typeof McpAssetTransportSchema>;

export const McpAssetScopeSchema = z.enum(['global', 'workspace']);
export type McpAssetScope = z.infer<typeof McpAssetScopeSchema>;

export const MemoryAssetScopeSchema = z.enum(['global', 'workspace', 'role']);
export type MemoryAssetScope = z.infer<typeof MemoryAssetScopeSchema>;

export const McpAssetServerSchema = z.object({
  id: EntityIdSchema,
  name: NonEmptyStringSchema,
  transport: McpAssetTransportSchema,
  command: NonEmptyStringSchema.nullable(),
  args: z.array(z.string()).default([]),
  url: NonEmptyStringSchema.nullable(),
  envKeys: z.array(NonEmptyStringSchema).default([]),
  bearerTokenEnvVar: NonEmptyStringSchema.nullable(),
  lifecycle: McpAssetLifecycleSchema.default('stateless'),
  scope: McpAssetScopeSchema.default('global'),
  enabled: z.boolean().default(true),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type McpAssetServer = z.infer<typeof McpAssetServerSchema>;

export const MemoryAssetBlockSchema = z.object({
  id: EntityIdSchema,
  name: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  scope: MemoryAssetScopeSchema.default('global'),
  targetId: EntityIdSchema.nullable(),
  contentMd: z.string().default(''),
  priority: SafeIntSchema.default(100),
  enabled: z.boolean().default(true),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type MemoryAssetBlock = z.infer<typeof MemoryAssetBlockSchema>;

export const AssetSyncRecordSchema = z.object({
  id: EntityIdSchema,
  assetKind: AssetKindSchema,
  assetId: EntityIdSchema,
  targetCli: AssetTargetCliIdSchema,
  targetPath: NonEmptyStringSchema,
  syncMode: AssetSyncModeSchema.default('manual'),
  status: AssetSyncStatusSchema,
  lastSyncedSha256: z.string(),
  lastSyncedAt: IsoDateTimeSchema,
  errorMessage: z.string().nullable(),
});
export type AssetSyncRecord = z.infer<typeof AssetSyncRecordSchema>;

export const AssetSyncSettingsSchema = z.object({
  targetCli: AssetTargetCliIdSchema,
  autoSyncSkills: z.boolean().default(false),
  autoSyncMcp: z.boolean().default(false),
  autoSyncMemory: z.boolean().default(false),
  updatedAt: IsoDateTimeSchema,
});
export type AssetSyncSettings = z.infer<typeof AssetSyncSettingsSchema>;

export const SkillToolMatrixCellSchema = z.object({
  targetCli: AssetTargetCliIdSchema,
  targetPath: z.string().min(1),
  syncMode: AssetSyncModeSchema,
  status: z.enum(['synced', 'drifted', 'error', 'unlinked']),
  sanitizedFields: z.array(z.string()).default([]),
  lastSyncedSha256: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  errorMessage: z.string().nullable(),
});
export type SkillToolMatrixCell = z.infer<typeof SkillToolMatrixCellSchema>;

export const SkillMatrixRowSchema = z.object({
  skillId: EntityIdSchema,
  name: z.string().min(1),
  description: z.string(),
  sourceSha256: z.string().min(1),
  frontmatterFields: z.array(z.string()),
  cells: z.array(SkillToolMatrixCellSchema),
});
export type SkillMatrixRow = z.infer<typeof SkillMatrixRowSchema>;

export const SkillDefaultSyncRuleSchema = AssetSyncSettingsSchema;
export type SkillDefaultSyncRule = AssetSyncSettings;

export const AssetBackupEntrySchema = z.object({
  backupId: z.string().min(1),
  createdAt: z.string().min(1),
  reason: z.enum(['skill_sync', 'mcp_sync', 'memory_sync', 'conflict_resolve', 'absorb']),
  assetKind: AssetKindSchema,
  assetId: z.string().min(1),
  targetCli: AssetTargetCliIdSchema,
  targetPath: z.string().min(1),
  storageKind: z.enum(['single_file', 'directory_tree']).default('single_file'),
  originalExisted: z.boolean(),
  originalSha256: z.string().nullable(),
  fileChecksums: z.record(z.string(), z.string()).optional(),
  summary: z.string().min(1),
});
export type AssetBackupEntry = z.infer<typeof AssetBackupEntrySchema>;

export const AssetConflictDetailSchema = z.object({
  assetKind: AssetKindSchema,
  assetId: EntityIdSchema,
  assetName: z.string().min(1),
  targetCli: AssetTargetCliIdSchema,
  targetPath: z.string().min(1),
  localContent: z.string(),
  localSha256: z.string().min(1),
  externalContent: z.string(),
  externalSha256: z.string().min(1),
  lastSyncedSha256: z.string().nullable(),
});
export type AssetConflictDetail = z.infer<typeof AssetConflictDetailSchema>;

export const MemoryGuardrailWarningSchema = z.object({
  targetCli: AssetTargetCliIdSchema,
  code: z.enum(['CODEX_32KIB_LIMIT', 'CLAUDE_200_LINES_LIMIT', 'CURSOR_MDC_FRONTMATTER']),
  severity: z.enum(['warning', 'info']),
  actualValue: NonNegativeSafeIntSchema,
  thresholdValue: PositiveSafeIntSchema,
  message: z.string().min(1),
});
export type MemoryGuardrailWarning = z.infer<typeof MemoryGuardrailWarningSchema>;

export const McpHubToolModeSchema = z.enum(['eager', 'on_demand']);
export type McpHubToolMode = z.infer<typeof McpHubToolModeSchema>;

export const McpHubServerRuntimeStatusSchema = z.object({
  serverId: EntityIdSchema,
  name: z.string().min(1),
  state: z.enum(['idle', 'running', 'error', 'disabled']),
  activeInstances: NonNegativeSafeIntSchema,
  lastUsedAt: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type McpHubServerRuntimeStatus = z.infer<typeof McpHubServerRuntimeStatusSchema>;
