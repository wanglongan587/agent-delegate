import { randomUUID } from 'node:crypto';
import {
  type AbortDriverRunResponse,
  ADAPTER_IDS,
  type AdapterId,
  type CanonicalAgentEvent,
  type CreateDriverRunResponse,
  type DriverRunDetailResponse,
  type DriverRunStatus,
  EntityIdSchema,
  isTerminalDriverRunStatus,
  type PermissionDecision,
  type PermissionRequestRecord,
  type ProcessRunRecord,
  toPermissionRequestRecord,
} from '@agent-delegate/contracts';
import type { StatePaths } from '../../domain/paths/state-paths-policy.js';
import { buildProcessRunCandidateIds } from '../../domain/runs/run-policy.js';
import {
  reconstructRecoveredRunDetailFromHistory,
  selectMostRecentProcessRun,
} from '../../domain/runs/run-recovery.js';
import {
  type AgentDriverRegistryPort,
  type BrokerResolveResult,
  type DriverProcessSpawnInfo,
  type DriverTurnHandle,
  type DriverTurnResult,
  type PermissionBrokerPort,
  type PermissionListFilter,
  SteerFallbackError,
} from '../../ports/agent-driver.js';
import type {
  EventsLogRepositoryPort,
  ListEventsByRunIdResultPort,
  ProcessRunsRepositoryPort,
  RosterAgentsRepositoryPort,
  SkillsIndexRepositoryPort,
  WorkspacesRepositoryPort,
} from '../../ports/repositories.js';
import { type LocalFsPort, requireLocalFs } from '../../ports/local-fs.js';
import type { EventBusPort, McpSessionServerPort } from '../../ports/runtime.js';
import type { SessionOverlayPort } from '../../ports/workspace-vcs.js';
import type { WorktreeSlotIsolationPort } from '../../ports/worktree-isolation.js';
import { raceWithDeadline } from './run-cwd-and-skills.js';
import {
  awaitAndVerifyTurnResult,
  consumeRunEventStream,
  finalizeRunRecord,
  publishRunStatusEvent,
} from './run-turn-executor.js';
import {
  invokeDriverStartTurn,
  mountAndBuildRunRecord,
  validateAndPrepareRunSetup,
} from './run-turn-spawner.js';
import {
  ABORT_GRACE_MS,
  type ActiveChannelRunSummary,
  type AfterWritableTurnContext,
  type BeforeWritableTurnContext,
  DEFAULT_SESSION_TEARDOWN_GRACE_MS,
  type DriverRunCompletion,
  type DriverRunInternalOptions,
  type DriverRunRuntimeSummary,
  DriverRunServiceError,
  type DriverRunServiceOptions,
  type RunRecord,
  type SteerRunResult,
  toDetail,
} from './run-types.js';
import { SessionLifecycleRegistry } from './session-lifecycle-registry.js';
import { WorkspaceChangeNotifier } from './workspace-change-notifier.js';

export class DriverRunService {
  private readonly registry: AgentDriverRegistryPort;
  private readonly mounter: SessionOverlayPort;
  private readonly permissionBroker: PermissionBrokerPort;
  private readonly mcpServer: McpSessionServerPort;
  private readonly eventBus: EventBusPort;
  private readonly getBaseUrl: () => string;
  private readonly daemonToken: string;
  private readonly workspacesRepo: WorkspacesRepositoryPort | undefined;
  private readonly rosterAgentsRepo: RosterAgentsRepositoryPort | undefined;
  private readonly skillsIndexRepo: SkillsIndexRepositoryPort | undefined;
  private readonly processRunsRepo: ProcessRunsRepositoryPort | undefined;
  private readonly eventsLogRepo: EventsLogRepositoryPort | undefined;
  private readonly statePaths: StatePaths | undefined;
  private readonly localFs: LocalFsPort;
  private readonly worktreeSlotIsolation: WorktreeSlotIsolationPort | undefined;
  private readonly defaultCwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly userHomeDir: string | undefined;
  private readonly now: () => string;
  private readonly idGenerator: () => string;
  private readonly keepCompletedSessions: boolean;
  private readonly globalMaxParallel: number;
  private readonly abortGraceMs: number;
  private readonly sessionTeardownGraceMs: number;
  private readonly onDriverProcessSpawned:
    ((runId: string, info: DriverProcessSpawnInfo) => void) | undefined;
  private readonly onBeforeWritableTurn:
    ((context: BeforeWritableTurnContext) => Promise<void> | void) | undefined;
  private readonly onAfterWritableTurn:
    ((context: AfterWritableTurnContext) => Promise<void> | void) | undefined;

  private readonly runs = new Map<string, RunRecord>();
  private readonly recoveredRunDetails = new Map<string, DriverRunDetailResponse>();
  private readonly sessions: SessionLifecycleRegistry;
  private readonly workspaceChanges: WorkspaceChangeNotifier;
  private cumulativeInputTokens = 0;
  private cumulativeOutputTokens = 0;
  private cumulativeTurns = 0;
  private disposed = false;

  constructor(options: DriverRunServiceOptions) {
    this.registry = options.registry;
    this.mounter = options.mounter;
    this.permissionBroker = options.permissionBroker;
    this.mcpServer = options.mcpServer;
    this.eventBus = options.eventBus;
    this.getBaseUrl = options.getBaseUrl;
    this.daemonToken = options.daemonToken;
    this.workspacesRepo = options.workspacesRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.skillsIndexRepo = options.skillsIndexRepo;
    this.processRunsRepo = options.processRunsRepo;
    this.eventsLogRepo = options.eventsLogRepo;
    this.statePaths = options.statePaths;
    this.localFs = requireLocalFs(options.localFs, 'DriverRunService');
    this.worktreeSlotIsolation = options.worktreeSlotIsolation;
    this.defaultCwd = options.defaultCwd;
    this.env = options.env;
    this.userHomeDir = options.userHomeDir;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.keepCompletedSessions = options.keepCompletedSessions === true;
    this.globalMaxParallel =
      typeof options.globalMaxParallel === 'number' &&
      Number.isSafeInteger(options.globalMaxParallel) &&
      options.globalMaxParallel >= 1
        ? options.globalMaxParallel
        : 4;
    this.abortGraceMs =
      typeof options.abortGraceMs === 'number' &&
      Number.isFinite(options.abortGraceMs) &&
      options.abortGraceMs >= 0
        ? options.abortGraceMs
        : ABORT_GRACE_MS;
    this.sessionTeardownGraceMs =
      typeof options.sessionTeardownGraceMs === 'number' &&
      Number.isFinite(options.sessionTeardownGraceMs) &&
      options.sessionTeardownGraceMs >= 0
        ? options.sessionTeardownGraceMs
        : Math.min(DEFAULT_SESSION_TEARDOWN_GRACE_MS, this.abortGraceMs);
    this.onDriverProcessSpawned = options.onDriverProcessSpawned;
    this.onBeforeWritableTurn = options.onBeforeWritableTurn;
    this.onAfterWritableTurn = options.onAfterWritableTurn;
    this.sessions = new SessionLifecycleRegistry(this.runs, this.localFs);
    this.workspaceChanges = new WorkspaceChangeNotifier(
      this.eventBus,
      () => this.runs.values(),
      () => this.disposed,
      this.localFs,
    );
  }

  async create(
    rawRequest: unknown,
    internalOpts?: DriverRunInternalOptions,
  ): Promise<CreateDriverRunResponse> {
    if (this.disposed) {
      throw new DriverRunServiceError('INVALID_REQUEST', 'DriverRunService is disposed.');
    }
    const setup = validateAndPrepareRunSetup({
      rawRequest,
      internalOpts,
      registry: this.registry,
      workspacesRepo: this.workspacesRepo,
      rosterAgentsRepo: this.rosterAgentsRepo,
      statePaths: this.statePaths,
      localFs: this.localFs,
      defaultCwd: this.defaultCwd,
      idGenerator: this.idGenerator,
    });

    return this.sessions.withSessionSpawnLock(setup.sessionId, async () => {
      if (this.disposed) {
        throw new DriverRunServiceError('INVALID_REQUEST', 'DriverRunService is disposed.');
      }
      await this.waitForSessionTeardown(setup.sessionId);
      if (this.disposed) {
        throw new DriverRunServiceError('INVALID_REQUEST', 'DriverRunService is disposed.');
      }

      const mounted = await mountAndBuildRunRecord({
        setup,
        internalOpts,
        mounter: this.mounter,
        mcpServer: this.mcpServer,
        eventBus: this.eventBus,
        skillsIndexRepo: this.skillsIndexRepo,
        statePaths: this.statePaths,
        localFs: this.localFs,
        sessionTokens: this.sessions.sessionTokens,
        keepCompletedSessions: this.keepCompletedSessions,
        getBaseUrl: this.getBaseUrl,
        daemonToken: this.daemonToken,
        env: this.env,
        userHomeDir: this.userHomeDir,
        now: this.now,
        onBeforeWritableTurn: this.onBeforeWritableTurn,
      });
      const { record } = mounted;

      this.sessions.registerActiveRun(record, {
        workspaceBound: setup.workspaceBound,
        effectiveCwd: setup.effectiveCwd,
      });
      this.publishStatus(record, 'starting');

      const abortController = new AbortController();
      let handle: DriverTurnHandle;
      try {
        handle = invokeDriverStartTurn({
          setup,
          mounted,
          internalOpts,
          daemonToken: this.daemonToken,
          keepCompletedSessions: this.keepCompletedSessions,
          mounter: this.mounter,
          onBeforeWritableTurn: this.onBeforeWritableTurn,
          worktreeSlotIsolation: this.worktreeSlotIsolation,
          abortController,
        });
      } catch (err) {
        this.finalize(record, 'failed', err instanceof Error ? err.message : String(err));
        this.permissionBroker.expirePendingForRun(setup.runId);
        return {
          runId: setup.runId,
          sessionId: setup.sessionId,
          adapterId: setup.adapterId,
          status: record.status,
        };
      }
      record.handle = handle;
      this.recordTurnStarted(record);

      if (setup.req.timeoutMs !== undefined) {
        const timer = setTimeout(() => {
          record.timedOut = true;
          abortController.abort(
            new Error(`Driver run timed out after ${String(setup.req.timeoutMs)}ms.`),
          );
          void this.abort(setup.runId).catch(() => {});
        }, setup.req.timeoutMs);
        timer.unref?.();
        record.timeoutTimer = timer;
      }

      const eventsDrained = consumeRunEventStream(record, handle, abortController, {
        isDisposed: () => this.disposed,
        eventBus: this.eventBus,
        workspaceChanges: this.workspaceChanges,
        onRecordTurnStarted: (r) => this.recordTurnStarted(r),
        onRecordUsageSnapshot: (r, inTok, outTok) => this.recordUsageSnapshot(r, inTok, outTok),
        onTransition: (r, next) => this.transition(r, next),
      }).then(
        () => undefined,
        () => undefined,
      );
      record.eventsDrained = eventsDrained;

      const cleanupPromise = awaitAndVerifyTurnResult({
        record,
        handle,
        baselineRef: mounted.baselineRef,
        effectiveCwd: setup.effectiveCwd,
        req: setup.req,
        eventsDrained,
        allowWholeWorkspace: internalOpts?.allowWholeWorkspace === true,
        readonlyPaths: internalOpts?.readonlyPaths ?? [],
        skipNestedGitScan: mounted.skipNestedGitScan,
        mounter: this.mounter,
        onAfterWritableTurn: this.onAfterWritableTurn,
        finalizeWithCleanup: (r, st, err, res) => this.finalizeWithCleanup(r, st, err, res),
      }).catch(() => undefined);
      record.cleanupPromise = cleanupPromise;
      this.sessions.trackCleanupPromise(record, cleanupPromise);

      return {
        runId: setup.runId,
        sessionId: setup.sessionId,
        adapterId: setup.adapterId,
        status: record.status,
      };
    });
  }

  handleProcessSpawned(info: DriverProcessSpawnInfo): void {
    if (this.disposed) {
      return;
    }
    const record = this.sessions.resolveSpawnedProcessRecord(info);
    if (record === undefined || isTerminalDriverRunStatus(record.status)) {
      return;
    }
    record.processRunId = info.processRunId;
    record.logPath = info.logPath;
    record.stderrPath = info.stderrPath;
    try {
      this.mcpServer.updateSessionRun(record.sessionId, { processRunId: info.processRunId });
    } catch {
      // Session may already be revoked.
    }
    try {
      record.onProcessSpawned?.(info);
    } catch {
      // Isolate per-run spawn observer failures.
    }
    this.onDriverProcessSpawned?.(record.runId, info);
  }

  liveProcessRegistrationCount(): number {
    return this.sessions.liveProcessRegistrationCount;
  }

  async waitForSessionTeardown(
    sessionId: string,
    timeoutMs = this.sessionTeardownGraceMs,
  ): Promise<void> {
    await this.sessions.waitForSessionTeardown(sessionId, timeoutMs);
  }

  private async finalizeWithCleanup(
    record: RunRecord,
    status: DriverRunStatus,
    error: string | null,
    result?: DriverTurnResult,
  ): Promise<void> {
    const keepSession = this.keepCompletedSessions && status === 'completed';
    if (!keepSession && !this.disposed && !this.sessions.isSessionOwnedByAnotherRun(record)) {
      try {
        await this.registry.get(record.adapterId)?.disposeSession(record.sessionId);
      } catch {
        // Best-effort pool cleanup when MCP session is revoked.
      }
    }
    this.finalize(record, status, error, result);
  }

  private transition(record: RunRecord, next: DriverRunStatus): void {
    if (isTerminalDriverRunStatus(record.status)) {
      return;
    }
    record.status = next;
    publishRunStatusEvent(this.eventBus, record, next);
  }

  private publishStatus(record: RunRecord, status: DriverRunStatus): void {
    publishRunStatusEvent(this.eventBus, record, status);
  }

  private finalize(
    record: RunRecord,
    status: DriverRunStatus,
    error: string | null,
    result?: DriverTurnResult,
  ): void {
    finalizeRunRecord({
      record,
      status,
      error,
      result,
      now: this.now,
      keepCompletedSessions: this.keepCompletedSessions,
      sessions: this.sessions,
      workspaceChanges: this.workspaceChanges,
      eventBus: this.eventBus,
      mcpServer: this.mcpServer,
      permissionBroker: this.permissionBroker,
      onRecordUsageSnapshot: (r, inTok, outTok) => this.recordUsageSnapshot(r, inTok, outTok),
    });
  }

  getActiveRunForWorkspace(
    workspaceId: string,
  ): { readonly runId: string; readonly status: DriverRunStatus } | null {
    for (const r of this.runs.values()) {
      if (r.workspaceId === workspaceId && !isTerminalDriverRunStatus(r.status))
        return { runId: r.runId, status: r.status };
    }
    return null;
  }

  isRunActiveForWorkspace(workspaceId: string): boolean {
    for (const record of this.runs.values()) {
      if (
        record.workspaceId === workspaceId &&
        record.isWritable &&
        !record.suppressBusEvents &&
        !isTerminalDriverRunStatus(record.status)
      ) {
        return true;
      }
    }
    return false;
  }

  private recordTurnStarted(record: RunRecord): void {
    if (!record.turnCounted) {
      record.turnCounted = true;
      this.cumulativeTurns += 1;
    }
  }

  private recordUsageSnapshot(record: RunRecord, inputTokens: number, outputTokens: number): void {
    const safeIn = Number.isFinite(inputTokens) && inputTokens >= 0 ? Math.trunc(inputTokens) : 0;
    const safeOut =
      Number.isFinite(outputTokens) && outputTokens >= 0 ? Math.trunc(outputTokens) : 0;
    if (safeIn > record.usageInputTokens) {
      this.cumulativeInputTokens += safeIn - record.usageInputTokens;
      record.usageInputTokens = safeIn;
    }
    if (safeOut > record.usageOutputTokens) {
      this.cumulativeOutputTokens += safeOut - record.usageOutputTokens;
      record.usageOutputTokens = safeOut;
    }
  }

  getRuntimeSummary(): DriverRunRuntimeSummary {
    const perAdapterActive = Object.fromEntries(ADAPTER_IDS.map((id) => [id, 0])) as Record<
      AdapterId,
      number
    >;
    let activeRuns = 0;
    for (const record of this.runs.values()) {
      if (!isTerminalDriverRunStatus(record.status)) {
        activeRuns += 1;
        perAdapterActive[record.adapterId] += 1;
      }
    }
    return {
      activeRuns,
      globalMaxParallel: this.globalMaxParallel,
      perAdapterActive,
      usage: {
        inputTokens: this.cumulativeInputTokens,
        outputTokens: this.cumulativeOutputTokens,
        totalTokens: this.cumulativeInputTokens + this.cumulativeOutputTokens,
        turns: this.cumulativeTurns,
      },
    };
  }

  get(runId: string): DriverRunDetailResponse | null {
    const record = this.runs.get(runId);
    if (record !== undefined) {
      return toDetail(record);
    }
    const cached = this.recoveredRunDetails.get(runId);
    if (cached !== undefined) {
      return cached;
    }
    const recovered = this.reconstructRecoveredRunDetail(runId);
    if (recovered !== null) {
      this.recoveredRunDetails.set(runId, recovered);
    }
    return recovered;
  }

  private reconstructRecoveredRunDetail(runId: string): DriverRunDetailResponse | null {
    if (this.eventsLogRepo === undefined) {
      return null;
    }
    let logged: ListEventsByRunIdResultPort;
    try {
      logged = this.eventsLogRepo.listByRunId(runId);
    } catch {
      return null;
    }
    return reconstructRecoveredRunDetailFromHistory({
      runId,
      envelopes: logged.events,
      linkedProcess: this.findLinkedProcessRun(runId),
      nowIso: this.now(),
    });
  }

  private findLinkedProcessRun(runId: string): ProcessRunRecord | null {
    if (this.processRunsRepo === undefined) {
      return null;
    }
    const candidates: Array<ProcessRunRecord | null> = [];
    for (const candidateId of buildProcessRunCandidateIds(runId)) {
      if (!EntityIdSchema.safeParse(candidateId).success) {
        continue;
      }
      try {
        candidates.push(this.processRunsRepo.findById(candidateId));
      } catch {
        // Ignore invalid candidate IDs.
      }
    }
    return selectMostRecentProcessRun(candidates);
  }

  getEventsForRun(runId: string): readonly CanonicalAgentEvent[] | null {
    return this.runs.get(runId)?.events ?? null;
  }

  getActiveRunsForChannel(
    channelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): readonly ActiveChannelRunSummary[] {
    const includeSubtasks = opts?.includeSubtasks === true;
    const active: ActiveChannelRunSummary[] = [];
    for (const record of this.runs.values()) {
      if (
        record.channelId !== channelId ||
        record.suppressBusEvents ||
        isTerminalDriverRunStatus(record.status) ||
        (!includeSubtasks && record.subtaskId !== null)
      ) {
        continue;
      }
      active.push({
        runId: record.runId,
        sessionId: record.sessionId,
        adapterId: record.adapterId,
        status: record.status,
        channelId: record.channelId,
        workspaceId: record.workspaceId,
        subtaskId: record.subtaskId,
        agentId: record.agentId,
        model: record.model,
        reasoningEffort: record.reasoningEffort,
        startedAt: record.startedAt,
      });
    }
    return active;
  }

  getActiveReferencedPaths(input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }): ReadonlySet<string> {
    return this.workspaceChanges.getActiveReferencedPaths(input);
  }

  async steerRun(runId: string, prompt: string): Promise<SteerRunResult> {
    const record = this.runs.get(runId);
    if (record === undefined) {
      const recovered = this.get(runId);
      if (recovered !== null) {
        throw new DriverRunServiceError(
          'INVALID_REQUEST',
          `Driver run "${runId}" is already in terminal status "${recovered.status}".`,
        );
      }
      throw new DriverRunServiceError('RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    if (isTerminalDriverRunStatus(record.status)) {
      throw new DriverRunServiceError(
        'INVALID_REQUEST',
        `Driver run "${runId}" is already in terminal status "${record.status}".`,
      );
    }
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
      throw new DriverRunServiceError('INVALID_REQUEST', 'Steer prompt must not be empty.');
    }
    const handle = record.handle;
    if (handle === null || typeof handle.steer !== 'function') {
      return { mode: 'unsupported' };
    }
    try {
      await handle.steer(prompt);
      return { mode: 'native' };
    } catch (err) {
      if (
        err instanceof SteerFallbackError ||
        (typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { readonly code?: unknown }).code === 'STEER_UNSUPPORTED_FALLBACK')
      ) {
        return { mode: 'unsupported' };
      }
      throw err;
    }
  }

  async abortChannelRuns(
    channelId: string,
    opts?: { readonly includeSubtasks?: boolean },
  ): Promise<readonly string[]> {
    const active = this.getActiveRunsForChannel(channelId, opts);
    if (active.length === 0) {
      return [];
    }
    const abortedIds: string[] = [];
    const results = await Promise.allSettled(
      active.map(async (item) => {
        const res = await this.abort(item.runId);
        if (res.aborted) {
          abortedIds.push(item.runId);
        }
      }),
    );
    for (const r of results) {
      if (r.status === 'rejected') {
        if (!(r.reason instanceof DriverRunServiceError && r.reason.code === 'RUN_NOT_FOUND')) {
          throw r.reason;
        }
      }
    }
    return abortedIds;
  }

  async waitForRun(runId: string): Promise<DriverRunCompletion> {
    const record = this.runs.get(runId);
    if (record === undefined) {
      throw new DriverRunServiceError('RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    return record.completionPromise;
  }

  async abort(runId: string): Promise<AbortDriverRunResponse> {
    const record = this.runs.get(runId);
    if (record === undefined) {
      const recovered = this.get(runId);
      if (recovered !== null) {
        return { runId, aborted: false, status: recovered.status };
      }
      throw new DriverRunServiceError('RUN_NOT_FOUND', `Unknown driver run "${runId}".`);
    }
    if (isTerminalDriverRunStatus(record.status)) {
      return { runId, aborted: false, status: record.status };
    }
    if (record.abortPromise !== null) {
      await record.abortPromise;
      return { runId, aborted: false, status: record.status };
    }
    record.abortRequested = true;

    const handle = record.handle;
    const abortPromise = (async () => {
      if (handle !== null) {
        await handle.abort();
      }
      await raceWithDeadline(record.cleanupPromise, this.abortGraceMs);
      if (!isTerminalDriverRunStatus(record.status)) {
        this.finalize(
          record,
          record.timedOut ? 'timed_out' : 'aborted',
          record.timedOut ? 'Run timed out.' : 'Run aborted.',
        );
      }
    })();
    record.abortPromise = abortPromise;
    try {
      await abortPromise;
    } finally {
      record.abortPromise = null;
    }
    return { runId, aborted: true, status: record.status };
  }

  resolvePermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): BrokerResolveResult {
    if (decision === 'allow_session') {
      try {
        const row = this.permissionBroker.get(requestId);
        const driver = row !== null ? this.registry.get(row.adapterId) : undefined;
        if (
          row !== null &&
          driver?.isPermissionRequestLive !== undefined &&
          !(
            this.permissionBroker.hasPending(requestId) && driver.isPermissionRequestLive(requestId)
          )
        ) {
          const expired = this.permissionBroker.expire(
            requestId,
            'Permission request is no longer live.',
          );
          if (expired.request !== null) {
            return {
              status: 'already_resolved',
              outcome: 'already_resolved',
              request: expired.request,
            };
          }
          return { status: 'not_found', outcome: 'not_found', request: null };
        }
      } catch {
        try {
          this.permissionBroker.expire(requestId, 'Permission request is no longer live.');
        } catch {
          // Ignore closed-DB secondary failure.
        }
        return { status: 'not_found', outcome: 'not_found', request: null };
      }
    }
    let result: BrokerResolveResult;
    try {
      result = this.permissionBroker.resolve(requestId, decision, reason);
    } catch {
      return { status: 'not_found', outcome: 'not_found', request: null };
    }
    if (result.status === 'resolved' && decision === 'deny') {
      const record = this.runs.get(result.request.runId);
      if (record !== undefined) {
        record.permissionDenied = true;
      }
    }
    return result;
  }

  listPermissions(filter?: PermissionListFilter): PermissionRequestRecord[] {
    return this.permissionBroker.list(filter).map(toPermissionRequestRecord);
  }

  async disposeSession(sessionId: string): Promise<void> {
    const records = [...this.runs.values()].filter((r) => r.sessionId === sessionId);
    for (const record of records) {
      if (!isTerminalDriverRunStatus(record.status)) {
        await this.abort(record.runId);
      }
      this.sessions.unregisterLiveProcess(record.runId, record.adapterId);
      this.runs.delete(record.runId);
    }
    try {
      this.mcpServer.revokeSession(sessionId, 'Session disposed.');
    } catch {
      // Session may already be revoked by the driver.
    }
    this.sessions.forgetSession(sessionId);
    await this.registry.disposeSession(sessionId);
  }

  async disposeSessionsUnderPath(targetPath: string): Promise<number> {
    const matchingSessionIds = this.sessions.findMatchingSessionsUnderPath(targetPath);
    let disposedCount = 0;
    for (const sessionId of matchingSessionIds) {
      const hasActiveRun = [...this.runs.values()].some(
        (r) => r.sessionId === sessionId && !isTerminalDriverRunStatus(r.status),
      );
      if (hasActiveRun) {
        continue;
      }
      await this.disposeSession(sessionId);
      disposedCount += 1;
    }
    return disposedCount;
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    this.workspaceChanges.dispose();
    const active = [...this.runs.values()].filter((r) => !isTerminalDriverRunStatus(r.status));
    this.runs.clear();
    this.recoveredRunDetails.clear();
    this.sessions.clearAll();
    await Promise.allSettled(
      active.map(async (record) => {
        if (record.timeoutTimer !== null) {
          clearTimeout(record.timeoutTimer);
        }
        record.abortRequested = true;
        try {
          await record.handle?.abort();
        } catch {
          // Best-effort teardown.
        }
        if (!isTerminalDriverRunStatus(record.status)) {
          this.finalize(
            record,
            record.timedOut ? 'timed_out' : 'aborted',
            record.timedOut ? 'Run timed out.' : 'Run aborted.',
          );
        } else {
          record.releaseSessionGate();
        }
        try {
          this.mcpServer.revokeSession(record.sessionId);
        } catch {
          // Best-effort teardown.
        }
      }),
    );
    await Promise.allSettled(
      this.registry.list().map((driver) => Promise.resolve(driver.disposeAll?.())),
    );
    this.permissionBroker.disposeAll();
  }
}
