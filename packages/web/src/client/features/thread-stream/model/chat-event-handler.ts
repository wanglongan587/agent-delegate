import type {
  Channel,
  ChannelMember,
  ChannelQueueUpdatedPayload,
  EventEnvelope,
  GroupRoutingDecisionPayload,
  GroupTurnStatePayload,
  Message,
  SubtaskRunOutputPayload,
} from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import { useAppStore } from '../../../shared/state/app-store.js';
import type { QueuedMessageItem, RunStreamBuffer } from '../../../shared/state/types.js';
import { handleAgentStreamEvent } from './chat-agent-event-handler.js';
import {
  clearPendingPersistTimer,
  closeRunningToolCalls,
  createEmptyStreamBuffer,
  isObjectRecord,
  selectAdjacentSiblingChannel,
  upsertChannel,
  upsertMember,
  upsertMessage,
  type ChatStore,
} from './chat-store-types.js';

type SetChat = StoreApi<ChatStore>['setState'];
type GetChat = StoreApi<ChatStore>['getState'];

export function handleChatDomainEvent(
  event: EventEnvelope,
  set: SetChat,
  get: GetChat,
  runAdapterIdByRunId: Map<string, string>,
  recordRunAdapterId: (runId: string, adapterId: string) => void,
): void {
  const payload = event.payload;
  switch (event.event_type) {
    case 'workspace.deleted': {
      const workspaceId =
        isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
          ? payload['workspaceId']
          : event.workspace_id;
      if (typeof workspaceId === 'string' && workspaceId.length > 0) {
        const wsChannels = get().channelsByWorkspace[workspaceId] ?? [];
        const removedChannelIds = new Set(wsChannels.map((c) => c.id));
        const omitChannels = <T>(map: Readonly<Record<string, T>>): Readonly<Record<string, T>> => {
          let changed = false;
          const next: Record<string, T> = {};
          for (const [k, v] of Object.entries(map)) {
            if (removedChannelIds.has(k)) {
              changed = true;
              continue;
            }
            next[k] = v;
          }
          return changed ? next : map;
        };

        let nextSelectedToLoad: string | null = null;
        set((state) => {
          const nextChannelsByWs: Record<string, readonly Channel[]> = {};
          for (const [wsId, list] of Object.entries(state.channelsByWorkspace)) {
            if (wsId !== workspaceId) {
              nextChannelsByWs[wsId] = list;
            }
          }
          const selectedRemoved =
            state.selectedChannelId !== null && removedChannelIds.has(state.selectedChannelId);
          let nextSelectedChannelId = state.selectedChannelId;
          if (selectedRemoved) {
            const nextWsId = useAppStore.getState().selectedWorkspaceId;
            const fallbackChannels = nextWsId !== null ? (nextChannelsByWs[nextWsId] ?? []) : [];
            nextSelectedChannelId = fallbackChannels[0]?.id ?? null;
            nextSelectedToLoad = nextSelectedChannelId;
          }
          const nextStreams: Record<string, RunStreamBuffer> = {};
          let streamsChanged = false;
          for (const [rId, buf] of Object.entries(state.liveStreamsByRunId)) {
            if (
              buf.workspaceId === workspaceId ||
              (buf.channelId !== null && removedChannelIds.has(buf.channelId))
            ) {
              clearPendingPersistTimer(rId);
              streamsChanged = true;
              continue;
            }
            nextStreams[rId] = buf;
          }
          return {
            channelsByWorkspace: nextChannelsByWs,
            selectedChannelId: nextSelectedChannelId,
            channelMembers: omitChannels(state.channelMembers),
            channelSessions: omitChannels(state.channelSessions),
            messagesByChannel: omitChannels(state.messagesByChannel),
            routingStatusByChannel: omitChannels(state.routingStatusByChannel),
            activeRunIdsByChannel: omitChannels(state.activeRunIdsByChannel),
            queuedCountByChannel: omitChannels(state.queuedCountByChannel),
            queuedItemsByChannel: omitChannels(state.queuedItemsByChannel),
            draftByChannelId: omitChannels(state.draftByChannelId),
            draftVersionByChannelId: omitChannels(state.draftVersionByChannelId),
            roomMentionDraftByChannelId: omitChannels(state.roomMentionDraftByChannelId),
            pendingSubmissionByChannelId: omitChannels(state.pendingSubmissionByChannelId),
            pendingQueueRequestsByChannelId: omitChannels(state.pendingQueueRequestsByChannelId),
            queueUnknownAfterReconnectByChannelId: omitChannels(
              state.queueUnknownAfterReconnectByChannelId,
            ),
            abortingByChannelId: omitChannels(state.abortingByChannelId),
            composerErrorByChannelId: omitChannels(state.composerErrorByChannelId),
            composerNoticeByChannelId: omitChannels(state.composerNoticeByChannelId),
            ...(streamsChanged ? { liveStreamsByRunId: nextStreams } : {}),
            ...(selectedRemoved ? { subtaskDrawerId: null } : {}),
          };
        });
        if (
          nextSelectedToLoad !== null &&
          get().messagesByChannel[nextSelectedToLoad] === undefined
        ) {
          void get()
            .selectChannel(nextSelectedToLoad)
            .catch(() => {});
        }
      }
      break;
    }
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
          void get()
            .selectChannel(fallbackSiblingId)
            .catch(() => {});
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
            [member.channelId]: upsertMember(state.channelMembers[member.channelId] ?? [], member),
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
        if (msgRunId !== null) clearPendingPersistTimer(msgRunId);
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
                      { kind: 'steer', atTextOffset: buf.text.length, messageId: message.id },
                    ],
                  };
                }
              }
            }
          }

          let nextActiveRunsUpdate: ChatStore['activeRunIdsByChannel'] | undefined;
          if (msgRunId !== null) {
            runAdapterIdByRunId.delete(msgRunId);
            const sourceMap = nextStreams ?? state.liveStreamsByRunId;
            if (msgRunId in sourceMap) {
              nextStreams ??= { ...state.liveStreamsByRunId };
              delete nextStreams[msgRunId];
            }
            const curRuns = state.activeRunIdsByChannel[message.channelId] ?? [];
            if (curRuns.includes(msgRunId)) {
              nextActiveRunsUpdate = {
                ...state.activeRunIdsByChannel,
                [message.channelId]: curRuns.filter((id) => id !== msgRunId),
              };
            }
          }

          return {
            messagesByChannel: {
              ...state.messagesByChannel,
              [message.channelId]: nextMessages,
            },
            ...(nextStreams !== undefined ? { liveStreamsByRunId: nextStreams } : {}),
            ...(nextActiveRunsUpdate !== undefined
              ? { activeRunIdsByChannel: nextActiveRunsUpdate }
              : {}),
          };
        });
        if (message.senderType === 'user') get().pruneTerminalStreams(message.channelId);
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
              [turnState.channelId]: { ...prevStatus, turnState },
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
            queuedItemsByChannel: { ...state.queuedItemsByChannel, [typed.channelId]: nextItems },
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
        const channelId =
          typeof event.channel_id === 'string' && event.channel_id.length > 0
            ? event.channel_id
            : null;
        const isSubtaskSession = sessionId.startsWith('sub_');
        if (typeof runId === 'string' && runId.length > 0 && adapterId !== undefined) {
          recordRunAdapterId(runId, adapterId);
        }
        if (
          sessionId.length > 0 ||
          (typeof runId === 'string' && (adapterId !== undefined || channelId !== null))
        ) {
          set((state) => {
            let changed = false;
            const nextStreams: Record<string, RunStreamBuffer> = {};
            for (const [rId, buf] of Object.entries(state.liveStreamsByRunId)) {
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
            const isKnownSubtask =
              isSubtaskSession ||
              (typeof runId === 'string' && state.subtaskDriverRunMetaByRunId[runId] !== undefined);
            if (
              typeof runId === 'string' &&
              runId.length > 0 &&
              channelId !== null &&
              !isKnownSubtask &&
              nextStreams[runId] === undefined
            ) {
              const seeded = createEmptyStreamBuffer(runId, sessionId, event);
              nextStreams[runId] = adapterId !== undefined ? { ...seeded, adapterId } : seeded;
              changed = true;
            }

            let nextActiveRunsUpdate: ChatStore['activeRunIdsByChannel'] | undefined;
            if (
              typeof runId === 'string' &&
              runId.length > 0 &&
              channelId !== null &&
              !isKnownSubtask
            ) {
              const curRuns = state.activeRunIdsByChannel[channelId] ?? [];
              if (!curRuns.includes(runId)) {
                nextActiveRunsUpdate = {
                  ...state.activeRunIdsByChannel,
                  [channelId]: [...curRuns, runId],
                };
              }
            }

            if (!changed && nextActiveRunsUpdate === undefined) {
              return {};
            }
            return {
              ...(changed ? { liveStreamsByRunId: nextStreams } : {}),
              ...(nextActiveRunsUpdate !== undefined
                ? { activeRunIdsByChannel: nextActiveRunsUpdate }
                : {}),
            };
          });
        }
      }
      break;
    }
    case 'run.failed':
    case 'run.aborted':
    case 'run.timed_out':
    case 'run.completed': {
      if (isObjectRecord(payload)) {
        const runId =
          typeof payload['runId'] === 'string' && payload['runId'].length > 0
            ? payload['runId']
            : event.run_id;
        const adapterId =
          typeof payload['adapterId'] === 'string' && payload['adapterId'].length > 0
            ? payload['adapterId']
            : undefined;
        const errorText =
          typeof payload['error'] === 'string' && payload['error'].trim().length > 0
            ? payload['error']
            : null;
        if (typeof runId === 'string' && runId.length > 0) {
          if (adapterId !== undefined) {
            recordRunAdapterId(runId, adapterId);
          }
          set((state) => {
            const existing = state.liveStreamsByRunId[runId];
            const channelId = existing?.channelId ?? event.channel_id;
            let nextStreams: Record<string, RunStreamBuffer> | undefined;
            if (existing !== undefined) {
              if (event.event_type === 'run.completed') {
                const alreadyPersisted =
                  channelId !== null &&
                  (state.messagesByChannel[channelId] ?? []).some(
                    (m) => m.metadata?.runId === runId,
                  );
                if (alreadyPersisted) {
                  nextStreams = { ...state.liveStreamsByRunId };
                  delete nextStreams[runId];
                } else if (existing.status === 'running') {
                  nextStreams = {
                    ...state.liveStreamsByRunId,
                    [runId]: {
                      ...existing,
                      ...(adapterId !== undefined && existing.adapterId === undefined
                        ? { adapterId }
                        : {}),
                      toolCalls: closeRunningToolCalls(existing.toolCalls),
                      status: 'completed_pending_persist',
                      finishedAt: event.created_at,
                    },
                  };
                }
              } else if (existing.status === 'running') {
                const reason =
                  event.event_type === 'run.aborted'
                    ? 'aborted'
                    : event.event_type === 'run.timed_out'
                      ? 'timed_out'
                      : 'error';
                nextStreams = {
                  ...state.liveStreamsByRunId,
                  [runId]: {
                    ...existing,
                    ...(adapterId !== undefined && existing.adapterId === undefined
                      ? { adapterId }
                      : {}),
                    toolCalls: closeRunningToolCalls(existing.toolCalls),
                    status: 'failed',
                    failureReason: existing.failureReason ?? reason,
                    errorMessage:
                      existing.errorMessage ??
                      errorText ??
                      (reason === 'aborted'
                        ? '本轮已停止。'
                        : reason === 'timed_out'
                          ? '本轮执行超时。'
                          : '对话轮次执行失败'),
                    finishedAt: event.created_at,
                  },
                };
              } else if (adapterId !== undefined && existing.adapterId === undefined) {
                nextStreams = {
                  ...state.liveStreamsByRunId,
                  [runId]: { ...existing, adapterId },
                };
              }
            }

            let nextActiveRunsUpdate: ChatStore['activeRunIdsByChannel'] | undefined;
            if (channelId !== null) {
              const curRuns = state.activeRunIdsByChannel[channelId] ?? [];
              if (curRuns.includes(runId)) {
                nextActiveRunsUpdate = {
                  ...state.activeRunIdsByChannel,
                  [channelId]: curRuns.filter((id) => id !== runId),
                };
              }
            }

            if (nextStreams === undefined && nextActiveRunsUpdate === undefined) {
              return {};
            }
            return {
              ...(nextStreams !== undefined ? { liveStreamsByRunId: nextStreams } : {}),
              ...(nextActiveRunsUpdate !== undefined
                ? { activeRunIdsByChannel: nextActiveRunsUpdate }
                : {}),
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
    handleAgentStreamEvent(event, payload, set, get, runAdapterIdByRunId);
  }
}
