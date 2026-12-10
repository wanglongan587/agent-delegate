import {
  type AdapterId,
  type CanonicalAgentEvent,
  type Channel,
  type CreateRosterAgentRequest,
  type CreateSkillRequest,
  type DiffRevertRequestInput,
  type DiffRevertResponse,
  type DiffScope,
  type DiffUndoRequestInput,
  type DiffUndoResponse,
  type DiscardChannelWorktreeResponse,
  type DoctorReport,
  type DriversModelsResponse,
  type EventEnvelope,
  type GetWorkspaceDiffQueryInput,
  type GroupTurnStatePayload,
  type HealthResponse,
  type PermissionDecision,
  type PermissionRequestRecord,
  type RestoreWorktreeSnapshotResponse,
  type RosterAgent,
  type RuntimeStatusResponse,
  type ScanLocalSkillsRequest,
  type ScopedDiffResponse,
  type Skill,
  type UpdateRosterAgentRequest,
  type UpdateSkillRequest,
  type UpdateWorkspaceMemoryRequest,
  type UpdateWorkspaceRequest,
  type UsageUpdatedEvent,
  type Workspace,
  type WorkspaceApplyRequestInput,
  type WorkspaceApplyResponse,
  type WorkspaceKind,
  type WorkspaceMemory,
  type WorkspaceWorktreesResponse,
} from '@agent-delegate/shared';
import { create } from 'zustand';
import {
  ApiClient,
  type CreateRosterAgentInput,
  type CreateSkillInput,
  type CreateWorkspaceInput,
  type ImportLocalSkillsInput,
  type InitPresetsInput,
  type SyncWorkspaceMemoryInput,
} from '../lib/api-client.js';
import {
  bootstrapTokenFromLocation,
  clearStoredToken,
  setStoredToken,
} from '../lib/auth.js';
import {
  getTauriDaemonConnection,
  listenDaemonReconnected,
} from '../lib/desktop-bridge.js';
import { DaemonWsClient, type WsConnectionStatus } from '../lib/ws-client.js';
import type {
  AgentLiveStatus,
  AppStoreSnapshot,
  ClientNotification,
  DiffViewMode,
  RightWorkbenchTab,
  RunUsageWatermark,
  SettingsSection,
  SplitActivePane,
  StudioActiveView,
  ThemeMode,
  ThemePreference,
} from './types.js';

export interface AppStoreActions {
  setToken(token: string | null): void;
  bootstrapAuth(): Promise<string | null>;
  loginWithToken(token: string): Promise<boolean>;
  logout(reason?: string): void;
  setWsStatus(status: WsConnectionStatus, latestSeqId?: number): void;
  setTheme(theme: ThemeMode): void;
  setThemePreference(pref: ThemePreference): void;
  cycleThemePreference(): void;
  setActiveView(view: StudioActiveView): void;
  setSettingsSection(section: SettingsSection): void;
  openSettings(section?: SettingsSection): void;
  exitSettings(): void;
  setSidebarCollapsed(collapsed: boolean): void;
  setMobileDrawerOpen(open: boolean): void;
  setSplitActivePane(pane: SplitActivePane): void;
  setDiffPaneCollapsed(collapsed: boolean, options?: { readonly explicit?: boolean }): void;
  setDiffPaneWidth(width: number): void;
  loadWorkspaceDiff(
    workspaceId: string,
    opts?: GetWorkspaceDiffQueryInput,
  ): Promise<ScopedDiffResponse>;
  setActiveDiffScope(scope: DiffScope): void;
  setDiffViewMode(mode: DiffViewMode): void;
  revertDiff(workspaceId: string, req: DiffRevertRequestInput): Promise<DiffRevertResponse>;
  undoDiff(workspaceId: string, req: DiffUndoRequestInput): Promise<DiffUndoResponse>;
  applyWorkspace(
    workspaceId: string,
    req?: WorkspaceApplyRequestInput,
  ): Promise<WorkspaceApplyResponse>;
  discardChannelWorktree(channelId: string): Promise<DiscardChannelWorktreeResponse>;
  loadWorkspaceWorktrees(workspaceId: string): Promise<WorkspaceWorktreesResponse>;
  restoreWorktreeSnapshot(
    workspaceId: string,
    snapId: string,
  ): Promise<RestoreWorktreeSnapshotResponse>;
  setComposerDraft(draft: string): void;
  setFocusedDiffFilePath(path: string | null): void;
  setWorkspaceImportOpen(open: boolean): void;
  setRightTab(tab: RightWorkbenchTab): void;
  setRightPanelOpen(open: boolean): void;
  selectWorkspace(workspaceId: string | null): void;
  loadInitialData(): Promise<void>;
  importWorkspace(input: {
    readonly path?: string;
    readonly name?: string;
    readonly kind?: WorkspaceKind;
  }): Promise<Workspace>;
  toggleChannelPin(channelId: string, pinned: boolean): Promise<Channel>;
  refreshRuntimeStatus(refreshQuota?: boolean): Promise<RuntimeStatusResponse>;
  refreshDoctor(includeQuota?: boolean): Promise<DoctorReport>;
  loadDriversModels(refresh?: boolean, workspaceId?: string): Promise<DriversModelsResponse>;
  findOrCreatePlannerAgent(): Promise<RosterAgent>;
  createWorkspace(input: CreateWorkspaceInput): Promise<Workspace>;
  updateWorkspace(id: string, patch: UpdateWorkspaceRequest): Promise<Workspace>;
  deleteWorkspace(id: string): Promise<void>;
  loadWorkspaceMemory(id: string): Promise<WorkspaceMemory>;
  saveWorkspaceMemory(id: string, body: UpdateWorkspaceMemoryRequest): Promise<WorkspaceMemory>;
  syncWorkspaceMemory(id: string, body: SyncWorkspaceMemoryInput): Promise<WorkspaceMemory>;
  createRosterAgent(input: CreateRosterAgentInput): Promise<RosterAgent>;
  updateRosterAgent(id: string, patch: UpdateRosterAgentRequest): Promise<RosterAgent>;
  deleteRosterAgent(id: string): Promise<void>;
  initPresets(input?: InitPresetsInput): Promise<void>;
  createSkill(input: CreateSkillInput): Promise<void>;
  updateSkill(id: string, patch: UpdateSkillRequest): Promise<void>;
  deleteSkill(id: string): Promise<void>;
  loadSkillDetail(id: string): Promise<void>;
  scanLocalSkills(body?: ScanLocalSkillsRequest): Promise<void>;
  importLocalSkills(body: ImportLocalSkillsInput): Promise<void>;
  refreshPendingPermissions(): Promise<void>;
  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void>;
  pushNotification(
    level: ClientNotification['level'],
    title: string,
    message: string,
  ): void;
  dismissNotification(id: string): void;
  handleDomainEvent(event: EventEnvelope): void;
  handleReplayTruncated(): Promise<void>;
  reset(): void;
}

export type AppStore = AppStoreSnapshot & AppStoreActions;

export interface DaemonReconnectedInfo {
  readonly daemonRestarted: boolean;
  readonly workspaceId: string | null;
  readonly serverActiveRunCount?: number;
}

export interface AppStoreDeps {
  getApiClient: () => ApiClient;
  getWsClient?: () => DaemonWsClient;
  getSelectedChannelId?: () => string | null;
  onAuthenticated?: (token: string) => void;
  onLoggedOut?: () => void;
  onChannelUpdated?: (channel: Channel) => void;
  onWorkspaceApplied?: (res: WorkspaceApplyResponse, req?: WorkspaceApplyRequestInput) => void;
  onReplayTruncated?: (workspaceId: string | null) => void | Promise<void>;
  onDaemonReconnected?: (info: DaemonReconnectedInfo) => void | Promise<void>;
  readonly notificationAutoDismissMs?: number;
}

export function makeScopedDiffKey(
  workspaceId: string,
  scope: DiffScope,
  channelId: string = '',
): string {
  return `${workspaceId}:${scope}:${channelId}`;
}

const COLOR_SCHEME_STORAGE_KEY = 'color-scheme';
const MIN_DIFF_PANE_WIDTH = 340;
const MAX_DIFF_PANE_WIDTH = 680;
const DEFAULT_DIFF_PANE_WIDTH = 460;

function readInitialThemePreference(): ThemePreference {
  try {
    const saved = globalThis.localStorage?.getItem(COLOR_SCHEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') {
      return saved;
    }
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return 'system';
}

export function resolveEffectiveTheme(pref: ThemePreference): ThemeMode {
  if (pref === 'light' || pref === 'dark') {
    return pref;
  }
  if (
    typeof globalThis.window !== 'undefined' &&
    typeof globalThis.window.matchMedia === 'function'
  ) {
    return globalThis.window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'light';
}

export function applyThemePreferenceToDocument(pref: ThemePreference): ThemeMode {
  const effective = resolveEffectiveTheme(pref);
  try {
    if (pref === 'system') {
      globalThis.localStorage?.removeItem(COLOR_SCHEME_STORAGE_KEY);
    } else {
      globalThis.localStorage?.setItem(COLOR_SCHEME_STORAGE_KEY, pref);
    }
  } catch {
    // Ignore storage errors.
  }

  if (typeof globalThis.document !== 'undefined') {
    const meta = globalThis.document.querySelector('meta[name="color-scheme"]');
    if (meta !== null) {
      meta.setAttribute('content', pref === 'system' ? 'light dark' : pref);
    }
    globalThis.document.documentElement.setAttribute('data-theme', effective);
  }
  return effective;
}

function clampDiffPaneWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return DEFAULT_DIFF_PANE_WIDTH;
  }
  return Math.max(MIN_DIFF_PANE_WIDTH, Math.min(MAX_DIFF_PANE_WIDTH, Math.round(width)));
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class InvalidScopedDiffError extends Error {
  readonly rawPayload: unknown;

  constructor(message: string, rawPayload: unknown) {
    super(message);
    this.name = 'InvalidScopedDiffError';
    this.rawPayload = rawPayload;
  }
}

export function isValidScopedDiffResponse(diff: unknown): diff is ScopedDiffResponse {
  if (!isObjectRecord(diff)) {
    return false;
  }
  if (typeof diff['workspaceId'] !== 'string' || diff['workspaceId'].length === 0) {
    return false;
  }
  if (typeof diff['scope'] !== 'string' || diff['scope'].length === 0) {
    return false;
  }
  if (
    typeof diff['totalAdditions'] !== 'number' ||
    !Number.isFinite(diff['totalAdditions']) ||
    diff['totalAdditions'] < 0
  ) {
    return false;
  }
  if (
    typeof diff['totalDeletions'] !== 'number' ||
    !Number.isFinite(diff['totalDeletions']) ||
    diff['totalDeletions'] < 0
  ) {
    return false;
  }
  const files = diff['files'];
  if (!Array.isArray(files)) {
    return false;
  }
  for (const entry of files) {
    if (!isObjectRecord(entry)) {
      return false;
    }
    if (typeof entry['filePath'] !== 'string' || entry['filePath'].length === 0) {
      return false;
    }
    if (!Array.isArray(entry['hunks'])) {
      return false;
    }
  }
  return true;
}

function upsertById<T extends { readonly id: string }>(
  list: readonly T[],
  item: T,
): readonly T[] {
  const index = list.findIndex((existing) => existing.id === item.id);
  if (index === -1) {
    return [...list, item];
  }
  const next = [...list];
  next[index] = item;
  return next;
}

function removeById<T extends { readonly id: string }>(
  list: readonly T[],
  id: string,
): readonly T[] {
  return list.filter((item) => item.id !== id);
}

function toInitialAppSnapshot(): AppStoreSnapshot {
  const themePreference = readInitialThemePreference();
  const theme = resolveEffectiveTheme(themePreference);
  return {
    token: null,
    authStatus: 'checking',
    authError: null,
    wsStatus: 'DISCONNECTED',
    latestSeqId: 0,
    theme,
    themePreference,
    activeView: 'workspaces',
    settingsSection: 'engines',
    sidebarCollapsed: false,
    mobileDrawerOpen: false,
    splitActivePane: 'stream',
    diffPaneCollapsed: true,
    diffPaneExplicitlyCollapsed: false,
    diffPaneWidth: DEFAULT_DIFF_PANE_WIDTH,
    scopedDiffsByKey: {},
    scopedDiffStatOnlyByKey: {},
    activeDiffScope: 'working_tree',
    activeDiffSnapshotId: null,
    diffViewMode: 'unified',
    worktreesByWorkspace: {},
    composerDraft: '',
    workspaceImportOpen: false,
    rightTab: 'dag',
    rightPanelOpen: false,
    health: null,
    runtimeStatus: null,
    runtimeStatusBaselineSeqId: 0,
    runUsageWatermarks: {},
    doctorReport: null,
    doctorScanning: false,
    driversModels: null,
    modelsLoading: false,
    focusedDiffFilePath: null,
    workspaces: [],
    selectedWorkspaceId: null,
    workspaceMemories: {},
    rosterAgents: [],
    skills: [],
    skillDetails: {},
    scannedSkills: [],
    pendingPermissions: [],
    activeRunsByAgentId: {},
    notifications: [],
    loading: false,
    initialDataLoaded: false,
    error: null,
  };
}

let notificationSeq = 0;

function extractUsageEvent(event: EventEnvelope): UsageUpdatedEvent | null {
  if (event.event_type === 'agent.usage_updated' && isObjectRecord(event.payload)) {
    const p = event.payload;
    if (
      p['type'] === 'usage_updated' &&
      typeof p['runId'] === 'string' &&
      typeof p['inputTokens'] === 'number' &&
      typeof p['outputTokens'] === 'number'
    ) {
      return p as UsageUpdatedEvent;
    }
  }
  if (event.event_type === 'subtask_run.output' && isObjectRecord(event.payload)) {
    const inner = event.payload['event'];
    if (
      isObjectRecord(inner) &&
      inner['type'] === 'usage_updated' &&
      typeof inner['runId'] === 'string' &&
      typeof inner['inputTokens'] === 'number' &&
      typeof inner['outputTokens'] === 'number'
    ) {
      return inner as UsageUpdatedEvent;
    }
  }
  return null;
}

function extractTurnStartedRunId(event: EventEnvelope): string | null {
  if (event.event_type === 'agent.turn_started' && isObjectRecord(event.payload)) {
    const runId = event.payload['runId'];
    return typeof runId === 'string' ? runId : null;
  }
  if (event.event_type === 'subtask_run.output' && isObjectRecord(event.payload)) {
    const inner = event.payload['event'];
    if (isObjectRecord(inner) && inner['type'] === 'turn_started') {
      const runId = inner['runId'];
      return typeof runId === 'string' ? runId : null;
    }
  }
  return null;
}

export function createAppStore(deps: AppStoreDeps) {
  const autoDismissMs = deps.notificationAutoDismissMs ?? 4000;
  const notificationTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let pendingPlannerSetup: Promise<RosterAgent> | undefined;
  let unlistenDaemonReconnect: (() => void) | null = null;
  let listeningReconnect = false;
  let activeResyncPromise: Promise<void> | null = null;
  let resyncQueued = false;
  let lastDaemonInstanceKey: string | null = null;
  let hadConnectedWsBefore = false;
  const trackedRuntimeRunIds = new Set<string>();
  const finishedRuntimeRunIds = new Set<string>();

  function recordHealthAndDetectRestart(health: HealthResponse): boolean {
    const nextKey =
      typeof health.daemonInstanceId === 'string' && health.daemonInstanceId.trim().length > 0
        ? health.daemonInstanceId.trim()
        : `pid:${health.pid}`;
    const prevKey = lastDaemonInstanceKey;
    lastDaemonInstanceKey = nextKey;
    return prevKey !== null && prevKey !== nextKey;
  }

  function clearNotificationTimer(id: string): void {
    const existing = notificationTimers.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      notificationTimers.delete(id);
    }
  }

  return create<AppStore>()((set, get) => {
    async function notifyDaemonReconnected(daemonRestarted: boolean): Promise<void> {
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
    }

    return {
      ...toInitialAppSnapshot(),

    setToken(token) {
      set({ token });
    },

    async bootstrapAuth() {
      set({ authStatus: 'checking', authError: null });

      try {
        const tauriConn = await getTauriDaemonConnection();
        if (tauriConn !== null && tauriConn.token.trim().length > 0) {
          deps.getApiClient().setBaseUrl(tauriConn.baseUrl);
          deps.getWsClient?.().setWsUrl(tauriConn.wsUrl);

          if (!listeningReconnect) {
            listeningReconnect = true;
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
                      await notifyDaemonReconnected(true);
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
              unlistenDaemonReconnect = unlisten;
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
        const daemonRestarted = recordHealthAndDetectRestart(health);
        set({
          health,
          latestSeqId: Math.max(get().latestSeqId, health.latestSeqId),
          authStatus: 'authenticated',
          authError: null,
        });
        deps.onAuthenticated?.(token);
        if (daemonRestarted) {
          void notifyDaemonReconnected(true);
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
        const daemonRestarted = recordHealthAndDetectRestart(health);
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
          void notifyDaemonReconnected(true);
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
      trackedRuntimeRunIds.clear();
      finishedRuntimeRunIds.clear();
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
      const wasPreviouslyConnected = hadConnectedWsBefore;
      if (wsStatus === 'LIVE' || wsStatus === 'REPLAYING') {
        hadConnectedWsBefore = true;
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
            const daemonRestarted = recordHealthAndDetectRestart(health);
            set((state) => ({
              health,
              latestSeqId: Math.max(state.latestSeqId, health.latestSeqId),
            }));
            if (daemonRestarted || wasPreviouslyConnected) {
              await notifyDaemonReconnected(daemonRestarted);
            }
          } catch {
            if (wasPreviouslyConnected) {
              await notifyDaemonReconnected(false);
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

    openSettings(section) {
      set((state) => ({
        activeView: 'settings',
        settingsSection: section ?? state.settingsSection,
        mobileDrawerOpen: false,
      }));
    },

    exitSettings() {
      set({ activeView: 'workspaces', mobileDrawerOpen: false });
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
      });
    },

    setDiffPaneWidth(width) {
      set({ diffPaneWidth: clampDiffPaneWidth(width) });
    },

    async loadWorkspaceDiff(workspaceId, opts) {
      const scope = opts?.scope ?? get().activeDiffScope;
      const channelKey = opts?.channelId ?? '';
      const diff = await deps.getApiClient().getWorkspaceDiff(workspaceId, {
        ...opts,
        scope,
      });
      const requestedKey = makeScopedDiffKey(workspaceId, scope, channelKey);
      if (!isValidScopedDiffResponse(diff)) {
        set((state) => {
          if (!(requestedKey in state.scopedDiffsByKey)) {
            return state;
          }
          const next = { ...state.scopedDiffsByKey };
          delete next[requestedKey];
          return { scopedDiffsByKey: next };
        });
        throw new InvalidScopedDiffError(
          '实时增量对比返回了无效数据格式，请重试。',
          diff,
        );
      }
      const responseKey = makeScopedDiffKey(workspaceId, diff.scope, channelKey);
      const isStatOnly = opts?.statOnly === true;
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [requestedKey]: diff,
          [responseKey]: diff,
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [requestedKey]: isStatOnly,
          [responseKey]: isStatOnly,
        },
        ...(opts?.snapshotId !== undefined
          ? {
              activeDiffScope: diff.scope,
              activeDiffSnapshotId: opts.snapshotId,
            }
          : {}),
      }));
      return diff;
    },

    setActiveDiffScope(activeDiffScope) {
      set({ activeDiffScope, activeDiffSnapshotId: null });
    },

    setDiffViewMode(diffViewMode) {
      set({ diffViewMode });
    },

    async revertDiff(workspaceId, req) {
      const res = await deps.getApiClient().revertDiff(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('还原响应格式无效。', res);
      }
      const channelKey = req.channelId ?? '';
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope, channelKey)]: res.diff,
          [makeScopedDiffKey(workspaceId, res.diff.scope, channelKey)]: res.diff,
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope, channelKey)]: false,
          [makeScopedDiffKey(workspaceId, res.diff.scope, channelKey)]: false,
        },
      }));
      return res;
    },

    async undoDiff(workspaceId, req) {
      const res = await deps.getApiClient().undoDiff(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('撤销还原响应格式无效。', res);
      }
      const channelKey = req.channelId ?? '';
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope, channelKey)]: res.diff,
          [makeScopedDiffKey(workspaceId, res.diff.scope, channelKey)]: res.diff,
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope, channelKey)]: false,
          [makeScopedDiffKey(workspaceId, res.diff.scope, channelKey)]: false,
        },
      }));
      return res;
    },

    async applyWorkspace(workspaceId, req) {
      const res = await deps.getApiClient().applyWorkspace(workspaceId, req);
      const currentScope = get().activeDiffScope;
      const channelKey = req?.channelId ?? '';
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, res.diff.scope, channelKey)]: res.diff,
          ...(currentScope !== res.diff.scope
            ? { [makeScopedDiffKey(workspaceId, currentScope, channelKey)]: res.diff }
            : {}),
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [makeScopedDiffKey(workspaceId, res.diff.scope, channelKey)]: false,
          ...(currentScope !== res.diff.scope
            ? { [makeScopedDiffKey(workspaceId, currentScope, channelKey)]: false }
            : {}),
        },
      }));
      deps.onWorkspaceApplied?.(res, req);
      if (res.cleanedWorktreePaths.length > 0 || res.snapshotId !== undefined) {
        void get()
          .loadWorkspaceWorktrees(workspaceId)
          .catch(() => {});
      }
      return res;
    },

    async discardChannelWorktree(channelId) {
      const res = await deps.getApiClient().discardChannelWorktree(channelId);
      const wsId = res.diff.workspaceId;
      const currentScope = get().activeDiffScope;
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(wsId, res.diff.scope, channelId)]: res.diff,
          [makeScopedDiffKey(wsId, 'working_tree', channelId)]: res.diff,
          ...(currentScope !== res.diff.scope && currentScope !== 'working_tree'
            ? { [makeScopedDiffKey(wsId, currentScope, channelId)]: res.diff }
            : {}),
        },
        scopedDiffStatOnlyByKey: {
          ...state.scopedDiffStatOnlyByKey,
          [makeScopedDiffKey(wsId, res.diff.scope, channelId)]: false,
          [makeScopedDiffKey(wsId, 'working_tree', channelId)]: false,
          ...(currentScope !== res.diff.scope && currentScope !== 'working_tree'
            ? { [makeScopedDiffKey(wsId, currentScope, channelId)]: false }
            : {}),
        },
      }));
      void get()
        .loadWorkspaceWorktrees(wsId)
        .catch(() => {});
      return res;
    },

    async loadWorkspaceWorktrees(workspaceId) {
      const res = await deps.getApiClient().listWorkspaceWorktrees(workspaceId);
      set((state) => ({
        worktreesByWorkspace: {
          ...state.worktreesByWorkspace,
          [workspaceId]: res,
        },
      }));
      return res;
    },

    async restoreWorktreeSnapshot(workspaceId, snapId) {
      const res = await deps.getApiClient().restoreWorktreeSnapshot(workspaceId, snapId);
      set((state) => {
        const existing = state.worktreesByWorkspace[workspaceId];
        if (existing === undefined) {
          return state;
        }
        const exists = existing.snapshots.some((s) => s.id === res.snapshot.id);
        const updatedSnapshots = exists
          ? existing.snapshots.map((s) =>
              s.id === res.snapshot.id
                ? {
                    ...s,
                    ...res.snapshot,
                    worktreePath: res.worktreePath,
                  }
                : s,
            )
          : [
              {
                ...res.snapshot,
                worktreePath: res.worktreePath,
                protected: false,
                protectedReason: null,
                roleTag: null,
                changedFilesCount: 0,
              },
              ...existing.snapshots,
            ];
        return {
          worktreesByWorkspace: {
            ...state.worktreesByWorkspace,
            [workspaceId]: {
              ...existing,
              activeCount: res.activeCount,
              snapshots: updatedSnapshots,
            },
          },
        };
      });
      void deps
        .getApiClient()
        .listWorkspaceWorktrees(workspaceId)
        .then((fresh) => {
          if (Array.isArray(fresh?.snapshots)) {
            set((state) => ({
              worktreesByWorkspace: {
                ...state.worktreesByWorkspace,
                [workspaceId]: fresh,
              },
            }));
          }
        })
        .catch(() => {});
      return res;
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

    selectWorkspace(selectedWorkspaceId) {
      set((state) => ({
        selectedWorkspaceId,
        activeDiffSnapshotId:
          state.selectedWorkspaceId !== selectedWorkspaceId ? null : state.activeDiffSnapshotId,
      }));
    },

    async loadInitialData() {
      const api = deps.getApiClient();
      set({ loading: true, error: null });
      void api.getDoctor().then(
        (report) => {
          set({ doctorReport: report });
        },
        (err: unknown) => {
          get().pushNotification(
            'warning',
            '引擎体检读取失败',
            err instanceof Error ? err.message : '无法读取本地引擎体检报告。',
          );
        },
      );
      try {
        const [
          health,
          runtimeStatus,
          wsRes,
          rosterRes,
          skillsRes,
          permsRes,
        ] = await Promise.all([
          api.getHealth(),
          api.getRuntimeStatus(),
          api.listWorkspaces(),
          api.listRosterAgents(),
          api.listSkills(),
          api.listPermissions({ status: 'pending' }),
        ]);

        const currentSelected = get().selectedWorkspaceId;
        const selectedStillExists =
          currentSelected !== null && wsRes.workspaces.some((w) => w.id === currentSelected);
        const nextSelected = selectedStillExists
          ? currentSelected
          : (wsRes.workspaces[0]?.id ?? null);

        const daemonRestarted = recordHealthAndDetectRestart(health);
        set((state) => ({
          health,
          runtimeStatus,
          runtimeStatusBaselineSeqId: runtimeStatus.latestSeqId,
          workspaces: wsRes.workspaces,
          selectedWorkspaceId: nextSelected,
          rosterAgents: rosterRes.agents,
          skills: skillsRes.skills,
          pendingPermissions: permsRes.requests,
          latestSeqId: Math.max(state.latestSeqId, health.latestSeqId, runtimeStatus.latestSeqId),
          loading: false,
          initialDataLoaded: true,
        }));
        if (daemonRestarted) {
          await Promise.resolve(
            deps.onDaemonReconnected?.({
              daemonRestarted: true,
              workspaceId: nextSelected,
              serverActiveRunCount: runtimeStatus.activeRuns,
            }),
          ).catch(() => {});
        }
      } catch (err) {
        set({
          loading: false,
          initialDataLoaded: true,
          error: err instanceof Error ? err.message : '加载工作台初始数据失败。',
        });
        throw err;
      }
    },

    async importWorkspace(input) {
      const res = await deps.getApiClient().createWorkspace(input);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
        selectedWorkspaceId: res.workspace.id,
        activeView: 'workspaces',
        mobileDrawerOpen: false,
      }));
      return res.workspace;
    },

    async toggleChannelPin(channelId, pinned) {
      const res = await deps.getApiClient().updateChannel(channelId, { pinned });
      deps.onChannelUpdated?.(res.channel);
      return res.channel;
    },

    async refreshRuntimeStatus(refreshQuota = false) {
      const runtimeStatus = await deps.getApiClient().getRuntimeStatus({ refreshQuota });
      set((state) => ({
        runtimeStatus,
        runtimeStatusBaselineSeqId: runtimeStatus.latestSeqId,
        latestSeqId: Math.max(state.latestSeqId, runtimeStatus.latestSeqId),
      }));
      return runtimeStatus;
    },

    async refreshDoctor(includeQuota = false) {
      set({ doctorScanning: true });
      try {
        const doctorReport = await deps.getApiClient().scanDoctor({ includeQuota });
        set({ doctorReport, doctorScanning: false });
        return doctorReport;
      } catch (err) {
        set({ doctorScanning: false });
        throw err;
      }
    },

    async loadDriversModels(refresh = false, workspaceId) {
      set({ modelsLoading: true });
      try {
        const targetWorkspaceId = workspaceId ?? get().selectedWorkspaceId ?? undefined;
        const driversModels = await deps.getApiClient().getDriversModels(refresh, targetWorkspaceId);
        set({ driversModels, modelsLoading: false });
        return driversModels;
      } catch (err) {
        set({ modelsLoading: false });
        throw err;
      }
    },

    findOrCreatePlannerAgent() {
      pendingPlannerSetup ??= get()
        .refreshDoctor()
        .then((report) => {
          const existingEnabled = get().rosterAgents.find((agent) => agent.enabled);
          if (existingEnabled !== undefined) {
            return existingEnabled;
          }
          const readyAdapters = report.adapters.filter(
            (adapter) => adapter.installed && adapter.authStatus === 'authenticated',
          );
          const adapter = readyAdapters[0];
          if (adapter === undefined) {
            throw new Error(
              '未检测到已登录的本地 CLI 引擎。请在「设置 → 引擎管理」检查连接状态。',
            );
          }
          return get().createRosterAgent({
            displayName: `默认智能体 (${adapter.adapterId})`,
            adapterId: adapter.adapterId,
            canDelegate: true,
            defaultTrustMode: 'sandbox_smart',
          });
        })
        .finally(() => {
          pendingPlannerSetup = undefined;
        });
      return pendingPlannerSetup;
    },

    async createWorkspace(input) {
      const res = await deps.getApiClient().createWorkspace(input);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
        selectedWorkspaceId: state.selectedWorkspaceId ?? res.workspace.id,
      }));
      return res.workspace;
    },

    async updateWorkspace(id, patch) {
      const res = await deps.getApiClient().updateWorkspace(id, patch);
      set((state) => ({
        workspaces: upsertById(state.workspaces, res.workspace),
      }));
      return res.workspace;
    },

    async deleteWorkspace(id) {
      await deps.getApiClient().deleteWorkspace(id);
      set((state) => {
        const workspaces = removeById(state.workspaces, id);
        const selectedWorkspaceId =
          state.selectedWorkspaceId === id ? (workspaces[0]?.id ?? null) : state.selectedWorkspaceId;
        return { workspaces, selectedWorkspaceId };
      });
    },

    async loadWorkspaceMemory(id) {
      const res = await deps.getApiClient().getWorkspaceMemory(id);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
      }));
      return res.memory;
    },

    async saveWorkspaceMemory(id, body) {
      const res = await deps.getApiClient().updateWorkspaceMemory(id, body);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
      }));
      return res.memory;
    },

    async syncWorkspaceMemory(id, body) {
      const res = await deps.getApiClient().syncWorkspaceMemory(id, body);
      set((state) => ({
        workspaceMemories: { ...state.workspaceMemories, [id]: res.memory },
        workspaces: upsertById(state.workspaces, res.workspace),
      }));
      return res.memory;
    },

    async createRosterAgent(input) {
      const res = await deps.getApiClient().createRosterAgent(input);
      set((state) => ({
        rosterAgents: upsertById(state.rosterAgents, res.agent),
      }));
      return res.agent;
    },

    async updateRosterAgent(id, patch) {
      const res = await deps.getApiClient().updateRosterAgent(id, patch);
      set((state) => ({
        rosterAgents: upsertById(state.rosterAgents, res.agent),
      }));
      return res.agent;
    },

    async deleteRosterAgent(id) {
      await deps.getApiClient().deleteRosterAgent(id);
      set((state) => ({
        rosterAgents: removeById(state.rosterAgents, id),
      }));
    },

    async initPresets(input) {
      const res = await deps.getApiClient().initPresets(input);
      set({
        skills: res.skills,
        rosterAgents: res.agents,
      });
    },

    async createSkill(input) {
      const res = await deps.getApiClient().createSkill(input);
      set((state) => ({
        skills: upsertById(state.skills, res.skill),
        skillDetails: { ...state.skillDetails, [res.skill.id]: res.skill },
      }));
    },

    async updateSkill(id, patch) {
      const res = await deps.getApiClient().updateSkill(id, patch);
      set((state) => ({
        skills: upsertById(state.skills, res.skill),
        skillDetails: { ...state.skillDetails, [id]: res.skill },
      }));
    },

    async deleteSkill(id) {
      await deps.getApiClient().deleteSkill(id);
      set((state) => {
        const nextDetails = { ...state.skillDetails };
        delete nextDetails[id];
        return {
          skills: removeById(state.skills, id),
          skillDetails: nextDetails,
        };
      });
    },

    async loadSkillDetail(id) {
      const res = await deps.getApiClient().getSkill(id);
      set((state) => ({
        skillDetails: { ...state.skillDetails, [id]: res.skill },
      }));
    },

    async scanLocalSkills(body) {
      const res = await deps.getApiClient().scanSkills(body);
      set({ scannedSkills: res.candidates });
    },

    async importLocalSkills(body) {
      const res = await deps.getApiClient().importSkills(body);
      set((state) => {
        let nextSkills = state.skills;
        for (const imported of res.imported) {
          nextSkills = upsertById(nextSkills, imported);
        }
        return { skills: nextSkills };
      });
    },

    async refreshPendingPermissions() {
      const res = await deps.getApiClient().listPermissions({ status: 'pending' });
      set({ pendingPermissions: res.requests });
    },

    async resolvePermission(requestId, decision, reason) {
      await deps.getApiClient().resolvePermission(requestId, {
        decision,
        ...(reason !== undefined ? { reason } : {}),
      });
      set((state) => ({
        pendingPermissions: state.pendingPermissions.filter((r) => r.requestId !== requestId),
      }));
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
      if (prevNotifications.length >= 20) {
        const evicted = prevNotifications.slice(0, prevNotifications.length - 19);
        for (const old of evicted) {
          clearNotificationTimer(old.id);
        }
      }
      set((state) => ({
        notifications: [...state.notifications.slice(-19), entry],
      }));
      if ((level === 'success' || level === 'info') && autoDismissMs > 0) {
        const timer = setTimeout(() => {
          notificationTimers.delete(id);
          get().dismissNotification(id);
        }, autoDismissMs);
        const unref = (timer as unknown as { readonly unref?: () => void }).unref;
        if (typeof unref === 'function') {
          unref.call(timer);
        }
        notificationTimers.set(id, timer);
      }
    },

    dismissNotification(id) {
      clearNotificationTimer(id);
      set((state) => ({
        notifications: state.notifications.filter((n) => n.id !== id),
      }));
    },

    handleDomainEvent(event) {
      set((state) => ({
        latestSeqId: Math.max(state.latestSeqId, event.seq_id),
      }));

      const payload = event.payload;
      switch (event.event_type) {
        case 'workspace.created':
        case 'workspace.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['workspace'])) {
            const workspace = payload['workspace'] as Workspace;
            set((state) => ({
              workspaces: upsertById(state.workspaces, workspace),
            }));
          }
          break;
        }
        case 'workspace.deleted': {
          if (isObjectRecord(payload) && typeof payload['workspaceId'] === 'string') {
            const workspaceId = payload['workspaceId'];
            set((state) => {
              const workspaces = removeById(state.workspaces, workspaceId);
              const selectedWorkspaceId =
                state.selectedWorkspaceId === workspaceId
                  ? (workspaces[0]?.id ?? null)
                  : state.selectedWorkspaceId;
              return { workspaces, selectedWorkspaceId };
            });
          }
          break;
        }
        case 'workspace.memory_updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['memory'])) {
            const memory = payload['memory'] as WorkspaceMemory;
            set((state) => ({
              workspaceMemories: { ...state.workspaceMemories, [memory.workspaceId]: memory },
            }));
          }
          break;
        }
        case 'roster_agent.created':
        case 'roster_agent.updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['agent'])) {
            const agent = payload['agent'] as RosterAgent;
            set((state) => ({
              rosterAgents: upsertById(state.rosterAgents, agent),
            }));
          }
          break;
        }
        case 'roster_agent.deleted': {
          if (isObjectRecord(payload) && typeof payload['rosterAgentId'] === 'string') {
            const id = payload['rosterAgentId'];
            set((state) => ({
              rosterAgents: removeById(state.rosterAgents, id),
            }));
          }
          break;
        }
        case 'skill.created':
        case 'skill.updated':
        case 'skill.imported': {
          if (isObjectRecord(payload) && isObjectRecord(payload['skill'])) {
            const skill = payload['skill'] as Skill;
            set((state) => ({
              skills: upsertById(state.skills, skill),
            }));
          }
          break;
        }
        case 'skill.deleted': {
          if (isObjectRecord(payload) && typeof payload['skillId'] === 'string') {
            const id = payload['skillId'];
            set((state) => {
              const nextDetails = { ...state.skillDetails };
              delete nextDetails[id];
              return {
                skills: removeById(state.skills, id),
                skillDetails: nextDetails,
              };
            });
          }
          break;
        }
        case 'presets.initialized': {
          void Promise.all([
            deps.getApiClient().listRosterAgents(),
            deps.getApiClient().listSkills(),
          ])
            .then(([rosterRes, skillsRes]) => {
              set({
                rosterAgents: rosterRes.agents,
                skills: skillsRes.skills,
              });
            })
            .catch(() => {
              // Best-effort background refresh; explicit loadInitialData recovers if transient.
            });
          break;
        }
        case 'group.turn_state': {
          if (isObjectRecord(payload)) {
            const turn = payload as GroupTurnStatePayload;
            if (typeof turn.rosterAgentId === 'string') {
              const agentId = turn.rosterAgentId;
              const liveState: AgentLiveStatus['state'] =
                turn.state === 'started'
                  ? 'running'
                  : turn.state === 'failed'
                    ? turn.failureReason === 'rate_limited'
                      ? 'rate_limited'
                      : 'error'
                    : 'idle';
              set((state) => ({
                activeRunsByAgentId: {
                  ...state.activeRunsByAgentId,
                  [agentId]: {
                    runId: turn.runId ?? state.activeRunsByAgentId[agentId]?.runId ?? '',
                    adapterId: turn.adapterId ?? state.activeRunsByAgentId[agentId]?.adapterId,
                    state: liveState,
                  },
                },
              }));
            }
          }
          break;
        }
        case 'agent.permission_requested': {
          if (isObjectRecord(payload) && typeof payload['requestId'] === 'string') {
            const p = payload;
            const optimistic: PermissionRequestRecord = {
              requestId: String(p['requestId']),
              runId: typeof p['runId'] === 'string' ? p['runId'] : event.run_id ?? 'unknown',
              sessionId: typeof p['sessionId'] === 'string' ? p['sessionId'] : 'unknown',
              workspaceId: event.workspace_id,
              channelId: event.channel_id,
              toolName: typeof p['toolName'] === 'string' ? p['toolName'] : 'tool',
              category: (typeof p['category'] === 'string'
                ? p['category']
                : 'other') as PermissionRequestRecord['category'],
              description:
                typeof p['description'] === 'string' ? p['description'] : '请求执行权限',
              targetPaths: Array.isArray(p['targetPaths'])
                ? p['targetPaths'].filter((v): v is string => typeof v === 'string')
                : undefined,
              command: typeof p['command'] === 'string' ? p['command'] : undefined,
              status: 'pending',
              decision: null,
              createdAt: event.created_at,
              resolvedAt: null,
            };
            set((state) => {
              const exists = state.pendingPermissions.some(
                (r) => r.requestId === optimistic.requestId,
              );
              return exists
                ? state
                : { pendingPermissions: [...state.pendingPermissions, optimistic] };
            });
            void get().refreshPendingPermissions().catch(() => {
              // Keep optimistic card if enrichment fails transiently.
            });
          }
          break;
        }
        case 'agent.permission_resolved': {
          if (isObjectRecord(payload) && typeof payload['requestId'] === 'string') {
            const requestId = payload['requestId'];
            set((state) => ({
              pendingPermissions: state.pendingPermissions.filter((r) => r.requestId !== requestId),
            }));
          }
          break;
        }
        case 'workspace.files_changed':
        case 'run.completed':
        case 'driver_run.completed': {
          const workspaceId =
            isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
              ? payload['workspaceId']
              : event.workspace_id;
          const rawChannelId =
            isObjectRecord(payload) && typeof payload['channelId'] === 'string'
              ? payload['channelId']
              : event.channel_id;
          const channelId =
            typeof rawChannelId === 'string' && rawChannelId.length > 0
              ? rawChannelId
              : (deps.getSelectedChannelId?.() ?? undefined);
          if (typeof workspaceId === 'string') {
            const state = get();
            const ws = state.workspaces.find((w) => w.id === workspaceId);
            if (workspaceId === state.selectedWorkspaceId && ws?.kind !== 'virtual') {
              void get()
                .loadWorkspaceDiff(workspaceId, {
                  scope: 'working_tree',
                  ...(channelId !== undefined ? { channelId } : {}),
                  ...(state.diffPaneCollapsed ? { statOnly: true } : {}),
                })
                .catch(() => {});
            }
          }
          break;
        }
        case 'worktree.snapshot_updated': {
          const workspaceId =
            isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
              ? payload['workspaceId']
              : event.workspace_id;
          if (typeof workspaceId === 'string') {
            const activeCount =
              isObjectRecord(payload) && typeof payload['activeCount'] === 'number'
                ? payload['activeCount']
                : undefined;
            const snapshotId =
              isObjectRecord(payload) && typeof payload['snapshotId'] === 'string'
                ? payload['snapshotId']
                : undefined;
            const nextState =
              isObjectRecord(payload) && typeof payload['state'] === 'string'
                ? (payload['state'] as WorkspaceWorktreesResponse['snapshots'][number]['state'])
                : undefined;
            if (activeCount !== undefined) {
              set((state) => {
                const existing = state.worktreesByWorkspace[workspaceId];
                if (existing === undefined) {
                  return state;
                }
                return {
                  worktreesByWorkspace: {
                    ...state.worktreesByWorkspace,
                    [workspaceId]: {
                      ...existing,
                      activeCount,
                      ...(snapshotId !== undefined && nextState !== undefined
                        ? {
                            snapshots: existing.snapshots.map((snap) =>
                              snap.id === snapshotId ? { ...snap, state: nextState } : snap,
                            ),
                          }
                        : {}),
                    },
                  },
                };
              });
            }
            const state = get();
            if (
              workspaceId === state.selectedWorkspaceId ||
              state.worktreesByWorkspace[workspaceId] !== undefined
            ) {
              void deps
                .getApiClient()
                .listWorkspaceWorktrees(workspaceId)
                .then((fresh) => {
                  if (Array.isArray(fresh?.snapshots)) {
                    set((s) => ({
                      worktreesByWorkspace: {
                        ...s.worktreesByWorkspace,
                        [workspaceId]: fresh,
                      },
                    }));
                  }
                })
                .catch(() => {});
            }
          }
          break;
        }
        default:
          break;
      }

      if (event.event_type.startsWith('run.') && isObjectRecord(payload)) {
        const adapterId = payload['adapterId'] as AdapterId | undefined;
        const status = payload['status'];
        const runtimeRunId =
          typeof payload['runId'] === 'string'
            ? payload['runId']
            : typeof event.run_id === 'string'
              ? event.run_id
              : null;
        if (adapterId && typeof status === 'string') {
          set((state) => {
            if (state.runtimeStatus === null) {
              return state;
            }
            const isStarting = status === 'queued' || status === 'starting';
            const isTerminal =
              status === 'completed' ||
              status === 'failed' ||
              status === 'aborted' ||
              status === 'stopped' ||
              status === 'timed_out';
            if (!isStarting && !isTerminal) {
              return state;
            }

            let delta = 0;
            if (isStarting) {
              if (
                event.seq_id <= state.runtimeStatusBaselineSeqId ||
                runtimeRunId === null ||
                trackedRuntimeRunIds.has(runtimeRunId) ||
                finishedRuntimeRunIds.has(runtimeRunId)
              ) {
                return state;
              }
              trackedRuntimeRunIds.add(runtimeRunId);
              delta = 1;
            } else {
              // A status refresh can race the WS terminal frame while the server still reports
              // activeRuns=1. Terminal frames must still settle that count even when their seq is
              // at/below the refresh baseline; duplicate terminal frames are absorbed by the floor.
              if (runtimeRunId !== null) {
                trackedRuntimeRunIds.delete(runtimeRunId);
                finishedRuntimeRunIds.add(runtimeRunId);
              }
              delta = -1;
            }

            const prevAdapterCount = state.runtimeStatus.perAdapterActive[adapterId] ?? 0;
            const nextAdapterCount = Math.max(0, prevAdapterCount + delta);
            const nextActiveRuns = Math.max(0, state.runtimeStatus.activeRuns + delta);
            return {
              runtimeStatus: {
                ...state.runtimeStatus,
                activeRuns: nextActiveRuns,
                perAdapterActive: {
                  ...state.runtimeStatus.perAdapterActive,
                  [adapterId]: nextAdapterCount,
                },
                latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
              },
            };
          });
        }
      }

      if (
        event.event_type === 'agent.turn_failed' &&
        isObjectRecord(payload) &&
        payload['reason'] === 'rate_limited'
      ) {
        // A provider can discover a hard quota block only when a real turn executes. Refresh
        // the model/quota probe immediately so the composer and recovery action stop offering
        // the failed engine as if it were still healthy. Runtime status is re-read too because
        // a finalizing failed run can race the terminal WS frame.
        void get().loadDriversModels(true).catch(() => {});
        void get().refreshRuntimeStatus(false).catch(() => {});
      }

      const turnStartedRunId = extractTurnStartedRunId(event);
      if (turnStartedRunId !== null) {
        set((state) => {
          if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
            return state;
          }
          const prev = state.runUsageWatermarks[turnStartedRunId] ?? {
            inputTokens: 0,
            outputTokens: 0,
            turnCounted: false,
          };
          if (prev.turnCounted) {
            return state;
          }
          return {
            runUsageWatermarks: {
              ...state.runUsageWatermarks,
              [turnStartedRunId]: { ...prev, turnCounted: true },
            },
            runtimeStatus: {
              ...state.runtimeStatus,
              usage: {
                ...state.runtimeStatus.usage,
                turns: state.runtimeStatus.usage.turns + 1,
              },
              latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
            },
          };
        });
      }

      const usageEvent = extractUsageEvent(event);
      if (usageEvent !== null) {
        set((state) => {
          if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
            return state;
          }
          const prev = state.runUsageWatermarks[usageEvent.runId] ?? {
            inputTokens: 0,
            outputTokens: 0,
            turnCounted: false,
          };
          const safeIn =
            Number.isFinite(usageEvent.inputTokens) && usageEvent.inputTokens >= 0
              ? Math.trunc(usageEvent.inputTokens)
              : 0;
          const safeOut =
            Number.isFinite(usageEvent.outputTokens) && usageEvent.outputTokens >= 0
              ? Math.trunc(usageEvent.outputTokens)
              : 0;
          const nextIn = Math.max(prev.inputTokens, safeIn);
          const nextOut = Math.max(prev.outputTokens, safeOut);
          const deltaIn = nextIn - prev.inputTokens;
          const deltaOut = nextOut - prev.outputTokens;
          if (deltaIn === 0 && deltaOut === 0) {
            return state;
          }
          return {
            runUsageWatermarks: {
              ...state.runUsageWatermarks,
              [usageEvent.runId]: {
                ...prev,
                inputTokens: nextIn,
                outputTokens: nextOut,
              },
            },
            runtimeStatus: {
              ...state.runtimeStatus,
              usage: {
                ...state.runtimeStatus.usage,
                inputTokens: state.runtimeStatus.usage.inputTokens + deltaIn,
                outputTokens: state.runtimeStatus.usage.outputTokens + deltaOut,
                totalTokens: state.runtimeStatus.usage.totalTokens + deltaIn + deltaOut,
              },
              latestSeqId: Math.max(state.runtimeStatus.latestSeqId, event.seq_id),
            },
          };
        });
      }
    },

    async handleReplayTruncated() {
      if (activeResyncPromise !== null) {
        resyncQueued = true;
        return activeResyncPromise;
      }
      const runPass = async (): Promise<void> => {
        const state = get();
        const wsId = state.selectedWorkspaceId;
        const selectedChId = deps.getSelectedChannelId?.() ?? undefined;
        const tasks: Array<Promise<unknown>> = [
          get().refreshPendingPermissions().catch(() => {}),
        ];
        if (wsId !== null) {
          const ws = state.workspaces.find((w) => w.id === wsId) ?? null;
          if (ws?.kind === 'git') {
            tasks.push(get().loadWorkspaceWorktrees(wsId).catch(() => {}));
          }
          if (ws?.kind !== 'virtual') {
            tasks.push(
              get()
                .loadWorkspaceDiff(wsId, {
                  scope: 'working_tree',
                  ...(selectedChId !== undefined ? { channelId: selectedChId } : {}),
                  ...(state.diffPaneCollapsed ? { statOnly: true } : {}),
                })
                .catch(() => {}),
            );
          }
        }
        if (deps.onReplayTruncated !== undefined) {
          tasks.push(Promise.resolve(deps.onReplayTruncated(wsId)).catch(() => {}));
        }
        await Promise.all(tasks);
      };

      activeResyncPromise = (async () => {
        try {
          do {
            resyncQueued = false;
            await runPass();
          } while (resyncQueued);
        } finally {
          activeResyncPromise = null;
        }
      })();
      return activeResyncPromise;
    },

    reset() {
      for (const timer of notificationTimers.values()) {
        clearTimeout(timer);
      }
      notificationTimers.clear();
      unlistenDaemonReconnect?.();
      unlistenDaemonReconnect = null;
      listeningReconnect = false;
      activeResyncPromise = null;
      resyncQueued = false;
      lastDaemonInstanceKey = null;
      hadConnectedWsBefore = false;
      trackedRuntimeRunIds.clear();
      finishedRuntimeRunIds.clear();
      set(toInitialAppSnapshot());
    },
  };
  });
}

export type {
  CanonicalAgentEvent,
  CreateRosterAgentRequest,
  CreateSkillRequest,
};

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

export function registerDaemonReconnectedListener(
  listener: DaemonReconnectedListener,
): () => void {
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
        void useAppStore.getState().handleReplayTruncated().catch(() => {});
      },
      onUnauthorized: (reason) => {
        useAppStore.getState().logout(reason);
      },
      onError: (err) => {
        useAppStore.getState().pushNotification('warning', 'WebSocket 连接提示', err.message);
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
