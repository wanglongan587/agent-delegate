import type {
  ActiveRoutingGroupResponse,
  AdapterId,
  AgentMemo,
  CanonicalAgentEvent,
  Channel,
  ChannelMember,
  DiffScope,
  DiscoveredLocalSkill,
  DoctorReport,
  DriversModelsResponse,
  ExecutionPlan,
  GroupRoutingDecisionPayload,
  GroupTurnStatePayload,
  HealthResponse,
  Message,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanDiffResponse,
  RoomAgentSession,
  RosterAgent,
  RuntimeStatusResponse,
  ScopedDiffResponse,
  Skill,
  SkillDetail,
  SubtaskLogsResponse,
  TaskRoutingGroup,
  TaskRoutingReceipt,
  ToolCategory,
  Workspace,
  WorkspaceMemory,
  WorkspaceWorktreesResponse,
  WorktreeMergeConflictPayload,
} from '@agent-delegate/contracts';
import type { ApiClientError } from '../api/api-client.js';
import type { WsConnectionStatus } from '../api/ws-client.js';

type AuthStatus = 'checking' | 'unauthenticated' | 'authenticated' | 'invalid_token';
export type ThemeMode = 'dark' | 'light';
export type ThemePreference = 'system' | 'light' | 'dark';
export type RightWorkbenchTab = 'dag' | 'stream' | 'diff';
export type StudioActiveView = 'inbox' | 'workspaces' | 'settings' | 'assets';
export type SettingsSection = 'engines' | 'roster' | 'general';
export type SplitActivePane = 'stream' | 'diff';
export type DiffViewMode = 'unified' | 'split';

export interface ToolCallEntry {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly input?: unknown;
  readonly inputTruncated?: boolean;
  readonly outputDelta: string;
  readonly output?: unknown;
  readonly isError: boolean;
  readonly status: 'running' | 'finished';
  readonly rawPointer?: {
    readonly logPath: string;
    readonly lineStart?: number;
    readonly lineEnd?: number;
  };
}

export type StreamTimelineMarker =
  | { readonly kind: 'tool'; readonly atTextOffset: number; readonly toolCallId: string }
  | { readonly kind: 'steer'; readonly atTextOffset: number; readonly messageId: number };

interface RunStreamUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
}

export interface RunStreamBuffer {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId?: string;
  readonly channelId: string | null;
  readonly workspaceId: string | null;
  readonly subtaskId?: string;
  readonly planId?: string;
  readonly status: 'running' | 'completed_pending_persist' | 'completed' | 'failed';
  readonly text: string;
  readonly thinking: string;
  readonly toolCalls: readonly ToolCallEntry[];
  readonly markers?: readonly StreamTimelineMarker[];
  readonly inspectedFiles: readonly string[];
  readonly editedFiles?: readonly string[];
  readonly usage: RunStreamUsage | null;
  readonly errorMessage: string | null;
  readonly failureReason: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface AgentLiveStatus {
  readonly runId: string;
  readonly adapterId?: string;
  readonly state: 'idle' | 'running' | 'rate_limited' | 'error';
}

interface RunUsageWatermark {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly turnCounted: boolean;
}

export interface ClientNotification {
  readonly id: string;
  readonly level: 'info' | 'warning' | 'error' | 'success' | 'attend';
  readonly title: string;
  readonly message: string;
  readonly createdAt: string;
}

export interface ChannelRoutingStatus {
  readonly lastDecision?: GroupRoutingDecisionPayload;
  readonly turnState?: GroupTurnStatePayload;
}

export type ApprovePlanOutcome =
  | { readonly ok: true; readonly dirtyWorkingTree: false }
  | { readonly ok: false; readonly dirtyWorkingTree: true; readonly error: ApiClientError };

export interface QueuedMessageItem {
  readonly queueItemId: string;
  readonly position?: number;
  readonly preview?: string;
}

export interface PinnedTopologySelection {
  readonly channelId: string;
  readonly receipt: TaskRoutingReceipt;
  readonly turnStatus: 'running' | 'completed' | 'failed';
  readonly isolationMode?: 'local' | 'worktree';
  readonly startedAt?: string | null;
  readonly messageId?: number | null;
}

export interface ConversationTopologyModalState {
  readonly mode?: 'conversation' | 'studio';
  readonly group?: TaskRoutingGroup | null;
  readonly channelId: string | null;
  readonly receipt: TaskRoutingReceipt;
  readonly turnStatus: 'running' | 'completed' | 'failed' | 'dryrun';
  readonly isolationMode: 'local' | 'worktree';
  readonly startedAt: string | null;
  readonly messageId: number | null;
  readonly hidePinAction: boolean;
  readonly followLive: boolean;
  readonly runId: string | null;
  readonly baselineMessageId: number | null;
}

export interface AppStoreSnapshot {
  readonly token: string | null;
  readonly authStatus: AuthStatus;
  readonly authError: string | null;
  readonly wsStatus: WsConnectionStatus;
  readonly latestSeqId: number;
  readonly theme: ThemeMode;
  readonly themePreference: ThemePreference;
  readonly activeView: StudioActiveView;
  readonly settingsSection: SettingsSection;
  readonly pendingRosterAgentId: string | null;
  readonly pendingEngineAdapterId: AdapterId | null;
  readonly assetsInitialTab: 'routing' | 'memory';
  readonly memoryLessonId: string | null;
  readonly memoryEntryId: string | null;
  readonly memoryConflicts: readonly { workspaceId: string; entryId: string }[];
  readonly activeRoutingGroupByScope: Readonly<Record<string, ActiveRoutingGroupResponse>>;
  readonly latestRoutingReceiptByChannelId: Readonly<Record<string, TaskRoutingReceipt>>;
  readonly roomMembersModalOpen: boolean;
  readonly unsavedDraftSource: 'roster' | 'assets' | null;
  readonly pendingGuardAction: (() => void) | null;
  readonly returnViewFromSettings: StudioActiveView;
  readonly navigationOrigin: {
    readonly workspaceId: string | null;
    readonly channelId: string | null;
    readonly activeView: StudioActiveView;
    readonly scrollTop?: number;
  } | null;
  readonly sidebarCollapsed: boolean;
  readonly mobileDrawerOpen: boolean;
  readonly splitActivePane: SplitActivePane;
  readonly diffPaneCollapsed: boolean;
  readonly diffPaneExplicitlyCollapsed: boolean;
  readonly diffPaneWidth: number;
  readonly topologySidebarOpen: boolean;
  readonly pinnedTopologySelection: PinnedTopologySelection | null;
  readonly topologyModalState: ConversationTopologyModalState | null;
  readonly scopedDiffsByKey: Readonly<Record<string, ScopedDiffResponse>>;
  readonly scopedDiffStatsByKey: Readonly<Record<string, ScopedDiffResponse>>;
  readonly scopedDiffFullByKey: Readonly<Record<string, ScopedDiffResponse>>;
  readonly scopedDiffStatOnlyByKey: Readonly<Record<string, boolean>>;
  readonly activeDiffScope: DiffScope;
  readonly activeDiffSnapshotId: string | null;
  readonly diffViewMode: DiffViewMode;
  readonly worktreesByWorkspace: Readonly<Record<string, WorkspaceWorktreesResponse>>;
  readonly composerDraft: string;
  readonly workspaceImportOpen: boolean;
  readonly rightTab: RightWorkbenchTab;
  readonly rightPanelOpen: boolean;
  readonly health: HealthResponse | null;
  readonly runtimeStatus: RuntimeStatusResponse | null;
  readonly runtimeStatusBaselineSeqId: number;
  readonly runUsageWatermarks: Readonly<Record<string, RunUsageWatermark>>;
  readonly doctorReport: DoctorReport | null;
  readonly doctorScanning: boolean;
  readonly driversModels: DriversModelsResponse | null;
  readonly modelsLoading: boolean;
  readonly focusedDiffFilePath: string | null;
  readonly workspaces: readonly Workspace[];
  readonly selectedWorkspaceId: string | null;
  readonly workspaceMemories: Readonly<Record<string, WorkspaceMemory>>;
  readonly workspaceMemoryRevisionByWorkspaceId: Readonly<Record<string, number>>;
  readonly rosterAgents: readonly RosterAgent[];
  readonly agentMemosByAgentId: Readonly<Record<string, AgentMemo>>;
  readonly memoRevisionByAgentId: Readonly<Record<string, number>>;
  readonly clockNowMs: number;
  readonly skills: readonly Skill[];
  readonly skillDetails: Readonly<Record<string, SkillDetail>>;
  readonly scannedSkills: readonly DiscoveredLocalSkill[];
  readonly pendingPermissions: readonly PermissionRequestRecord[];
  readonly activeRunsByAgentId: Readonly<Record<string, AgentLiveStatus>>;
  readonly notifications: readonly ClientNotification[];
  readonly loading: boolean;
  readonly initialDataLoaded: boolean;
  readonly error: string | null;
}

export type SubtaskDrawerFocusIntent = 'default' | 'reassign' | 'terminal';

export interface ChatStoreSnapshot {
  readonly channelsByWorkspace: Readonly<Record<string, readonly Channel[]>>;
  readonly selectedChannelId: string | null;
  readonly channelMembers: Readonly<Record<string, readonly ChannelMember[]>>;
  readonly channelSessions: Readonly<Record<string, readonly RoomAgentSession[]>>;
  readonly messagesByChannel: Readonly<Record<string, readonly Message[]>>;
  readonly routingStatusByChannel: Readonly<Record<string, ChannelRoutingStatus>>;
  readonly liveStreamsByRunId: Readonly<Record<string, RunStreamBuffer>>;
  readonly subtaskDriverRunMetaByRunId: Readonly<
    Record<string, { readonly planId: string; readonly subtaskId: string }>
  >;
  readonly activeRunIdsByChannel: Readonly<Record<string, readonly string[]>>;
  readonly queuedCountByChannel: Readonly<Record<string, number>>;
  readonly queuedItemsByChannel: Readonly<Record<string, readonly QueuedMessageItem[]>>;
  readonly subtaskDrawerId: string | null;
  readonly subtaskDrawerFocusIntent: SubtaskDrawerFocusIntent;
  readonly subtaskDrawerFocusNonce: number;
  readonly loadingChannels: boolean;
  readonly loadingMessages: boolean;
  readonly sendingMessage: boolean;
  readonly error: string | null;
}

export interface PlanStoreSnapshot {
  readonly plansByWorkspace: Readonly<Record<string, readonly ExecutionPlan[]>>;
  readonly selectedPlanId: string | null;
  readonly planDetailsById: Readonly<Record<string, PlanDetailResponse>>;
  readonly selectedSubtaskId: string | null;
  readonly planDiffsByKey: Readonly<Record<string, PlanDiffResponse>>;
  readonly subtaskLogsById: Readonly<Record<string, SubtaskLogsResponse>>;
  readonly liveSubtaskEventsByRunId: Readonly<Record<string, readonly CanonicalAgentEvent[]>>;
  readonly dirtyTreeConflictPlanId: string | null;
  readonly mergeConflictsByPlanId: Readonly<
    Record<string, readonly WorktreeMergeConflictPayload[]>
  >;
  readonly loadingPlans: boolean;
  readonly loadingPlanDetail: boolean;
  readonly mutatingPlan: boolean;
  readonly error: string | null;
}
