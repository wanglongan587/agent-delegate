import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ADAPTER_IDS,
  type AdapterId,
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
  DEFAULT_DRIVER_CAPABILITIES,
  DEFAULT_TRUST_MODE,
  type DelegateSubtaskInput,
  type DelegateSubtaskOutput,
  DelegateSubtaskOutputSchema,
  type DriverCapabilities,
  EntityIdSchema,
  type ExecutionPlan,
  type IsolationMode,
  type Message,
  type MessageChangedFileRef,
  type MessageMetadata,
  parseSafeNativeSessionId,
  type PlannerChannel,
  type PlannerWakeupTrigger,
  type QuotaSnapshot,
  type QuotaWindow,
  type ReasoningEffort,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Subtask,
  type SubtaskLogEntry,
  type SubtaskRun,
  type SubtaskStatus,
  type TaskRoutingGroup,
  type TaskRoutingReceipt,
  TaskRoutingReceiptSchema,
  type Workspace,
  isTerminalDriverRunStatus,
} from '@agent-delegate/shared';
import type { EventBus } from '../bus/event-bus.js';
import {
  assertPathContained,
  getErrnoCode,
  resolveRunLogPaths,
  resolveSandboxDir,
  type StatePaths,
} from '../config/index.js';
import type {
  ChannelsRepository,
  MessagesRepository,
  RoomAgentSessionsRepository,
} from '../db/repositories/channels.js';
import type {
  ExecutionPlansRepository,
  SubtaskRunsRepository,
  SubtasksRepository,
} from '../db/repositories/plans.js';
import type { ProcessRunsRepository } from '../db/repositories/process-runs.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import {
  type AntigravityCompanionHandoffInput,
  type AntigravityCompanionHandoffResult,
  handoffToAntigravityCompanion,
} from '../routing/antigravity-companion.js';
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { SqliteStoreLike } from '../db/row-normalizer.js';
import type { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import {
  buildDeltaTranscript,
  extractInspectedFiles,
  extractThinkingText,
  hasPiSessionFile,
  isPolicyFailureCompletion,
  safeUnlinkPiSessionFile,
} from '../group/delta-envelope.js';
import type { DriverImageAttachment } from '../drivers/core/types.js';
import type { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import type { WorkspaceBaseline } from '../sandbox/types.js';
import type { DriverRunCompletion, DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { maybeAutoGenerateChannelTitle } from '../services/auto-title.js';
import type { ChannelAttachmentService } from '../services/channel-attachment-service.js';
import { stopWin32ProcessTree } from '../supervisor/process-supervisor.js';
import {
  extractFallbackChangedFilesFromEvents,
  extractTurnTimeline,
  extractWorkTraceSteps,
  safeBuildTurnMessageMetadata,
  TOOL_ONLY_TURN_CONTENT,
} from './turn-timeline.js';
import type { WorktreeManager } from './worktree-manager.js';

export { extractWorkTraceSteps };
import {
  DEFAULT_WORKTREE_MAX_SLOTS,
  type WorktreeSnapshotService,
} from './worktree-snapshot-service.js';

export const DEFAULT_GLOBAL_MAX_PARALLEL = 4;
export const DEFAULT_WAKEUP_DEBOUNCE_MS = 200;
export const DEFAULT_QUOTA_CACHE_TTL_MS = 20_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
export const MAX_AUTO_VERIFY_FAILURES = 5;
export const TIER1_PLAN_SUMMARY_PREFIX = '[tier1] ';
export const PLANNER_NO_REPO_NOTICE_CODE = 'PLANNER_NO_REPO_WORKSPACE' as const;
export const PLANNER_NO_REPO_NOTICE_CONTENT =
  '当前工作空间未绑定 Git 仓库（免仓库空间），无法使用 DAG 规划创建执行计划。请在工作空间设置中绑定 Git 仓库路径，或切换到已绑定 Git 仓库的工作空间后重试（DAG planning requires a Git repository workspace）。本次未创建任何计划。';
const MAX_VERIFY_CAPTURE_BYTES = 64 * 1024;
const VERIFY_OUTPUT_TAIL_CHARS = 8192;
const MAX_SUBTASK_SUMMARY_CHARS = 2000;

export function isTier1ExecutionPlan(plan: Pick<ExecutionPlan, 'summary'>): boolean {
  return plan.summary.startsWith(TIER1_PLAN_SUMMARY_PREFIX);
}

const SENSITIVE_VERIFY_ENV_KEYS = new Set<string>([
  'DAEMON_TOKEN',
  'SESSION_MCP_TOKEN',
]);

export interface DagOrchestratorOptions {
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
  readonly processRunsRepo?: ProcessRunsRepository;
  readonly eventBus: EventBus;
  readonly driverRunService: DriverRunService;
  readonly mounter: SandboxMounter;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly channelAttachments?: Pick<ChannelAttachmentService, 'getAttachment'>;
  readonly doctorService?: DoctorService;
  readonly quotaClient?: Pick<CodexQuotaClient, 'fetchQuota'>;
  readonly statePaths: StatePaths;
  readonly globalMaxParallel?: number;
  readonly wakeupDebounceMs?: number;
  readonly quotaCacheTtlMs?: number;
  readonly verifyTimeoutMs?: number;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
  readonly stopWin32ProcessTreeFn?: typeof stopWin32ProcessTree;
  readonly antigravityCompanionHandoff?: (
    input: AntigravityCompanionHandoffInput,
  ) => Promise<AntigravityCompanionHandoffResult>;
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
  readonly plannerChannelId: string;
  readonly trigger: PlannerWakeupTrigger;
  readonly planId?: string | null;
  readonly subtaskId?: string;
  readonly note?: string;
  readonly skillIds?: readonly string[];
  readonly immediate?: boolean;
  readonly plannerAgentIdOverride?: string | null;
  readonly modelOverride?: string | null;
  readonly effortOverride?: ReasoningEffort | null;
  readonly orchestratorReadOnly?: boolean;
  readonly routingGroup?: TaskRoutingGroup | null;
  readonly routingReceipt?: TaskRoutingReceipt | null;
  readonly verifyReviewerAgent?: RosterAgent | null;
}

export interface DirectSpecialistTurnInput {
  readonly channel: PlannerChannel;
  readonly agent: RosterAgent;
  readonly message?: Message;
  readonly skillIds?: readonly string[];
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
  readonly channel: PlannerChannel;
  readonly workspace: Workspace;
  readonly plannerAgent: RosterAgent;
  readonly input: DelegateSubtaskInput;
}

interface ActiveSubtaskExecution {
  readonly planId: string;
  readonly subtaskId: string;
  readonly subtaskRunId: string;
  readonly sessionId: SafeSessionId;
  readonly adapterId: AdapterId;
  runId: string | null;
  awaitingPermission: boolean;
  controlAction: 'pause' | 'cancel' | null;
  readonly abortController: AbortController;
  verifyAbortController: AbortController | null;
  promise: Promise<void>;
}

interface StartingSubtaskExecution {
  readonly planId: string;
  readonly subtaskId: string;
  readonly adapterId: AdapterId;
  aborted: boolean;
  controlAction: 'pause' | 'cancel' | null;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

interface WakeupChannelState {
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
  const parts = adapterOverride == null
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
  const parts = adapterOverride == null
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
  return buildBoundedSessionId('ver', [validChannelId, validAgentId, cleanNonce]);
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

export function buildSubtaskSessionId(subtask: Pick<Subtask, 'planId' | 'id' | 'assigneeRosterId' | 'ephemeralSpec'>): SafeSessionId {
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

function buildVerifyScrubbedEnv(): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string' || key.length === 0 || key.includes('=') || key.includes('\0') || value.includes('\0')) {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper.startsWith('AGENT_DELEGATE_') || SENSITIVE_VERIFY_ENV_KEYS.has(upper)) {
      continue;
    }
    cleanEnv[key] = value;
  }
  cleanEnv['GIT_TERMINAL_PROMPT'] = '0';
  return cleanEnv;
}

function appendBoundedBuffer(chunks: Buffer[], totalRef: { bytes: number }, chunk: Buffer): void {
  chunks.push(chunk);
  totalRef.bytes += chunk.byteLength;
  while (chunks.length > 1 && totalRef.bytes - chunks[0]!.byteLength >= MAX_VERIFY_CAPTURE_BYTES) {
    const removed = chunks.shift()!;
    totalRef.bytes -= removed.byteLength;
  }
}

function formatVerifyTail(chunks: readonly Buffer[]): string {
  const full = Buffer.concat(chunks).toString('utf8').trim();
  if (full.length <= VERIFY_OUTPUT_TAIL_CHARS) {
    return full;
  }
  return full.slice(-VERIFY_OUTPUT_TAIL_CHARS);
}

function summarizeCompletionText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_SUBTASK_SUMMARY_CHARS) {
    return trimmed;
  }
  return `${trimmed.slice(0, MAX_SUBTASK_SUMMARY_CHARS - 3)}...`;
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function isSubtaskReadyByDeps(
  subtask: Subtask,
  subtaskById: ReadonlyMap<string, Subtask>,
): boolean {
  for (const depId of subtask.dependsOn) {
    const dep = subtaskById.get(depId);
    if (dep === undefined) {
      return false;
    }
    if (dep.optional) {
      if (dep.status !== 'merged' && dep.status !== 'failed' && dep.status !== 'cancelled') {
        return false;
      }
    } else if (dep.status !== 'merged') {
      return false;
    }
  }
  return true;
}

export function isPlanTerminalStatus(status: ExecutionPlan['status']): boolean {
  return status === 'merged' || status === 'failed' || status === 'cancelled';
}

export function isPlanNonTerminalActiveStatus(status: ExecutionPlan['status']): boolean {
  return (
    status === 'awaiting_approval' ||
    status === 'running' ||
    status === 'paused' ||
    status === 'ready_to_merge'
  );
}

/**
 * Deterministic Reactive DAG Orchestrator (`SPEC.md §5.2 M5`, `ADR 0002`, `ADR 0004`):
 * - Global + per-adapter + `CodexQuotaClient` concurrency admission gates
 * - Topological subtask dispatch, worktree creation, `verifyCommand` (`-pgid` cleanup), & `allowPaths` checks
 * - 4-trigger debounced, serialized Planner wakeup loop with delta context & stale-session recovery
 * - Mid-flight pause/resume/cancel/steering and clean `abortAll()` + `whenIdle()` drain
 */
export class DagOrchestrator {
  private readonly store: SqliteStoreLike;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly rosterAgentsRepo: RosterAgentsRepository;
  private readonly skillsIndexRepo: SkillsIndexRepository;
  private readonly channelsRepo: ChannelsRepository;
  private readonly messagesRepo: MessagesRepository;
  private readonly roomAgentSessionsRepo: RoomAgentSessionsRepository;
  private readonly executionPlansRepo: ExecutionPlansRepository;
  private readonly subtasksRepo: SubtasksRepository;
  private readonly subtaskRunsRepo: SubtaskRunsRepository;
  private readonly processRunsRepo: ProcessRunsRepository | undefined;
  private readonly eventBus: EventBus;
  private readonly driverRunService: DriverRunService;
  private readonly mounter: SandboxMounter;
  private readonly worktreeManager: WorktreeManager;
  private readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  private readonly channelAttachments: Pick<ChannelAttachmentService, 'getAttachment'> | undefined;
  private readonly doctorService: DoctorService | undefined;
  private readonly quotaClient: Pick<CodexQuotaClient, 'fetchQuota'> | undefined;
  private readonly statePaths: StatePaths;
  readonly globalMaxParallel: number;
  private readonly wakeupDebounceMs: number;
  private readonly quotaCacheTtlMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;
  private readonly idGenerator: () => string;
  private readonly stopWin32ProcessTreeFn: typeof stopWin32ProcessTree;
  private readonly antigravityCompanionHandoff: (
    input: AntigravityCompanionHandoffInput,
  ) => Promise<AntigravityCompanionHandoffResult>;
  private readonly rateLimitCooldownMs: number;
  private readonly onChannelTurnIdle: ((channelId: string) => Promise<unknown> | void) | undefined;
  private getLastTurnChangedFiles:
    | ((input: {
        readonly workspaceId: string;
        readonly channelId: string;
        readonly runId: string;
        readonly roleCode: string | null;
      }) => Promise<readonly MessageChangedFileRef[]>)
    | undefined;

  private readonly activeSubtasks = new Map<string, ActiveSubtaskExecution>();
  private readonly startingSubtasks = new Map<string, StartingSubtaskExecution>();
  private readonly wakeupStates = new Map<string, WakeupChannelState>();
  private readonly scheduleLocks = new Map<string, Promise<void>>();
  private readonly pendingReschedules = new Set<Promise<void>>();
  private readonly cancellingPlans = new Set<string>();
  private readonly rateLimitedRoleUntilMs = new Map<string, number>();

  private cachedCodexQuota: { snapshot: QuotaSnapshot | null; fetchedAtMs: number } | null = null;
  private inflightCodexQuotaPromise: Promise<QuotaSnapshot | null> | null = null;
  private quotaRescheduleTimer: NodeJS.Timeout | null = null;
  private quotaRescheduleTargetMs: number | null = null;
  private disposed = false;

  constructor(options: DagOrchestratorOptions) {
    this.store = options.store;
    this.workspacesRepo = options.workspacesRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.skillsIndexRepo = options.skillsIndexRepo;
    this.channelsRepo = options.channelsRepo;
    this.messagesRepo = options.messagesRepo;
    this.roomAgentSessionsRepo = options.roomAgentSessionsRepo;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.subtaskRunsRepo = options.subtaskRunsRepo;
    this.processRunsRepo = options.processRunsRepo;
    this.eventBus = options.eventBus;
    this.driverRunService = options.driverRunService;
    this.mounter = options.mounter;
    this.worktreeManager = options.worktreeManager;
    this.worktreeSnapshotService = options.worktreeSnapshotService;
    this.channelAttachments = options.channelAttachments;
    this.doctorService = options.doctorService;
    this.quotaClient = options.quotaClient;
    this.statePaths = options.statePaths;
    this.globalMaxParallel = Math.max(1, options.globalMaxParallel ?? DEFAULT_GLOBAL_MAX_PARALLEL);
    this.wakeupDebounceMs = Math.max(0, options.wakeupDebounceMs ?? DEFAULT_WAKEUP_DEBOUNCE_MS);
    this.quotaCacheTtlMs = Math.max(0, options.quotaCacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS);
    this.verifyTimeoutMs = Math.max(100, options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
    this.isStoreOpen = options.isStoreOpen ?? (() => options.store.isOpen);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
    this.stopWin32ProcessTreeFn = options.stopWin32ProcessTreeFn ?? stopWin32ProcessTree;
    this.antigravityCompanionHandoff =
      options.antigravityCompanionHandoff ?? handoffToAntigravityCompanion;
    this.rateLimitCooldownMs = Math.max(1000, options.rateLimitCooldownMs ?? 5 * 60_000);
    this.onChannelTurnIdle = options.onChannelTurnIdle;
    this.getLastTurnChangedFiles = options.getLastTurnChangedFiles;
  }

  recordRateLimitedRole(roleId: string): void {
    this.rateLimitedRoleUntilMs.set(roleId, Date.now() + this.rateLimitCooldownMs);
  }

  getRateLimitedRoleIds(): ReadonlySet<string> {
    const nowMs = Date.now();
    const active = new Set<string>();
    for (const [roleId, untilMs] of this.rateLimitedRoleUntilMs.entries()) {
      if (untilMs > nowMs) {
        active.add(roleId);
      } else {
        this.rateLimitedRoleUntilMs.delete(roleId);
      }
    }
    return active;
  }

  setGetLastTurnChangedFiles(
    fn: (input: {
      readonly workspaceId: string;
      readonly channelId: string;
      readonly runId: string;
      readonly roleCode: string | null;
    }) => Promise<readonly MessageChangedFileRef[]>,
  ): void {
    this.getLastTurnChangedFiles = fn;
  }

  private safePublish(input: Parameters<EventBus['publish']>[0]): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    try {
      this.eventBus.publish(input);
    } catch {
      // EventBus or SQLite store may close concurrently during shutdown.
    }
  }

  private resolveTurnImages(
    channelId: string,
    messages: readonly Message[],
  ): DriverImageAttachment[] {
    if (this.channelAttachments === undefined) {
      return [];
    }
    const seen = new Set<string>();
    const images: DriverImageAttachment[] = [];
    for (const msg of messages) {
      const atts = msg.metadata.attachments;
      if (!atts || atts.length === 0) {
        continue;
      }
      for (const att of atts) {
        if (seen.has(att.id)) {
          continue;
        }
        const resolved = this.channelAttachments.getAttachment(channelId, att.id);
        if (resolved !== null) {
          seen.add(att.id);
          images.push({
            id: resolved.id,
            name: resolved.name,
            mimeType: resolved.mimeType,
            filePath: resolved.filePath,
            sizeBytes: resolved.sizeBytes,
          });
        }
      }
    }
    return images;
  }

  private maybeAutoTitleChannel(channelId: string): void {
    try {
      const current = this.channelsRepo.findById(channelId);
      const workspaceName =
        current !== null ? (this.workspacesRepo.findById(current.workspaceId)?.name ?? null) : null;
      maybeAutoGenerateChannelTitle({
        channelsRepo: this.channelsRepo,
        messagesRepo: this.messagesRepo,
        channelId,
        now: this.now,
        workspaceName,
        publish: (channel) => {
          this.safePublish({
            event_type: 'channel.updated',
            workspace_id: channel.workspaceId,
            channel_id: channel.id,
            created_at: channel.updatedAt,
            payload: { channel },
          });
        },
      });
    } catch {
      // Auto-title is best-effort and must never fail a completed turn.
    }
  }

  getAdapterCapabilities(adapterId: AdapterId): DriverCapabilities {
    const report = this.doctorService?.getCachedReport() ?? null;
    const entry = report?.adapters.find((a) => a.adapterId === adapterId);
    return entry?.capabilities ?? DEFAULT_DRIVER_CAPABILITIES[adapterId];
  }

  isPlannerCompatibleAdapter(adapterId: AdapterId): boolean {
    const caps = this.getAdapterCapabilities(adapterId);
    return caps.mcpStreamableHttp || caps.mcpStdio;
  }

  assertPlannerAgentCompatible(agent: RosterAgent): void {
    if (!this.isPlannerCompatibleAdapter(agent.adapterId)) {
      throw new DaemonServiceError(
        400,
        'UNSUPPORTED_PLANNER_ADAPTER',
        `RosterAgent "${agent.id}" uses adapter "${agent.adapterId}" which does not support MCP tools required for Planner role.`,
        { details: { rosterAgentId: agent.id, adapterId: agent.adapterId } },
      );
    }
  }

  invalidateCodexQuotaCache(): void {
    this.cachedCodexQuota = null;
  }

  async getCodexQuotaSnapshot(forceRefresh = false): Promise<QuotaSnapshot | null> {
    if (!forceRefresh && this.cachedCodexQuota !== null) {
      if (Date.now() - this.cachedCodexQuota.fetchedAtMs <= this.quotaCacheTtlMs) {
        return this.cachedCodexQuota.snapshot;
      }
    }

    if (this.quotaClient !== undefined) {
      if (this.inflightCodexQuotaPromise !== null) {
        return this.inflightCodexQuotaPromise;
      }
      const runQuotaFetch = async (): Promise<QuotaSnapshot | null> => {
        try {
          const snapshot = await this.quotaClient!.fetchQuota();
          const resolved =
            snapshot ??
            this.doctorService?.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')
              ?.quota ??
            null;
          this.cachedCodexQuota = { snapshot: resolved, fetchedAtMs: Date.now() };
          return resolved;
        } catch {
          const fallback =
            this.doctorService?.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')
              ?.quota ?? null;
          this.cachedCodexQuota = { snapshot: fallback, fetchedAtMs: Date.now() };
          return fallback;
        }
      };
      const p = runQuotaFetch().finally(() => {
        if (this.inflightCodexQuotaPromise === p) {
          this.inflightCodexQuotaPromise = null;
        }
      });
      this.inflightCodexQuotaPromise = p;
      return p;
    }

    const fromDoctor =
      this.doctorService?.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')?.quota ??
      null;
    this.cachedCodexQuota = { snapshot: fromDoctor, fetchedAtMs: Date.now() };
    return fromDoctor;
  }

  getActiveRunSummary(): {
    readonly activeTotalRuns: number;
    readonly activeRunsByAdapter: ReadonlyMap<AdapterId, number>;
    readonly activeRunsByAgent: ReadonlyMap<string, number>;
  } {
    const byAdapter = new Map<AdapterId, number>();
    const byAgent = new Map<string, number>();
    let total = 0;

    for (const exec of this.activeSubtasks.values()) {
      total += 1;
      byAdapter.set(exec.adapterId, (byAdapter.get(exec.adapterId) ?? 0) + 1);
      const st = this.isStoreOpen() ? this.subtasksRepo.findById(exec.subtaskId) : null;
      if (st?.assigneeRosterId !== null && st?.assigneeRosterId !== undefined) {
        byAgent.set(st.assigneeRosterId, (byAgent.get(st.assigneeRosterId) ?? 0) + 1);
      }
    }
    return {
      activeTotalRuns: total,
      activeRunsByAdapter: byAdapter,
      activeRunsByAgent: byAgent,
    };
  }

  isSubtaskActive(subtaskId: string): boolean {
    return this.activeSubtasks.has(subtaskId) || this.startingSubtasks.has(subtaskId);
  }

  isSubtaskAwaitingPermission(subtaskId: string): boolean {
    return this.activeSubtasks.get(subtaskId)?.awaitingPermission === true;
  }

  /**
   * Advances any `'pending'` subtasks in `planId` whose dependencies are now satisfied to `'ready'`.
   * Returns the updated `Subtask` records that transitioned to `'ready'`.
   */
  advanceReadySubtasks(planId: string): Subtask[] {
    if (this.disposed || !this.isStoreOpen()) {
      return [];
    }
    const plan = this.executionPlansRepo.findById(planId);
    if (plan === null || plan.status !== 'running') {
      return [];
    }

    const transitioned: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
    this.store.withTransaction(() => {
      const all = this.subtasksRepo.listByPlan(planId);
      const byId = new Map(all.map((s) => [s.id, s]));
      const ts = this.now();

      for (const st of all) {
        if (st.status !== 'pending') {
          continue;
        }
        if (isSubtaskReadyByDeps(st, byId)) {
          const updated = this.subtasksRepo.update(st.id, { status: 'ready', updatedAt: ts });
          if (updated !== null) {
            byId.set(updated.id, updated);
            transitioned.push({ previousStatus: st.status, subtask: updated });
          }
        }
      }
    });

    for (const item of transitioned) {
      this.safePublish({
        event_type: 'subtask.status_changed',
        workspace_id: plan.workspaceId,
        channel_id: plan.plannerChannelId,
        payload: {
          planId: plan.id,
          subtask: item.subtask,
          previousStatus: item.previousStatus,
        },
      });
    }

    return transitioned.map((t) => t.subtask);
  }

  private async withPlanScheduleLock<T>(planId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.scheduleLocks.get(planId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.scheduleLocks.set(planId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.scheduleLocks.get(planId) === chained) {
        this.scheduleLocks.delete(planId);
      }
    }
  }

  beginPlanCancellation(planId: string): void {
    this.cancellingPlans.add(planId);
  }

  endPlanCancellation(planId: string): void {
    this.cancellingPlans.delete(planId);
  }

  private scheduleAsyncReschedule(): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    let p: Promise<void>;
    p = Promise.resolve()
      .then(() => this.scheduleAllRunningPlans())
      .then(() => undefined)
      .catch(() => {
        // Keep async rescheduling failures isolated from crashing daemon.
      })
      .finally(() => {
        this.pendingReschedules.delete(p);
      });
    this.pendingReschedules.add(p);
  }

  private clearQuotaRescheduleTimer(): void {
    if (this.quotaRescheduleTimer !== null) {
      clearTimeout(this.quotaRescheduleTimer);
      this.quotaRescheduleTimer = null;
    }
    this.quotaRescheduleTargetMs = null;
  }

  private armQuotaRescheduleTimer(snapshot: QuotaSnapshot): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    const nowMs = Date.now();
    const blockPercent = snapshot.blockPercent ?? 95;
    const windows = [snapshot.primary, snapshot.secondary].filter(
      (w): w is QuotaWindow => w !== null && w.resetsAt !== null,
    );

    const highFutureMs: number[] = [];
    const allFutureMs: number[] = [];
    for (const win of windows) {
      if (win.resetsAt === null) {
        continue;
      }
      const ms = Date.parse(win.resetsAt);
      if (!Number.isFinite(ms) || ms <= nowMs) {
        continue;
      }
      allFutureMs.push(ms);
      if (win.usedPercent >= blockPercent) {
        highFutureMs.push(ms);
      }
    }

    const targetMs =
      highFutureMs.length > 0
        ? Math.max(...highFutureMs)
        : allFutureMs.length > 0
          ? Math.min(...allFutureMs)
          : null;

    if (targetMs === null) {
      return;
    }

    if (this.quotaRescheduleTimer !== null && this.quotaRescheduleTargetMs === targetMs) {
      return;
    }

    this.clearQuotaRescheduleTimer();
    const delayMs = Math.min(2_147_483_647, Math.max(1, targetMs - nowMs));
    this.quotaRescheduleTargetMs = targetMs;
    this.quotaRescheduleTimer = setTimeout(() => {
      this.quotaRescheduleTimer = null;
      this.quotaRescheduleTargetMs = null;
      if (this.disposed || !this.isStoreOpen()) {
        return;
      }
      this.invalidateCodexQuotaCache();
      this.scheduleAsyncReschedule();
    }, delayMs);
    this.quotaRescheduleTimer.unref?.();
  }

  async scheduleAllRunningPlans(): Promise<string[]> {
    if (this.disposed || !this.isStoreOpen()) {
      return [];
    }
    const runningPlans = this.workspacesRepo
      .list()
      .flatMap((ws) => this.executionPlansRepo.listByWorkspace(ws.id))
      .filter((p) => p.status === 'running' && !this.cancellingPlans.has(p.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

    const dispatchedAll: string[] = [];
    for (const plan of runningPlans) {
      if (this.disposed || !this.isStoreOpen()) {
        break;
      }
      if (this.activeSubtasks.size + this.startingSubtasks.size >= this.globalMaxParallel) {
        break;
      }
      const dispatched = await this.scheduleReadySubtasks(plan.id);
      dispatchedAll.push(...dispatched);
    }
    return dispatchedAll;
  }

  /**
   * Deterministic DAG scheduler: advances satisfied `'pending'` subtasks to `'ready'` and dispatches
   * `'ready'` / `'changes_requested'` subtasks respecting global + per-adapter + `CodexQuotaClient` gates.
   */
  async scheduleReadySubtasks(planId: string): Promise<string[]> {
    if (this.disposed || !this.isStoreOpen() || this.cancellingPlans.has(planId)) {
      return [];
    }

    return this.withPlanScheduleLock(planId, async () => {
      if (this.disposed || !this.isStoreOpen() || this.cancellingPlans.has(planId)) {
        return [];
      }
      const plan = this.executionPlansRepo.findById(planId);
      if (plan === null || plan.status !== 'running') {
        return [];
      }
      const workspace = this.workspacesRepo.findById(plan.workspaceId);
      if (workspace === null || workspace.repoPath === null) {
        return [];
      }

      this.advanceReadySubtasks(plan.id);
      const subtasks = this.subtasksRepo.listByPlan(plan.id);
      const byId = new Map(subtasks.map((s) => [s.id, s]));

      const candidates = subtasks.filter(
        (s) =>
          (s.status === 'ready' || s.status === 'changes_requested') &&
          !this.activeSubtasks.has(s.id) &&
          !this.startingSubtasks.has(s.id) &&
          isSubtaskReadyByDeps(s, byId),
      );

      if (candidates.length === 0) {
        return [];
      }

      const needsCodexQuota = candidates.some((s) => this.resolveSubtaskAdapterId(s) === 'codex');
      const codexQuota = needsCodexQuota ? await this.getCodexQuotaSnapshot() : null;

      const dispatchedIds: string[] = [];
      let hasBlockedCodexCandidate = false;

      for (const candidate of candidates) {
        if (this.disposed || !this.isStoreOpen() || this.cancellingPlans.has(plan.id)) {
          break;
        }
        const freshPlan = this.executionPlansRepo.findById(plan.id);
        if (freshPlan === null || freshPlan.status !== 'running') {
          break;
        }

        const totalActive = this.activeSubtasks.size + this.startingSubtasks.size;
        if (totalActive >= this.globalMaxParallel) {
          break;
        }

        const adapterId = this.resolveSubtaskAdapterId(candidate);
        if (adapterId === null) {
          continue;
        }

        const activeForAdapter = this.countActiveForAdapter(adapterId);
        let maxForAdapter = this.globalMaxParallel;
        if (adapterId === 'codex' && codexQuota !== null) {
          if (codexQuota.blocked === true) {
            maxForAdapter = 0;
          } else {
            maxForAdapter = Math.min(
              this.globalMaxParallel,
              codexQuota.recommendedMaxParallel ?? this.globalMaxParallel,
            );
          }
        }
        if (activeForAdapter >= maxForAdapter) {
          if (adapterId === 'codex' && maxForAdapter === 0) {
            hasBlockedCodexCandidate = true;
          }
          continue;
        }

        let resolveStartup!: () => void;
        const startupPromise = new Promise<void>((resolve) => {
          resolveStartup = resolve;
        });
        const startEntry: StartingSubtaskExecution = {
          planId: freshPlan.id,
          subtaskId: candidate.id,
          adapterId,
          aborted: false,
          controlAction: null,
          promise: startupPromise,
          resolve: resolveStartup,
        };
        this.startingSubtasks.set(candidate.id, startEntry);
        try {
          const started = await this.startSubtaskExecution(
            freshPlan,
            workspace,
            candidate,
            startEntry,
          );
          if (started) {
            dispatchedIds.push(candidate.id);
          }
        } finally {
          this.startingSubtasks.delete(candidate.id);
          startEntry.resolve();
        }
      }

      if (hasBlockedCodexCandidate && codexQuota !== null) {
        this.armQuotaRescheduleTimer(codexQuota);
      }

      return dispatchedIds;
    });
  }

  private countActiveForAdapter(adapterId: AdapterId): number {
    let count = 0;
    for (const exec of this.activeSubtasks.values()) {
      if (exec.adapterId === adapterId) {
        count += 1;
      }
    }
    for (const starting of this.startingSubtasks.values()) {
      if (starting.adapterId === adapterId) {
        count += 1;
      }
    }
    return count;
  }

  private resolveSubtaskAdapterId(subtask: Subtask): AdapterId | null {
    if (subtask.ephemeralSpec !== null) {
      return subtask.ephemeralSpec.adapterId;
    }
    if (subtask.assigneeRosterId !== null) {
      return this.rosterAgentsRepo.findById(subtask.assigneeRosterId)?.adapterId ?? null;
    }
    return null;
  }

  private buildSubtaskExecutorPrompt(subtask: Subtask): string {
    const sections: string[] = [
      `Subtask ID: ${subtask.id}`,
      `Title: ${subtask.title}`,
      '',
      '### Task Instructions',
      subtask.prompt,
      '',
      '### Scope & Verification Constraints',
      subtask.allowPaths.length > 0
        ? `- You MUST only create, modify, or delete files within allowPaths: ${subtask.allowPaths.join(', ')}. Any edit outside these paths will fail verification.`
        : subtask.subtaskWorktreePath !== null
          ? '- No allowPaths restriction is set; keep all edits confined to this subtask worktree.'
          : '- No allowPaths restriction is set; keep all edits confined to the workspace directory.',
    ];

    if (subtask.verifyCommand !== null) {
      sections.push(`- Verification command that will run on completion: \`${subtask.verifyCommand}\``);
    }
    if (subtask.latestReviewFeedback !== null && subtask.latestReviewFeedback.trim().length > 0) {
      sections.push('', '### Reviewer Feedback to Address', subtask.latestReviewFeedback.trim());
    }
    return sections.join('\n');
  }

  private async startSubtaskExecution(
    plan: ExecutionPlan,
    workspace: Workspace,
    subtask: Subtask,
    startEntry?: StartingSubtaskExecution,
  ): Promise<boolean> {
    const isStartInvalidated = (): boolean => {
      if (
        this.disposed ||
        !this.isStoreOpen() ||
        this.cancellingPlans.has(plan.id) ||
        startEntry?.aborted === true
      ) {
        return true;
      }
      const freshPlan = this.executionPlansRepo.findById(plan.id);
      const freshSubtask = this.subtasksRepo.findById(subtask.id);
      return (
        freshPlan === null ||
        freshPlan.status !== 'running' ||
        freshSubtask === null ||
        (freshSubtask.status !== 'ready' && freshSubtask.status !== 'changes_requested')
      );
    };

    if (
      workspace.repoPath === null ||
      isStartInvalidated()
    ) {
      return false;
    }

    let currentSubtask = this.subtasksRepo.findById(subtask.id) ?? subtask;

    let rosterAgent: RosterAgent | null = null;
    if (currentSubtask.assigneeRosterId !== null) {
      rosterAgent = this.rosterAgentsRepo.findById(currentSubtask.assigneeRosterId);
      if (rosterAgent === null || !rosterAgent.enabled) {
        const failed = this.subtasksRepo.update(currentSubtask.id, {
          status: 'failed',
          latestSummary: `Assigned RosterAgent "${currentSubtask.assigneeRosterId}" is missing or disabled.`,
          updatedAt: this.now(),
        });
        if (failed !== null) {
          this.safePublish({
            event_type: 'subtask.status_changed',
            workspace_id: plan.workspaceId,
            channel_id: plan.plannerChannelId,
            payload: { planId: plan.id, subtask: failed, previousStatus: currentSubtask.status },
          });
          this.enqueueWakeup({
            plannerChannelId: plan.plannerChannelId,
            planId: plan.id,
            subtaskId: failed.id,
            trigger: 'merge_conflict_or_error',
            note: `Subtask "${failed.title}" failed: assignee missing or disabled.`,
          });
        }
        return false;
      }
    }

    const adapterId =
      currentSubtask.ephemeralSpec !== null ? currentSubtask.ephemeralSpec.adapterId : rosterAgent!.adapterId;
    const model =
      currentSubtask.ephemeralSpec !== null
        ? (currentSubtask.ephemeralSpec.model ?? undefined)
        : (rosterAgent!.model ?? undefined);

    const isWorktreeMode =
      workspace.kind === 'git' &&
      plan.integrationWorktreePath !== null &&
      plan.integrationBranch !== null;

    const hasExistingWorktree =
      currentSubtask.subtaskWorktreePath !== null &&
      currentSubtask.subtaskBranch !== null &&
      currentSubtask.baseCommit !== null &&
      fs.existsSync(currentSubtask.subtaskWorktreePath);

    if (isWorktreeMode && !hasExistingWorktree) {
      try {
        const wt = await this.worktreeManager.createSubtaskWorktree({
          planId: plan.id,
          subtaskId: currentSubtask.id,
          repoPath: workspace.repoPath,
          integrationWorktreePath: plan.integrationWorktreePath!,
          integrationBranch: plan.integrationBranch!,
          worktreeInitHook: workspace.worktreeInitHook,
          worktreeInclude: workspace.worktreeInclude,
        });

        if (isStartInvalidated()) {
          try {
            await this.worktreeManager.cleanupSubtaskWorktree({
              planId: plan.id,
              subtaskId: currentSubtask.id,
              repoPath: workspace.repoPath,
              subtaskWorktreePath: wt.subtaskWorktreePath,
              subtaskBranch: wt.subtaskBranch,
            });
          } catch {
            // Best-effort rollback; cancelPlan or workspace deletion may already have removed it.
          }
          return false;
        }

        const updatedWt = this.subtasksRepo.update(currentSubtask.id, {
          baseCommit: wt.baseCommit,
          subtaskBranch: wt.subtaskBranch,
          subtaskWorktreePath: wt.subtaskWorktreePath,
          updatedAt: wt.createdAt,
        });
        if (updatedWt !== null) {
          currentSubtask = updatedWt;
        }
        this.safePublish({
          event_type: 'worktree.subtask_created',
          workspace_id: plan.workspaceId,
          channel_id: plan.plannerChannelId,
          payload: {
            subtaskWorktree: {
              subtaskId: currentSubtask.id,
              planId: plan.id,
              integrationBranch: plan.integrationBranch!,
              baseCommit: wt.baseCommit,
              branchName: wt.subtaskBranch,
              worktreePath: wt.subtaskWorktreePath,
              allowPaths: currentSubtask.allowPaths,
              status: 'active',
              createdAt: wt.createdAt,
              cleanedAt: null,
            },
          },
        });
      } catch (err) {
        if (isStartInvalidated()) {
          return false;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const failed = this.subtasksRepo.update(currentSubtask.id, {
          status: 'failed',
          latestSummary: `Worktree setup failed: ${msg}`,
          updatedAt: this.now(),
        });
        if (failed !== null) {
          this.safePublish({
            event_type: 'subtask.status_changed',
            workspace_id: plan.workspaceId,
            channel_id: plan.plannerChannelId,
            payload: { planId: plan.id, subtask: failed, previousStatus: currentSubtask.status },
          });
          this.enqueueWakeup({
            plannerChannelId: plan.plannerChannelId,
            planId: plan.id,
            subtaskId: failed.id,
            trigger: 'merge_conflict_or_error',
            note: `Subtask "${failed.title}" worktree setup failed: ${msg}`,
          });
        }
        return false;
      }
    }

    if (isStartInvalidated()) {
      return false;
    }

    let subtaskWorktreeSnapshotId: string | null = null;
    if (
      isWorktreeMode &&
      this.worktreeSnapshotService !== undefined &&
      currentSubtask.subtaskWorktreePath !== null &&
      currentSubtask.baseCommit !== null
    ) {
      const subSnap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: plan.workspaceId,
        planId: plan.id,
        channelId: plan.plannerChannelId,
        worktreePath: currentSubtask.subtaskWorktreePath,
        baseCommit: currentSubtask.baseCommit,
        headCommit: currentSubtask.baseCommit,
        branchName: currentSubtask.subtaskBranch,
        state: 'active',
      });
      subtaskWorktreeSnapshotId = subSnap.id;
      if (!hasExistingWorktree) {
        await this.worktreeSnapshotService.enforceRollingRetentionLimit(
          plan.workspaceId,
          DEFAULT_WORKTREE_MAX_SLOTS,
          {
            repoPath: workspace.repoPath,
            protectedSnapshotIds: new Set([subSnap.id]),
          },
        );
      }
    }

    const existingRuns = this.subtaskRunsRepo.listBySubtask(currentSubtask.id);
    const maxAttempt = existingRuns.reduce((m, r) => Math.max(m, r.attemptNumber), 0);
    const attemptNumber = maxAttempt + 1;
    const subtaskRunId = EntityIdSchema.parse(`sr_${this.idGenerator()}`);
    const sessionId = buildSubtaskSessionId(currentSubtask);
    const startedAt = this.now();

    const subtaskRun = this.subtaskRunsRepo.create({
      id: subtaskRunId,
      subtaskId: currentSubtask.id,
      processRunId: null,
      attemptNumber,
      adapterId,
      cliSessionId: currentSubtask.cliSessionId,
      status: 'running',
      reviewerFeedback: currentSubtask.latestReviewFeedback,
      startedAt,
    });

    const previousStatus = currentSubtask.status;
    const runningSubtask =
      this.subtasksRepo.update(currentSubtask.id, {
        status: 'running',
        updatedAt: startedAt,
      }) ?? currentSubtask;

    this.safePublish({
      event_type: 'subtask.status_changed',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtask: runningSubtask,
        previousStatus,
      },
    });
    this.safePublish({
      event_type: 'subtask_run.started',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtaskId: currentSubtask.id,
        run: subtaskRun,
      },
    });

    const abortController = new AbortController();
    const exec: ActiveSubtaskExecution = {
      planId: plan.id,
      subtaskId: currentSubtask.id,
      subtaskRunId: subtaskRun.id,
      sessionId,
      adapterId,
      runId: null,
      awaitingPermission: false,
      controlAction: null,
      abortController,
      verifyAbortController: null,
      promise: Promise.resolve(),
    };

    const runPromise = this.runSubtaskLifecycle(
      plan,
      runningSubtask,
      subtaskRun,
      exec,
      model,
      workspace.repoPath,
      rosterAgent?.monogram ?? null,
      subtaskWorktreeSnapshotId,
    )
      .catch(() => {
        // Isolate background subtask execution errors from crashing the daemon.
      })
      .finally(() => {
        if (this.activeSubtasks.get(currentSubtask.id) === exec) {
          this.activeSubtasks.delete(currentSubtask.id);
        }
        this.scheduleAsyncReschedule();
        this.notifyChannelTurnIdleIfReady(plan.plannerChannelId);
      });

    exec.promise = runPromise;
    this.activeSubtasks.set(currentSubtask.id, exec);
    return true;
  }

  private async runSubtaskLifecycle(
    plan: ExecutionPlan,
    subtask: Subtask,
    subtaskRun: SubtaskRun,
    exec: ActiveSubtaskExecution,
    model: string | undefined,
    workspaceRepoPath: string,
    roleCode: string | null = null,
    worktreeSnapshotId: string | null = null,
  ): Promise<void> {
    const plannerChannel = this.channelsRepo.findById(plan.plannerChannelId);
    const isSubtaskWorktreeMode =
      subtask.subtaskWorktreePath !== null &&
      subtask.baseCommit !== null &&
      plan.integrationWorktreePath !== null;
    const isChannelWorktreeMode =
      !isSubtaskWorktreeMode &&
      plan.integrationWorktreePath === null &&
      plannerChannel?.type === 'planner' &&
      plannerChannel.isolationMode === 'worktree';

    let effectiveCwd = isSubtaskWorktreeMode ? subtask.subtaskWorktreePath! : workspaceRepoPath;
    let effectiveIsolationMode: IsolationMode = isSubtaskWorktreeMode ? 'worktree' : 'local';
    let effectiveWorktreePath: string | null = isSubtaskWorktreeMode ? subtask.subtaskWorktreePath : null;
    let effectiveWorktreeSnapshotId: string | null = worktreeSnapshotId;

    if (isChannelWorktreeMode && plannerChannel !== null) {
      const workspace = this.workspacesRepo.findById(plan.workspaceId);
      if (workspace !== null && workspace.kind === 'git' && workspace.repoPath !== null) {
        try {
          const wt = await this.worktreeManager.ensureDirectChannelWorktree({
            workspaceId: workspace.id,
            workspace,
            channelId: plannerChannel.id,
            worktreeInclude: workspace.worktreeInclude,
          });
          effectiveCwd = wt.worktreePath;
          effectiveIsolationMode = 'worktree';
          effectiveWorktreePath = wt.worktreePath;
          if (this.worktreeSnapshotService !== undefined) {
            const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
              workspaceId: workspace.id,
              channelId: plannerChannel.id,
              worktreePath: wt.worktreePath,
              baseCommit: wt.baseCommit,
              headCommit: wt.baseCommit,
              branchName: `refs/delegate/channels/${plannerChannel.id}`,
              state: 'active',
            });
            effectiveWorktreeSnapshotId = snap.id;
            if (wt.created) {
              await this.worktreeSnapshotService.enforceRollingRetentionLimit(
                workspace.id,
                DEFAULT_WORKTREE_MAX_SLOTS,
                {
                  repoPath: workspace.repoPath,
                  protectedSnapshotIds: new Set([snap.id]),
                },
              );
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.finalizeSubtaskFailure({
            plan,
            subtask,
            subtaskRun,
            exec,
            subtaskStatus: 'failed',
            runStatus: 'failed',
            failureReason: 'error',
            errorMessage: `Failed to prepare direct channel worktree: ${msg}`,
            cliSessionId: subtask.cliSessionId,
            processRunId: null,
            outOfScopePaths: [],
            verifyExitCode: null,
            verifyOutputTail: null,
            summary: null,
          });
          return;
        }
      }
    }

    const baseCommit = subtask.baseCommit;
    const prompt = this.buildSubtaskExecutorPrompt(subtask);
    const isEphemeral = subtask.ephemeralSpec !== null;

    let localBaseline: WorkspaceBaseline | null = null;
    if (!isSubtaskWorktreeMode && subtask.allowPaths.length > 0) {
      try {
        localBaseline = await this.mounter.captureWorkspaceBaseline(effectiveCwd);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.finalizeSubtaskFailure({
          plan,
          subtask,
          subtaskRun,
          exec,
          subtaskStatus: 'failed',
          runStatus: 'failed',
          failureReason: 'error',
          errorMessage: `Failed to capture workspace baseline: ${msg}`,
          cliSessionId: subtask.cliSessionId,
          processRunId: null,
          outOfScopePaths: [],
          verifyExitCode: null,
          verifyOutputTail: null,
          summary: null,
        });
        return;
      }
    }

    const assigneeAgent =
      subtask.assigneeRosterId !== null
        ? this.rosterAgentsRepo.findById(subtask.assigneeRosterId)
        : null;
    const subtaskReadOnly = (assigneeAgent?.permissionMode ?? 'workspace_write') === 'readonly_review';

    let createdRunId: string;
    try {
      const created = await this.driverRunService.create(
        {
          workspaceId: plan.workspaceId,
          channelId: plan.plannerChannelId,
          ...(subtask.assigneeRosterId !== null ? { rosterAgentId: subtask.assigneeRosterId } : {}),
          adapterId: exec.adapterId,
          ...(model !== undefined ? { model } : {}),
          ...(isEphemeral && subtask.ephemeralSpec!.skillIds.length > 0
            ? { skillIds: subtask.ephemeralSpec!.skillIds }
            : {}),
          sessionId: exec.sessionId,
          prompt,
          cwd: effectiveCwd,
          workspaceBound: true,
          readOnly: subtaskReadOnly,
          allowPaths: subtask.allowPaths,
          trustMode: isEphemeral
            ? (this.workspacesRepo.findById(plan.workspaceId)?.defaultTrustMode ?? DEFAULT_TRUST_MODE)
            : undefined,
          ...(subtask.cliSessionId !== null ? { resumeNativeSessionId: subtask.cliSessionId } : {}),
        },
        {
          mcpSessionRole: 'executor',
          subtaskId: subtask.id,
          planId: plan.id,
          roleCode,
          worktreeSnapshotId: effectiveWorktreeSnapshotId,
          ...(effectiveWorktreeSnapshotId !== null ? { snapshotId: effectiveWorktreeSnapshotId } : {}),
          allowWholeWorkspace: subtask.allowPaths.length === 0,
          isolationMode: effectiveIsolationMode,
          worktreePath: effectiveWorktreePath,
          ...(isEphemeral ? { personaPromptOverride: subtask.ephemeralSpec!.personaPrompt } : {}),
          onProcessSpawned: (info) => {
            if (!this.isStoreOpen()) {
              return;
            }
            try {
              this.subtaskRunsRepo.update(subtaskRun.id, { processRunId: info.processRunId });
            } catch {
              // Best-effort live persistence; terminal finalization also records processRunId.
            }
          },
        },
      );
      createdRunId = created.runId;
      exec.runId = createdRunId;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finalizeSubtaskFailure({
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus: exec.controlAction === 'cancel' ? 'cancelled' : exec.controlAction === 'pause' ? 'paused' : 'failed',
        runStatus: exec.controlAction !== null ? 'aborted' : 'failed',
        failureReason: exec.controlAction !== null ? 'aborted' : 'error',
        errorMessage: msg,
        cliSessionId: subtask.cliSessionId,
        processRunId: null,
        outOfScopePaths: [],
        verifyExitCode: null,
        verifyOutputTail: null,
        summary: null,
      });
      return;
    }

    if (exec.abortController.signal.aborted) {
      void this.driverRunService.abort(createdRunId).catch(() => {
        // Ignore abort errors when run already settled.
      });
    }

    const unsubscribe = this.eventBus.addListener((envelope) => {
      if (envelope.run_id !== createdRunId) {
        return;
      }
      if (envelope.event_type === 'run.awaiting_permission') {
        exec.awaitingPermission = true;
        return;
      }
      if (
        envelope.event_type === 'run.running' ||
        isTerminalDriverRunStatus(envelope.event_type.replace(/^run\./, '') as 'completed')
      ) {
        exec.awaitingPermission = false;
      }
      if (envelope.event_type.startsWith('agent.')) {
        const parsedEv = CanonicalAgentEventSchema.safeParse(envelope.payload);
        if (parsedEv.success) {
          this.safePublish({
            event_type: 'subtask_run.output',
            workspace_id: plan.workspaceId,
            channel_id: plan.plannerChannelId,
            run_id: createdRunId,
            payload: {
              planId: plan.id,
              subtaskId: subtask.id,
              runId: subtaskRun.id,
              event: parsedEv.data,
            },
          });
        }
      }
    });

    let completion: DriverRunCompletion;
    try {
      completion = await this.driverRunService.waitForRun(createdRunId);
    } finally {
      exec.awaitingPermission = false;
      unsubscribe();
    }

    if (this.disposed || !this.isStoreOpen()) {
      return;
    }

    const validProcessRunId =
      completion.processRunId !== null &&
      this.processRunsRepo !== undefined &&
      this.processRunsRepo.findById(completion.processRunId) !== null
        ? completion.processRunId
        : null;
    const nextCliSessionId =
      parseSafeNativeSessionId(completion.nativeSessionId) ?? subtask.cliSessionId;
    const sandboxDir = resolveSandboxDir(this.statePaths, exec.sessionId);
    const nextSandboxPath = fs.existsSync(sandboxDir) ? sandboxDir : subtask.sandboxPath;

    // 1. Handle rate_limited (preserve worktree, branch, baseCommit, sandboxPath, cliSessionId)
    if (completion.status === 'failed' && completion.failureReason === 'rate_limited') {
      if (exec.adapterId === 'codex') {
        this.invalidateCodexQuotaCache();
      }
      this.finalizeSubtaskFailure({
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus: 'rate_limited',
        runStatus: 'rate_limited',
        failureReason: 'rate_limited',
        errorMessage: completion.error ?? 'Adapter hit rate limit.',
        cliSessionId: nextCliSessionId,
        sandboxPath: nextSandboxPath,
        processRunId: validProcessRunId,
        outOfScopePaths: [],
        verifyExitCode: null,
        verifyOutputTail: null,
        summary: completion.text.trim().length > 0 ? summarizeCompletionText(completion.text) : null,
      });
      return;
    }

    // 2. Handle aborted / timed_out / failed
    if (completion.status !== 'completed') {
      let outOfScopePaths: string[] = [];
      if (completion.policyFailureKind === 'allow_paths_violation') {
        try {
          if (isSubtaskWorktreeMode && baseCommit !== null) {
            const check = await this.worktreeManager.verifySubtaskAllowPaths({
              subtaskWorktreePath: effectiveCwd,
              baseCommit,
              allowPaths: subtask.allowPaths,
              ...(plan.integrationBranch !== null ? { integrationBranch: plan.integrationBranch } : {}),
              planId: plan.id,
              subtaskId: subtask.id,
            });
            outOfScopePaths = [...check.outOfScopePaths];
          } else if (localBaseline !== null && subtask.allowPaths.length > 0) {
            const check = await this.mounter.verifyAllowPaths(
              effectiveCwd,
              localBaseline,
              subtask.allowPaths,
              { readOnly: false, allowWholeWorkspace: false },
            );
            outOfScopePaths = [...check.outOfScopePaths];
          }
        } catch {
          // Best-effort collection of outOfScopePaths.
        }
      }

      const subtaskStatus: SubtaskStatus =
        exec.controlAction === 'cancel'
          ? 'cancelled'
          : exec.controlAction === 'pause'
            ? 'paused'
            : 'failed';
      const runStatus: SubtaskRun['status'] =
        exec.controlAction !== null || completion.status === 'aborted' || completion.status === 'stopped'
          ? 'aborted'
          : completion.status === 'timed_out'
            ? 'timed_out'
            : 'failed';

      this.finalizeSubtaskFailure({
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus,
        runStatus,
        failureReason: completion.failureReason ?? (runStatus === 'aborted' ? 'aborted' : 'error'),
        errorMessage: completion.error,
        cliSessionId: nextCliSessionId,
        sandboxPath: nextSandboxPath,
        processRunId: validProcessRunId,
        outOfScopePaths,
        verifyExitCode: null,
        verifyOutputTail: null,
        summary: completion.text.trim().length > 0 ? summarizeCompletionText(completion.text) : null,
        suppressWakeup: exec.controlAction !== null,
      });
      return;
    }

    // 3. Completed turn: run verifyCommand (if configured) + WorktreeManager.verifySubtaskAllowPaths
    let verifyExitCode: number | null = null;
    let verifyOutputTail: string | null = null;

    if (subtask.verifyCommand !== null && subtask.verifyCommand.trim().length > 0) {
      const verifyAbort = new AbortController();
      exec.verifyAbortController = verifyAbort;
      const combinedVerifySignal = AbortSignal.any([
        exec.abortController.signal,
        verifyAbort.signal,
      ]);
      const verifyResult = await this.runVerifyCommand(
        subtask.verifyCommand,
        effectiveCwd,
        combinedVerifySignal,
      );
      exec.verifyAbortController = null;

      if (this.disposed || !this.isStoreOpen()) {
        return;
      }
      if (exec.controlAction !== null || exec.abortController.signal.aborted) {
        this.finalizeSubtaskFailure({
          plan,
          subtask,
          subtaskRun,
          exec,
          subtaskStatus: exec.controlAction === 'cancel' ? 'cancelled' : 'paused',
          runStatus: 'aborted',
          failureReason: 'aborted',
          errorMessage: 'Verification aborted by user.',
          cliSessionId: nextCliSessionId,
          sandboxPath: nextSandboxPath,
          processRunId: validProcessRunId,
          outOfScopePaths: [],
          verifyExitCode: verifyResult.exitCode,
          verifyOutputTail: verifyResult.outputTail,
          summary: summarizeCompletionText(completion.text),
          suppressWakeup: true,
        });
        return;
      }
      verifyExitCode = verifyResult.exitCode;
      verifyOutputTail = verifyResult.outputTail;
    }

    let allowCheckOk = true;
    let outOfScopePaths: string[] = [];
    let allowErrorMessage: string | null = null;
    let effectiveBaseCommit = baseCommit;
    try {
      if (isSubtaskWorktreeMode && baseCommit !== null) {
        const allowResult = await this.worktreeManager.verifySubtaskAllowPaths({
          subtaskWorktreePath: effectiveCwd,
          baseCommit,
          allowPaths: subtask.allowPaths,
          ...(plan.integrationBranch !== null ? { integrationBranch: plan.integrationBranch } : {}),
          planId: plan.id,
          subtaskId: subtask.id,
        });
        effectiveBaseCommit = allowResult.effectiveBaseCommit;
        allowCheckOk = allowResult.ok;
        outOfScopePaths = [...allowResult.outOfScopePaths];
        if (!allowCheckOk) {
          allowErrorMessage = `Out-of-scope edits detected: ${outOfScopePaths.join(', ')}`;
        }
      } else if (subtask.allowPaths.length > 0 && localBaseline !== null) {
        const allowResult = await this.mounter.verifyAllowPaths(
          effectiveCwd,
          localBaseline,
          subtask.allowPaths,
          { readOnly: false, allowWholeWorkspace: false },
        );
        allowCheckOk = allowResult.ok;
        outOfScopePaths = [...allowResult.outOfScopePaths];
        if (!allowCheckOk) {
          allowErrorMessage = `Out-of-scope edits detected: ${outOfScopePaths.join(', ')}`;
        }
      }
    } catch (err) {
      allowCheckOk = false;
      allowErrorMessage = err instanceof Error ? err.message : String(err);
    }

    if (this.disposed || !this.isStoreOpen()) {
      return;
    }

    const summary = summarizeCompletionText(completion.text);
    const finishedAt = this.now();

    if (!allowCheckOk) {
      this.finalizeSubtaskFailure({
        plan,
        subtask,
        subtaskRun,
        exec,
        subtaskStatus: 'failed',
        runStatus: 'failed',
        failureReason: 'error',
        errorMessage: allowErrorMessage,
        cliSessionId: nextCliSessionId,
        sandboxPath: nextSandboxPath,
        processRunId: validProcessRunId,
        outOfScopePaths,
        verifyExitCode,
        verifyOutputTail,
        summary,
      });
      return;
    }

    if (verifyExitCode !== null && verifyExitCode !== 0) {
      const consecutiveVerifyFailures = this.countConsecutiveVerifyFailures(subtask.id, subtaskRun.id);
      if (consecutiveVerifyFailures >= MAX_AUTO_VERIFY_FAILURES) {
        this.finalizeSubtaskFailure({
          plan,
          subtask,
          subtaskRun,
          exec,
          subtaskStatus: 'failed',
          runStatus: 'failed',
          failureReason: 'error',
          errorMessage: `Verification command failed ${consecutiveVerifyFailures} consecutive times (max auto-verify failures: ${MAX_AUTO_VERIFY_FAILURES}); manual intervention required via continue or reassign.`,
          cliSessionId: nextCliSessionId,
          sandboxPath: nextSandboxPath,
          processRunId: validProcessRunId,
          outOfScopePaths: [],
          verifyExitCode,
          verifyOutputTail,
          summary,
        });
        return;
      }
    }

    const updatedRun =
      this.subtaskRunsRepo.update(subtaskRun.id, {
        processRunId: validProcessRunId,
        cliSessionId: nextCliSessionId,
        status: 'completed',
        summary,
        verifyExitCode,
        verifyOutputTail,
        outOfScopePaths: [],
        failureReason: null,
        errorMessage: null,
        finishedAt,
      }) ?? subtaskRun;

    const latestSubtask = this.subtasksRepo.findById(subtask.id) ?? subtask;
    const prevStatus = latestSubtask.status;
    const updatedSubtask =
      this.subtasksRepo.update(subtask.id, {
        status: 'awaiting_review',
        cliSessionId: nextCliSessionId,
        sandboxPath: nextSandboxPath,
        ...(effectiveBaseCommit !== null && effectiveBaseCommit !== baseCommit
          ? { baseCommit: effectiveBaseCommit }
          : {}),
        latestSummary: summary,
        updatedAt: finishedAt,
      }) ?? latestSubtask;

    this.safePublish({
      event_type: 'subtask.status_changed',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtask: updatedSubtask,
        previousStatus: prevStatus,
      },
    });
    this.safePublish({
      event_type: 'subtask_run.finished',
      workspace_id: plan.workspaceId,
      channel_id: plan.plannerChannelId,
      payload: {
        planId: plan.id,
        subtaskId: updatedSubtask.id,
        run: updatedRun,
      },
    });

    this.enqueueWakeup({
      plannerChannelId: plan.plannerChannelId,
      planId: plan.id,
      subtaskId: updatedSubtask.id,
      trigger: 'subtask_finished',
      note:
        verifyExitCode !== null && verifyExitCode !== 0
          ? `Subtask "${updatedSubtask.title}" completed with verifyExitCode=${verifyExitCode}.`
          : `Subtask "${updatedSubtask.title}" completed and awaits review.`,
    });
  }

  private countConsecutiveVerifyFailures(subtaskId: string, currentRunId: string): number {
    const runs = this.subtaskRunsRepo.listBySubtask(subtaskId);
    let consecutive = 1;
    for (let i = runs.length - 1; i >= 0; i -= 1) {
      const run = runs[i]!;
      if (run.id === currentRunId) {
        continue;
      }
      if (run.status === 'completed' && run.verifyExitCode !== null && run.verifyExitCode !== 0) {
        consecutive += 1;
      } else {
        break;
      }
    }
    return consecutive;
  }

  private finalizeSubtaskFailure(input: {
    readonly plan: ExecutionPlan;
    readonly subtask: Subtask;
    readonly subtaskRun: SubtaskRun;
    readonly exec: ActiveSubtaskExecution;
    readonly subtaskStatus: SubtaskStatus;
    readonly runStatus: SubtaskRun['status'];
    readonly failureReason: SubtaskRun['failureReason'];
    readonly errorMessage: string | null;
    readonly cliSessionId: string | null;
    readonly sandboxPath?: string | null;
    readonly processRunId: string | null;
    readonly outOfScopePaths: string[];
    readonly verifyExitCode: number | null;
    readonly verifyOutputTail: string | null;
    readonly summary: string | null;
    readonly suppressWakeup?: boolean;
  }): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    const finishedAt = this.now();
    const updatedRun =
      this.subtaskRunsRepo.update(input.subtaskRun.id, {
        processRunId: input.processRunId,
        cliSessionId: input.cliSessionId,
        status: input.runStatus,
        summary: input.summary,
        verifyExitCode: input.verifyExitCode,
        verifyOutputTail: input.verifyOutputTail,
        outOfScopePaths: input.outOfScopePaths,
        failureReason: input.failureReason,
        errorMessage: input.errorMessage,
        finishedAt,
      }) ?? input.subtaskRun;

    const latestSubtask = this.subtasksRepo.findById(input.subtask.id) ?? input.subtask;
    const prevStatus = latestSubtask.status;
    const updatedSubtask =
      this.subtasksRepo.update(input.subtask.id, {
        status: input.subtaskStatus,
        cliSessionId: input.cliSessionId,
        ...(input.sandboxPath !== undefined ? { sandboxPath: input.sandboxPath } : {}),
        ...(input.summary !== null ? { latestSummary: input.summary } : {}),
        updatedAt: finishedAt,
      }) ?? latestSubtask;

    this.safePublish({
      event_type: 'subtask.status_changed',
      workspace_id: input.plan.workspaceId,
      channel_id: input.plan.plannerChannelId,
      payload: {
        planId: input.plan.id,
        subtask: updatedSubtask,
        previousStatus: prevStatus,
      },
    });
    this.safePublish({
      event_type: 'subtask_run.finished',
      workspace_id: input.plan.workspaceId,
      channel_id: input.plan.plannerChannelId,
      payload: {
        planId: input.plan.id,
        subtaskId: updatedSubtask.id,
        run: updatedRun,
      },
    });

    if (!input.suppressWakeup) {
      this.enqueueWakeup({
        plannerChannelId: input.plan.plannerChannelId,
        planId: input.plan.id,
        subtaskId: updatedSubtask.id,
        trigger: 'merge_conflict_or_error',
        note: `Subtask "${updatedSubtask.title}" ended with status "${updatedSubtask.status}"${input.errorMessage ? `: ${input.errorMessage}` : '.'}`,
      });
    }
  }

  /**
   * Executes a shell `verifyCommand` inside `cwd` with scrubbed env and `-pgid` process group kill
   * on timeout or abort. Returns bounded output tail + exit code.
   */
  async runVerifyCommand(
    command: string,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ readonly exitCode: number; readonly outputTail: string }> {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const totalBytes = { bytes: 0 };

    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, {
          cwd,
          env: buildVerifyScrubbedEnv(),
          shell: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        resolve({ exitCode: 1, outputTail: msg });
        return;
      }

      let resolveChildClosed!: () => void;
      const childClosedPromise = new Promise<void>((res) => {
        resolveChildClosed = res;
      });

      let settled = false;
      let killed = false;
      let timedOut = false;
      let aborted = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;

      const killChild = (): void => {
        if (killed) {
          return;
        }
        killed = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        if (onAbort !== undefined) {
          signal?.removeEventListener('abort', onAbort);
        }
        if (child.pid === undefined) {
          return;
        }
        if (process.platform === 'win32') {
          void this.stopWin32ProcessTreeFn(child.pid, 0, childClosedPromise);
          return;
        }
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Process group may already have exited; fall back to direct child kill.
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      };

      const finish = (exitCode: number): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        if (onAbort !== undefined) {
          signal?.removeEventListener('abort', onAbort);
        }
        const tail = formatVerifyTail([...stdoutChunks, ...stderrChunks]);
        resolve({ exitCode, outputTail: tail });
      };

      onAbort = (): void => {
        aborted = true;
        killChild();
      };

      if (signal !== undefined) {
        if (signal.aborted) {
          aborted = true;
          killChild();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      if (!killed && !settled) {
        timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, this.verifyTimeoutMs);
        timer.unref?.();
      }

      child.stdout?.on('data', (chunk: Buffer) => appendBoundedBuffer(stdoutChunks, totalBytes, chunk));
      child.stderr?.on('data', (chunk: Buffer) => appendBoundedBuffer(stderrChunks, totalBytes, chunk));

      child.on('error', (err) => {
        resolveChildClosed();
        appendBoundedBuffer(stderrChunks, totalBytes, Buffer.from(err.message, 'utf8'));
        finish(1);
      });

      child.on('close', (code) => {
        resolveChildClosed();
        if (aborted || timedOut) {
          finish(code !== null && code !== 0 ? code : -1);
          return;
        }
        finish(code ?? 1);
      });
    });
  }

  async disposeSubtaskSession(
    subtask: Pick<Subtask, 'planId' | 'id' | 'assigneeRosterId' | 'ephemeralSpec'> & {
      readonly subtaskWorktreePath?: string | null;
    },
  ): Promise<void> {
    const sessionId = buildSubtaskSessionId(subtask);
    await this.driverRunService.disposeSession(sessionId);
    try {
      await this.mounter.disposeSandbox(sessionId);
    } catch {
      // Sandbox may not exist or already removed.
    }
  }

  async abortSubtaskExecution(subtaskId: string, mode: 'pause' | 'cancel'): Promise<boolean> {
    let aborted = false;
    const starting = this.startingSubtasks.get(subtaskId);
    if (starting !== undefined) {
      aborted = true;
      starting.aborted = true;
      starting.controlAction = mode;
      await starting.promise.catch(() => {
        // Startup cleanup errors are handled inside startSubtaskExecution.
      });
    }

    const exec = this.activeSubtasks.get(subtaskId);
    if (exec === undefined) {
      return aborted;
    }
    exec.controlAction = mode;
    exec.abortController.abort(new Error(`Subtask ${mode}d.`));
    exec.verifyAbortController?.abort(new Error(`Subtask ${mode}d.`));
    if (exec.runId !== null) {
      await this.driverRunService.abort(exec.runId).catch(() => {
        // Ignore abort errors when run already settled.
      });
    }
    await exec.promise.catch(() => {
      // Subtask lifecycle promise errors are handled inside runSubtaskLifecycle.
    });
    return true;
  }

  async abortPlanExecutions(planId: string, mode: 'pause' | 'cancel'): Promise<string[]> {
    const matchingIds = new Set<string>();
    for (const starting of this.startingSubtasks.values()) {
      if (starting.planId === planId) {
        starting.aborted = true;
        starting.controlAction = mode;
        matchingIds.add(starting.subtaskId);
      }
    }
    for (const exec of this.activeSubtasks.values()) {
      if (exec.planId === planId) {
        matchingIds.add(exec.subtaskId);
      }
    }

    const abortedIds: string[] = [];
    const results = await Promise.allSettled(
      [...matchingIds].map(async (subtaskId) => {
        const didAbort = await this.abortSubtaskExecution(subtaskId, mode);
        if (didAbort) {
          abortedIds.push(subtaskId);
        }
      }),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        throw result.reason;
      }
    }
    return abortedIds;
  }

  // ---------------------------------------------------------------------------
  // 4-Trigger Debounced Reactive Planner Wakeup Loop
  // ---------------------------------------------------------------------------

  private getOrCreateWakeupState(plannerChannelId: string): WakeupChannelState {
    let state = this.wakeupStates.get(plannerChannelId);
    if (state === undefined) {
      state = {
        generation: 0,
        debounceTimer: null,
        inFlightPromise: null,
        activeAbortController: null,
        activeRunId: null,
        pendingTriggers: new Set<PlannerWakeupTrigger>(),
        pendingSubtaskIds: new Set<string>(),
        pendingNotes: [],
        pendingSkillIds: new Set<string>(),
        pendingPlanId: null,
        plannerAgentIdOverride: null,
        modelOverride: undefined,
        effortOverride: undefined,
        orchestratorReadOnly: false,
        routingGroup: null,
        routingReceipt: null,
        verifyReviewerAgent: null,
        lastOrchestratorReadOnly: false,
        lastRoutingGroup: null,
        pendingDeliveryVerifyReviewer: null,
        pendingDeliveryUserRequest: null,
        pendingDirectTurns: [],
      };
      this.wakeupStates.set(plannerChannelId, state);
    }
    return state;
  }

  isChannelBusy(channelId: string): boolean {
    const state = this.wakeupStates.get(channelId);
    if (
      state !== undefined &&
      (state.inFlightPromise !== null ||
        state.debounceTimer !== null ||
        state.pendingTriggers.size > 0 ||
        state.pendingDirectTurns.length > 0)
    ) {
      return true;
    }
    for (const exec of this.activeSubtasks.values()) {
      const plan = this.isStoreOpen() ? this.executionPlansRepo.findById(exec.planId) : null;
      if (plan?.plannerChannelId === channelId) {
        return true;
      }
    }
    for (const starting of this.startingSubtasks.values()) {
      const plan = this.isStoreOpen() ? this.executionPlansRepo.findById(starting.planId) : null;
      if (plan?.plannerChannelId === channelId) {
        return true;
      }
    }
    return false;
  }

  private notifyChannelTurnIdleIfReady(channelId: string): void {
    if (this.disposed || !this.isStoreOpen() || this.onChannelTurnIdle === undefined) {
      return;
    }
    if (this.isChannelBusy(channelId)) {
      return;
    }
    void Promise.resolve(this.onChannelTurnIdle(channelId)).catch(() => {
      // Keep queue drain failures isolated from orchestrator lifecycle.
    });
  }

  enqueueDirectSpecialistTurn(input: DirectSpecialistTurnInput): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }

    const state = this.getOrCreateWakeupState(input.channel.id);
    state.pendingDirectTurns.push(input);

    if (state.inFlightPromise !== null) {
      return;
    }

    if (state.debounceTimer !== null) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }

    const myGen = state.generation;
    this.startDirectSpecialistTurn(input.channel.id, state, myGen);
  }

  private startDirectSpecialistTurn(
    channelId: string,
    state: WakeupChannelState,
    myGen: number,
  ): void {
    if (
      this.disposed ||
      !this.isStoreOpen() ||
      state.inFlightPromise !== null ||
      state.pendingDirectTurns.length === 0
    ) {
      return;
    }

    const nextReq = state.pendingDirectTurns.shift()!;
    const controller = new AbortController();
    state.activeAbortController = controller;

    let p: Promise<void>;
    p = this.executeDirectSpecialistTurn({
      req: nextReq,
      state,
      myGen,
      controller,
    })
      .catch(() => {
        // Keep specialist turn failures isolated from crashing daemon process.
      })
      .finally(() => {
        if (state.inFlightPromise === p) {
          state.inFlightPromise = null;
        }
        if (state.activeAbortController === controller) {
          state.activeAbortController = null;
        }
        state.activeRunId = null;

        if (!this.disposed && this.isStoreOpen() && state.generation === myGen) {
          if (state.pendingDirectTurns.length > 0) {
            this.startDirectSpecialistTurn(channelId, state, myGen);
          } else if (state.pendingTriggers.size > 0) {
            this.armWakeupTimer(channelId, state, this.wakeupDebounceMs);
          } else {
            this.notifyChannelTurnIdleIfReady(channelId);
          }
        }
      });

    state.inFlightPromise = p;
  }

  private async executeDirectSpecialistTurn(input: {
    readonly req: DirectSpecialistTurnInput;
    readonly state: WakeupChannelState;
    readonly myGen: number;
    readonly controller: AbortController;
  }): Promise<void> {
    const isCancelled = (): boolean =>
      this.disposed ||
      !this.isStoreOpen() ||
      input.myGen !== input.state.generation ||
      input.controller.signal.aborted;

    if (isCancelled()) {
      return;
    }

    const rawChannel = this.channelsRepo.findById(input.req.channel.id);
    if (rawChannel === null || rawChannel.type !== 'planner') {
      return;
    }
    const workspace = this.workspacesRepo.findById(rawChannel.workspaceId);
    if (workspace === null) {
      return;
    }
    const rosterAgent = this.rosterAgentsRepo.findById(input.req.agent.id);
    if (rosterAgent === null || !rosterAgent.enabled) {
      return;
    }
    // The per-channel engine override applies only to legacy turns or when this thread is
    // explicitly locked to the target role. Auto-routed specialists, cross-role @mentions, and
    // Maker-Checker verification turns must always execute on their own configured engine/model.
    const applyChannelOverrides =
      input.req.isVerificationTurn !== true &&
      (input.req.routingReceipt === undefined ||
        (rawChannel.defaultRoleId !== null && rawChannel.defaultRoleId === rosterAgent.id));
    const adapterOverride = applyChannelOverrides ? rawChannel.sessionAdapterOverride : null;
    const agent: RosterAgent =
      adapterOverride == null || adapterOverride === rosterAgent.adapterId
        ? rosterAgent
        : { ...rosterAgent, adapterId: adapterOverride, model: null, reasoningEffort: null };

    const effectiveModel =
      input.req.modelOverride ??
      (applyChannelOverrides ? rawChannel.sessionModelOverride : null) ??
      agent.model ??
      undefined;
    const effectiveEffort =
      input.req.effortOverride ??
      (applyChannelOverrides ? rawChannel.sessionEffortOverride : null) ??
      agent.reasoningEffort ??
      undefined;

    const publishSpecialistFailure = (detail: string, runId: string | null): void => {
      if (isCancelled() || !this.isStoreOpen()) {
        return;
      }
      const cleanDetail =
        detail.trim().length > 0 ? detail.trim() : 'Specialist run did not complete.';
      const metadata: MessageMetadata = {
        adapterId: agent.adapterId,
        ...(runId !== null ? { runId } : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
      };
      const sysMessage = this.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'system',
        senderAgentId: null,
        content: `[system] ${agent.displayName} (${agent.adapterId}) failed: ${cleanDetail}`,
        metadata,
        createdAt: this.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: rawChannel.workspaceId,
        channel_id: rawChannel.id,
        ...(runId !== null ? { run_id: runId } : {}),
        payload: { message: sysMessage },
      });
    };

    const useWorktree =
      input.req.cwdOverride === undefined &&
      rawChannel.isolationMode === 'worktree' &&
      workspace.kind === 'git' &&
      workspace.repoPath !== null;
    let effectiveCwd: string | undefined = input.req.cwdOverride ?? workspace.repoPath ?? undefined;
    let effectiveIsolationMode: IsolationMode = 'local';
    let effectiveWorktreePath: string | null = null;
    let directWorktreeSnapshotId: string | null = null;

    if (useWorktree) {
      try {
        const wt = await this.worktreeManager.ensureDirectChannelWorktree({
          workspaceId: workspace.id,
          workspace,
          channelId: rawChannel.id,
          worktreeInclude: workspace.worktreeInclude,
        });
        if (isCancelled()) {
          return;
        }
        effectiveCwd = wt.worktreePath;
        effectiveIsolationMode = 'worktree';
        effectiveWorktreePath = wt.worktreePath;
        if (this.worktreeSnapshotService !== undefined) {
          const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
            workspaceId: workspace.id,
            channelId: rawChannel.id,
            worktreePath: wt.worktreePath,
            baseCommit: wt.baseCommit,
            headCommit: wt.baseCommit,
            branchName: `refs/delegate/channels/${rawChannel.id}`,
            state: 'active',
          });
          directWorktreeSnapshotId = snap.id;
          if (wt.created) {
            await this.worktreeSnapshotService.enforceRollingRetentionLimit(
              workspace.id,
              DEFAULT_WORKTREE_MAX_SLOTS,
              {
                repoPath: workspace.repoPath,
                protectedSnapshotIds: new Set([snap.id]),
              },
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        publishSpecialistFailure(`Failed to prepare direct channel worktree: ${msg}`, null);
        return;
      }
    }

    const directReadOnly =
      input.req.readOnlyOverride === true ||
      input.req.isVerificationTurn === true ||
      (agent.permissionMode ?? 'workspace_write') === 'readonly_review';
    let effectiveReceipt: TaskRoutingReceipt | undefined =
      input.req.routingReceipt !== undefined
        ? { ...input.req.routingReceipt, readOnly: directReadOnly }
        : undefined;

    if (
      agent.executionTarget === 'antigravity_ide' &&
      !directReadOnly &&
      !input.req.isVerificationTurn &&
      effectiveCwd !== undefined
    ) {
      const handoff = await this.antigravityCompanionHandoff({
        cwd: effectiveCwd,
        channelTitle: rawChannel.title,
        roleDisplayName: agent.displayName,
        prompt: input.req.overridePrompt ?? input.req.message?.content ?? '请完成当前前端开发任务。',
      });
      if (isCancelled()) {
        return;
      }
      if (handoff.handedOff) {
        const handoffReceipt = effectiveReceipt
          ? TaskRoutingReceiptSchema.parse({
              ...effectiveReceipt,
              reason: handoff.reason,
            })
          : undefined;
        const handoffContent = [
          `已移交至本机 Antigravity IDE 伴生窗口处理（工作目录：\`${effectiveCwd}\`）。`,
          '',
          handoff.briefMarkdown,
        ].join('\n');
        const agentMessage = this.messagesRepo.create({
          channelId: rawChannel.id,
          senderType: 'agent',
          senderAgentId: agent.id,
          content: handoffContent,
          metadata: {
            adapterId: agent.adapterId,
            ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
            ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
            ...(handoffReceipt !== undefined ? { routingReceipt: handoffReceipt } : {}),
          },
          createdAt: this.now(),
        });
        this.safePublish({
          event_type: 'message.created',
          workspace_id: rawChannel.workspaceId,
          channel_id: rawChannel.id,
          created_at: agentMessage.createdAt,
          payload: { message: agentMessage },
        });
        this.maybeAutoTitleChannel(rawChannel.id);
        return;
      }
      if (effectiveReceipt !== undefined) {
        effectiveReceipt = TaskRoutingReceiptSchema.parse({
          ...effectiveReceipt,
          usedFallbackReason: effectiveReceipt.usedFallbackReason ?? handoff.reason,
        });
      }
    }

    const isFreshCleanSession = input.req.freshCleanSession === true;
    const sessionId = isFreshCleanSession
      ? buildVerificationSessionId(rawChannel.id, agent.id, this.idGenerator().slice(0, 12))
      : buildDirectSpecialistSessionId(rawChannel.id, agent.id, adapterOverride);
    const storedSession = isFreshCleanSession
      ? null
      : this.roomAgentSessionsRepo.find(rawChannel.id, agent.id);
    const defaultSandboxPath = resolveSandboxDir(this.statePaths, sessionId);
    // Switching engines starts a distinct native session while retaining AD's own transcript.
    // A stored session for another adapter must never be resumed into the newly selected CLI.
    const existingSession =
      isFreshCleanSession ||
      (adapterOverride != null && storedSession?.sandboxPath !== defaultSandboxPath)
        ? null
        : storedSession;
    const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;
    const consumePendingForkMarker = (sandboxDir: string): { nativeSessionId?: string } | null => {
      try {
        const resolvedRoot = fs.realpathSync(path.resolve(this.statePaths.sandboxesDir));
        const resolvedSandbox = path.resolve(sandboxDir);
        const sbStat = fs.lstatSync(resolvedSandbox);
        if (sbStat.isSymbolicLink() || !sbStat.isDirectory()) {
          return null;
        }
        const realSandbox = fs.realpathSync(resolvedSandbox);
        assertPathContained(resolvedRoot, realSandbox);
        const markerPath = path.join(realSandbox, 'pending-fork.json');
        const markerStat = fs.lstatSync(markerPath);
        if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
          return null;
        }
        const raw = fs.readFileSync(markerPath, 'utf8');
        fs.unlinkSync(markerPath);
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          return typeof rec['nativeSessionId'] === 'string' && rec['nativeSessionId'].trim().length > 0
            ? { nativeSessionId: rec['nativeSessionId'].trim() }
            : {};
        }
        return {};
      } catch {
        return null;
      }
    };
    const pendingForkMarker = isFreshCleanSession
      ? null
      : consumePendingForkMarker(knownSandboxPath) ??
        (knownSandboxPath !== defaultSandboxPath ? consumePendingForkMarker(defaultSandboxPath) : null);
    const pendingFork = pendingForkMarker !== null;
    const effectiveInitialResumeId = isFreshCleanSession
      ? undefined
      : existingSession?.cliSessionId ??
        parseSafeNativeSessionId(pendingForkMarker?.nativeSessionId) ??
        undefined;
    const hadPriorSession =
      !isFreshCleanSession &&
      (Boolean(effectiveInitialResumeId) ||
        hasPiSessionFile(knownSandboxPath, this.statePaths.sandboxesDir));

    const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
    const unseenMessages = isFreshCleanSession ? [] : this.loadMessagesAfter(rawChannel.id, lastSeenMsgId);
    let maxInputMsgId =
      unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
    const promptMessages = hadPriorSession
      ? unseenMessages.filter(
          (m) => !(m.senderType === 'agent' && m.senderAgentId === agent.id),
        )
      : unseenMessages;

    const agentNamesById = new Map(this.rosterAgentsRepo.list().map((a) => [a.id, a.displayName]));
    const buildDirectPrompt = (messages: readonly Message[]): string => {
      if (input.req.overridePrompt !== undefined && input.req.overridePrompt.trim().length > 0) {
        return input.req.overridePrompt;
      }
      if (messages.length === 1 && messages[0]!.senderType === 'user') {
        return messages[0]!.content;
      }
      if (messages.length > 0) {
        return buildDeltaTranscript(messages, agentNamesById);
      }
      return input.req.message?.content ?? 'Continue.';
    };

    const skillIds = input.req.skillIds ?? input.req.message?.metadata.mentionedSkillIds ?? [];
    const workspaceBound = effectiveCwd !== undefined;

    const runDirectAttempt = async (
      prompt: string,
      resumeNativeSessionId: string | undefined,
      forkSession?: boolean,
      images?: readonly DriverImageAttachment[],
    ): Promise<{ completion: DriverRunCompletion | null; runId: string | null; error: string | null }> => {
      let runId: string;
      try {
        const created = await this.driverRunService.create(
          {
            workspaceId: rawChannel.workspaceId,
            channelId: rawChannel.id,
            rosterAgentId: agent.id,
            adapterId: agent.adapterId,
            sessionId,
            prompt,
            ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
            ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
            ...(skillIds.length > 0 ? { skillIds } : {}),
            ...(resumeNativeSessionId !== undefined ? { resumeNativeSessionId } : {}),
            ...(forkSession === true ? { forkSession: true } : {}),
            ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
            readOnly: directReadOnly,
            workspaceBound,
          },
          {
            mcpSessionRole: 'executor',
            allowWholeWorkspace: !directReadOnly,
            isolationMode: effectiveIsolationMode,
            roleCode: agent.monogram ?? null,
            worktreeSnapshotId: directWorktreeSnapshotId,
            ...(directWorktreeSnapshotId !== null ? { snapshotId: directWorktreeSnapshotId } : {}),
            ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
            ...(forkSession === true ? { forkSession: true } : {}),
            ...(images !== undefined && images.length > 0 ? { images } : {}),
            worktreePath: effectiveWorktreePath,
          },
        );
        runId = created.runId;
        input.state.activeRunId = runId;
      } catch (err) {
        return {
          completion: null,
          runId: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      let onAbort: (() => void) | undefined;
      if (input.controller.signal.aborted) {
        void this.driverRunService.abort(runId).catch(() => {});
      } else {
        onAbort = () => {
          void this.driverRunService.abort(runId).catch(() => {});
        };
        input.controller.signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        const completion = await this.driverRunService.waitForRun(runId);
        return { completion, runId, error: null };
      } catch (err) {
        return {
          completion: null,
          runId,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        input.state.activeRunId = null;
        if (onAbort !== undefined) {
          input.controller.signal.removeEventListener('abort', onAbort);
        }
      }
    };

    let recoveredFromStaleSession = false;
    const directTurnImages = this.resolveTurnImages(rawChannel.id, promptMessages);
    let attempt = await runDirectAttempt(
      buildDirectPrompt(promptMessages),
      effectiveInitialResumeId,
      pendingFork,
      directTurnImages,
    );

    const persistAbortedNativeSession = (completion: DriverRunCompletion | null): void => {
      if (this.disposed || !this.isStoreOpen() || completion === null) {
        return;
      }
      const abortedNativeId = parseSafeNativeSessionId(completion.nativeSessionId);
      if (abortedNativeId !== null || existingSession !== null) {
        this.roomAgentSessionsRepo.upsert({
          channelId: rawChannel.id,
          rosterAgentId: agent.id,
          cliSessionId: abortedNativeId ?? existingSession?.cliSessionId ?? null,
          sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
          lastSeenMsgId: existingSession?.lastSeenMsgId ?? 0,
          updatedAt: this.now(),
        });
      }
    };

    if (isCancelled()) {
      persistAbortedNativeSession(attempt.completion);
      return;
    }
    if (attempt.completion === null) {
      publishSpecialistFailure(attempt.error ?? 'Failed to start Specialist CLI run.', attempt.runId);
      return;
    }

    if (
      hadPriorSession &&
      !pendingFork &&
      attempt.completion.status === 'failed' &&
      attempt.completion.failureReason === 'error' &&
      !isPolicyFailureCompletion(attempt.completion) &&
      !isCancelled()
    ) {
      this.roomAgentSessionsRepo.clearCliSession(rawChannel.id, agent.id, {
        resetLastSeen: true,
      });
      await this.driverRunService.disposeSession(sessionId);
      if (existingSession?.sandboxPath) {
        safeUnlinkPiSessionFile(existingSession.sandboxPath, this.statePaths.sandboxesDir);
      }
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sandboxesDir);

      if (isCancelled()) {
        return;
      }

      recoveredFromStaleSession = true;
      const fullMessages = this.loadMessagesAfter(rawChannel.id, 0);
      maxInputMsgId = fullMessages.length > 0 ? fullMessages[fullMessages.length - 1]!.id : 0;
      const fullDirectImages = this.resolveTurnImages(rawChannel.id, fullMessages);
      attempt = await runDirectAttempt(buildDirectPrompt(fullMessages), undefined, undefined, fullDirectImages);

      if (isCancelled()) {
        persistAbortedNativeSession(attempt.completion);
        return;
      }
      if (attempt.completion === null) {
        publishSpecialistFailure(
          attempt.error ?? 'Failed to restart Specialist CLI run.',
          attempt.runId,
        );
        return;
      }
    }

    const completion = attempt.completion;
    if (completion.status !== 'completed') {
      if (completion.failureReason === 'rate_limited') {
        this.recordRateLimitedRole(agent.id);
      }
      if (completion.status === 'aborted' || completion.status === 'stopped') {
        persistAbortedNativeSession(completion);
      }
      if (!isCancelled()) {
        const reason =
          completion.error ??
          (completion.status === 'timed_out'
            ? 'Specialist turn timed out.'
            : completion.status === 'aborted'
              ? 'Specialist turn was aborted.'
              : `Specialist exited with status "${completion.status}".`);
        publishSpecialistFailure(reason, completion.runId);
      }
      return;
    }

    const trimmedText = completion.text.trim();
    const traceRepoPath = effectiveCwd ?? workspace.repoPath ?? null;
    const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
    const { timeline, durationMs } = extractTurnTimeline(completion.events, {
      repoPath: traceRepoPath,
    });
    let createdMessageId: number | null = null;
    if (trimmedText.length > 0 || timeline.length > 0 || workTraceSteps.length > 0) {
      const thinking = extractThinkingText(completion.events);
      const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
      const roleCode = agent.monogram?.trim() ? agent.monogram.trim() : null;
      let changedFiles: readonly MessageChangedFileRef[] = [];
      if (!directReadOnly && this.getLastTurnChangedFiles !== undefined && workspace.kind !== 'virtual') {
        try {
          changedFiles = await this.getLastTurnChangedFiles({
            workspaceId: rawChannel.workspaceId,
            channelId: rawChannel.id,
            runId: completion.runId,
            roleCode,
          });
        } catch {
          changedFiles = [];
        }
      } else if (!directReadOnly && workspace.kind !== 'virtual') {
        changedFiles = extractFallbackChangedFilesFromEvents(
          completion.events,
          traceRepoPath,
          roleCode,
        );
      }
      const isToolOnly = trimmedText.length === 0;
      const toolCallCount =
        timeline.filter((item) => item.kind === 'tool_call').length || workTraceSteps.length;
      const finalContent = isToolOnly ? TOOL_ONLY_TURN_CONTENT(toolCallCount) : trimmedText;
      const resolvedModelMeta = effectiveModel ?? agent.model ?? undefined;
      const legacyBase: MessageMetadata = {
        runId: completion.runId,
        adapterId: completion.adapterId,
        ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(workTraceSteps.length > 0 ? { workTraceSteps } : {}),
        ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
        ...(changedFiles.length > 0 ? { changedFiles: [...changedFiles] } : {}),
        ...(isToolOnly ? { toolOnlyTurn: true } : {}),
        ...(effectiveReceipt !== undefined ? { routingReceipt: effectiveReceipt } : {}),
      };
      const metadata = safeBuildTurnMessageMetadata(
        legacyBase,
        {
          ...(timeline.length > 0 ? { timeline } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
        (warn) => {
          process.stderr.write(`[dag-orchestrator] timeline metadata fallback: ${warn}\n`);
        },
      );
      const agentMessage = this.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'agent',
        senderAgentId: agent.id,
        content: finalContent,
        metadata,
        createdAt: this.now(),
      });
      createdMessageId = agentMessage.id;
      this.safePublish({
        event_type: 'message.created',
        workspace_id: rawChannel.workspaceId,
        channel_id: rawChannel.id,
        run_id: completion.runId,
        created_at: agentMessage.createdAt,
        payload: { message: agentMessage },
      });
      this.maybeAutoTitleChannel(rawChannel.id);

      // Maker-Checker independent verification turn in a fresh clean read-only context
      if (
        !directReadOnly &&
        !input.req.isVerificationTurn &&
        input.req.verifyReviewerAgent !== undefined &&
        input.req.verifyReviewerAgent !== null &&
        input.req.verifyReviewerAgent.id !== agent.id
      ) {
        const freshReviewer = this.rosterAgentsRepo.findById(input.req.verifyReviewerAgent.id);
        if (freshReviewer !== null && freshReviewer.enabled) {
          const changedListText =
            changedFiles.length > 0
              ? changedFiles
                  .map((f) => `- [${f.status}] ${f.path} (+${f.added}/-${f.removed})`)
                  .join('\n')
              : '- （本轮未检测到工作区 Git Diff 变更，请结合执行摘要审阅）';
          const verifyPrompt = [
            '[Maker-Checker 独立只读代码审核]',
            `请以严格只读视角，独立复核「${agent.displayName}（${agent.adapterId}${resolvedModelMeta ? ` · ${resolvedModelMeta}` : ''}）」刚完成的执行结果。`,
            '',
            '### 原始需求',
            (input.req.message?.content ?? '（见最新变更）').slice(0, 2000),
            '',
            '### 变更文件清单',
            changedListText,
            '',
            '### 执行角色产出摘要',
            finalContent.slice(0, 3000),
            '',
            '### 审核要求',
            '你处于强制只读模式（严禁修改文件）。请检查需求符合度、边界条件、安全隐患、并发竞态与测试覆盖，按 Blocker / Major / Minor 列出具体问题与文件路径行号；若无阻塞缺陷请明确给出「审核通过」。',
          ].join('\n');

          const verifyReceipt = TaskRoutingReceiptSchema.parse({
            routingGroupId: effectiveReceipt?.routingGroupId ?? null,
            tier: effectiveReceipt?.tier ?? 'L1',
            matchedRuleId: effectiveReceipt?.matchedRuleId ?? null,
            matchedRuleIndex: effectiveReceipt?.matchedRuleIndex ?? null,
            matchedRuleName: effectiveReceipt?.matchedRuleName ?? null,
            executionMode: 'direct_specialist',
            selectedRoleId: freshReviewer.id,
            selectedRoleName: freshReviewer.displayName,
            selectedRoleMonogram: freshReviewer.monogram ?? null,
            selectedAdapterId: freshReviewer.adapterId,
            selectedModel: freshReviewer.model ?? null,
            selectedEffort: freshReviewer.reasoningEffort ?? null,
            readOnly: true,
            usedFallbackFromRoleId: null,
            usedFallbackReason: null,
            verifyReviewerRoleId: null,
            verifyReviewerRoleName: null,
            isVerificationTurn: true,
            difficulty: effectiveReceipt?.difficulty ?? null,
            category: 'code_review',
            isCrossDomainMultiStep: false,
            reason: `独立只读代码审核（复核「${agent.displayName}」的改动）`,
            latencyMs: 0,
          });
          this.safePublish({
            event_type: 'routing.decided',
            workspace_id: rawChannel.workspaceId,
            channel_id: rawChannel.id,
            payload: {
              workspaceId: rawChannel.workspaceId,
              channelId: rawChannel.id,
              messageId: createdMessageId,
              receipt: verifyReceipt,
            },
          });
          input.state.pendingDirectTurns.unshift({
            channel: rawChannel,
            agent: freshReviewer,
            readOnlyOverride: true,
            isVerificationTurn: true,
            freshCleanSession: true,
            overridePrompt: verifyPrompt,
            routingReceipt: verifyReceipt,
            verifyReviewerAgent: null,
          });
        }
      }
    }

    if (!isFreshCleanSession) {
      const nextCliSessionId =
        parseSafeNativeSessionId(completion.nativeSessionId) ??
        (recoveredFromStaleSession ? null : (existingSession?.cliSessionId ?? null));

      const concurrentUnseen = this.loadMessagesAfter(rawChannel.id, maxInputMsgId).filter(
        (m) => createdMessageId === null || (m.id !== createdMessageId && m.id < createdMessageId),
      );
      const nextLastSeenMsgId =
        concurrentUnseen.length === 0
          ? (createdMessageId ?? maxInputMsgId)
          : Math.max(maxInputMsgId, concurrentUnseen[0]!.id - 1);

      this.roomAgentSessionsRepo.upsert({
        channelId: rawChannel.id,
        rosterAgentId: agent.id,
        cliSessionId: nextCliSessionId,
        sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
        lastSeenMsgId: nextLastSeenMsgId,
        updatedAt: this.now(),
      });
    }
  }

  enqueueWakeup(input: EnqueueWakeupInput): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }

    const state = this.getOrCreateWakeupState(input.plannerChannelId);
    state.pendingTriggers.add(input.trigger);
    if (input.subtaskId !== undefined) {
      state.pendingSubtaskIds.add(input.subtaskId);
    }
    if (input.note !== undefined && input.note.trim().length > 0) {
      state.pendingNotes.push(input.note.trim());
    }
    if (input.skillIds !== undefined) {
      for (const skillId of input.skillIds) {
        state.pendingSkillIds.add(skillId);
      }
    }
    if (input.planId !== undefined) {
      state.pendingPlanId = input.planId;
    }
    if (input.plannerAgentIdOverride !== undefined) {
      state.plannerAgentIdOverride = input.plannerAgentIdOverride;
    }
    if (input.modelOverride !== undefined) {
      state.modelOverride = input.modelOverride;
    }
    if (input.effortOverride !== undefined) {
      state.effortOverride = input.effortOverride;
    }
    if (input.trigger === 'user_message' && input.orchestratorReadOnly !== true) {
      state.orchestratorReadOnly = false;
      state.lastOrchestratorReadOnly = false;
      state.routingGroup = null;
      state.lastRoutingGroup = null;
      state.routingReceipt = null;
      state.verifyReviewerAgent = null;
      state.pendingDeliveryVerifyReviewer = null;
    }
    if (input.orchestratorReadOnly !== undefined) {
      state.orchestratorReadOnly = input.orchestratorReadOnly;
      state.lastOrchestratorReadOnly = input.orchestratorReadOnly;
    }
    if (input.routingGroup !== undefined) {
      state.routingGroup = input.routingGroup;
      state.lastRoutingGroup = input.routingGroup;
    }
    if (input.routingReceipt !== undefined) {
      state.routingReceipt = input.routingReceipt;
    }
    if (input.verifyReviewerAgent !== undefined) {
      state.verifyReviewerAgent = input.verifyReviewerAgent;
      state.pendingDeliveryVerifyReviewer = input.verifyReviewerAgent;
    }

    // If a turn is currently running, buffer into pending* and let finally() flush next turn.
    if (state.inFlightPromise !== null) {
      return;
    }

    this.armWakeupTimer(input.plannerChannelId, state, input.immediate === true ? 0 : this.wakeupDebounceMs);
  }

  private armWakeupTimer(
    plannerChannelId: string,
    state: WakeupChannelState,
    delayMs: number,
  ): void {
    if (state.debounceTimer !== null) {
      if (delayMs === 0) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      } else {
        return;
      }
    }

    const myGen = state.generation;
    state.debounceTimer = setTimeout(() => {
      state.debounceTimer = null;
      if (this.disposed || !this.isStoreOpen() || state.generation !== myGen) {
        return;
      }
      this.startPlannerTurn(plannerChannelId, state, myGen);
    }, delayMs);
    state.debounceTimer.unref?.();
  }

  private startPlannerTurn(
    plannerChannelId: string,
    state: WakeupChannelState,
    myGen: number,
  ): void {
    if (
      this.disposed ||
      !this.isStoreOpen() ||
      state.inFlightPromise !== null ||
      state.pendingTriggers.size === 0
    ) {
      return;
    }

    const triggers = [...state.pendingTriggers];
    const subtaskIds = [...state.pendingSubtaskIds];
    const notes = [...state.pendingNotes];
    const skillIds = [...state.pendingSkillIds];
    const hintedPlanId = state.pendingPlanId;
    const plannerAgentIdOverride = state.plannerAgentIdOverride;
    const modelOverride = state.modelOverride;
    const effortOverride = state.effortOverride;
    const orchestratorReadOnly = state.orchestratorReadOnly || state.lastOrchestratorReadOnly;
    const routingGroup = state.routingGroup ?? state.lastRoutingGroup;
    const routingReceipt = state.routingReceipt;
    const verifyReviewerAgent = state.verifyReviewerAgent;
    state.pendingTriggers.clear();
    state.pendingSubtaskIds.clear();
    state.pendingNotes.length = 0;
    state.pendingSkillIds.clear();
    state.pendingPlanId = null;
    state.plannerAgentIdOverride = null;
    state.modelOverride = undefined;
    state.effortOverride = undefined;
    state.orchestratorReadOnly = false;
    state.routingGroup = null;
    state.routingReceipt = null;
    state.verifyReviewerAgent = null;

    const controller = new AbortController();
    state.activeAbortController = controller;

    let p: Promise<void>;
    p = this.executePlannerWakeup({
      plannerChannelId,
      triggers,
      subtaskIds,
      notes,
      skillIds,
      hintedPlanId,
      plannerAgentIdOverride,
      modelOverride,
      effortOverride,
      orchestratorReadOnly,
      routingGroup,
      routingReceipt,
      verifyReviewerAgent,
      state,
      myGen,
      controller,
    })
      .catch(() => {
        // Keep wakeup failures isolated from crashing daemon process.
      })
      .finally(() => {
        if (state.inFlightPromise === p) {
          state.inFlightPromise = null;
        }
        if (state.activeAbortController === controller) {
          state.activeAbortController = null;
        }
        state.activeRunId = null;

        if (!this.disposed && this.isStoreOpen() && state.generation === myGen) {
          if (state.pendingDirectTurns.length > 0) {
            this.startDirectSpecialistTurn(plannerChannelId, state, myGen);
          } else if (state.pendingTriggers.size > 0) {
            this.armWakeupTimer(plannerChannelId, state, this.wakeupDebounceMs);
          } else {
            this.notifyChannelTurnIdleIfReady(plannerChannelId);
          }
        }
      });

    state.inFlightPromise = p;
  }

  private loadMessagesAfter(channelId: string, afterMsgId: number): Message[] {
    const all: Message[] = [];
    let cursor = afterMsgId;
    for (;;) {
      const page = this.messagesRepo.listAfterId(channelId, cursor, 500, { fields: 'content_only' });
      if (page.length === 0) {
        break;
      }
      all.push(...page);
      if (page.length < 500) {
        break;
      }
      cursor = page[page.length - 1]!.id;
    }
    return all;
  }

  private buildPlannerWakeupPrompt(input: {
    readonly channel: PlannerChannel;
    readonly plan: ExecutionPlan | null;
    readonly subtasks: readonly Subtask[];
    readonly triggers: readonly PlannerWakeupTrigger[];
    readonly changedSubtaskIds: readonly string[];
    readonly notes: readonly string[];
    readonly unseenMessages: readonly Message[];
    readonly agentNamesById: ReadonlyMap<string, string>;
    readonly hasPlannerMcp?: boolean;
    readonly effectiveCwd?: string | null;
    readonly orchestratorReadOnly?: boolean;
    readonly routingGroup?: TaskRoutingGroup | null;
    readonly rosterAgents?: readonly RosterAgent[];
  }): string {
    const lines: string[] = [
      `[Planner Wakeup] Triggers: ${input.triggers.join(', ')}`,
      `Channel: "${input.channel.title}" (${input.channel.id})`,
    ];
    if (input.effectiveCwd !== undefined && input.effectiveCwd !== null) {
      lines.push(`Working Directory: ${input.effectiveCwd}`);
    }

    if (input.plan !== null) {
      const counts = new Map<SubtaskStatus, number>();
      for (const st of input.subtasks) {
        counts.set(st.status, (counts.get(st.status) ?? 0) + 1);
      }
      const countsSummary = [...counts.entries()]
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      lines.push(
        `Active Plan: "${input.plan.title}" (${input.plan.id}) | status=${input.plan.status}${countsSummary.length > 0 ? ` | subtasks: ${countsSummary}` : ''}`,
      );
      if (input.plan.integrationWorktreePath !== null) {
        lines.push(`Integration Worktree: ${input.plan.integrationWorktreePath}`);
      }

      const changedSet = new Set(input.changedSubtaskIds);
      const changedSubtasks = input.subtasks.filter(
        (s) =>
          changedSet.has(s.id) ||
          s.status === 'awaiting_review' ||
          s.status === 'merge_conflict' ||
          s.status === 'failed' ||
          s.status === 'rate_limited',
      );
      if (changedSubtasks.length > 0) {
        lines.push('', '### Subtask Attention Delta');
        for (const st of changedSubtasks) {
          const runs = this.subtaskRunsRepo.listBySubtask(st.id);
          const latestRun = runs[runs.length - 1] ?? null;
          const parts = [`- [${st.status}] ${st.id} ("${st.title}")`];
          if (latestRun?.verifyExitCode !== null && latestRun?.verifyExitCode !== undefined) {
            parts.push(`verifyExitCode=${latestRun.verifyExitCode}`);
          }
          if (latestRun && latestRun.outOfScopePaths.length > 0) {
            parts.push(`outOfScope=[${latestRun.outOfScopePaths.join(', ')}]`);
          }
          if (st.latestSummary !== null && st.latestSummary.trim().length > 0) {
            const firstLine = st.latestSummary.trim().split(/\r?\n/)[0]!.slice(0, 180);
            parts.push(`summary="${firstLine}"`);
          }
          lines.push(parts.join(' | '));
        }
      }
    } else {
      lines.push('Active Plan: none');
    }

    if (input.orchestratorReadOnly === true && input.hasPlannerMcp !== false) {
      const specialists = (input.rosterAgents ?? []).filter((a) => a.enabled && !a.canDelegate);
      if (specialists.length > 0) {
        lines.push('', '### Available Team Specialists');
        for (const sp of specialists) {
          const perm =
            (sp.permissionMode ?? 'workspace_write') === 'readonly_review'
              ? 'readonly_review'
              : 'workspace_write';
          const modelLabel = sp.model ? `${sp.adapterId}/${sp.model}` : sp.adapterId;
          const when = sp.specialtySummary.trim() || sp.displayName;
          lines.push(
            `- \`${sp.id}\` | ${sp.monogram ?? 'SP'} ${sp.displayName} | ${modelLabel} | ${perm} | whenToUse: ${when}`,
          );
        }
      }

      if (input.routingGroup !== undefined && input.routingGroup !== null) {
        const activeRules = input.routingGroup.rules
          .filter((r) => r.enabled)
          .sort((a, b) => a.priority - b.priority);
        if (activeRules.length > 0) {
          lines.push('', `### Active Task Routing Group ("${input.routingGroup.name}")`);
          activeRules.forEach((rule, idx) => {
            const targets = rule.targetRoleIds
              .map((id) => input.agentNamesById.get(id) ?? id)
              .join(' -> ');
            const reviewer = rule.verifyReviewerRoleId
              ? ` | post-verify=${input.agentNamesById.get(rule.verifyReviewerRoleId) ?? rule.verifyReviewerRoleId}`
              : '';
            lines.push(`- #${idx + 1} "${rule.name}": targets=[${targets}] | mode=${rule.executionMode}${reviewer}`);
          });
        }
      }
    }

    if (input.notes.length > 0) {
      lines.push('', '### Wakeup Notes');
      for (const note of input.notes) {
        lines.push(`- ${note}`);
      }
    }

    if (input.unseenMessages.length > 0) {
      lines.push('', '### Unseen Channel Messages');
      lines.push(buildDeltaTranscript(input.unseenMessages, input.agentNamesById));
    }

    lines.push(
      '',
      '### Instructions',
      input.orchestratorReadOnly === true && input.hasPlannerMcp !== false
        ? 'You are the Main Planner running in STRICT READ-ONLY ORCHESTRATION MODE (`readOnly: true`). You may inspect code with read-only tools (Read/Grep/Glob), and you MUST NOT edit or write files directly. Break down multi-module work and delegate every implementation or review task to the matching specialist above via Planner MCP tools (`delegate_subtask` with non-overlapping `allowPaths` for parallel lightweight tasks—use `isolationPreference: "local"` for small scoped changes when a separate integration branch is unnecessary—or `propose_plan` for structured multi-step DAGs; use `inspect_subtask`, `review_subtask`, `submit_final_delivery` to complete delivery).'
        : input.hasPlannerMcp !== false
          ? 'Handle reads, edits, and commands directly in the working directory (`cwd`) as your primary workflow. For multi-specialty parallel work or structured DAG execution, you may optionally use Planner MCP tools (`list_roster_agents`, `delegate_subtask`, `propose_plan`, `update_plan_dag`, `inspect_subtask`, `review_subtask`, `submit_final_delivery`).'
          : 'Handle reads, edits, and commands directly in the working directory (`cwd`) and reply concisely with your findings or completed changes.',
    );

    return lines.join('\n');
  }

  private async executePlannerRun(input: {
    readonly channel: PlannerChannel;
    readonly workspace: Workspace;
    readonly plannerAgent: RosterAgent;
    readonly plan: ExecutionPlan | null;
    readonly sessionId: SafeSessionId;
    readonly prompt: string;
    readonly images?: readonly DriverImageAttachment[];
    readonly skillIds: readonly string[];
    readonly resumeNativeSessionId: string | undefined;
    readonly effectiveCwd: string | undefined;
    readonly isolationMode: IsolationMode;
    readonly worktreePath: string | null;
    readonly worktreeSnapshotId: string | null;
    readonly hasPlannerMcp: boolean;
    readonly orchestratorReadOnly?: boolean;
    readonly applyChannelOverrides?: boolean;
    readonly modelOverride?: string | null | undefined;
    readonly effortOverride?: ReasoningEffort | null | undefined;
    readonly state: WakeupChannelState;
    readonly abortSignal: AbortSignal;
  }): Promise<{ completion: DriverRunCompletion | null; runId: string | null; error: string | null }> {
    const cwd = input.effectiveCwd;
    const workspaceBound = cwd !== undefined;
    const effectiveReadOnly = input.orchestratorReadOnly === true;
    const allowChannelOverrides = input.applyChannelOverrides !== false;
    const effectiveModel =
      input.modelOverride ??
      (allowChannelOverrides ? input.channel.sessionModelOverride : null) ??
      input.plannerAgent.model ??
      undefined;
    const effectiveEffort =
      input.effortOverride ??
      (allowChannelOverrides ? input.channel.sessionEffortOverride : null) ??
      input.plannerAgent.reasoningEffort ??
      undefined;

    let runId: string;
    try {
      const created = await this.driverRunService.create(
        {
          workspaceId: input.channel.workspaceId,
          channelId: input.channel.id,
          rosterAgentId: input.plannerAgent.id,
          adapterId: input.plannerAgent.adapterId,
          sessionId: input.sessionId,
          prompt: input.prompt,
          ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
          ...(input.resumeNativeSessionId !== undefined
            ? { resumeNativeSessionId: input.resumeNativeSessionId }
            : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          readOnly: effectiveReadOnly,
          workspaceBound,
          ...(!workspaceBound ? { disableAllTools: true } : {}),
        },
        {
          ...(input.hasPlannerMcp ? { mcpSessionRole: 'planner' as const } : {}),
          allowWholeWorkspace: !effectiveReadOnly,
          isolationMode: input.isolationMode,
          roleCode: input.plannerAgent.monogram ?? null,
          planId: input.plan?.id ?? null,
          worktreeSnapshotId: input.worktreeSnapshotId,
          ...(input.worktreeSnapshotId !== null ? { snapshotId: input.worktreeSnapshotId } : {}),
          worktreePath: input.worktreePath,
          ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
          ...(input.images !== undefined && input.images.length > 0 ? { images: input.images } : {}),
        },
      );
      runId = created.runId;
      input.state.activeRunId = runId;
    } catch (err) {
      return {
        completion: null,
        runId: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let onAbort: (() => void) | undefined;
    if (input.abortSignal.aborted) {
      void this.driverRunService.abort(runId).catch(() => {
        // Ignore abort errors when planner run already settled.
      });
    } else {
      onAbort = () => {
        void this.driverRunService.abort(runId).catch(() => {
          // Ignore abort errors when planner run already settled.
        });
      };
      input.abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const completion = await this.driverRunService.waitForRun(runId);
      return { completion, runId, error: null };
    } catch (err) {
      return {
        completion: null,
        runId,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      input.state.activeRunId = null;
      if (onAbort !== undefined) {
        input.abortSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async executePlannerWakeup(input: {
    readonly plannerChannelId: string;
    readonly triggers: readonly PlannerWakeupTrigger[];
    readonly subtaskIds: readonly string[];
    readonly notes: readonly string[];
    readonly skillIds: readonly string[];
    readonly hintedPlanId: string | null;
    readonly plannerAgentIdOverride?: string | null;
    readonly modelOverride?: string | null | undefined;
    readonly effortOverride?: ReasoningEffort | null | undefined;
    readonly orchestratorReadOnly?: boolean;
    readonly routingGroup?: TaskRoutingGroup | null;
    readonly routingReceipt?: TaskRoutingReceipt | null;
    readonly verifyReviewerAgent?: RosterAgent | null;
    readonly state: WakeupChannelState;
    readonly myGen: number;
    readonly controller: AbortController;
  }): Promise<void> {
    const isCancelled = (): boolean =>
      this.disposed ||
      !this.isStoreOpen() ||
      input.myGen !== input.state.generation ||
      input.controller.signal.aborted;

    if (isCancelled()) {
      return;
    }

    const rawChannel = this.channelsRepo.findById(input.plannerChannelId);
    if (rawChannel === null || rawChannel.type !== 'planner') {
      return;
    }
    const workspace = this.workspacesRepo.findById(rawChannel.workspaceId);
    if (workspace === null) {
      return;
    }

    const planId = rawChannel.activePlanId ?? input.hintedPlanId;
    const plan = planId !== null ? this.executionPlansRepo.findById(planId) : null;
    const effectiveAgentId =
      input.plannerAgentIdOverride ??
      rawChannel.defaultRoleId ??
      rawChannel.plannerAgentId ??
      plan?.plannerAgentId ??
      null;
    if (effectiveAgentId === null) {
      return;
    }

    const basePlannerAgent = this.rosterAgentsRepo.findById(effectiveAgentId);
    if (basePlannerAgent === null || !basePlannerAgent.enabled) {
      return;
    }
    const applyPlannerChannelOverrides =
      input.routingReceipt === undefined ||
      input.routingReceipt === null ||
      rawChannel.defaultRoleId !== null;
    const adapterOverride = applyPlannerChannelOverrides ? rawChannel.sessionAdapterOverride : null;
    const plannerAgent: RosterAgent =
      adapterOverride == null || adapterOverride === basePlannerAgent.adapterId
        ? basePlannerAgent
        : {
            ...basePlannerAgent,
            adapterId: adapterOverride,
            model: null,
            reasoningEffort: null,
          };
    if (workspace.repoPath === null) {
      // No-repo (virtual) workspaces cannot mount Planner MCP / DAG execution tools.
      // Short-circuit before any CLI run or plan creation and leave a product-level notice.
      const latestMessage = this.messagesRepo.listRecent(rawChannel.id, 1)[0] ?? null;
      if (latestMessage?.metadata.noticeCode === PLANNER_NO_REPO_NOTICE_CODE) {
        return;
      }
      const notice = this.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'system',
        senderAgentId: null,
        content: PLANNER_NO_REPO_NOTICE_CONTENT,
        metadata: {
          adapterId: plannerAgent.adapterId,
          noticeCode: PLANNER_NO_REPO_NOTICE_CODE,
        },
        createdAt: this.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: rawChannel.workspaceId,
        channel_id: rawChannel.id,
        created_at: notice.createdAt,
        payload: { message: notice },
      });
      return;
    }

    const hasPlannerMcp =
      this.isPlannerCompatibleAdapter(plannerAgent.adapterId) && plannerAgent.canDelegate;

    const effectiveModel =
      input.modelOverride ??
      (applyPlannerChannelOverrides ? rawChannel.sessionModelOverride : null) ??
      plannerAgent.model ??
      undefined;
    const effectiveEffort =
      input.effortOverride ??
      (applyPlannerChannelOverrides ? rawChannel.sessionEffortOverride : null) ??
      plannerAgent.reasoningEffort ??
      undefined;

    const publishPlannerFailure = (detail: string, runId: string | null): void => {
      if (isCancelled() || !this.isStoreOpen()) {
        return;
      }
      const latestChannel = this.channelsRepo.findById(rawChannel.id);
      if (latestChannel === null || latestChannel.type !== 'planner') {
        return;
      }
      const currentPlanId = latestChannel.activePlanId ?? plan?.id ?? null;
      const cleanDetail = detail.trim().length > 0 ? detail.trim() : 'Planner run did not complete.';
      const metadata: MessageMetadata = {
        adapterId: plannerAgent.adapterId,
        ...(runId !== null ? { runId } : {}),
        ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(currentPlanId !== null ? { planId: currentPlanId } : {}),
      };
      const sysMessage = this.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'system',
        senderAgentId: null,
        content: `[system] Planner (${plannerAgent.displayName} / ${plannerAgent.adapterId}) failed: ${cleanDetail}`,
        metadata,
        createdAt: this.now(),
      });
      this.safePublish({
        event_type: 'message.created',
        workspace_id: rawChannel.workspaceId,
        channel_id: rawChannel.id,
        ...(runId !== null ? { run_id: runId } : {}),
        payload: { message: sysMessage },
      });
    };

    const useWorktree =
      rawChannel.isolationMode === 'worktree' &&
      workspace.kind === 'git' &&
      workspace.repoPath !== null;
    let effectiveCwd: string | undefined = workspace.repoPath ?? undefined;
    let effectiveIsolationMode: IsolationMode = 'local';
    let effectiveWorktreePath: string | null = null;
    let directWorktreeSnapshotId: string | null = null;

    if (useWorktree) {
      try {
        const wt = await this.worktreeManager.ensureDirectChannelWorktree({
          workspaceId: workspace.id,
          workspace,
          channelId: rawChannel.id,
          worktreeInclude: workspace.worktreeInclude,
        });
        if (isCancelled()) {
          return;
        }
        effectiveCwd = wt.worktreePath;
        effectiveIsolationMode = 'worktree';
        effectiveWorktreePath = wt.worktreePath;
        if (this.worktreeSnapshotService !== undefined) {
          const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
            workspaceId: workspace.id,
            channelId: rawChannel.id,
            worktreePath: wt.worktreePath,
            baseCommit: wt.baseCommit,
            headCommit: wt.baseCommit,
            branchName: `refs/delegate/channels/${rawChannel.id}`,
            state: 'active',
          });
          directWorktreeSnapshotId = snap.id;
          if (wt.created) {
            await this.worktreeSnapshotService.enforceRollingRetentionLimit(
              workspace.id,
              DEFAULT_WORKTREE_MAX_SLOTS,
              {
                repoPath: workspace.repoPath,
                protectedSnapshotIds: new Set([snap.id]),
              },
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        publishPlannerFailure(`Failed to prepare direct channel worktree: ${msg}`, null);
        return;
      }
    }

    const primaryTrigger = input.triggers[0]!;
    const summaryText =
      input.notes.length > 0
        ? input.notes.join(' | ').slice(0, 400)
        : `Triggers: ${input.triggers.join(', ')}`;

    this.safePublish({
      event_type: 'plan.planner_wakeup',
      workspace_id: rawChannel.workspaceId,
      channel_id: rawChannel.id,
      payload: {
        workspaceId: rawChannel.workspaceId,
        plannerChannelId: rawChannel.id,
        planId: plan?.id ?? null,
        trigger: primaryTrigger,
        ...(input.subtaskIds.length === 1 ? { subtaskId: input.subtaskIds[0]! } : {}),
        summary: summaryText,
      },
    });

    const sessionId = buildPlannerSessionId(rawChannel.id, plannerAgent.id, adapterOverride);
    const storedSession = this.roomAgentSessionsRepo.find(rawChannel.id, plannerAgent.id);
    const defaultSandboxPath = resolveSandboxDir(this.statePaths, sessionId);
    // Switching engines starts a distinct native session while retaining AD's own transcript.
    // A stored session for another adapter must never be resumed into the newly selected CLI.
    const existingSession =
      adapterOverride != null && storedSession?.sandboxPath !== defaultSandboxPath
        ? null
        : storedSession;
    const knownSandboxPath = existingSession?.sandboxPath ?? defaultSandboxPath;
    const hadPriorSession =
      Boolean(existingSession?.cliSessionId) ||
      hasPiSessionFile(knownSandboxPath, this.statePaths.sandboxesDir);

    const lastSeenMsgId = existingSession?.lastSeenMsgId ?? 0;
    const unseenMessages = this.loadMessagesAfter(rawChannel.id, lastSeenMsgId);
    let maxInputMsgId =
      unseenMessages.length > 0 ? unseenMessages[unseenMessages.length - 1]!.id : lastSeenMsgId;
    const promptMessages = hadPriorSession
      ? unseenMessages.filter(
          (m) => !(m.senderType === 'agent' && m.senderAgentId === plannerAgent.id),
        )
      : unseenMessages;

    const subtasks = plan !== null ? this.subtasksRepo.listByPlan(plan.id) : [];
    const allRosterAgents = this.rosterAgentsRepo.list();
    const agentNamesById = new Map(allRosterAgents.map((a) => [a.id, a.displayName]));
    const effectiveOrchestratorReadOnly =
      input.orchestratorReadOnly === true ||
      (plannerAgent.permissionMode ?? 'workspace_write') === 'readonly_review';
    const firstUserMsg = promptMessages.find((m) => m.senderType === 'user');
    if (firstUserMsg !== undefined) {
      input.state.pendingDeliveryUserRequest = firstUserMsg.content;
    }

    const prompt = this.buildPlannerWakeupPrompt({
      channel: rawChannel,
      plan,
      subtasks,
      triggers: input.triggers,
      changedSubtaskIds: input.subtaskIds,
      notes: input.notes,
      unseenMessages: promptMessages,
      agentNamesById,
      hasPlannerMcp,
      effectiveCwd: effectiveCwd ?? null,
      orchestratorReadOnly: effectiveOrchestratorReadOnly,
      routingGroup: input.routingGroup ?? null,
      rosterAgents: allRosterAgents,
    });

    let recoveredFromStaleSession = false;
    const plannerTurnImages = this.resolveTurnImages(rawChannel.id, promptMessages);
    let attempt = await this.executePlannerRun({
      channel: rawChannel,
      workspace,
      plannerAgent,
      plan,
      sessionId,
      prompt,
      ...(plannerTurnImages.length > 0 ? { images: plannerTurnImages } : {}),
      skillIds: input.skillIds,
      resumeNativeSessionId: existingSession?.cliSessionId ?? undefined,
      effectiveCwd,
      isolationMode: effectiveIsolationMode,
      worktreePath: effectiveWorktreePath,
      worktreeSnapshotId: directWorktreeSnapshotId,
      hasPlannerMcp,
      orchestratorReadOnly: effectiveOrchestratorReadOnly,
      applyChannelOverrides: applyPlannerChannelOverrides,
      modelOverride: input.modelOverride,
      effortOverride: input.effortOverride,
      state: input.state,
      abortSignal: input.controller.signal,
    });

    const persistAbortedPlannerSession = (completion: DriverRunCompletion | null): void => {
      if (this.disposed || !this.isStoreOpen() || completion === null) {
        return;
      }
      const abortedNativeId = parseSafeNativeSessionId(completion.nativeSessionId);
      if (abortedNativeId !== null || existingSession !== null) {
        this.roomAgentSessionsRepo.upsert({
          channelId: rawChannel.id,
          rosterAgentId: plannerAgent.id,
          cliSessionId: abortedNativeId ?? existingSession?.cliSessionId ?? null,
          sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
          lastSeenMsgId: existingSession?.lastSeenMsgId ?? 0,
          updatedAt: this.now(),
        });
      }
    };

    if (isCancelled()) {
      persistAbortedPlannerSession(attempt.completion);
      return;
    }
    if (attempt.completion === null) {
      publishPlannerFailure(attempt.error ?? 'Failed to start Planner CLI run.', attempt.runId);
      return;
    }

    if (
      hadPriorSession &&
      attempt.completion.status === 'failed' &&
      attempt.completion.failureReason === 'error' &&
      !isPolicyFailureCompletion(attempt.completion) &&
      !isCancelled()
    ) {
      this.roomAgentSessionsRepo.clearCliSession(rawChannel.id, plannerAgent.id, {
        resetLastSeen: true,
      });
      await this.driverRunService.disposeSession(sessionId);
      if (existingSession?.sandboxPath) {
        safeUnlinkPiSessionFile(existingSession.sandboxPath, this.statePaths.sandboxesDir);
      }
      safeUnlinkPiSessionFile(defaultSandboxPath, this.statePaths.sandboxesDir);

      if (isCancelled()) {
        return;
      }

      recoveredFromStaleSession = true;
      const fullMessages = this.loadMessagesAfter(rawChannel.id, 0);
      maxInputMsgId = fullMessages.length > 0 ? fullMessages[fullMessages.length - 1]!.id : 0;
      const freshPlan = plan !== null ? this.executionPlansRepo.findById(plan.id) : null;
      const freshSubtasks = freshPlan !== null ? this.subtasksRepo.listByPlan(freshPlan.id) : [];
      const fullPrompt = this.buildPlannerWakeupPrompt({
        channel: rawChannel,
        plan: freshPlan,
        subtasks: freshSubtasks,
        triggers: input.triggers,
        changedSubtaskIds: input.subtaskIds,
        notes: input.notes,
        unseenMessages: fullMessages,
        agentNamesById,
        hasPlannerMcp,
        effectiveCwd: effectiveCwd ?? null,
        orchestratorReadOnly: effectiveOrchestratorReadOnly,
        routingGroup: input.routingGroup ?? null,
        rosterAgents: allRosterAgents,
      });

      const fullPlannerImages = this.resolveTurnImages(rawChannel.id, fullMessages);
      attempt = await this.executePlannerRun({
        channel: rawChannel,
        workspace,
        plannerAgent,
        plan: freshPlan,
        sessionId,
        prompt: fullPrompt,
        ...(fullPlannerImages.length > 0 ? { images: fullPlannerImages } : {}),
        skillIds: input.skillIds,
        resumeNativeSessionId: undefined,
        effectiveCwd,
        isolationMode: effectiveIsolationMode,
        worktreePath: effectiveWorktreePath,
        worktreeSnapshotId: directWorktreeSnapshotId,
        hasPlannerMcp,
        orchestratorReadOnly: effectiveOrchestratorReadOnly,
        applyChannelOverrides: applyPlannerChannelOverrides,
        modelOverride: input.modelOverride,
        effortOverride: input.effortOverride,
        state: input.state,
        abortSignal: input.controller.signal,
      });

      if (isCancelled()) {
        persistAbortedPlannerSession(attempt.completion);
        return;
      }
      if (attempt.completion === null) {
        publishPlannerFailure(attempt.error ?? 'Failed to restart Planner CLI run.', attempt.runId);
        return;
      }
    }

    const completion = attempt.completion;
    if (completion.status !== 'completed') {
      if (completion.failureReason === 'rate_limited') {
        this.recordRateLimitedRole(plannerAgent.id);
      }
      if (completion.status === 'aborted' || completion.status === 'stopped') {
        persistAbortedPlannerSession(completion);
      }
      if (!isCancelled()) {
        const reason =
          completion.error ??
          (completion.status === 'timed_out'
            ? 'Planner turn timed out.'
            : completion.status === 'aborted'
              ? 'Planner turn was aborted.'
              : `Planner exited with status "${completion.status}".`);
        publishPlannerFailure(reason, completion.runId);
      }
      return;
    }

    const trimmedText = completion.text.trim();
    const traceRepoPath = effectiveCwd ?? workspace.repoPath ?? null;
    const workTraceSteps = extractWorkTraceSteps(completion.events, traceRepoPath);
    const { timeline, durationMs } = extractTurnTimeline(completion.events, {
      repoPath: traceRepoPath,
    });
    let createdMessageId: number | null = null;
    if (trimmedText.length > 0 || timeline.length > 0 || workTraceSteps.length > 0) {
      const latestChannel = this.channelsRepo.findById(rawChannel.id);
      const currentPlanId =
        latestChannel?.type === 'planner' ? (latestChannel.activePlanId ?? plan?.id) : plan?.id;
      const thinking = extractThinkingText(completion.events);
      const inspectedFiles = extractInspectedFiles(completion.events, traceRepoPath);
      const roleCode = plannerAgent.monogram?.trim() ? plannerAgent.monogram.trim() : null;
      let changedFiles: readonly MessageChangedFileRef[] = [];
      if (this.getLastTurnChangedFiles !== undefined && workspace.kind !== 'virtual') {
        try {
          changedFiles = await this.getLastTurnChangedFiles({
            workspaceId: rawChannel.workspaceId,
            channelId: rawChannel.id,
            runId: completion.runId,
            roleCode,
          });
        } catch {
          changedFiles = [];
        }
      } else if (workspace.kind !== 'virtual') {
        changedFiles = extractFallbackChangedFilesFromEvents(
          completion.events,
          traceRepoPath,
          roleCode,
        );
      }
      const isToolOnly = trimmedText.length === 0;
      const toolCallCount =
        timeline.filter((item) => item.kind === 'tool_call').length || workTraceSteps.length;
      const finalContent = isToolOnly ? TOOL_ONLY_TURN_CONTENT(toolCallCount) : trimmedText;
      const resolvedModelMeta = effectiveModel ?? plannerAgent.model ?? undefined;
      const legacyBase: MessageMetadata = {
        runId: completion.runId,
        adapterId: completion.adapterId,
        ...(resolvedModelMeta !== undefined ? { model: resolvedModelMeta } : {}),
        ...(effectiveEffort !== undefined ? { effort: effectiveEffort } : {}),
        ...(currentPlanId !== null && currentPlanId !== undefined ? { planId: currentPlanId } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(workTraceSteps.length > 0 ? { workTraceSteps } : {}),
        ...(inspectedFiles.length > 0 ? { inspectedFiles } : {}),
        ...(changedFiles.length > 0 ? { changedFiles: [...changedFiles] } : {}),
        ...(isToolOnly ? { toolOnlyTurn: true } : {}),
        ...(input.routingReceipt !== undefined && input.routingReceipt !== null
          ? { routingReceipt: input.routingReceipt }
          : {}),
      };
      const metadata = safeBuildTurnMessageMetadata(
        legacyBase,
        {
          ...(timeline.length > 0 ? { timeline } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
        (warn) => {
          process.stderr.write(`[dag-orchestrator] timeline metadata fallback: ${warn}\n`);
        },
      );
      const agentMessage = this.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'agent',
        senderAgentId: plannerAgent.id,
        content: finalContent,
        metadata,
        createdAt: this.now(),
      });
      createdMessageId = agentMessage.id;
      this.safePublish({
        event_type: 'message.created',
        workspace_id: rawChannel.workspaceId,
        channel_id: rawChannel.id,
        run_id: completion.runId,
        created_at: agentMessage.createdAt,
        payload: { message: agentMessage },
      });
      this.maybeAutoTitleChannel(rawChannel.id);
    }

    const nextCliSessionId =
      parseSafeNativeSessionId(completion.nativeSessionId) ??
      (recoveredFromStaleSession ? null : (existingSession?.cliSessionId ?? null));

    const concurrentUnseen = this.loadMessagesAfter(rawChannel.id, maxInputMsgId).filter(
      (m) => createdMessageId === null || (m.id !== createdMessageId && m.id < createdMessageId),
    );
    const nextLastSeenMsgId =
      concurrentUnseen.length === 0
        ? (createdMessageId ?? maxInputMsgId)
        : Math.max(maxInputMsgId, concurrentUnseen[0]!.id - 1);

    this.roomAgentSessionsRepo.upsert({
      channelId: rawChannel.id,
      rosterAgentId: plannerAgent.id,
      cliSessionId: nextCliSessionId,
      sandboxPath: existingSession?.sandboxPath ?? defaultSandboxPath,
      lastSeenMsgId: nextLastSeenMsgId,
      updatedAt: this.now(),
    });

    // Deterministic Tier-1 completion for local/folder plans (no Git integration branch to merge):
    // once the orchestrator finishes its summary turn without scheduling a retry, transition ALL
    // finished concurrent local Tier-1 plans in this channel to terminal.
    const channelPlansAfter = this.executionPlansRepo.listByChannel(rawChannel.id);
    const localRunningTier1Plans = channelPlansAfter.filter(
      (p) =>
        isTier1ExecutionPlan(p) &&
        p.status === 'running' &&
        p.integrationWorktreePath === null,
    );
    let completedAnyTier1Plan = false;
    for (const freshPlan of localRunningTier1Plans) {
      const freshSubtasks = this.subtasksRepo.listByPlan(freshPlan.id);
      const hasPendingOrRunning = freshSubtasks.some(
        (st) =>
          this.isSubtaskActive(st.id) ||
          st.status === 'pending' ||
          st.status === 'ready' ||
          st.status === 'running' ||
          st.status === 'changes_requested',
      );
      if (!hasPendingOrRunning && freshSubtasks.length > 0) {
        completedAnyTier1Plan = true;
        const allSucceeded = freshSubtasks.every(
          (st) => st.status === 'awaiting_review' || st.status === 'merged',
        );
        const finishTs = this.now();
        const terminalStatus: ExecutionPlan['status'] = allSucceeded ? 'merged' : 'failed';
        const { updatedPlan, updatedSubtasks, updatedChannel } = this.store.withTransaction(() => {
          const changedSubs: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
          if (allSucceeded) {
            for (const st of freshSubtasks) {
              if (st.status === 'awaiting_review') {
                const mergedSt = this.subtasksRepo.update(st.id, {
                  status: 'merged',
                  updatedAt: finishTs,
                });
                if (mergedSt !== null) {
                  changedSubs.push({ previousStatus: st.status, subtask: mergedSt });
                }
              }
            }
          }
          const nextPlan =
            this.executionPlansRepo.update(freshPlan.id, {
              status: terminalStatus,
              ...(allSucceeded ? { mergedAt: finishTs } : {}),
              ...(trimmedText.length > 0 ? { deliverySummary: trimmedText } : {}),
              updatedAt: finishTs,
            }) ?? freshPlan;
          const ch = this.channelsRepo.findById(freshPlan.plannerChannelId);
          const nextCh =
            ch !== null && ch.type === 'planner' && ch.activePlanId === freshPlan.id
              ? this.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: finishTs })
              : null;
          return { updatedPlan: nextPlan, updatedSubtasks: changedSubs, updatedChannel: nextCh };
        });

        for (const item of updatedSubtasks) {
          this.safePublish({
            event_type: 'subtask.status_changed',
            workspace_id: updatedPlan.workspaceId,
            channel_id: updatedPlan.plannerChannelId,
            payload: {
              planId: updatedPlan.id,
              subtask: item.subtask,
              previousStatus: item.previousStatus,
            },
          });
        }
        this.safePublish({
          event_type: 'plan.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          created_at: finishTs,
          payload: {
            planId: updatedPlan.id,
            workspaceId: updatedPlan.workspaceId,
            plannerChannelId: updatedPlan.plannerChannelId,
            previousStatus: freshPlan.status,
            status: updatedPlan.status,
          },
        });
        if (updatedChannel !== null) {
          this.safePublish({
            event_type: 'channel.updated',
            workspace_id: updatedChannel.workspaceId,
            channel_id: updatedChannel.id,
            created_at: finishTs,
            payload: { channel: updatedChannel },
          });
        }
      }
    }

    // Maker-Checker post-delivery verification for orchestrated multi-subtask work
    // (covers local Tier-1 auto-completion, worktree Tier-1 submit_final_delivery, and Tier-2 propose_plan DAGs)
    const pendingReviewer = input.state.pendingDeliveryVerifyReviewer;
    if (pendingReviewer !== null && pendingReviewer.id !== plannerAgent.id) {
      const latestChannelAfterVerify = this.channelsRepo.findById(rawChannel.id);
      const activePlanIdNow =
        latestChannelAfterVerify?.type === 'planner'
          ? latestChannelAfterVerify.activePlanId
          : null;
      const latestChannelPlans = this.executionPlansRepo.listByChannel(rawChannel.id);
      const readyToMergePlan =
        latestChannelPlans.find(
          (p) =>
            p.status === 'ready_to_merge' &&
            ((activePlanIdNow !== null && p.id === activePlanIdNow) ||
              (plan !== null && p.id === plan.id)),
        ) ?? null;
      const deliveredForVerification = completedAnyTier1Plan || readyToMergePlan !== null;
      const stillActiveChannelPlans = latestChannelPlans.some(
        (p) =>
          p.status !== 'ready_to_merge' &&
          isPlanNonTerminalActiveStatus(p.status) &&
          this.subtasksRepo
            .listByPlan(p.id)
            .some(
              (st) =>
                this.isSubtaskActive(st.id) ||
                st.status === 'pending' ||
                st.status === 'ready' ||
                st.status === 'running',
            ),
      );
      if (deliveredForVerification && !stillActiveChannelPlans) {
        input.state.pendingDeliveryVerifyReviewer = null;
        const freshReviewer = this.rosterAgentsRepo.findById(pendingReviewer.id);
        if (freshReviewer !== null && freshReviewer.enabled) {
          const deliveryScopeNote =
            readyToMergePlan !== null
              ? `计划「${readyToMergePlan.title}」（${readyToMergePlan.id}）已提交最终交付（status: ready_to_merge），请审查集成工作树中的全部改动。`
              : `主规划器「${plannerAgent.displayName}」与专职子任务已完成多模块协作，请以强制只读视角独立审查全部交付变更。`;
          const verifyPrompt = [
            '[Maker-Checker 独立只读代码审核（跨模块编排汇总复核）]',
            deliveryScopeNote,
            '',
            '### 原始需求',
            (input.state.pendingDeliveryUserRequest ?? '（见最新变更）').slice(0, 2000),
            '',
            '### 主规划器汇总说明',
            (trimmedText || readyToMergePlan?.deliverySummary || '（已完成全部委派子任务）').slice(
              0,
              3000,
            ),
            '',
            '### 审核要求',
            '你处于强制只读模式（严禁修改文件）。请按 Blocker / Major / Minor 指出真实问题与精确文件行号；若无阻塞缺陷请明确给出「审核通过」。',
          ].join('\n');
          const verifyReceipt = TaskRoutingReceiptSchema.parse({
            routingGroupId: input.routingGroup?.id ?? null,
            tier: 'L1',
            matchedRuleId: input.routingReceipt?.matchedRuleId ?? null,
            matchedRuleIndex: input.routingReceipt?.matchedRuleIndex ?? null,
            matchedRuleName: input.routingReceipt?.matchedRuleName ?? null,
            executionMode: 'direct_specialist',
            selectedRoleId: freshReviewer.id,
            selectedRoleName: freshReviewer.displayName,
            selectedRoleMonogram: freshReviewer.monogram ?? null,
            selectedAdapterId: freshReviewer.adapterId,
            selectedModel: freshReviewer.model ?? null,
            selectedEffort: freshReviewer.reasoningEffort ?? null,
            readOnly: true,
            usedFallbackFromRoleId: null,
            usedFallbackReason: null,
            verifyReviewerRoleId: null,
            verifyReviewerRoleName: null,
            isVerificationTurn: true,
            difficulty: 'hard',
            category: 'code_review',
            isCrossDomainMultiStep: false,
            reason: `独立只读代码审核（复核「${plannerAgent.displayName}」编排交付结果）`,
            latencyMs: 0,
          });
          this.safePublish({
            event_type: 'routing.decided',
            workspace_id: rawChannel.workspaceId,
            channel_id: rawChannel.id,
            payload: {
              workspaceId: rawChannel.workspaceId,
              channelId: rawChannel.id,
              messageId: createdMessageId,
              receipt: verifyReceipt,
            },
          });
          input.state.pendingDirectTurns.unshift({
            channel: rawChannel,
            agent: freshReviewer,
            readOnlyOverride: true,
            isVerificationTurn: true,
            freshCleanSession: true,
            overridePrompt: verifyPrompt,
            routingReceipt: verifyReceipt,
            verifyReviewerAgent: null,
            ...(readyToMergePlan?.integrationWorktreePath
              ? { cwdOverride: readyToMergePlan.integrationWorktreePath }
              : {}),
          });
        }
      }
    }
  }

  async startTier1Delegation(params: StartTier1DelegationInput): Promise<DelegateSubtaskOutput> {
    const { channel, workspace, plannerAgent, input } = params;
    if (workspace.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        `Workspace "${workspace.id}" has no directory path for subtask delegation.`,
      );
    }

    const planId = EntityIdSchema.parse(`plan_${this.idGenerator()}`);
    const subtaskId = EntityIdSchema.parse(`st_${this.idGenerator()}`);
    const timestamp = this.now();

    const assignee = this.rosterAgentsRepo.findById(input.assigneeRosterId);
    const isReadOnlyAssignee = (assignee?.permissionMode ?? 'workspace_write') === 'readonly_review';
    const isChannelWorktree =
      channel.isolationMode === 'worktree' &&
      workspace.kind === 'git' &&
      workspace.repoPath !== null;
    const useWorktree =
      !isChannelWorktree &&
      !isReadOnlyAssignee &&
      input.isolationPreference === 'worktree' &&
      workspace.kind === 'git' &&
      workspace.repoPath !== null;

    let channelWorktreePath: string | null = null;
    if (isChannelWorktree) {
      const channelWt = await this.worktreeManager.ensureDirectChannelWorktree({
        workspaceId: workspace.id,
        workspace,
        channelId: channel.id,
        worktreeInclude: workspace.worktreeInclude,
      });
      channelWorktreePath = channelWt.worktreePath;
      if (this.worktreeSnapshotService !== undefined) {
        const snap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
          workspaceId: workspace.id,
          channelId: channel.id,
          worktreePath: channelWt.worktreePath,
          baseCommit: channelWt.baseCommit,
          headCommit: channelWt.baseCommit,
          branchName: `refs/delegate/channels/${channel.id}`,
          state: 'active',
        });
        if (channelWt.created) {
          await this.worktreeSnapshotService.enforceRollingRetentionLimit(
            workspace.id,
            DEFAULT_WORKTREE_MAX_SLOTS,
            {
              repoPath: workspace.repoPath,
              protectedSnapshotIds: new Set([snap.id]),
            },
          );
        }
      }
    }

    let wt: Awaited<ReturnType<WorktreeManager['createIntegrationWorktree']>> | null = null;
    if (useWorktree) {
      const repoState = await this.worktreeManager.inspectRepoState(
        workspace.repoPath,
        workspace.defaultBranch ?? undefined,
      );
      const autoBaselineMode = repoState.changedFiles.length > 0 ? 'dirty_snapshot' : 'clean_head';
      wt = await this.worktreeManager.createIntegrationWorktree({
        planId,
        repoPath: workspace.repoPath,
        targetBranch: repoState.targetBranch,
        baselineMode: autoBaselineMode,
        worktreeInitHook: workspace.worktreeInitHook,
        worktreeInclude: workspace.worktreeInclude,
      });
    }

    const summaryText = input.parentContextSummary?.trim()
      ? `${TIER1_PLAN_SUMMARY_PREFIX}${input.parentContextSummary.trim()}`
      : `${TIER1_PLAN_SUMMARY_PREFIX}${input.title}`;

    let createdPlan: ExecutionPlan;
    let createdSubtask: Subtask;
    let updatedChannel: PlannerChannel | null = null;

    try {
      const tx = this.store.withTransaction(() => {
        const plan = this.executionPlansRepo.create({
          id: planId,
          workspaceId: channel.workspaceId,
          plannerChannelId: channel.id,
          requirementCardId: null,
          plannerAgentId: plannerAgent.id,
          title: input.title,
          summary: summaryText,
          status: 'running',
          targetBranch: wt?.targetBranch ?? null,
          baseRef: wt?.baseCommit ?? null,
          baselineMode: wt?.baselineMode ?? null,
          dirtySnapshotCommit: wt?.dirtySnapshotCommit ?? null,
          integrationBranch: wt?.integrationBranch ?? null,
          integrationWorktreePath: wt?.integrationWorktreePath ?? null,
          approvedAt: timestamp,
          createdAt: timestamp,
          updatedAt: timestamp,
        });

        const subtask = this.subtasksRepo.create({
          id: subtaskId,
          planId: plan.id,
          title: input.title,
          prompt: input.prompt,
          dependsOn: [],
          assigneeRosterId: input.assigneeRosterId,
          ephemeralSpec: null,
          allowPaths: [...input.allowPaths],
          verifyCommand: input.verifyCommand ?? null,
          optional: false,
          status: 'ready',
          createdAt: timestamp,
          updatedAt: timestamp,
        });

        const ch = this.channelsRepo.update(channel.id, {
          activePlanId: plan.id,
          updatedAt: timestamp,
        });

        return {
          plan,
          subtask,
          updatedChannel: ch !== null && ch.type === 'planner' ? ch : null,
        };
      });
      createdPlan = tx.plan;
      createdSubtask = tx.subtask;
      updatedChannel = tx.updatedChannel;
    } catch (err) {
      if (wt !== null) {
        await this.worktreeManager
          .cleanupPlanWorktrees({
            planId,
            repoPath: wt.repoPath,
            integrationWorktreePath: wt.integrationWorktreePath,
            integrationBranch: wt.integrationBranch,
          })
          .catch(() => {});
      }
      throw err;
    }

    if (wt !== null) {
      if (this.worktreeSnapshotService !== undefined) {
        const intSnap = this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
          workspaceId: createdPlan.workspaceId,
          planId: createdPlan.id,
          channelId: createdPlan.plannerChannelId,
          worktreePath: wt.integrationWorktreePath,
          baseCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
          headCommit: wt.dirtySnapshotCommit ?? wt.baseCommit,
          branchName: wt.integrationBranch,
          state: 'active',
        });
        await this.worktreeSnapshotService.enforceRollingRetentionLimit(
          createdPlan.workspaceId,
          DEFAULT_WORKTREE_MAX_SLOTS,
          {
            repoPath: workspace.repoPath,
            protectedSnapshotIds: new Set([intSnap.id]),
          },
        );
      }
      this.safePublish({
        event_type: 'worktree.integration_created',
        workspace_id: createdPlan.workspaceId,
        channel_id: createdPlan.plannerChannelId,
        created_at: wt.createdAt,
        payload: {
          integrationWorktree: {
            planId: createdPlan.id,
            workspaceId: createdPlan.workspaceId,
            repoPath: wt.repoPath,
            targetBranch: wt.targetBranch,
            baseRef: wt.baseCommit,
            baselineMode: wt.baselineMode,
            dirtySnapshotCommit: wt.dirtySnapshotCommit,
            branchName: wt.integrationBranch,
            worktreePath: wt.integrationWorktreePath,
            status: 'active',
            createdAt: wt.createdAt,
            cleanedAt: null,
          },
        },
      });
    }

    this.safePublish({
      event_type: 'plan.created',
      workspace_id: createdPlan.workspaceId,
      channel_id: createdPlan.plannerChannelId,
      created_at: createdPlan.createdAt,
      payload: {
        plan: createdPlan,
        subtasks: [createdSubtask],
      },
    });
    if (updatedChannel !== null) {
      this.safePublish({
        event_type: 'channel.updated',
        workspace_id: updatedChannel.workspaceId,
        channel_id: updatedChannel.id,
        created_at: timestamp,
        payload: { channel: updatedChannel },
      });
    }

    await this.scheduleReadySubtasks(createdPlan.id);

    const freshSubtask = this.subtasksRepo.findById(createdSubtask.id) ?? createdSubtask;
    const isolationUsed: IsolationMode = isChannelWorktree || useWorktree ? 'worktree' : 'local';

    return DelegateSubtaskOutputSchema.parse({
      delegationId: createdPlan.id,
      subtaskId: freshSubtask.id,
      status: freshSubtask.status,
      assigneeRosterId: input.assigneeRosterId,
      isolationUsed,
      summary: `Delegated "${input.title}" (${isolationUsed}) as subtask ${freshSubtask.id} in plan ${createdPlan.id}.`,
      worktreePath:
        freshSubtask.subtaskWorktreePath ??
        (isChannelWorktree ? channelWorktreePath : isolationUsed === 'local' ? workspace.repoPath : null),
    });
  }

  async cancelTier1Plan(planId: string, reason = 'Cancelled unfinished Tier-1 delegation'): Promise<void> {
    const plan = this.executionPlansRepo.findById(planId);
    if (plan === null || !isTier1ExecutionPlan(plan) || !isPlanNonTerminalActiveStatus(plan.status)) {
      return;
    }

    this.beginPlanCancellation(plan.id);
    try {
      await this.abortPlanExecutions(plan.id, 'cancel');
      const subtasks = this.subtasksRepo.listByPlan(plan.id);
      for (const st of subtasks) {
        await this.disposeSubtaskSession(st);
      }

      const workspace = this.workspacesRepo.findById(plan.workspaceId);
      let cleanedWorktreePaths: string[] = [];
      if (
        workspace !== null &&
        workspace.repoPath !== null &&
        (plan.integrationBranch !== null || plan.integrationWorktreePath !== null)
      ) {
        const cleanup = await this.worktreeManager.cleanupPlanWorktrees({
          planId: plan.id,
          repoPath: workspace.repoPath,
          integrationWorktreePath: plan.integrationWorktreePath,
          integrationBranch: plan.integrationBranch,
          subtaskWorktrees: subtasks
            .filter((s) => s.subtaskWorktreePath !== null && s.subtaskBranch !== null)
            .map((s) => ({
              subtaskWorktreePath: s.subtaskWorktreePath!,
              subtaskBranch: s.subtaskBranch!,
            })),
        });
        cleanedWorktreePaths = [...cleanup.cleanedWorktreePaths];
        if (this.worktreeSnapshotService !== undefined) {
          this.worktreeSnapshotService.markPlanWorktreesState(plan.workspaceId, plan.id, 'abandoned');
        }
      }

      const timestamp = this.now();
      const { updatedPlan, cancelledSubtasks, updatedChannel } = this.store.withTransaction(() => {
        const nextPlan =
          this.executionPlansRepo.update(plan.id, {
            status: 'cancelled',
            updatedAt: timestamp,
          }) ?? plan;

        const changed: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
        for (const st of this.subtasksRepo.listByPlan(plan.id)) {
          if (st.status !== 'merged' && st.status !== 'cancelled') {
            const updatedSt = this.subtasksRepo.update(st.id, {
              status: 'cancelled',
              updatedAt: timestamp,
            });
            if (updatedSt !== null) {
              changed.push({ previousStatus: st.status, subtask: updatedSt });
            }
          }
        }

        const ch = this.channelsRepo.findById(plan.plannerChannelId);
        const nextCh =
          ch !== null && ch.type === 'planner' && ch.activePlanId === plan.id
            ? this.channelsRepo.update(ch.id, { activePlanId: null, updatedAt: timestamp })
            : null;

        return { updatedPlan: nextPlan, cancelledSubtasks: changed, updatedChannel: nextCh };
      });

      for (const item of cancelledSubtasks) {
        this.safePublish({
          event_type: 'subtask.status_changed',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtask: item.subtask,
            previousStatus: item.previousStatus,
          },
        });
      }
      for (const cleanedPath of cleanedWorktreePaths) {
        this.safePublish({
          event_type: 'worktree.cleaned',
          workspace_id: updatedPlan.workspaceId,
          channel_id: updatedPlan.plannerChannelId,
          payload: {
            planId: updatedPlan.id,
            subtaskId: null,
            worktreePath: cleanedPath,
            branchName: null,
          },
        });
      }
      this.safePublish({
        event_type: 'plan.status_changed',
        workspace_id: updatedPlan.workspaceId,
        channel_id: updatedPlan.plannerChannelId,
        created_at: timestamp,
        payload: {
          planId: updatedPlan.id,
          workspaceId: updatedPlan.workspaceId,
          plannerChannelId: updatedPlan.plannerChannelId,
          previousStatus: plan.status,
          status: updatedPlan.status,
          reason,
        },
      });
      if (updatedChannel !== null) {
        this.safePublish({
          event_type: 'channel.updated',
          workspace_id: updatedChannel.workspaceId,
          channel_id: updatedChannel.id,
          created_at: timestamp,
          payload: { channel: updatedChannel },
        });
      }
    } finally {
      this.endPlanCancellation(plan.id);
    }
  }

  async abortPlannerChannel(
    plannerChannelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    const abortedRunIds: string[] = [];
    const state = this.wakeupStates.get(plannerChannelId);
    if (state !== undefined) {
      state.generation += 1;
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.pendingTriggers.clear();
      state.pendingSubtaskIds.clear();
      state.pendingNotes.length = 0;
      state.pendingSkillIds.clear();
      state.pendingPlanId = null;
      state.plannerAgentIdOverride = null;
      state.modelOverride = undefined;
      state.effortOverride = undefined;
      state.pendingDirectTurns.length = 0;

      state.activeAbortController?.abort(new Error('Planner channel aborted.'));
      if (state.activeRunId !== null) {
        const primaryRunId = state.activeRunId;
        try {
          const res = await this.driverRunService.abort(primaryRunId);
          if (res.aborted) {
            abortedRunIds.push(primaryRunId);
          }
        } catch {
          // Ignore abort errors when planner run already settled.
        }
      }
      if (state.inFlightPromise !== null) {
        await state.inFlightPromise.catch(() => {
          // Wakeup errors are already isolated inside startPlannerTurn.
        });
      }
    }

    if (opts?.includeSubtasks === true) {
      const planIds = new Set<string>();
      for (const plan of this.executionPlansRepo.listByChannel(plannerChannelId)) {
        if (isPlanNonTerminalActiveStatus(plan.status)) {
          planIds.add(plan.id);
        }
      }
      for (const exec of this.activeSubtasks.values()) {
        const plan = this.executionPlansRepo.findById(exec.planId);
        if (plan?.plannerChannelId === plannerChannelId) {
          planIds.add(plan.id);
        }
      }
      for (const starting of this.startingSubtasks.values()) {
        const plan = this.executionPlansRepo.findById(starting.planId);
        if (plan?.plannerChannelId === plannerChannelId) {
          planIds.add(plan.id);
        }
      }
      for (const exec of this.activeSubtasks.values()) {
        if (planIds.has(exec.planId) && exec.runId !== null) {
          abortedRunIds.push(exec.runId);
        }
      }
      for (const planId of planIds) {
        await this.abortPlanExecutions(planId, 'cancel');
      }
    }

    return [...new Set(abortedRunIds)];
  }

  async disposePlannerChannelSessions(channelId: string): Promise<void> {
    const sessions = this.roomAgentSessionsRepo.listByChannel(channelId);
    const agentIds = new Set(sessions.map((s) => s.rosterAgentId));
    const channel = this.channelsRepo.findById(channelId);
    if (channel?.type === 'planner') {
      if (channel.plannerAgentId !== null) {
        agentIds.add(channel.plannerAgentId);
      }
      if (channel.defaultRoleId !== null) {
        agentIds.add(channel.defaultRoleId);
      }
    }
    for (const agentId of agentIds) {
      for (const sessionId of buildChannelSessionIds(channelId, agentId)) {
        await this.driverRunService.disposeSession(sessionId);
        try {
          await this.mounter.disposeSandbox(sessionId);
        } catch {
          // Ignore already-absent sandbox.
        }
      }
    }
    if (channel !== null) {
      const workspace = this.workspacesRepo.findById(channel.workspaceId);
      const directRes = await this.worktreeManager
        .removeDirectChannelWorktree({
          workspaceId: channel.workspaceId,
          channelId: channel.id,
          workspace,
        })
        .catch(() => ({ cleanedWorktreePaths: [] as string[] }));
      if (this.worktreeSnapshotService !== undefined) {
        for (const cleanedPath of directRes.cleanedWorktreePaths) {
          this.worktreeSnapshotService.markWorktreeStateByPath(
            channel.workspaceId,
            cleanedPath,
            'abandoned',
          );
        }
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Subtask Log Reading (`getSubtaskLogs` & `inspect_subtask`)
  // ---------------------------------------------------------------------------

  private readLogLinesSafe(filePath: string): string[] {
    let realLogsDir: string;
    try {
      realLogsDir = fs.realpathSync(this.statePaths.logsDir);
    } catch {
      return [];
    }
    if (!isRegularNonSymlinkFile(filePath)) {
      return [];
    }
    let realFile: string;
    try {
      realFile = fs.realpathSync(filePath);
      assertPathContained(realLogsDir, realFile);
    } catch {
      return [];
    }
    try {
      const raw = fs.readFileSync(realFile, 'utf8');
      return raw.split(/\r?\n/).filter((line) => line.length > 0);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return [];
      }
      return [];
    }
  }

  readSubtaskRunLogEntries(
    run: SubtaskRun,
    tailLines: number,
  ): SubtaskLogEntry[] {
    const entries: Array<Omit<SubtaskLogEntry, 'seq'>> = [];
    const fallbackTs = run.finishedAt ?? run.startedAt;

    if (run.processRunId !== null) {
      const processRun = this.processRunsRepo?.findById(run.processRunId) ?? null;
      const defaultPaths = resolveRunLogPaths(this.statePaths, run.processRunId);
      const agentJsonlPath = processRun?.logPath ?? defaultPaths.agentJsonlPath;
      const stderrLogPath = processRun?.stderrPath ?? defaultPaths.stderrLogPath;

      for (const line of this.readLogLinesSafe(agentJsonlPath)) {
        let parsedEvent: CanonicalAgentEvent | undefined;
        try {
          const rawJson: unknown = JSON.parse(line);
          const check = CanonicalAgentEventSchema.safeParse(rawJson);
          if (check.success) {
            parsedEvent = check.data;
          }
        } catch {
          // Non-JSON stdout line; fall back to stdout entry.
        }
        if (parsedEvent !== undefined) {
          entries.push({
            ts: parsedEvent.timestamp,
            stream: 'canonical',
            text: line,
            event: parsedEvent,
          });
        } else {
          entries.push({
            ts: fallbackTs,
            stream: 'stdout',
            text: line,
          });
        }
      }

      for (const line of this.readLogLinesSafe(stderrLogPath)) {
        entries.push({
          ts: fallbackTs,
          stream: 'stderr',
          text: line,
        });
      }
    }

    if (run.verifyOutputTail !== null && run.verifyOutputTail.length > 0) {
      for (const line of run.verifyOutputTail.split(/\r?\n/)) {
        if (line.length > 0) {
          entries.push({
            ts: fallbackTs,
            stream: 'verify',
            text: line,
          });
        }
      }
    }

    const sliced = tailLines > 0 ? entries.slice(-tailLines) : [];
    return sliced.map((entry, idx) => ({
      seq: idx + 1,
      ts: entry.ts,
      stream: entry.stream,
      text: entry.text,
      ...(entry.event !== undefined ? { event: entry.event } : {}),
    }));
  }

  abortAll(): void {
    this.disposed = true;
    this.clearQuotaRescheduleTimer();

    for (const state of this.wakeupStates.values()) {
      state.generation += 1;
      if (state.debounceTimer !== null) {
        clearTimeout(state.debounceTimer);
        state.debounceTimer = null;
      }
      state.pendingTriggers.clear();
      state.pendingSubtaskIds.clear();
      state.pendingNotes.length = 0;
      state.pendingSkillIds.clear();
      state.pendingPlanId = null;
      state.plannerAgentIdOverride = null;
      state.modelOverride = undefined;
      state.effortOverride = undefined;
      state.pendingDirectTurns.length = 0;
      state.activeAbortController?.abort(new Error('DagOrchestrator disposed.'));
      if (state.activeRunId !== null) {
        void this.driverRunService.abort(state.activeRunId).catch(() => {
          // Ignore abort errors during orchestrator shutdown.
        });
      }
    }

    for (const starting of this.startingSubtasks.values()) {
      starting.aborted = true;
      starting.controlAction = 'cancel';
    }

    for (const exec of this.activeSubtasks.values()) {
      exec.controlAction = 'cancel';
      exec.abortController.abort(new Error('DagOrchestrator disposed.'));
      exec.verifyAbortController?.abort(new Error('DagOrchestrator disposed.'));
      if (exec.runId !== null) {
        void this.driverRunService.abort(exec.runId).catch(() => {
          // Ignore abort errors during orchestrator shutdown.
        });
      }
    }
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const promises: Promise<unknown>[] = [];
      for (const state of this.wakeupStates.values()) {
        if (state.inFlightPromise !== null) {
          promises.push(state.inFlightPromise);
        }
      }
      for (const starting of this.startingSubtasks.values()) {
        promises.push(starting.promise);
      }
      for (const exec of this.activeSubtasks.values()) {
        promises.push(exec.promise);
      }
      if (this.inflightCodexQuotaPromise !== null) {
        promises.push(this.inflightCodexQuotaPromise);
      }
      for (const lock of this.scheduleLocks.values()) {
        promises.push(lock);
      }
      for (const reschedule of this.pendingReschedules) {
        promises.push(reschedule);
      }
      if (promises.length === 0) {
        break;
      }
      await Promise.allSettled(promises);
    }
  }
}
