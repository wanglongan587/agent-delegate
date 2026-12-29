import { z } from 'zod/v4';
import { EntityIdSchema, NonEmptyStringSchema } from '../domain/primitives.js';

/**
 * Authoritative Executor-only MCP Tool Names (strictly hidden from planner and group_member tokens).
 */
export const EXECUTOR_MCP_TOOLS = {
  REPORT_SUBTASK_IMPEDIMENT: 'report_subtask_impediment',
} as const;

export const EXECUTOR_MCP_TOOL_NAMES = [EXECUTOR_MCP_TOOLS.REPORT_SUBTASK_IMPEDIMENT] as const;

export const ExecutorMcpToolNameSchema = z.enum(EXECUTOR_MCP_TOOL_NAMES);
export type ExecutorMcpToolName = z.infer<typeof ExecutorMcpToolNameSchema>;

export const IMPEDIMENT_KINDS = [
  'missing_requirement',
  'missing_dependency',
  'out_of_scope_needed',
  'environment_blocker',
  'ambiguous_spec',
  'other',
] as const;
export const ImpedimentKindSchema = z.enum(IMPEDIMENT_KINDS);
export type ImpedimentKind = z.infer<typeof ImpedimentKindSchema>;

export const ReportSubtaskImpedimentInputSchema = z.object({
  subtaskId: EntityIdSchema.optional(),
  kind: ImpedimentKindSchema.optional().default('other'),
  reason: NonEmptyStringSchema,
  suggestedAction: NonEmptyStringSchema.optional(),
  blockedPaths: z.array(NonEmptyStringSchema).optional().default([]),
  needsHumanDecision: z.boolean().optional().default(false),
});
export type ReportSubtaskImpedimentInput = z.infer<typeof ReportSubtaskImpedimentInputSchema>;

export const ReportSubtaskImpedimentOutputSchema = z.object({
  subtaskId: EntityIdSchema,
  planId: EntityIdSchema,
  subtaskStatus: z.literal('blocked_escalated'),
  escalatedTo: z.enum(['planner', 'inbox']),
  permissionRequestId: EntityIdSchema.nullable().optional(),
  turnDirective: z.literal('end_turn_and_await_resolution'),
});
export type ReportSubtaskImpedimentOutput = z.infer<typeof ReportSubtaskImpedimentOutputSchema>;
