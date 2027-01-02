import path from 'node:path';
import {
  ADAPTER_IDS,
  type AdapterDoctorStatus,
  type AdapterId,
  type DriversModelsResponse,
  DriversModelsResponseSchema,
} from '@agent-delegate/contracts';
import { awaitAbortedProbes, withProbeAbortSignal } from '../../config/probe-runner.js';
import type { AgentDriverRegistryPort as DriverRegistry } from '../../ports/agent-driver.js';
import type { DoctorReportSourcePort as DoctorService } from '../../ports/host-probe.js';
import type { CodexQuotaClient } from './codex-quota-client.js';
import { probeAdapterEngineEntry } from './model-probe-engines.js';
import { probeMagpieCatalogIntegration } from './magpie-catalog-probe.js';
import { probeAntigravityIntegration, probeCursorIntegration } from './model-probe-integrations.js';
import { type ProbeResolvedPaths, resolveModelProbePaths } from './model-probe-parsers.js';

const DEFAULT_MODEL_PROBE_CACHE_TTL_MS = 120_000;
const MAX_MODEL_PROBE_CACHE_ENTRIES = 16;
const DEFAULT_MODEL_PROBE_TIMEOUT_MS = 4_000;
const DEFAULT_LOCAL_PROBE_TIMEOUT_MS = 800;

interface ModelProbeServiceOptions {
  readonly registry: DriverRegistry;
  readonly doctorService?: DoctorService;
  readonly quotaClient?: CodexQuotaClient;
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly now?: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly probeTimeoutMs?: number;
  readonly localProbeTimeoutMs?: number;
  readonly cacheTtlMs?: number;
  readonly platform?: NodeJS.Platform;
}

interface GetModelsOptions {
  readonly refresh?: boolean;
  readonly workspacePath?: string | null;
  /** Prefer any fresh cached probe immediately and refresh the workspace key asynchronously. */
  readonly preferCached?: boolean;
}

interface CacheEntry {
  readonly key: string;
  readonly expiresAtMs: number;
  readonly seq: number;
  readonly value: DriversModelsResponse;
}

export class ModelProbeService {
  private readonly registry: DriverRegistry;
  private readonly doctorService?: DoctorService;
  private readonly quotaClient?: CodexQuotaClient;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly userHomeDir?: string;
  private readonly now: () => string;
  private readonly fetchImpl: typeof fetch;
  private readonly probeTimeoutMs: number;
  private readonly hasExplicitProbeTimeout: boolean;
  private readonly localProbeTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly platform: NodeJS.Platform;

  private readonly cacheByKey = new Map<string, CacheEntry>();
  private latestCacheKey: string | null = null;
  private readonly inflight = new Map<string, Promise<DriversModelsResponse>>();
  private readonly inflightRefresh = new Map<string, Promise<DriversModelsResponse>>();
  private readonly scheduledBackgroundRefreshes = new Map<string, ReturnType<typeof setTimeout>>();
  private probeSeq = 0;
  private disposed = false;
  private readonly disposalController = new AbortController();
  private readonly activeProbeSignals = new Set<AbortSignal>();
  private disposePromise: Promise<void> | null = null;

  constructor(options: ModelProbeServiceOptions) {
    this.registry = options.registry;
    if (options.doctorService !== undefined) {
      this.doctorService = options.doctorService;
      const doctorSignal =
        typeof (options.doctorService as { getDisposalSignal?: () => AbortSignal })
          .getDisposalSignal === 'function'
          ? (options.doctorService as { getDisposalSignal: () => AbortSignal }).getDisposalSignal()
          : undefined;
      if (doctorSignal !== undefined) {
        if (doctorSignal.aborted) {
          this.disposed = true;
          this.disposalController.abort();
        } else {
          doctorSignal.addEventListener(
            'abort',
            () => {
              this.disposed = true;
              this.disposalController.abort();
            },
            { once: true },
          );
        }
      }
    }
    if (options.quotaClient !== undefined) {
      this.quotaClient = options.quotaClient;
    }
    if (options.env !== undefined) {
      this.env = options.env;
    }
    if (options.userHomeDir !== undefined) {
      this.userHomeDir = options.userHomeDir;
    }
    this.now = options.now ?? (() => new Date().toISOString());
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hasExplicitProbeTimeout = options.probeTimeoutMs !== undefined;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_MODEL_PROBE_TIMEOUT_MS;
    this.localProbeTimeoutMs = Math.min(
      options.localProbeTimeoutMs ?? DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
      DEFAULT_LOCAL_PROBE_TIMEOUT_MS,
    );
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_MODEL_PROBE_CACHE_TTL_MS;
    this.platform = options.platform ?? process.platform;
  }

  getCachedModels(workspacePath?: string | null): DriversModelsResponse | null {
    const normalizedKey =
      typeof workspacePath === 'string' && workspacePath.trim().length > 0
        ? path.resolve(workspacePath.trim())
        : null;
    if (normalizedKey !== null) {
      const exact = this.cacheByKey.get(normalizedKey);
      if (exact !== undefined) {
        return exact.value;
      }
    }
    const globalEntry = this.cacheByKey.get('');
    if (globalEntry !== undefined) {
      return globalEntry.value;
    }
    if (this.latestCacheKey !== null) {
      return this.cacheByKey.get(this.latestCacheKey)?.value ?? null;
    }
    return null;
  }

  private cancelScheduledBackgroundRefreshes(): void {
    for (const timer of this.scheduledBackgroundRefreshes.values()) {
      clearTimeout(timer);
    }
    this.scheduledBackgroundRefreshes.clear();
  }

  clearCache(): void {
    this.cancelScheduledBackgroundRefreshes();
    this.cacheByKey.clear();
    this.latestCacheKey = null;
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.disposalController.abort();
    this.cancelScheduledBackgroundRefreshes();
    if (this.disposePromise !== null) {
      return this.disposePromise;
    }
    const signals = Array.from(this.activeProbeSignals);
    const pending = [...this.inflight.values(), ...this.inflightRefresh.values()];
    this.disposePromise = Promise.allSettled([
      ...signals.map((sig) => awaitAbortedProbes(sig, 2000)),
      ...pending,
    ]).then(() => {});
    return this.disposePromise;
  }

  async getModels(opts: GetModelsOptions = {}): Promise<DriversModelsResponse> {
    const workspacePath =
      typeof opts.workspacePath === 'string' && opts.workspacePath.trim().length > 0
        ? path.resolve(opts.workspacePath.trim())
        : null;
    const cacheKey = workspacePath ?? '';
    const refresh = opts.refresh === true;

    const nowMs = Date.now();
    const cachedExact = this.cacheByKey.get(cacheKey);
    if (!refresh && cachedExact !== undefined && nowMs < cachedExact.expiresAtMs) {
      return DriversModelsResponseSchema.parse({
        ...cachedExact.value,
        cached: true,
      });
    }

    if (!refresh && opts.preferCached === true && !this.disposed) {
      const fallbackEntry =
        cachedExact ??
        this.cacheByKey.get('') ??
        (this.latestCacheKey !== null ? this.cacheByKey.get(this.latestCacheKey) : undefined);
      if (fallbackEntry !== undefined) {
        const needsRefresh = cachedExact === undefined || nowMs >= cachedExact.expiresAtMs;
        if (
          needsRefresh &&
          !this.inflight.has(cacheKey) &&
          !this.inflightRefresh.has(cacheKey) &&
          !this.scheduledBackgroundRefreshes.has(cacheKey)
        ) {
          const timer = setTimeout(() => {
            this.scheduledBackgroundRefreshes.delete(cacheKey);
            if (this.disposed) {
              return;
            }
            const latestExact = this.cacheByKey.get(cacheKey);
            const isFreshNow = latestExact !== undefined && Date.now() < latestExact.expiresAtMs;
            if (isFreshNow || this.inflight.has(cacheKey) || this.inflightRefresh.has(cacheKey)) {
              return;
            }
            const forceRefresh = latestExact !== undefined && Date.now() >= latestExact.expiresAtMs;
            void this.getModels({
              workspacePath,
              refresh: forceRefresh,
            }).catch(() => {});
          }, 0);
          timer.unref?.();
          this.scheduledBackgroundRefreshes.set(cacheKey, timer);
        }
        return DriversModelsResponseSchema.parse({
          ...fallbackEntry.value,
          cached: true,
        });
      }
    }

    if (this.disposed) {
      return this.runFullProbe(workspacePath, this.disposalController.signal);
    }

    const inflightMap = refresh ? this.inflightRefresh : this.inflight;
    const existing = inflightMap.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }

    const probeController = new AbortController();
    const onDisposeAbort = (): void => {
      probeController.abort();
    };
    if (this.disposalController.signal.aborted) {
      probeController.abort();
    } else {
      this.disposalController.signal.addEventListener('abort', onDisposeAbort, { once: true });
    }
    this.activeProbeSignals.add(probeController.signal);

    const seq = ++this.probeSeq;
    const promise = withProbeAbortSignal(probeController.signal, () =>
      this.runFullProbe(workspacePath, probeController.signal),
    )
      .then((response) => {
        const currentEntry = this.cacheByKey.get(cacheKey);
        if (
          !probeController.signal.aborted &&
          (currentEntry === undefined || seq >= currentEntry.seq)
        ) {
          this.cacheByKey.delete(cacheKey);
          this.cacheByKey.set(cacheKey, {
            key: cacheKey,
            expiresAtMs: Date.now() + this.cacheTtlMs,
            seq,
            value: response,
          });
          this.latestCacheKey = cacheKey;
          while (this.cacheByKey.size > MAX_MODEL_PROBE_CACHE_ENTRIES) {
            const oldestKey = this.cacheByKey.keys().next().value;
            if (oldestKey === undefined) break;
            this.cacheByKey.delete(oldestKey);
          }
        }
        return response;
      })
      .finally(() => {
        this.disposalController.signal.removeEventListener('abort', onDisposeAbort);
        this.activeProbeSignals.delete(probeController.signal);
        if (inflightMap.get(cacheKey) === promise) {
          inflightMap.delete(cacheKey);
        }
      });

    inflightMap.set(cacheKey, promise);
    return promise;
  }

  private async probeDriverSafe(
    adapterId: AdapterId,
    includeQuota: boolean,
    paths: ProbeResolvedPaths,
    timeoutMs: number = this.probeTimeoutMs,
  ): Promise<AdapterDoctorStatus> {
    const driver = this.registry.get(adapterId);
    if (driver === undefined) {
      const cachedAdapter = this.doctorService
        ?.getCachedReport()
        ?.adapters.find((a) => a.adapterId === adapterId);
      if (cachedAdapter !== undefined) {
        return cachedAdapter;
      }
      return {
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        capabilities: {
          interactiveApproval: false,
          mcpStreamableHttp: false,
          mcpStdio: false,
          persistentProcess: false,
        },
        error: `No driver registered for adapter "${adapterId}".`,
      };
    }

    try {
      return await driver.probe({
        env: paths.env,
        userHomeDir: paths.home,
        timeoutMs,
        includeQuota,
      });
    } catch (err) {
      return {
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        capabilities: driver.capabilities,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async runFullProbe(
    workspacePath: string | null,
    signal: AbortSignal,
  ): Promise<DriversModelsResponse> {
    const paths = resolveModelProbePaths(this.env, this.userHomeDir);
    const probedAt = this.now();
    const engineDeps = {
      probeDriverSafe: (
        adapterId: AdapterId,
        includeQuota: boolean,
        p: ProbeResolvedPaths,
        timeoutMs?: number,
      ) => this.probeDriverSafe(adapterId, includeQuota, p, timeoutMs),
      ...(this.quotaClient !== undefined ? { quotaClient: this.quotaClient } : {}),
      fetchImpl: this.fetchImpl,
      probeTimeoutMs: this.probeTimeoutMs,
      hasExplicitProbeTimeout: this.hasExplicitProbeTimeout,
      localProbeTimeoutMs: this.localProbeTimeoutMs,
    };

    const [engines, cursorProbe, antigravityProbe, magpieCatalog] = await Promise.all([
      Promise.all(
        ADAPTER_IDS.map((adapterId) =>
          probeAdapterEngineEntry({
            adapterId,
            workspacePath,
            paths,
            probedAt,
            signal,
            deps: engineDeps,
          }),
        ),
      ),
      probeCursorIntegration({
        paths,
        probedAt,
        probeTimeoutMs: this.probeTimeoutMs,
        platform: this.platform,
        signal,
      }),
      probeAntigravityIntegration({
        paths,
        probedAt,
        probeTimeoutMs: this.probeTimeoutMs,
        platform: this.platform,
        signal,
      }),
      probeMagpieCatalogIntegration(workspacePath, paths, {
        fetchImpl: this.fetchImpl,
        localProbeTimeoutMs: this.localProbeTimeoutMs,
        signal,
      }),
    ]);

    return DriversModelsResponseSchema.parse({
      probedAt,
      cached: false,
      engines,
      readonlyIntegrations: [cursorProbe, antigravityProbe],
      ...(magpieCatalog.detected ? { magpieCatalog } : {}),
    });
  }
}
