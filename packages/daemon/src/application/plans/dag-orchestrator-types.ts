import crypto from 'node:crypto';
import {
  ADAPTER_IDS,
  type AdapterId,
  type DelegateSubtaskInput,
  EntityIdSchema,
  type HighRiskDiffFuseReport,
  type Message,
  type MessageChangedFileRef,
  type PlannerChannel,
  type PlannerWakeupTrigger,
  type QuotaGovernorMode,
  type ReasoningEffort,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Subtask,
  type TaskRoutingGroup,
  type TaskRoutingReceipt,
  type Workspace,
} from '@agent-delegate/contracts';
import type { DriverRunService } from '../runs/index.js';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { StatePaths } from '../../config/index.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type {
  MessagesRepositoryPort as MessagesRepository,
  RoomAgentSessionsRepositoryPort as RoomAgentSessionsRepository,
} from '../../ports/repositories.js';
import type {
  DeliberateDecisionsRepositoryPort,
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtaskRunsRepositoryPort as SubtaskRunsRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { ProcessRunsRepositoryPort as ProcessRunsRepository } from '../../ports/repositories.js';
import type { PermissionRequestsRepositoryPort as PermissionRequestsRepository } from '../../ports/repositories.js';
import type { RequirementCardsRepositoryPort as RequirementCardsRepository } from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { SkillsIndexRepositoryPort as SkillsIndexRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { SqliteTransactionStorePort as SqliteStoreLike } from '../../ports/repositories.js';
import type {
  AntigravityCompanionHandoffInput,
  AntigravityCompanionHandoffPort,
  AntigravityCompanionHandoffResult,
  CodexQuotaClientPort as CodexQuotaClient,
  StopWin32ProcessTreePort,
} from '../../ports/host-probe.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { QuotaGovernorPort } from '../../ports/quota-governor.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import type { SessionOverlayFullPort as SessionOverlay } from '../../ports/session-overlay.js';
import type { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';
import type {
  VerifyCommandRunnerPort,
  WorktreeManagerPort as WorktreeManager,
  WorktreeSnapshotServicePort as WorktreeSnapshotService,
} from '../../ports/worktree.js';

export const DEFAULT_GLOBAL_MAX_PARALLEL = 4;
export const DEFAULT_WAKEUP_DEBOUNCE_MS = 200;
export const DEFAULT_QUOTA_CACHE_TTL_MS = 20_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
export const DEFAULT_SUBTASK_RUN_TIMEOUT_MS = 15 * 60_000;
export const PLANNER_NO_REPO_NOTICE_CODE = 'PLANNER_NO_REPO_WORKSPACE' as const;
export const PLANNER_NO_REPO_NOTICE_CONTENT =
  '当前工作空间未绑定 Git 仓库（免仓库空间），无法使用 DAG 规划创建执行计划。请在工作空间设置中绑定 Git 仓库路径，或切换到已绑定 Git 仓库的工作空间后重试（DAG planning requires a Git repository workspace）。本次未创建任何计划。';

export interface DagOrchestratorOptions {
  readonly reviewDiff?: import('../../ports/worktree.js').DiffRevertServicePort['getScopedDiff'];
  readonly ledger?: import('../../ports/delegation.js').DelegationLedger;
  readonly processAlive?: (pid: number) => boolean;
  readonly currentGroup?: (workspaceId: string, taskMessageId?: number) => TaskRoutingGroup | null;
  readonly doctorSnapshot?: () => import('@agent-delegate/contracts').DoctorReport | null;
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly requirementCardsRepo?: RequirementCardsRepository;
  readonly deliberateDecisionsRepo?: DeliberateDecisionsRepositoryPort;
  readonly processRunsRepo?: ProcessRunsRepository;
  readonly permissionRequestsRepo?: PermissionRequestsRepository;
  readonly eventBus: EventBus;
  readonly driverRunService: DriverRunService;
  readonly mounter: SessionOverlay;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly verifyCommandRunner?: VerifyCommandRunnerPort;
  readonly channelAttachments?: Pick<ChannelAttachmentService, 'getAttachment'>;
  readonly doctorService?: DoctorService;
  readonly quotaClient?: Pick<CodexQuotaClient, 'fetchQuota'>;
  readonly quotaGovernor?: QuotaGovernorPort;
  readonly requestedGovernorMode?: QuotaGovernorMode;
  readonly statePaths: StatePaths;
  readonly localFs?: LocalFsPort;
  readonly globalMaxParallel?: number;
  readonly wakeupDebounceMs?: number;
  readonly quotaCacheTtlMs?: number;
  readonly verifyTimeoutMs?: number;
  readonly runTimeoutMs?: number;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  readonly stopWin32ProcessTreeFn?: StopWin32ProcessTreePort;
  readonly antigravityCompanionHandoff?: AntigravityCompanionHandoffPort;
  readonly rateLimitCooldownMs?: number;
  readonly onChannelTurnIdle?: (channelId: string) => Promise<unknown> | void;
  readonly getLastTurnChangedFiles?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly runId: string;
    readonly roleCode: string | null;
  }) => Promise<readonly MessageChangedFileRef[]>;
}

export interface EnqueueWakeupInput {
  readonly handoffOnly?: boolean;
  readonly plannerChannelId: string;
  readonly trigger: PlannerWakeupTrigger;
  readonly planId?: string | null;
  readonly subtaskId?: string;
  readonly note?: string;
  readonly skillIds?: readonly string[];
  readonly immediate?: boolean;
  readonly plannerAgentIdOverride?: string | null;
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly orchestratorReadOnly?: boolean;
  readonly routingGroup?: TaskRoutingGroup | null;
  readonly routingReceipt?: TaskRoutingReceipt | null;
  readonly verifyReviewerAgent?: RosterAgent | null;
}

export interface DirectSpecialistTurnInput {
  readonly predecessor?: import('../../ports/delegation.js').DelegationStep;
  readonly handoffFiles?: readonly MessageChangedFileRef[];
  readonly channel: PlannerChannel;
  readonly agent: RosterAgent;
  readonly message?: Message;
  readonly skillIds?: readonly string[];
  readonly adapterOverride?: AdapterId | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly readOnlyOverride?: boolean;
  readonly routingReceipt?: TaskRoutingReceipt;
  readonly verifyReviewerAgent?: RosterAgent | null;
  readonly isVerificationTurn?: boolean;
  readonly freshCleanSession?: boolean;
  readonly overridePrompt?: string;
  readonly cwdOverride?: string;
}

export interface StartTier1DelegationInput {
  readonly sourceTaskId?: number;
  readonly channel: PlannerChannel;
  readonly workspace: Workspace;
  readonly plannerAgent: RosterAgent;
  readonly input: DelegateSubtaskInput;
}

export interface ActiveSubtaskExecution {
  readonly planId: string;
  readonly subtaskId: string;
  readonly subtaskRunId: string;
  readonly sessionId: SafeSessionId;
  readonly adapterId: AdapterId;
  runId: string | null;
  awaitingPermission: boolean;
  controlAction: 'pause' | 'cancel' | null;
  timedOut?: boolean;
  escalatedImpediment?: boolean;
  escalatedReason?: string | null;
  readonly abortController: AbortController;
  verifyAbortController: AbortController | null;
  promise: Promise<void>;
}

export interface StartingSubtaskExecution {
  readonly planId: string;
  readonly subtaskId: string;
  readonly adapterId: AdapterId;
  aborted: boolean;
  controlAction: 'pause' | 'cancel' | null;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

export interface WakeupChannelState {
  handoffOnly?: boolean;
  resumeAfterHandoff?: boolean;
  generation: number;
  debounceTimer: NodeJS.Timeout | null;
  inFlightPromise: Promise<void> | null;
  activeAbortController: AbortController | null;
  activeRunId: string | null;
  readonly pendingTriggers: Set<PlannerWakeupTrigger>;
  readonly pendingSubtaskIds: Set<string>;
  readonly pendingNotes: string[];
  readonly pendingSkillIds: Set<string>;
  pendingPlanId: string | null;
  plannerAgentIdOverride: string | null;
  adapterOverride: AdapterId | null | undefined;
  modelOverride: string | null | undefined;
  effortOverride: ReasoningEffort | null | undefined;
  orchestratorReadOnly: boolean;
  routingGroup: TaskRoutingGroup | null;
  routingReceipt: TaskRoutingReceipt | null;
  verifyReviewerAgent: RosterAgent | null;
  lastOrchestratorReadOnly: boolean;
  lastRoutingGroup: TaskRoutingGroup | null;
  pendingDeliveryVerifyReviewer: RosterAgent | null;
  pendingDeliveryUserRequest: string | null;
  readonly pendingDirectTurns: DirectSpecialistTurnInput[];
}

export interface DagOrchestratorContext {
  readonly reviewDiff?: import('../../ports/worktree.js').DiffRevertServicePort['getScopedDiff'];
  readonly ledger?: import('../../ports/delegation.js').DelegationLedger;
  readonly processAlive?: (pid: number) => boolean;
  readonly currentGroup?: (workspaceId: string, taskMessageId?: number) => TaskRoutingGroup | null;
  readonly doctorSnapshot?: () => import('@agent-delegate/contracts').DoctorReport | null;
  readonly store: SqliteStoreLike;
  readonly workspacesRepo: WorkspacesRepository;
  readonly rosterAgentsRepo: RosterAgentsRepository;
  readonly skillsIndexRepo: SkillsIndexRepository;
  readonly channelsRepo: ChannelsRepository;
  readonly messagesRepo: MessagesRepository;
  readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  readonly executionPlansRepo: ExecutionPlansRepository;
  readonly subtasksRepo: SubtasksRepository;
  readonly subtaskRunsRepo: SubtaskRunsRepository;
  readonly requirementCardsRepo: RequirementCardsRepository | undefined;
  readonly deliberateDecisionsRepo?: DeliberateDecisionsRepositoryPort | undefined;
  readonly processRunsRepo: ProcessRunsRepository | undefined;
  readonly permissionRequestsRepo: PermissionRequestsRepository | undefined;
  readonly eventBus: EventBus;
  readonly driverRunService: DriverRunService;
  readonly mounter: SessionOverlay;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  readonly channelAttachments: Pick<ChannelAttachmentService, 'getAttachment'> | undefined;
  readonly statePaths: StatePaths;
  readonly localFs: LocalFsPort;
  readonly runTimeoutMs?: number;
  readonly activeSubtasks: Map<string, ActiveSubtaskExecution>;
  readonly cancellingPlans: Set<string>;
  readonly isDisposed: () => boolean;
  readonly isStoreOpen: () => boolean;
  readonly now: () => string;
  readonly idGenerator: () => string;
  readonly antigravityCompanionHandoff: (
    input: AntigravityCompanionHandoffInput,
  ) => Promise<AntigravityCompanionHandoffResult>;
  readonly getLastTurnChangedFiles: () =>
    | ((input: {
        readonly workspaceId: string;
        readonly channelId: string;
        readonly runId: string;
        readonly roleCode: string | null;
      }) => Promise<readonly MessageChangedFileRef[]>)
    | undefined;
  readonly safePublish: (input: Parameters<EventBus['publish']>[0]) => void;
  readonly enqueueDirectSpecialistTurn?: (input: DirectSpecialistTurnInput) => void;
  readonly enqueueWakeup: (input: EnqueueWakeupInput) => void;
  readonly scheduleAsyncReschedule: () => void;
  readonly scheduleReadySubtasks: (planId: string) => Promise<string[]>;
  readonly notifyChannelTurnIdleIfReady: (channelId: string) => void;
  readonly invalidateCodexQuotaCache: () => void;
  readonly getRateLimitedRoleIds?: () => ReadonlySet<string>;
  readonly recordRateLimitedRole: (roleId: string) => void;
  readonly isPlannerCompatibleAdapter: (adapterId: AdapterId) => boolean;
  readonly isSubtaskActive: (subtaskId: string) => boolean;
  readonly runVerifyCommand: (
    command: string,
    cwd: string,
    signal?: AbortSignal,
    fuseOpts?: {
      readonly onVerifySpawn?: (pid: number) => boolean;
      readonly baseCommit?: string;
      readonly planId?: string;
      readonly subtaskId?: string;
      readonly subtaskRunId?: string;
      readonly workspaceId?: string;
    },
  ) => Promise<{
    readonly exitCode: number;
    readonly outputTail: string;
    readonly logPath?: string | null;
    readonly fuseReport?: HighRiskDiffFuseReport;
  }>;
  readonly beginPlanCancellation: (planId: string) => void;
  readonly endPlanCancellation: (planId: string) => void;
  readonly abortPlanExecutions: (planId: string, mode: 'pause' | 'cancel') => Promise<string[]>;
  readonly disposeSubtaskSession: (
    subtask: Pick<Subtask, 'planId' | 'id' | 'assigneeRosterId' | 'ephemeralSpec'> & {
      readonly subtaskWorktreePath?: string | null;
    },
  ) => Promise<void>;
}

function buildBoundedSessionId(prefix: string, parts: readonly string[]): SafeSessionId {
  const raw = `${prefix}_${parts.join('_')}`;
  if (raw.length <= 256) {
    return SafeSessionIdSchema.parse(raw);
  }
  const digest = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
  const maxPrefixLen = 256 - 1 - digest.length;
  let trimmed = raw.slice(0, maxPrefixLen);
  while (trimmed.endsWith('.')) {
    trimmed = trimmed.slice(0, -1);
  }
  return SafeSessionIdSchema.parse(`${trimmed}_${digest}`);
}

export function buildPlannerSessionId(
  plannerChannelId: string,
  plannerAgentId: string,
  adapterOverride?: AdapterId | null,
): SafeSessionId {
  const validChannelId = EntityIdSchema.parse(plannerChannelId);
  const validAgentId = EntityIdSchema.parse(plannerAgentId);
  const parts =
    adapterOverride == null
      ? [validChannelId, validAgentId]
      : [validChannelId, validAgentId, adapterOverride];
  return buildBoundedSessionId('pln', parts);
}

export function buildDirectSpecialistSessionId(
  channelId: string,
  agentId: string,
  adapterOverride?: AdapterId | null,
): SafeSessionId {
  const validChannelId = EntityIdSchema.parse(channelId);
  const validAgentId = EntityIdSchema.parse(agentId);
  const parts =
    adapterOverride == null
      ? [validChannelId, validAgentId]
      : [validChannelId, validAgentId, adapterOverride];
  return buildBoundedSessionId('dir', parts);
}

export function buildVerificationSessionId(
  channelId: string,
  agentId: string,
  nonce: string,
): SafeSessionId {
  const validChannelId = EntityIdSchema.parse(channelId);
  const validAgentId = EntityIdSchema.parse(agentId);
  const cleanNonce = nonce.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'v1';
  // Leave room for deep CLI cache and Git snapshot paths on Windows.
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([validChannelId, validAgentId, cleanNonce]))
    .digest('hex')
    .slice(0, 32);
  return SafeSessionIdSchema.parse('ver_' + id);
}

/**
 * Every session id a channel/agent pair can own: the roster-bound session plus one per
 * per-channel engine override, because overriding the engine must never resume a native
 * session that belongs to another CLI.
 */
export function buildChannelSessionIds(
  channelId: string,
  agentId: string,
): readonly SafeSessionId[] {
  const ids = new Set<SafeSessionId>([
    buildPlannerSessionId(channelId, agentId),
    buildDirectSpecialistSessionId(channelId, agentId),
  ]);
  for (const adapterId of ADAPTER_IDS) {
    ids.add(buildPlannerSessionId(channelId, agentId, adapterId));
    ids.add(buildDirectSpecialistSessionId(channelId, agentId, adapterId));
  }
  return [...ids];
}

export function buildSubtaskSessionId(
  subtask: Pick<Subtask, 'planId' | 'id' | 'assigneeRosterId' | 'ephemeralSpec'>,
): SafeSessionId {
  const validPlanId = EntityIdSchema.parse(subtask.planId);
  const validSubtaskId = EntityIdSchema.parse(subtask.id);
  const assigneeKey =
    subtask.assigneeRosterId !== null
      ? EntityIdSchema.parse(subtask.assigneeRosterId)
      : `eph_${crypto
          .createHash('sha256')
          .update(JSON.stringify(subtask.ephemeralSpec ?? {}), 'utf8')
          .digest('hex')
          .slice(0, 12)}`;
  return buildBoundedSessionId('sub', [validPlanId, validSubtaskId, assigneeKey]);
}

export function resolveChannelRequirementCardId(
  requirementCardsRepo: RequirementCardsRepository | undefined,
  channelId: string,
  fallbackCardId: string | null = null,
): string | null {
  const cards = requirementCardsRepo?.listByTargetChannel(channelId) ?? [];
  return cards.length > 0 ? cards[cards.length - 1]!.id : fallbackCardId;
}
