import { recoverDelegations } from './delegation-recovery.js';
import { prepareLead, hasWorkers } from './lead-handoff.js';
import { activeCooldowns } from '../routing/delegation-policy.js';
import crypto from 'node:crypto';
import {
  type AdapterId,
  DEFAULT_DRIVER_CAPABILITIES,
  type DelegateSubtaskOutput,
  type DriverCapabilities,
  type MessageChangedFileRef,
  type QuotaSnapshot,
  type RosterAgent,
  type Subtask,
  type SubtaskLogEntry,
  type SubtaskRun,
  type SubtaskStatus,
} from '@agent-delegate/contracts';
import {
  computeQuotaRescheduleTargetMs,
  evaluateSubtaskConcurrencyAdmission,
} from './concurrency-admission.js';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import {
  computeReadySubtaskIds,
  selectSchedulableSubtasks,
} from '../../domain/plan/dag-reducer.js';
import {
  type StopWin32ProcessTreePort,
  unavailableAntigravityCompanionHandoff,
} from '../../ports/host-probe.js';
import { requireLocalFs } from '../../ports/local-fs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import type { PermissionRequestsRepositoryPort } from '../../ports/repositories.js';
import type { SubtaskRunLogPage } from '../../ports/worktree.js';
import {
  type ActiveSubtaskExecution,
  buildSubtaskSessionId,
  type DagOrchestratorContext,
  type DagOrchestratorOptions,
  DEFAULT_GLOBAL_MAX_PARALLEL,
  DEFAULT_QUOTA_CACHE_TTL_MS,
  DEFAULT_SUBTASK_RUN_TIMEOUT_MS,
  DEFAULT_VERIFY_TIMEOUT_MS,
  DEFAULT_WAKEUP_DEBOUNCE_MS,
  type DirectSpecialistTurnInput,
  type EnqueueWakeupInput,
  type StartingSubtaskExecution,
  type StartTier1DelegationInput,
} from './dag-orchestrator-types.js';
import { startSubtaskExecutionImpl } from './dag-subtask-executor.js';
import { cancelTier1PlanImpl, startTier1DelegationImpl } from './quick-delegation-runner.js';
import { WakeupChannelCoordinator } from './wakeup-channel-coordinator.js';

/**
 * Deterministic Reactive DAG Orchestrator (`ADR 0002`, `ADR 0004`):
 * - Global + per-adapter + `CodexQuotaClient` concurrency admission gates
 * - Topological subtask dispatch, worktree creation, `verifyCommand` (`-pgid` cleanup), & `allowPaths` checks
 * - 4-trigger debounced, serialized Planner wakeup loop with delta context & stale-session recovery
 * - Mid-flight pause/resume/cancel/steering and clean `abortAll()` + `whenIdle()` drain
 */
export class DagOrchestrator {
  private readonly opts: DagOrchestratorOptions;
  readonly globalMaxParallel: number;
  private readonly quotaCacheTtlMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly runTimeoutMs: number;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;
  private readonly stopWin32ProcessTreeFn: StopWin32ProcessTreePort | undefined;
  private readonly rateLimitCooldownMs: number;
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
  private readonly scheduleLocks = new Map<string, Promise<void>>();
  private readonly pendingReschedules = new Set<Promise<void>>();
  private readonly cancellingPlans = new Set<string>();
  private readonly rateLimitedRoleUntilMs = new Map<string, number>();

  private cachedCodexQuota: { snapshot: QuotaSnapshot | null; fetchedAtMs: number } | null = null;
  private inflightCodexQuotaPromise: Promise<QuotaSnapshot | null> | null = null;
  private quotaRescheduleTimer: NodeJS.Timeout | null = null;
  private quotaRescheduleTargetMs: number | null = null;
  private disposed = false;
  private readonly context: DagOrchestratorContext;
  private readonly wakeupCoordinator: WakeupChannelCoordinator;

  constructor(options: DagOrchestratorOptions) {
    this.opts = options;
    this.globalMaxParallel = Math.max(1, options.globalMaxParallel ?? DEFAULT_GLOBAL_MAX_PARALLEL);
    const wakeupDebounceMs = Math.max(0, options.wakeupDebounceMs ?? DEFAULT_WAKEUP_DEBOUNCE_MS);
    this.quotaCacheTtlMs = Math.max(0, options.quotaCacheTtlMs ?? DEFAULT_QUOTA_CACHE_TTL_MS);
    this.verifyTimeoutMs = Math.max(100, options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
    this.runTimeoutMs = Math.max(10, options.runTimeoutMs ?? DEFAULT_SUBTASK_RUN_TIMEOUT_MS);
    this.isStoreOpen = options.isStoreOpen ?? (() => options.store.isOpen);
    this.now = options.now ?? (() => new Date().toISOString());
    const idGenerator = options.idGenerator ?? (() => crypto.randomUUID());
    this.stopWin32ProcessTreeFn = options.stopWin32ProcessTreeFn;
    const antigravityCompanionHandoff =
      options.antigravityCompanionHandoff ?? unavailableAntigravityCompanionHandoff;
    this.rateLimitCooldownMs = Math.max(1000, options.rateLimitCooldownMs ?? 5 * 60_000);
    this.getLastTurnChangedFiles = options.getLastTurnChangedFiles;

    this.context = {
      ...options,
      requirementCardsRepo: options.requirementCardsRepo,
      processRunsRepo: options.processRunsRepo,
      permissionRequestsRepo: options.permissionRequestsRepo,
      worktreeSnapshotService: options.worktreeSnapshotService,
      channelAttachments: options.channelAttachments,
      localFs: requireLocalFs(options.localFs, 'DagOrchestrator'),
      runTimeoutMs: this.runTimeoutMs,
      activeSubtasks: this.activeSubtasks,
      cancellingPlans: this.cancellingPlans,
      isDisposed: () => this.disposed,
      isStoreOpen: this.isStoreOpen,
      now: this.now,
      idGenerator,
      antigravityCompanionHandoff,
      getLastTurnChangedFiles: () => this.getLastTurnChangedFiles,
      safePublish: (ev) => this.safePublish(ev),
      enqueueDirectSpecialistTurn: (req) => this.enqueueDirectSpecialistTurn(req),
      enqueueWakeup: (req) => this.enqueueWakeup(req),
      scheduleAsyncReschedule: () => this.scheduleAsyncReschedule(),
      scheduleReadySubtasks: (id) => this.scheduleReadySubtasks(id),
      notifyChannelTurnIdleIfReady: (id) => this.notifyChannelTurnIdleIfReady(id),
      invalidateCodexQuotaCache: () => this.invalidateCodexQuotaCache(),
      getRateLimitedRoleIds: () => this.getRateLimitedRoleIds(),
      recordRateLimitedRole: (roleId) => this.recordRateLimitedRole(roleId),
      isPlannerCompatibleAdapter: (adapterId) => this.isPlannerCompatibleAdapter(adapterId),
      isSubtaskActive: (subtaskId) => this.isSubtaskActive(subtaskId),
      runVerifyCommand: (cmd, cwd, signal, fuseOpts) =>
        this.runVerifyCommand(cmd, cwd, signal, fuseOpts),
      beginPlanCancellation: (id) => this.beginPlanCancellation(id),
      endPlanCancellation: (id) => this.endPlanCancellation(id),
      abortPlanExecutions: (id, mode) => this.abortPlanExecutions(id, mode),
      disposeSubtaskSession: (st) => this.disposeSubtaskSession(st),
    };
    this.wakeupCoordinator = new WakeupChannelCoordinator(
      this.context,
      this.startingSubtasks,
      wakeupDebounceMs,
    );
  }

  recordRateLimitedRole(roleId: string): void {
    this.rateLimitedRoleUntilMs.set(roleId, Date.now() + this.rateLimitCooldownMs);
  }

  getRateLimitedRoleIds(): ReadonlySet<string> {
    return activeCooldowns(this.rateLimitedRoleUntilMs, () => this.context.rosterAgentsRepo.list());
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
      this.opts.eventBus.publish(input);
    } catch {
      // EventBus or SQLite store may close concurrently during shutdown.
    }
  }

  getAdapterCapabilities(adapterId: AdapterId): DriverCapabilities {
    const report = this.opts.doctorService?.getCachedReport() ?? null;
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
    const doctorCodexQuota = () =>
      this.opts.doctorService?.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')
        ?.quota ?? null;
    if (
      !forceRefresh &&
      this.cachedCodexQuota !== null &&
      Date.now() - this.cachedCodexQuota.fetchedAtMs <= this.quotaCacheTtlMs
    ) {
      return this.cachedCodexQuota.snapshot;
    }

    if (this.opts.quotaClient !== undefined) {
      if (this.inflightCodexQuotaPromise !== null) {
        return this.inflightCodexQuotaPromise;
      }
      const p = this.opts.quotaClient
        .fetchQuota()
        .then((snapshot) => snapshot ?? doctorCodexQuota())
        .catch(() => doctorCodexQuota())
        .then((resolved) => {
          this.cachedCodexQuota = { snapshot: resolved, fetchedAtMs: Date.now() };
          return resolved;
        })
        .finally(() => {
          if (this.inflightCodexQuotaPromise === p) {
            this.inflightCodexQuotaPromise = null;
          }
        });
      this.inflightCodexQuotaPromise = p;
      return p;
    }

    const fromDoctor = doctorCodexQuota();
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
      const st = this.isStoreOpen() ? this.opts.subtasksRepo.findById(exec.subtaskId) : null;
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

  advanceReadySubtasks(planId: string): Subtask[] {
    if (this.disposed || !this.isStoreOpen()) {
      return [];
    }
    const plan = this.opts.executionPlansRepo.findById(planId);
    if (plan === null || plan.status !== 'running') {
      return [];
    }

    const transitioned: Array<{ previousStatus: SubtaskStatus; subtask: Subtask }> = [];
    this.opts.store.withTransaction(() => {
      const all = this.opts.subtasksRepo.listByPlan(planId);
      const readyIds = computeReadySubtaskIds(plan.status, all);
      if (readyIds.length === 0) {
        return;
      }
      const byId = new Map(all.map((s) => [s.id, s]));
      const ts = this.now();
      for (const readyId of readyIds) {
        const st = byId.get(readyId);
        if (st === undefined) {
          continue;
        }
        const updated = this.opts.subtasksRepo.update(st.id, { status: 'ready', updatedAt: ts });
        if (updated !== null) {
          transitioned.push({ previousStatus: st.status, subtask: updated });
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

  scheduleAsyncReschedule(): void {
    if (this.disposed || !this.isStoreOpen()) {
      return;
    }
    const p: Promise<void> = Promise.resolve()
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
    const targetMs = computeQuotaRescheduleTargetMs(snapshot, nowMs);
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
    const runningPlans = this.opts.workspacesRepo
      .list()
      .flatMap((ws) => this.opts.executionPlansRepo.listByWorkspace(ws.id))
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

  async scheduleReadySubtasks(planId: string): Promise<string[]> {
    if (this.disposed || !this.isStoreOpen() || this.cancellingPlans.has(planId)) {
      return [];
    }

    return this.withPlanScheduleLock(planId, async () => {
      if (this.disposed || !this.isStoreOpen() || this.cancellingPlans.has(planId)) {
        return [];
      }
      const plan = this.opts.executionPlansRepo.findById(planId);
      if (plan === null || plan.status !== 'running') {
        return [];
      }
      const channel = this.opts.channelsRepo.findById(plan.plannerChannelId);
      if (channel?.type === 'planner' && (channel.pendingLead || channel.recoveryHold)) return [];
      const workspace = this.opts.workspacesRepo.findById(plan.workspaceId);
      if (workspace === null || workspace.repoPath === null) {
        return [];
      }

      this.advanceReadySubtasks(plan.id);
      const subtasks = this.opts.subtasksRepo.listByPlan(plan.id);
      const candidates = selectSchedulableSubtasks(
        subtasks,
        new Set(this.activeSubtasks.keys()),
        new Set(this.startingSubtasks.keys()),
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
        const freshPlan = this.opts.executionPlansRepo.findById(plan.id);
        if (freshPlan === null || freshPlan.status !== 'running') {
          break;
        }

        const adapterId = this.resolveSubtaskAdapterId(candidate);
        const decision = evaluateSubtaskConcurrencyAdmission({
          adapterId,
          totalActiveCount: this.activeSubtasks.size + this.startingSubtasks.size,
          activeForAdapterCount: adapterId !== null ? this.countActiveForAdapter(adapterId) : 0,
          globalMaxParallel: this.globalMaxParallel,
          codexQuota,
        });

        if (decision.action === 'stop_global_cap') {
          break;
        }
        if (decision.action === 'skip_missing_adapter') {
          continue;
        }
        if (decision.action === 'skip_adapter_cap') {
          if (decision.blockedByCodexQuota) {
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
          adapterId: adapterId!,
          aborted: false,
          controlAction: null,
          promise: startupPromise,
          resolve: resolveStartup,
        };
        this.startingSubtasks.set(candidate.id, startEntry);
        try {
          const started = await startSubtaskExecutionImpl(
            this.context,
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
          this.wakeupCoordinator.checkHandoff(plan.plannerChannelId);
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
    if (subtask.ephemeralSpec !== null) return subtask.ephemeralSpec.adapterId;
    if (subtask.assigneeRosterId !== null)
      return this.opts.rosterAgentsRepo.findById(subtask.assigneeRosterId)?.adapterId ?? null;
    return null;
  }

  private requireVerifyRunner() {
    if (this.opts.verifyCommandRunner === undefined) {
      throw new DaemonServiceError(500, 'VERIFY_RUNNER_MISSING', 'verifyCommandRunner missing.');
    }
    return this.opts.verifyCommandRunner;
  }

  async runVerifyCommand(
    command: string,
    cwd: string,
    signal?: AbortSignal,
    fuseOpts?: Parameters<DagOrchestratorContext['runVerifyCommand']>[3],
  ) {
    const { subtaskRunId, workspaceId, ...restFuse } = fuseOpts ?? {};
    return this.requireVerifyRunner().runVerifyCommandProcess({
      command,
      cwd,
      timeoutMs: this.verifyTimeoutMs,
      ...(subtaskRunId !== undefined ? { subtaskRunId, statePaths: this.opts.statePaths } : {}),
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(this.stopWin32ProcessTreeFn !== undefined
        ? { stopWin32ProcessTreeFn: this.stopWin32ProcessTreeFn }
        : {}),
      ...(signal !== undefined ? { signal } : {}),
      ...(fuseOpts !== undefined
        ? { preVerifyFuse: { worktreeManager: this.opts.worktreeManager, ...restFuse } }
        : {}),
    });
  }

  markSubtaskEscalated(subtaskId: string, reason: string): boolean {
    const exec = this.activeSubtasks.get(subtaskId);
    if (exec === undefined) return false;
    exec.escalatedImpediment = true;
    exec.escalatedReason = reason;
    return true;
  }

  getPermissionRequestsRepo(): PermissionRequestsRepositoryPort | undefined {
    type WithRepos = { repos?: { permissionRequests?: PermissionRequestsRepositoryPort } };
    return (
      this.opts.permissionRequestsRepo ?? (this.opts.store as WithRepos).repos?.permissionRequests
    );
  }

  async disposeSubtaskSession(
    subtask: Pick<Subtask, 'planId' | 'id' | 'assigneeRosterId' | 'ephemeralSpec'> & {
      readonly subtaskWorktreePath?: string | null;
    },
  ): Promise<void> {
    const sessionId = buildSubtaskSessionId(subtask);
    await this.opts.driverRunService.disposeSession(sessionId);
    try {
      await this.opts.mounter.disposeOverlay(sessionId);
    } catch {
      // Overlay may not exist or already removed.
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
        // Startup cleanup errors are handled inside startSubtaskExecutionImpl.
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
      await this.opts.driverRunService.abort(exec.runId).catch(() => {
        // Ignore abort errors when run already settled.
      });
    }
    await exec.promise.catch(() => {
      // Subtask lifecycle promise errors are handled inside runSubtaskLifecycleImpl.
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

  isChannelBusy(channelId: string): boolean {
    if (this.wakeupCoordinator.hasBusyTurnOrQueue(channelId)) {
      return true;
    }
    return this.isStoreOpen() && hasWorkers(this.context, this.startingSubtasks, channelId);
  }
  recoverDelegations(ids: Set<string>) {
    return recoverDelegations(this.context, ids);
  }
  prepareLead(
    channel: import('@agent-delegate/contracts').PlannerChannel,
    patch: import('@agent-delegate/contracts').UpdatePlannerChannelRequest,
  ) {
    return prepareLead(this.context, channel, patch, this.isChannelBusy(channel.id));
  }
  requestHandoff(channel: import('@agent-delegate/contracts').PlannerChannel) {
    this.wakeupCoordinator.requestHandoff(channel);
  }
  private notifyChannelTurnIdleIfReady(channelId: string): void {
    if (this.disposed || !this.isStoreOpen() || this.opts.onChannelTurnIdle === undefined) {
      return;
    }
    if (this.wakeupCoordinator.checkHandoff(channelId) || this.isChannelBusy(channelId)) {
      return;
    }
    void Promise.resolve(this.opts.onChannelTurnIdle(channelId)).catch(() => {
      // Keep queue drain failures isolated from orchestrator lifecycle.
    });
  }

  enqueueDirectSpecialistTurn(input: DirectSpecialistTurnInput): void {
    this.wakeupCoordinator.enqueueDirectSpecialistTurn(input);
  }

  enqueueWakeup(input: EnqueueWakeupInput): void {
    this.wakeupCoordinator.enqueueWakeup(input);
  }

  async startTier1Delegation(params: StartTier1DelegationInput): Promise<DelegateSubtaskOutput> {
    return startTier1DelegationImpl(this.context, params);
  }

  async cancelTier1Plan(
    planId: string,
    reason = 'Cancelled unfinished Tier-1 delegation',
  ): Promise<void> {
    return cancelTier1PlanImpl(this.context, planId, reason);
  }

  async abortPlannerChannel(
    plannerChannelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    return this.wakeupCoordinator.abortPlannerChannel(plannerChannelId, opts);
  }

  async disposePlannerChannelSessions(channelId: string): Promise<void> {
    return this.wakeupCoordinator.disposePlannerChannelSessions(channelId);
  }

  readSubtaskRunLogEntries(run: SubtaskRun, tailLines: number): SubtaskLogEntry[] {
    return this.readSubtaskRunLogPage(run, { tailLines }).entries;
  }

  readSubtaskRunLogPage(
    run: SubtaskRun,
    opts: { readonly tailLines: number; readonly offsetLines?: number },
  ): SubtaskRunLogPage {
    const runner = this.requireVerifyRunner();
    const base = {
      statePaths: this.opts.statePaths,
      processRunsRepo: this.opts.processRunsRepo,
      run,
      tailLines: opts.tailLines,
    };
    if (runner.readSubtaskRunLogPageFromDisk !== undefined) {
      return runner.readSubtaskRunLogPageFromDisk({
        ...base,
        ...(opts.offsetLines !== undefined ? { offsetLines: opts.offsetLines } : {}),
      });
    }
    const entries = runner.readSubtaskRunLogEntriesFromDisk(base);
    return { entries, logPath: null, totalLines: entries.length, hasMore: false };
  }

  abortAll(): void {
    this.disposed = true;
    this.clearQuotaRescheduleTimer();
    this.wakeupCoordinator.abortAll();
    for (const starting of this.startingSubtasks.values()) {
      starting.aborted = true;
      starting.controlAction = 'cancel';
    }
    for (const exec of this.activeSubtasks.values()) {
      exec.controlAction = 'cancel';
      exec.abortController.abort(new Error('DagOrchestrator disposed.'));
      exec.verifyAbortController?.abort(new Error('DagOrchestrator disposed.'));
      if (exec.runId !== null) void this.opts.driverRunService.abort(exec.runId).catch(() => {});
    }
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const promises: Promise<unknown>[] = [
        ...this.wakeupCoordinator.collectInFlightPromises(),
        ...[...this.startingSubtasks.values()].map((s) => s.promise),
        ...[...this.activeSubtasks.values()].map((e) => e.promise),
        ...(this.inflightCodexQuotaPromise !== null ? [this.inflightCodexQuotaPromise] : []),
        ...this.scheduleLocks.values(),
        ...this.pendingReschedules,
      ];
      if (promises.length === 0) break;
      await Promise.allSettled(promises);
    }
  }
}
