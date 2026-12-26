import { z } from 'zod/v4';
import {
  AdapterIdSchema,
  AgentDomainSchema,
  AgentStanceSchema,
  DEFAULT_TRUST_MODE,
  ReasoningEffortSchema,
  RoleExecutionTargetSchema,
  RolePermissionModeSchema,
  SkillSourceSchema,
  TrustModeSchema,
} from './enums.js';
import {
  EntityIdSchema,
  IsoDateTimeSchema,
  NonEmptyStringSchema,
  SafeCliSessionIdSchema,
} from './primitives.js';

/** External MCP server reference mounted onto a RosterAgent sandbox. */
export const StreamableHttpMcpServerRefSchema = z.object({
  id: EntityIdSchema,
  transport: z.literal('streamable_http'),
  url: z.url({ protocol: /^https?$/ }),
  headers: z.record(z.string(), z.string()).optional(),
});

export const StdioMcpServerRefSchema = z.object({
  id: EntityIdSchema,
  transport: z.literal('stdio'),
  command: NonEmptyStringSchema,
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
});

export const McpServerRefSchema = z.discriminatedUnion('transport', [
  StreamableHttpMcpServerRefSchema,
  StdioMcpServerRefSchema,
]);
export type McpServerRef = z.infer<typeof McpServerRefSchema>;

/**
 * RosterAgent — reusable named agent member in the global roster.
 */
export const RosterAgentSchema = z.object({
  id: EntityIdSchema,
  displayName: NonEmptyStringSchema,
  avatar: NonEmptyStringSchema.nullable(),
  monogram: z.string().max(4).nullable().default(null),
  domain: AgentDomainSchema.default('engineering'),
  canDelegate: z.boolean().default(true),
  specialtySummary: z.string().max(1000).default(''),
  permissionMode: RolePermissionModeSchema.optional(),
  executionTarget: RoleExecutionTargetSchema.optional(),
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable(),
  reasoningEffort: ReasoningEffortSchema.nullable().default(null),
  personaPrompt: z.string().default(''),
  skillIds: z.array(EntityIdSchema).default([]),
  mcpRefs: z.array(McpServerRefSchema).default([]),
  defaultTrustMode: TrustModeSchema.default(DEFAULT_TRUST_MODE),
  defaultStance: AgentStanceSchema.optional(),
  memoPath: NonEmptyStringSchema.nullable(),
  isBuiltinPreset: z.boolean().default(false),
  enabled: z.boolean().default(true),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type RosterAgent = z.infer<typeof RosterAgentSchema>;

/**
 * EphemeralAgentSpec — inline specification defined on-demand by a Planner for a single ExecutionPlan.
 */
export const EphemeralAgentSpecSchema = z.object({
  displayName: NonEmptyStringSchema,
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable().optional(),
  personaPrompt: NonEmptyStringSchema,
  skillIds: z.array(EntityIdSchema).default([]),
});
export type EphemeralAgentSpec = z.infer<typeof EphemeralAgentSpecSchema>;

/**
 * EphemeralAgent — plan-scoped runtime instance destroyed when its ExecutionPlan concludes.
 */
export const EphemeralAgentSchema = EphemeralAgentSpecSchema.extend({
  id: EntityIdSchema,
  planId: EntityIdSchema,
  subtaskId: EntityIdSchema,
  createdAt: IsoDateTimeSchema,
});
export type EphemeralAgent = z.infer<typeof EphemeralAgentSchema>;

/**
 * Skill — vendor-agnostic SKILL.md methodology and behavioral guideline unit.
 */
export const SkillSchema = z.object({
  id: EntityIdSchema,
  name: NonEmptyStringSchema,
  description: z.string().default(''),
  skillMdPath: NonEmptyStringSchema,
  source: SkillSourceSchema,
  originPath: NonEmptyStringSchema.nullable(),
  hasTemplates: z.boolean().default(false),
  enabled: z.boolean().optional(),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type Skill = z.infer<typeof SkillSchema>;

/**
 * AgentMemo — user-visible plain-text Markdown preference and relationship card for a RosterAgent.
 */
export const AgentMemoSchema = z.object({
  rosterAgentId: EntityIdSchema,
  filePath: NonEmptyStringSchema,
  contentMarkdown: z.string(),
  updatedAt: IsoDateTimeSchema,
});
export type AgentMemo = z.infer<typeof AgentMemoSchema>;

/**
 * Planner — lead orchestrating role bound to a PlannerChannel with exclusive Planner MCP tool access.
 */
export const PlannerSchema = z.object({
  rosterAgentId: EntityIdSchema,
  workspaceId: EntityIdSchema,
  plannerChannelId: EntityIdSchema,
  displayName: NonEmptyStringSchema,
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable(),
  cliSessionId: SafeCliSessionIdSchema.nullable(),
  sandboxPath: NonEmptyStringSchema.nullable(),
  activePlanId: EntityIdSchema.nullable(),
});
export type Planner = z.infer<typeof PlannerSchema>;
