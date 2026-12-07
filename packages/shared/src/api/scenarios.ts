import { z } from 'zod/v4';
import { RosterAgentSchema } from '../domain/agents.js';
import { AgentDomainSchema, IsolationModeSchema, ReasoningEffortSchema } from '../domain/enums.js';
import { EntityIdSchema, NonEmptyStringSchema } from '../domain/primitives.js';
import {
  ScenarioMcpMountSchema,
  ScenarioProfileSchema,
  ScenarioRoleSkillGrantSchema,
  ScenarioValidationLimits,
} from '../domain/scenarios.js';

export const ListScenariosQuerySchema = z.object({
  workspaceId: EntityIdSchema.optional(),
});
export type ListScenariosQuery = z.infer<typeof ListScenariosQuerySchema>;

export const ListScenariosResponseSchema = z.object({
  scenarios: z.array(ScenarioProfileSchema),
});
export type ListScenariosResponse = z.infer<typeof ListScenariosResponseSchema>;

export const CreateScenarioRequestSchema = z.object({
  name: NonEmptyStringSchema,
  description: z.string().default(''),
  workspaceId: EntityIdSchema.nullable().optional(),
  preferredDomain: AgentDomainSchema.nullable().optional(),
  defaultRoleId: EntityIdSchema.nullable().optional(),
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
  modelOverride: NonEmptyStringSchema.nullable().optional(),
  effortOverride: ReasoningEffortSchema.nullable().optional(),
  autoApprovePlans: z.boolean().default(false),
});
export type CreateScenarioRequest = z.infer<typeof CreateScenarioRequestSchema>;
export type CreateScenarioRequestInput = z.input<typeof CreateScenarioRequestSchema>;

export const UpdateScenarioRequestSchema = z
  .object({
    name: NonEmptyStringSchema.optional(),
    description: z.string().optional(),
    workspaceId: EntityIdSchema.nullable().optional(),
    preferredDomain: AgentDomainSchema.nullable().optional(),
    defaultRoleId: EntityIdSchema.nullable().optional(),
    memoryBlockIds: z
      .array(EntityIdSchema)
      .max(ScenarioValidationLimits.MAX_MEMORY_BLOCK_IDS)
      .optional(),
    mcpMounts: z
      .array(ScenarioMcpMountSchema)
      .max(ScenarioValidationLimits.MAX_MCP_MOUNTS)
      .optional(),
    roleSkillGrants: z
      .array(ScenarioRoleSkillGrantSchema)
      .max(ScenarioValidationLimits.MAX_ROLE_SKILL_GRANTS)
      .optional(),
    isolationMode: IsolationModeSchema.optional(),
    modelOverride: NonEmptyStringSchema.nullable().optional(),
    effortOverride: ReasoningEffortSchema.nullable().optional(),
    autoApprovePlans: z.boolean().optional(),
  })
  .strict()
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), {
    message: 'At least one field must be provided to update a ScenarioProfile.',
  });
export type UpdateScenarioRequest = z.infer<typeof UpdateScenarioRequestSchema>;

export const ScenarioResponseSchema = z.object({
  scenario: ScenarioProfileSchema,
});
export type ScenarioResponse = z.infer<typeof ScenarioResponseSchema>;

export const DeleteScenarioResponseSchema = z.object({
  deletedId: EntityIdSchema,
});
export type DeleteScenarioResponse = z.infer<typeof DeleteScenarioResponseSchema>;

export const PromoteSkillRequestSchema = z.object({
  roleId: EntityIdSchema,
  skillId: EntityIdSchema,
  alsoAddToScenario: z.boolean().default(true),
});
export type PromoteSkillRequest = z.infer<typeof PromoteSkillRequestSchema>;
export type PromoteSkillRequestInput = z.input<typeof PromoteSkillRequestSchema>;

export const PromoteSkillResponseSchema = z.object({
  role: RosterAgentSchema,
  scenario: ScenarioProfileSchema.nullable(),
});
export type PromoteSkillResponse = z.infer<typeof PromoteSkillResponseSchema>;
