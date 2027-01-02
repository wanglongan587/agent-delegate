import { create } from 'zustand';
import {
  getSharedApiClient,
  registerDaemonReconnectedListener,
  registerDomainEventListener,
  registerReplayTruncatedListener,
  registerSelectedChannelIdGetter,
} from '../../../shared/state/app-store.js';
import { registerNavigationChannelHooks } from '../../../shared/state/navigation-channel.js';
import { createChatChannelActions } from './chat-channel-actions.js';
import { handleChatDomainEvent } from './chat-event-handler.js';
import { createChatReconcileActions } from './chat-reconcile-actions.js';
import {
  clearPendingPersistTimer,
  pendingPersistTimersByRunId,
  toInitialChatSnapshot,
  type ChatStore,
  type ChatStoreDeps,
} from './chat-store-types.js';

export function createChatStore(deps: ChatStoreDeps) {
  const runAdapterIdByRunId = new Map<string, string>();
  const recordRunAdapterId = (runId: string, adapterId: string): void => {
    runAdapterIdByRunId.set(runId, adapterId);
    if (runAdapterIdByRunId.size > 200) {
      const oldest = runAdapterIdByRunId.keys().next().value;
      if (oldest !== undefined) runAdapterIdByRunId.delete(oldest);
    }
  };

  return create<ChatStore>()((set, get) => ({
    ...toInitialChatSnapshot(),
    ...createChatChannelActions(set, get, deps),
    ...createChatReconcileActions(set, get, deps),
    handleDomainEvent(event) {
      handleChatDomainEvent(event, set, get, runAdapterIdByRunId, recordRunAdapterId);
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
