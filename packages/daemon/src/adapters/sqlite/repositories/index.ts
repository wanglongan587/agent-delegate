import type { SqliteStoreLike } from '../row-normalizer.js';
import { ChannelMembersRepository, ChannelsRepository } from './channels.js';
import { MessagesRepository, RoomAgentSessionsRepository } from './messages.js';
import { ChannelQueueRepository } from './channel-queue.js';
import { DeliberateDecisionsRepository } from './deliberate-decisions.js';
import { DiffReviewMarksRepository } from './diff-marks.js';
import { EventsLogRepository } from './events-log.js';
import { PermissionRequestsRepository } from './permission-requests.js';
import { PlanHunkDecisionsRepository } from './plan-hunk-decisions.js';
import { ExecutionPlansRepository, SubtaskRunsRepository, SubtasksRepository } from './plans.js';
import { ProcessRunsRepository } from './process-runs.js';
import { PrototypeTournamentsRepository } from './spec-tournament.js';
import { RequirementCardsRepository } from './requirement-cards.js';
import { RosterAgentsRepository } from './roster-agents.js';
import { SkillsIndexRepository } from './skills-index.js';
import { TurnFsSnapshotsRepository } from './turn-snapshots.js';
import { TaskRoutingGroupsRepository } from './routing-groups.js';
import { WorkspacesRepository } from './workspaces.js';
import { WorkspaceLessonsRepository } from './workspace-lessons.js';
import { WorktreeSnapshotsRepository } from './worktree-snapshots.js';

export * from './events-log.js';
export * from './process-runs.js';
export * from './requirement-cards.js';
export * from './permission-requests.js';
export * from './workspaces.js';
export * from './workspace-lessons.js';
export * from './roster-agents.js';
export * from './skills-index.js';
export * from './channels.js';
export * from './messages.js';
export * from './channel-queue.js';
export * from './plans.js';
export * from './plan-hunk-decisions.js';
export * from './deliberate-decisions.js';
export * from './spec-tournament.js';
export * from './turn-snapshots.js';
export * from './worktree-snapshots.js';
export * from './diff-marks.js';
export * from './routing-groups.js';

export interface SqliteRepositories {
  readonly eventsLog: EventsLogRepository;
  readonly processRuns: ProcessRunsRepository;
  readonly requirementCards: RequirementCardsRepository;
  readonly permissionRequests: PermissionRequestsRepository;
  readonly workspaces: WorkspacesRepository;
  readonly rosterAgents: RosterAgentsRepository;
  readonly skillsIndex: SkillsIndexRepository;
  readonly channels: ChannelsRepository;
  readonly channelQueue: ChannelQueueRepository;
  readonly channelMembers: ChannelMembersRepository;
  readonly messages: MessagesRepository;
  readonly roomAgentSessions: RoomAgentSessionsRepository;
  readonly executionPlans: ExecutionPlansRepository;
  readonly subtasks: SubtasksRepository;
  readonly subtaskRuns: SubtaskRunsRepository;
  readonly planHunkDecisions: PlanHunkDecisionsRepository;
  readonly deliberateDecisions: DeliberateDecisionsRepository;
  readonly prototypeTournaments: PrototypeTournamentsRepository;
  readonly turnSnapshots: TurnFsSnapshotsRepository;
  readonly worktreeSnapshots: WorktreeSnapshotsRepository;
  readonly diffMarks: DiffReviewMarksRepository;
  readonly routingGroups: TaskRoutingGroupsRepository;
  readonly workspaceLessons: WorkspaceLessonsRepository;
}

export function createRepositories(store: SqliteStoreLike): SqliteRepositories {
  return {
    eventsLog: new EventsLogRepository(store),
    processRuns: new ProcessRunsRepository(store),
    requirementCards: new RequirementCardsRepository(store),
    permissionRequests: new PermissionRequestsRepository(store),
    workspaces: new WorkspacesRepository(store),
    rosterAgents: new RosterAgentsRepository(store),
    skillsIndex: new SkillsIndexRepository(store),
    channels: new ChannelsRepository(store),
    channelQueue: new ChannelQueueRepository(store),
    channelMembers: new ChannelMembersRepository(store),
    messages: new MessagesRepository(store),
    roomAgentSessions: new RoomAgentSessionsRepository(store),
    executionPlans: new ExecutionPlansRepository(store),
    subtasks: new SubtasksRepository(store),
    subtaskRuns: new SubtaskRunsRepository(store),
    planHunkDecisions: new PlanHunkDecisionsRepository(store),
    deliberateDecisions: new DeliberateDecisionsRepository(store),
    prototypeTournaments: new PrototypeTournamentsRepository(store),
    turnSnapshots: new TurnFsSnapshotsRepository(store),
    worktreeSnapshots: new WorktreeSnapshotsRepository(store),
    diffMarks: new DiffReviewMarksRepository(store),
    routingGroups: new TaskRoutingGroupsRepository(store),
    workspaceLessons: new WorkspaceLessonsRepository(store),
  };
}
