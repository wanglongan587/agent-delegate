import { z } from 'zod/v4';
import {
  AssetBackupEntrySchema,
  AssetConflictDetailSchema,
  AssetSyncRecordSchema,
  AssetSyncSettingsSchema,
  McpAssetScopeSchema,
  McpAssetServerSchema,
  McpAssetTransportSchema,
  McpHubServerRuntimeStatusSchema,
  McpHubToolModeSchema,
  MemoryAssetBlockSchema,
  MemoryAssetScopeSchema,
  MemoryGuardrailWarningSchema,
  SkillMatrixRowSchema,
} from '../domain/assets.js';
import {
  AssetKindSchema,
  AssetSyncModeSchema,
  AssetSyncStatusSchema,
  AssetTargetCliIdSchema,
  McpAssetLifecycleSchema,
} from '../domain/enums.js';
import {
  CONTROL_CHAR_REGEX,
  EntityIdSchema,
  MemoryMarkdownSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  SafeIntSchema,
} from '../domain/primitives.js';

export const ENV_VAR_NAME_REGEX = /^[A-Z_][A-Z0-9_]*$/;

export const EnvVarNameSchema = z
  .string()
  .regex(ENV_VAR_NAME_REGEX, 'Must be a valid environment variable name (e.g. DEMO_API_KEY).');
export type EnvVarName = z.infer<typeof EnvVarNameSchema>;

const PLAINTEXT_SECRET_REGEX =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+(?!\{?env:|\$\{)[A-Za-z0-9._-]{12,})/i;

function hasNoControlChars(value: string): boolean {
  return !CONTROL_CHAR_REGEX.test(value);
}

function hasNoPlaintextSecret(value: string): boolean {
  return !PLAINTEXT_SECRET_REGEX.test(value);
}

const McpSafeCommandSchema = NonEmptyStringSchema.refine(hasNoControlChars, {
  message: 'Command must not contain control or NUL characters.',
}).refine(hasNoPlaintextSecret, {
  message: 'Command must not contain plaintext secret tokens; use envKeys instead.',
});

const McpSafeArgSchema = z
  .string()
  .refine(hasNoControlChars, {
    message: 'Argument must not contain control or NUL characters.',
  })
  .refine(hasNoPlaintextSecret, {
    message: 'Argument must not contain plaintext secret tokens; use envKeys instead.',
  });

const McpSafeHttpUrlSchema = z
  .string()
  .refine(hasNoControlChars, {
    message: 'URL must not contain control or NUL characters.',
  })
  .refine(hasNoPlaintextSecret, {
    message: 'URL must not contain plaintext secret tokens; use bearerTokenEnvVar instead.',
  })
  .pipe(z.url({ protocol: /^https?$/ }));

// ── Skills Matrix & Defaults ───────────────────────────────────────────────

export const SkillsMatrixResponseSchema = z.object({
  rows: z.array(SkillMatrixRowSchema),
  settings: z.array(AssetSyncSettingsSchema),
  guardrails: z.array(z.string()),
});
export type SkillsMatrixResponse = z.infer<typeof SkillsMatrixResponseSchema>;

export const SyncSkillTargetsRequestSchema = z.object({
  skillIds: z.array(EntityIdSchema).optional(),
  targetClis: z.array(AssetTargetCliIdSchema).min(1),
  mode: AssetSyncModeSchema.optional(),
  forceOverwrite: z.boolean().optional(),
});
export type SyncSkillTargetsRequest = z.infer<typeof SyncSkillTargetsRequestSchema>;

export const WithdrawSkillTargetsRequestSchema = z.object({
  skillIds: z.array(EntityIdSchema).optional(),
  targetClis: z.array(AssetTargetCliIdSchema).min(1),
});
export type WithdrawSkillTargetsRequest = z.infer<typeof WithdrawSkillTargetsRequestSchema>;

export const WithdrawSkillTargetResultItemSchema = z.object({
  skillId: EntityIdSchema,
  skillName: z.string().min(1),
  targetCli: AssetTargetCliIdSchema,
  targetPath: z.string().min(1),
  status: z.enum(['withdrawn', 'already_absent']),
  backupId: z.string().min(1).nullable(),
});
export type WithdrawSkillTargetResultItem = z.infer<typeof WithdrawSkillTargetResultItemSchema>;

export const WithdrawSkillTargetsResponseSchema = z.object({
  results: z.array(WithdrawSkillTargetResultItemSchema),
  centralIntact: z.literal(true),
});
export type WithdrawSkillTargetsResponse = z.infer<typeof WithdrawSkillTargetsResponseSchema>;

export const SyncOperationResultItemSchema = z.object({
  assetKind: AssetKindSchema,
  assetId: EntityIdSchema,
  targetCli: AssetTargetCliIdSchema,
  targetPath: z.string().min(1),
  status: AssetSyncStatusSchema,
  backupId: z.string().min(1).nullable(),
  errorMessage: z.string().nullable(),
  sanitizedFields: z.array(z.string()).optional(),
  warnings: z.array(MemoryGuardrailWarningSchema).optional(),
});
export type SyncOperationResultItem = z.infer<typeof SyncOperationResultItemSchema>;

export const SyncAssetResultResponseSchema = z.object({
  results: z.array(SyncOperationResultItemSchema),
  conflicts: z.array(AssetConflictDetailSchema),
});
export type SyncAssetResultResponse = z.infer<typeof SyncAssetResultResponseSchema>;

export const UpdateToolSyncSettingsRequestSchema = z
  .object({
    targetCli: AssetTargetCliIdSchema,
    autoSyncSkills: z.boolean().optional(),
    autoSyncMcp: z.boolean().optional(),
    autoSyncMemory: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.autoSyncSkills !== undefined ||
      v.autoSyncMcp !== undefined ||
      v.autoSyncMemory !== undefined,
    { message: 'At least one auto-sync setting must be provided.' },
  );
export type UpdateToolSyncSettingsRequest = z.infer<typeof UpdateToolSyncSettingsRequestSchema>;

export const UpdateToolSyncSettingsResponseSchema = z.object({
  setting: AssetSyncSettingsSchema,
  settings: z.array(AssetSyncSettingsSchema),
});
export type UpdateToolSyncSettingsResponse = z.infer<typeof UpdateToolSyncSettingsResponseSchema>;

// ── MCP Hub Assets & Sync ──────────────────────────────────────────────────

export const ListMcpAssetsResponseSchema = z.object({
  servers: z.array(McpAssetServerSchema),
  statuses: z.array(McpHubServerRuntimeStatusSchema),
  syncRecords: z.array(AssetSyncRecordSchema),
});
export type ListMcpAssetsResponse = z.infer<typeof ListMcpAssetsResponseSchema>;

export const CreateMcpAssetRequestSchema = z
  .object({
    name: NonEmptyStringSchema.refine(hasNoControlChars, {
      message: 'Server name must not contain control characters.',
    }),
    transport: McpAssetTransportSchema,
    command: McpSafeCommandSchema.nullable().optional().default(null),
    args: z.array(McpSafeArgSchema).default([]),
    url: McpSafeHttpUrlSchema.nullable().optional().default(null),
    envKeys: z.array(EnvVarNameSchema).default([]),
    bearerTokenEnvVar: EnvVarNameSchema.nullable().optional().default(null),
    lifecycle: McpAssetLifecycleSchema.default('stateless'),
    scope: McpAssetScopeSchema.default('global'),
    enabled: z.boolean().default(true),
  })
  .superRefine((req, ctx) => {
    if (req.transport === 'stdio' && req.command === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: 'command is required when transport is stdio.',
      });
    }
    if (req.transport === 'streamable_http' && req.url === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'url is required when transport is streamable_http.',
      });
    }
  });
export type CreateMcpAssetRequest = z.infer<typeof CreateMcpAssetRequestSchema>;
export type CreateMcpAssetRequestInput = z.input<typeof CreateMcpAssetRequestSchema>;

export const UpdateMcpAssetRequestSchema = z
  .object({
    name: NonEmptyStringSchema.refine(hasNoControlChars, {
      message: 'Server name must not contain control characters.',
    }).optional(),
    transport: McpAssetTransportSchema.optional(),
    command: McpSafeCommandSchema.nullable().optional(),
    args: z.array(McpSafeArgSchema).optional(),
    url: McpSafeHttpUrlSchema.nullable().optional(),
    envKeys: z.array(EnvVarNameSchema).optional(),
    bearerTokenEnvVar: EnvVarNameSchema.nullable().optional(),
    lifecycle: McpAssetLifecycleSchema.optional(),
    scope: McpAssetScopeSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .superRefine((patch, ctx) => {
    if (!Object.values(patch).some((v) => v !== undefined)) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field must be provided to update an MCP server asset.',
      });
      return;
    }
    if (patch.transport === 'stdio' && patch.command === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['command'],
        message: 'command cannot be null when setting transport to stdio.',
      });
    }
    if (patch.transport === 'streamable_http' && patch.url === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'url cannot be null when setting transport to streamable_http.',
      });
    }
  });
export type UpdateMcpAssetRequest = z.infer<typeof UpdateMcpAssetRequestSchema>;

export const McpAssetResponseSchema = z.object({
  server: McpAssetServerSchema,
});
export type McpAssetResponse = z.infer<typeof McpAssetResponseSchema>;

export const DeleteMcpAssetResponseSchema = z.object({
  deletedId: EntityIdSchema,
});
export type DeleteMcpAssetResponse = z.infer<typeof DeleteMcpAssetResponseSchema>;

export const SyncMcpTargetsRequestSchema = z.object({
  serverIds: z.array(EntityIdSchema).optional(),
  targetClis: z.array(AssetTargetCliIdSchema).min(1),
  forceOverwrite: z.boolean().optional(),
});
export type SyncMcpTargetsRequest = z.infer<typeof SyncMcpTargetsRequestSchema>;

export const PreviewMcpSyncRequestSchema = z.object({
  serverIds: z.array(EntityIdSchema).optional(),
  targetClis: z.array(AssetTargetCliIdSchema).min(1),
  forceOverwrite: z.boolean().optional(),
});
export type PreviewMcpSyncRequest = z.infer<typeof PreviewMcpSyncRequestSchema>;

export const McpSyncPreviewTargetSchema = z.object({
  targetCli: AssetTargetCliIdSchema,
  targetPath: z.string().min(1),
  configFormat: z.enum(['toml', 'jsonc']),
  existed: z.boolean(),
  hasConflict: z.boolean(),
  hasChanges: z.boolean(),
  beforeContent: z.string(),
  afterContent: z.string(),
  beforeSha256: z.string().nullable(),
  afterSha256: z.string().min(1),
  addedServers: z.array(z.string()),
  updatedServers: z.array(z.string()),
  removedServers: z.array(z.string()),
  unchangedServers: z.array(z.string()),
  conflict: AssetConflictDetailSchema.nullable(),
});
export type McpSyncPreviewTarget = z.infer<typeof McpSyncPreviewTargetSchema>;

export const PreviewMcpSyncResponseSchema = z.object({
  targets: z.array(McpSyncPreviewTargetSchema),
  hasAnyConflicts: z.boolean(),
  hasAnyChanges: z.boolean(),
});
export type PreviewMcpSyncResponse = z.infer<typeof PreviewMcpSyncResponseSchema>;

// ── Memory & Rules Assets ──────────────────────────────────────────────────

export const ListMemoryAssetsQuerySchema = z.object({
  scope: MemoryAssetScopeSchema.optional(),
  targetId: z.string().min(1).optional(),
});
export type ListMemoryAssetsQuery = z.infer<typeof ListMemoryAssetsQuerySchema>;

export const ListMemoryAssetsResponseSchema = z.object({
  blocks: z.array(MemoryAssetBlockSchema),
  syncRecords: z.array(AssetSyncRecordSchema),
  warnings: z.array(MemoryGuardrailWarningSchema),
});
export type ListMemoryAssetsResponse = z.infer<typeof ListMemoryAssetsResponseSchema>;

export const CreateMemoryAssetRequestSchema = z.object({
  name: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  scope: MemoryAssetScopeSchema,
  targetId: EntityIdSchema.nullable().optional().default(null),
  contentMd: MemoryMarkdownSchema,
  priority: SafeIntSchema.optional().default(100),
  enabled: z.boolean().optional().default(true),
});
export type CreateMemoryAssetRequest = z.infer<typeof CreateMemoryAssetRequestSchema>;
export type CreateMemoryAssetRequestInput = z.input<typeof CreateMemoryAssetRequestSchema>;

export const UpdateMemoryAssetRequestSchema = z
  .object({
    name: NonEmptyStringSchema.optional(),
    title: NonEmptyStringSchema.optional(),
    scope: MemoryAssetScopeSchema.optional(),
    targetId: EntityIdSchema.nullable().optional(),
    contentMd: MemoryMarkdownSchema.optional(),
    priority: SafeIntSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), {
    message: 'At least one field must be provided to update a MemoryAssetBlock.',
  });
export type UpdateMemoryAssetRequest = z.infer<typeof UpdateMemoryAssetRequestSchema>;

export const MemoryAssetResponseSchema = z.object({
  block: MemoryAssetBlockSchema,
  warnings: z.array(MemoryGuardrailWarningSchema),
});
export type MemoryAssetResponse = z.infer<typeof MemoryAssetResponseSchema>;

export const DeleteMemoryAssetResponseSchema = z.object({
  deletedId: EntityIdSchema,
});
export type DeleteMemoryAssetResponse = z.infer<typeof DeleteMemoryAssetResponseSchema>;

export const SyncMemoryTargetsRequestSchema = z.object({
  blockIds: z.array(EntityIdSchema).optional(),
  targetClis: z.array(AssetTargetCliIdSchema).min(1),
  injectAgentsBridge: z.boolean().optional(),
  bridgeTargetDir: NonEmptyStringSchema.optional(),
  forceOverwrite: z.boolean().optional(),
});
export type SyncMemoryTargetsRequest = z.infer<typeof SyncMemoryTargetsRequestSchema>;

// ── Overview & Unified Sync ────────────────────────────────────────────────

export const AssetsOverviewResponseSchema = z.object({
  skillsMatrix: SkillsMatrixResponseSchema,
  mcp: ListMcpAssetsResponseSchema,
  memory: ListMemoryAssetsResponseSchema,
  backups: z.array(AssetBackupEntrySchema),
});
export type AssetsOverviewResponse = z.infer<typeof AssetsOverviewResponseSchema>;

export const UnifiedAssetSyncRequestSchema = z.discriminatedUnion('assetKind', [
  SyncSkillTargetsRequestSchema.extend({ assetKind: z.literal('skill') }),
  SyncMcpTargetsRequestSchema.extend({ assetKind: z.literal('mcp_server') }),
  SyncMemoryTargetsRequestSchema.extend({ assetKind: z.literal('memory_block') }),
]);
export type UnifiedAssetSyncRequest = z.infer<typeof UnifiedAssetSyncRequestSchema>;

// ── Drift, Absorb, Conflict Merge & Rollback Backups ───────────────────────

export const AbsorbExternalAssetRequestSchema = z.object({
  assetKind: AssetKindSchema,
  targetCli: AssetTargetCliIdSchema,
  targetPath: NonEmptyStringSchema.optional(),
  skillId: EntityIdSchema.optional(),
  memoryBlockId: EntityIdSchema.optional(),
  serverId: EntityIdSchema.optional(),
});
export type AbsorbExternalAssetRequest = z.infer<typeof AbsorbExternalAssetRequestSchema>;

export const AbsorbExternalAssetResponseSchema = z.object({
  absorbedCount: NonNegativeSafeIntSchema,
  assetKind: AssetKindSchema,
  updatedIds: z.array(z.string()),
  backupId: z.string().min(1).nullable(),
});
export type AbsorbExternalAssetResponse = z.infer<typeof AbsorbExternalAssetResponseSchema>;

export const ResolveConflictRequestSchema = z
  .object({
    assetKind: AssetKindSchema,
    assetId: EntityIdSchema,
    targetCli: AssetTargetCliIdSchema,
    resolution: z.enum(['keep_local', 'accept_external', 'manual_merge']),
    mergedContent: z.string().optional(),
  })
  .superRefine((req, ctx) => {
    if (req.resolution === 'manual_merge' && req.mergedContent === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['mergedContent'],
        message: 'mergedContent is required when resolution is manual_merge.',
      });
    }
  });
export type ResolveConflictRequest = z.infer<typeof ResolveConflictRequestSchema>;

export const ListAssetBackupsResponseSchema = z.object({
  backups: z.array(AssetBackupEntrySchema),
});
export type ListAssetBackupsResponse = z.infer<typeof ListAssetBackupsResponseSchema>;

export const RollbackBackupRequestSchema = z.object({
  backupId: z.string().min(1).optional(),
});
export type RollbackBackupRequest = z.infer<typeof RollbackBackupRequestSchema>;

export const RollbackBackupResponseSchema = z.object({
  backupId: z.string().min(1),
  restoredPath: z.string().min(1),
  restoredSha256: z.string().nullable(),
  removedIfNew: z.boolean(),
});
export type RollbackBackupResponse = z.infer<typeof RollbackBackupResponseSchema>;

// ── Delegate MCP Hub HTTP API Query ────────────────────────────────────────

export const McpHubQuerySchema = z.object({
  tools: McpHubToolModeSchema.default('eager'),
  scenarioId: EntityIdSchema.optional(),
});
export type McpHubQuery = z.infer<typeof McpHubQuerySchema>;
export type McpHubQueryInput = z.input<typeof McpHubQuerySchema>;
