import type { EventEnvelope, ToolCategory } from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import type {
  ChatStoreSnapshot,
  RunStreamBuffer,
  StreamTimelineMarker,
  ToolCallEntry,
} from '../../../shared/state/types.js';
import {
  clearPendingPersistTimer,
  closeRunningToolCalls,
  createEmptyStreamBuffer,
  mergePathsFromInput,
  parseRawPointer,
  PENDING_PERSIST_TIMEOUT_MS,
  pendingPersistTimersByRunId,
  type ChatStore,
} from './chat-store-types.js';

type SetChat = StoreApi<ChatStore>['setState'];
type GetChat = StoreApi<ChatStore>['getState'];

export function handleAgentStreamEvent(
  event: EventEnvelope,
  payload: Record<string, unknown>,
  set: SetChat,
  get: GetChat,
  runAdapterIdByRunId: Map<string, string>,
): void {
  const runId = typeof payload['runId'] === 'string' ? payload['runId'] : event.run_id;
  const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
  if (typeof runId !== 'string' || runId.length === 0) return;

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
        const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
        const category = (
          typeof payload['category'] === 'string' ? payload['category'] : 'other'
        ) as ToolCategory;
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
        const delta = typeof payload['outputDelta'] === 'string' ? payload['outputDelta'] : '';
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
          const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
          const category = (
            typeof payload['category'] === 'string' ? payload['category'] : 'other'
          ) as ToolCategory;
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
          const toolName = typeof payload['toolName'] === 'string' ? payload['toolName'] : 'tool';
          const category = (
            typeof payload['category'] === 'string' ? payload['category'] : 'other'
          ) as ToolCategory;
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
            ...(typeof payload['costUsd'] === 'number' ? { costUsd: payload['costUsd'] } : {}),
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
          failureReason: typeof payload['reason'] === 'string' ? payload['reason'] : 'error',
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
      nextLiveStreams = { ...state.liveStreamsByRunId, [runId]: next };
    }

    return {
      liveStreamsByRunId: nextLiveStreams,
      ...(nextActiveRunsUpdate !== undefined ? { activeRunIdsByChannel: nextActiveRunsUpdate } : {}),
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
      if (buf?.status !== 'completed_pending_persist') return;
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
          if (afterBuf?.status !== 'completed_pending_persist') return;
          const channelMsgs = get().messagesByChannel[pendingChannelId] ?? [];
          const found = channelMsgs.some((m) => m.metadata?.runId === pendingRunId);
          set((s) => {
            const latest = s.liveStreamsByRunId[pendingRunId];
            if (latest?.status !== 'completed_pending_persist') return {};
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
