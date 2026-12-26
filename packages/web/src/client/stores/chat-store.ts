import type { AbortChannelResponse, AddChannelMemberRequest, Channel, ChannelMember, ChannelQueueUpdatedPayload, CreateChannelRequestInput, EventEnvelope, GroupRoutingDecisionPayload, GroupTurnStatePayload, Message, PostChannelMessageRequestInput, QueueChannelMessageRequest, QueueChannelMessageRequestInput, QueueChannelMessageResponse, RoomAgentSession, SteerChannelRequest, SteerChannelResponse, SubtaskRunOutputPayload, ToolCategory, UpdateChannelMemberRequest, UpdateChannelRequest, UpdateGroupRoomRequest } from '@agent-delegate/contracts';
import { create } from 'zustand';
import type { ApiClient } from '../shared/api/api-client.js';
import { foldPathToWorkspaceRelative } from '../shared/lib/path-linkifier.js';
import {
  type DaemonReconnectedInfo,
  getSharedApiClient,
  registerDaemonReconnectedListener,
  registerDomainEventListener,
  registerReplayTruncatedListener,
  registerSelectedChannelIdGetter,
  useAppStore,
} from '../shared/state/app-store.js';
import { registerNavigationChannelHooks } from '../shared/state/navigation-origin.js';
import type { ChatStoreSnapshot, QueuedMessageItem, RunStreamBuffer, StreamTimelineMarker, ToolCallEntry } from '../shared/state/types.js';

const PENDING_PERSIST_TIMEOUT_MS = 5_000;
const pendingPersistTimersByRunId = new Map<string, ReturnType<typeof setTimeout>>();
let nextChannelSubmissionToken = 1;

export type ChannelSubmissionKind = 'send' | 'queue' | 'steer';

export interface PendingChannelSubmission {
  readonly token: number;
  readonly kind: ChannelSubmissionKind;
  readonly submittedVersion: number;
}

export type ChannelQueueKnowledge =
  | { readonly kind: 'known_zero' }
  | { readonly kind: 'known_count'; readonly count: number }
  | {
      readonly kind: 'unknown';
      readonly reason: 'missing' | 'pending_queue' | 'reconnected';
      readonly minCount?: number;
    };

export function resolveChannelQueueKnowledge(
  state: Pick<
    ChatStoreExtendedSnapshot,
    | 'queuedCountByChannel'
    | 'queuedItemsByChannel'
    | 'pendingSubmissionByChannelId'
    | 'pendingQueueRequestsByChannelId'
    | 'queueUnknownAfterReconnectByChannelId'
  >,
  channelId: string | null,
): ChannelQueueKnowledge {
  if (channelId === null) {
    return { kind: 'unknown', reason: 'missing' };
  }
  const rawCount = state.queuedCountByChannel[channelId];
  const itemsLen = state.queuedItemsByChannel[channelId]?.length ?? 0;
  const pendingQueueReq =
    (state.pendingQueueRequestsByChannelId[channelId] ?? 0) > 0 ||
    state.pendingSubmissionByChannelId[channelId]?.kind === 'queue';
  if (pendingQueueReq) {
    const minCount = Math.max(typeof rawCount === 'number' ? rawCount : 0, itemsLen);
    return {
      kind: 'unknown',
      reason: 'pending_queue',
      ...(minCount > 0 ? { minCount } : {}),
    };
  }
  if (state.queueUnknownAfterReconnectByChannelId[channelId] === true) {
    const minCount = Math.max(typeof rawCount === 'number' ? rawCount : 0, itemsLen);
    return {
      kind: 'unknown',
      reason: 'reconnected',
      ...(minCount > 0 ? { minCount } : {}),
    };
  }
  if (rawCount === undefined) {
    return {
      kind: 'unknown',
      reason: 'missing',
      ...(itemsLen > 0 ? { minCount: itemsLen } : {}),
    };
  }
  if (rawCount === 0 && itemsLen > 0) {
    return { kind: 'unknown', reason: 'missing', minCount: itemsLen };
  }
  if (rawCount > 0) {
    return { kind: 'known_count', count: rawCount };
  }
  return { kind: 'known_zero' };
}

function clearPendingPersistTimer(runId: string): void {
  const timer = pendingPersistTimersByRunId.get(runId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingPersistTimersByRunId.delete(runId);
  }
}

function closeRunningToolCalls(toolCalls: readonly ToolCallEntry[]): readonly ToolCallEntry[] {
  let changed = false;
  const next = toolCalls.map((tc) => {
    if (tc.status === 'running') {
      changed = true;
      return { ...tc, status: 'finished' as const };
    }
    return tc;
  });
  return changed ? next : toolCalls;
}

export interface ChatStoreActions {
  loadWorkspaceChannels(workspaceId: string): Promise<readonly Channel[]>;
  selectChannel(channelId: string | null): Promise<void>;
  createChannel(workspaceId: string, body: CreateChannelRequestInput): Promise<Channel>;
  upsertChannelRecord(channel: Channel): void;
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
  steerChannel(channelId: string, body: SteerChannelRequest): Promise<SteerChannelResponse>;
  queueChannelMessage(
    channelId: string,
    body: QueueChannelMessageRequestInput | QueueChannelMessageRequest,
  ): Promise<QueueChannelMessageResponse>;
  abortChannel(channelId: string): Promise<AbortChannelResponse>;
  pruneTerminalStreams(channelId?: string, options?: { readonly subtaskId?: string }): void;
  openSubtaskDrawer(subtaskId: string | null, intent?: import('../shared/state/types.js').SubtaskDrawerFocusIntent): void;
  setChannelDraft(channelId: string, draft: string): void;
  clearChannelDraft(channelId: string): void;
  clearChannelDraftIfVersion(channelId: string, expectedVersion: number): boolean;
  setRoomMentionDraft(channelId: string, mentionPrefix: string): void;
  consumeRoomMentionDraft(channelId: string): string | null;
  beginChannelSubmission(
    channelId: string,
    kind: ChannelSubmissionKind,
  ): PendingChannelSubmission | null;
  completeChannelSubmission(
    channelId: string,
    token: number,
    options: {
      readonly ok: boolean;
      readonly clearDraftOnSuccess?: boolean;
      readonly error?: string | null;
      readonly notice?: string | null;
    },
  ): { readonly cleared: boolean };
  beginChannelAbort(channelId: string): boolean;
  finishChannelAbort(channelId: string, error?: string | null): void;
  setChannelComposerError(channelId: string, message: string | null): void;
  setChannelComposerNotice(channelId: string, message: string | null): void;
  reconcileAfterDaemonReconnect(info: DaemonReconnectedInfo): Promise<void>;
  resyncAfterReplayTruncated(workspaceId: string | null): Promise<void>;
  handleDomainEvent(event: EventEnvelope): void;
  reset(): void;
}

export interface ChatStoreExtendedSnapshot extends ChatStoreSnapshot {
  readonly draftByChannelId: Readonly<Record<string, string>>;
  readonly draftVersionByChannelId: Readonly<Record<string, number>>;
  readonly roomMentionDraftByChannelId: Readonly<Record<string, string>>;
  readonly pendingSubmissionByChannelId: Readonly<Record<string, PendingChannelSubmission>>;
  readonly pendingQueueRequestsByChannelId: Readonly<Record<string, number>>;
  readonly queueUnknownAfterReconnectByChannelId: Readonly<Record<string, boolean>>;
  readonly abortingByChannelId: Readonly<Record<string, boolean>>;
  readonly composerErrorByChannelId: Readonly<Record<string, string | null>>;
  readonly composerNoticeByChannelId: Readonly<Record<string, string | null>>;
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

function isWriteOrEditTool(category: ToolCategory, toolName: string): boolean {
  return (
    category === 'edit' ||
    (category as string) === 'write' ||
    /^(edit|write|write_file|edit_file|multi_edit|multiedit|create_file|delete_file|apply_patch|patch_file|str_replace)/i.test(
      toolName,
    )
  );
}

function mergePathsFromInput(
  prevInspected: readonly string[],
  prevEdited: readonly string[] | undefined,
  category: ToolCategory,
  toolName: string,
  input: unknown,
  workspaceId: string | null,
): { readonly inspectedFiles: readonly string[]; readonly editedFiles: readonly string[] } {
  const isWriteOrEdit = isWriteOrEditTool(category, toolName);
  const isReadOrSearch = !isWriteOrEdit && (category === 'read' || category === 'search');
  const rawPaths = isWriteOrEdit || isReadOrSearch ? extractInspectedPaths(input) : [];
  if (rawPaths.length === 0) {
    return {
      inspectedFiles: prevInspected,
      editedFiles: prevEdited ?? [],
    };
  }
  const wsRoot =
    workspaceId !== null
      ? (useAppStore.getState().workspaces.find((w) => w.id === workspaceId)?.repoPath ?? null)
      : null;
  const normalizedPaths = rawPaths.map((p) =>
    wsRoot !== null ? foldPathToWorkspaceRelative(p, wsRoot) : p,
  );
  const mergedInspected = [...prevInspected];
  const mergedEdited = [...(prevEdited ?? [])];
  if (isReadOrSearch) {
    for (const p of normalizedPaths) {
      if (p.length > 0 && !mergedInspected.includes(p)) {
        mergedInspected.push(p);
      }
    }
  } else if (isWriteOrEdit) {
    for (const p of normalizedPaths) {
      if (p.length > 0 && !mergedEdited.includes(p)) {
        mergedEdited.push(p);
      }
    }
  }
  return {
    inspectedFiles: mergedInspected,
    editedFiles: mergedEdited,
  };
}

function parseRawPointer(raw: unknown): ToolCallEntry['rawPointer'] {
  if (!isObjectRecord(raw) || typeof raw['logPath'] !== 'string') {
    return undefined;
  }
  return {
    logPath: raw['logPath'],
    ...(typeof raw['lineStart'] === 'number' ? { lineStart: raw['lineStart'] } : {}),
    ...(typeof raw['lineEnd'] === 'number' ? { lineEnd: raw['lineEnd'] } : {}),
  };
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
    markers: [],
    inspectedFiles: [],
    editedFiles: [],
    usage: null,
    errorMessage: null,
    failureReason: null,
    startedAt: event.created_at,
    finishedAt: null,
  };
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
    draftVersionByChannelId: {},
    roomMentionDraftByChannelId: {},
    pendingSubmissionByChannelId: {},
    pendingQueueRequestsByChannelId: {},
    queueUnknownAfterReconnectByChannelId: {},
    abortingByChannelId: {},
    composerErrorByChannelId: {},
    composerNoticeByChannelId: {},
    routingStatusByChannel: {},
    liveStreamsByRunId: {},
    subtaskDriverRunMetaByRunId: {},
    activeRunIdsByChannel: {},
    queuedCountByChannel: {},
    queuedItemsByChannel: {},
    subtaskDrawerId: null,
    subtaskDrawerFocusIntent: 'default',
    subtaskDrawerFocusNonce: 0,
    loadingChannels: false,
    loadingMessages: false,
    sendingMessage: false,
    error: null,
  };
}

export function createChatStore(deps: ChatStoreDeps) {
  const runAdapterIdByRunId = new Map<string, string>();
  const recordRunAdapterId = (runId: string, adapterId: string): void => {
    runAdapterIdByRunId.set(runId, adapterId);
    if (runAdapterIdByRunId.size > 200) {
      const oldest = runAdapterIdByRunId.keys().next().value;
      if (oldest !== undefined) {
        runAdapterIdByRunId.delete(oldest);
      }
    }
  };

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

    upsertChannelRecord(channel) {
      set((state) => ({
        channelsByWorkspace: {
          ...state.channelsByWorkspace,
          [channel.workspaceId]: upsertChannel(
            state.channelsByWorkspace[channel.workspaceId] ?? [],
            channel,
          ),
        },
      }));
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
        const nextStreams: Record<string, RunStreamBuffer> = {};
        let streamsChanged = false;
        for (const [rId, buf] of Object.entries(state.liveStreamsByRunId)) {
          if (buf.channelId === channelId) {
            clearPendingPersistTimer(rId);
            streamsChanged = true;
            continue;
          }
          nextStreams[rId] = buf;
        }
        return {
          channelsByWorkspace: nextChannels,
          draftByChannelId: remainingDrafts,
          selectedChannelId: nextSelected,
          ...(streamsChanged ? { liveStreamsByRunId: nextStreams } : {}),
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
        set((state) => {
          const hadNoQueueInfo =
            state.queuedCountByChannel[channelId] === undefined &&
            (state.queuedItemsByChannel[channelId]?.length ?? 0) === 0 &&
            (state.activeRunIdsByChannel[channelId]?.length ?? 0) === 0 &&
            state.queueUnknownAfterReconnectByChannelId[channelId] !== true;
          return {
            messagesByChannel: {
              ...state.messagesByChannel,
              [channelId]: upsertMessage(state.messagesByChannel[channelId] ?? [], res.message),
            },
            ...(hadNoQueueInfo
              ? {
                  queuedCountByChannel: {
                    ...state.queuedCountByChannel,
                    [channelId]: 0,
                  },
                }
              : {}),
            sendingMessage: false,
          };
        });
        return res.message;
      } catch (err) {
        set({
          sendingMessage: false,
          error: err instanceof Error ? err.message : '发送消息失败。',
        });
        throw err;
      }
    },

    async steerChannel(channelId, body) {
      const res = await deps.getApiClient().steerChannel(channelId, body);
      return res;
    },

    async queueChannelMessage(channelId, body) {
      set((state) => ({
        pendingQueueRequestsByChannelId: {
          ...state.pendingQueueRequestsByChannelId,
          [channelId]: (state.pendingQueueRequestsByChannelId[channelId] ?? 0) + 1,
        },
      }));
      try {
        const res = await deps.getApiClient().queueChannelMessage(channelId, body);
        set((state) => {
          const existing = state.queuedItemsByChannel[channelId] ?? [];
          const withoutDup = existing.filter((item) => item.queueItemId !== res.queueItemId);
          const nextItem: QueuedMessageItem = {
            queueItemId: res.queueItemId,
            position: res.position,
            preview:
              (body.content ?? '').trim().length > 0
                ? (body.content ?? '')
                : `[图片 ×${body.attachmentIds?.length ?? 1}]`,
          };
          const nextUnknown = { ...state.queueUnknownAfterReconnectByChannelId };
          delete nextUnknown[channelId];
          return {
            queuedCountByChannel: {
              ...state.queuedCountByChannel,
              [channelId]: res.queuedCount,
            },
            queuedItemsByChannel: {
              ...state.queuedItemsByChannel,
              [channelId]: [...withoutDup, nextItem],
            },
            queueUnknownAfterReconnectByChannelId: nextUnknown,
          };
        });
        return res;
      } finally {
        set((state) => {
          const prevCount = state.pendingQueueRequestsByChannelId[channelId] ?? 0;
          const nextPending = { ...state.pendingQueueRequestsByChannelId };
          if (prevCount <= 1) {
            delete nextPending[channelId];
          } else {
            nextPending[channelId] = prevCount - 1;
          }
          return { pendingQueueRequestsByChannelId: nextPending };
        });
      }
    },

    async abortChannel(channelId) {
      const res = await deps.getApiClient().abortChannel(channelId);
      const nowIso = new Date().toISOString();
      set((state) => {
        const nextStreams: Record<string, RunStreamBuffer> = { ...state.liveStreamsByRunId };
        for (const [runId, stream] of Object.entries(state.liveStreamsByRunId)) {
          if (
            stream.channelId === channelId &&
            (stream.status === 'running' || stream.status === 'completed_pending_persist')
          ) {
            clearPendingPersistTimer(runId);
            nextStreams[runId] = {
              ...stream,
              toolCalls: closeRunningToolCalls(stream.toolCalls),
              status: 'failed',
              failureReason: 'aborted',
              finishedAt: nowIso,
            };
          }
        }
        const nextUnknown = { ...state.queueUnknownAfterReconnectByChannelId };
        delete nextUnknown[channelId];
        return {
          queuedCountByChannel: {
            ...state.queuedCountByChannel,
            [channelId]: 0,
          },
          queuedItemsByChannel: {
            ...state.queuedItemsByChannel,
            [channelId]: [],
          },
          queueUnknownAfterReconnectByChannelId: nextUnknown,
          activeRunIdsByChannel: {
            ...state.activeRunIdsByChannel,
            [channelId]: [],
          },
          liveStreamsByRunId: nextStreams,
        };
      });
      return res;
    },

    pruneTerminalStreams(channelId, options) {
      set((state) => {
        const nextStreams: Record<string, RunStreamBuffer> = {};
        let nextSubtaskMeta: Record<string, { readonly planId: string; readonly subtaskId: string }> | undefined;
        let changed = false;
        for (const [runId, buf] of Object.entries(state.liveStreamsByRunId)) {
          const inScope = channelId === undefined || buf.channelId === channelId;
          const matchedSubtask =
            options?.subtaskId === undefined ||
            buf.subtaskId === options.subtaskId ||
            state.subtaskDriverRunMetaByRunId[runId]?.subtaskId === options.subtaskId;
          const terminal = buf.status === 'completed' || buf.status === 'failed';
          if (inScope && matchedSubtask && terminal) {
            changed = true;
            if (state.subtaskDriverRunMetaByRunId[runId] !== undefined) {
              nextSubtaskMeta ??= { ...state.subtaskDriverRunMetaByRunId };
              delete nextSubtaskMeta[runId];
            }
            continue;
          }
          nextStreams[runId] = buf;
        }
        if (!changed) {
          return {};
        }
        return {
          liveStreamsByRunId: nextStreams,
          ...(nextSubtaskMeta !== undefined ? { subtaskDriverRunMetaByRunId: nextSubtaskMeta } : {}),
        };
      });
    },

    openSubtaskDrawer(subtaskDrawerId, intent = 'default') {
      set((state) => ({
        subtaskDrawerId,
        subtaskDrawerFocusIntent: subtaskDrawerId === null ? 'default' : intent,
        subtaskDrawerFocusNonce:
          subtaskDrawerId === null ? state.subtaskDrawerFocusNonce : state.subtaskDrawerFocusNonce + 1,
      }));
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
          draftVersionByChannelId: {
            ...state.draftVersionByChannelId,
            [channelId]: (state.draftVersionByChannelId[channelId] ?? 0) + 1,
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
        return {
          draftByChannelId: rest,
          draftVersionByChannelId: {
            ...state.draftVersionByChannelId,
            [channelId]: (state.draftVersionByChannelId[channelId] ?? 0) + 1,
          },
        };
      });
    },

    clearChannelDraftIfVersion(channelId, expectedVersion) {
      const state = get();
      const currentVersion = state.draftVersionByChannelId[channelId] ?? 0;
      if (currentVersion !== expectedVersion) {
        return false;
      }
      const { [channelId]: _removed, ...rest } = state.draftByChannelId;
      set({
        draftByChannelId: rest,
        draftVersionByChannelId: {
          ...state.draftVersionByChannelId,
          [channelId]: currentVersion + 1,
        },
      });
      if (get().selectedChannelId === channelId) {
        useAppStore.getState().setComposerDraft('');
      }
      return true;
    },

    setRoomMentionDraft(channelId, mentionPrefix) {
      set((state) => ({
        roomMentionDraftByChannelId: {
          ...state.roomMentionDraftByChannelId,
          [channelId]: mentionPrefix,
        },
      }));
    },

    consumeRoomMentionDraft(channelId) {
      const current = get().roomMentionDraftByChannelId[channelId] ?? null;
      if (current !== null) {
        set((state) => {
          const { [channelId]: _removed, ...rest } = state.roomMentionDraftByChannelId;
          return { roomMentionDraftByChannelId: rest };
        });
      }
      return current;
    },

    beginChannelSubmission(channelId, kind) {
      const state = get();
      if (state.pendingSubmissionByChannelId[channelId] !== undefined) {
        return null;
      }
      const entry: PendingChannelSubmission = {
        token: nextChannelSubmissionToken++,
        kind,
        submittedVersion: state.draftVersionByChannelId[channelId] ?? 0,
      };
      set((prev) => ({
        pendingSubmissionByChannelId: {
          ...prev.pendingSubmissionByChannelId,
          [channelId]: entry,
        },
        composerErrorByChannelId: {
          ...prev.composerErrorByChannelId,
          [channelId]: null,
        },
        composerNoticeByChannelId: {
          ...prev.composerNoticeByChannelId,
          [channelId]: null,
        },
      }));
      return entry;
    },

    completeChannelSubmission(channelId, token, options) {
      const state = get();
      const pending = state.pendingSubmissionByChannelId[channelId];
      const matchesToken = pending !== undefined && pending.token === token;
      const shouldClear =
        options.ok &&
        options.clearDraftOnSuccess !== false &&
        matchesToken &&
        (state.draftVersionByChannelId[channelId] ?? 0) === pending.submittedVersion;

      let cleared = false;
      set((prev) => {
        const nextPending = { ...prev.pendingSubmissionByChannelId };
        if (nextPending[channelId]?.token === token) {
          delete nextPending[channelId];
        }
        let nextDrafts = prev.draftByChannelId;
        let nextVersions = prev.draftVersionByChannelId;
        if (
          shouldClear &&
          (prev.draftVersionByChannelId[channelId] ?? 0) === pending.submittedVersion
        ) {
          const { [channelId]: _removed, ...rest } = prev.draftByChannelId;
          nextDrafts = rest;
          nextVersions = {
            ...prev.draftVersionByChannelId,
            [channelId]: (prev.draftVersionByChannelId[channelId] ?? 0) + 1,
          };
          cleared = true;
        }
        return {
          pendingSubmissionByChannelId: nextPending,
          draftByChannelId: nextDrafts,
          draftVersionByChannelId: nextVersions,
          ...(options.error !== undefined
            ? {
                composerErrorByChannelId: {
                  ...prev.composerErrorByChannelId,
                  [channelId]: options.error,
                },
              }
            : {}),
          ...(options.notice !== undefined
            ? {
                composerNoticeByChannelId: {
                  ...prev.composerNoticeByChannelId,
                  [channelId]: options.notice,
                },
              }
            : {}),
        };
      });

      if (cleared && get().selectedChannelId === channelId) {
        useAppStore.getState().setComposerDraft('');
      }
      return { cleared };
    },

    beginChannelAbort(channelId) {
      const state = get();
      if (state.abortingByChannelId[channelId] === true) {
        return false;
      }
      set((prev) => ({
        abortingByChannelId: {
          ...prev.abortingByChannelId,
          [channelId]: true,
        },
        composerErrorByChannelId: {
          ...prev.composerErrorByChannelId,
          [channelId]: null,
        },
      }));
      return true;
    },

    finishChannelAbort(channelId, error) {
      set((prev) => {
        const nextAborting = { ...prev.abortingByChannelId };
        delete nextAborting[channelId];
        return {
          abortingByChannelId: nextAborting,
          ...(error !== undefined
            ? {
                composerErrorByChannelId: {
                  ...prev.composerErrorByChannelId,
                  [channelId]: error,
                },
              }
            : {}),
        };
      });
    },

    setChannelComposerError(channelId, message) {
      set((prev) =>
        prev.composerErrorByChannelId[channelId] === message
          ? prev
          : {
              composerErrorByChannelId: {
                ...prev.composerErrorByChannelId,
                [channelId]: message,
              },
            },
      );
    },

    setChannelComposerNotice(channelId, message) {
      set((prev) =>
        prev.composerNoticeByChannelId[channelId] === message
          ? prev
          : {
              composerNoticeByChannelId: {
                ...prev.composerNoticeByChannelId,
                [channelId]: message,
              },
            },
      );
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
            if (buf.status === 'running' || buf.status === 'completed_pending_persist') {
              clearPendingPersistTimer(runId);
              streamsChanged = true;
              nextStreams[runId] = {
                ...buf,
                toolCalls: closeRunningToolCalls(buf.toolCalls),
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
            activeRunIdsByChannel: {},
            queuedCountByChannel: {},
            queuedItemsByChannel: {},
            queueUnknownAfterReconnectByChannelId: {},
            ...(streamsChanged ? { liveStreamsByRunId: nextStreams } : {}),
          };
        });
      } else {
        set((state) => {
          const nextUnknown: Record<string, boolean> = {
            ...state.queueUnknownAfterReconnectByChannelId,
          };
          for (const [chId, runs] of Object.entries(state.activeRunIdsByChannel)) {
            if (runs.length > 0) {
              nextUnknown[chId] = true;
            }
          }
          for (const buf of Object.values(state.liveStreamsByRunId)) {
            if (buf.status === 'running' && buf.channelId !== null) {
              nextUnknown[buf.channelId] = true;
            }
          }
          if (state.selectedChannelId !== null) {
            nextUnknown[state.selectedChannelId] = true;
          }
          return {
            sendingMessage: false,
            queueUnknownAfterReconnectByChannelId: nextUnknown,
          };
        });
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
              const nextStreams: Record<string, RunStreamBuffer> = {};
              let streamsChanged = false;
              for (const [rId, buf] of Object.entries(state.liveStreamsByRunId)) {
                if (buf.channelId === channelId) {
                  clearPendingPersistTimer(rId);
                  streamsChanged = true;
                  continue;
                }
                nextStreams[rId] = buf;
              }
              return {
                channelsByWorkspace: {
                  ...state.channelsByWorkspace,
                  [workspaceId]: (state.channelsByWorkspace[workspaceId] ?? []).filter(
                    (c) => c.id !== channelId,
                  ),
                },
                draftByChannelId: remainingDrafts,
                selectedChannelId: nextSelected,
                ...(streamsChanged ? { liveStreamsByRunId: nextStreams } : {}),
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
            const msgRunId =
              isObjectRecord(message.metadata) && typeof message.metadata.runId === 'string'
                ? message.metadata.runId
                : null;
            if (msgRunId !== null) {
              clearPendingPersistTimer(msgRunId);
            }
            set((state) => {
              const nextMessages = upsertMessage(
                state.messagesByChannel[message.channelId] ?? [],
                message,
              );
              let nextStreams: Record<string, RunStreamBuffer> | undefined;

              if (message.senderType === 'user' && message.metadata?.steered === true) {
                for (const [rId, buf] of Object.entries(state.liveStreamsByRunId)) {
                  if (buf.channelId === message.channelId && buf.status === 'running') {
                    const existingMarkers = buf.markers ?? [];
                    const alreadyHasSteer = existingMarkers.some(
                      (m) => m.kind === 'steer' && m.messageId === message.id,
                    );
                    if (!alreadyHasSteer) {
                      nextStreams ??= { ...state.liveStreamsByRunId };
                      nextStreams[rId] = {
                        ...buf,
                        markers: [
                          ...existingMarkers,
                          {
                            kind: 'steer',
                            atTextOffset: buf.text.length,
                            messageId: message.id,
                          },
                        ],
                      };
                    }
                  }
                }
              }

              if (msgRunId !== null) {
                runAdapterIdByRunId.delete(msgRunId);
                const sourceMap = nextStreams ?? state.liveStreamsByRunId;
                if (msgRunId in sourceMap) {
                  nextStreams ??= { ...state.liveStreamsByRunId };
                  delete nextStreams[msgRunId];
                }
              }

              return {
                messagesByChannel: {
                  ...state.messagesByChannel,
                  [message.channelId]: nextMessages,
                },
                ...(nextStreams !== undefined ? { liveStreamsByRunId: nextStreams } : {}),
              };
            });
            if (message.senderType === 'user') {
              get().pruneTerminalStreams(message.channelId);
            }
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

              const nextUnknown = { ...state.queueUnknownAfterReconnectByChannelId };
              delete nextUnknown[typed.channelId];
              return {
                queuedCountByChannel: {
                  ...state.queuedCountByChannel,
                  [typed.channelId]: typed.queuedCount,
                },
                queuedItemsByChannel: {
                  ...state.queuedItemsByChannel,
                  [typed.channelId]: nextItems,
                },
                queueUnknownAfterReconnectByChannelId: nextUnknown,
              };
            });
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
        case 'run.starting': {
          if (isObjectRecord(payload)) {
            const runId =
              typeof payload['runId'] === 'string' && payload['runId'].length > 0
                ? payload['runId']
                : event.run_id;
            const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
            const adapterId =
              typeof payload['adapterId'] === 'string' && payload['adapterId'].length > 0
                ? payload['adapterId']
                : undefined;
            if (typeof runId === 'string' && runId.length > 0 && adapterId !== undefined) {
              recordRunAdapterId(runId, adapterId);
            }
            if (sessionId.length > 0 || (typeof runId === 'string' && adapterId !== undefined)) {
              set((state) => {
                let changed = false;
                const nextStreams: Record<string, RunStreamBuffer> = {};
                for (const [rId, buf] of Object.entries(state.liveStreamsByRunId)) {
                  // When a retry run starts on the same session, clear prior failed stream cards
                  // for that session so stale-session retries never leave orphan failure banners.
                  if (
                    sessionId.length > 0 &&
                    buf.sessionId === sessionId &&
                    buf.status === 'failed' &&
                    rId !== runId
                  ) {
                    clearPendingPersistTimer(rId);
                    runAdapterIdByRunId.delete(rId);
                    changed = true;
                    continue;
                  }
                  if (rId === runId && adapterId !== undefined && buf.adapterId === undefined) {
                    nextStreams[rId] = { ...buf, adapterId };
                    changed = true;
                  } else {
                    nextStreams[rId] = buf;
                  }
                }
                return changed ? { liveStreamsByRunId: nextStreams } : {};
              });
            }
          }
          break;
        }
        case 'run.failed': {
          if (isObjectRecord(payload)) {
            const runId =
              typeof payload['runId'] === 'string' && payload['runId'].length > 0
                ? payload['runId']
                : event.run_id;
            const adapterId =
              typeof payload['adapterId'] === 'string' && payload['adapterId'].length > 0
                ? payload['adapterId']
                : undefined;
            if (typeof runId === 'string' && runId.length > 0 && adapterId !== undefined) {
              recordRunAdapterId(runId, adapterId);
              set((state) => {
                const existing = state.liveStreamsByRunId[runId];
                if (existing === undefined || existing.adapterId !== undefined) {
                  return {};
                }
                return {
                  liveStreamsByRunId: {
                    ...state.liveStreamsByRunId,
                    [runId]: { ...existing, adapterId },
                  },
                };
              });
            }
          }
          break;
        }
        case 'subtask_run.finished': {
          if (isObjectRecord(payload) && typeof payload['subtaskId'] === 'string') {
            get().pruneTerminalStreams(event.channel_id ?? undefined, {
              subtaskId: payload['subtaskId'],
            });
          }
          break;
        }
        default:
          break;
      }

      if (event.event_type.startsWith('agent.') && isObjectRecord(payload)) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : event.run_id;
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
        if (typeof runId !== 'string' || runId.length === 0) {
          return;
        }

        let schedulePendingPersist: {
          readonly runId: string;
          readonly channelId: string;
          readonly lastKnownMsgId: number | undefined;
        } | null = null;

        set((state) => {
          const base =
            state.liveStreamsByRunId[runId] ?? createEmptyStreamBuffer(runId, sessionId, event);
          const knownAdapterId = base.adapterId ?? runAdapterIdByRunId.get(runId);
          const baseWithAdapter: RunStreamBuffer =
            knownAdapterId !== undefined && base.adapterId === undefined
              ? { ...base, adapterId: knownAdapterId }
              : base;
          const knownSubtaskMeta = state.subtaskDriverRunMetaByRunId[runId];
          const prev: RunStreamBuffer =
            knownSubtaskMeta !== undefined &&
            (baseWithAdapter.subtaskId === undefined || baseWithAdapter.planId === undefined)
              ? {
                  ...baseWithAdapter,
                  sessionId: baseWithAdapter.sessionId || sessionId,
                  planId: baseWithAdapter.planId ?? knownSubtaskMeta.planId,
                  subtaskId: baseWithAdapter.subtaskId ?? knownSubtaskMeta.subtaskId,
                }
              : baseWithAdapter.sessionId.length === 0 && sessionId.length > 0
                ? { ...baseWithAdapter, sessionId }
                : baseWithAdapter;
          let next: RunStreamBuffer = prev;
          let deleteLiveStream = false;

          const channelId = prev.channelId ?? event.channel_id;
          const isSubtaskStream =
            prev.subtaskId !== undefined ||
            prev.sessionId.startsWith('sub_') ||
            knownSubtaskMeta !== undefined;

          switch (event.event_type) {
            case 'agent.turn_started': {
              clearPendingPersistTimer(runId);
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
                ...(payload['inputTruncated'] === true ? { inputTruncated: true } : {}),
                outputDelta: '',
                isError: false,
                status: 'running',
                rawPointer: parseRawPointer(payload['rawPointer']),
              };
              const wsId = prev.workspaceId ?? event.workspace_id;
              const paths = mergePathsFromInput(
                prev.inspectedFiles,
                prev.editedFiles,
                category,
                toolName,
                payload['input'],
                wsId,
              );
              const marker: StreamTimelineMarker = {
                kind: 'tool',
                atTextOffset: prev.text.length,
                toolCallId,
              };
              next = {
                ...prev,
                toolCalls: [...prev.toolCalls, entry],
                markers: [...(prev.markers ?? []), marker],
                inspectedFiles: paths.inspectedFiles,
                editedFiles: paths.editedFiles,
              };
              break;
            }
            case 'agent.tool_call_updated': {
              const toolCallId =
                typeof payload['toolCallId'] === 'string' ? payload['toolCallId'] : '';
              const delta =
                typeof payload['outputDelta'] === 'string' ? payload['outputDelta'] : '';
              const hasInput = 'input' in payload && payload['input'] !== undefined;
              const hasInputTruncated = payload['inputTruncated'] === true;
              const existing = prev.toolCalls.find((tc) => tc.toolCallId === toolCallId);

              if (existing !== undefined) {
                const wsId = prev.workspaceId ?? event.workspace_id;
                const paths = hasInput
                  ? mergePathsFromInput(
                      prev.inspectedFiles,
                      prev.editedFiles,
                      existing.category,
                      existing.toolName,
                      payload['input'],
                      wsId,
                    )
                  : { inspectedFiles: prev.inspectedFiles, editedFiles: prev.editedFiles ?? [] };
                next = {
                  ...prev,
                  toolCalls: prev.toolCalls.map((tc) =>
                    tc.toolCallId === toolCallId
                      ? {
                          ...tc,
                          outputDelta: tc.outputDelta + delta,
                          ...(hasInput ? { input: payload['input'] } : {}),
                          ...(hasInputTruncated ? { inputTruncated: true } : {}),
                        }
                      : tc,
                  ),
                  inspectedFiles: paths.inspectedFiles,
                  editedFiles: paths.editedFiles,
                };
              } else {
                const toolName =
                  typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
                const category = (typeof payload['category'] === 'string'
                  ? payload['category']
                  : 'other') as ToolCategory;
                const entry: ToolCallEntry = {
                  toolCallId,
                  toolName,
                  category,
                  ...(hasInput ? { input: payload['input'] } : {}),
                  ...(hasInputTruncated ? { inputTruncated: true } : {}),
                  outputDelta: delta,
                  isError: false,
                  status: 'running',
                  rawPointer: parseRawPointer(payload['rawPointer']),
                };
                const wsId = prev.workspaceId ?? event.workspace_id;
                const paths = hasInput
                  ? mergePathsFromInput(
                      prev.inspectedFiles,
                      prev.editedFiles,
                      category,
                      toolName,
                      payload['input'],
                      wsId,
                    )
                  : { inspectedFiles: prev.inspectedFiles, editedFiles: prev.editedFiles ?? [] };
                const marker: StreamTimelineMarker = {
                  kind: 'tool',
                  atTextOffset: prev.text.length,
                  toolCallId,
                };
                next = {
                  ...prev,
                  toolCalls: [...prev.toolCalls, entry],
                  markers: [...(prev.markers ?? []), marker],
                  inspectedFiles: paths.inspectedFiles,
                  editedFiles: paths.editedFiles,
                };
              }
              break;
            }
            case 'agent.tool_call_finished': {
              const toolCallId =
                typeof payload['toolCallId'] === 'string' ? payload['toolCallId'] : '';
              const isError = payload['isError'] === true;
              const existing = prev.toolCalls.find((tc) => tc.toolCallId === toolCallId);
              if (existing !== undefined) {
                next = {
                  ...prev,
                  toolCalls: prev.toolCalls.map((tc) =>
                    tc.toolCallId === toolCallId
                      ? { ...tc, output: payload['output'], isError, status: 'finished' }
                      : tc,
                  ),
                };
              } else {
                const toolName =
                  typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
                const category = (typeof payload['category'] === 'string'
                  ? payload['category']
                  : 'other') as ToolCategory;
                const hasInput = 'input' in payload && payload['input'] !== undefined;
                const entry: ToolCallEntry = {
                  toolCallId,
                  toolName,
                  category,
                  ...(hasInput ? { input: payload['input'] } : {}),
                  ...(payload['inputTruncated'] === true ? { inputTruncated: true } : {}),
                  outputDelta: '',
                  output: payload['output'],
                  isError,
                  status: 'finished',
                  rawPointer: parseRawPointer(payload['rawPointer']),
                };
                const wsId = prev.workspaceId ?? event.workspace_id;
                const paths = hasInput
                  ? mergePathsFromInput(
                      prev.inspectedFiles,
                      prev.editedFiles,
                      category,
                      toolName,
                      payload['input'],
                      wsId,
                    )
                  : { inspectedFiles: prev.inspectedFiles, editedFiles: prev.editedFiles ?? [] };
                const marker: StreamTimelineMarker = {
                  kind: 'tool',
                  atTextOffset: prev.text.length,
                  toolCallId,
                };
                next = {
                  ...prev,
                  toolCalls: [...prev.toolCalls, entry],
                  markers: [...(prev.markers ?? []), marker],
                  inspectedFiles: paths.inspectedFiles,
                  editedFiles: paths.editedFiles,
                };
              }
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
              const closedToolCalls = closeRunningToolCalls(prev.toolCalls);
              if (isSubtaskStream || channelId === null) {
                next = {
                  ...prev,
                  toolCalls: closedToolCalls,
                  status: 'completed',
                  finishedAt: event.created_at,
                };
              } else {
                const channelMsgs = state.messagesByChannel[channelId] ?? [];
                const alreadyPersisted = channelMsgs.some((m) => m.metadata?.runId === runId);
                if (alreadyPersisted) {
                  clearPendingPersistTimer(runId);
                  deleteLiveStream = true;
                } else {
                  next = {
                    ...prev,
                    toolCalls: closedToolCalls,
                    status: 'completed_pending_persist',
                    finishedAt: event.created_at,
                  };
                  const lastKnownMsgId =
                    channelMsgs.length > 0 ? channelMsgs[channelMsgs.length - 1]!.id : undefined;
                  schedulePendingPersist = { runId, channelId, lastKnownMsgId };
                }
              }
              break;
            }
            case 'agent.turn_failed': {
              clearPendingPersistTimer(runId);
              next = {
                ...prev,
                toolCalls: closeRunningToolCalls(prev.toolCalls),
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

          let nextLiveStreams: Readonly<Record<string, RunStreamBuffer>>;
          if (deleteLiveStream) {
            const copy = { ...state.liveStreamsByRunId };
            delete copy[runId];
            nextLiveStreams = copy;
          } else {
            nextLiveStreams = {
              ...state.liveStreamsByRunId,
              [runId]: next,
            };
          }

          return {
            liveStreamsByRunId: nextLiveStreams,
            ...(nextActiveRunsUpdate !== undefined
              ? { activeRunIdsByChannel: nextActiveRunsUpdate }
              : {}),
          };
        });

        if (schedulePendingPersist !== null) {
          const {
            runId: pendingRunId,
            channelId: pendingChannelId,
            lastKnownMsgId,
          } = schedulePendingPersist;
          clearPendingPersistTimer(pendingRunId);
          const timer = setTimeout(() => {
            pendingPersistTimersByRunId.delete(pendingRunId);
            const buf = get().liveStreamsByRunId[pendingRunId];
            if (buf?.status !== 'completed_pending_persist') {
              return;
            }
            const preCheckMsgs = get().messagesByChannel[pendingChannelId] ?? [];
            if (preCheckMsgs.some((m) => m.metadata?.runId === pendingRunId)) {
              set((s) => {
                if (s.liveStreamsByRunId[pendingRunId]?.status !== 'completed_pending_persist') {
                  return {};
                }
                const nextMap = { ...s.liveStreamsByRunId };
                delete nextMap[pendingRunId];
                return { liveStreamsByRunId: nextMap };
              });
              return;
            }
            void get()
              .loadMessages(pendingChannelId, lastKnownMsgId)
              .catch(() => [])
              .then(() => {
                const afterBuf = get().liveStreamsByRunId[pendingRunId];
                if (afterBuf?.status !== 'completed_pending_persist') {
                  return;
                }
                const channelMsgs = get().messagesByChannel[pendingChannelId] ?? [];
                const found = channelMsgs.some((m) => m.metadata?.runId === pendingRunId);
                set((s) => {
                  const latest = s.liveStreamsByRunId[pendingRunId];
                  if (latest?.status !== 'completed_pending_persist') {
                    return {};
                  }
                  if (found) {
                    const nextMap = { ...s.liveStreamsByRunId };
                    delete nextMap[pendingRunId];
                    return { liveStreamsByRunId: nextMap };
                  }
                  return {
                    liveStreamsByRunId: {
                      ...s.liveStreamsByRunId,
                      [pendingRunId]: {
                        ...latest,
                        status: 'failed',
                        failureReason: 'not_persisted',
                        errorMessage: '本轮响应未能完成落库，已保留当前输出供复制或重试。',
                      },
                    },
                  };
                });
              });
          }, PENDING_PERSIST_TIMEOUT_MS);
          pendingPersistTimersByRunId.set(pendingRunId, timer);
        }
      }
    },

    reset() {
      for (const runId of [...pendingPersistTimersByRunId.keys()]) {
        clearPendingPersistTimer(runId);
      }
      runAdapterIdByRunId.clear();
      set(toInitialChatSnapshot());
    },
  }));
}

export const useChatStore = createChatStore({
  getApiClient: getSharedApiClient,
});

registerSelectedChannelIdGetter(() => useChatStore.getState().selectedChannelId);
registerNavigationChannelHooks({
  getSelectedChannelId: () => useChatStore.getState().selectedChannelId,
  selectChannel: (channelId) => useChatStore.getState().selectChannel(channelId),
  subscribeSelectedChannelId: (listener) =>
    useChatStore.subscribe((state, prev) => {
      if (state.selectedChannelId !== prev.selectedChannelId) listener();
    }),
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
