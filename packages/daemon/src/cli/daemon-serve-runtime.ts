import type { Writable } from 'node:stream';
import type { DaemonInfo } from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { removeDaemonInfoIfMatches } from '../config/daemon-info.js';
import { initializeStateRoot } from '../config/index.js';
import type { StatePaths } from '../config/state-paths.js';
import { SqliteStore } from '../db/sqlite-store.js';
import {
  type PlanStartupReconciliationResult,
  reconcilePendingPermissionsOnStartup,
  reconcilePlansOnStartup,
} from '../planner/startup-reconciler.js';
import { resolveListenConfig } from '../security/loopback.js';
import { DaemonServer } from '../server/daemon-server.js';
import { createListeningBanner, DAEMON_VERSION } from '../server/metadata.js';
import type { DaemonRouteDefinition, DaemonServerAddress } from '../server/types.js';
import { ProcessSupervisor } from '../supervisor/process-supervisor.js';
import type { ReconciledRunSummary } from '../supervisor/reconciler.js';

export interface DaemonServeConfigureContext {
  readonly server: DaemonServer;
  readonly store: SqliteStore;
  readonly supervisor: ProcessSupervisor;
  readonly eventBus: EventBus;
  readonly paths: StatePaths;
  readonly daemonToken: string;
}

/** Optional handle returned by `configureServer` so M5 bundles can release resources on shutdown. */
export interface DaemonServeConfigureResult {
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

/**
 * Starts the full M2 + M3 daemon runtime in strict order:
 * 1. Validate loopback bind host & port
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
  let configureDispose: (() => Promise<void> | void) | null = null;

  try {
    // Step 3: Open SQLite WAL store.
    store = new SqliteStore({ dbPath: paths.dbPath });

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
      processRunsRepo: store.repos.processRuns,
      eventBus,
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
        server,
        store,
        supervisor,
        eventBus,
        paths,
        daemonToken,
      });
      if (configured !== undefined && configured !== null && typeof configured.dispose === 'function') {
        configureDispose = configured.dispose;
      }
    }

    const address = await server.start();
    const daemonInfo = address.daemonInfo;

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
