import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  type PermissionDecision,
  PermissionDecisionSchema,
  type PermissionRequestStatus,
  PermissionRequestStatusSchema,
  ToolCategorySchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  SafeSessionIdSchema,
} from './primitives.js';

export function validatePermissionStateConsistency(
  req: {
    status: PermissionRequestStatus;
    decision: PermissionDecision | null;
    resolvedAt: string | null;
  },
  ctx: z.RefinementCtx,
): void {
  if (req.status === 'pending') {
    if (req.decision !== null || req.resolvedAt !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: 'Pending PermissionRequest must have decision === null and resolvedAt === null.',
      });
    }
  } else if (req.status === 'approved') {
    if (req.decision !== 'allow_once' && req.decision !== 'allow_session') {
      ctx.addIssue({
        code: 'custom',
        path: ['decision'],
        message: 'Approved PermissionRequest must have decision "allow_once" or "allow_session".',
      });
    }
    if (req.resolvedAt === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['resolvedAt'],
        message: 'Approved PermissionRequest must have a non-null resolvedAt timestamp.',
      });
    }
  } else if (req.status === 'denied') {
    if (req.decision !== 'deny' || req.resolvedAt === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['decision'],
        message: 'Denied PermissionRequest must have decision === "deny" and non-null resolvedAt.',
      });
    }
  } else if (req.status === 'expired') {
    if (req.decision !== null || req.resolvedAt === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: 'Expired PermissionRequest must have decision === null and non-null resolvedAt.',
      });
    }
  }
}

/**
 * PermissionRequest — interactive suspension voucher persisted in `permission_requests`.
 */
export const PermissionRequestSchema = z
  .object({
    id: EntityIdSchema,
    runId: EntityIdSchema,
    sessionId: SafeSessionIdSchema,
    processRunId: EntityIdSchema.nullable(),
    workspaceId: EntityIdSchema.nullable(),
    channelId: EntityIdSchema.nullable(),
    subtaskId: EntityIdSchema.nullable(),
    agentId: EntityIdSchema.nullable(),
    adapterId: AdapterIdSchema,
    toolName: NonEmptyStringSchema,
    category: ToolCategorySchema,
    description: NonEmptyStringSchema,
    targetPaths: z.array(NonEmptyStringSchema).default([]),
    command: z.string().nullable(),
    rawInput: z.unknown().optional(),
    status: PermissionRequestStatusSchema.default('pending'),
    decision: PermissionDecisionSchema.nullable().default(null),
    resolutionReason: z.string().nullable().default(null),
    createdAt: IsoDateTimeSchema,
    resolvedAt: IsoDateTimeSchema.nullable().default(null),
  })
  .superRefine(validatePermissionStateConsistency);
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;
