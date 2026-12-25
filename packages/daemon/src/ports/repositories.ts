import type {
  EventEnvelope,
  ProcessRunRecord,
  RosterAgent,
  Skill,
  Workspace,
} from '@agent-delegate/contracts';

export interface WorkspacesRepositoryPort {
  findById(id: string): Workspace | null;
}

export interface RosterAgentsRepositoryPort {
  findById(id: string): RosterAgent | null;
}

export interface SkillsIndexRepositoryPort {
  findById(id: string): Skill | null;
}

export interface ProcessRunsRepositoryPort {
  findById(id: string): ProcessRunRecord | null;
}

export interface ListEventsByRunIdResultPort {
  readonly events: readonly EventEnvelope[];
  readonly truncated: boolean;
}

export interface EventsLogRepositoryPort {
  listByRunId(runId: string): ListEventsByRunIdResultPort;
}
