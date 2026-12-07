import type { SqliteStoreLike } from '../row-normalizer.js';
import {
  AssetsMcpServersRepository,
  AssetsMemoryBlocksRepository,
  AssetSyncLedgerRepository,
  AssetSyncSettingsRepository,
} from './assets.js';
import {
  ChannelMembersRepository,
  ChannelsRepository,
  MessagesRepository,
  RequirementCardsRepository,
  RoomAgentSessionsRepository,
} from './channels.js';
import { ChannelQueueRepository } from './channel-queue.js';
import { DiffReviewMarksRepository } from './diff-marks.js';
import { EventsLogRepository } from './events-log.js';
import { NativeSessionsIndexRepository } from './native-sessions.js';
import { PermissionRequestsRepository } from './permission-requests.js';
import {
  ExecutionPlansRepository,
  SubtaskRunsRepository,
  SubtasksRepository,
} from './plans.js';
import { ProcessRunsRepository } from './process-runs.js';
import { RosterAgentsRepository } from './roster-agents.js';
import { ScenarioProfilesRepository } from './scenarios.js';
import { SkillsIndexRepository } from './skills-index.js';
import { TurnFsSnapshotsRepository } from './turn-snapshots.js';
import { WorkspacesRepository } from './workspaces.js';
import { WorktreeSnapshotsRepository } from './worktree-snapshots.js';

export * from './events-log.js';
export * from './process-runs.js';
export * from './permission-requests.js';
export * from './workspaces.js';
export * from './roster-agents.js';
export * from './skills-index.js';
export * from './channels.js';
export * from './channel-queue.js';
export * from './plans.js';
export * from './turn-snapshots.js';
export * from './worktree-snapshots.js';
export * from './diff-marks.js';
export * from './native-sessions.js';
export * from './assets.js';
export * from './scenarios.js';

export interface SqliteRepositories {
  readonly eventsLog: EventsLogRepository;
  readonly processRuns: ProcessRunsRepository;
  readonly permissionRequests: PermissionRequestsRepository;
  readonly workspaces: WorkspacesRepository;
  readonly rosterAgents: RosterAgentsRepository;
  readonly skillsIndex: SkillsIndexRepository;
  readonly channels: ChannelsRepository;
  readonly channelQueue: ChannelQueueRepository;
  readonly channelMembers: ChannelMembersRepository;
  readonly messages: MessagesRepository;
  readonly roomAgentSessions: RoomAgentSessionsRepository;
  readonly requirementCards: RequirementCardsRepository;
  readonly executionPlans: ExecutionPlansRepository;
  readonly subtasks: SubtasksRepository;
  readonly subtaskRuns: SubtaskRunsRepository;
  readonly turnSnapshots: TurnFsSnapshotsRepository;
  readonly worktreeSnapshots: WorktreeSnapshotsRepository;
  readonly diffMarks: DiffReviewMarksRepository;
  readonly nativeSessions: NativeSessionsIndexRepository;
  readonly assetsMcpServers: AssetsMcpServersRepository;
  readonly assetsMemoryBlocks: AssetsMemoryBlocksRepository;
  readonly assetSyncLedger: AssetSyncLedgerRepository;
  readonly assetSyncSettings: AssetSyncSettingsRepository;
  readonly scenarioProfiles: ScenarioProfilesRepository;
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
    channelQueue: new ChannelQueueRepository(store),
    channelMembers: new ChannelMembersRepository(store),
    messages: new MessagesRepository(store),
    roomAgentSessions: new RoomAgentSessionsRepository(store),
    requirementCards: new RequirementCardsRepository(store),
    executionPlans: new ExecutionPlansRepository(store),
    subtasks: new SubtasksRepository(store),
    subtaskRuns: new SubtaskRunsRepository(store),
    turnSnapshots: new TurnFsSnapshotsRepository(store),
    worktreeSnapshots: new WorktreeSnapshotsRepository(store),
    diffMarks: new DiffReviewMarksRepository(store),
    nativeSessions: new NativeSessionsIndexRepository(store),
    assetsMcpServers: new AssetsMcpServersRepository(store),
    assetsMemoryBlocks: new AssetsMemoryBlocksRepository(store),
    assetSyncLedger: new AssetSyncLedgerRepository(store),
    assetSyncSettings: new AssetSyncSettingsRepository(store),
    scenarioProfiles: new ScenarioProfilesRepository(store),
  };
}
