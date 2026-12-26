import { useSyncExternalStore } from 'react';
import { useAppStore } from './app-store.js';

interface NavigationChannelHooks {
  readonly getSelectedChannelId: () => string | null;
  readonly selectChannel: (channelId: string) => Promise<unknown>;
  readonly subscribeSelectedChannelId: (listener: () => void) => () => void;
}

let channelHooks: NavigationChannelHooks = {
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

let pendingScrollRestore: { readonly channelId: string; readonly scrollTop: number } | null = null;

export function consumePendingScrollRestore(channelId: string): number | null {
  if (pendingScrollRestore !== null && pendingScrollRestore.channelId === channelId) {
    const scrollTop = pendingScrollRestore.scrollTop;
    pendingScrollRestore = null;
    return scrollTop;
  }
  return null;
}

export function rememberNavigationOrigin(): void {
  const app = useAppStore.getState();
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

export function returnToNavigationOrigin(): boolean {
  const app = useAppStore.getState();
  const origin = app.navigationOrigin;
  if (origin === null) {
    return false;
  }
  return app.requestGuardedAction(() => {
    const latestApp = useAppStore.getState();
    latestApp.setNavigationOrigin(null);
    if (origin.channelId !== null && origin.scrollTop !== undefined) {
      pendingScrollRestore = { channelId: origin.channelId, scrollTop: origin.scrollTop };
    }
    if (origin.workspaceId !== null) {
      latestApp.selectWorkspace(origin.workspaceId);
    }
    latestApp.setActiveView(origin.activeView);
    if (origin.channelId !== null) {
      void channelHooks.selectChannel(origin.channelId).catch(() => {});
    }
  });
}
