import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  IsolationModeSchema,
  ReasoningEffortSchema,
  ReceiptItemStatusSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
} from './primitives.js';

export const ReceiptMemoryItemSchema = z.object({
  blockId: EntityIdSchema,
  name: NonEmptyStringSchema,
  title: NonEmptyStringSchema,
  bytes: NonNegativeSafeIntSchema,
  status: ReceiptItemStatusSchema,
});
export type ReceiptMemoryItem = z.infer<typeof ReceiptMemoryItemSchema>;

export const ReceiptSkillItemSchema = z.object({
  skillId: EntityIdSchema,
  name: NonEmptyStringSchema,
  status: ReceiptItemStatusSchema,
  verifiedAt: IsoDateTimeSchema.nullable().default(null),
});
export type ReceiptSkillItem = z.infer<typeof ReceiptSkillItemSchema>;

export const ReceiptMcpItemSchema = z.object({
  mcpServerId: EntityIdSchema,
  name: NonEmptyStringSchema,
  enabledTools: z.array(NonEmptyStringSchema),
  status: ReceiptItemStatusSchema,
  verifiedAt: IsoDateTimeSchema.nullable().default(null),
});
export type ReceiptMcpItem = z.infer<typeof ReceiptMcpItemSchema>;

export const ReceiptSummaryCountsSchema = z.object({
  memoryCount: NonNegativeSafeIntSchema,
  memoryBytes: NonNegativeSafeIntSchema,
  skillsMounted: NonNegativeSafeIntSchema,
  skillsVerified: NonNegativeSafeIntSchema,
  mcpsMounted: NonNegativeSafeIntSchema,
  mcpsVerified: NonNegativeSafeIntSchema,
});
export type ReceiptSummaryCounts = z.infer<typeof ReceiptSummaryCountsSchema>;

export const ContextDeliveryReceiptSchema = z.object({
  runId: EntityIdSchema,
  workspaceId: EntityIdSchema.nullable(),
  channelId: EntityIdSchema.nullable(),
  roleId: EntityIdSchema.nullable(),
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable(),
  effort: ReasoningEffortSchema.nullable(),
  isolationMode: IsolationModeSchema,
  overlayDir: NonEmptyStringSchema,
  claudeConfigDir: NonEmptyStringSchema.nullable(),
  scenarioProfileId: EntityIdSchema.nullable(),
  memoryBlocks: z.array(ReceiptMemoryItemSchema),
  skills: z.array(ReceiptSkillItemSchema),
  mcps: z.array(ReceiptMcpItemSchema),
  worktreePath: NonEmptyStringSchema.nullable(),
  snapshotId: EntityIdSchema.nullable(),
  warnings: z.array(NonEmptyStringSchema).optional(),
  summary: ReceiptSummaryCountsSchema.optional(),
  generatedAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ContextDeliveryReceipt = z.infer<typeof ContextDeliveryReceiptSchema>;
