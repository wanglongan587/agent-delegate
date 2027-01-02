import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Writable } from 'node:stream';
import { type DaemonInfo, RuntimeStatusResponseSchema } from '@agent-delegate/contracts';
import { EventBus } from '../adapters/bus/event-bus.js';
import { readDaemonInfo, removeDaemonInfoIfMatches } from '../config/daemon-info.js';
import { readDaemonToken } from '../config/daemon-token.js';
import { StateRootSecurityError } from '../config/fs-security.js';
import { initializeStateRoot } from '../config/index.js';
import { resolveStatePaths, type StatePaths } from '../config/state-paths.js';
import { SqliteStore } from '../adapters/sqlite/sqlite-store.js';
import {
  type PlanStartupReconciliationResult,
  reconcilePendingPermissionsOnStartup,
  reconcilePlansOnStartup,
} from '../application/plans/startup-reconciler.js';
import { resolveListenConfig } from '../security/loopback.js';
import { DaemonServer } from '../transport/http/daemon-server.js';
import { createListeningBanner, DAEMON_VERSION } from '../transport/http/metadata.js';
import type { DaemonRouteDefinition, DaemonServerAddress } from '../transport/http/types.js';
import { isDeadProcState, isPidAlive, readProcStat } from '../config/proc-identity.js';
import { ProcessSupervisor } from '../adapters/supervisor/process-supervisor.js';
import type { ReconciledRunSummary } from '../adapters/supervisor/reconciler.js';
import { probeDaemonHealth, requestDaemonJson } from '../config/daemon-http-client.js';

export interface DaemonServeConfigureContext {
  readonly resumedPlanIds?: string[];
  readonly server: DaemonServer;
  readonly store: SqliteStore;
  readonly supervisor: ProcessSupervisor;
  readonly eventBus: EventBus;
  readonly paths: StatePaths;
  readonly daemonToken: string;
}

/** Optional handle returned by `configureServer` so M5 bundles can release resources on shutdown. */
export interface DaemonServeConfigureResult {
  readonly onAfterStart?: () => Promise<void> | void;
  readonly prepareShutdown?: () => Promise<void> | void;
  readonly dispose?: () => Promise<void> | void;
}

export interface DaemonServeOptions {
  readonly stateDir?: string;
  readonly host?: string;
  readonly port?: number | string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowedOrigins?: readonly string[];
  readonly routes?: readonly DaemonRouteDefinition[];
  /**
   * Optional hook invoked strictly BEFORE `server.start()` (before binding sockets or writing
   * `daemon.json`) so M5 can register `/api/doctor`, `/api/driver-runs*`, `/api/permissions*`,
   * and `/mcp` routes with zero startup race window. May return `{ dispose }`, which is awaited
   * after `server.stop()` during shutdown (backward compatible: returning nothing is fine).
   */
  readonly configureServer?: (
    ctx: DaemonServeConfigureContext,
  ) => void | DaemonServeConfigureResult | Promise<void | DaemonServeConfigureResult>;
  readonly stdout?: Writable;
  readonly signal?: AbortSignal;
  /** Optional callback fired once runtime shutdown has completed. */
  readonly onShutdownComplete?: () => void;
}

export interface RunningDaemonHandle {
  readonly paths: StatePaths;
  readonly daemonToken: string;
  readonly store: SqliteStore;
  readonly supervisor: ProcessSupervisor;
  readonly eventBus: EventBus;
  readonly server: DaemonServer;
  readonly address: DaemonServerAddress;
  readonly daemonInfo: DaemonInfo;
  readonly reconciledRuns: readonly ReconciledRunSummary[];
  readonly planReconciliation: PlanStartupReconciliationResult;
  readonly shutdownComplete: Promise<void>;
  shutdown(): Promise<void>;
}

function isLiveNonZombiePid(pid: number): boolean {
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    return stat !== null && !isDeadProcState(stat.state);
  }
  return isPidAlive(pid);
}

async function retireDesktopOrphan(paths: StatePaths, info: DaemonInfo, daemonToken: string) {
  const endpoint = { host: info.host, port: info.port, daemonToken, timeoutMs: 3000 };
  const response = await requestDaemonJson({
    ...endpoint,
    method: 'GET',
    path: '/api/runtime/status',
  });
  const status = RuntimeStatusResponseSchema.parse(response.body);
  if (status.activeRuns > 0 || status.activePlanRuns !== 0) {
    throw new Error(`旧后台进程仍有任务运行或无法确认计划状态，请稍后重试 (pid=${info.pid})。`);
  }
  const current = readDaemonInfo(paths);
  if (
    current?.pid !== info.pid ||
    current.port !== info.port ||
    current.startedAt !== info.startedAt ||
    current.host !== info.host
  ) {
    throw new Error('后台进程信息已变更，请重新启动应用。');
  }
  await requestDaemonJson({
    ...endpoint,
    method: 'POST',
    path: '/api/daemon/shutdown',
    body: {},
  });
  const deadline = Date.now() + 8000;
  while (isLiveNonZombiePid(info.pid)) {
    if (Date.now() >= deadline) {
      throw new Error(`等待旧后台进程退出超时 (pid=${info.pid})，请稍后重试。`);
    }
    await sleep(50);
  }
}

async function assertNoLiveDaemonForStateDir(paths: StatePaths, orphan?: string): Promise<void> {
  let existingInfo: DaemonInfo | null;
  try {
    existingInfo = readDaemonInfo(paths);
  } catch (err) {
    if (err instanceof StateRootSecurityError && err.code === 'INVALID_DAEMON_INFO') {
      return;
    }
    throw err;
  }

  if (existingInfo === null || !isLiveNonZombiePid(existingInfo.pid)) {
    return;
  }

  const { pid, port, startedAt, host } = existingInfo;
  const candidate = host === '127.0.0.1' && orphan === `${pid}:${port}:${startedAt}`;
  let existingToken: string | null;
  try {
    existingToken = readDaemonToken(paths);
  } catch (err) {
    if (!candidate && err instanceof StateRootSecurityError && err.code === 'INVALID_TOKEN') {
      return;
    }
    throw err;
  }

  if (existingToken === null) {
    if (candidate) {
      throw new Error(`缺少旧后台进程的验证凭据 (pid=${pid})。`);
    }
    return;
  }

  const probe = await probeDaemonHealth(existingInfo, existingToken, 1500);
  if (candidate) {
    if (!probe.ok || probe.health.pid !== pid) {
      throw new Error(`无法验证旧后台进程 (pid=${pid})，请稍后重试。`);
    }
    await retireDesktopOrphan(paths, existingInfo, existingToken);
    return assertNoLiveDaemonForStateDir(paths);
  }
  if (probe.ok && probe.health.pid === existingInfo.pid) {
    throw new Error(
      `Daemon is already running for stateDir ${paths.stateDir} (pid=${existingInfo.pid}, port=${existingInfo.port}). Refusing duplicate daemon serve.`,
    );
  }
}

/**
 * Starts the full M2 + M3 daemon runtime in strict order:
 * 1. Validate loopback bind host & port (and verify no live daemon already owns `stateDir`)
 * 2. Initialize private state root (`0700`) & `daemon_token` (`0600`)
 * 3. Open `SqliteStore` (WAL, `foreign_keys = ON`, `busy_timeout = 5000`, 14-table migrations)
 * 4. Construct `ProcessSupervisor` (with `eventsRepo: store.repos.eventsLog`) & detect backend
 * 5. Construct `EventBus` backed by `store.repos.eventsLog`
 * 6. Run `await supervisor.reconcileStartup()` and application-level `reconcilePlansOnStartup()`
 *    BEFORE accepting HTTP/WS traffic
 * 7. Bind & start `DaemonServer` and atomically write `<stateDir>/daemon.json` (`0600`)
 *
 * Automatically rolls back all allocated resources on any startup failure, and guarantees
 * idempotent teardown order: `supervisor.shutdownAll()` -> `server.stop()` -> `eventBus.close()`
 * -> `store.close()` -> `removeDaemonInfoIfMatches()`.
 */
export async function startDaemonRuntime(
  options: DaemonServeOptions = {},
): Promise<RunningDaemonHandle> {
  const env = options.env ?? process.env;

  // Step 1: Validate loopback listen configuration upfront before touching disk or SQLite.
  const listenConfig = resolveListenConfig({
    host: options.host,
    port: options.port,
    env,
  });

  // Guard against duplicate `daemon serve` on the same active stateDir before mutating SQLite or daemon.json.
  const candidatePaths = resolveStatePaths(options.stateDir, env);
  await assertNoLiveDaemonForStateDir(candidatePaths, env['AGENT_DELEGATE_DESKTOP_ORPHAN']);

  // Step 2: Initialize private state root and daemon token.
  const { paths, daemonToken } = initializeStateRoot(options.stateDir, env);

  let store: SqliteStore | null = null;
  let supervisor: ProcessSupervisor | null = null;
  let eventBus: EventBus | null = null;
  let server: DaemonServer | null = null;

  let resolveShutdownComplete!: () => void;
  const shutdownComplete = new Promise<void>((resolve) => {
    resolveShutdownComplete = resolve;
  });

  let shutdownFn: (() => Promise<void>) | null = null;
  let configureOnAfterStart: (() => Promise<void> | void) | null = null;
  let configurePrepareShutdown: (() => Promise<void> | void) | null = null;
  let configureDispose: (() => Promise<void> | void) | null = null;

  try {
    // Step 3: Open SQLite WAL store & normalize any legacy <stateDir>/sandboxes/* session paths.
    store = new SqliteStore({ dbPath: paths.dbPath });
    const legacySandboxesPrefix = `${path.join(paths.stateDir, 'sandboxes')}${path.sep}`;
    const legacyRows = store.queryAll<{
      channel_id: string;
      roster_agent_id: string;
      sandbox_path: string;
    }>(
      'SELECT channel_id, roster_agent_id, sandbox_path FROM room_agent_sessions WHERE sandbox_path IS NOT NULL AND substr(sandbox_path, 1, ?) = ?',
      legacySandboxesPrefix.length,
      legacySandboxesPrefix,
    );
    if (legacyRows.length > 0) {
      const activeSqliteStore = store;
      activeSqliteStore.withTransaction(() => {
        for (const row of legacyRows) {
          const suffix = row.sandbox_path.slice(legacySandboxesPrefix.length);
          if (suffix.length > 0) {
            activeSqliteStore.run(
              'UPDATE room_agent_sessions SET sandbox_path = ? WHERE channel_id = ? AND roster_agent_id = ?',
              path.join(paths.sessionsDir, suffix),
              row.channel_id,
              row.roster_agent_id,
            );
          }
        }
      });
    }

    // Step 4: Initialize 3-tier ProcessSupervisor with eventsRepo for process.reconciled events.
    supervisor = new ProcessSupervisor({
      statePaths: paths,
      processRunsRepo: store.repos.processRuns,
      eventsRepo: store.repos.eventsLog,
      env,
    });
    const supervisorBackend = supervisor.detectBackend();

    // Step 5: Initialize EventBus backed by events_log.
    const activeStore = store;
    eventBus = new EventBus({
      eventsLog: activeStore.repos.eventsLog,
      isStoreOpen: () => activeStore.isOpen,
    });

    // Step 6: Run startup crash reconciliation BEFORE accepting network traffic.
    const reconciledRuns = await supervisor.reconcileStartup();
    const planReconciliation = reconcilePlansOnStartup({
      store,
      executionPlansRepo: store.repos.executionPlans,
      subtasksRepo: store.repos.subtasks,
      subtaskRunsRepo: store.repos.subtaskRuns,
      processRunsRepo: store.repos.processRuns,
      eventBus,
    });
    reconcilePendingPermissionsOnStartup({
      permissionRequestsRepo: store.repos.permissionRequests,
      executionPlansRepo: store.repos.executionPlans,
      processRunsRepo: store.repos.processRuns,
      eventBus,
      // After orphan-process reconciliation a fresh daemon has no live waiter: expire transient ones
      // while preserving persistent plan-level high_risk_diff_fuse approvals for open plans.
      expireAll: true,
    });

    // Step 7: Construct and bind loopback DaemonServer (writes daemon.json only after bind).
    server = new DaemonServer({
      daemonToken,
      eventBus,
      sqliteWal: store.sqliteWal,
      supervisorBackend,
      host: listenConfig.host,
      port: listenConfig.port,
      env,
      version: DAEMON_VERSION,
      statePaths: paths,
      writeDaemonInfoOnStart: true,
      allowedOrigins: options.allowedOrigins,
      routes: options.routes,
      onShutdownRequested: () => {
        if (shutdownFn !== null) {
          return shutdownFn();
        }
        return undefined;
      },
    });

    if (options.configureServer) {
      const configured = await options.configureServer({
        resumedPlanIds: planReconciliation.reconciledPlans
          .filter((p) => p.previousStatus === 'running' && p.newStatus === 'paused')
          .map((p) => p.planId),
        server,
        store,
        supervisor,
        eventBus,
        paths,
        daemonToken,
      });
      if (configured !== undefined && configured !== null) {
        if (typeof configured.onAfterStart === 'function') {
          configureOnAfterStart = configured.onAfterStart;
        }
        if (typeof configured.prepareShutdown === 'function') {
          configurePrepareShutdown = configured.prepareShutdown;
        }
        if (typeof configured.dispose === 'function') {
          configureDispose = configured.dispose;
        }
      }
    }

    const address = await server.start();
    const daemonInfo = address.daemonInfo;

    if (configureOnAfterStart !== null) {
      const afterStartFn = configureOnAfterStart;
      configureOnAfterStart = null;
      await afterStartFn();
    }

    const boundStore = store;
    const boundSupervisor = supervisor;
    const boundEventBus = eventBus;
    const boundServer = server;

    let shutdownPromise: Promise<void> | null = null;
    const shutdown = (): Promise<void> => {
      if (shutdownPromise !== null) {
        return shutdownPromise;
      }

      shutdownPromise = (async () => {
        try {
          if (configurePrepareShutdown !== null) {
            const prepareFn = configurePrepareShutdown;
            configurePrepareShutdown = null;
            try {
              await prepareFn();
            } catch {
              // Continue teardown even if prepareShutdown fails.
            }
          }

          try {
            // Reap all managed child trees BEFORE closing SQLite so terminal 'stopped' rows persist.
            await boundSupervisor.shutdownAll();
          } catch {
            // Continue teardown even if supervisor reports a teardown error.
          }

          try {
            await boundServer.stop();
          } catch {
            // Continue teardown even if server stop fails.
          }

          // Release M5 resources (driver runs, MCP sessions, broker) after the HTTP server stopped
          // accepting requests but before closing the event bus / SQLite store.
          if (configureDispose !== null) {
            const disposeFn = configureDispose;
            configureDispose = null;
            try {
              await disposeFn();
            } catch {
              // Continue teardown even if the configured bundle fails to dispose.
            }
          }

          try {
            await boundEventBus.close();
          } catch {
            // Continue teardown.
          }

          try {
            boundStore.close();
          } catch {
            // Ignore already-closed store.
          }

          try {
            removeDaemonInfoIfMatches(paths, {
              pid: daemonInfo.pid,
              port: daemonInfo.port,
              startedAt: daemonInfo.startedAt,
            });
          } catch {
            // Best-effort safety cleanup; never clobber another daemon's daemon.json.
          }
        } finally {
          resolveShutdownComplete();
          options.onShutdownComplete?.();
        }
      })();

      return shutdownPromise;
    };

    shutdownFn = shutdown;

    return {
      paths,
      daemonToken,
      store: boundStore,
      supervisor: boundSupervisor,
      eventBus: boundEventBus,
      server: boundServer,
      address,
      daemonInfo,
      reconciledRuns,
      planReconciliation,
      shutdownComplete,
      shutdown,
    };
  } catch (err) {
    // Full reverse-order rollback on any startup error.
    if (configurePrepareShutdown !== null) {
      const prepareFn = configurePrepareShutdown;
      configurePrepareShutdown = null;
      try {
        await prepareFn();
      } catch {
        // Ignore rollback errors.
      }
    }
    if (configureDispose !== null) {
      const disposeFn = configureDispose;
      configureDispose = null;
      try {
        await disposeFn();
      } catch {
        // Ignore rollback errors.
      }
    }
    if (server !== null) {
      try {
        await server.stop();
      } catch {
        // Ignore rollback errors.
      }
    }
    if (eventBus !== null) {
      try {
        await eventBus.close();
      } catch {
        // Ignore rollback errors.
      }
    }
    if (supervisor !== null) {
      try {
        await supervisor.shutdownAll();
      } catch {
        // Ignore rollback errors.
      }
    }
    if (store !== null) {
      try {
        store.close();
      } catch {
        // Ignore rollback errors.
      }
    }
    throw err;
  }
}

/**
 * Runs foreground `agent-delegate daemon serve`:
 * starts the daemon runtime, prints the single-line `DaemonListeningBanner` JSON to stdout,
 * and blocks cleanly until terminated via `SIGTERM`, `SIGINT`, `AbortSignal`, or `POST /api/daemon/shutdown`.
 */
export async function runDaemonServe(options: DaemonServeOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const handle = await startDaemonRuntime(options);

  const onSignal = () => {
    void handle.shutdown();
  };

  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const abortSignal = options.signal;
  if (abortSignal) {
    if (abortSignal.aborted) {
      void handle.shutdown();
    } else {
      abortSignal.addEventListener('abort', onSignal, { once: true });
    }
  }

  try {
    const banner = createListeningBanner({
      host: handle.address.host,
      port: handle.address.port,
      pid: process.pid,
      stateDir: handle.paths.stateDir,
    });
    stdout.write(`${JSON.stringify(banner)}\n`);

    await handle.shutdownComplete;
    return 0;
  } catch (err) {
    await handle.shutdown();
    throw err;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    if (abortSignal) {
      abortSignal.removeEventListener('abort', onSignal);
    }
  }
}
