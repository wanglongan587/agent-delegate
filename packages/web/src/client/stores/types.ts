import type {
  AgentMemo,
  CanonicalAgentEvent,
  Channel,
  ChannelMember,
  DiscoveredLocalSkill,
  DoctorReport,
  ExecutionPlan,
  GroupPausedForUserPayload,
  GroupRoutingDecisionPayload,
  GroupTurnStatePayload,
  HealthResponse,
  Message,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanDiffResponse,
  RequirementCard,
  RequirementCardExtractionMode,
  RoomAgentSession,
  RoomTemplate,
  RosterAgent,
  RuntimeStatusResponse,
  Skill,
  SkillDetail,
  SubtaskLogsResponse,
  ToolCategory,
  Workspace,
  WorkspaceMemory,
  WorktreeMergeConflictPayload,
} from '@agent-delegate/shared';
import type { ApiClientError } from '../lib/api-client.js';
import type { WsConnectionStatus } from '../lib/ws-client.js';

export type AuthStatus = 'checking' | 'unauthenticated' | 'authenticated' | 'invalid_token';
export type ThemeMode = 'dark' | 'light';
export type RightWorkbenchTab = 'dag' | 'stream' | 'diff';

export interface ToolCallEntry {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly category: ToolCategory;
  readonly input?: unknown;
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

export interface RunStreamUsage {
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
  readonly status: 'running' | 'completed' | 'failed';
  readonly text: string;
  readonly thinking: string;
  readonly toolCalls: readonly ToolCallEntry[];
  readonly inspectedFiles: readonly string[];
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

export interface RunUsageWatermark {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly turnCounted: boolean;
}

export interface ClientNotification {
  readonly id: string;
  readonly level: 'info' | 'warning' | 'error' | 'success';
  readonly title: string;
  readonly message: string;
  readonly createdAt: string;
}

export interface ChannelRoutingStatus {
  readonly lastDecision?: GroupRoutingDecisionPayload;
  readonly turnState?: GroupTurnStatePayload;
  readonly pausedForUser?: GroupPausedForUserPayload;
}

export type ApprovePlanOutcome =
  | { readonly ok: true; readonly dirtyWorkingTree: false }
  | { readonly ok: false; readonly dirtyWorkingTree: true; readonly error: ApiClientError };

export interface AppStoreSnapshot {
  readonly token: string | null;
  readonly authStatus: AuthStatus;
  readonly authError: string | null;
  readonly wsStatus: WsConnectionStatus;
  readonly latestSeqId: number;
  readonly theme: ThemeMode;
  readonly rightTab: RightWorkbenchTab;
  readonly rightPanelOpen: boolean;
  readonly health: HealthResponse | null;
  readonly runtimeStatus: RuntimeStatusResponse | null;
  readonly runtimeStatusBaselineSeqId: number;
  readonly runUsageWatermarks: Readonly<Record<string, RunUsageWatermark>>;
  readonly doctorReport: DoctorReport | null;
  readonly doctorScanning: boolean;
  readonly workspaces: readonly Workspace[];
  readonly selectedWorkspaceId: string | null;
  readonly workspaceMemories: Readonly<Record<string, WorkspaceMemory>>;
  readonly rosterAgents: readonly RosterAgent[];
  readonly agentMemos: Readonly<Record<string, AgentMemo>>;
  readonly skills: readonly Skill[];
  readonly skillDetails: Readonly<Record<string, SkillDetail>>;
  readonly scannedSkills: readonly DiscoveredLocalSkill[];
  readonly roomTemplates: readonly RoomTemplate[];
  readonly pendingPermissions: readonly PermissionRequestRecord[];
  readonly activeRunsByAgentId: Readonly<Record<string, AgentLiveStatus>>;
  readonly notifications: readonly ClientNotification[];
  readonly loading: boolean;
  readonly error: string | null;
}

export interface ChatStoreSnapshot {
  readonly channelsByWorkspace: Readonly<Record<string, readonly Channel[]>>;
  readonly selectedChannelId: string | null;
  readonly channelMembers: Readonly<Record<string, readonly ChannelMember[]>>;
  readonly channelSessions: Readonly<Record<string, readonly RoomAgentSession[]>>;
  readonly messagesByChannel: Readonly<Record<string, readonly Message[]>>;
  readonly requirementCardsByWorkspace: Readonly<Record<string, readonly RequirementCard[]>>;
  readonly extractionModeByCardId: Readonly<Record<string, RequirementCardExtractionMode>>;
  readonly routingStatusByChannel: Readonly<Record<string, ChannelRoutingStatus>>;
  readonly liveStreamsByRunId: Readonly<Record<string, RunStreamBuffer>>;
  readonly subtaskDriverRunMetaByRunId: Readonly<
    Record<string, { readonly planId: string; readonly subtaskId: string }>
  >;
  readonly activeRunIdsByChannel: Readonly<Record<string, readonly string[]>>;
  readonly loadingChannels: boolean;
  readonly loadingMessages: boolean;
  readonly sendingMessage: boolean;
  readonly extractingCard: boolean;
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
  readonly mergeConflictsByPlanId: Readonly<Record<string, readonly WorktreeMergeConflictPayload[]>>;
  readonly loadingPlans: boolean;
  readonly loadingPlanDetail: boolean;
  readonly mutatingPlan: boolean;
  readonly error: string | null;
}
