import {
  ContextDeliveryReceiptSchema,
  supportsPlannerMcp,
  type AdapterId,
  type AgentMemo,
  type CanonicalAgentEvent,
  type Channel,
  type ContextDeliveryReceipt,
  type CreateRosterAgentRequest,
  type CreateSkillRequest,
  type DiffDecisionRequestInput,
  type DiffDecisionResponse,
  type DiffRevertRequestInput,
  type DiffRevertResponse,
  type DiffScope,
  type DiffUndoRequestInput,
  type DiffUndoResponse,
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
  type ScenarioProfile,
  type ScopedDiffResponse,
  type SilentGitInitRequestInput,
  type SilentGitInitResponse,
  type Skill,
  type UpdateAgentMemoRequest,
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
import { useAssetScenarioStore } from './asset-scenario-store.js';
import { useNativeSessionStore } from './native-session-store.js';
import type {
  AgentLiveStatus,
  AppStoreSnapshot,
  ClientNotification,
  ComposerAnchor,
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
  markDiffDecision(
    workspaceId: string,
    req: DiffDecisionRequestInput,
  ): Promise<DiffDecisionResponse>;
  revertDiff(workspaceId: string, req: DiffRevertRequestInput): Promise<DiffRevertResponse>;
  undoDiff(workspaceId: string, req: DiffUndoRequestInput): Promise<DiffUndoResponse>;
  applyWorkspace(
    workspaceId: string,
    req?: WorkspaceApplyRequestInput,
  ): Promise<WorkspaceApplyResponse>;
  silentGitInit(
    workspaceId: string,
    req?: SilentGitInitRequestInput,
  ): Promise<SilentGitInitResponse>;
  loadWorkspaceWorktrees(workspaceId: string): Promise<WorkspaceWorktreesResponse>;
  restoreWorktreeSnapshot(
    workspaceId: string,
    snapId: string,
  ): Promise<RestoreWorktreeSnapshotResponse>;
  setWorktreeGcOpen(open: boolean): void;
  setComposerDraft(draft: string): void;
  setFocusedDiffFilePath(path: string | null): void;
  addComposerAnchor(
    anchor: Omit<ComposerAnchor, 'id'> & { readonly id?: string },
    channelId?: string | null,
  ): void;
  removeComposerAnchor(id: string, channelId?: string | null): void;
  clearComposerAnchors(channelId?: string | null): void;
  setDirectorMode(enabled: boolean): void;
  selectScenario(scenarioId: string | null): void;
  setChannelReceipt(channelId: string | null, receipt: ContextDeliveryReceipt): void;
  hydrateRunReceipt(
    runId: string,
    options?: { readonly channelId?: string | null; readonly preferDetail?: boolean },
  ): Promise<ContextDeliveryReceipt | null>;
  setCommandPaletteOpen(open: boolean): void;
  setWorkspaceImportOpen(open: boolean): void;
  setRightTab(tab: RightWorkbenchTab): void;
  setRightPanelOpen(open: boolean): void;
  selectWorkspace(workspaceId: string | null): void;
  loadInitialData(): Promise<void>;
  loadScenarios(workspaceId?: string): Promise<readonly ScenarioProfile[]>;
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
  loadAgentMemo(id: string): Promise<AgentMemo>;
  saveAgentMemo(id: string, body: UpdateAgentMemoRequest): Promise<AgentMemo>;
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

export interface AppStoreExtendedSnapshot extends AppStoreSnapshot {
  readonly composerAnchorsByChannelId: Readonly<Record<string, readonly ComposerAnchor[]>>;
}

export type AppStore = AppStoreExtendedSnapshot & AppStoreActions;

export interface DaemonReconnectedInfo {
  readonly daemonRestarted: boolean;
  readonly workspaceId: string | null;
  readonly serverActiveRunCount?: number;
}

export interface AppStoreDeps {
  getApiClient: () => ApiClient;
  getWsClient?: () => DaemonWsClient;
  onAuthenticated?: (token: string) => void;
  onLoggedOut?: () => void;
  onChannelUpdated?: (channel: Channel) => void;
  onWorkspaceApplied?: (res: WorkspaceApplyResponse, req?: WorkspaceApplyRequestInput) => void;
  onNativeSessionsIndexed?: () => void;
  onScenariosLoaded?: (scenarios: readonly ScenarioProfile[]) => void;
  onAssetSyncStatusChanged?: (payload: unknown) => void;
  onReplayTruncated?: (workspaceId: string | null) => void | Promise<void>;
  onDaemonReconnected?: (info: DaemonReconnectedInfo) => void | Promise<void>;
  readonly notificationAutoDismissMs?: number;
}

export function makeScopedDiffKey(workspaceId: string, scope: DiffScope): string {
  return `${workspaceId}:${scope}`;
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

function toInitialAppSnapshot(): AppStoreExtendedSnapshot {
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
    settingsSection: 'scenarios',
    sidebarCollapsed: false,
    mobileDrawerOpen: false,
    splitActivePane: 'stream',
    diffPaneCollapsed: true,
    diffPaneExplicitlyCollapsed: false,
    diffPaneWidth: DEFAULT_DIFF_PANE_WIDTH,
    scopedDiffsByKey: {},
    activeDiffScope: 'last_turn',
    activeDiffSnapshotId: null,
    diffViewMode: 'unified',
    worktreesByWorkspace: {},
    worktreeGcOpen: false,
    composerDraft: '',
    selectedScenarioId: null,
    commandPaletteOpen: false,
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
    composerAnchors: [],
    composerAnchorsByChannelId: {},
    directorMode: false,
    workspaces: [],
    selectedWorkspaceId: null,
    workspaceMemories: {},
    rosterAgents: [],
    agentMemos: {},
    skills: [],
    skillDetails: {},
    scannedSkills: [],
    roomTemplates: [],
    scenarios: [],
    channelReceipts: {},
    latestReceiptByRunId: {},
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
  let nativeSessionsStale = false;
  let activeResyncPromise: Promise<void> | null = null;
  let resyncQueued = false;
  let lastDaemonInstanceKey: string | null = null;
  let hadConnectedWsBefore = false;

  function recordHealthAndDetectRestart(health: HealthResponse): boolean {
    const nextKey =
      typeof health.daemonInstanceId === 'string' && health.daemonInstanceId.trim().length > 0
        ? health.daemonInstanceId.trim()
        : `pid:${health.pid}`;
    const prevKey = lastDaemonInstanceKey;
    lastDaemonInstanceKey = nextKey;
    return prevKey !== null && prevKey !== nextKey;
  }

  function triggerNativeSessionsRefresh(): void {
    if (deps.onNativeSessionsIndexed !== undefined) {
      deps.onNativeSessionsIndexed();
      return;
    }
    void useNativeSessionStore
      .getState()
      .loadSessions()
      .catch(() => {});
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
      if (activeView === 'sessions' && nativeSessionsStale) {
        nativeSessionsStale = false;
        triggerNativeSessionsRefresh();
      }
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
      const diff = await deps.getApiClient().getWorkspaceDiff(workspaceId, {
        ...opts,
        scope,
      });
      const requestedKey = makeScopedDiffKey(workspaceId, scope);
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
      const responseKey = makeScopedDiffKey(workspaceId, diff.scope);
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [requestedKey]: diff,
          [responseKey]: diff,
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

    async markDiffDecision(workspaceId, req) {
      const res = await deps.getApiClient().setDiffDecision(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('审阅标记响应格式无效。', res);
      }
      if (req.decision === 'kept' && res.mark?.decision !== 'kept') {
        throw new InvalidScopedDiffError('审阅标记未能在服务端持久化。', res);
      }
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope)]: res.diff,
          [makeScopedDiffKey(workspaceId, res.diff.scope)]: res.diff,
        },
      }));
      return res;
    },

    async revertDiff(workspaceId, req) {
      const res = await deps.getApiClient().revertDiff(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('还原响应格式无效。', res);
      }
      if (res.mark?.decision !== 'reverted') {
        throw new InvalidScopedDiffError('还原标记未能在服务端持久化。', res);
      }
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope)]: res.diff,
          [makeScopedDiffKey(workspaceId, res.diff.scope)]: res.diff,
        },
      }));
      return res;
    },

    async undoDiff(workspaceId, req) {
      const res = await deps.getApiClient().undoDiff(workspaceId, req);
      if (!isValidScopedDiffResponse(res?.diff)) {
        throw new InvalidScopedDiffError('撤销还原响应格式无效。', res);
      }
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, req.diffScope)]: res.diff,
          [makeScopedDiffKey(workspaceId, res.diff.scope)]: res.diff,
        },
      }));
      return res;
    },

    async applyWorkspace(workspaceId, req) {
      const res = await deps.getApiClient().applyWorkspace(workspaceId, req);
      const currentScope = get().activeDiffScope;
      set((state) => ({
        scopedDiffsByKey: {
          ...state.scopedDiffsByKey,
          [makeScopedDiffKey(workspaceId, res.diff.scope)]: res.diff,
          ...(currentScope !== res.diff.scope
            ? { [makeScopedDiffKey(workspaceId, currentScope)]: res.diff }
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

    async silentGitInit(workspaceId, req) {
      const res = await deps.getApiClient().silentGitInit(workspaceId, req);
      set((state) => {
        const nextScopedDiffs: Record<string, ScopedDiffResponse> = {};
        const prefix = `${workspaceId}:`;
        for (const [k, v] of Object.entries(state.scopedDiffsByKey)) {
          if (!k.startsWith(prefix)) {
            nextScopedDiffs[k] = v;
          }
        }
        return {
          workspaces: upsertById(state.workspaces, res.workspace),
          scopedDiffsByKey: nextScopedDiffs,
          activeDiffSnapshotId: null,
        };
      });
      void get()
        .loadWorkspaceWorktrees(workspaceId)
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

    setWorktreeGcOpen(worktreeGcOpen) {
      set({ worktreeGcOpen });
    },

    setComposerDraft(composerDraft) {
      set({ composerDraft });
    },

    setFocusedDiffFilePath(focusedDiffFilePath) {
      set({ focusedDiffFilePath });
    },

    addComposerAnchor(anchor, channelId) {
      const id =
        anchor.id && anchor.id.trim().length > 0
          ? anchor.id
          : `anchor_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const entry: ComposerAnchor = {
        id,
        filePath: anchor.filePath,
        lineNo: anchor.lineNo,
        comment: anchor.comment,
      };
      const scopedChannelId =
        typeof channelId === 'string' && channelId.trim().length > 0 ? channelId.trim() : null;
      set((state) => {
        const currentChannelAnchors =
          scopedChannelId !== null ? (state.composerAnchorsByChannelId[scopedChannelId] ?? []) : [];
        const existsInGlobal = state.composerAnchors.some(
          (a) =>
            a.id === id ||
            (a.filePath === anchor.filePath &&
              a.lineNo === anchor.lineNo &&
              a.comment === anchor.comment),
        );
        const existsInChannel =
          scopedChannelId !== null &&
          currentChannelAnchors.some(
            (a) =>
              a.id === id ||
              (a.filePath === anchor.filePath &&
                a.lineNo === anchor.lineNo &&
                a.comment === anchor.comment),
          );
        if (scopedChannelId !== null) {
          if (existsInChannel && existsInGlobal) {
            return state;
          }
          return {
            ...(existsInGlobal ? {} : { composerAnchors: [...state.composerAnchors, entry] }),
            ...(existsInChannel
              ? {}
              : {
                  composerAnchorsByChannelId: {
                    ...state.composerAnchorsByChannelId,
                    [scopedChannelId]: [...currentChannelAnchors, entry],
                  },
                }),
          };
        }
        if (existsInGlobal) {
          return state;
        }
        return {
          composerAnchors: [...state.composerAnchors, entry],
        };
      });
    },

    removeComposerAnchor(id, channelId) {
      const scopedChannelId =
        typeof channelId === 'string' && channelId.trim().length > 0 ? channelId.trim() : null;
      set((state) => {
        const nextByChannel: Record<string, readonly ComposerAnchor[]> = {
          ...state.composerAnchorsByChannelId,
        };
        if (scopedChannelId !== null) {
          nextByChannel[scopedChannelId] = (nextByChannel[scopedChannelId] ?? []).filter(
            (a) => a.id !== id,
          );
        } else {
          for (const [chId, list] of Object.entries(nextByChannel)) {
            nextByChannel[chId] = list.filter((a) => a.id !== id);
          }
        }
        return {
          composerAnchors: state.composerAnchors.filter((a) => a.id !== id),
          composerAnchorsByChannelId: nextByChannel,
        };
      });
    },

    clearComposerAnchors(channelId) {
      const scopedChannelId =
        typeof channelId === 'string' && channelId.trim().length > 0 ? channelId.trim() : null;
      if (scopedChannelId === null) {
        set({ composerAnchors: [], composerAnchorsByChannelId: {} });
        return;
      }
      set((state) => {
        const channelAnchors = state.composerAnchorsByChannelId[scopedChannelId] ?? [];
        const removedIds = new Set(channelAnchors.map((a) => a.id));
        const { [scopedChannelId]: _removed, ...restByChannel } = state.composerAnchorsByChannelId;
        return {
          composerAnchors: state.composerAnchors.filter((a) => !removedIds.has(a.id)),
          composerAnchorsByChannelId: restByChannel,
        };
      });
    },

    setDirectorMode(directorMode) {
      set({ directorMode });
    },

    selectScenario(selectedScenarioId) {
      set({ selectedScenarioId });
    },

    setChannelReceipt(channelId, receipt) {
      set((state) => ({
        latestReceiptByRunId: {
          ...state.latestReceiptByRunId,
          [receipt.runId]: receipt,
        },
        ...(channelId !== null && channelId.length > 0
          ? {
              channelReceipts: {
                ...state.channelReceipts,
                [channelId]: receipt,
              },
            }
          : {}),
      }));
    },

    async hydrateRunReceipt(runId, options) {
      if (!runId || runId.trim().length === 0) {
        return null;
      }
      const api = deps.getApiClient();
      let receipt: ContextDeliveryReceipt | null = null;
      if (options?.preferDetail) {
        try {
          const detail = await api.getDriverRun(runId);
          if (detail?.contextReceipt) {
            const parsed = ContextDeliveryReceiptSchema.safeParse(detail.contextReceipt);
            receipt = parsed.success ? parsed.data : detail.contextReceipt;
          }
        } catch {
          // Fallback to /receipt endpoint below
        }
      }
      if (receipt === null) {
        try {
          const res = await api.getDriverRunReceipt(runId);
          receipt = res.receipt ?? null;
        } catch {
          try {
            const detail = await api.getDriverRun(runId);
            if (detail?.contextReceipt) {
              const parsed = ContextDeliveryReceiptSchema.safeParse(detail.contextReceipt);
              receipt = parsed.success ? parsed.data : detail.contextReceipt;
            }
          } catch {
            receipt = null;
          }
        }
      }
      if (receipt !== null) {
        const resolvedChannelId = options?.channelId ?? receipt.channelId ?? null;
        get().setChannelReceipt(resolvedChannelId, receipt);
      }
      return receipt;
    },

    setCommandPaletteOpen(commandPaletteOpen) {
      set({ commandPaletteOpen });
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
      // 引擎体检（GET /api/doctor）在守护进程冷启动、尚无缓存报告时会触发一次可达数秒的本地扫描。
      // 它不能阻塞工作空间列表等首屏数据，否则侧边栏会先闪现「尚未导入项目」的空状态。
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
          templatesRes,
          permsRes,
          scenariosRes,
        ] = await Promise.all([
          api.getHealth(),
          api.getRuntimeStatus(),
          api.listWorkspaces(),
          api.listRosterAgents(),
          api.listSkills(),
          api.listRoomTemplates(),
          api.listPermissions({ status: 'pending' }),
          api.listScenarios(),
        ]);

        const currentSelected = get().selectedWorkspaceId;
        const selectedStillExists =
          currentSelected !== null && wsRes.workspaces.some((w) => w.id === currentSelected);
        const nextSelected = selectedStillExists
          ? currentSelected
          : (wsRes.workspaces[0]?.id ?? null);

        const currentScenario = get().selectedScenarioId;
        const nextScenario =
          currentScenario !== null && scenariosRes.scenarios.some((s) => s.id === currentScenario)
            ? currentScenario
            : null;

        const daemonRestarted = recordHealthAndDetectRestart(health);
        set((state) => ({
          health,
          runtimeStatus,
          runtimeStatusBaselineSeqId: runtimeStatus.latestSeqId,
          workspaces: wsRes.workspaces,
          selectedWorkspaceId: nextSelected,
          rosterAgents: rosterRes.agents,
          skills: skillsRes.skills,
          roomTemplates: templatesRes.templates,
          scenarios: scenariosRes.scenarios,
          selectedScenarioId: nextScenario,
          pendingPermissions: permsRes.requests,
          latestSeqId: Math.max(state.latestSeqId, health.latestSeqId, runtimeStatus.latestSeqId),
          loading: false,
          initialDataLoaded: true,
        }));
        deps.onScenariosLoaded?.(scenariosRes.scenarios);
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

    async loadScenarios(workspaceId) {
      const res = await deps.getApiClient().listScenarios(
        workspaceId !== undefined ? { workspaceId } : undefined,
      );
      set({ scenarios: res.scenarios });
      deps.onScenariosLoaded?.(res.scenarios);
      return res.scenarios;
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
          const readyAdapters = report.adapters.filter(
            (adapter) =>
              adapter.installed &&
              adapter.authStatus === 'authenticated' &&
              supportsPlannerMcp(adapter.adapterId, report),
          );
          const adapter = readyAdapters[0];
          if (adapter === undefined) {
            throw new Error(
              '未检测到已登录且支持 MCP 的 CLI。请在「设置 → 本地引擎体检」检查 Codex、Claude Code 或 OpenCode 的状态。',
            );
          }
          const existingPlanner = get().rosterAgents.find(
            (agent) =>
              agent.enabled && readyAdapters.some((entry) => entry.adapterId === agent.adapterId),
          );
          return (
            existingPlanner ??
            get().createRosterAgent({
              displayName: `Main Planner (${adapter.adapterId})`,
              adapterId: adapter.adapterId,
              canDelegate: true,
              monogram: 'MP',
            })
          );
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

    async loadAgentMemo(id) {
      const res = await deps.getApiClient().getAgentMemo(id);
      set((state) => ({
        agentMemos: { ...state.agentMemos, [id]: res.memo },
      }));
      return res.memo;
    },

    async saveAgentMemo(id, body) {
      const res = await deps.getApiClient().updateAgentMemo(id, body);
      set((state) => ({
        agentMemos: { ...state.agentMemos, [id]: res.memo },
      }));
      return res.memo;
    },

    async initPresets(input) {
      const res = await deps.getApiClient().initPresets(input);
      const scenariosRes = await deps.getApiClient().listScenarios().catch(() => null);
      set((state) => ({
        skills: res.skills,
        rosterAgents: res.agents,
        roomTemplates: res.roomTemplates,
        scenarios: scenariosRes !== null ? scenariosRes.scenarios : state.scenarios,
      }));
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
        case 'roster_agent.memo_updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['memo'])) {
            const memo = payload['memo'] as AgentMemo;
            set((state) => ({
              agentMemos: { ...state.agentMemos, [memo.rosterAgentId]: memo },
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
            deps.getApiClient().listScenarios(),
          ])
            .then(([rosterRes, skillsRes, scenariosRes]) => {
              set({
                rosterAgents: rosterRes.agents,
                skills: skillsRes.skills,
                scenarios: scenariosRes.scenarios,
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
        case 'workspace.files_changed': {
          const workspaceId =
            isObjectRecord(payload) && typeof payload['workspaceId'] === 'string'
              ? payload['workspaceId']
              : event.workspace_id;
          const channelId =
            isObjectRecord(payload) && typeof payload['channelId'] === 'string'
              ? payload['channelId']
              : undefined;
          if (typeof workspaceId === 'string') {
            const state = get();
            if (workspaceId === state.selectedWorkspaceId) {
              const isDesktop =
                typeof globalThis.window === 'undefined' || globalThis.window.innerWidth > 1023;
              if (isDesktop && !state.diffPaneExplicitlyCollapsed && state.diffPaneCollapsed) {
                set({ diffPaneCollapsed: false, rightPanelOpen: true });
              }
              void get()
                .loadWorkspaceDiff(workspaceId, {
                  scope: state.activeDiffScope,
                  ...(channelId !== undefined ? { channelId } : {}),
                  ...(state.activeDiffSnapshotId !== null
                    ? { snapshotId: state.activeDiffSnapshotId }
                    : {}),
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
        case 'native_session.indexed': {
          if (get().activeView === 'sessions') {
            nativeSessionsStale = false;
            triggerNativeSessionsRefresh();
          } else {
            nativeSessionsStale = true;
          }
          break;
        }
        case 'context.receipt_updated': {
          if (isObjectRecord(payload) && isObjectRecord(payload['receipt'])) {
            const parsed = ContextDeliveryReceiptSchema.safeParse(payload['receipt']);
            const receipt = parsed.success
              ? parsed.data
              : (typeof payload['receipt']['runId'] === 'string'
                  ? (payload['receipt'] as unknown as ContextDeliveryReceipt)
                  : null);
            if (receipt !== null) {
              const payloadChannelId =
                typeof payload['channelId'] === 'string'
                  ? payload['channelId']
                  : (receipt.channelId ?? event.channel_id ?? null);
              get().setChannelReceipt(payloadChannelId, receipt);
            }
          }
          break;
        }
        case 'asset.sync_status_changed': {
          deps.onAssetSyncStatusChanged?.(payload);
          break;
        }
        default:
          break;
      }

      if (event.event_type.startsWith('run.') && isObjectRecord(payload)) {
        const adapterId = payload['adapterId'] as AdapterId | undefined;
        const status = payload['status'];
        if (adapterId && typeof status === 'string') {
          set((state) => {
            if (state.runtimeStatus === null || event.seq_id <= state.runtimeStatusBaselineSeqId) {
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
            const delta = isStarting ? 1 : -1;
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
        const tasks: Array<Promise<unknown>> = [
          get().refreshPendingPermissions().catch(() => {}),
        ];
        if (wsId !== null) {
          const ws = state.workspaces.find((w) => w.id === wsId) ?? null;
          if (ws?.kind === 'git') {
            tasks.push(get().loadWorkspaceWorktrees(wsId).catch(() => {}));
          }
          const hasCachedDiff = Object.keys(state.scopedDiffsByKey).some((k) =>
            k.startsWith(`${wsId}:`),
          );
          if (ws?.kind !== 'virtual' && (!state.diffPaneCollapsed || hasCachedDiff)) {
            tasks.push(
              get()
                .loadWorkspaceDiff(wsId, {
                  scope: state.activeDiffScope,
                  ...(state.activeDiffSnapshotId !== null
                    ? { snapshotId: state.activeDiffSnapshotId }
                    : {}),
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
      nativeSessionsStale = false;
      activeResyncPromise = null;
      resyncQueued = false;
      lastDaemonInstanceKey = null;
      hadConnectedWsBefore = false;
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
    onScenariosLoaded: (scenarios) => {
      useAssetScenarioStore.getState().setScenarios(scenarios);
    },
    onAssetSyncStatusChanged: (payload) => {
      void useAssetScenarioStore.getState().refreshAfterSyncEvent(payload);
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
