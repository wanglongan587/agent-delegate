import { type ChildProcessByStdio, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  EntityIdSchema,
  NonEmptyStringSchema,
  PositiveSafeIntSchema,
  type ProcessBackend,
  ProcessBackendSchema,
  type SupervisorBackendConfig,
} from '@agent-delegate/contracts';
import type { StatePaths } from '../config/state-paths.js';
import type { EventsLogRepository } from '../db/repositories/events-log.js';
import type {
  ProcessRunsRepository,
  TerminalProcessRunStatus,
} from '../db/repositories/process-runs.js';
import {
  type BackendDetectionReport,
  type BackendProbeDeps,
  detectBackend,
  detectBackendDetailed,
  type DetectBackendOptions,
} from './backend-detection.js';
import {
  ByteOffsetLineFramer,
  DEFAULT_MAX_LINE_BYTES,
  type OversizedLineInfo,
  prepareRunLogFiles,
  type StdoutLineFrame,
} from './byte-offset-streamer.js';
import { createManagedStdinControls } from './managed-stdin-io.js';
import {
  assertFiniteNumber,
  hasLiveProcessGroupMembers,
  readBootId,
  readCurrentProcessPgid,
  readProcStat,
} from './proc-identity.js';
import { buildSanitizedDefaultEnv, stopProcessGroupTree } from './process-tree-stopper.js';
import {
  type ReconciledRunSummary,
  reconcileProcessRuns,
  type ReconcilerDeps,
} from './reconciler.js';
import { buildSubreaperArgs, resolveSubreaperWrapperPath, stopSubreaperTree } from './subreaper.js';
import {
  buildSystemdRunArgs,
  buildSystemdUnitName,
  stopSystemdUnit,
  type SystemdExecDeps,
} from './systemd.js';
import { resolveSpawnTarget } from './win32-spawn.js';

export const DEFAULT_STOP_GRACE_MS = 3000;

export interface ManagedSpawnSpec {
  runId?: string;
  command: string;
  args?: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  naturalExitGraceMs?: number;
  timeoutMs?: number;
  maxLineBytes?: number;
  backend?: ProcessBackend;
  onStdoutLine?: (frame: StdoutLineFrame) => void | Promise<void>;
  onOversizedStdoutLine?: (info: OversizedLineInfo) => void | Promise<void>;
  onStderrChunk?: (chunk: Buffer) => void | Promise<void>;
}

export interface ManagedExitResult {
  readonly runId: string;
  readonly backend: ProcessBackend;
  readonly status: TerminalProcessRunStatus;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly systemdUnit: string | null;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stopRequested: boolean;
  readonly logPath: string;
  readonly stderrPath: string;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly lineCount: number;
  readonly oversizedLineCount: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface ManagedProcessHandle {
  readonly runId: string;
  readonly backend: ProcessBackend;
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly systemdUnit: string | null;
  readonly logPath: string;
  readonly stderrPath: string;
  rotateLogs?(nextRunId: string): { readonly logPath: string; readonly stderrPath: string };
  writeStdin(chunk: string | Uint8Array): Promise<void>;
  closeStdin(): Promise<void>;
  stop(graceMs?: number): Promise<void>;
  wait(): Promise<ManagedExitResult>;
}

export interface ProcessSupervisorOptions {
  statePaths: StatePaths;
  processRunsRepo: ProcessRunsRepository;
  eventsRepo?: EventsLogRepository;
  backend?: SupervisorBackendConfig;
  env?: NodeJS.ProcessEnv;
  defaultGraceMs?: number;
  pythonBin?: string;
  subreaperScriptPath?: string;
  probeDeps?: BackendProbeDeps;
  systemdDeps?: SystemdExecDeps;
  reconcilerDeps?: ReconcilerDeps;
  onReconciled?: (summary: ReconciledRunSummary) => void | Promise<void>;
}

export class ProcessSupervisor {
  private readonly statePaths: StatePaths;
  private readonly processRunsRepo: ProcessRunsRepository;
  private readonly eventsRepo?: EventsLogRepository;
  private readonly configuredBackend?: SupervisorBackendConfig;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly defaultGraceMs: number;
  private readonly pythonBin: string;
  private readonly subreaperScriptPath: string;
  private readonly probeDeps?: BackendProbeDeps;
  private readonly systemdDeps?: SystemdExecDeps;
  private readonly reconcilerDeps?: ReconcilerDeps;
  private readonly onReconciled?: (summary: ReconciledRunSummary) => void | Promise<void>;

  private readonly activeHandles = new Map<string, ManagedProcessHandle>();

  constructor(options: ProcessSupervisorOptions) {
    this.statePaths = options.statePaths;
    this.processRunsRepo = options.processRunsRepo;
    this.eventsRepo = options.eventsRepo;
    this.configuredBackend = options.backend;
    this.baseEnv = options.env ?? process.env;
    const rawDefaultGraceMs =
      options.defaultGraceMs !== undefined
        ? assertFiniteNumber(options.defaultGraceMs, 'defaultGraceMs')
        : DEFAULT_STOP_GRACE_MS;
    this.defaultGraceMs = Math.max(0, Math.floor(rawDefaultGraceMs));
    this.pythonBin = options.pythonBin ?? 'python3';
    this.subreaperScriptPath = options.subreaperScriptPath ?? resolveSubreaperWrapperPath();
    this.probeDeps = options.probeDeps;
    this.systemdDeps = options.systemdDeps;
    this.reconcilerDeps = options.reconcilerDeps;
    this.onReconciled = options.onReconciled;
  }

  get activeCount(): number {
    return this.activeHandles.size;
  }

  detectBackendDetailed(options?: DetectBackendOptions): BackendDetectionReport {
    return detectBackendDetailed({
      backend: options?.backend ?? this.configuredBackend,
      env: options?.env ?? this.baseEnv,
      deps: {
        pythonBin: this.pythonBin,
        subreaperScriptPath: this.subreaperScriptPath,
        ...this.probeDeps,
        ...options?.deps,
      },
    });
  }

  detectBackend(options?: DetectBackendOptions): ProcessBackend {
    return detectBackend({
      backend: options?.backend ?? this.configuredBackend,
      env: options?.env ?? this.baseEnv,
      deps: {
        pythonBin: this.pythonBin,
        subreaperScriptPath: this.subreaperScriptPath,
        ...this.probeDeps,
        ...options?.deps,
      },
    });
  }

  async reconcileStartup(options?: {
    graceMs?: number;
    onReconciled?: (summary: ReconciledRunSummary) => void | Promise<void>;
    deps?: ReconcilerDeps;
  }): Promise<ReconciledRunSummary[]> {
    const reconcileGraceMs =
      options?.graceMs !== undefined
        ? assertFiniteNumber(options.graceMs, 'reconcileGraceMs')
        : this.defaultGraceMs;
    return reconcileProcessRuns({
      processRunsRepo: this.processRunsRepo,
      eventsRepo: this.eventsRepo,
      graceMs: reconcileGraceMs,
      onReconciled: options?.onReconciled ?? this.onReconciled,
      deps: {
        ...this.reconcilerDeps,
        ...options?.deps,
      },
    });
  }

  async shutdownAll(graceMs?: number): Promise<void> {
    if (graceMs !== undefined) {
      assertFiniteNumber(graceMs, 'graceMs');
    }
    const handles = Array.from(this.activeHandles.values());
    await Promise.allSettled(
      handles.map(async (handle) => {
        try {
          await handle.stop(graceMs);
        } finally {
          await handle.wait();
        }
      }),
    );
  }

  async spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle> {
    const runId = EntityIdSchema.parse(spec.runId ?? `run_${crypto.randomUUID()}`);
    const command = NonEmptyStringSchema.parse(spec.command);
    const cwd = NonEmptyStringSchema.parse(spec.cwd);
    const args = [...(spec.args ?? [])];
    if (args.some((arg) => typeof arg !== 'string')) {
      throw new TypeError('ManagedSpawnSpec.args must contain only strings.');
    }
    const rawGraceMs =
      spec.graceMs !== undefined
        ? assertFiniteNumber(spec.graceMs, 'graceMs')
        : this.defaultGraceMs;
    const graceMs = Math.max(0, Math.floor(rawGraceMs));
    const naturalExitGraceMs =
      spec.naturalExitGraceMs !== undefined
        ? Math.max(0, Math.floor(assertFiniteNumber(spec.naturalExitGraceMs, 'naturalExitGraceMs')))
        : Math.min(graceMs, 1500);
    const maxLineBytes = spec.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    assertFiniteNumber(maxLineBytes, 'maxLineBytes');
    PositiveSafeIntSchema.parse(maxLineBytes);
    const timeoutMs =
      spec.timeoutMs !== undefined
        ? Math.max(1, Math.floor(assertFiniteNumber(spec.timeoutMs, 'timeoutMs')))
        : undefined;

    const backend: ProcessBackend =
      spec.backend !== undefined ? ProcessBackendSchema.parse(spec.backend) : this.detectBackend();
    const systemdUnit = backend === 'systemd' ? buildSystemdUnitName(runId) : null;
    const startedAt = new Date().toISOString();

    const childEnv =
      spec.env !== undefined ? { ...spec.env } : buildSanitizedDefaultEnv(this.baseEnv);

    let spawnFile: string;
    let spawnArgs: string[];
    let spawnDetached: boolean;
    let spawnEnv: NodeJS.ProcessEnv;

    if (backend === 'systemd') {
      spawnFile = 'systemd-run';
      spawnArgs = buildSystemdRunArgs({
        unitName: systemdUnit!,
        cwd,
        command,
        args,
        env: childEnv,
        graceMs,
      });
      spawnDetached = false;
      spawnEnv = { ...this.baseEnv };
    } else if (backend === 'subreaper') {
      spawnFile = this.pythonBin;
      spawnArgs = buildSubreaperArgs({
        scriptPath: this.subreaperScriptPath,
        graceMs,
        naturalExitGraceMs,
        command,
        args,
      });
      spawnDetached = true;
      spawnEnv = childEnv;
    } else {
      const target = resolveSpawnTarget(command, args, childEnv);
      spawnFile = target.command;
      spawnArgs = [...target.args];
      spawnDetached = process.platform !== 'win32';
      spawnEnv = childEnv;
    }

    const logFiles = prepareRunLogFiles(this.statePaths.logsDir, runId);
    let currentLogPath = logFiles.agentJsonlPath;
    let currentStderrPath = logFiles.stderrLogPath;
    let stdoutWriter = logFiles.stdoutWriter;
    let stderrWriter = logFiles.stderrWriter;

    const closeLogWritersSafely = (): void => {
      try {
        stdoutWriter.syncAndClose();
      } catch {
        // Ensure stderrWriter still closes if stdoutWriter fails.
      }
      try {
        stderrWriter.syncAndClose();
      } catch {
        // Ignore secondary close failure during cleanup.
      }
    };

    try {
      this.processRunsRepo.create({
        id: runId,
        backend,
        status: 'starting',
        pid: null,
        pgid: null,
        bootId: null,
        processStartTicks: null,
        systemdUnit,
        command: [command, ...args],
        cwd,
        logPath: currentLogPath,
        stderrPath: currentStderrPath,
        stopRequested: false,
        exitCode: null,
        signal: null,
        startedAt,
        finishedAt: null,
      });
    } catch (err) {
      closeLogWritersSafely();
      throw err;
    }

    let callbackChain: Promise<void> = Promise.resolve();
    const enqueueCallback = (fn: () => void | Promise<void>): void => {
      callbackChain = callbackChain.then(async () => {
        try {
          await fn();
        } catch {
          // Isolate user callback failures so streaming, log writers, and DB teardown stay resilient.
        }
      });
    };

    const createFramer = (filePath: string): ByteOffsetLineFramer =>
      new ByteOffsetLineFramer({
        filePath,
        maxLineBytes,
        onLine: (frame) => {
          if (spec.onStdoutLine !== undefined) {
            enqueueCallback(() => spec.onStdoutLine!(frame));
          }
        },
        onOversizedLine: (info) => {
          if (spec.onOversizedStdoutLine !== undefined) {
            enqueueCallback(() => spec.onOversizedStdoutLine!(info));
          }
        },
      });

    let framer = createFramer(currentLogPath);

    const rotateLogs = (
      nextRunId: string,
    ): { readonly logPath: string; readonly stderrPath: string } => {
      const validatedNextRunId = EntityIdSchema.parse(nextRunId);
      if (processExited) {
        return { logPath: currentLogPath, stderrPath: currentStderrPath };
      }
      const nextFiles = prepareRunLogFiles(this.statePaths.logsDir, validatedNextRunId);
      framer.flush();
      closeLogWritersSafely();
      currentLogPath = nextFiles.agentJsonlPath;
      currentStderrPath = nextFiles.stderrLogPath;
      stdoutWriter = nextFiles.stdoutWriter;
      stderrWriter = nextFiles.stderrWriter;
      framer = createFramer(currentLogPath);
      return { logPath: currentLogPath, stderrPath: currentStderrPath };
    };

    let child: ChildProcessByStdio<Writable, Readable, Readable>;
    try {
      child = spawn(spawnFile, spawnArgs, {
        cwd,
        env: spawnEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: spawnDetached,
        windowsHide: true,
      });
    } catch (err) {
      closeLogWritersSafely();
      try {
        this.processRunsRepo.markFinished(runId, {
          status: 'failed',
          exitCode: null,
          signal: null,
          finishedAt: new Date().toISOString(),
        });
      } catch {
        // Preserve original synchronous spawn error if DB is closed/unavailable.
      }
      throw err;
    }

    const { writeStdin, closeStdin } = createManagedStdinControls(child.stdin, runId);

    const stdoutEnded = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      child.stdout.on('data', (rawChunk: Buffer | string) => {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
        stdoutWriter.write(chunk);
        framer.push(chunk);
      });
      child.stdout.once('end', done);
      child.stdout.once('close', done);
      child.stdout.on('error', done);
    });

    const stderrEnded = new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      child.stderr.on('data', (rawChunk: Buffer | string) => {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8');
        stderrWriter.write(chunk);
        if (spec.onStderrChunk !== undefined) {
          enqueueCallback(() => spec.onStderrChunk!(chunk));
        }
      });
      child.stderr.once('end', done);
      child.stderr.once('close', done);
      child.stderr.on('error', done);
    });

    let processExited = false;
    let resolveChildClosed!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const childClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        resolveChildClosed = resolve;
      },
    );

    child.once('close', (code, signal) => {
      processExited = true;
      resolveChildClosed({ code, signal });
    });

    let resolveChildExited!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const childExited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        resolveChildExited = resolve;
      },
    );
    child.once('exit', (code, signal) => {
      resolveChildExited({ code, signal });
    });

    const detachAndDestroyStdio = (): void => {
      child.stdout.removeAllListeners('data');
      child.stderr.removeAllListeners('data');
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };

    try {
      await new Promise<void>((resolve, reject) => {
        const onSpawn = (): void => {
          child.off('error', onError);
          resolve();
        };
        const onError = (err: Error): void => {
          child.off('spawn', onSpawn);
          reject(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
    } catch (spawnErr) {
      child.on('error', () => {
        // Suppress any late child error events after async spawn failure.
      });
      detachAndDestroyStdio();
      closeLogWritersSafely();
      try {
        this.processRunsRepo.markFinished(runId, {
          status: 'failed',
          exitCode: null,
          signal: null,
          finishedAt: new Date().toISOString(),
        });
      } catch {
        // Preserve original spawnErr (e.g. ENOENT) if DB is closed/unavailable.
      }
      throw spawnErr;
    }

    child.on('error', () => {
      // Captured by close/exit lifecycle.
    });

    const pid = child.pid ?? null;
    let pgid: number | null = backend !== 'systemd' ? pid : null;

    const teardownSpawnedTree = async (effectiveGraceMs: number): Promise<void> => {
      if (backend === 'systemd' && systemdUnit !== null) {
        await stopSystemdUnit(systemdUnit, effectiveGraceMs, {
          childPid: pid,
          waitForExit: childClosed,
          deps: this.systemdDeps,
        });
      } else if (backend === 'subreaper' && pid !== null) {
        if (!processExited) {
          await stopSubreaperTree(pid, effectiveGraceMs, {
            waitForExit: childClosed,
            failsafeMs: 1500,
          });
        }
      } else if (pid !== null) {
        if (!processExited || (pgid !== null && hasLiveProcessGroupMembers(pgid))) {
          await stopProcessGroupTree(pid, pgid, effectiveGraceMs, childClosed);
        }
      }

      if (!processExited) {
        let postKillTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            childClosed,
            new Promise<void>((resolve) => {
              postKillTimer = setTimeout(resolve, process.platform === 'win32' ? 500 : 2000);
            }),
          ]);
        } finally {
          if (postKillTimer !== undefined) {
            clearTimeout(postKillTimer);
          }
        }
      }
    };

    try {
      const bootId = readBootId();
      const stat = pid !== null && process.platform === 'linux' ? readProcStat(pid) : null;
      pgid = stat !== null && stat.pgrp > 0 ? stat.pgrp : backend !== 'systemd' ? pid : null;
      const processStartTicks = stat?.startTicks ?? null;

      this.processRunsRepo.markRunning(runId, {
        pid,
        pgid,
        bootId,
        processStartTicks,
        systemdUnit,
      });
    } catch (markErr) {
      detachAndDestroyStdio();
      await teardownSpawnedTree(0).catch(() => {
        // Ensure log writers still close and the original markRunning error is rethrown cleanly.
      });
      closeLogWritersSafely();
      throw markErr;
    }

    let stopRequested = false;
    let timedOut = false;
    let stopPromise: Promise<void> | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const getInFlightStopPromise = (): Promise<void> | null => stopPromise;

    const clearWallClockTimer = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
    };

    const performStop = async (overrideGraceMs?: number, isTimeout = false): Promise<void> => {
      const effectiveGraceMs =
        overrideGraceMs !== undefined
          ? Math.max(0, Math.floor(assertFiniteNumber(overrideGraceMs, 'graceMs')))
          : graceMs;

      if (processExited) {
        if (stopPromise !== null) {
          return stopPromise;
        }
        return;
      }
      if (!isTimeout) {
        stopRequested = true;
        clearWallClockTimer();
      }
      if (stopPromise !== null) {
        return stopPromise;
      }

      let markStoppingError: unknown = null;
      try {
        this.processRunsRepo.markStopping(runId, { stopRequested: !isTimeout });
      } catch (err) {
        if (!isTimeout) {
          markStoppingError = err;
        }
      }

      stopPromise = teardownSpawnedTree(effectiveGraceMs);
      stopPromise.catch(() => {});

      await stopPromise;
      if (markStoppingError !== null) {
        throw markStoppingError;
      }
    };

    if (timeoutMs !== undefined) {
      timeoutHandle = setTimeout(() => {
        if (processExited || stopRequested) {
          return;
        }
        timedOut = true;
        void performStop(graceMs, true).catch(() => {
          // Keep timeout teardown resilient against unexpected stop/DB errors.
        });
      }, timeoutMs);
    }

    const exitPromise: Promise<ManagedExitResult> = (async () => {
      const { code, signal } = await childExited;
      clearWallClockTimer();

      if (
        stopPromise === null &&
        backend === 'process_group' &&
        pid !== null &&
        pgid !== null &&
        pgid !== readCurrentProcessPgid() &&
        hasLiveProcessGroupMembers(pgid)
      ) {
        await stopProcessGroupTree(pid, pgid, naturalExitGraceMs, childExited).catch(() => {
          // Keep teardown resilient so writers and DB still finalize cleanly.
        });
      }

      let stdioDrained = false;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([childClosed, stdoutEnded, stderrEnded]).then(() => {
            stdioDrained = true;
          }),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, naturalExitGraceMs);
          }),
        ]);
      } finally {
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
        }
      }
      if (!stdioDrained) {
        detachAndDestroyStdio();
      }

      const inFlightStop = getInFlightStopPromise();
      if (inFlightStop !== null) {
        await inFlightStop.catch(() => {
          // Keep teardown resilient while ensuring process-group/tree SIGKILL escalation completes.
        });
      }

      framer.flush();
      await callbackChain.catch(() => {
        // Keep teardown resilient even if a user callback threw; writers and DB still finalize cleanly.
      });

      try {
        try {
          stdoutWriter.syncAndClose();
        } finally {
          stderrWriter.syncAndClose();
        }
      } finally {
        this.activeHandles.delete(runId);
      }

      let finalStatus: TerminalProcessRunStatus;
      if (timedOut) {
        finalStatus = 'timed_out';
      } else if (stopRequested) {
        finalStatus = 'stopped';
      } else if (code === 0 && signal === null) {
        finalStatus = 'completed';
      } else {
        finalStatus = 'failed';
      }

      const finishedAt = new Date().toISOString();
      this.processRunsRepo.markFinished(runId, {
        status: finalStatus,
        exitCode: code,
        signal,
        stopRequested,
        finishedAt,
      });

      return {
        runId,
        backend,
        status: finalStatus,
        pid,
        pgid,
        systemdUnit,
        exitCode: code,
        signal,
        timedOut,
        stopRequested,
        logPath: currentLogPath,
        stderrPath: currentStderrPath,
        stdoutBytes: stdoutWriter.bytesWritten,
        stderrBytes: stderrWriter.bytesWritten,
        lineCount: framer.lineCount,
        oversizedLineCount: framer.oversizedLineCount,
        startedAt,
        finishedAt,
      };
    })();

    exitPromise.catch(() => {});

    const handle: ManagedProcessHandle = {
      runId,
      backend,
      pid,
      pgid,
      systemdUnit,
      get logPath() {
        return currentLogPath;
      },
      get stderrPath() {
        return currentStderrPath;
      },
      rotateLogs,
      writeStdin,
      closeStdin,
      stop: async (overrideGraceMs?: number) => performStop(overrideGraceMs, false),
      wait: () => exitPromise,
    };

    this.activeHandles.set(runId, handle);
    return handle;
  }
}
