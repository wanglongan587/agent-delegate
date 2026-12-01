import type { ManagedProcessHandle, ManagedSpawnSpec } from '../../supervisor/process-supervisor.js';

/**
 * Live process identity of a turn's durable managed process (the `process_runs` row key).
 * Reported the moment `ProcessSupervisor.spawnManaged` resolves — the supervisor has already
 * inserted the row AND marked it running (pid/pgid/log paths durable) before its promise
 * settles, so every field here is observable truth, not a prediction.
 */
export interface DriverProcessSpawnInfo {
  /**
   * Supervisor run id of the spawned process — equals the daemon `runId` for single-process
   * drivers (claude-code, pi, codex exec fallback, opencode run fallback), `${runId}_appsrv`
   * for the codex app-server transport and `${runId}_serve` for the opencode serve transport.
   * Consumers must look this id up VERBATIM; never strip or parse suffixes off it.
   */
  readonly processRunId: string;
  /** Optional current daemon driver runId when a persistent process is reused across turns. */
  readonly driverRunId?: string;
  readonly logPath: string;
  readonly stderrPath: string;
}

export type DriverProcessSpawnListener = (info: DriverProcessSpawnInfo) => void;

/** The minimal supervisor surface every driver consumes (`DriverSupervisor` in driver files). */
export interface SpawnManagedSurface {
  spawnManaged(spec: ManagedSpawnSpec): Promise<ManagedProcessHandle>;
}

/**
 * Structural decorator over the EXISTING public `spawnManaged` seam: delegates to the real
 * supervisor untouched and, once the spawn resolved, reports the live process identity to
 * `observe`. Because every driver (including the codex app-server and opencode serve transport
 * clients) spawns exclusively through the supervisor instance handed to it, one wrapper covers
 * all six spawn sites without editing any of them.
 *
 * Contract:
 * - Rejections propagate untouched: a spawn failure throws BEFORE `observe` runs, so consumers
 *   never see a phantom process (their `processRunId` stays null).
 * - When a driver falls back to a second durable process (codex app-server → exec, opencode
 *   serve → run), `observe` fires once per successful spawn; the LAST call is the durable one.
 * - Listener failures are contained: an observer bug must never turn a healthy spawn into a
 *   failed turn (mirrors `ProcessSupervisor`'s own user-callback isolation).
 * - Generic over the supervisor shape so wrapping a full `ProcessSupervisor` (codex/opencode
 *   need `shutdownAll`/`activeCount`/`detectBackend`) preserves every other member — no casts.
 */
export function withProcessSpawnObserver<S extends SpawnManagedSurface>(
  supervisor: S,
  observe: DriverProcessSpawnListener,
): S {
  const innerSpawn = supervisor.spawnManaged.bind(supervisor);
  const observedSpawn = async (spec: ManagedSpawnSpec): Promise<ManagedProcessHandle> => {
    const handle = await innerSpawn(spec);
    try {
      observe({
        processRunId: handle.runId,
        logPath: handle.logPath,
        stderrPath: handle.stderrPath,
      });
    } catch {
      // Observer failures are isolated: the spawn succeeded and the driver must still get its
      // handle. The live-identity report is best-effort telemetry for the orchestrator.
    }
    return handle;
  };
  // Proxy (not object spread) so `this` binding, prototypes, getters and every non-spawn member
  // of the concrete supervisor are preserved exactly.
  return new Proxy(supervisor, {
    get(target, prop, receiver): unknown {
      if (prop === 'spawnManaged') {
        return observedSpawn;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}