import type {
  AdapterId,
  Channel,
  ChannelMember,
  ChannelType,
  DefaultResponderMode,
  IsolationMode,
  Message,
  MessageMetadata,
  MessageSenderType,
  ReasoningEffort,
  RequirementCard,
  RequirementClause,
  RoomAgentSession,
  RoomMode,
} from '@agent-delegate/contracts';

export type CreatePlannerChannelInputPort = {
  id: string;
  workspaceId: string;
  type: 'planner';
  title: string;
  plannerAgentId?: string | null;
  activePlanId?: string | null;
  pinned?: boolean;
  isolationMode?: IsolationMode;
  defaultRoleId?: string | null;
  sessionAdapterOverride?: AdapterId | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  createdAt?: string;
  updatedAt?: string;
};
export type CreateGroupRoomInputPort = {
  id: string;
  workspaceId: string;
  type: 'group';
  title: string;
  defaultResponderMode?: DefaultResponderMode;
  defaultResponderMemberId?: string | null;
  /** M5 ④（07 §7）：房间调性；不传则沿用 DB 默认 consensus。 */
  roomMode?: RoomMode;
  pinned?: boolean;
  isolationMode?: IsolationMode;
  defaultRoleId?: string | null;
  sessionAdapterOverride?: AdapterId | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  createdAt?: string;
  updatedAt?: string;
};
export type CreateChannelInputPort = CreatePlannerChannelInputPort | CreateGroupRoomInputPort;
export interface UpdateChannelInputPort {
  pendingLead?: import('@agent-delegate/contracts').PlannerChannel['pendingLead'];
  title?: string;
  plannerAgentId?: string | null;
  activePlanId?: string | null;
  defaultResponderMode?: DefaultResponderMode;
  defaultResponderMemberId?: string | null;
  /** M5 ④（07 §7）：房间调性；不传则沿用 DB 默认 consensus。 */
  roomMode?: RoomMode;
  pinned?: boolean;
  isolationMode?: IsolationMode;
  defaultRoleId?: string | null;
  sessionAdapterOverride?: AdapterId | null;
  sessionModelOverride?: string | null;
  sessionEffortOverride?: ReasoningEffort | null;
  autoApprovePlans?: boolean;
  updatedAt?: string;
}
export interface ChannelsRepositoryPort {
  create(input: CreateChannelInputPort): Channel;
  findById(id: string): Channel | null;
  listByWorkspace(workspaceId: string, type?: ChannelType): Channel[];
  update(id: string, patch: UpdateChannelInputPort): Channel | null;
  delete(id: string): boolean;
}
export interface AddChannelMemberInputPort {
  channelId: string;
  rosterAgentId: string;
  roleInRoom?: string | null;
  addedAt?: string;
}
export interface ChannelMembersRepositoryPort {
  add(input: AddChannelMemberInputPort): ChannelMember;
  find(channelId: string, rosterAgentId: string): ChannelMember | null;
  listByChannel(channelId: string): ChannelMember[];
  listByAgent(rosterAgentId: string): ChannelMember[];
  updateRole(
    channelId: string,
    rosterAgentId: string,
    roleInRoom: string | null,
  ): ChannelMember | null;
  remove(channelId: string, rosterAgentId: string): boolean;
}

export interface CreateMessageInputPort {
  channelId: string;
  senderType: MessageSenderType;
  senderAgentId?: string | null;
  content: string;
  metadata?: MessageMetadata;
  createdAt?: string;
}
export interface MessagesRepositoryPort {
  listDelegation?(
    channelId: string,
    filter?: { taskId?: number; planId?: string; latestUser?: boolean },
  ): Message[];
  create(input: CreateMessageInputPort): Message;
  append(input: CreateMessageInputPort): Message;
  findById(id: number): Message | null;
  listByChannel(
    channelId: string,
    options?: {
      limit?: number;
    },
  ): Message[];
  listAfterId(
    channelId: string,
    afterMsgId: number,
    limit?: number,
    options?: {
      readonly fields?: 'full' | 'content_only';
    },
  ): Message[];
  listRecent(channelId: string, limit?: number): Message[];
  delete(id: number): boolean;
  mergeMetadata(id: number, patch: Partial<MessageMetadata>): Message | null;
}
export interface UpsertRoomAgentSessionInputPort {
  channelId: string;
  rosterAgentId: string;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  lastSeenMsgId?: number;
  updatedAt?: string;
}
export interface RoomAgentSessionsRepositoryPort {
  upsert(input: UpsertRoomAgentSessionInputPort): RoomAgentSession;
  find(channelId: string, rosterAgentId: string): RoomAgentSession | null;
  listByChannel(channelId: string): RoomAgentSession[];
  updateLastSeenMsgId(
    channelId: string,
    rosterAgentId: string,
    lastSeenMsgId: number,
    updatedAt?: string,
  ): RoomAgentSession | null;
  clearCliSession(
    channelId: string,
    rosterAgentId: string,
    opts?: {
      resetLastSeen?: boolean;
      updatedAt?: string;
    },
  ): RoomAgentSession | null;
  delete(channelId: string, rosterAgentId: string): boolean;
}

export type ChannelTurnQueueStatusPort = 'queued' | 'dispatching';

export interface ChannelTurnQueuePayloadPort {
  content: string;
  roleId?: string | null;
  mentionedAgentIds?: string[];
  mentionedSkillIds?: string[];
  attachmentIds?: string[];
  adapterOverride?: AdapterId | null;
  modelOverride?: string | null;
  effortOverride?: ReasoningEffort | null;
  afterMessageId?: number | null;
  dispatchStartedAt?: string | null;
  dispatchedMessageId?: number | null;
}
export interface ChannelTurnQueueRowPort {
  readonly legacyUnconfirmed?: boolean;
  readonly queueItemId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly seq: number;
  readonly status: ChannelTurnQueueStatusPort;
  readonly content: string;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly afterMessageId?: number | null;
  readonly dispatchStartedAt?: string | null;
  readonly dispatchedMessageId?: number | null;
  readonly createdAt: string;
}
export interface EnqueueChannelQueueRowInputPort {
  readonly queueItemId: string;
  readonly workspaceId: string;
  readonly channelId: string;
  readonly content: string;
  readonly roleId?: string | null;
  readonly mentionedAgentIds?: readonly string[];
  readonly mentionedSkillIds?: readonly string[];
  readonly attachmentIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly createdAt?: string;
}
export interface MarkChannelQueueDispatchingMetaPort {
  readonly afterMessageId?: number | null;
  readonly dispatchStartedAt?: string | null;
}
export interface ChannelQueueRepositoryPort {
  enqueue(input: EnqueueChannelQueueRowInputPort): ChannelTurnQueueRowPort;
  findById(queueItemId: string): ChannelTurnQueueRowPort | null;
  listByChannel(
    channelId: string,
    options?: {
      readonly status?: ChannelTurnQueueStatusPort;
    },
  ): ChannelTurnQueueRowPort[];
  listAll(options?: { readonly status?: ChannelTurnQueueStatusPort }): ChannelTurnQueueRowPort[];
  listDispatching(): ChannelTurnQueueRowPort[];
  peekNextQueued(channelId: string): ChannelTurnQueueRowPort | null;
  claimNextQueued(
    channelId: string,
    meta?: MarkChannelQueueDispatchingMetaPort,
  ): ChannelTurnQueueRowPort | null;
  markDispatching(
    queueItemId: string,
    meta?: MarkChannelQueueDispatchingMetaPort,
  ): ChannelTurnQueueRowPort | null;
  recordDispatchedMessage(queueItemId: string, messageId: number): ChannelTurnQueueRowPort | null;
  requeueDispatching(queueItemId: string): ChannelTurnQueueRowPort | null;
  markCompleted(queueItemId: string): boolean;
  delete(queueItemId: string): boolean;
  clearChannel(
    channelId: string,
    options?: {
      readonly includeDispatching?: boolean;
    },
  ): number;
}

export interface CreateRequirementCardInputPort {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceGroupRoomId: string;
  readonly sourceMessageIds: readonly number[];
  readonly title: string;
  readonly backgroundGoal: string;
  readonly agreedDecisions: readonly string[];
  readonly acceptanceCriteria?: readonly string[];
  readonly excludedScope: readonly string[];
  readonly unresolved: readonly string[];
  readonly relatedCodePaths: readonly string[];
  readonly clauses?: readonly RequirementClause[];
  readonly createdAt: string;
  readonly updatedAt?: string;
}
export interface RequirementCardsRepositoryPort {
  create(input: CreateRequirementCardInputPort): RequirementCard;
  findById(id: string): RequirementCard | null;
  listBySourceRoom(sourceGroupRoomId: string): RequirementCard[];
  listByTargetChannel(targetPlannerChannelId: string): RequirementCard[];
  markHandedOff(id: string, targetPlannerChannelId: string, updatedAt: string): RequirementCard;
}
