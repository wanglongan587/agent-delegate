import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  type PermissionDecision,
  PermissionDecisionSchema,
  PermissionRequestStatusSchema,
  ToolCategorySchema,
} from '../domain/enums.js';
import {
  type PermissionRequest,
  validatePermissionStateConsistency,
} from '../domain/permissions.js';
import {
  IsoTimestampSchema,
  NonEmptyStringSchema,
  SafeSessionIdSchema,
} from '../domain/primitives.js';

export function permissionDecisionToStatus(decision: PermissionDecision): 'approved' | 'denied' {
  return decision === 'deny' ? 'denied' : 'approved';
}

/**
 * REST API DTO returned by `GET /api/permissions` (distinct from domain `PermissionRequest`).
 */
export const PermissionRequestRecordSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    runId: NonEmptyStringSchema,
    sessionId: SafeSessionIdSchema,
    adapterId: AdapterIdSchema.optional(),
    workspaceId: NonEmptyStringSchema.nullable().optional(),
    channelId: NonEmptyStringSchema.nullable().optional(),
    subtaskId: NonEmptyStringSchema.nullable().optional(),
    agentId: NonEmptyStringSchema.nullable().optional(),
    toolName: NonEmptyStringSchema,
    category: ToolCategorySchema,
    description: NonEmptyStringSchema,
    targetPaths: z.array(NonEmptyStringSchema).optional(),
    command: z.string().nullable().optional(),
    status: PermissionRequestStatusSchema,
    decision: PermissionDecisionSchema.nullable(),
    reason: z.string().nullable().optional(),
    createdAt: IsoTimestampSchema,
    resolvedAt: IsoTimestampSchema.nullable(),
  })
  .superRefine(validatePermissionStateConsistency);
export type PermissionRequestRecord = z.infer<typeof PermissionRequestRecordSchema>;

export const ListPermissionsQuerySchema = z.object({
  status: PermissionRequestStatusSchema.optional(),
  runId: NonEmptyStringSchema.optional(),
  sessionId: SafeSessionIdSchema.optional(),
});
export type ListPermissionsQuery = z.infer<typeof ListPermissionsQuerySchema>;

/** `GET /api/permissions` -> `200` response body. */
export const ListPermissionsResponseSchema = z.object({
  requests: z.array(PermissionRequestRecordSchema),
});
export type ListPermissionsResponse = z.infer<typeof ListPermissionsResponseSchema>;

/** `POST /api/permissions/:requestId/resolve` request body. */
export const ResolvePermissionRequestSchema = z.object({
  decision: PermissionDecisionSchema,
  reason: z.string().optional(),
});
export type ResolvePermissionRequest = z.infer<typeof ResolvePermissionRequestSchema>;

/** `POST /api/permissions/:requestId/resolve` -> `200` response body. */
export const ResolvePermissionResponseSchema = z
  .object({
    requestId: NonEmptyStringSchema,
    decision: PermissionDecisionSchema,
    status: PermissionRequestStatusSchema,
  })
  .superRefine((res, ctx) => {
    const expected = permissionDecisionToStatus(res.decision);
    if (res.status !== expected) {
      ctx.addIssue({
        code: 'custom',
        path: ['status'],
        message: `status must be "${expected}" when decision is "${res.decision}".`,
      });
    }
  });
export type ResolvePermissionResponse = z.infer<typeof ResolvePermissionResponseSchema>;

export function toPermissionRequestRecord(entity: PermissionRequest): PermissionRequestRecord {
  return {
    requestId: entity.id,
    runId: entity.runId,
    sessionId: entity.sessionId,
    adapterId: entity.adapterId,
    workspaceId: entity.workspaceId,
    channelId: entity.channelId,
    subtaskId: entity.subtaskId,
    agentId: entity.agentId,
    toolName: entity.toolName,
    category: entity.category,
    description: entity.description,
    targetPaths: entity.targetPaths,
    command: entity.command ?? undefined,
    status: entity.status,
    decision: entity.decision,
    reason: entity.resolutionReason,
    createdAt: entity.createdAt,
    resolvedAt: entity.resolvedAt,
  };
}
