import { z } from 'zod/v4';
import { NonEmptyStringSchema } from '../domain/primitives.js';

export const READ_REVIEW_FILE_DEFAULT_LINES = 200;
export const READ_REVIEW_FILE_MAX_LINES = 300;
export const READ_REVIEW_FILE_MAX_OUTPUT_CHARS = 24_000;

/**
 * Authoritative Read-Only MCP Tool Names exposed exclusively to workspace-bound
 * `readOnly: true` sessions (independent review, readonly Q&A, group rooms, readonly planner).
 */
export const READONLY_MCP_TOOLS = {
  READ_REVIEW_FILE: 'read_review_file',
} as const;

export const READONLY_MCP_TOOL_NAMES = [READONLY_MCP_TOOLS.READ_REVIEW_FILE] as const;

export const ReadonlyMcpToolNameSchema = z.enum(READONLY_MCP_TOOL_NAMES);
export type ReadonlyMcpToolName = z.infer<typeof ReadonlyMcpToolNameSchema>;

export const ReadReviewFileInputSchema = z.strictObject({
  path: NonEmptyStringSchema.max(1024),
  startLine: z.number().int().positive().optional().default(1),
  endLine: z.number().int().positive().optional(),
});
export type ReadReviewFileInput = z.infer<typeof ReadReviewFileInputSchema>;

export const ReadReviewFileOutputSchema = z.object({
  path: z.string(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().nonnegative(),
  totalLines: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  truncatedByCharBudget: z.boolean(),
  content: z.string(),
  reviewDigestVerified: z.boolean().optional(),
});
export type ReadReviewFileOutput = z.infer<typeof ReadReviewFileOutputSchema>;
