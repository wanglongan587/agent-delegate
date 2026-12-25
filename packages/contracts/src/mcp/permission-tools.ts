import { z } from 'zod/v4';
import { NonEmptyStringSchema } from '../domain/primitives.js';

export const PERMISSION_MCP_TOOL_NAME = 'approve_tool' as const;

export const ApproveToolInputSchema = z.object({
  tool_name: NonEmptyStringSchema,
  input: z.record(z.string(), z.unknown()).optional().default({}),
  tool_use_id: NonEmptyStringSchema.optional(),
});
export type ApproveToolInput = z.infer<typeof ApproveToolInputSchema>;

export const ApproveToolMcpInputSchema = ApproveToolInputSchema;
export type ApproveToolMcpInput = ApproveToolInput;

/**
 * MCP-compatible object-rooted output schema for `approve_tool`, strictly enforcing
 * `behavior: 'allow' | 'deny'` branch fields while exposing `{ type: "object", properties: ... }`.
 */
export const ApproveToolOutputSchema = z
  .object({
    behavior: z.enum(['allow', 'deny']),
    decision: z.enum(['allow_once', 'allow_session', 'deny']).optional(),
    updatedInput: z.record(z.string(), z.unknown()).optional(),
    message: NonEmptyStringSchema.optional(),
  })
  .superRefine((out, ctx) => {
    if (out.behavior === 'allow') {
      if (out.decision === 'deny') {
        ctx.addIssue({
          code: 'custom',
          path: ['decision'],
          message: 'decision cannot be "deny" when behavior is "allow".',
        });
      }
      if (out.message !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['message'],
          message: 'message must not be set when behavior is "allow".',
        });
      }
    } else {
      if (out.decision !== undefined && out.decision !== 'deny') {
        ctx.addIssue({
          code: 'custom',
          path: ['decision'],
          message: 'decision must be "deny" (or omitted) when behavior is "deny".',
        });
      }
      if (out.message === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['message'],
          message: 'Non-empty message is required when behavior is "deny".',
        });
      }
      if (out.updatedInput !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['updatedInput'],
          message: 'updatedInput must not be set when behavior is "deny".',
        });
      }
    }
  });
export type ApproveToolOutput = z.infer<typeof ApproveToolOutputSchema>;

export type ApproveToolOutputVariant =
  | {
      behavior: 'allow';
      decision?: 'allow_once' | 'allow_session';
      updatedInput?: Record<string, unknown>;
    }
  | {
      behavior: 'deny';
      decision?: 'deny';
      message: string;
    };

export const ApproveToolMcpOutputSchema = ApproveToolOutputSchema;
export type ApproveToolMcpOutput = ApproveToolOutput;
