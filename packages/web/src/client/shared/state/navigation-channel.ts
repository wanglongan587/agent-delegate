import { useSyncExternalStore } from 'react';
import type { AppStoreSnapshot } from './types.js';
import type { AppStoreActions } from './app-store-types.js';

interface NavigationChannelHooks {
  readonly getSelectedChannelId: () => string | null;
  readonly selectChannel: (channelId: string) => Promise<unknown>;
  readonly subscribeSelectedChannelId: (listener: () => void) => () => void;
}

export let channelHooks: NavigationChannelHooks = {
  getSelectedChannelId: () => null,
  selectChannel: async () => undefined,
  subscribeSelectedChannelId: () => () => undefined,
};

const hookSwapListeners = new Set<() => void>();

export function registerNavigationChannelHooks(hooks: NavigationChannelHooks): void {
  channelHooks = hooks;
  for (const listener of hookSwapListeners) {
    listener();
  }
}

export function useNavigationSelectedChannelId(): string | null {
  return useSyncExternalStore(
    (onStoreChange) => {
      hookSwapListeners.add(onStoreChange);
      const unsub = channelHooks.subscribeSelectedChannelId(onStoreChange);
      return () => {
        hookSwapListeners.delete(onStoreChange);
        unsub();
      };
    },
    () => channelHooks.getSelectedChannelId(),
    () => null,
  );
}

export function captureNavigationOrigin(app: AppStoreSnapshot & AppStoreActions): void {
  const selectedChannelId = channelHooks.getSelectedChannelId();
  if (app.activeView === 'inbox') {
    app.setNavigationOrigin({
      workspaceId: app.selectedWorkspaceId,
      channelId: null,
      activeView: 'inbox',
    });
    return;
  }
  if (app.activeView === 'workspaces' && selectedChannelId !== null) {
    const streamEl =
      typeof globalThis.document !== 'undefined'
        ? globalThis.document.getElementById('center-stream')
        : null;
    const scrollTop = streamEl !== null ? streamEl.scrollTop : undefined;
    app.setNavigationOrigin({
      workspaceId: app.selectedWorkspaceId,
      channelId: selectedChannelId,
      activeView: 'workspaces',
      ...(scrollTop !== undefined ? { scrollTop } : {}),
    });
  }
}
