import { useAppStore } from './app-store.js';
import { captureNavigationOrigin, channelHooks } from './navigation-channel.js';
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
  captureNavigationOrigin(useAppStore.getState());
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
      const channelId = origin.channelId;
      if (channelHooks.getSelectedChannelId() !== channelId)
        void channelHooks.selectChannel(channelId).catch(() => {});
      globalThis.requestAnimationFrame?.(() => {
        if (
          useAppStore.getState().activeView === 'workspaces' &&
          channelHooks.getSelectedChannelId() === channelId
        ) {
          globalThis.document?.getElementById('composer-input')?.focus({ preventScroll: true });
        }
      });
    }
  });
}
