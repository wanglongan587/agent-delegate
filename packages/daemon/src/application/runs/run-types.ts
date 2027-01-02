import {
  type AdapterId,
  type CanonicalAgentEvent,
  type DriverRunDetailResponse,
  DriverRunDetailResponseSchema,
  type DriverRunStatus,
  type IsolationMode,
  type McpServerRef,
  type McpSessionRole,
  type ReasoningEffort,
  type TurnFailureReason,
  type WorkspaceKind,
} from '@agent-delegate/contracts';
import type { StatePaths } from '../../domain/paths/state-paths-policy.js';
import type {
  AgentDriverRegistryPort,
  DriverImageAttachment,
  DriverProcessSpawnInfo,
  DriverTurnHandle,
  PermissionBrokerPort,
} from '../../ports/agent-driver.js';
import type {
  EventsLogRepositoryPort,
  ProcessRunsRepositoryPort,
  RosterAgentsRepositoryPort,
  SkillsIndexRepositoryPort,
  WorkspacesRepositoryPort,
} from '../../ports/repositories.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type {
  EventBusPort,
  McpReviewVerificationContextPort,
  McpSessionServerPort,
} from '../../ports/runtime.js';
import type { SessionOverlayPort } from '../../ports/workspace-vcs.js';
import type { WorktreeSlotIsolationPort } from '../../ports/worktree-isolation.js';

export const ABORT_GRACE_MS = 5000;
export const DEFAULT_SESSION_TEARDOWN_GRACE_MS = 1000;
export const EVENT_DRAIN_GRACE_MS = 1000;
export const WORKSPACE_FILES_CHANGED_DEBOUNCE_MS = 250;

export type DriverRunServiceErrorCode =
  | 'ADAPTER_UNAVAILABLE'
  | 'RUN_NOT_FOUND'
  | 'INVALID_CWD'
  | 'INVALID_REQUEST'
  | 'ROSTER_AGENT_NOT_FOUND'
  | 'ROSTER_AGENT_DISABLED'
  | 'UNKNOWN_SKILL';

export class DriverRunServiceError extends Error {
  readonly code: DriverRunServiceErrorCode;
  readonly details?: unknown;

  constructor(
    code: DriverRunServiceErrorCode,
    message: string,
    options?: { readonly details?: unknown },
  ) {
    super(message);
    this.name = 'DriverRunServiceError';
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }
}

export interface DriverRunInternalOptions {
  readonly isolatedExtraction?: boolean;
  readonly authorizeExtraction?: () => boolean;
  readonly mcpRefs?: readonly McpServerRef[];
  readonly mcpSessionRole?: McpSessionRole;
  readonly taskMessageId?: number;
  readonly reviewContext?: McpReviewVerificationContextPort;
  readonly subtaskId?: string | null;
  readonly extraInstructions?: readonly string[];
  readonly allowDisabledRosterAgent?: boolean;
  readonly workspaceMemoryOverride?: string;
  readonly agentMemoOverride?: string;
  readonly personaPromptOverride?: string;
  readonly allowedMcpTools?: readonly string[];
  readonly allowWholeWorkspace?: boolean;
  readonly readonlyPaths?: readonly string[];
  readonly suppressBusEvents?: boolean;
  readonly isolationMode?: IsolationMode;
  readonly effort?: ReasoningEffort | null;
  readonly worktreePath?: string | null;
  readonly snapshotId?: string | null;
  readonly worktreeSnapshotId?: string | null;
  readonly planId?: string | null;
  readonly roleCode?: string | null;
  readonly forkSession?: boolean;
  readonly images?: readonly DriverImageAttachment[];
  readonly onProcessSpawned?: (info: DriverProcessSpawnInfo) => void;
}

export type DriverRunPolicyFailureKind =
  'allow_paths_violation' | 'permission_denied' | 'ungated_tool_execution';

export interface DriverRunCompletion {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly status: DriverRunStatus;
  readonly nativeSessionId: string | null;
  readonly processRunId: string | null;
  readonly logPath: string | null;
  readonly stderrPath: string | null;
  readonly text: string;
  readonly failureReason: TurnFailureReason | null;
  readonly policyFailureKind?: DriverRunPolicyFailureKind | null;
  readonly error: string | null;
  readonly events: readonly CanonicalAgentEvent[];
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly claudeConfigDir?: string | null;
}

export interface DriverRunRuntimeSummary {
  readonly activeRuns: number;
  readonly globalMaxParallel: number;
  readonly perAdapterActive: Record<AdapterId, number>;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly totalTokens: number;
    readonly turns: number;
  };
}

export interface BeforeWritableTurnContext {
  readonly workspaceId: string;
  readonly workspaceKind: WorkspaceKind;
  readonly channelId: string | null;
  readonly runId: string;
  readonly roleCode: string | null;
  readonly targetDir: string;
  readonly worktreeSnapshotId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
}

export interface AfterWritableTurnContext extends BeforeWritableTurnContext {
  readonly changedPaths: readonly string[];
  readonly status: DriverRunStatus;
}

export interface DriverRunServiceOptions {
  readonly memoryPrompt?: (
    workspaceId: string,
    sessionId: string,
  ) => import('../../ports/automatic-memory.js').MemoryPrompt;
  readonly registry: AgentDriverRegistryPort;
  readonly mounter: SessionOverlayPort;
  readonly permissionBroker: PermissionBrokerPort;
  readonly mcpServer: McpSessionServerPort;
  readonly eventBus: EventBusPort;
  readonly getBaseUrl: () => string;
  readonly daemonToken: string;
  readonly workspacesRepo?: WorkspacesRepositoryPort;
  readonly rosterAgentsRepo?: RosterAgentsRepositoryPort;
  readonly skillsIndexRepo?: SkillsIndexRepositoryPort;
  readonly processRunsRepo?: ProcessRunsRepositoryPort;
  readonly eventsLogRepo?: EventsLogRepositoryPort;
  readonly statePaths?: StatePaths;
  readonly localFs?: LocalFsPort;
  readonly worktreeSlotIsolation?: WorktreeSlotIsolationPort;
  readonly defaultCwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  readonly keepCompletedSessions?: boolean;
  readonly globalMaxParallel?: number;
  readonly onDriverProcessSpawned?: (runId: string, info: DriverProcessSpawnInfo) => void;
  readonly onBeforeWritableTurn?: (context: BeforeWritableTurnContext) => Promise<void> | void;
  readonly onAfterWritableTurn?: (context: AfterWritableTurnContext) => Promise<void> | void;
  readonly abortGraceMs?: number;
  readonly sessionTeardownGraceMs?: number;
}

export interface ActiveChannelRunSummary {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  readonly status: DriverRunStatus;
  readonly channelId: string;
  readonly workspaceId: string | null;
  readonly subtaskId: string | null;
  readonly agentId: string | null;
  readonly model: string | null;
  readonly reasoningEffort: ReasoningEffort | null;
  readonly startedAt: string;
}

export interface SteerRunResult {
  readonly mode: 'native' | 'unsupported';
}

export interface RunRecord {
  readonly runId: string;
  readonly sessionId: string;
  readonly adapterId: AdapterId;
  status: DriverRunStatus;
  nativeSessionId: string | null;
  processRunId: string | null;
  logPath: string | null;
  stderrPath: string | null;
  readonly events: CanonicalAgentEvent[];
  readonly startedAt: string;
  finishedAt: string | null;
  error: string | null;
  readonly workspaceId: string | null;
  readonly channelId: string | null;
  readonly subtaskId: string | null;
  readonly agentId: string | null;
  readonly model: string | null;
  readonly reasoningEffort: ReasoningEffort | null;
  readonly claudeConfigDir: string | null;
  readonly overlaySkillsDir: string;
  handle: DriverTurnHandle | null;
  eventsDrained: Promise<void>;
  cleanupPromise: Promise<void>;
  abortRequested: boolean;
  timedOut: boolean;
  permissionDenied: boolean;
  abortPromise: Promise<void> | null;
  timeoutTimer: NodeJS.Timeout | null;
  text: string;
  failureReason: TurnFailureReason | null;
  policyFailureKind: DriverRunPolicyFailureKind | null;
  usageInputTokens: number;
  usageOutputTokens: number;
  turnCounted: boolean;
  readonly isWritable: boolean;
  executionMode: 'json-legacy' | 'rpc-hook' | null;
  executionDiagnostic: string | null;
  releaseSessionGate: () => void;
  beforeWritableTurnCompleted: boolean;
  readonly effectiveCwd: string | null;
  readonly writableTurnContext: BeforeWritableTurnContext | null;
  readonly toolInputsByCallId: Map<string, { readonly toolName: string; readonly paths: string[] }>;
  readonly referencedPaths: Set<string>;
  referencedPathsGcTimer: NodeJS.Timeout | null;
  hasEditTools: boolean;
  hasUnflushedEditTools: boolean;
  readonly suppressBusEvents: boolean;
  readonly onProcessSpawned?: (info: DriverProcessSpawnInfo) => void;
  readonly completionPromise: Promise<DriverRunCompletion>;
  readonly resolveCompletion: (completion: DriverRunCompletion) => void;
}

export function toCompletion(record: RunRecord): DriverRunCompletion {
  return {
    runId: record.runId,
    sessionId: record.sessionId,
    adapterId: record.adapterId,
    status: record.status,
    nativeSessionId: record.nativeSessionId,
    processRunId: record.processRunId,
    logPath: record.logPath,
    stderrPath: record.stderrPath,
    text: record.text,
    failureReason: record.failureReason,
    policyFailureKind: record.policyFailureKind,
    error: record.error,
    events: [...record.events],
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    ...(record.claudeConfigDir !== null ? { claudeConfigDir: record.claudeConfigDir } : {}),
  };
}

export function toDetail(record: RunRecord): DriverRunDetailResponse {
  return DriverRunDetailResponseSchema.parse({
    runId: record.runId,
    sessionId: record.sessionId,
    adapterId: record.adapterId,
    status: record.status,
    nativeSessionId: record.nativeSessionId,
    processRunId: record.processRunId,
    logPath: record.logPath,
    stderrPath: record.stderrPath,
    events: record.events,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    error: record.error,
    ...(record.executionMode !== null ? { executionMode: record.executionMode } : {}),
    ...(record.executionDiagnostic !== null
      ? { executionDiagnostic: record.executionDiagnostic }
      : {}),
  });
}
