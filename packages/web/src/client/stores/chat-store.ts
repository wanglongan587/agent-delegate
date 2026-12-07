import type {
  AbortChannelResponse,
  AddChannelMemberRequest,
  Channel,
  ChannelMember,
  ChannelQueueUpdatedPayload,
  ContinueGroupRoomRequest,
  CreateChannelRequestInput,
  CreatePlanFromRfcRequestInput,
  CreatePlanFromRfcResponse,
  EventEnvelope,
  ExtractRequirementCardRequest,
  GroupPausedForUserPayload,
  GroupRoutingDecisionPayload,
  GroupTurnStatePayload,
  HandoffRequirementCardRequest,
  HandoffRequirementCardResponse,
  Message,
  PostChannelMessageRequestInput,
  PostDirectorInstructionRequestInput,
  QueueChannelMessageRequest,
  QueueChannelMessageResponse,
  RequirementCard,
  RequirementCardHandedOffPayload,
  RfcConsensusLockedPayload,
  RfcSynthesizeRequestInput,
  RfcSynthesizeResponse,
  RoomAgentSession,
  SteerChannelRequest,
  SteerChannelResponse,
  SubtaskRunOutputPayload,
  ToolCategory,
  UpdateChannelMemberRequest,
  UpdateChannelRequest,
  UpdateGroupRoomRequest,
  UpdateRequirementCardRequest,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import type { ApiClient } from '../lib/api-client.js';
import {
  type DaemonReconnectedInfo,
  getSharedApiClient,
  registerDaemonReconnectedListener,
  registerDomainEventListener,
  registerReplayTruncatedListener,
} from './app-store.js';
import type {
  ChatStoreSnapshot,
  QueuedMessageItem,
  RunStreamBuffer,
  ToolCallEntry,
} from './types.js';

export interface ChatStoreActions {
  loadWorkspaceChannels(workspaceId: string): Promise<readonly Channel[]>;
  selectChannel(channelId: string | null): Promise<void>;
  createChannel(workspaceId: string, body: CreateChannelRequestInput): Promise<Channel>;
  updateChannel(channelId: string, patch: UpdateChannelRequest): Promise<Channel>;
  updateGroupRoom(channelId: string, patch: UpdateGroupRoomRequest): Promise<Channel>;
  deleteChannel(channelId: string): Promise<void>;
  addChannelMember(
    channelId: string,
    body: AddChannelMemberRequest,
  ): Promise<ChannelMember>;
  updateChannelMember(
    channelId: string,
    agentId: string,
    body: UpdateChannelMemberRequest,
  ): Promise<ChannelMember>;
  removeChannelMember(channelId: string, agentId: string): Promise<void>;
  loadMessages(channelId: string, afterId?: number): Promise<readonly Message[]>;
  sendMessage(channelId: string, body: PostChannelMessageRequestInput): Promise<Message>;
  sendDirectorInstruction(
    channelId: string,
    body: PostDirectorInstructionRequestInput,
  ): Promise<void>;
  continueGroupRoom(channelId: string, body?: ContinueGroupRoomRequest): Promise<void>;
  pauseGroupRoom(channelId: string): Promise<void>;
  extractRequirementCard(
    channelId: string,
    body?: ExtractRequirementCardRequest,
  ): Promise<RequirementCard>;
  loadRequirementCards(workspaceId: string): Promise<readonly RequirementCard[]>;
  updateRequirementCard(
    cardId: string,
    patch: UpdateRequirementCardRequest,
  ): Promise<RequirementCard>;
  handoffRequirementCard(
    cardId: string,
    options?: HandoffRequirementCardRequest & {
      readonly fallbackPlannerAgentId?: string | null;
      readonly autoCreatePlannerChannel?: boolean;
    },
  ): Promise<HandoffRequirementCardResponse>;
  steerChannel(channelId: string, body: SteerChannelRequest): Promise<SteerChannelResponse>;
  queueChannelMessage(
    channelId: string,
    body: QueueChannelMessageRequest,
  ): Promise<QueueChannelMessageResponse>;
  abortChannel(channelId: string): Promise<AbortChannelResponse>;
  synthesizeRfc(
    channelId: string,
    body?: RfcSynthesizeRequestInput,
  ): Promise<RfcSynthesizeResponse>;
  createPlanFromRfc(body: CreatePlanFromRfcRequestInput): Promise<CreatePlanFromRfcResponse>;
  openSubtaskDrawer(subtaskId: string | null): void;
  setChannelDraft(channelId: string, draft: string): void;
  clearChannelDraft(channelId: string): void;
  reconcileAfterDaemonReconnect(info: DaemonReconnectedInfo): Promise<void>;
  resyncAfterReplayTruncated(workspaceId: string | null): Promise<void>;
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

export interface ChatStoreExtendedSnapshot extends ChatStoreSnapshot {
  readonly draftByChannelId: Readonly<Record<string, string>>;
}

export type ChatStore = ChatStoreExtendedSnapshot & ChatStoreActions;

export interface ChatStoreDeps {
  getApiClient: () => ApiClient;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function upsertChannel(list: readonly Channel[], channel: Channel): readonly Channel[] {
  const idx = list.findIndex((c) => c.id === channel.id);
  if (idx === -1) {
    return [...list, channel];
  }
  const next = [...list];
  next[idx] = channel;
  return next;
}

function upsertMessage(list: readonly Message[], msg: Message): readonly Message[] {
  const idx = list.findIndex((m) => m.id === msg.id);
  if (idx !== -1) {
    const next = [...list];
    next[idx] = msg;
    return next;
  }
  const merged = [...list, msg];
  merged.sort((a, b) => a.id - b.id);
  return merged;
}

function mergeMessagesById(
  existing: readonly Message[],
  incoming: readonly Message[],
): readonly Message[] {
  const byId = new Map<number, Message>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  const merged = Array.from(byId.values());
  merged.sort((a, b) => a.id - b.id);
  return merged;
}

function upsertCard(
  list: readonly RequirementCard[],
  card: RequirementCard,
): readonly RequirementCard[] {
  const idx = list.findIndex((c) => c.id === card.id);
  if (idx === -1) {
    return [...list, card];
  }
  const next = [...list];
  next[idx] = card;
  return next;
}

function upsertMember(
  list: readonly ChannelMember[],
  member: ChannelMember,
): readonly ChannelMember[] {
  const idx = list.findIndex((m) => m.rosterAgentId === member.rosterAgentId);
  if (idx === -1) {
    return [...list, member];
  }
  const next = [...list];
  next[idx] = member;
  return next;
}

function extractInspectedPaths(input: unknown): string[] {
  if (!isObjectRecord(input)) {
    return [];
  }
  const results: string[] = [];
  for (const key of ['path', 'filePath', 'file_path', 'targetFile', 'target_file', 'file']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      results.push(val.trim());
    }
  }
  const paths = input['paths'];
  if (Array.isArray(paths)) {
    for (const item of paths) {
      if (typeof item === 'string' && item.trim().length > 0) {
        results.push(item.trim());
      }
    }
  }
  return results;
}

function createEmptyStreamBuffer(
  runId: string,
  sessionId: string,
  event: EventEnvelope,
): RunStreamBuffer {
  return {
    runId,
    sessionId,
    channelId: event.channel_id,
    workspaceId: event.workspace_id,
    status: 'running',
    text: '',
    thinking: '',
    toolCalls: [],
    inspectedFiles: [],
    usage: null,
    errorMessage: null,
    failureReason: null,
    startedAt: event.created_at,
    finishedAt: null,
  };
}

function findCardWorkspace(
  byWorkspace: Readonly<Record<string, readonly RequirementCard[]>>,
  cardId: string,
): string | null {
  for (const [workspaceId, cards] of Object.entries(byWorkspace)) {
    if (cards.some((c) => c.id === cardId)) {
      return workspaceId;
    }
  }
  return null;
}

function findChannelWorkspace(
  byWorkspace: Readonly<Record<string, readonly Channel[]>>,
  channelId: string,
): string | null {
  for (const [workspaceId, channels] of Object.entries(byWorkspace)) {
    if (channels.some((c) => c.id === channelId)) {
      return workspaceId;
    }
  }
  return null;
}

function selectAdjacentSiblingChannel(
  byWorkspace: Readonly<Record<string, readonly Channel[]>>,
  deletedChannelId: string,
  explicitWorkspaceId?: string,
): string | null {
  const wsId = explicitWorkspaceId ?? findChannelWorkspace(byWorkspace, deletedChannelId);
  if (wsId === null) {
    return null;
  }
  const list = byWorkspace[wsId] ?? [];
  const idx = list.findIndex((c) => c.id === deletedChannelId);
  const remaining = list.filter((c) => c.id !== deletedChannelId);
  if (remaining.length === 0) {
    return null;
  }
  const fallbackIdx = idx >= 0 ? Math.min(idx, remaining.length - 1) : 0;
  return remaining[fallbackIdx]?.id ?? remaining[0]?.id ?? null;
}

function toInitialChatSnapshot(): ChatStoreExtendedSnapshot {
  return {
    channelsByWorkspace: {},
    selectedChannelId: null,
    channelMembers: {},
    channelSessions: {},
    messagesByChannel: {},
    draftByChannelId: {},
    requirementCardsByWorkspace: {},
    extractionModeByCardId: {},
    routingStatusByChannel: {},
    liveStreamsByRunId: {},
    subtaskDriverRunMetaByRunId: {},
    activeRunIdsByChannel: {},
    queuedCountByChannel: {},
    queuedItemsByChannel: {},
    consensusCardByChannel: {},
    subtaskDrawerId: null,
    loadingChannels: false,
    loadingMessages: false,
    sendingMessage: false,
    extractingCard: false,
    error: null,
  };
}

export function createChatStore(deps: ChatStoreDeps) {
  return create<ChatStore>()((set, get) => ({
    ...toInitialChatSnapshot(),

    async loadWorkspaceChannels(workspaceId) {
      const api = deps.getApiClient();
      set({ loadingChannels: true, error: null });
      try {
        const res = await api.listChannels(workspaceId);
        set((state) => ({
          channelsByWorkspace: {
            ...state.channelsByWorkspace,
            [workspaceId]: res.channels,
          },
          loadingChannels: false,
        }));
        return res.channels;
      } catch (err) {
        set({
          loadingChannels: false,
          error: err instanceof Error ? err.message : '加载工作空间频道失败。',
        });
        throw err;
      }
    },

    async selectChannel(channelId) {
      set({ selectedChannelId: channelId });
      if (channelId === null) {
        return;
      }
      const api = deps.getApiClient();
      set({ loadingMessages: true, error: null });
      try {
        const [detail, messagesRes] = await Promise.all([
          api.getChannel(channelId),
          api.listMessages(channelId, { limit: 200 }),
        ]);
        const workspaceId = detail.channel.workspaceId;
        set((state) => ({
          channelsByWorkspace: {
            ...state.channelsByWorkspace,
            [workspaceId]: upsertChannel(
              state.channelsByWorkspace[workspaceId] ?? [],
              detail.channel,
            ),
          },
          channelMembers: {
            ...state.channelMembers,
            [channelId]: detail.members,
          },
          channelSessions: {
            ...state.channelSessions,
            [channelId]: detail.sessions,
          },
          messagesByChannel: {
            ...state.messagesByChannel,
            [channelId]: mergeMessagesById(
              state.messagesByChannel[channelId] ?? [],
              messagesRes.messages,
            ),
          },
          loadingMessages: false,
        }));
      } catch (err) {
        set({
          loadingMessages: false,
          error: err instanceof Error ? err.message : '加载频道详情失败。',
        });
        throw err;
      }
    },

    async createChannel(workspaceId, body) {
      const res = await deps.getApiClient().createChannel(workspaceId, body);
      set((state) => ({
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [workspaceId]: upsertChannel(state.channelsByWorkspace[workspaceId] ?? [], res.channel),
        },
        selectedChannelId: res.channel.id,
      }));
      return res.channel;
    },

    async updateChannel(channelId, patch) {
      const res = await deps.getApiClient().updateChannel(channelId, patch);
      const workspaceId = res.channel.workspaceId;
      set((state) => ({
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [workspaceId]: upsertChannel(state.channelsByWorkspace[workspaceId] ?? [], res.channel),
        },
      }));
      return res.channel;
    },

    async updateGroupRoom(channelId, patch) {
      return get().updateChannel(channelId, patch);
    },

    async deleteChannel(channelId) {
      await deps.getApiClient().deleteChannel(channelId);
      const prevSelected = get().selectedChannelId;
      const wasSelected = prevSelected === channelId;
      let fallbackSiblingId: string | null = null;
      set((state) => {
        const nextSelected = wasSelected
          ? selectAdjacentSiblingChannel(state.channelsByWorkspace, channelId)
          : state.selectedChannelId;
        fallbackSiblingId = wasSelected ? nextSelected : null;
        const nextChannels: Record<string, readonly Channel[]> = {};
        for (const [wsId, list] of Object.entries(state.channelsByWorkspace)) {
          nextChannels[wsId] = list.filter((c) => c.id !== channelId);
        }
        const { [channelId]: _removedDraft, ...remainingDrafts } = state.draftByChannelId;
        return {
          channelsByWorkspace: nextChannels,
          draftByChannelId: remainingDrafts,
          selectedChannelId: nextSelected,
        };
      });
      if (
        wasSelected &&
        fallbackSiblingId !== null &&
        get().messagesByChannel[fallbackSiblingId] === undefined
      ) {
        await get().selectChannel(fallbackSiblingId).catch(() => {});
      }
    },

    async addChannelMember(channelId, body) {
      const res = await deps.getApiClient().addChannelMember(channelId, body);
      set((state) => ({
        channelMembers: {
          ...state.channelMembers,
          [channelId]: upsertMember(state.channelMembers[channelId] ?? [], res.member),
        },
      }));
      return res.member;
    },

    async updateChannelMember(channelId, agentId, body) {
      const res = await deps.getApiClient().updateChannelMember(channelId, agentId, body);
      set((state) => ({
        channelMembers: {
          ...state.channelMembers,
          [channelId]: upsertMember(state.channelMembers[channelId] ?? [], res.member),
        },
      }));
      return res.member;
    },

    async removeChannelMember(channelId, agentId) {
      await deps.getApiClient().removeChannelMember(channelId, agentId);
      set((state) => ({
        channelMembers: {
          ...state.channelMembers,
          [channelId]: (state.channelMembers[channelId] ?? []).filter(
            (m) => m.rosterAgentId !== agentId,
          ),
        },
      }));
    },

    async loadMessages(channelId, afterId) {
      const res = await deps
        .getApiClient()
        .listMessages(channelId, afterId !== undefined ? { afterId, limit: 500 } : { limit: 200 });
      set((state) => ({
        messagesByChannel: {
          ...state.messagesByChannel,
          [channelId]: mergeMessagesById(
            state.messagesByChannel[channelId] ?? [],
            res.messages,
          ),
        },
      }));
      return res.messages;
    },

    async sendMessage(channelId, body) {
      set({ sendingMessage: true, error: null });
      try {
        const res = await deps.getApiClient().postMessage(channelId, body);
        set((state) => ({
          messagesByChannel: {
            ...state.messagesByChannel,
            [channelId]: upsertMessage(state.messagesByChannel[channelId] ?? [], res.message),
          },
          sendingMessage: false,
        }));
        return res.message;
      } catch (err) {
        set({
          sendingMessage: false,
          error: err instanceof Error ? err.message : '发送消息失败。',
        });
        throw err;
      }
    },

    async sendDirectorInstruction(channelId, body) {
      const res = await deps.getApiClient().postDirectorInstruction(channelId, body);
      const msg: Message = res.message;
      set((state) => ({
        messagesByChannel: {
          ...state.messagesByChannel,
          [channelId]: upsertMessage(state.messagesByChannel[channelId] ?? [], msg),
        },
      }));
    },

    async continueGroupRoom(channelId, body) {
      const res = await deps.getApiClient().continueGroupRoom(channelId, body);
      const workspaceId = res.channel.workspaceId;
      set((state) => ({
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [workspaceId]: upsertChannel(state.channelsByWorkspace[workspaceId] ?? [], res.channel),
        },
      }));
    },

    async pauseGroupRoom(channelId) {
      const res = await deps.getApiClient().pauseGroupRoom(channelId);
      const workspaceId = res.channel.workspaceId;
      set((state) => ({
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [workspaceId]: upsertChannel(state.channelsByWorkspace[workspaceId] ?? [], res.channel),
        },
      }));
    },

    async extractRequirementCard(channelId, body) {
      set({ extractingCard: true, error: null });
      try {
        const res = await deps.getApiClient().extractRequirementCard(channelId, body);
        const wsId = res.card.workspaceId;
        set((state) => ({
          requirementCardsByWorkspace: {
            ...state.requirementCardsByWorkspace,
            [wsId]: upsertCard(state.requirementCardsByWorkspace[wsId] ?? [], res.card),
          },
          ...(res.extractionMode !== undefined
            ? {
                extractionModeByCardId: {
                  ...state.extractionModeByCardId,
                  [res.card.id]: res.extractionMode,
                },
              }
            : {}),
          extractingCard: false,
        }));
        return res.card;
      } catch (err) {
        set({
          extractingCard: false,
          error: err instanceof Error ? err.message : '提炼需求卡失败。',
        });
        throw err;
      }
    },

    async loadRequirementCards(workspaceId) {
      const res = await deps.getApiClient().listWorkspaceRequirementCards(workspaceId);
      set((state) => ({
        requirementCardsByWorkspace: {
          ...state.requirementCardsByWorkspace,
          [workspaceId]: res.cards,
        },
      }));
      return res.cards;
    },

    async updateRequirementCard(cardId, patch) {
      const res = await deps.getApiClient().updateRequirementCard(cardId, patch);
      const wsId = res.card.workspaceId;
      set((state) => ({
        requirementCardsByWorkspace: {
          ...state.requirementCardsByWorkspace,
          [wsId]: upsertCard(state.requirementCardsByWorkspace[wsId] ?? [], res.card),
        },
      }));
      return res.card;
    },

    async handoffRequirementCard(cardId, options) {
      const api = deps.getApiClient();
      let targetPlannerChannelId = options?.targetPlannerChannelId;

      if (targetPlannerChannelId === undefined) {
        const wsId = findCardWorkspace(get().requirementCardsByWorkspace, cardId);
        if (wsId !== null) {
          const channels = get().channelsByWorkspace[wsId] ?? [];
          const planners = channels.filter((c) => c.type === 'planner');
          if (options?.autoCreatePlannerChannel === true || planners.length === 0) {
            const created = await api.createChannel(wsId, {
              type: 'planner',
              title: planners.length === 0 ? '规划频道' : `规划频道 ${planners.length + 1}`,
              ...(options?.fallbackPlannerAgentId !== undefined
                ? { plannerAgentId: options.fallbackPlannerAgentId }
                : {}),
            });
            targetPlannerChannelId = created.channel.id;
            set((state) => ({
              channelsByWorkspace: {
                ...state.channelsByWorkspace,
                [wsId]: upsertChannel(state.channelsByWorkspace[wsId] ?? [], created.channel),
              },
            }));
          } else if (planners.length === 1 && planners[0] !== undefined) {
            targetPlannerChannelId = planners[0].id;
          }
        }
      }

      const res = await api.handoffRequirementCard(cardId, {
        ...(targetPlannerChannelId !== undefined ? { targetPlannerChannelId } : {}),
        ...(options?.startPlannerTurn !== undefined
          ? { startPlannerTurn: options.startPlannerTurn }
          : {}),
      });

      const wsId = res.card.workspaceId;
      set((state) => ({
        requirementCardsByWorkspace: {
          ...state.requirementCardsByWorkspace,
          [wsId]: upsertCard(state.requirementCardsByWorkspace[wsId] ?? [], res.card),
        },
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [wsId]: upsertChannel(state.channelsByWorkspace[wsId] ?? [], res.plannerChannel),
        },
        messagesByChannel: {
          ...state.messagesByChannel,
          [res.plannerChannel.id]: upsertMessage(
            state.messagesByChannel[res.plannerChannel.id] ?? [],
            res.handoffMessage,
          ),
        },
      }));
      return res;
    },

    async steerChannel(channelId, body) {
      const res = await deps.getApiClient().steerChannel(channelId, body);
      return res;
    },

    async queueChannelMessage(channelId, body) {
      const res = await deps.getApiClient().queueChannelMessage(channelId, body);
      set((state) => {
        const existing = state.queuedItemsByChannel[channelId] ?? [];
        const withoutDup = existing.filter((item) => item.queueItemId !== res.queueItemId);
        const nextItem: QueuedMessageItem = {
          queueItemId: res.queueItemId,
          position: res.position,
          preview: body.content,
        };
        return {
          queuedCountByChannel: {
            ...state.queuedCountByChannel,
            [channelId]: res.queuedCount,
          },
          queuedItemsByChannel: {
            ...state.queuedItemsByChannel,
            [channelId]: [...withoutDup, nextItem],
          },
        };
      });
      return res;
    },

    async abortChannel(channelId) {
      const res = await deps.getApiClient().abortChannel(channelId);
      const nowIso = new Date().toISOString();
      set((state) => {
        const nextStreams: Record<string, RunStreamBuffer> = { ...state.liveStreamsByRunId };
        for (const [runId, stream] of Object.entries(state.liveStreamsByRunId)) {
          if (stream.channelId === channelId && stream.status === 'running') {
            nextStreams[runId] = {
              ...stream,
              status: 'failed',
              failureReason: 'aborted',
              finishedAt: nowIso,
            };
          }
        }
        return {
          queuedCountByChannel: {
            ...state.queuedCountByChannel,
            [channelId]: 0,
          },
          queuedItemsByChannel: {
            ...state.queuedItemsByChannel,
            [channelId]: [],
          },
          activeRunIdsByChannel: {
            ...state.activeRunIdsByChannel,
            [channelId]: [],
          },
          liveStreamsByRunId: nextStreams,
        };
      });
      return res;
    },

    async synthesizeRfc(channelId, body) {
      set({ extractingCard: true, error: null });
      try {
        const res = await deps.getApiClient().synthesizeRfc(channelId, body);
        const wsId = res.card.workspaceId;
        set((state) => ({
          requirementCardsByWorkspace: {
            ...state.requirementCardsByWorkspace,
            [wsId]: upsertCard(state.requirementCardsByWorkspace[wsId] ?? [], res.card),
          },
          extractionModeByCardId: {
            ...state.extractionModeByCardId,
            [res.card.id]: res.extractionMode,
          },
          ...(res.consensusLocked ||
          res.card.status === 'confirmed' ||
          res.card.status === 'handed_off'
            ? {
                consensusCardByChannel: {
                  ...state.consensusCardByChannel,
                  [channelId]: res.card,
                },
              }
            : {}),
          extractingCard: false,
        }));
        return res;
      } catch (err) {
        set({
          extractingCard: false,
          error: err instanceof Error ? err.message : '收敛架构决议失败。',
        });
        throw err;
      }
    },

    async createPlanFromRfc(body) {
      const res = await deps.getApiClient().createPlanFromRfc(body);
      const wsId = res.card.workspaceId;
      set((state) => ({
        requirementCardsByWorkspace: {
          ...state.requirementCardsByWorkspace,
          [wsId]: upsertCard(state.requirementCardsByWorkspace[wsId] ?? [], res.card),
        },
        consensusCardByChannel: {
          ...state.consensusCardByChannel,
          [res.card.sourceGroupRoomId]: res.card,
        },
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [wsId]: upsertChannel(state.channelsByWorkspace[wsId] ?? [], res.plannerChannel),
        },
        messagesByChannel: {
          ...state.messagesByChannel,
          [res.plannerChannel.id]: upsertMessage(
            state.messagesByChannel[res.plannerChannel.id] ?? [],
            res.handoffMessage,
          ),
        },
      }));
      return res;
    },

    openSubtaskDrawer(subtaskDrawerId) {
      set({ subtaskDrawerId });
    },

    setChannelDraft(channelId, draft) {
      set((state) => {
        if ((state.draftByChannelId[channelId] ?? '') === draft) {
          return state;
        }
        return {
          draftByChannelId: {
            ...state.draftByChannelId,
            [channelId]: draft,
          },
        };
      });
    },

    clearChannelDraft(channelId) {
      set((state) => {
        if (!(channelId in state.draftByChannelId)) {
          return state;
        }
        const { [channelId]: _removed, ...rest } = state.draftByChannelId;
        return { draftByChannelId: rest };
      });
    },

    async reconcileAfterDaemonReconnect(info) {
      const shouldClearAllRuns =
        info.daemonRestarted || info.serverActiveRunCount === 0;
      if (shouldClearAllRuns) {
        const nowIso = new Date().toISOString();
        set((state) => {
          let streamsChanged = false;
          const nextStreams: Record<string, RunStreamBuffer> = {};
          for (const [runId, buf] of Object.entries(state.liveStreamsByRunId)) {
            if (buf.status === 'running') {
              streamsChanged = true;
              nextStreams[runId] = {
                ...buf,
                status: 'failed',
                failureReason: info.daemonRestarted ? 'daemon_restarted' : 'reconciled',
                errorMessage: info.daemonRestarted
                  ? '后台引擎已重启，上一轮执行已中断。'
                  : '连接恢复后检测到该轮执行已结束。',
                finishedAt: nowIso,
              };
            } else {
              nextStreams[runId] = buf;
            }
          }

          return {
            sendingMessage: false,
            extractingCard: false,
            activeRunIdsByChannel: {},
            ...(streamsChanged ? { liveStreamsByRunId: nextStreams } : {}),
          };
        });
      } else {
        set({ sendingMessage: false, extractingCard: false });
      }

      const activeChannelId = get().selectedChannelId;
      const wsId =
        info.workspaceId ??
        (activeChannelId !== null
          ? findChannelWorkspace(get().channelsByWorkspace, activeChannelId)
          : null);
      await get().resyncAfterReplayTruncated(wsId);
    },

    async resyncAfterReplayTruncated(workspaceId) {
      const api = deps.getApiClient();
      const state = get();
      const activeChannelId = state.selectedChannelId;
      const targetWorkspaceId =
        workspaceId ??
        (activeChannelId !== null
          ? findChannelWorkspace(state.channelsByWorkspace, activeChannelId)
          : null);

      const tasks: Array<Promise<unknown>> = [];
      if (targetWorkspaceId !== null) {
        tasks.push(
          api
            .listChannels(targetWorkspaceId)
            .then((res) => {
              if (Array.isArray(res?.channels)) {
                set((s) => ({
                  channelsByWorkspace: {
                    ...s.channelsByWorkspace,
                    [targetWorkspaceId]: res.channels,
                  },
                }));
              }
            })
            .catch(() => {}),
        );
        tasks.push(
          api
            .listWorkspaceRequirementCards(targetWorkspaceId)
            .then((res) => {
              if (Array.isArray(res?.cards)) {
                set((s) => ({
                  requirementCardsByWorkspace: {
                    ...s.requirementCardsByWorkspace,
                    [targetWorkspaceId]: res.cards,
                  },
                }));
              }
            })
            .catch(() => {}),
        );
      }

      if (activeChannelId !== null) {
        tasks.push(
          api
            .listMessages(activeChannelId, { limit: 500 })
            .then((messagesRes) => {
              if (Array.isArray(messagesRes?.messages)) {
                set((s) => ({
                  messagesByChannel: {
                    ...s.messagesByChannel,
                    [activeChannelId]: mergeMessagesById(
                      s.messagesByChannel[activeChannelId] ?? [],
                      messagesRes.messages,
                    ),
                  },
                }));
              }
            })
            .catch(() => {}),
        );
        tasks.push(
          api
            .getChannel(activeChannelId)
            .then((detail) => {
              if (isObjectRecord(detail) && isObjectRecord(detail.channel)) {
                const wsId = detail.channel.workspaceId;
                set((s) => ({
                  channelsByWorkspace: {
                    ...s.channelsByWorkspace,
                    [wsId]: upsertChannel(s.channelsByWorkspace[wsId] ?? [], detail.channel),
                  },
                  ...(Array.isArray(detail.members)
                    ? {
                        channelMembers: {
                          ...s.channelMembers,
                          [activeChannelId]: detail.members,
                        },
                      }
                    : {}),
                  ...(Array.isArray(detail.sessions)
                    ? {
                        channelSessions: {
                          ...s.channelSessions,
                          [activeChannelId]: detail.sessions,
                        },
                      }
                    : {}),
                }));
              }
            })
            .catch(() => {}),
        );
      }

      await Promise.all(tasks);
    },

    handleDomainEvent(event) {
      const payload = event.payload;
      switch (event.event_type) {
        case 'channel.created':
        case 'channel.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['channel'])) {
            const ch = payload['channel'] as Channel;
            set((state) => ({
              channelsByWorkspace: {
                ...state.channelsByWorkspace,
                [ch.workspaceId]: upsertChannel(state.channelsByWorkspace[ch.workspaceId] ?? [], ch),
              },
            }));
          }
          break;
        }
        case 'channel.deleted': {
          if (
            isObjectRecord(payload) &&
            typeof payload['channelId'] === 'string' &&
            typeof payload['workspaceId'] === 'string'
          ) {
            const { channelId, workspaceId } = payload;
            const wasSelected = get().selectedChannelId === channelId;
            let fallbackSiblingId: string | null = null;
            set((state) => {
              const nextSelected =
                state.selectedChannelId === channelId
                  ? selectAdjacentSiblingChannel(state.channelsByWorkspace, channelId, workspaceId)
                  : state.selectedChannelId;
              fallbackSiblingId = wasSelected ? nextSelected : null;
              const { [channelId]: _removedDraft, ...remainingDrafts } = state.draftByChannelId;
              return {
                channelsByWorkspace: {
                  ...state.channelsByWorkspace,
                  [workspaceId]: (state.channelsByWorkspace[workspaceId] ?? []).filter(
                    (c) => c.id !== channelId,
                  ),
                },
                draftByChannelId: remainingDrafts,
                selectedChannelId: nextSelected,
              };
            });
            if (
              wasSelected &&
              fallbackSiblingId !== null &&
              get().messagesByChannel[fallbackSiblingId] === undefined
            ) {
              void get().selectChannel(fallbackSiblingId).catch(() => {});
            }
          }
          break;
        }
        case 'channel.member_added':
        case 'channel.member_updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['member'])) {
            const member = payload['member'] as ChannelMember;
            set((state) => ({
              channelMembers: {
                ...state.channelMembers,
                [member.channelId]: upsertMember(
                  state.channelMembers[member.channelId] ?? [],
                  member,
                ),
              },
            }));
          }
          break;
        }
        case 'channel.member_removed': {
          if (
            isObjectRecord(payload) &&
            typeof payload['channelId'] === 'string' &&
            typeof payload['rosterAgentId'] === 'string'
          ) {
            const { channelId, rosterAgentId } = payload;
            set((state) => ({
              channelMembers: {
                ...state.channelMembers,
                [channelId]: (state.channelMembers[channelId] ?? []).filter(
                  (m) => m.rosterAgentId !== rosterAgentId,
                ),
              },
            }));
          }
          break;
        }
        case 'message.created': {
          if (isObjectRecord(payload) && isObjectRecord(payload['message'])) {
            const message = payload['message'] as Message;
            set((state) => ({
              messagesByChannel: {
                ...state.messagesByChannel,
                [message.channelId]: upsertMessage(
                  state.messagesByChannel[message.channelId] ?? [],
                  message,
                ),
              },
            }));
          }
          break;
        }
        case 'group.routing_decision': {
          if (isObjectRecord(payload) && typeof payload['channelId'] === 'string') {
            const decision = payload as GroupRoutingDecisionPayload;
            set((state) => ({
              routingStatusByChannel: {
                ...state.routingStatusByChannel,
                [decision.channelId]: {
                  ...state.routingStatusByChannel[decision.channelId],
                  lastDecision: decision,
                },
              },
            }));
          }
          break;
        }
        case 'group.turn_state': {
          if (isObjectRecord(payload) && typeof payload['channelId'] === 'string') {
            const turnState = payload as GroupTurnStatePayload;
            set((state) => {
              const prevStatus = state.routingStatusByChannel[turnState.channelId];
              let nextActiveRuns = state.activeRunIdsByChannel[turnState.channelId] ?? [];
              if (typeof turnState.runId === 'string') {
                if (turnState.state === 'started') {
                  if (!nextActiveRuns.includes(turnState.runId)) {
                    nextActiveRuns = [...nextActiveRuns, turnState.runId];
                  }
                } else if (
                  turnState.state === 'completed' ||
                  turnState.state === 'failed' ||
                  turnState.state === 'idle'
                ) {
                  nextActiveRuns = nextActiveRuns.filter((id) => id !== turnState.runId);
                }
              }
              return {
                routingStatusByChannel: {
                  ...state.routingStatusByChannel,
                  [turnState.channelId]: {
                    ...prevStatus,
                    turnState,
                  },
                },
                activeRunIdsByChannel: {
                  ...state.activeRunIdsByChannel,
                  [turnState.channelId]: nextActiveRuns,
                },
              };
            });
          }
          break;
        }
        case 'group.paused_for_user': {
          if (isObjectRecord(payload) && typeof payload['channelId'] === 'string') {
            const paused = payload as GroupPausedForUserPayload;
            set((state) => {
              const nextByWs: Record<string, readonly Channel[]> = {};
              for (const [wsId, channels] of Object.entries(state.channelsByWorkspace)) {
                nextByWs[wsId] = channels.map((ch) =>
                  ch.id === paused.channelId && ch.type === 'group'
                    ? { ...ch, isPausedForUser: true, autoTurnsRemaining: paused.autoTurnsRemaining }
                    : ch,
                );
              }
              return {
                channelsByWorkspace: nextByWs,
                routingStatusByChannel: {
                  ...state.routingStatusByChannel,
                  [paused.channelId]: {
                    ...state.routingStatusByChannel[paused.channelId],
                    pausedForUser: paused,
                  },
                },
              };
            });
          }
          break;
        }
        case 'group.resumed': {
          if (
            isObjectRecord(payload) &&
            typeof payload['channelId'] === 'string' &&
            typeof payload['autoTurnsRemaining'] === 'number'
          ) {
            const channelId = payload['channelId'];
            const autoTurnsRemaining = payload['autoTurnsRemaining'];
            set((state) => {
              const nextByWs: Record<string, readonly Channel[]> = {};
              for (const [wsId, channels] of Object.entries(state.channelsByWorkspace)) {
                nextByWs[wsId] = channels.map((ch) =>
                  ch.id === channelId && ch.type === 'group'
                    ? { ...ch, isPausedForUser: false, autoTurnsRemaining }
                    : ch,
                );
              }
              return {
                channelsByWorkspace: nextByWs,
                routingStatusByChannel: {
                  ...state.routingStatusByChannel,
                  [channelId]: {
                    ...state.routingStatusByChannel[channelId],
                    pausedForUser: undefined,
                  },
                },
              };
            });
          }
          break;
        }
        case 'requirement_card.created':
        case 'requirement_card.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['card'])) {
            const card = payload['card'] as RequirementCard;
            set((state) => ({
              requirementCardsByWorkspace: {
                ...state.requirementCardsByWorkspace,
                [card.workspaceId]: upsertCard(
                  state.requirementCardsByWorkspace[card.workspaceId] ?? [],
                  card,
                ),
              },
              ...(card.status === 'confirmed' || card.status === 'handed_off'
                ? {
                    consensusCardByChannel: {
                      ...state.consensusCardByChannel,
                      [card.sourceGroupRoomId]: card,
                    },
                  }
                : {}),
            }));
          }
          break;
        }
        case 'requirement_card.handed_off': {
          if (isObjectRecord(payload) && isObjectRecord(payload['card'])) {
            const handed = payload as RequirementCardHandedOffPayload;
            set((state) => ({
              requirementCardsByWorkspace: {
                ...state.requirementCardsByWorkspace,
                [handed.card.workspaceId]: upsertCard(
                  state.requirementCardsByWorkspace[handed.card.workspaceId] ?? [],
                  handed.card,
                ),
              },
              consensusCardByChannel: {
                ...state.consensusCardByChannel,
                [handed.card.sourceGroupRoomId]: handed.card,
              },
            }));
          }
          break;
        }
        case 'channel.queue_updated': {
          if (
            isObjectRecord(payload) &&
            typeof payload['channelId'] === 'string' &&
            typeof payload['queuedCount'] === 'number'
          ) {
            const typed = payload as ChannelQueueUpdatedPayload;
            const queuedIds = Array.isArray(typed.queuedRunIds) ? typed.queuedRunIds : [];
            set((state) => {
              const prevItems = state.queuedItemsByChannel[typed.channelId] ?? [];
              let nextItems: readonly QueuedMessageItem[];
              if (typed.queuedCount <= 0) {
                nextItems = [];
              } else if (queuedIds.length > 0) {
                const matched = queuedIds.some((id) =>
                  prevItems.some((item) => item.queueItemId === id),
                );
                if (matched) {
                  nextItems = queuedIds.map((id, idx) => {
                    const existing = prevItems.find((item) => item.queueItemId === id);
                    return existing
                      ? { ...existing, position: idx + 1 }
                      : { queueItemId: id, position: idx + 1 };
                  });
                } else if (prevItems.length >= typed.queuedCount) {
                  nextItems = prevItems
                    .slice(prevItems.length - typed.queuedCount)
                    .map((item, idx) => ({ ...item, position: idx + 1 }));
                } else {
                  nextItems = queuedIds.map((id, idx) => ({
                    queueItemId: id,
                    position: idx + 1,
                    ...(prevItems[idx]?.preview !== undefined
                      ? { preview: prevItems[idx].preview }
                      : {}),
                  }));
                }
              } else if (prevItems.length >= typed.queuedCount) {
                nextItems = prevItems
                  .slice(prevItems.length - typed.queuedCount)
                  .map((item, idx) => ({ ...item, position: idx + 1 }));
              } else {
                nextItems = prevItems;
              }

              return {
                queuedCountByChannel: {
                  ...state.queuedCountByChannel,
                  [typed.channelId]: typed.queuedCount,
                },
                queuedItemsByChannel: {
                  ...state.queuedItemsByChannel,
                  [typed.channelId]: nextItems,
                },
              };
            });
          }
          break;
        }
        case 'rfc.consensus_locked': {
          if (
            isObjectRecord(payload) &&
            typeof payload['channelId'] === 'string' &&
            typeof payload['requirementCardId'] === 'string' &&
            typeof payload['workspaceId'] === 'string'
          ) {
            const locked = payload as RfcConsensusLockedPayload;
            const existingCards = get().requirementCardsByWorkspace[locked.workspaceId] ?? [];
            const found = existingCards.find((c) => c.id === locked.requirementCardId);
            if (found !== undefined) {
              const confirmed: RequirementCard =
                found.status === 'draft' ? { ...found, status: 'confirmed' } : found;
              set((state) => ({
                requirementCardsByWorkspace: {
                  ...state.requirementCardsByWorkspace,
                  [locked.workspaceId]: upsertCard(
                    state.requirementCardsByWorkspace[locked.workspaceId] ?? [],
                    confirmed,
                  ),
                },
                consensusCardByChannel: {
                  ...state.consensusCardByChannel,
                  [locked.channelId]: confirmed,
                },
              }));
            } else {
              void deps
                .getApiClient()
                .getRequirementCard(locked.requirementCardId)
                .then((res) => {
                  set((state) => ({
                    requirementCardsByWorkspace: {
                      ...state.requirementCardsByWorkspace,
                      [res.card.workspaceId]: upsertCard(
                        state.requirementCardsByWorkspace[res.card.workspaceId] ?? [],
                        res.card,
                      ),
                    },
                    consensusCardByChannel: {
                      ...state.consensusCardByChannel,
                      [locked.channelId]: res.card,
                    },
                  }));
                })
                .catch(() => {
                  // Best-effort fetch; channel still retains requirementCardsByWorkspace if refreshed.
                });
            }
          }
          break;
        }
        case 'subtask_run.output': {
          if (
            isObjectRecord(payload) &&
            typeof payload['planId'] === 'string' &&
            typeof payload['subtaskId'] === 'string'
          ) {
            const typed = payload as SubtaskRunOutputPayload;
            const driverRunId =
              typeof event.run_id === 'string' && event.run_id.length > 0
                ? event.run_id
                : typeof typed.event.runId === 'string' && typed.event.runId.length > 0
                  ? typed.event.runId
                  : null;
            if (driverRunId !== null) {
              set((state) => {
                const existingStream = state.liveStreamsByRunId[driverRunId];
                return {
                  subtaskDriverRunMetaByRunId: {
                    ...state.subtaskDriverRunMetaByRunId,
                    [driverRunId]: { planId: typed.planId, subtaskId: typed.subtaskId },
                  },
                  ...(existingStream !== undefined
                    ? {
                        liveStreamsByRunId: {
                          ...state.liveStreamsByRunId,
                          [driverRunId]: {
                            ...existingStream,
                            planId: typed.planId,
                            subtaskId: typed.subtaskId,
                          },
                        },
                      }
                    : {}),
                };
              });
            }
          }
          break;
        }
        default:
          break;
      }

      // Live canonical agent stream updates (agent.*)
      if (event.event_type.startsWith('agent.') && isObjectRecord(payload)) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : event.run_id;
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
        if (typeof runId !== 'string' || runId.length === 0) {
          return;
        }

        set((state) => {
          const base =
            state.liveStreamsByRunId[runId] ?? createEmptyStreamBuffer(runId, sessionId, event);
          const knownSubtaskMeta = state.subtaskDriverRunMetaByRunId[runId];
          const prev: RunStreamBuffer =
            knownSubtaskMeta !== undefined && (base.subtaskId === undefined || base.planId === undefined)
              ? {
                  ...base,
                  sessionId: base.sessionId || sessionId,
                  planId: base.planId ?? knownSubtaskMeta.planId,
                  subtaskId: base.subtaskId ?? knownSubtaskMeta.subtaskId,
                }
              : base.sessionId.length === 0 && sessionId.length > 0
                ? { ...base, sessionId }
                : base;
          let next: RunStreamBuffer = prev;

          switch (event.event_type) {
            case 'agent.turn_started': {
              next = {
                ...prev,
                adapterId:
                  typeof payload['adapterId'] === 'string' ? payload['adapterId'] : prev.adapterId,
                status: 'running',
              };
              break;
            }
            case 'agent.text_delta': {
              const delta = typeof payload['delta'] === 'string' ? payload['delta'] : '';
              next = { ...prev, text: prev.text + delta };
              break;
            }
            case 'agent.thinking_delta': {
              const delta = typeof payload['delta'] === 'string' ? payload['delta'] : '';
              next = { ...prev, thinking: prev.thinking + delta };
              break;
            }
            case 'agent.tool_call_started': {
              const toolCallId =
                typeof payload['toolCallId'] === 'string' ? payload['toolCallId'] : '';
              const toolName =
                typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
              const category = (typeof payload['category'] === 'string'
                ? payload['category']
                : 'other') as ToolCategory;
              const entry: ToolCallEntry = {
                toolCallId,
                toolName,
                category,
                input: payload['input'],
                outputDelta: '',
                isError: false,
                status: 'running',
                rawPointer: isObjectRecord(payload['rawPointer']) &&
                  typeof payload['rawPointer']['logPath'] === 'string'
                  ? {
                      logPath: payload['rawPointer']['logPath'],
                      ...(typeof payload['rawPointer']['lineStart'] === 'number'
                        ? { lineStart: payload['rawPointer']['lineStart'] }
                        : {}),
                      ...(typeof payload['rawPointer']['lineEnd'] === 'number'
                        ? { lineEnd: payload['rawPointer']['lineEnd'] }
                        : {}),
                    }
                  : undefined,
              };
              const newPaths =
                category === 'read' || category === 'search' || category === 'edit'
                  ? extractInspectedPaths(payload['input'])
                  : [];
              const mergedFiles = [...prev.inspectedFiles];
              for (const p of newPaths) {
                if (!mergedFiles.includes(p)) {
                  mergedFiles.push(p);
                }
              }
              next = {
                ...prev,
                toolCalls: [...prev.toolCalls, entry],
                inspectedFiles: mergedFiles,
              };
              break;
            }
            case 'agent.tool_call_updated': {
              const toolCallId =
                typeof payload['toolCallId'] === 'string' ? payload['toolCallId'] : '';
              const delta =
                typeof payload['outputDelta'] === 'string' ? payload['outputDelta'] : '';
              next = {
                ...prev,
                toolCalls: prev.toolCalls.map((tc) =>
                  tc.toolCallId === toolCallId ? { ...tc, outputDelta: tc.outputDelta + delta } : tc,
                ),
              };
              break;
            }
            case 'agent.tool_call_finished': {
              const toolCallId =
                typeof payload['toolCallId'] === 'string' ? payload['toolCallId'] : '';
              const isError = payload['isError'] === true;
              next = {
                ...prev,
                toolCalls: prev.toolCalls.map((tc) =>
                  tc.toolCallId === toolCallId
                    ? { ...tc, output: payload['output'], isError, status: 'finished' }
                    : tc,
                ),
              };
              break;
            }
            case 'agent.usage_updated': {
              const inputTokens =
                typeof payload['inputTokens'] === 'number' ? payload['inputTokens'] : 0;
              const outputTokens =
                typeof payload['outputTokens'] === 'number' ? payload['outputTokens'] : 0;
              next = {
                ...prev,
                usage: {
                  inputTokens,
                  outputTokens,
                  ...(typeof payload['cachedInputTokens'] === 'number'
                    ? { cachedInputTokens: payload['cachedInputTokens'] }
                    : {}),
                  ...(typeof payload['reasoningTokens'] === 'number'
                    ? { reasoningTokens: payload['reasoningTokens'] }
                    : {}),
                  ...(typeof payload['costUsd'] === 'number'
                    ? { costUsd: payload['costUsd'] }
                    : {}),
                },
              };
              break;
            }
            case 'agent.turn_completed': {
              next = { ...prev, status: 'completed', finishedAt: event.created_at };
              break;
            }
            case 'agent.turn_failed': {
              next = {
                ...prev,
                status: 'failed',
                errorMessage:
                  typeof payload['message'] === 'string' ? payload['message'] : '对话轮次执行失败',
                failureReason:
                  typeof payload['reason'] === 'string' ? payload['reason'] : 'error',
                finishedAt: event.created_at,
              };
              break;
            }
            default:
              break;
          }

          const channelId = prev.channelId ?? event.channel_id;
          const isSubtaskStream =
            next.subtaskId !== undefined ||
            next.sessionId.startsWith('sub_') ||
            knownSubtaskMeta !== undefined;
          let nextActiveRunsUpdate: ChatStoreSnapshot['activeRunIdsByChannel'] | undefined;
          if (channelId !== null && !isSubtaskStream) {
            const curRuns = state.activeRunIdsByChannel[channelId] ?? [];
            if (event.event_type === 'agent.turn_started') {
              if (!curRuns.includes(runId)) {
                nextActiveRunsUpdate = {
                  ...state.activeRunIdsByChannel,
                  [channelId]: [...curRuns, runId],
                };
              }
            } else if (
              event.event_type === 'agent.turn_completed' ||
              event.event_type === 'agent.turn_failed'
            ) {
              if (curRuns.includes(runId)) {
                nextActiveRunsUpdate = {
                  ...state.activeRunIdsByChannel,
                  [channelId]: curRuns.filter((id) => id !== runId),
                };
              }
            }
          }

          return {
            liveStreamsByRunId: {
              ...state.liveStreamsByRunId,
              [runId]: next,
            },
            ...(nextActiveRunsUpdate !== undefined
              ? { activeRunIdsByChannel: nextActiveRunsUpdate }
              : {}),
          };
        });
      }
    },

    reset() {
      set(toInitialChatSnapshot());
    },
  }));
}

export const useChatStore = createChatStore({
  getApiClient: getSharedApiClient,
});

registerDomainEventListener((event) => {
  useChatStore.getState().handleDomainEvent(event);
});

registerReplayTruncatedListener((workspaceId) =>
  useChatStore.getState().resyncAfterReplayTruncated(workspaceId),
);

registerDaemonReconnectedListener((info) =>
  useChatStore.getState().reconcileAfterDaemonReconnect(info),
);
