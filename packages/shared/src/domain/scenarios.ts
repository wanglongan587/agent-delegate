import { z } from 'zod/v4';
import {
  AgentDomainSchema,
  IsolationModeSchema,
  ReasoningEffortSchema,
} from './enums.js';
import { EntityIdSchema, IsoDateTimeSchema, NonEmptyStringSchema } from './primitives.js';

export const ScenarioValidationLimits = {
  MAX_MEMORY_BLOCK_IDS: 32,
  MAX_MCP_MOUNTS: 24,
  MAX_ROLE_SKILL_GRANTS: 32,
} as const;

export const ScenarioMcpMountSchema = z.object({
  mcpServerId: EntityIdSchema,
  name: NonEmptyStringSchema,
  enabledTools: z.array(NonEmptyStringSchema).default([]),
  allowedToolsMode: z.enum(['all', 'allowlist']).optional(),
});
export type ScenarioMcpMount = z.infer<typeof ScenarioMcpMountSchema>;

export const ScenarioRoleSkillGrantSchema = z.object({
  roleId: z.union([EntityIdSchema, z.literal('ALL')]),
  skillIds: z.array(EntityIdSchema).default([]),
});
export type ScenarioRoleSkillGrant = z.infer<typeof ScenarioRoleSkillGrantSchema>;

export const ScenarioProfileSchema = z.object({
  id: EntityIdSchema,
  name: NonEmptyStringSchema,
  description: z.string().default(''),
  workspaceId: EntityIdSchema.nullable(),
  preferredDomain: AgentDomainSchema.nullable(),
  defaultRoleId: EntityIdSchema.nullable(),
  memoryBlockIds: z
    .array(EntityIdSchema)
    .max(ScenarioValidationLimits.MAX_MEMORY_BLOCK_IDS)
    .default([]),
  mcpMounts: z
    .array(ScenarioMcpMountSchema)
    .max(ScenarioValidationLimits.MAX_MCP_MOUNTS)
    .default([]),
  roleSkillGrants: z
    .array(ScenarioRoleSkillGrantSchema)
    .max(ScenarioValidationLimits.MAX_ROLE_SKILL_GRANTS)
    .default([]),
  isolationMode: IsolationModeSchema.default('worktree'),
  modelOverride: NonEmptyStringSchema.nullable(),
  effortOverride: ReasoningEffortSchema.nullable(),
  autoApprovePlans: z.boolean().default(false),
  isBuiltin: z.boolean().default(false),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type ScenarioProfile = z.infer<typeof ScenarioProfileSchema>;
