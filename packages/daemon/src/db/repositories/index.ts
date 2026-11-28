import type { SqliteStoreLike } from '../row-normalizer.js';
import {
  ChannelMembersRepository,
  ChannelsRepository,
  MessagesRepository,
  RequirementCardsRepository,
  RoomAgentSessionsRepository,
} from './channels.js';
import { EventsLogRepository } from './events-log.js';
import { PermissionRequestsRepository } from './permission-requests.js';
import {
  ExecutionPlansRepository,
  SubtaskRunsRepository,
  SubtasksRepository,
} from './plans.js';
import { ProcessRunsRepository } from './process-runs.js';
import { RosterAgentsRepository } from './roster-agents.js';
import { SkillsIndexRepository } from './skills-index.js';
import { WorkspacesRepository } from './workspaces.js';

export * from './events-log.js';
export * from './process-runs.js';
export * from './permission-requests.js';
export * from './workspaces.js';
export * from './roster-agents.js';
export * from './skills-index.js';
export * from './channels.js';
export * from './plans.js';

export interface SqliteRepositories {
  readonly eventsLog: EventsLogRepository;
  readonly processRuns: ProcessRunsRepository;
  readonly permissionRequests: PermissionRequestsRepository;
  readonly workspaces: WorkspacesRepository;
  readonly rosterAgents: RosterAgentsRepository;
  readonly skillsIndex: SkillsIndexRepository;
  readonly channels: ChannelsRepository;
  readonly channelMembers: ChannelMembersRepository;
  readonly messages: MessagesRepository;
  readonly roomAgentSessions: RoomAgentSessionsRepository;
  readonly requirementCards: RequirementCardsRepository;
  readonly executionPlans: ExecutionPlansRepository;
  readonly subtasks: SubtasksRepository;
  readonly subtaskRuns: SubtaskRunsRepository;
}

export function createRepositories(store: SqliteStoreLike): SqliteRepositories {
  return {
    eventsLog: new EventsLogRepository(store),
    processRuns: new ProcessRunsRepository(store),
    permissionRequests: new PermissionRequestsRepository(store),
    workspaces: new WorkspacesRepository(store),
    rosterAgents: new RosterAgentsRepository(store),
    skillsIndex: new SkillsIndexRepository(store),
    channels: new ChannelsRepository(store),
    channelMembers: new ChannelMembersRepository(store),
    messages: new MessagesRepository(store),
    roomAgentSessions: new RoomAgentSessionsRepository(store),
    requirementCards: new RequirementCardsRepository(store),
    executionPlans: new ExecutionPlansRepository(store),
    subtasks: new SubtasksRepository(store),
    subtaskRuns: new SubtaskRunsRepository(store),
  };
}
