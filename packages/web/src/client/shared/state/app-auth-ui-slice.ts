import { bootstrapTokenFromLocation, clearStoredToken, setStoredToken } from '../api/auth.js';
import { getTauriDaemonConnection, listenDaemonReconnected } from '../api/desktop-bridge.js';
import { clearInFlightDiffRequests } from '../lib/diff-adapter.js';
import {
  type AppStoreActions,
  applyThemePreferenceToDocument,
  type AppStoreSliceContext,
  clampDiffPaneWidth,
  toInitialAppSnapshot,
} from './app-store-types.js';
import type { ClientNotification, ThemePreference } from './types.js';

let notificationSeq = 0;

type AppAuthUiSliceKeys =
  | 'setToken'
  | 'tickClock'
  | 'bootstrapAuth'
  | 'loginWithToken'
  | 'logout'
  | 'setWsStatus'
  | 'setTheme'
  | 'setThemePreference'
  | 'cycleThemePreference'
  | 'setActiveView'
  | 'setSettingsSection'
  | 'setPendingRosterAgentId'
  | 'setPendingEngineAdapterId'
  | 'setRoomMembersModalOpen'
  | 'setUnsavedDraftSource'
  | 'requestGuardedAction'
  | 'cancelPendingGuardAction'
  | 'confirmDiscardPendingGuardAction'
  | 'openSettings'
  | 'exitSettings'
  | 'setNavigationOrigin'
  | 'setSidebarCollapsed'
  | 'setMobileDrawerOpen'
  | 'setSplitActivePane'
  | 'setDiffPaneCollapsed'
  | 'setDiffPaneWidth'
  | 'openTopologySidebar'
  | 'closeTopologySidebar'
  | 'clearPinnedTopologySelection'
  | 'openTopologyModal'
  | 'closeTopologyModal'
  | 'setComposerDraft'
  | 'setFocusedDiffFilePath'
  | 'setWorkspaceImportOpen'
  | 'setRightTab'
  | 'setRightPanelOpen'
  | 'pushNotification'
  | 'dismissNotification'
  | 'reset';

export function buildAppAuthUiSlice(
  ctx: AppStoreSliceContext,
): Pick<AppStoreActions, AppAuthUiSliceKeys> {
  const { deps, set, get } = ctx;

  return {
    setToken(token) {
      set({ token });
    },

    tickClock(nowMs) {
      set({ clockNowMs: nowMs ?? Date.now() });
    },

    async bootstrapAuth() {
      set({ authStatus: 'checking', authError: null });

      try {
        const tauriConn = await getTauriDaemonConnection();
        if (tauriConn !== null && tauriConn.token.trim().length > 0) {
          deps.getApiClient().setBaseUrl(tauriConn.baseUrl);
          deps.getWsClient?.().setWsUrl(tauriConn.wsUrl);

          if (!ctx.listeningReconnect) {
            ctx.listeningReconnect = true;
            void listenDaemonReconnected(() => {
              void (async () => {
                try {
                  const fresh = await getTauriDaemonConnection();
                  if (fresh !== null && fresh.token.trim().length > 0) {
                    deps.getApiClient().setBaseUrl(fresh.baseUrl);
                    deps.getWsClient?.().setWsUrl(fresh.wsUrl);
                    const ok = await get().loginWithToken(fresh.token);
                    if (ok) {
                      await get().loadInitialData();
                      await ctx.notifyDaemonReconnected(true);
                    }
                  }
                } catch (err) {
                  get().pushNotification(
                    'error',
                    '后台引擎重连失败',
                    err instanceof Error ? err.message : '无法读取重启后的后台引擎连接信息。',
                  );
                }
              })();
            }).then((unlisten) => {
              ctx.unlistenDaemonReconnect = unlisten;
            });
          }

          const ok = await get().loginWithToken(tauriConn.token);
          return ok ? tauriConn.token : null;
        }
      } catch (err) {
        set({
          token: null,
          authStatus: 'invalid_token',
          authError: err instanceof Error ? err.message : '桌面引擎连接失败。',
        });
        return null;
      }

      const token = bootstrapTokenFromLocation();
      if (token === null) {
        set({ token: null, authStatus: 'unauthenticated', authError: null });
        return null;
      }
      set({ token });
      try {
        const health = await deps.getApiClient().getHealth();
        const daemonRestarted = ctx.recordHealthAndDetectRestart(health);
        set({
          health,
          latestSeqId: Math.max(get().latestSeqId, health.latestSeqId),
          authStatus: 'authenticated',
          authError: null,
        });
        deps.onAuthenticated?.(token);
        if (daemonRestarted) {
          void ctx.notifyDaemonReconnected(true);
        }
        return token;
      } catch (err) {
        clearStoredToken();
        set({
          token: null,
          authStatus: 'invalid_token',
          authError: err instanceof Error ? err.message : '令牌校验失败。',
        });
        return null;
      }
    },

    async loginWithToken(rawToken) {
      const trimmed = rawToken.trim();
      if (trimmed.length === 0) {
        set({ authStatus: 'invalid_token', authError: '守护进程令牌不能为空。' });
        return false;
      }
      set({ authStatus: 'checking', authError: null, token: trimmed });
      try {
        const health = await deps.getApiClient().getHealth();
        const daemonRestarted = ctx.recordHealthAndDetectRestart(health);
        setStoredToken(trimmed);
        set({
          token: trimmed,
          health,
          latestSeqId: Math.max(get().latestSeqId, health.latestSeqId),
          authStatus: 'authenticated',
          authError: null,
        });
        deps.onAuthenticated?.(trimmed);
        if (daemonRestarted) {
          void ctx.notifyDaemonReconnected(true);
        }
        return true;
      } catch (err) {
        clearStoredToken();
        set({
          token: null,
          authStatus: 'invalid_token',
          authError: err instanceof Error ? err.message : '守护进程令牌无效。',
        });
        return false;
      }
    },

    logout(reason) {
      clearStoredToken();
      ctx.trackedRuntimeRunIds.clear();
      ctx.finishedRuntimeRunIds.clear();
      set({
        token: null,
        authStatus: reason ? 'invalid_token' : 'unauthenticated',
        authError: reason ?? null,
        wsStatus: 'DISCONNECTED',
      });
      deps.onLoggedOut?.();
    },

    setWsStatus(wsStatus, latestSeqId) {
      const prevStatus = get().wsStatus;
      const wasPreviouslyConnected = ctx.hadConnectedWsBefore;
      if (wsStatus === 'LIVE' || wsStatus === 'REPLAYING') {
        ctx.hadConnectedWsBefore = true;
      }
      set((state) => ({
        wsStatus,
        latestSeqId:
          latestSeqId !== undefined ? Math.max(state.latestSeqId, latestSeqId) : state.latestSeqId,
      }));
      const transitionedToConnected =
        (prevStatus === 'DISCONNECTED' || prevStatus === 'CONNECTING') &&
        (wsStatus === 'REPLAYING' || wsStatus === 'LIVE');
      if (transitionedToConnected && get().authStatus === 'authenticated') {
        void (async () => {
          try {
            const health = await deps.getApiClient().getHealth();
            const daemonRestarted = ctx.recordHealthAndDetectRestart(health);
            set((state) => ({
              health,
              latestSeqId: Math.max(state.latestSeqId, health.latestSeqId),
            }));
            if (daemonRestarted || wasPreviouslyConnected) {
              await ctx.notifyDaemonReconnected(daemonRestarted);
            }
          } catch {
            if (wasPreviouslyConnected) {
              await ctx.notifyDaemonReconnected(false);
            }
          }
        })();
      }
    },

    setTheme(theme) {
      const effective = applyThemePreferenceToDocument(theme);
      set({ theme: effective, themePreference: theme });
    },

    setThemePreference(themePreference) {
      const theme = applyThemePreferenceToDocument(themePreference);
      set({ themePreference, theme });
    },

    cycleThemePreference() {
      const order: readonly ThemePreference[] = ['system', 'light', 'dark'];
      const current = get().themePreference;
      const next = order[(order.indexOf(current) + 1) % order.length] ?? 'light';
      get().setThemePreference(next);
    },

    setActiveView(activeView) {
      set({ activeView, mobileDrawerOpen: false });
    },

    setSettingsSection(settingsSection) {
      set({ settingsSection });
    },

    setPendingRosterAgentId(pendingRosterAgentId) {
      set({ pendingRosterAgentId });
    },

    setPendingEngineAdapterId(pendingEngineAdapterId) {
      set({ pendingEngineAdapterId });
    },

    setRoomMembersModalOpen(roomMembersModalOpen) {
      set({ roomMembersModalOpen });
    },

    setUnsavedDraftSource(unsavedDraftSource) {
      set({ unsavedDraftSource });
    },

    requestGuardedAction(action) {
      const state = get();
      if (state.unsavedDraftSource === null) {
        action();
        return true;
      }
      set({ pendingGuardAction: action });
      return false;
    },

    cancelPendingGuardAction() {
      set({ pendingGuardAction: null });
    },

    confirmDiscardPendingGuardAction() {
      const pending = get().pendingGuardAction;
      set({ unsavedDraftSource: null, pendingGuardAction: null });
      if (pending !== null) {
        pending();
      }
    },

    openSettings(section, options) {
      set((state) => ({
        activeView: 'settings',
        settingsSection: section ?? state.settingsSection,
        pendingRosterAgentId:
          options?.roleId !== undefined ? options.roleId : state.pendingRosterAgentId,
        pendingEngineAdapterId:
          options?.adapterId !== undefined ? options.adapterId : state.pendingEngineAdapterId,
        returnViewFromSettings:
          state.activeView !== 'settings' ? state.activeView : state.returnViewFromSettings,
        mobileDrawerOpen: false,
      }));
    },

    exitSettings() {
      set((state) => ({
        activeView:
          state.returnViewFromSettings === 'settings' ? 'workspaces' : state.returnViewFromSettings,
        pendingRosterAgentId: null,
        pendingEngineAdapterId: null,
        unsavedDraftSource: state.unsavedDraftSource === 'roster' ? null : state.unsavedDraftSource,
        pendingGuardAction: null,
        mobileDrawerOpen: false,
      }));
    },

    setNavigationOrigin(navigationOrigin) {
      set({ navigationOrigin });
    },

    setSidebarCollapsed(sidebarCollapsed) {
      set({ sidebarCollapsed });
    },

    setMobileDrawerOpen(mobileDrawerOpen) {
      set({ mobileDrawerOpen });
    },

    setSplitActivePane(splitActivePane) {
      set({ splitActivePane });
    },

    setDiffPaneCollapsed(diffPaneCollapsed, options) {
      set({
        diffPaneCollapsed,
        rightPanelOpen: !diffPaneCollapsed,
        diffPaneExplicitlyCollapsed: diffPaneCollapsed ? (options?.explicit ?? true) : false,
        ...(!diffPaneCollapsed ? { topologySidebarOpen: false } : {}),
      });
    },

    setDiffPaneWidth(width) {
      set({ diffPaneWidth: clampDiffPaneWidth(width) });
    },

    openTopologySidebar(selection) {
      set((state) => ({
        topologySidebarOpen: true,
        diffPaneCollapsed: true,
        rightPanelOpen: false,
        ...(selection !== undefined
          ? { pinnedTopologySelection: selection }
          : { pinnedTopologySelection: state.pinnedTopologySelection }),
      }));
    },

    closeTopologySidebar() {
      set({ topologySidebarOpen: false });
    },

    clearPinnedTopologySelection() {
      set({ pinnedTopologySelection: null });
    },

    openTopologyModal(topologyModalState) {
      set({ topologyModalState });
    },

    closeTopologyModal() {
      set({ topologyModalState: null });
    },

    setComposerDraft(composerDraft) {
      set({ composerDraft });
    },

    setFocusedDiffFilePath(focusedDiffFilePath) {
      set({ focusedDiffFilePath });
    },

    setWorkspaceImportOpen(workspaceImportOpen) {
      set({ workspaceImportOpen });
    },

    setRightTab(rightTab) {
      set({ rightTab, rightPanelOpen: true, diffPaneCollapsed: false });
    },

    setRightPanelOpen(rightPanelOpen) {
      set({
        rightPanelOpen,
        diffPaneCollapsed: !rightPanelOpen,
        diffPaneExplicitlyCollapsed: !rightPanelOpen,
      });
    },

    pushNotification(level, title, message) {
      const id = `notif_${++notificationSeq}`;
      const entry: ClientNotification = {
        id,
        level,
        title,
        message,
        createdAt: new Date().toISOString(),
      };
      const prevNotifications = get().notifications;
      const duplicates = prevNotifications.filter(
        (n) => n.level === level && n.title === title && n.message === message,
      );
      for (const dup of duplicates) {
        ctx.clearNotificationTimer(dup.id);
      }
      const deduped =
        duplicates.length > 0
          ? prevNotifications.filter(
              (n) => !(n.level === level && n.title === title && n.message === message),
            )
          : prevNotifications;
      if (deduped.length >= 20) {
        const evicted = deduped.slice(0, deduped.length - 19);
        for (const old of evicted) {
          ctx.clearNotificationTimer(old.id);
        }
      }
      set({
        notifications: [...deduped.slice(-19), entry],
      });
      if ((level === 'success' || level === 'info') && ctx.autoDismissMs > 0) {
        const timer = setTimeout(() => {
          ctx.notificationTimers.delete(id);
          get().dismissNotification(id);
        }, ctx.autoDismissMs);
        const unref = (timer as unknown as { readonly unref?: () => void }).unref;
        if (typeof unref === 'function') {
          unref.call(timer);
        }
        ctx.notificationTimers.set(id, timer);
      }
    },

    dismissNotification(id) {
      ctx.clearNotificationTimer(id);
      set((state) => ({
        notifications: state.notifications.filter((n) => n.id !== id),
      }));
    },

    reset() {
      for (const timer of ctx.notificationTimers.values()) {
        clearTimeout(timer);
      }
      ctx.notificationTimers.clear();
      ctx.unlistenDaemonReconnect?.();
      ctx.unlistenDaemonReconnect = null;
      ctx.listeningReconnect = false;
      ctx.activeResyncPromise = null;
      ctx.resyncQueued = false;
      ctx.lastDaemonInstanceKey = null;
      ctx.hadConnectedWsBefore = false;
      ctx.trackedRuntimeRunIds.clear();
      ctx.finishedRuntimeRunIds.clear();
      ctx.diffRequestSeqByKey.clear();
      ctx.workspaceMemoryReqSeq.clear();
      ctx.deletedWorkspaceIds.clear();
      ctx.activeSnapshotRequestSeq += 1;
      clearInFlightDiffRequests();
      set(toInitialAppSnapshot());
    },
  };
}
