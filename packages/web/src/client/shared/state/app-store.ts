import type {
  EventEnvelope,
  HealthResponse,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
} from '@agent-delegate/contracts';
import { create } from 'zustand';
import { ApiClient } from '../api/api-client.js';
import { DaemonWsClient } from '../api/ws-client.js';
import { buildAppAuthUiSlice } from './app-auth-ui-slice.js';
import { buildAppEventReducerSlice } from './app-event-reducer-02.js';
import { buildAppRosterRoutingSlice } from './app-roster-routing-slice.js';
import {
  type AppStore,
  type AppStoreDeps,
  type AppStoreSliceContext,
  applyThemePreferenceToDocument,
  type DaemonReconnectedInfo,
  makeScopedDiffKey,
  toInitialAppSnapshot,
} from './app-store-types.js';
import { buildAppWorkspaceDiffSlice } from './app-workspace-diff-slice.js';

export function isWorkspaceDeleting(workspaceId: string): boolean {
  return useAppStore.getState().deletingWorkspaceIds.includes(workspaceId);
}

export { applyThemePreferenceToDocument, type DaemonReconnectedInfo, makeScopedDiffKey };

export function createAppStore(deps: AppStoreDeps) {
  const autoDismissMs = deps.notificationAutoDismissMs ?? 4000;
  const notificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const trackedRuntimeRunIds = new Set<string>();
  const finishedRuntimeRunIds = new Set<string>();
  const diffRequestSeqByKey = new Map<string, number>();
  const workspaceMemoryReqSeq = new Map<string, number>();
  const deletedWorkspaceIds = new Set<string>();

  return create<AppStore>()((set, get) => {
    const ctx: AppStoreSliceContext = {
      deps,
      set,
      get,
      autoDismissMs,
      notificationTimers,
      trackedRuntimeRunIds,
      finishedRuntimeRunIds,
      diffRequestSeqByKey,
      workspaceMemoryReqSeq,
      deletedWorkspaceIds,
      pendingPlannerSetup: undefined,
      unlistenDaemonReconnect: null,
      listeningReconnect: false,
      activeResyncPromise: null,
      resyncQueued: false,
      lastDaemonInstanceKey: null,
      hadConnectedWsBefore: false,
      activeSnapshotRequestSeq: 0,
      bumpWorkspaceMemorySeq(workspaceId: string): number {
        const next = (workspaceMemoryReqSeq.get(workspaceId) ?? 0) + 1;
        workspaceMemoryReqSeq.set(workspaceId, next);
        return next;
      },
      recordHealthAndDetectRestart(health: HealthResponse): boolean {
        const nextKey =
          typeof health.daemonInstanceId === 'string' && health.daemonInstanceId.trim().length > 0
            ? health.daemonInstanceId.trim()
            : `pid:${health.pid}`;
        const prevKey = ctx.lastDaemonInstanceKey;
        ctx.lastDaemonInstanceKey = nextKey;
        return prevKey !== null && prevKey !== nextKey;
      },
      clearNotificationTimer(id: string): void {
        const existing = notificationTimers.get(id);
        if (existing !== undefined) {
          clearTimeout(existing);
          notificationTimers.delete(id);
        }
      },
      async notifyDaemonReconnected(daemonRestarted: boolean): Promise<void> {
        if (deps.onDaemonReconnected === undefined) {
          return;
        }
        let serverActiveRunCount: number | undefined;
        try {
          const runtime = await deps.getApiClient().getRuntimeStatus();
          set((state) => ({
            runtimeStatus: runtime,
            runtimeStatusBaselineSeqId: runtime.latestSeqId,
            latestSeqId: Math.max(state.latestSeqId, runtime.latestSeqId),
          }));
          serverActiveRunCount = runtime.activeRuns;
        } catch {
          // Keep reconciliation non-blocking if runtime/status is unavailable.
        }
        await Promise.resolve(
          deps.onDaemonReconnected({
            daemonRestarted,
            workspaceId: get().selectedWorkspaceId,
            ...(serverActiveRunCount !== undefined ? { serverActiveRunCount } : {}),
          }),
        ).catch(() => {});
      },
    };

    return {
      ...toInitialAppSnapshot(),
      ...buildAppAuthUiSlice(ctx),
      ...buildAppWorkspaceDiffSlice(ctx),
      ...buildAppRosterRoutingSlice(ctx),
      ...buildAppEventReducerSlice(ctx),
    };
  });
}

type DomainEventListener = (event: EventEnvelope) => void;
const domainEventListeners = new Set<DomainEventListener>();

export function registerDomainEventListener(listener: DomainEventListener): () => void {
  domainEventListeners.add(listener);
  return () => {
    domainEventListeners.delete(listener);
  };
}

type WorkspaceAppliedListener = (
  res: WorkspaceApplyResponse,
  req?: WorkspaceApplyRequestInput,
) => void;
const workspaceAppliedListeners = new Set<WorkspaceAppliedListener>();

export function registerWorkspaceAppliedListener(listener: WorkspaceAppliedListener): () => void {
  workspaceAppliedListeners.add(listener);
  return () => {
    workspaceAppliedListeners.delete(listener);
  };
}

type ReplayTruncatedListener = (workspaceId: string | null) => void | Promise<void>;
const replayTruncatedListeners = new Set<ReplayTruncatedListener>();

export function registerReplayTruncatedListener(listener: ReplayTruncatedListener): () => void {
  replayTruncatedListeners.add(listener);
  return () => {
    replayTruncatedListeners.delete(listener);
  };
}

type DaemonReconnectedListener = (info: DaemonReconnectedInfo) => void | Promise<void>;
const daemonReconnectedListeners = new Set<DaemonReconnectedListener>();

export function registerDaemonReconnectedListener(listener: DaemonReconnectedListener): () => void {
  daemonReconnectedListeners.add(listener);
  return () => {
    daemonReconnectedListeners.delete(listener);
  };
}

type SelectedChannelIdGetter = () => string | null;
let selectedChannelIdGetter: SelectedChannelIdGetter | null = null;

export function registerSelectedChannelIdGetter(getter: SelectedChannelIdGetter): void {
  selectedChannelIdGetter = getter;
}

export function dispatchDomainEvent(event: EventEnvelope): void {
  useAppStore.getState().handleDomainEvent(event);
  for (const listener of domainEventListeners) {
    listener(event);
  }
}

let customApiClient: ApiClient | null = null;

export function setSharedApiClient(client: ApiClient | null): void {
  customApiClient = client;
}

const defaultApiClient = new ApiClient({
  getToken: () => useAppStore.getState().token,
  onUnauthorized: () => {
    useAppStore.getState().logout('会话未授权（401），请重新输入守护进程令牌。');
  },
});

export function getSharedApiClient(): ApiClient {
  return customApiClient ?? defaultApiClient;
}

let sharedWsClient: DaemonWsClient | null = null;

export function getSharedWsClient(): DaemonWsClient {
  if (sharedWsClient === null) {
    sharedWsClient = new DaemonWsClient({
      fetchEvents: (afterSeq, limit) =>
        getSharedApiClient().getEvents({ after_seq: afterSeq, limit }),
      onEvent: (event) => {
        dispatchDomainEvent(event);
      },
      onStatusChange: (status, latestSeqId) => {
        useAppStore.getState().setWsStatus(status, latestSeqId);
      },
      onReplayTruncated: () => {
        void useAppStore
          .getState()
          .handleReplayTruncated()
          .catch(() => {});
      },
      onUnauthorized: (reason) => {
        useAppStore.getState().logout(reason);
      },
      onError: (err) => {
        useAppStore.getState().pushNotification('warning', '实时连接提示', err.message);
      },
    });
  }
  return sharedWsClient;
}

export const useAppStore = createAppStore({
  getApiClient: getSharedApiClient,
  getWsClient: getSharedWsClient,
  getSelectedChannelId: () => selectedChannelIdGetter?.() ?? null,
  onAuthenticated: (token) => {
    getSharedWsClient().connect(token, useAppStore.getState().latestSeqId);
  },
  onLoggedOut: () => {
    sharedWsClient?.close();
  },
  onChannelUpdated: (channel) => {
    dispatchDomainEvent({
      seq_id: useAppStore.getState().latestSeqId,
      event_type: 'channel.updated',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      run_id: null,
      created_at: channel.updatedAt,
      payload: { channel },
    });
  },
  onWorkspaceDeleted: (workspaceId) => {
    dispatchDomainEvent({
      seq_id: useAppStore.getState().latestSeqId,
      event_type: 'workspace.deleted',
      workspace_id: workspaceId,
      channel_id: null,
      run_id: null,
      created_at: new Date().toISOString(),
      payload: { workspaceId },
    });
  },
  onWorkspaceApplied: (res, req) => {
    for (const listener of workspaceAppliedListeners) {
      listener(res, req);
    }
  },
  onReplayTruncated: async (workspaceId) => {
    await Promise.all(
      Array.from(replayTruncatedListeners).map((listener) =>
        Promise.resolve(listener(workspaceId)).catch(() => {}),
      ),
    );
  },
  onDaemonReconnected: async (info) => {
    await Promise.all(
      Array.from(daemonReconnectedListeners).map((listener) =>
        Promise.resolve(listener(info)).catch(() => {}),
      ),
    );
  },
});
