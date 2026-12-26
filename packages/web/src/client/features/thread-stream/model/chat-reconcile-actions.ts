import type { StoreApi } from 'zustand';
import type { RunStreamBuffer } from '../../../shared/state/types.js';
import {
  clearPendingPersistTimer,
  closeRunningToolCalls,
  findChannelWorkspace,
  isObjectRecord,
  mergeMessagesById,
  upsertChannel,
  type ChatStore,
  type ChatStoreActions,
  type ChatStoreDeps,
} from './chat-store-types.js';

type SetChat = StoreApi<ChatStore>['setState'];
type GetChat = StoreApi<ChatStore>['getState'];

export function createChatReconcileActions(
  set: SetChat,
  get: GetChat,
  deps: ChatStoreDeps,
): Pick<
  ChatStoreActions,
  | 'pruneTerminalStreams'
  | 'openSubtaskDrawer'
  | 'reconcileAfterDaemonReconnect'
  | 'resyncAfterReplayTruncated'
> {
  return {
    pruneTerminalStreams(channelId, options) {
      set((state) => {
        const nextStreams: Record<string, RunStreamBuffer> = {};
        let nextSubtaskMeta:
          | Record<string, { readonly planId: string; readonly subtaskId: string }>
          | undefined;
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
        if (!changed) return {};
        return {
          liveStreamsByRunId: nextStreams,
          ...(nextSubtaskMeta !== undefined
            ? { subtaskDriverRunMetaByRunId: nextSubtaskMeta }
            : {}),
        };
      });
    },

    openSubtaskDrawer(subtaskDrawerId, intent = 'default') {
      set((state) => ({
        subtaskDrawerId,
        subtaskDrawerFocusIntent: subtaskDrawerId === null ? 'default' : intent,
        subtaskDrawerFocusNonce:
          subtaskDrawerId === null
            ? state.subtaskDrawerFocusNonce
            : state.subtaskDrawerFocusNonce + 1,
      }));
    },

    async reconcileAfterDaemonReconnect(info) {
      const shouldClearAllRuns = info.daemonRestarted || info.serverActiveRunCount === 0;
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
            if (runs.length > 0) nextUnknown[chId] = true;
          }
          for (const buf of Object.values(state.liveStreamsByRunId)) {
            if (buf.status === 'running' && buf.channelId !== null) {
              nextUnknown[buf.channelId] = true;
            }
          }
          if (state.selectedChannelId !== null) nextUnknown[state.selectedChannelId] = true;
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
  };
}
