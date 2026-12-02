import type {
  AddChannelMemberRequest,
  Channel,
  ChannelMember,
  ContinueGroupRoomRequest,
  CreateChannelRequestInput,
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
  RequirementCard,
  RequirementCardHandedOffPayload,
  RoomAgentSession,
  SubtaskRunOutputPayload,
  ToolCategory,
  UpdateChannelMemberRequest,
  UpdateChannelRequest,
  UpdateGroupRoomRequest,
  UpdateRequirementCardRequest,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import type { ApiClient } from '../lib/api-client.js';
import { getSharedApiClient, registerDomainEventListener } from './app-store.js';
import type { ChatStoreSnapshot, RunStreamBuffer, ToolCallEntry } from './types.js';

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
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

export type ChatStore = ChatStoreSnapshot & ChatStoreActions;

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

function toInitialChatSnapshot(): ChatStoreSnapshot {
  return {
    channelsByWorkspace: {},
    selectedChannelId: null,
    channelMembers: {},
    channelSessions: {},
    messagesByChannel: {},
    requirementCardsByWorkspace: {},
    extractionModeByCardId: {},
    routingStatusByChannel: {},
    liveStreamsByRunId: {},
    subtaskDriverRunMetaByRunId: {},
    activeRunIdsByChannel: {},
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
            [channelId]: messagesRes.messages,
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
      set((state) => {
        const nextChannels: Record<string, readonly Channel[]> = {};
        for (const [wsId, list] of Object.entries(state.channelsByWorkspace)) {
          nextChannels[wsId] = list.filter((c) => c.id !== channelId);
        }
        return {
          channelsByWorkspace: nextChannels,
          selectedChannelId:
            state.selectedChannelId === channelId ? null : state.selectedChannelId,
        };
      });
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
      set((state) => {
        if (afterId === undefined) {
          return {
            messagesByChannel: {
              ...state.messagesByChannel,
              [channelId]: res.messages,
            },
          };
        }
        let existing = state.messagesByChannel[channelId] ?? [];
        for (const msg of res.messages) {
          existing = upsertMessage(existing, msg);
        }
        return {
          messagesByChannel: {
            ...state.messagesByChannel,
            [channelId]: existing,
          },
        };
      });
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
            set((state) => ({
              channelsByWorkspace: {
                ...state.channelsByWorkspace,
                [workspaceId]: (state.channelsByWorkspace[workspaceId] ?? []).filter(
                  (c) => c.id !== channelId,
                ),
              },
              selectedChannelId:
                state.selectedChannelId === channelId ? null : state.selectedChannelId,
            }));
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
            }));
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

          return {
            liveStreamsByRunId: {
              ...state.liveStreamsByRunId,
              [runId]: next,
            },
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
