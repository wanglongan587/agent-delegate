import { z } from 'zod/v4';
import {
  NativeAgentSourceSchema,
  NativeSessionEndReasonSchema,
  ToolCategorySchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
} from './primitives.js';

export const NATIVE_SESSION_STORAGE_KINDS = [
  'jsonl',
  'jsonl_zst',
  'sqlite_ro',
  'tree_jsonl',
  'vscdb_ro',
  'antigravity_ro',
] as const;
export const NativeSessionStorageKindSchema = z.enum(NATIVE_SESSION_STORAGE_KINDS);
export type NativeSessionStorageKind = z.infer<typeof NativeSessionStorageKindSchema>;

export const NativeSessionBranchSchema = z.object({
  branchId: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  leafNodeId: NonEmptyStringSchema,
  nodeCount: NonNegativeSafeIntSchema,
  isDefault: z.boolean().default(false),
});
export type NativeSessionBranch = z.infer<typeof NativeSessionBranchSchema>;

export const NATIVE_SESSION_SCAN_DIAGNOSTIC_LEVELS = ['info', 'warning'] as const;
export const NativeSessionScanDiagnosticLevelSchema = z.enum(
  NATIVE_SESSION_SCAN_DIAGNOSTIC_LEVELS,
);
export type NativeSessionScanDiagnosticLevel = z.infer<
  typeof NativeSessionScanDiagnosticLevelSchema
>;

export const NativeSessionScanDiagnosticSchema = z.object({
  source: NativeAgentSourceSchema,
  level: NativeSessionScanDiagnosticLevelSchema,
  path: z.string().nullable(),
  code: NonEmptyStringSchema,
  message: NonEmptyStringSchema,
});
export type NativeSessionScanDiagnostic = z.infer<typeof NativeSessionScanDiagnosticSchema>;

export const NativeSessionSummarySchema = z.object({
  id: EntityIdSchema,
  source: NativeAgentSourceSchema,
  nativeSessionId: NonEmptyStringSchema,
  title: z.string(),
  cwd: NonEmptyStringSchema.nullable(),
  projectName: NonEmptyStringSchema.nullable(),
  branch: NonEmptyStringSchema.nullable(),
  model: NonEmptyStringSchema.nullable(),
  turnCount: NonNegativeSafeIntSchema,
  endReason: NativeSessionEndReasonSchema,
  supportsNativeResume: z.boolean(),
  resumeDisabledReason: z.string().nullable(),
  transcriptExcerpt: z.string().default(''),
  filePath: NonEmptyStringSchema,
  fileMtimeMs: NonNegativeSafeIntSchema,
  indexedAt: IsoDateTimeSchema,
  storageKind: NativeSessionStorageKindSchema.optional(),
  resumeCommandHint: z.string().nullable().optional(),
  hasEncryptedReasoning: z.boolean().optional().default(false),
  compactionFilteredCount: NonNegativeSafeIntSchema.optional().default(0),
  hasBranching: z.boolean().optional().default(false),
});
export type NativeSessionSummary = z.infer<typeof NativeSessionSummarySchema>;

export const NormalizedSessionNodeSchema = z.object({
  nodeId: NonEmptyStringSchema,
  parentNodeId: NonEmptyStringSchema.nullable(),
  role: z.enum(['user', 'assistant', 'tool', 'system']),
  text: z.string(),
  toolName: NonEmptyStringSchema.nullable(),
  toolCategory: ToolCategorySchema.nullable(),
  timestamp: IsoDateTimeSchema.nullable(),
  isBranchHead: z.boolean().default(false),
  redactedZdr: z.boolean().default(false),
  interrupted: z.boolean().optional().default(false),
  rawToolCommand: z.string().nullable().optional(),
});
export type NormalizedSessionNode = z.infer<typeof NormalizedSessionNodeSchema>;

export const ContextBriefingPayloadSchema = z.object({
  sourceSessionId: EntityIdSchema,
  source: NativeAgentSourceSchema,
  title: z.string(),
  goalSummary: z.string(),
  modifiedFiles: z.array(z.string()),
  inspectedFiles: z.array(z.string()),
  keyConclusions: z.array(z.string()),
  stopReason: NativeSessionEndReasonSchema,
  stopReasonDetail: z.string().nullable(),
  gitStatusHint: z.string().nullable(),
  byteLength: NonNegativeSafeIntSchema,
  markdown: z.string(),
  generatedAt: IsoDateTimeSchema,
});
export type ContextBriefingPayload = z.infer<typeof ContextBriefingPayloadSchema>;
