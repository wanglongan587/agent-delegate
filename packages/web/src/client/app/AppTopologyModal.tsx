import type { Message, TaskRoutingReceipt } from '@agent-delegate/contracts';
import { type ReactElement, useMemo } from 'react';
import { DelegationFlowModal } from '../features/delegation-flow/index.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useAppStore } from '../shared/state/app-store.js';
import type { ConversationTopologyModalState, RunStreamBuffer } from '../shared/state/types.js';

interface ResolvedConversationTopologyTarget {
  readonly receipt: TaskRoutingReceipt;
  readonly status: 'running' | 'completed' | 'failed' | 'dryrun';
  readonly isolationMode: 'local' | 'worktree';
  readonly startedAt: string | null;
  readonly messageId: number | null;
}

function findPersistedTurnMessage(
  messages: readonly Message[],
  modalState: ConversationTopologyModalState,
): Message | null {
  if (modalState.runId !== null) {
    const byRunId = messages.find(
      (msg) =>
        (msg.senderType === 'agent' || msg.senderType === 'system') &&
        msg.metadata.planProposalRejected === undefined &&
        msg.metadata.runId === modalState.runId,
    );
    if (byRunId !== undefined) {
      return byRunId;
    }
  }
  if (modalState.baselineMessageId !== null) {
    const baseline = modalState.baselineMessageId;
    for (const msg of messages) {
      if (
        msg.id > baseline &&
        (msg.senderType === 'agent' || msg.senderType === 'system') &&
        msg.metadata.planProposalRejected === undefined &&
        msg.metadata.routingReceipt !== undefined
      ) {
        return msg;
      }
    }
  }
  return null;
}

function resolveConversationTopologyTarget(
  modalState: ConversationTopologyModalState,
  liveReceipt: TaskRoutingReceipt | undefined,
  channelLiveStreams: readonly RunStreamBuffer[],
  messages: readonly Message[],
): ResolvedConversationTopologyTarget {
  if (!modalState.followLive || modalState.messageId !== null) {
    return {
      receipt: modalState.receipt,
      status: modalState.turnStatus,
      isolationMode: modalState.isolationMode,
      startedAt: modalState.startedAt,
      messageId: modalState.messageId,
    };
  }

  const matchedPersisted = findPersistedTurnMessage(messages, modalState);
  if (matchedPersisted !== null) {
    return {
      receipt: matchedPersisted.metadata.routingReceipt ?? modalState.receipt,
      status: matchedPersisted.senderType === 'system' ? 'failed' : 'completed',
      isolationMode: modalState.isolationMode,
      startedAt: matchedPersisted.createdAt,
      messageId: matchedPersisted.id,
    };
  }

  const matchedStream =
    modalState.runId !== null
      ? channelLiveStreams.find((s) => s.runId === modalState.runId)
      : channelLiveStreams[channelLiveStreams.length - 1];
  if (matchedStream !== undefined) {
    return {
      receipt: liveReceipt ?? modalState.receipt,
      status: matchedStream.status === 'failed' ? 'failed' : 'running',
      isolationMode: modalState.isolationMode,
      startedAt: matchedStream.startedAt ?? modalState.startedAt,
      messageId: null,
    };
  }

  if (liveReceipt !== undefined) {
    return {
      receipt: liveReceipt,
      status: modalState.turnStatus,
      isolationMode: modalState.isolationMode,
      startedAt: modalState.startedAt,
      messageId: null,
    };
  }

  // Keep last known snapshot during brief store-sync gaps (e.g. receipt cleared before
  // message.created lands) or when aborted without a persisted message.
  return {
    receipt: modalState.receipt,
    status: modalState.turnStatus,
    isolationMode: modalState.isolationMode,
    startedAt: modalState.startedAt,
    messageId: null,
  };
}

export function AppTopologyModal(): ReactElement | null {
  const modalState = useAppStore((s) => s.topologyModalState);
  const closeTopologyModal = useAppStore((s) => s.closeTopologyModal);
  const latestRoutingReceiptByChannelId = useAppStore((s) => s.latestRoutingReceiptByChannelId);
  const activeRoutingGroupByScope = useAppStore((s) => s.activeRoutingGroupByScope);
  const rosterAgents = useAppStore((s) => s.rosterAgents);
  const doctorReport = useAppStore((s) => s.doctorReport);
  const driversModels = useAppStore((s) => s.driversModels);
  const selectedWorkspaceId = useAppStore((s) => s.selectedWorkspaceId);

  const channelsByWorkspace = useChatStore((s) => s.channelsByWorkspace);
  const messagesByChannel = useChatStore((s) => s.messagesByChannel);
  const liveStreamsByRunId = useChatStore((s) => s.liveStreamsByRunId);

  const targetChannelId = modalState?.channelId ?? null;
  const targetChannel = useMemo(() => {
    if (targetChannelId === null) return null;
    for (const list of Object.values(channelsByWorkspace)) {
      const hit = list.find((c) => c.id === targetChannelId);
      if (hit !== undefined) return hit;
    }
    return null;
  }, [targetChannelId, channelsByWorkspace]);

  const workspaceId = targetChannel?.workspaceId ?? selectedWorkspaceId;
  const resolvedGroup = useMemo(() => {
    const wsKey = workspaceId ?? '__global__';
    return (
      activeRoutingGroupByScope[wsKey]?.group ??
      activeRoutingGroupByScope['__global__']?.group ??
      null
    );
  }, [workspaceId, activeRoutingGroupByScope]);

  const messages = useMemo(
    () => (targetChannelId !== null ? (messagesByChannel[targetChannelId] ?? []) : []),
    [targetChannelId, messagesByChannel],
  );

  const channelLiveStreams = useMemo(() => {
    if (targetChannelId === null) return [];
    return Object.values(liveStreamsByRunId).filter((s) => s.channelId === targetChannelId);
  }, [targetChannelId, liveStreamsByRunId]);

  const liveReceipt =
    targetChannelId !== null ? latestRoutingReceiptByChannelId[targetChannelId] : undefined;

  const target = useMemo(() => {
    if (modalState === null) return null;
    return resolveConversationTopologyTarget(modalState, liveReceipt, channelLiveStreams, messages);
  }, [modalState, liveReceipt, channelLiveStreams, messages]);

  if (modalState === null || target === null) {
    return null;
  }

  const modalMode = modalState.mode ?? 'conversation';
  const isStudioDryRun = modalMode === 'studio';

  return (
    <DelegationFlowModal
      open
      onClose={closeTopologyModal}
      mode={modalMode}
      workspaceId={workspaceId}
      group={modalState.group ?? resolvedGroup}
      rosterAgents={rosterAgents}
      doctorReport={doctorReport}
      driversModels={driversModels}
      initialReceipt={isStudioDryRun ? null : target.receipt}
      {...(isStudioDryRun ? { dryRunReceipt: target.receipt } : {})}
      turnStatus={target.status}
      isolationMode={target.isolationMode}
      startedAt={target.startedAt}
      channelId={modalState.channelId}
      messageId={target.messageId}
      hidePinAction={modalState.hidePinAction}
    />
  );
}
