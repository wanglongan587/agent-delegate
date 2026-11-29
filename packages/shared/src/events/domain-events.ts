import { z } from 'zod/v4';
import { AgentMemoSchema, RosterAgentSchema, SkillSchema } from '../domain/agents.js';
import { EntityIdSchema } from '../domain/primitives.js';
import { WorkspaceMemorySchema, WorkspaceSchema } from '../domain/workspace.js';

export const M3_DOMAIN_EVENT_TYPES = [
  'workspace.created',
  'workspace.updated',
  'workspace.deleted',
  'workspace.memory_updated',
  'roster_agent.created',
  'roster_agent.updated',
  'roster_agent.deleted',
  'roster_agent.memo_updated',
  'skill.created',
  'skill.updated',
  'skill.deleted',
  'skill.imported',
  'presets.initialized',
] as const;
export const M3DomainEventTypeSchema = z.enum(M3_DOMAIN_EVENT_TYPES);
export type M3DomainEventType = z.infer<typeof M3DomainEventTypeSchema>;

export const WORKSPACE_MEMORY_UPDATED_ACTIONS = [
  'updated',
  'synced_from_repo',
  'synced_to_repo',
] as const;
export const WorkspaceMemoryUpdatedActionSchema = z.enum(WORKSPACE_MEMORY_UPDATED_ACTIONS);
export type WorkspaceMemoryUpdatedAction = z.infer<typeof WorkspaceMemoryUpdatedActionSchema>;

export const WorkspaceCreatedPayloadSchema = z.object({ workspace: WorkspaceSchema });
export type WorkspaceCreatedPayload = z.infer<typeof WorkspaceCreatedPayloadSchema>;

export const WorkspaceUpdatedPayloadSchema = z.object({ workspace: WorkspaceSchema });
export type WorkspaceUpdatedPayload = z.infer<typeof WorkspaceUpdatedPayloadSchema>;

export const WorkspaceDeletedPayloadSchema = z.object({ workspaceId: EntityIdSchema });
export type WorkspaceDeletedPayload = z.infer<typeof WorkspaceDeletedPayloadSchema>;

export const WorkspaceMemoryUpdatedPayloadSchema = z.object({
  memory: WorkspaceMemorySchema,
  action: WorkspaceMemoryUpdatedActionSchema,
});
export type WorkspaceMemoryUpdatedPayload = z.infer<typeof WorkspaceMemoryUpdatedPayloadSchema>;

export const RosterAgentCreatedPayloadSchema = z.object({ agent: RosterAgentSchema });
export type RosterAgentCreatedPayload = z.infer<typeof RosterAgentCreatedPayloadSchema>;

export const RosterAgentUpdatedPayloadSchema = z.object({ agent: RosterAgentSchema });
export type RosterAgentUpdatedPayload = z.infer<typeof RosterAgentUpdatedPayloadSchema>;

export const RosterAgentDeletedPayloadSchema = z.object({ rosterAgentId: EntityIdSchema });
export type RosterAgentDeletedPayload = z.infer<typeof RosterAgentDeletedPayloadSchema>;

export const RosterAgentMemoUpdatedPayloadSchema = z.object({ memo: AgentMemoSchema });
export type RosterAgentMemoUpdatedPayload = z.infer<typeof RosterAgentMemoUpdatedPayloadSchema>;

export const SkillCreatedPayloadSchema = z.object({ skill: SkillSchema });
export type SkillCreatedPayload = z.infer<typeof SkillCreatedPayloadSchema>;

export const SkillUpdatedPayloadSchema = z.object({ skill: SkillSchema });
export type SkillUpdatedPayload = z.infer<typeof SkillUpdatedPayloadSchema>;

export const SkillDeletedPayloadSchema = z.object({ skillId: EntityIdSchema });
export type SkillDeletedPayload = z.infer<typeof SkillDeletedPayloadSchema>;

export const SkillImportedPayloadSchema = z.object({ skill: SkillSchema });
export type SkillImportedPayload = z.infer<typeof SkillImportedPayloadSchema>;

export const PresetsInitializedPayloadSchema = z.object({
  createdSkillIds: z.array(EntityIdSchema),
  createdAgentIds: z.array(EntityIdSchema),
  updatedAgentIds: z.array(EntityIdSchema),
});
export type PresetsInitializedPayload = z.infer<typeof PresetsInitializedPayloadSchema>;

export const M3DomainEventSchema = z.discriminatedUnion('event_type', [
  z.object({ event_type: z.literal('workspace.created'), payload: WorkspaceCreatedPayloadSchema }),
  z.object({ event_type: z.literal('workspace.updated'), payload: WorkspaceUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('workspace.deleted'), payload: WorkspaceDeletedPayloadSchema }),
  z.object({
    event_type: z.literal('workspace.memory_updated'),
    payload: WorkspaceMemoryUpdatedPayloadSchema,
  }),
  z.object({ event_type: z.literal('roster_agent.created'), payload: RosterAgentCreatedPayloadSchema }),
  z.object({ event_type: z.literal('roster_agent.updated'), payload: RosterAgentUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('roster_agent.deleted'), payload: RosterAgentDeletedPayloadSchema }),
  z.object({
    event_type: z.literal('roster_agent.memo_updated'),
    payload: RosterAgentMemoUpdatedPayloadSchema,
  }),
  z.object({ event_type: z.literal('skill.created'), payload: SkillCreatedPayloadSchema }),
  z.object({ event_type: z.literal('skill.updated'), payload: SkillUpdatedPayloadSchema }),
  z.object({ event_type: z.literal('skill.deleted'), payload: SkillDeletedPayloadSchema }),
  z.object({ event_type: z.literal('skill.imported'), payload: SkillImportedPayloadSchema }),
  z.object({ event_type: z.literal('presets.initialized'), payload: PresetsInitializedPayloadSchema }),
]);
export type M3DomainEvent = z.infer<typeof M3DomainEventSchema>;
