import {
  ADAPTER_IDS,
  type AdapterDoctorStatus,
  AdapterDoctorStatusSchema,
  type AdapterId,
  AdapterIdSchema,
  DriverCapabilitiesSchema,
} from '@agent-delegate/contracts';
import { assertSafeSessionId } from '../../../domain/runs/session-and-failure-policy.js';
import {
  type AgentDriver,
  DriverNotFoundError,
  type DriverProbeOptions,
  DriverRegistryError,
} from './types.js';

/**
 * Registry managing all available `AgentDriver` implementations in deterministic `ADAPTER_IDS` order.
 */
export class DriverRegistry {
  private readonly drivers = new Map<AdapterId, AgentDriver>();

  register(driver: AgentDriver, opts?: { readonly replace?: boolean }): void {
    const adapterId = AdapterIdSchema.parse(driver.adapterId);
    DriverCapabilitiesSchema.parse(driver.capabilities);

    if (this.drivers.has(adapterId) && opts?.replace !== true) {
      throw new DriverRegistryError(
        'DUPLICATE_DRIVER',
        `An AgentDriver is already registered for adapter "${adapterId}".`,
        { adapterId },
      );
    }

    this.drivers.set(adapterId, driver);
  }

  unregister(adapterId: AdapterId): boolean {
    const validId = AdapterIdSchema.parse(adapterId);
    return this.drivers.delete(validId);
  }

  get(adapterId: AdapterId): AgentDriver | undefined {
    const validId = AdapterIdSchema.parse(adapterId);
    return this.drivers.get(validId);
  }

  require(adapterId: AdapterId): AgentDriver {
    const validId = AdapterIdSchema.parse(adapterId);
    const driver = this.drivers.get(validId);
    if (driver === undefined) {
      throw new DriverNotFoundError(validId);
    }
    return driver;
  }

  has(adapterId: AdapterId): boolean {
    const validId = AdapterIdSchema.parse(adapterId);
    return this.drivers.has(validId);
  }

  /**
   * Lists registered drivers in canonical `ADAPTER_IDS` order (`claude-code`, `codex`, `opencode`, `pi`).
   */
  list(): readonly AgentDriver[] {
    const ordered: AgentDriver[] = [];
    for (const id of ADAPTER_IDS) {
      const driver = this.drivers.get(id);
      if (driver !== undefined) {
        ordered.push(driver);
      }
    }
    return ordered;
  }

  listAdapterIds(): readonly AdapterId[] {
    return this.list().map((d) => d.adapterId);
  }

  /**
   * Probes all registered drivers concurrently and returns schema-validated `AdapterDoctorStatus`
   * entries in deterministic `ADAPTER_IDS` order. A throwing driver is captured safely as an
   * unavailable status rather than aborting the scan.
   */
  async probeAll(opts?: DriverProbeOptions): Promise<AdapterDoctorStatus[]> {
    const ordered = this.list();
    return Promise.all(
      ordered.map(async (driver) => {
        try {
          const status = await driver.probe(opts);
          return AdapterDoctorStatusSchema.parse(status);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return AdapterDoctorStatusSchema.parse({
            adapterId: driver.adapterId,
            installed: false,
            executablePath: null,
            version: null,
            authStatus: 'unknown',
            availableModels: [],
            capabilities: { ...driver.capabilities },
            error: message.length > 0 ? message : 'Driver probe threw an unexpected error.',
          });
        }
      }),
    );
  }

  /**
   * Disposes session state across all registered drivers using `Promise.allSettled` so a failure
   * in one adapter never skips cleanup in other adapters.
   */
  async disposeSession(sessionId: string): Promise<void> {
    const safeSessionId = assertSafeSessionId(sessionId);
    const ordered = this.list();
    const results = await Promise.allSettled(
      ordered.map((driver) => driver.disposeSession(safeSessionId)),
    );
    const errors: unknown[] = [];
    for (const res of results) {
      if (res.status === 'rejected') {
        errors.push(res.reason);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        `Failed to dispose session "${safeSessionId}" in ${errors.length} drivers.`,
      );
    }
  }
}
