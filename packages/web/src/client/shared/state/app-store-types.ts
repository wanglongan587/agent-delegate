import type {
  ActiveRoutingGroupResponse,
  RoutingSelectionRequest,
  SaveRoutingTeamRequest,
  AdapterId,
  ApplyCompiledRoutingRequestInput,
  ApplyCompiledRoutingResponse,
  ApplyRecommendedTeamResponse,
  Channel,
  CompileNaturalLanguageRoutingRequest,
  DiffRevertRequestInput,
  DiffRevertResponse,
  DiffScope,
  DiffUndoRequestInput,
  DiffUndoResponse,
  DiscardChannelWorktreeResponse,
  DoctorReport,
  DriversModelsResponse,
  DryRunRoutingRequestInput,
  DryRunRoutingResponse,
  EventEnvelope,
  GetWorkspaceDiffQueryInput,
  HealthResponse,
  ListRoutingGroupRevisionsResponse,
  PermissionDecision,
  PlanDiffResponse,
  RestoreWorktreeSnapshotResponse,
  RollbackRoutingGroupResponse,
  RosterAgent,
  RoutingCompilationPreview,
  RuntimeStatusResponse,
  ScanLocalSkillsRequest,
  ScopedDiffResponse,
  UpdateRosterAgentRequest,
  UpdateSkillRequest,
  UpdateWorkspaceMemoryRequest,
  UpdateWorkspaceRequest,
  UpsertRoutingGroupRequestInput,
  Workspace,
  WorkspaceApplyRequestInput,
  WorkspaceApplyResponse,
  WorkspaceKind,
  WorkspaceMemory,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/contracts';
import type { StoreApi } from 'zustand';
import type {
  ApiClient,
  CreateRosterAgentInput,
  CreateSkillInput,
  CreateWorkspaceInput,
  ImportLocalSkillsInput,
  InitPresetsInput,
  SyncWorkspaceMemoryInput,
} from '../api/api-client.js';
import type { DaemonWsClient, WsConnectionStatus } from '../api/ws-client.js';
import {
  isValidScopedDiffPayload,
  makeScopedDiffCacheKey,
  type ScopedDiffKeyExtras,
} from '../lib/diff-adapter.js';
import type {
  AppStoreSnapshot,
  ClientNotification,
  ConversationTopologyModalState,
  DiffViewMode,
  PinnedTopologySelection,
  RightWorkbenchTab,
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
  setPendingRosterAgentId(agentId: string | null): void;
  setPendingEngineAdapterId(adapterId: AdapterId | null): void;
  setRoomMembersModalOpen(open: boolean): void;
  setUnsavedDraftSource(source: 'roster' | 'assets' | null): void;
  requestGuardedAction(action: () => void): boolean;
  cancelPendingGuardAction(): void;
  confirmDiscardPendingGuardAction(): void;
  openSettings(
    section?: SettingsSection,
    options?: { readonly roleId?: string; readonly adapterId?: AdapterId },
  ): void;
  exitSettings(): void;
  setNavigationOrigin(
    origin: {
      readonly workspaceId: string | null;
      readonly channelId: string | null;
      readonly activeView: StudioActiveView;
      readonly scrollTop?: number;
    } | null,
  ): void;
  setSidebarCollapsed(collapsed: boolean): void;
  setMobileDrawerOpen(open: boolean): void;
  setSplitActivePane(pane: SplitActivePane): void;
  setDiffPaneCollapsed(collapsed: boolean, options?: { readonly explicit?: boolean }): void;
  setDiffPaneWidth(width: number): void;
  openTopologySidebar(selection?: PinnedTopologySelection | null): void;
  closeTopologySidebar(): void;
  clearPinnedTopologySelection(): void;
  openTopologyModal(state: ConversationTopologyModalState): void;
  closeTopologyModal(): void;
  loadWorkspaceDiff(
    workspaceId: string,
    opts?: GetWorkspaceDiffQueryInput & {
      readonly legacyFallbackPlanDiff?: PlanDiffResponse;
    },
  ): Promise<ScopedDiffResponse>;
  setActiveDiffScope(scope: DiffScope): void;
  setActiveDiffSnapshotId(snapshotId: string | null): void;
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
  refreshWorkspaces(): Promise<void>;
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
  loadActiveRoutingGroup(workspaceId?: string | null): Promise<ActiveRoutingGroupResponse | null>;
  saveRoutingTeam(input: SaveRoutingTeamRequest): Promise<ActiveRoutingGroupResponse>;
  changeRoutingSelection(input: RoutingSelectionRequest): Promise<ActiveRoutingGroupResponse>;
  saveActiveRoutingGroup(
    input: UpsertRoutingGroupRequestInput,
  ): Promise<ActiveRoutingGroupResponse>;
  compileNaturalLanguageRouting(
    input: CompileNaturalLanguageRoutingRequest,
  ): Promise<RoutingCompilationPreview>;
  applyCompiledRouting(
    input: ApplyCompiledRoutingRequestInput,
  ): Promise<ApplyCompiledRoutingResponse>;
  dryRunRouting(input: DryRunRoutingRequestInput): Promise<DryRunRoutingResponse>;
  listRoutingGroupRevisions(groupId: string): Promise<ListRoutingGroupRevisionsResponse>;
  rollbackRoutingGroup(
    groupId: string,
    targetRevision: number,
    expectedRevision?: number,
  ): Promise<RollbackRoutingGroupResponse>;
  applyRecommendedTeam(
    workspaceId?: string | null,
    expectedRevision?: number,
  ): Promise<ApplyRecommendedTeamResponse>;
  openRoutingStudio(): void;
  openMemoryStudio(lesson?: { workspaceId: string; lessonId?: string; entryId?: string }): void;
  clearChannelRoutingReceipt(channelId: string): void;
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
  pushNotification(level: ClientNotification['level'], title: string, message: string): void;
  dismissNotification(id: string): void;
  tickClock(nowMs?: number): void;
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

export interface AppStoreSliceContext {
  readonly deps: AppStoreDeps;
  readonly set: StoreApi<AppStore>['setState'];
  readonly get: StoreApi<AppStore>['getState'];
  readonly autoDismissMs: number;
  readonly notificationTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly trackedRuntimeRunIds: Set<string>;
  readonly finishedRuntimeRunIds: Set<string>;
  readonly diffRequestSeqByKey: Map<string, number>;
  readonly workspaceMemoryReqSeq: Map<string, number>;
  pendingPlannerSetup: Promise<RosterAgent> | undefined;
  unlistenDaemonReconnect: (() => void) | null;
  listeningReconnect: boolean;
  activeResyncPromise: Promise<void> | null;
  resyncQueued: boolean;
  lastDaemonInstanceKey: string | null;
  hadConnectedWsBefore: boolean;
  activeSnapshotRequestSeq: number;
  bumpWorkspaceMemorySeq(workspaceId: string): number;
  recordHealthAndDetectRestart(health: HealthResponse): boolean;
  clearNotificationTimer(id: string): void;
  notifyDaemonReconnected(daemonRestarted: boolean): Promise<void>;
}

export function makeScopedDiffKey(
  workspaceId: string,
  scope: DiffScope,
  channelId: string = '',
  extra?: ScopedDiffKeyExtras,
): string {
  return makeScopedDiffCacheKey(workspaceId, scope, channelId, extra);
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

function resolveEffectiveTheme(pref: ThemePreference): ThemeMode {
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

export function clampDiffPaneWidth(width: number): number {
  if (!Number.isFinite(width)) {
    return DEFAULT_DIFF_PANE_WIDTH;
  }
  return Math.max(MIN_DIFF_PANE_WIDTH, Math.min(MAX_DIFF_PANE_WIDTH, Math.round(width)));
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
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
  return isValidScopedDiffPayload(diff);
}

export function upsertById<T extends { readonly id: string }>(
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

export function removeById<T extends { readonly id: string }>(
  list: readonly T[],
  id: string,
): readonly T[] {
  return list.filter((item) => item.id !== id);
}

export function toInitialAppSnapshot(): AppStoreSnapshot {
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
    pendingRosterAgentId: null,
    pendingEngineAdapterId: null,
    assetsInitialTab: 'routing',
    memoryLessonId: null,
    memoryEntryId: null,
    memoryConflicts: [],
    activeRoutingGroupByScope: {},
    latestRoutingReceiptByChannelId: {},
    roomMembersModalOpen: false,
    unsavedDraftSource: null,
    pendingGuardAction: null,
    returnViewFromSettings: 'workspaces',
    navigationOrigin: null,
    sidebarCollapsed: false,
    mobileDrawerOpen: false,
    splitActivePane: 'stream',
    diffPaneCollapsed: true,
    diffPaneExplicitlyCollapsed: false,
    diffPaneWidth: DEFAULT_DIFF_PANE_WIDTH,
    topologySidebarOpen: false,
    pinnedTopologySelection: null,
    topologyModalState: null,
    scopedDiffsByKey: {},
    scopedDiffStatsByKey: {},
    scopedDiffFullByKey: {},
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
    workspaceMemoryRevisionByWorkspaceId: {},
    rosterAgents: [],
    agentMemosByAgentId: {},
    memoRevisionByAgentId: {},
    clockNowMs: Date.now(),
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
