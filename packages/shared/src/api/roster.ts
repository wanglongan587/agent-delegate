import { z } from 'zod/v4';
import {
  AgentMemoSchema,
  McpServerRefSchema,
  RosterAgentSchema,
  SkillSchema,
} from '../domain/agents.js';
import {
  AdapterIdSchema,
  AgentDomainSchema,
  DEFAULT_TRUST_MODE,
  ReasoningEffortSchema,
  RoomModeSchema,
  TrustModeSchema,
} from '../domain/enums.js';
import {
  EntityIdSchema,
  MemoryMarkdownSchema,
  NonEmptyStringSchema,
  RepoRelativeAllowPathSchema,
  SafeSkillNameSchema,
} from '../domain/primitives.js';

export const CreateRosterAgentRequestSchema = z.object({
  displayName: NonEmptyStringSchema,
  avatar: NonEmptyStringSchema.nullable().optional(),
  monogram: z.string().max(4).nullable().optional(),
  domain: AgentDomainSchema.optional(),
  canDelegate: z.boolean().optional(),
  specialtySummary: z.string().default(''),
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable().optional(),
  reasoningEffort: ReasoningEffortSchema.nullable().optional(),
  personaPrompt: z.string().default(''),
  skillIds: z.array(EntityIdSchema).default([]),
  mcpRefs: z.array(McpServerRefSchema).default([]),
  defaultTrustMode: TrustModeSchema.default(DEFAULT_TRUST_MODE),
  enabled: z.boolean().default(true),
});
export type CreateRosterAgentRequest = z.infer<typeof CreateRosterAgentRequestSchema>;

export const UpdateRosterAgentRequestSchema = z
  .object({
    displayName: NonEmptyStringSchema.optional(),
    avatar: NonEmptyStringSchema.nullable().optional(),
    monogram: z.string().max(4).nullable().optional(),
    domain: AgentDomainSchema.optional(),
    canDelegate: z.boolean().optional(),
    specialtySummary: z.string().optional(),
    adapterId: AdapterIdSchema.optional(),
    model: NonEmptyStringSchema.nullable().optional(),
    reasoningEffort: ReasoningEffortSchema.nullable().optional(),
    personaPrompt: z.string().optional(),
    skillIds: z.array(EntityIdSchema).optional(),
    mcpRefs: z.array(McpServerRefSchema).optional(),
    defaultTrustMode: TrustModeSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), {
    message: 'At least one field must be provided to update a RosterAgent.',
  });
export type UpdateRosterAgentRequest = z.infer<typeof UpdateRosterAgentRequestSchema>;

export const ListRosterAgentsQuerySchema = z.object({
  enabledOnly: z
    .union([
      z.boolean(),
      z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'),
    ])
    .optional(),
  adapterId: AdapterIdSchema.optional(),
});
export type ListRosterAgentsQuery = z.infer<typeof ListRosterAgentsQuerySchema>;

export const RosterAgentResponseSchema = z.object({
  agent: RosterAgentSchema,
});
export type RosterAgentResponse = z.infer<typeof RosterAgentResponseSchema>;

export const ListRosterAgentsResponseSchema = z.object({
  agents: z.array(RosterAgentSchema),
});
export type ListRosterAgentsResponse = z.infer<typeof ListRosterAgentsResponseSchema>;

export const DeleteRosterAgentResponseSchema = z.object({
  id: EntityIdSchema,
  deleted: z.literal(true),
});
export type DeleteRosterAgentResponse = z.infer<typeof DeleteRosterAgentResponseSchema>;

export const AgentMemoResponseSchema = z.object({
  memo: AgentMemoSchema,
});
export type AgentMemoResponse = z.infer<typeof AgentMemoResponseSchema>;

export const UpdateAgentMemoRequestSchema = z.object({
  contentMarkdown: MemoryMarkdownSchema,
});
export type UpdateAgentMemoRequest = z.infer<typeof UpdateAgentMemoRequestSchema>;

export const SkillTemplateFileSchema = z.object({
  relativePath: RepoRelativeAllowPathSchema,
  content: z.string(),
});
export type SkillTemplateFile = z.infer<typeof SkillTemplateFileSchema>;

export const SkillDetailSchema = SkillSchema.extend({
  contentMarkdown: z.string(),
  templateFiles: z.array(RepoRelativeAllowPathSchema).default([]),
});
export type SkillDetail = z.infer<typeof SkillDetailSchema>;

export const SkillDetailResponseSchema = z.object({
  skill: SkillDetailSchema,
});
export type SkillDetailResponse = z.infer<typeof SkillDetailResponseSchema>;

export const SkillResponseSchema = z.object({
  skill: SkillSchema,
});
export type SkillResponse = z.infer<typeof SkillResponseSchema>;

export const ListSkillsResponseSchema = z.object({
  skills: z.array(SkillSchema),
});
export type ListSkillsResponse = z.infer<typeof ListSkillsResponseSchema>;

export const CreateSkillRequestSchema = z.object({
  name: SafeSkillNameSchema,
  description: z.string().default(''),
  contentMarkdown: NonEmptyStringSchema,
  templates: z.array(SkillTemplateFileSchema).default([]),
});
export type CreateSkillRequest = z.infer<typeof CreateSkillRequestSchema>;

export const UpdateSkillRequestSchema = z
  .object({
    name: SafeSkillNameSchema.optional(),
    description: z.string().optional(),
    contentMarkdown: NonEmptyStringSchema.optional(),
    templates: z.array(SkillTemplateFileSchema).optional(),
    enabled: z.boolean().optional(),
  })
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), {
    message: 'At least one field must be provided to update a Skill.',
  });
export type UpdateSkillRequest = z.infer<typeof UpdateSkillRequestSchema>;

export const DeleteSkillResponseSchema = z.object({
  id: EntityIdSchema,
  deleted: z.literal(true),
});
export type DeleteSkillResponse = z.infer<typeof DeleteSkillResponseSchema>;

export const ScanLocalSkillsRequestSchema = z
  .object({
    roots: z.array(NonEmptyStringSchema).optional(),
  })
  .optional();
export type ScanLocalSkillsRequest = z.infer<typeof ScanLocalSkillsRequestSchema>;

export const DiscoveredLocalSkillSchema = z.object({
  name: z.string(),
  safeNameCandidate: SafeSkillNameSchema.nullable(),
  description: z.string(),
  skillMdPath: NonEmptyStringSchema,
  sourceDir: NonEmptyStringSchema,
  rootLabel: NonEmptyStringSchema,
  hasTemplates: z.boolean(),
  alreadyImported: z.boolean(),
  conflictingSkillId: EntityIdSchema.nullable(),
  valid: z.boolean(),
  validationError: z.string().nullable(),
});
export type DiscoveredLocalSkill = z.infer<typeof DiscoveredLocalSkillSchema>;

export const ScanLocalSkillsResponseSchema = z.object({
  rootsScanned: z.array(NonEmptyStringSchema),
  candidates: z.array(DiscoveredLocalSkillSchema),
});
export type ScanLocalSkillsResponse = z.infer<typeof ScanLocalSkillsResponseSchema>;

export const ImportLocalSkillItemSchema = z.object({
  sourcePath: NonEmptyStringSchema,
  name: SafeSkillNameSchema.optional(),
  overwrite: z.boolean().default(false),
});
export type ImportLocalSkillItem = z.infer<typeof ImportLocalSkillItemSchema>;

export const ImportLocalSkillsRequestSchema = z.object({
  items: z.array(ImportLocalSkillItemSchema).min(1),
});
export type ImportLocalSkillsRequest = z.infer<typeof ImportLocalSkillsRequestSchema>;

export const ImportLocalSkillsResponseSchema = z.object({
  imported: z.array(SkillSchema),
});
export type ImportLocalSkillsResponse = z.infer<typeof ImportLocalSkillsResponseSchema>;

export const RoomTemplateRoleSlotSchema = z.object({
  roleKey: NonEmptyStringSchema,
  label: NonEmptyStringSchema,
  roleInRoom: NonEmptyStringSchema,
  specialtyHint: z.string(),
});
export type RoomTemplateRoleSlot = z.infer<typeof RoomTemplateRoleSlotSchema>;

export const RoomTemplateSchema = z.object({
  id: EntityIdSchema,
  title: NonEmptyStringSchema,
  description: NonEmptyStringSchema,
  roomMode: RoomModeSchema,
  scenarioPrompt: NonEmptyStringSchema,
  maxAutoTurns: z.number().int().safe().min(1).max(50),
  recommendedRoleSlots: z.array(RoomTemplateRoleSlotSchema),
});
export type RoomTemplate = z.infer<typeof RoomTemplateSchema>;

export const ListRoomTemplatesResponseSchema = z.object({
  templates: z.array(RoomTemplateSchema),
});
export type ListRoomTemplatesResponse = z.infer<typeof ListRoomTemplatesResponseSchema>;

export const InitPresetsRequestSchema = z
  .object({
    forceRefreshAdapters: z.boolean().default(false),
    rebindDisabledPresets: z.boolean().default(false),
  })
  .optional();
export type InitPresetsRequest = z.infer<typeof InitPresetsRequestSchema>;

export const InitPresetsResponseSchema = z.object({
  initialized: z.boolean(),
  createdSkillIds: z.array(EntityIdSchema),
  createdAgentIds: z.array(EntityIdSchema),
  updatedAgentIds: z.array(EntityIdSchema),
  skippedAgentIds: z.array(EntityIdSchema),
  skills: z.array(SkillSchema),
  agents: z.array(RosterAgentSchema),
  roomTemplates: z.array(RoomTemplateSchema),
});
export type InitPresetsResponse = z.infer<typeof InitPresetsResponseSchema>;
