import { z } from 'zod/v4';
import { RosterAgentSchema } from '../domain/agents.js';
import {
  AdapterIdSchema,
  ReasoningEffortSchema,
  RoleExecutionTargetSchema,
  RolePermissionModeSchema,
} from '../domain/enums.js';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from '../domain/primitives.js';
import {
  TaskRoutingClassifierConfigSchema,
  TaskRoutingGroupRevisionSchema,
  TaskRoutingGroupSchema,
  TaskRoutingReceiptSchema,
  TaskRoutingRuleSchema,
} from '../domain/routing.js';

const writeScope = {
  groupId: EntityIdSchema.optional(),
  create: z.boolean().optional(),
  expectedRevision: NonNegativeSafeIntSchema.optional(),
  expectedVersion: NonNegativeSafeIntSchema.optional(),
};

export const RoutingLibrarySchema = z.object({
  groups: z.array(TaskRoutingGroupSchema),
  defaultId: EntityIdSchema.nullable(),
  selectedId: EntityIdSchema.nullable(),
  version: NonNegativeSafeIntSchema,
  overrides: z.array(EntityIdSchema),
  affectedWorkspaceIds: z.array(EntityIdSchema),
});
export type RoutingLibrary = z.infer<typeof RoutingLibrarySchema>;

const chain = z
  .array(z.object({ adapterId: AdapterIdSchema, model: NonEmptyStringSchema.nullable() }))
  .min(1)
  .max(100);
const revisions = {
  expectedRevision: NonNegativeSafeIntSchema,
  expectedVersion: NonNegativeSafeIntSchema,
};
export const SaveRoutingTeamRequestSchema = z.object({
  ...writeScope,
  ...revisions,
  workspaceId: EntityIdSchema.nullable(),
  name: NonEmptyStringSchema,
  classifyWithSubscription: z.boolean().optional(),
  lead: chain,
  execute: chain,
  design: chain,
  review: chain,
  test: chain,
});
export type SaveRoutingTeamRequest = z.infer<typeof SaveRoutingTeamRequestSchema>;

export const RoutingSelectionRequestSchema = z.discriminatedUnion('action', [
  z.object({
    ...revisions,
    action: z.literal('select'),
    workspaceId: EntityIdSchema.nullable(),
    groupId: EntityIdSchema.nullable(),
  }),
  z
    .object({
      ...revisions,
      action: z.literal('override'),
      workspaceId: EntityIdSchema,
      ruleId: EntityIdSchema,
      targetRoleIds: z.array(EntityIdSchema).min(1).nullable().optional(),
      sources: chain.optional(),
    })
    .refine((x) => (x.sources === undefined) !== (x.targetRoleIds === undefined)),
]);
export type RoutingSelectionRequest = z.infer<typeof RoutingSelectionRequestSchema>;

export const ChannelTasksResponseSchema = z.object({
  queued: z
    .array(
      z.object({
        queueItemId: EntityIdSchema,
        title: z.string(),
        targetTaskId: PositiveSafeIntSchema.nullable(),
        legacyUnconfirmed: z.boolean(),
        version: PositiveSafeIntSchema,
        groupName: z.string().nullable(),
      }),
    )
    .optional(),
  corrections: z.array(
    z.object({ messageId: PositiveSafeIntSchema, targetTaskId: PositiveSafeIntSchema.nullable() }),
  ),
  tasks: z.array(
    z.object({
      taskId: PositiveSafeIntSchema,
      title: z.string(),
      groupId: EntityIdSchema,
      groupName: z.string(),
      revision: PositiveSafeIntSchema,
      version: PositiveSafeIntSchema,
    }),
  ),
});
export type ChannelTasksResponse = z.infer<typeof ChannelTasksResponseSchema>;
export const ChangeChannelTaskRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('retarget'),
    queueItemId: EntityIdSchema,
    targetTaskId: PositiveSafeIntSchema.nullable(),
    expectedVersion: PositiveSafeIntSchema,
    confirmReviewed: z.boolean().optional(),
  }),
  z.object({
    action: z.literal('switch'),
    taskId: PositiveSafeIntSchema,
    expectedVersion: PositiveSafeIntSchema,
  }),
  z.object({
    action: z.literal('correct'),
    taskId: PositiveSafeIntSchema,
    expectedVersion: PositiveSafeIntSchema,
    messageId: PositiveSafeIntSchema,
    targetTaskId: PositiveSafeIntSchema.nullable(),
  }),
]);
export type ChangeChannelTaskRequest = z.infer<typeof ChangeChannelTaskRequestSchema>;

export const ActiveRoutingGroupQuerySchema = z.object({
  workspaceId: EntityIdSchema.optional(),
});
export type ActiveRoutingGroupQuery = z.infer<typeof ActiveRoutingGroupQuerySchema>;

export const ActiveRoutingGroupResponseSchema = z.object({
  group: TaskRoutingGroupSchema,
  library: RoutingLibrarySchema.optional(),
  inheritedFromGlobal: z.boolean(),
  persisted: z.boolean().default(false),
});
export type ActiveRoutingGroupResponse = z.infer<typeof ActiveRoutingGroupResponseSchema>;

export const UpsertRoutingGroupRequestSchema = z.object({
  ...writeScope,
  workspaceId: EntityIdSchema.nullable().optional(),
  name: NonEmptyStringSchema,
  note: z.string().default(''),
  mainPlannerRoleId: EntityIdSchema,
  fallbackPlannerRoleIds: z.array(EntityIdSchema).default([]),
  classifierConfig: TaskRoutingClassifierConfigSchema.optional(),
  candidateRolePoolIds: z.array(EntityIdSchema).default([]),
  rules: z.array(TaskRoutingRuleSchema).default([]),
  summary: z.string().optional(),
});
export type UpsertRoutingGroupRequest = z.infer<typeof UpsertRoutingGroupRequestSchema>;
export type UpsertRoutingGroupRequestInput = z.input<typeof UpsertRoutingGroupRequestSchema>;

export const ProposedRoleDraftSchema = z.object({
  tempKey: EntityIdSchema,
  displayName: NonEmptyStringSchema,
  monogram: z.string().max(4).nullable().default(null),
  specialtySummary: z.string().max(1000).default(''),
  adapterId: AdapterIdSchema,
  model: NonEmptyStringSchema.nullable().default(null),
  reasoningEffort: ReasoningEffortSchema.nullable().default(null),
  permissionMode: RolePermissionModeSchema.default('workspace_write'),
  executionTarget: RoleExecutionTargetSchema.default('headless_cli'),
  personaPrompt: z.string().default(''),
  skillIds: z.array(EntityIdSchema).default([]),
});
export type ProposedRoleDraft = z.infer<typeof ProposedRoleDraftSchema>;

export const CompileNaturalLanguageRoutingRequestSchema = z.object({
  workspaceId: EntityIdSchema.nullable().optional(),
  instruction: NonEmptyStringSchema,
  importMagpieGroupId: NonEmptyStringSchema.optional(),
});
export type CompileNaturalLanguageRoutingRequest = z.infer<
  typeof CompileNaturalLanguageRoutingRequestSchema
>;

export const RoutingCompilationPreviewSchema = z.object({
  instruction: NonEmptyStringSchema,
  proposedName: NonEmptyStringSchema,
  proposedNote: z.string().default(''),
  proposedMainPlannerRoleId: EntityIdSchema,
  proposedCandidateRolePoolIds: z.array(EntityIdSchema).default([]),
  proposedRolesToCreate: z.array(ProposedRoleDraftSchema).default([]),
  proposedRules: z.array(TaskRoutingRuleSchema).default([]),
  diffSummary: z.array(z.string()).default([]),
  compilerTier: z.enum(['llm', 'heuristic', 'magpie_import']),
});
export type RoutingCompilationPreview = z.infer<typeof RoutingCompilationPreviewSchema>;

export const ApplyCompiledRoutingRequestSchema = z.object({
  ...writeScope,
  workspaceId: EntityIdSchema.nullable().optional(),
  summary: z.string().optional(),
  proposedName: NonEmptyStringSchema,
  proposedNote: z.string().default(''),
  proposedMainPlannerRoleId: EntityIdSchema,
  proposedCandidateRolePoolIds: z.array(EntityIdSchema).default([]),
  proposedRolesToCreate: z.array(ProposedRoleDraftSchema).default([]),
  proposedRules: z.array(TaskRoutingRuleSchema).default([]),
});
export type ApplyCompiledRoutingRequest = z.infer<typeof ApplyCompiledRoutingRequestSchema>;
export type ApplyCompiledRoutingRequestInput = z.input<typeof ApplyCompiledRoutingRequestSchema>;

export const ApplyCompiledRoutingResponseSchema = z.object({
  group: TaskRoutingGroupSchema,
  createdRoles: z.array(RosterAgentSchema),
  revision: TaskRoutingGroupRevisionSchema,
});
export type ApplyCompiledRoutingResponse = z.infer<typeof ApplyCompiledRoutingResponseSchema>;

const DryRunRoutingDraftGroupSchema = z.object({
  id: EntityIdSchema.optional(),
  name: NonEmptyStringSchema.optional(),
  note: z.string().optional(),
  mainPlannerRoleId: EntityIdSchema,
  fallbackPlannerRoleIds: z.array(EntityIdSchema).default([]),
  classifierConfig: TaskRoutingClassifierConfigSchema.optional(),
  candidateRolePoolIds: z.array(EntityIdSchema).default([]),
  rules: z.array(TaskRoutingRuleSchema).default([]),
});

export const DryRunRoutingRequestSchema = z.object({
  channelId: EntityIdSchema.optional(),
  explicitRoleId: EntityIdSchema.optional(),
  adapterOverride: AdapterIdSchema.optional(),
  modelOverride: NonEmptyStringSchema.optional(),
  effortOverride: ReasoningEffortSchema.optional(),
  workspaceId: EntityIdSchema.nullable().optional(),
  prompt: NonEmptyStringSchema,
  mentionedAgentIds: z.array(EntityIdSchema).default([]),
  hasImage: z.boolean().default(false),
  candidatePaths: z.array(z.string()).default([]),
  isSubtaskOrigin: z.boolean().default(false),
  draftGroup: DryRunRoutingDraftGroupSchema.optional(),
});
export type DryRunRoutingRequest = z.infer<typeof DryRunRoutingRequestSchema>;
export type DryRunRoutingRequestInput = z.input<typeof DryRunRoutingRequestSchema>;

export const DryRunRoutingResponseSchema = z.object({
  receipt: TaskRoutingReceiptSchema,
});
export type DryRunRoutingResponse = z.infer<typeof DryRunRoutingResponseSchema>;

export const ListRoutingGroupRevisionsResponseSchema = z.object({
  revisions: z.array(TaskRoutingGroupRevisionSchema),
});
export type ListRoutingGroupRevisionsResponse = z.infer<
  typeof ListRoutingGroupRevisionsResponseSchema
>;

export const RollbackRoutingGroupRequestSchema = z.object({
  expectedRevision: NonNegativeSafeIntSchema.optional(),
  targetRevision: PositiveSafeIntSchema,
});
export type RollbackRoutingGroupRequest = z.infer<typeof RollbackRoutingGroupRequestSchema>;

export const RollbackRoutingGroupResponseSchema = z.object({
  group: TaskRoutingGroupSchema,
  revision: TaskRoutingGroupRevisionSchema,
});
export type RollbackRoutingGroupResponse = z.infer<typeof RollbackRoutingGroupResponseSchema>;

export const ApplyRecommendedTeamRequestSchema = z.object({
  expectedRevision: NonNegativeSafeIntSchema.optional(),
  workspaceId: EntityIdSchema.nullable().optional(),
});
export type ApplyRecommendedTeamRequest = z.infer<typeof ApplyRecommendedTeamRequestSchema>;

export const ApplyRecommendedTeamResponseSchema = z.object({
  group: TaskRoutingGroupSchema,
  roles: z.array(RosterAgentSchema),
});
export type ApplyRecommendedTeamResponse = z.infer<typeof ApplyRecommendedTeamResponseSchema>;
