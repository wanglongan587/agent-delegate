import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  CanonicalAgentEventSchema,
  DEFAULT_DRIVER_CAPABILITIES,
  DEFAULT_TRUST_MODE,
  type DriverCapabilities,
  EntityIdSchema,
  type ExecutionPlan,
  type Message,
  type MessageMetadata,
  parseSafeNativeSessionId,
  type PlannerChannel,
  type PlannerWakeupTrigger,
  type QuotaSnapshot,
  type QuotaWindow,
  type RosterAgent,
  type SafeSessionId,
  SafeSessionIdSchema,
  type Subtask,
  type SubtaskLogEntry,
  type SubtaskRun,
  type SubtaskStatus,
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
import type { SkillsIndexRepository } from '../db/repositories/skills-index.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { SqliteStoreLike } from '../db/row-normalizer.js';
import type { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import type { DoctorService } from '../doctor/doctor-service.js';
import {
  buildDeltaTranscript,
  extractThinkingText,
  hasPiSessionFile,
  isPolicyFailureCompletion,
  safeUnlinkPiSessionFile,
} from '../group/delta-envelope.js';
import type { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import type { DriverRunCompletion, DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import type { WorktreeManager } from './worktree-manager.js';

export const DEFAULT_GLOBAL_MAX_PARALLEL = 4;
export const DEFAULT_WAKEUP_DEBOUNCE_MS = 200;
export const DEFAULT_QUOTA_CACHE_TTL_MS = 20_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const MAX_VERIFY_CAPTURE_BYTES = 64 * 1024;
const VERIFY_OUTPUT_TAIL_CHARS = 8192;
const MAX_SUBTASK_SUMMARY_CHARS = 2000;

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
}

export interface EnqueueWakeupInput {
  readonly plannerChannelId: string;
  readonly trigger: PlannerWakeupTrigger;
  readonly planId?: string | null;
  readonly subtaskId?: string;
  readonly note?: string;
  readonly skillIds?: readonly string[];
  readonly immediate?: boolean;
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

export function buildPlannerSessionId(plannerChannelId: string, plannerAgentId: string): SafeSessionId {
  const validChannelId = EntityIdSchema.parse(plannerChannelId);
  const validAgentId = EntityIdSchema.parse(plannerAgentId);
  return buildBoundedSessionId('pln', [validChannelId, validAgentId]);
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

  private readonly activeSubtasks = new Map<string, ActiveSubtaskExecution>();
  private readonly startingSubtasks = new Map<string, StartingSubtaskExecution>();
  private readonly wakeupStates = new Map<string, WakeupChannelState>();
  private readonly scheduleLocks = new Map<string, Promise<void>>();
  private readonly pendingReschedules = new Set<Promise<void>>();
  private readonly cancellingPlans = new Set<string>();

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
      if (plan.integrationWorktreePath === null || plan.integrationBranch === null) {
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
        : '- No allowPaths restriction is set; keep all edits confined to this subtask worktree.',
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
      plan.integrationWorktreePath === null ||
      plan.integrationBranch === null ||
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

    const hasExistingWorktree =
      currentSubtask.subtaskWorktreePath !== null &&
      currentSubtask.subtaskBranch !== null &&
      currentSubtask.baseCommit !== null &&
      fs.existsSync(currentSubtask.subtaskWorktreePath);

    if (!hasExistingWorktree) {
      try {
        const wt = await this.worktreeManager.createSubtaskWorktree({
          planId: plan.id,
          subtaskId: currentSubtask.id,
          repoPath: workspace.repoPath,
          integrationWorktreePath: plan.integrationWorktreePath,
          integrationBranch: plan.integrationBranch,
          worktreeInitHook: workspace.worktreeInitHook,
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
              integrationBranch: plan.integrationBranch,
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

    const runPromise = this.runSubtaskLifecycle(plan, runningSubtask, subtaskRun, exec, model)
      .catch(() => {
        // Isolate background subtask execution errors from crashing the daemon.
      })
      .finally(() => {
        if (this.activeSubtasks.get(currentSubtask.id) === exec) {
          this.activeSubtasks.delete(currentSubtask.id);
        }
        this.scheduleAsyncReschedule();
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
  ): Promise<void> {
    const worktreePath = subtask.subtaskWorktreePath!;
    const baseCommit = subtask.baseCommit!;
    const prompt = this.buildSubtaskExecutorPrompt(subtask);
    const isEphemeral = subtask.ephemeralSpec !== null;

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
          cwd: worktreePath,
          workspaceBound: true,
          readOnly: false,
          allowPaths: subtask.allowPaths,
          trustMode: isEphemeral
            ? (this.workspacesRepo.findById(plan.workspaceId)?.defaultTrustMode ?? DEFAULT_TRUST_MODE)
            : undefined,
          ...(subtask.cliSessionId !== null ? { resumeNativeSessionId: subtask.cliSessionId } : {}),
        },
        {
          mcpSessionRole: 'executor',
          subtaskId: subtask.id,
          allowWholeWorkspace: subtask.allowPaths.length === 0,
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
          const check = await this.worktreeManager.verifySubtaskAllowPaths({
            subtaskWorktreePath: worktreePath,
            baseCommit,
            allowPaths: subtask.allowPaths,
            ...(plan.integrationBranch !== null ? { integrationBranch: plan.integrationBranch } : {}),
            planId: plan.id,
            subtaskId: subtask.id,
          });
          outOfScopePaths = [...check.outOfScopePaths];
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
        worktreePath,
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
      const allowResult = await this.worktreeManager.verifySubtaskAllowPaths({
        subtaskWorktreePath: worktreePath,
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
        ...(effectiveBaseCommit !== baseCommit ? { baseCommit: effectiveBaseCommit } : {}),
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
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        resolve({ exitCode: 1, outputTail: msg });
        return;
      }

      let settled = false;
      let timedOut = false;
      let aborted = false;

      const killChild = (): void => {
        if (child.pid === undefined) {
          return;
        }
        if (process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGKILL');
            return;
          } catch {
            // Process group may already have exited; fall back to direct child kill.
          }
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
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const tail = formatVerifyTail([...stdoutChunks, ...stderrChunks]);
        resolve({ exitCode, outputTail: tail });
      };

      const onAbort = (): void => {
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

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, this.verifyTimeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => appendBoundedBuffer(stdoutChunks, totalBytes, chunk));
      child.stderr?.on('data', (chunk: Buffer) => appendBoundedBuffer(stderrChunks, totalBytes, chunk));

      child.on('error', (err) => {
        appendBoundedBuffer(stderrChunks, totalBytes, Buffer.from(err.message, 'utf8'));
        finish(1);
      });

      child.on('close', (code) => {
        if (aborted || timedOut) {
          finish(code ?? -1);
          return;
        }
        finish(code ?? 1);
      });
    });
  }

  async disposeSubtaskSession(
    subtask: Pick<Subtask, 'planId' | 'id' | 'assigneeRosterId' | 'ephemeralSpec'>,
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
      };
      this.wakeupStates.set(plannerChannelId, state);
    }
    return state;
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

    // If a Planner turn is currently running, buffer into pending* and let finally() flush next turn.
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
    state.pendingTriggers.clear();
    state.pendingSubtaskIds.clear();
    state.pendingNotes.length = 0;
    state.pendingSkillIds.clear();
    state.pendingPlanId = null;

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

        if (
          !this.disposed &&
          this.isStoreOpen() &&
          state.generation === myGen &&
          state.pendingTriggers.size > 0
        ) {
          this.armWakeupTimer(plannerChannelId, state, this.wakeupDebounceMs);
        }
      });

    state.inFlightPromise = p;
  }

  private loadMessagesAfter(channelId: string, afterMsgId: number): Message[] {
    const all: Message[] = [];
    let cursor = afterMsgId;
    for (;;) {
      const page = this.messagesRepo.listAfterId(channelId, cursor, 500);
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
  }): string {
    const lines: string[] = [
      `[Planner Wakeup] Triggers: ${input.triggers.join(', ')}`,
      `Channel: "${input.channel.title}" (${input.channel.id})`,
    ];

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
      'Use the Planner MCP tools (`list_roster_agents`, `propose_plan`, `update_plan_dag`, `inspect_subtask`, `review_subtask`, `submit_final_delivery`) to manage the DAG. Call `inspect_subtask` to read diffs/logs before reviewing.',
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
    readonly skillIds: readonly string[];
    readonly resumeNativeSessionId: string | undefined;
    readonly state: WakeupChannelState;
    readonly abortSignal: AbortSignal;
  }): Promise<{ completion: DriverRunCompletion | null; runId: string | null; error: string | null }> {
    const cwd = input.workspace.repoPath ?? undefined;
    const workspaceBound = input.workspace.repoPath !== null;

    let runId: string;
    try {
      const created = await this.driverRunService.create(
        {
          workspaceId: input.channel.workspaceId,
          channelId: input.channel.id,
          rosterAgentId: input.plannerAgent.id,
          sessionId: input.sessionId,
          prompt: input.prompt,
          ...(input.skillIds.length > 0 ? { skillIds: input.skillIds } : {}),
          ...(input.resumeNativeSessionId !== undefined
            ? { resumeNativeSessionId: input.resumeNativeSessionId }
            : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          readOnly: true,
          workspaceBound,
        },
        {
          mcpSessionRole: 'planner',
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
    const effectiveAgentId = rawChannel.plannerAgentId ?? plan?.plannerAgentId ?? null;
    if (effectiveAgentId === null) {
      return;
    }

    const plannerAgent = this.rosterAgentsRepo.findById(effectiveAgentId);
    if (plannerAgent === null || !plannerAgent.enabled) {
      return;
    }
    if (!this.isPlannerCompatibleAdapter(plannerAgent.adapterId)) {
      return;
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

    const sessionId = buildPlannerSessionId(rawChannel.id, plannerAgent.id);
    const existingSession = this.roomAgentSessionsRepo.find(rawChannel.id, plannerAgent.id);
    const defaultSandboxPath = resolveSandboxDir(this.statePaths, sessionId);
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
    const agentNamesById = new Map(this.rosterAgentsRepo.list().map((a) => [a.id, a.displayName]));

    const prompt = this.buildPlannerWakeupPrompt({
      channel: rawChannel,
      plan,
      subtasks,
      triggers: input.triggers,
      changedSubtaskIds: input.subtaskIds,
      notes: input.notes,
      unseenMessages: promptMessages,
      agentNamesById,
    });

    let recoveredFromStaleSession = false;
    let attempt = await this.executePlannerRun({
      channel: rawChannel,
      workspace,
      plannerAgent,
      plan,
      sessionId,
      prompt,
      skillIds: input.skillIds,
      resumeNativeSessionId: existingSession?.cliSessionId ?? undefined,
      state: input.state,
      abortSignal: input.controller.signal,
    });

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
        ...(plannerAgent.model !== null ? { model: plannerAgent.model } : {}),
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

    if (isCancelled()) {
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
      });

      attempt = await this.executePlannerRun({
        channel: rawChannel,
        workspace,
        plannerAgent,
        plan: freshPlan,
        sessionId,
        prompt: fullPrompt,
        skillIds: input.skillIds,
        resumeNativeSessionId: undefined,
        state: input.state,
        abortSignal: input.controller.signal,
      });

      if (isCancelled()) {
        return;
      }
      if (attempt.completion === null) {
        publishPlannerFailure(attempt.error ?? 'Failed to restart Planner CLI run.', attempt.runId);
        return;
      }
    }

    const completion = attempt.completion;
    if (completion.status !== 'completed') {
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
    let createdMessageId: number | null = null;
    if (trimmedText.length > 0) {
      const latestChannel = this.channelsRepo.findById(rawChannel.id);
      const currentPlanId =
        latestChannel?.type === 'planner' ? (latestChannel.activePlanId ?? plan?.id) : plan?.id;
      const thinking = extractThinkingText(completion.events);
      const metadata: MessageMetadata = {
        runId: completion.runId,
        adapterId: completion.adapterId,
        ...(plannerAgent.model !== null ? { model: plannerAgent.model } : {}),
        ...(currentPlanId !== null && currentPlanId !== undefined ? { planId: currentPlanId } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
      };
      const agentMessage = this.messagesRepo.create({
        channelId: rawChannel.id,
        senderType: 'agent',
        senderAgentId: plannerAgent.id,
        content: trimmedText,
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
  }

  async abortPlannerChannel(plannerChannelId: string): Promise<void> {
    const state = this.wakeupStates.get(plannerChannelId);
    if (state === undefined) {
      return;
    }
    state.generation += 1;
    if (state.debounceTimer !== null) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = null;
    }
    state.pendingTriggers.clear();
    state.pendingSubtaskIds.clear();
    state.pendingNotes.length = 0;
    state.pendingPlanId = null;

    state.activeAbortController?.abort(new Error('Planner channel aborted.'));
    if (state.activeRunId !== null) {
      await this.driverRunService.abort(state.activeRunId).catch(() => {
        // Ignore abort errors when planner run already settled.
      });
    }
    if (state.inFlightPromise !== null) {
      await state.inFlightPromise.catch(() => {
        // Wakeup errors are already isolated inside startPlannerTurn.
      });
    }
  }

  async disposePlannerChannelSessions(channelId: string): Promise<void> {
    const sessions = this.roomAgentSessionsRepo.listByChannel(channelId);
    const agentIds = new Set(sessions.map((s) => s.rosterAgentId));
    const channel = this.channelsRepo.findById(channelId);
    if (channel?.type === 'planner' && channel.plannerAgentId !== null) {
      agentIds.add(channel.plannerAgentId);
    }
    for (const agentId of agentIds) {
      const sessionId = buildPlannerSessionId(channelId, agentId);
      await this.driverRunService.disposeSession(sessionId);
      try {
        await this.mounter.disposeSandbox(sessionId);
      } catch {
        // Ignore already-absent sandbox.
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
