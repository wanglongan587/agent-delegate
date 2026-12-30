import { z } from 'zod/v4';
import { EntityIdSchema, NonEmptyStringSchema } from '../domain/primitives.js';

/**
 * Authoritative Executor-only MCP Tool Names (strictly hidden from planner and group_member tokens).
 */
export const EXECUTOR_MCP_TOOLS = {
  READ_TASK_RECORD: 'read_task_record',
  REPORT_SUBTASK_IMPEDIMENT: 'report_subtask_impediment',
} as const;

export const EXECUTOR_MCP_TOOL_NAMES = [
  EXECUTOR_MCP_TOOLS.REPORT_SUBTASK_IMPEDIMENT,
  EXECUTOR_MCP_TOOLS.READ_TASK_RECORD,
] as const;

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

export const ReadTaskRecordInputSchema = z.strictObject({
  includeVerification: z.boolean().optional(),
  messageId: z.number().int().positive().optional(),
});
export type ReadTaskRecordInput = z.infer<typeof ReadTaskRecordInputSchema>;
export const ReadTaskRecordOutputSchema = z.object({
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  assignment: z.string(),
  previousVerification: z
    .object({ runId: EntityIdSchema, exitCode: z.number().int().nullable(), output: z.string() })
    .optional(),
  allowPaths: z.array(z.string()),
  verifyCommand: z.string().nullable(),
  messages: z.array(
    z.object({
      id: z.number().int().positive(),
      sender: z.enum(['user', 'agent']),
      content: z.string(),
      attachments: z.array(z.string()),
      changedPaths: z.array(z.string()),
      evidence: z
        .object({
          runId: EntityIdSchema.optional(),
          review: z.string().optional(),
          digest: z.string().optional(),
          verification: z.string().optional(),
          files: z.array(
            z.object({
              path: z.string(),
              status: z.string(),
              added: z.number(),
              removed: z.number(),
            }),
          ),
        })
        .optional(),
    }),
  ),
});
export type ReadTaskRecordOutput = z.infer<typeof ReadTaskRecordOutputSchema>;
