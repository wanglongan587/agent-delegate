import type { PlannerRouteInput, preparePlannerRouteImpl } from '../plans/plan-channel-hooks.js';
import type {
  AdapterId,
  Channel,
  GroupRoom,
  Message,
  MessageMetadata,
  PlannerChannel,
  ReasoningEffort,
  RosterAgent,
} from '@agent-delegate/contracts';
import type {
  ChannelMembersRepositoryPort as ChannelMembersRepository,
  ChannelsRepositoryPort as ChannelsRepository,
  MessagesRepositoryPort as MessagesRepository,
  RoomAgentSessionsRepositoryPort as RoomAgentSessionsRepository,
  RosterAgentsRepositoryPort as RosterAgentsRepository,
  SkillsIndexRepositoryPort as SkillsIndexRepository,
  WorkspacesRepositoryPort as WorkspacesRepository,
} from '../../ports/repositories.js';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { WorktreeManagerPort as WorktreeManager } from '../../ports/worktree.js';
import type { WorktreeSnapshotServicePort as WorktreeSnapshotService } from '../../ports/worktree.js';
import type { DriverRunService } from '../runs/index.js';
import type { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';
import type { DeltaEnvelopeRunner } from './delta-envelope.js';
import type { GroupRouter } from './group-router.js';

export interface GroupServiceOptions {
  readonly tasks?: import('../routing/channel-tasks.js').ChannelTasks;
  readonly withTransaction?: <T>(fn: () => T) => T;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly channelMembersRepo: ChannelMembersRepository;
  readonly messagesRepo: MessagesRepository;
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo?: SkillsIndexRepository;
  readonly eventBus: EventBus;
  readonly driverRunService: DriverRunService;
  readonly envelopeRunner: DeltaEnvelopeRunner;
  readonly router: GroupRouter;
  readonly worktreeManager?: WorktreeManager;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly channelAttachments?: Pick<
    ChannelAttachmentService,
    'resolveAttachments' | 'deleteChannelAttachments'
  >;
  readonly onEnsureDirectChannelWorktree?: (channel: PlannerChannel) => Promise<void>;
  readonly isStoreOpen?: () => boolean;
  readonly idGenerator?: () => string;
  readonly now?: () => string;
  readonly isPlannerCompatibleAdapter?: (adapterId: AdapterId) => boolean;
  readonly prepareLead?: (
    channel: PlannerChannel,
    patch: import('@agent-delegate/contracts').UpdatePlannerChannelRequest,
  ) => PlannerChannel['pendingLead'];
  readonly onLeadChanged?: (channel: PlannerChannel) => void;
  readonly preparePlannerRoute?: (
    input: PlannerRouteInput,
  ) => ReturnType<typeof preparePlannerRouteImpl>;
  readonly onPlannerMessage?: (input: {
    readonly preparedRoute?: Awaited<ReturnType<typeof preparePlannerRouteImpl>>;
    readonly channel: PlannerChannel;
    readonly message: Message;
    readonly triggerTurnLoop: boolean;
    readonly roleId?: string | null;
    readonly mentionedAgentIds?: readonly string[];
    readonly adapterOverride?: AdapterId | null;
    readonly modelOverride?: string | null;
    readonly effortOverride?: ReasoningEffort | null;
    readonly immediate?: boolean;
  }) => Promise<boolean> | boolean;
  readonly hasActiveRoutingGroup?: (workspaceId: string) => boolean;
  readonly onBeforeDeletePlannerChannel?: (channel: PlannerChannel) => Promise<void>;
  readonly onBeforeDeleteChannel?: (channel: Channel) => Promise<void> | void;
  readonly onChannelTurnIdle?: (channelId: string) => Promise<unknown> | void;
  readonly resolveAgentAvailability?: (agent: RosterAgent) => {
    readonly available: boolean;
    readonly reason?: string;
  };
}

export interface PostChannelMessageInternalOptions {
  readonly queueId?: string;
  readonly recordQueuedMessage?: (messageId: number) => void;
  readonly roleId?: string | null;
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly immediate?: boolean;
  readonly metadata?: Partial<MessageMetadata>;
}

export interface AbortChannelTurnResult {
  readonly channel: GroupRoom;
  readonly abortedRunIds: string[];
}
