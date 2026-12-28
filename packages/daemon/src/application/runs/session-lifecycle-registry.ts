import path from 'node:path';
import { type AdapterId, isTerminalDriverRunStatus } from '@agent-delegate/contracts';
import { buildProcessRunCandidateIds } from '../../domain/runs/run-policy.js';
import type { LocalFsPort } from '../../ports/local-fs.js';
import type { DriverProcessSpawnInfo } from '../../ports/agent-driver.js';
import { canonicalizeFilesystemPathForMatch, raceWithDeadline } from './run-cwd-and-skills.js';
import type { RunRecord } from './run-types.js';

export class SessionLifecycleRegistry {
  readonly sessionTokens = new Map<string, string>();
  private readonly liveProcessRuns = new Map<string, RunRecord>();
  private readonly sessionCwds = new Map<string, string>();
  private readonly sessionLatestRunId = new Map<string, string>();
  private readonly pendingSessionCleanups = new Map<
    string,
    Set<{ readonly record: RunRecord; readonly promise: Promise<void> }>
  >();
  private readonly exhaustedCleanupPromises = new WeakSet<Promise<void>>();
  private readonly sessionSpawnQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly runs: Map<string, RunRecord>,
    private readonly localFs: LocalFsPort,
  ) {}

  get liveProcessRegistrationCount(): number {
    return this.liveProcessRuns.size;
  }

  registerActiveRun(
    record: RunRecord,
    opts: { readonly workspaceBound: boolean; readonly effectiveCwd: string | undefined },
  ): void {
    this.sessionLatestRunId.set(record.sessionId, record.runId);
    this.runs.set(record.runId, record);
    if (opts.workspaceBound && opts.effectiveCwd !== undefined) {
      this.sessionCwds.set(record.sessionId, opts.effectiveCwd);
    }
    for (const candidateProcId of buildProcessRunCandidateIds(record.runId, record.adapterId)) {
      this.liveProcessRuns.set(candidateProcId, record);
    }
  }

  unregisterLiveProcess(runId: string, adapterId: AdapterId): void {
    for (const candidateProcId of buildProcessRunCandidateIds(runId, adapterId)) {
      this.liveProcessRuns.delete(candidateProcId);
    }
  }

  resolveSpawnedProcessRecord(info: DriverProcessSpawnInfo): RunRecord | undefined {
    return (
      (info.driverRunId !== undefined ? this.runs.get(info.driverRunId) : undefined) ??
      this.liveProcessRuns.get(info.processRunId)
    );
  }

  isSessionOwnedByAnotherRun(record: RunRecord): boolean {
    for (const r of this.runs.values()) {
      if (
        r.sessionId === record.sessionId &&
        r.runId !== record.runId &&
        !isTerminalDriverRunStatus(r.status)
      ) {
        return true;
      }
    }
    const latestRunId = this.sessionLatestRunId.get(record.sessionId);
    return latestRunId !== undefined && latestRunId !== record.runId;
  }

  async withSessionSpawnLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionSpawnQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate,
    );
    this.sessionSpawnQueues.set(sessionId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionSpawnQueues.get(sessionId) === tail) {
        this.sessionSpawnQueues.delete(sessionId);
      }
    }
  }

  trackCleanupPromise(record: RunRecord, cleanupPromise: Promise<void>): void {
    let cleanupSet = this.pendingSessionCleanups.get(record.sessionId);
    if (cleanupSet === undefined) {
      cleanupSet = new Set();
      this.pendingSessionCleanups.set(record.sessionId, cleanupSet);
    }
    const cleanupEntry = { record, promise: cleanupPromise };
    cleanupSet.add(cleanupEntry);
    void cleanupPromise.finally(() => {
      cleanupSet.delete(cleanupEntry);
      if (
        cleanupSet.size === 0 &&
        this.pendingSessionCleanups.get(record.sessionId) === cleanupSet
      ) {
        this.pendingSessionCleanups.delete(record.sessionId);
      }
    });
  }

  async waitForSessionTeardown(sessionId: string, timeoutMs: number): Promise<void> {
    const entries = this.pendingSessionCleanups.get(sessionId);
    if (entries === undefined || entries.size === 0) {
      return;
    }
    const pending: Promise<void>[] = [];
    for (const entry of entries) {
      if (
        !this.exhaustedCleanupPromises.has(entry.promise) &&
        (entry.record.abortRequested ||
          entry.record.timedOut ||
          isTerminalDriverRunStatus(entry.record.status))
      ) {
        pending.push(entry.promise);
      }
    }
    if (pending.length === 0) {
      return;
    }
    const combined = Promise.allSettled(pending).then(() => undefined);
    if (timeoutMs > 0) {
      await raceWithDeadline(combined, timeoutMs);
    }
    for (const entry of entries) {
      if (pending.includes(entry.promise)) {
        this.exhaustedCleanupPromises.add(entry.promise);
      }
    }
  }

  forgetSession(sessionId: string): void {
    this.sessionTokens.delete(sessionId);
    this.sessionCwds.delete(sessionId);
    this.sessionLatestRunId.delete(sessionId);
  }

  findMatchingSessionsUnderPath(targetPath: string): readonly string[] {
    const normTarget = canonicalizeFilesystemPathForMatch(targetPath, this.localFs);
    const matchingSessionIds: string[] = [];
    for (const [sessionId, cwd] of this.sessionCwds.entries()) {
      const normCwd = canonicalizeFilesystemPathForMatch(cwd, this.localFs);
      if (normCwd === normTarget || normCwd.startsWith(`${normTarget}${path.sep}`)) {
        matchingSessionIds.push(sessionId);
      }
    }
    return matchingSessionIds;
  }

  clearAll(): void {
    this.liveProcessRuns.clear();
    this.sessionTokens.clear();
    this.sessionCwds.clear();
    this.sessionLatestRunId.clear();
    this.pendingSessionCleanups.clear();
    this.sessionSpawnQueues.clear();
  }
}
