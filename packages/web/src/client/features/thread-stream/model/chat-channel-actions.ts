import type { Channel } from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import { useAppStore } from '../../../shared/state/app-store.js';
import type { QueuedMessageItem, RunStreamBuffer } from '../../../shared/state/types.js';
import {
  clearPendingPersistTimer,
  closeRunningToolCalls,
  mergeMessagesById,
  selectAdjacentSiblingChannel,
  upsertChannel,
  upsertMember,
  upsertMessage,
  type ChatStore,
  type ChatStoreActions,
  type ChatStoreDeps,
  type PendingChannelSubmission,
} from './chat-store-types.js';

type SetChat = StoreApi<ChatStore>['setState'];
type GetChat = StoreApi<ChatStore>['getState'];

let nextChannelSubmissionToken = 1;

export function createChatChannelActions(
  set: SetChat,
  get: GetChat,
  deps: ChatStoreDeps,
): Pick<
  ChatStoreActions,
  | 'loadWorkspaceChannels'
  | 'selectChannel'
  | 'createChannel'
  | 'upsertChannelRecord'
  | 'updateChannel'
  | 'updateGroupRoom'
  | 'deleteChannel'
  | 'addChannelMember'
  | 'updateChannelMember'
  | 'removeChannelMember'
  | 'loadMessages'
  | 'sendMessage'
  | 'steerChannel'
  | 'queueChannelMessage'
  | 'abortChannel'
  | 'setChannelDraft'
  | 'clearChannelDraft'
  | 'clearChannelDraftIfVersion'
  | 'setRoomMentionDraft'
  | 'consumeRoomMentionDraft'
  | 'beginChannelSubmission'
  | 'completeChannelSubmission'
  | 'beginChannelAbort'
  | 'finishChannelAbort'
  | 'setChannelComposerError'
  | 'setChannelComposerNotice'
> {
  return {
    async loadWorkspaceChannels(workspaceId) {
      const api = deps.getApiClient();
      set({ loadingChannels: true, error: null });
      try {
        const res = await api.listChannels(workspaceId);
        if (useAppStore.getState().isWorkspaceUnavailable(workspaceId)) {
          set({ loadingChannels: false });
          return [];
        }
        set((state) => ({
          channelsByWorkspace: { ...state.channelsByWorkspace, [workspaceId]: res.channels },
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
      if (channelId === null) return;
      const api = deps.getApiClient();
      set({ loadingMessages: true, error: null });
      try {
        const [detail, messagesRes] = await Promise.all([
          api.getChannel(channelId),
          api.listMessages(channelId, { limit: 200 }),
        ]);
        const workspaceId = detail.channel.workspaceId;
        if (useAppStore.getState().isWorkspaceUnavailable(workspaceId)) {
          set({ loadingMessages: false });
          return;
        }
        set((state) => ({
          channelsByWorkspace: {
            ...state.channelsByWorkspace,
            [workspaceId]: upsertChannel(
              state.channelsByWorkspace[workspaceId] ?? [],
              detail.channel,
            ),
          },
          channelMembers: { ...state.channelMembers, [channelId]: detail.members },
          channelSessions: { ...state.channelSessions, [channelId]: detail.sessions },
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
        await get()
          .selectChannel(fallbackSiblingId)
          .catch(() => {});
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
          [channelId]: mergeMessagesById(state.messagesByChannel[channelId] ?? [], res.messages),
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
              ? { queuedCountByChannel: { ...state.queuedCountByChannel, [channelId]: 0 } }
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
      return deps.getApiClient().steerChannel(channelId, body);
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
            queuedCountByChannel: { ...state.queuedCountByChannel, [channelId]: res.queuedCount },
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
          if (prevCount <= 1) delete nextPending[channelId];
          else nextPending[channelId] = prevCount - 1;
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
          queuedCountByChannel: { ...state.queuedCountByChannel, [channelId]: 0 },
          queuedItemsByChannel: { ...state.queuedItemsByChannel, [channelId]: [] },
          queueUnknownAfterReconnectByChannelId: nextUnknown,
          activeRunIdsByChannel: { ...state.activeRunIdsByChannel, [channelId]: [] },
          liveStreamsByRunId: nextStreams,
        };
      });
      return res;
    },

    setChannelDraft(channelId, draft) {
      set((state) => {
        if ((state.draftByChannelId[channelId] ?? '') === draft) return state;
        return {
          draftByChannelId: { ...state.draftByChannelId, [channelId]: draft },
          draftVersionByChannelId: {
            ...state.draftVersionByChannelId,
            [channelId]: (state.draftVersionByChannelId[channelId] ?? 0) + 1,
          },
        };
      });
    },

    clearChannelDraft(channelId) {
      set((state) => {
        if (!(channelId in state.draftByChannelId)) return state;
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
      if (currentVersion !== expectedVersion) return false;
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
      if (state.pendingSubmissionByChannelId[channelId] !== undefined) return null;
      const entry: PendingChannelSubmission = {
        token: nextChannelSubmissionToken++,
        kind,
        submittedVersion: state.draftVersionByChannelId[channelId] ?? 0,
      };
      set((prev) => ({
        pendingSubmissionByChannelId: { ...prev.pendingSubmissionByChannelId, [channelId]: entry },
        composerErrorByChannelId: { ...prev.composerErrorByChannelId, [channelId]: null },
        composerNoticeByChannelId: { ...prev.composerNoticeByChannelId, [channelId]: null },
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
        if (nextPending[channelId]?.token === token) delete nextPending[channelId];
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
      if (get().abortingByChannelId[channelId] === true) return false;
      set((prev) => ({
        abortingByChannelId: { ...prev.abortingByChannelId, [channelId]: true },
        composerErrorByChannelId: { ...prev.composerErrorByChannelId, [channelId]: null },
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
  };
}
