import os from 'node:os';
import {
  ADAPTER_IDS,
  type AdapterDoctorStatus,
  type DoctorHostInfo,
  DoctorReportSchema,
  type DoctorReport,
  type GitDoctorStatus,
  type ProcessBackend,
  getEngineAvailability,
} from '@agent-delegate/contracts';
import type { ProbingDriverRegistryPort as DriverRegistry } from '../../ports/agent-driver.js';
import { buildScrubbedEnv } from '../../config/env-sanitizer.js';
import type {
  CodexQuotaClientPort as CodexQuotaClient,
  CommandProbeRunnerPort,
} from '../../ports/host-probe.js';
import type { MultiEngineQuotaProbePort } from '../../ports/quota-governor.js';
import {
  type DoctorControlProbeResult,
  type DoctorControlProbesReport,
  runDoctorControlProbes,
} from './doctor-control-probes.js';

export const DEFAULT_DOCTOR_PROBE_TIMEOUT_MS = 10_000;

export interface DoctorServiceOptions {
  readonly registry: DriverRegistry;
  readonly quotaClient: CodexQuotaClient;
  readonly multiEngineQuotaProbe?: MultiEngineQuotaProbePort;
  readonly probeRunner?: CommandProbeRunnerPort;
  readonly stateDir: string;
  readonly supervisorBackend: ProcessBackend;
  readonly sqliteWal: boolean;
  readonly env?: NodeJS.ProcessEnv;
  /** Home directory override forwarded to driver probes for deterministic auth-file discovery. */
  readonly userHomeDir?: string;
  /** Explicit git executable (defaults to `git` resolved via `PATH`). */
  readonly gitBinary?: string;
  /** Working directory for probe subprocesses (defaults to `os.tmpdir()`). */
  readonly probeCwd?: string;
  readonly defaultTimeoutMs?: number;
  readonly now?: () => string;
}

export interface DoctorScanOptions {
  readonly includeQuota?: boolean;
  readonly timeoutMs?: number;
}

export function detectWsl(
  release: string = os.release(),
  platform: string = process.platform,
): boolean {
  return platform === 'linux' && /microsoft/i.test(release);
}

function buildHostInfo(): DoctorHostInfo {
  return {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    nodeVersion: process.versions.node ?? process.version,
    isWsl: detectWsl(),
  };
}

/**
 * Startup + on-demand environment scanner (`DoctorReport`). Probes git and every registered
 * `AgentDriver` (`registry.probeAll`), optionally enriching the codex entry with a live quota
 * snapshot. Scans are single-flight; the latest successful report is cached in memory.
 */
export class DoctorService {
  private readonly registry: DriverRegistry;
  private readonly quotaClient: CodexQuotaClient;
  private readonly multiEngineQuotaProbe: MultiEngineQuotaProbePort | undefined;
  private readonly probeRunner: CommandProbeRunnerPort;
  private readonly stateDir: string;
  private readonly supervisorBackend: ProcessBackend;
  private readonly sqliteWal: boolean;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly userHomeDir: string | undefined;
  private readonly gitBinary: string;
  private readonly probeCwd: string;
  private readonly defaultTimeoutMs: number;
  private readonly now: () => string;

  private cached: DoctorReport | null = null;
  private cachedIncludesQuota = false;
  /**
   * `startedAt` of the scan that produced `cached`. Compared against a completing scan's own
   * `startedAt` so the "only the newest scan publishes" rule uses ONE clock baseline (scan
   * START times). Comparing against `cached.scannedAt` would be wrong: that is a COMPLETION
   * timestamp, so a quota scan whose base completed after its own start would always look
   * stale and its enrichment would never be cached.
   */
  private cachedStartedAt: string | null = null;
  private inflight: Promise<DoctorReport> | null = null;
  /** Effective probe budget (`timeoutMs`) of `inflight`; always set/cleared together with it. */
  private inflightTimeoutMs: number | null = null;
  /** Cancels `inflight`'s probe children when a stricter-budget caller supersedes it. */
  private inflightAbort: AbortController | null = null;
  private quotaInflight: Promise<DoctorReport> | null = null;
  /** Effective probe budget (`timeoutMs`) of `quotaInflight`; always set/cleared together with it. */
  private quotaInflightTimeoutMs: number | null = null;
  /** Cancels a superseded quota scan's enrichment phase (its base is aborted via inflightAbort). */
  private quotaInflightAbort: AbortController | null = null;
  private startupScanStarted = false;
  private disposed = false;
  private readonly disposalController = new AbortController();
  private readonly activeScanSignals = new Set<AbortSignal>();
  private disposePromise: Promise<void> | null = null;

  constructor(options: DoctorServiceOptions) {
    this.registry = options.registry;
    this.quotaClient = options.quotaClient;
    this.multiEngineQuotaProbe = options.multiEngineQuotaProbe;
    if (options.probeRunner === undefined) {
      throw new Error('DoctorService probeRunner port is not configured.');
    }
    this.probeRunner = options.probeRunner;
    this.stateDir = options.stateDir;
    this.supervisorBackend = options.supervisorBackend;
    this.sqliteWal = options.sqliteWal;
    this.env = options.env;
    this.userHomeDir = options.userHomeDir;
    this.gitBinary = options.gitBinary ?? 'git';
    this.probeCwd = options.probeCwd ?? os.tmpdir();
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_DOCTOR_PROBE_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Latest completed report, or `null` before the first successful scan. */
  getCachedReport(): DoctorReport | null {
    return this.cached;
  }

  /** Executes deterministic zero-I/O empty-diff and planted-bug regression control probes. */
  runControlProbes(): DoctorControlProbesReport {
    const report: DoctorControlProbesReport = runDoctorControlProbes();
    const _probeCheck: readonly DoctorControlProbeResult[] = report.probes;
    return { ok: report.ok, probes: _probeCheck };
  }

  /** Signal aborted synchronously when `dispose()` is invoked (used to cascade shutdown to `ModelProbeService`). */
  getDisposalSignal(): AbortSignal {
    return this.disposalController.signal;
  }

  /**
   * Runs (or joins) a scan. Concurrent callers share the same in-flight promise; `opts` of the
   * first caller win for a joined scan — EXCEPT that an `includeQuota` request never receives a
   * quota-less report: it waits for the in-flight base scan and then enriches it with a live
   * quota snapshot (so `POST /api/doctor/scan {includeQuota:true}` racing the fire-and-forget
   * startup scan still returns quota).
   *
   * A caller-specified `timeoutMs` bounds the caller's wait: an in-flight scan is joined ONLY
   * when the caller's effective budget is >= the in-flight scan's budget. A stricter budget
   * starts a NEW scan bounded by the caller's `timeoutMs` and SUPERSEDES the looser one: the
   * superseded scan's probe children are aborted (killed promptly, not left to run out their
   * looser budget) and it never publishes to the cache. So e.g. a `timeoutMs: 1500` request
   * racing the default-budget (10s) startup scan with a hung probe answers in ~1.5s and the
   * startup scan's hung child is reaped immediately instead of lingering for 10s.
   */
  scan(opts: DoctorScanOptions = {}): Promise<DoctorReport> {
    if (this.disposed) {
      const controller = new AbortController();
      controller.abort();
      return this.performScan(opts, controller.signal);
    }
    if (opts.includeQuota === true) {
      return this.scanWithQuota(opts);
    }
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    if (
      this.inflight !== null &&
      this.inflightTimeoutMs !== null &&
      timeoutMs >= this.inflightTimeoutMs
    ) {
      return this.inflight;
    }
    // Superseding: kill the abandoned scan's probe children promptly instead of letting them
    // run to their (looser) budget — a hung `--version` child must not outlive the scan that
    // spawned it by seconds after a stricter-budget caller replaced that scan.
    this.inflightAbort?.abort();
    const controller = new AbortController();
    this.activeScanSignals.add(controller.signal);
    const startedAt = this.now();
    const promise = this.performScan(opts, controller.signal).then((report) => {
      if (controller.signal.aborted) {
        // A superseded scan never publishes: its report is stale by construction and its
        // adapters carry ABORTED diagnostics. Return it to the (already-waiting) caller only.
        return report;
      }
      this.publishCacheIfNewest(report, startedAt, false);
      return report;
    });
    const tracked: Promise<DoctorReport> = promise.finally(() => {
      this.activeScanSignals.delete(controller.signal);
      if (this.inflight === tracked) {
        this.inflight = null;
        this.inflightTimeoutMs = null;
        this.inflightAbort = null;
      }
    });
    this.inflight = tracked;
    this.inflightTimeoutMs = timeoutMs;
    this.inflightAbort = controller;
    return tracked;
  }

  /**
   * Quota-bearing scan. Single-flight among quota callers with an equal-or-looser budget; a
   * concurrently running base scan is awaited (never duplicated) and then enriched when the
   * caller's budget allows waiting for it, so the expensive adapter probe round happens at
   * most once even when the startup scan and a quota scan overlap. A stricter caller budget
   * neither joins the quota in-flight nor waits on the looser base scan — it starts a fresh
   * base scan bounded by the caller's `timeoutMs` and enriches that.
   */
  private scanWithQuota(opts: DoctorScanOptions): Promise<DoctorReport> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    if (
      this.quotaInflight !== null &&
      this.quotaInflightTimeoutMs !== null &&
      timeoutMs >= this.quotaInflightTimeoutMs
    ) {
      return this.quotaInflight;
    }
    // A stricter quota caller supersedes the looser quota in-flight: cancel its enrichment
    // phase. The base scan is aborted by scan() below when it too is superseded.
    this.quotaInflightAbort?.abort();
    const quotaController = new AbortController();
    this.activeScanSignals.add(quotaController.signal);
    const base =
      this.inflight !== null &&
      this.inflightTimeoutMs !== null &&
      timeoutMs >= this.inflightTimeoutMs
        ? this.inflight
        : this.scan({ ...opts, includeQuota: false });
    const startedAt = this.now();
    const promise = base
      .then((report) => {
        if (quotaController.signal.aborted) {
          // Superseded quota scan: skip the (now pointless) quota child spawn entirely.
          return report;
        }
        return this.enrichWithQuota(report, opts, quotaController.signal);
      })
      .then((report) => {
        if (quotaController.signal.aborted) {
          return report;
        }
        this.publishCacheIfNewest(report, startedAt, true);
        return report;
      });
    const tracked: Promise<DoctorReport> = promise.finally(() => {
      this.activeScanSignals.delete(quotaController.signal);
      if (this.quotaInflight === tracked) {
        this.quotaInflight = null;
        this.quotaInflightTimeoutMs = null;
        this.quotaInflightAbort = null;
      }
    });
    this.quotaInflight = tracked;
    this.quotaInflightTimeoutMs = timeoutMs;
    this.quotaInflightAbort = quotaController;
    return tracked;
  }

  /**
   * Publishes a completed report to the cache unless a scan started LATER already published
   * (or the current cache was produced by a later scan). Keeps a superseded looser-budget scan
   * from clobbering the fresher report of the stricter-budget scan that replaced it, while
   * preserving the plain sequential last-writer-wins behaviour.
   */
  /**
   * Publishes a completed report to the cache unless a scan started LATER already published.
   * Both sides of the comparison are scan START timestamps (`startedAt` captured when each
   * scan began), never completion timestamps: a quota scan starts before its base completes,
   * so comparing against the base's `scannedAt` would wrongly suppress every enrichment.
   * This keeps a superseded looser-budget scan from clobbering the fresher report of the
   * stricter-budget scan that replaced it, while preserving sequential last-writer-wins.
   */
  private publishCacheIfNewest(
    report: DoctorReport,
    startedAt: string,
    includesQuota: boolean,
  ): void {
    if (
      this.cached !== null &&
      this.cachedStartedAt !== null &&
      Date.parse(this.cachedStartedAt) > Date.parse(startedAt)
    ) {
      return;
    }
    this.cached = report;
    this.cachedIncludesQuota = includesQuota;
    this.cachedStartedAt = startedAt;
  }

  private async applyMultiEngineQuota(
    adapters: readonly AdapterDoctorStatus[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<AdapterDoctorStatus[]> {
    if (!this.multiEngineQuotaProbe || signal?.aborted) return [...adapters];
    try {
      const o = { timeoutMs, ...(signal ? { signal } : {}) };
      const byId = new Map(
        (await this.multiEngineQuotaProbe.probeAllEngines(o)).map((s) => [s.adapterId, s]),
      );
      const fetchedAt = this.now();
      return adapters.map((e) => {
        const s = e.quota ? null : byId.get(e.adapterId);
        if (!s || (!s.blocked && !s.usedPercent5h && s.source === 'local_sliding_window')) return e;
        const u = s.usedPercent5h;
        const quota = {
          adapterId: e.adapterId,
          fetchedAt,
          secondary: null,
          blockPercent: 95,
          blocked: s.blocked,
          primary: { usedPercent: u, windowDurationMins: 300, resetsAt: s.resetsAt },
          recommendedMaxParallel: s.blocked ? 0 : u >= 85 ? 1 : u >= 70 ? 2 : 4,
          blockedReason: s.blocked ? `${e.adapterId} quota exhausted (${s.source})` : null,
        };
        return { ...e, quota };
      });
    } catch {
      return [...adapters];
    }
  }

  private async enrichWithQuota(
    report: DoctorReport,
    opts: DoctorScanOptions,
    signal?: AbortSignal,
  ): Promise<DoctorReport> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const quota = await this.quotaClient.fetchQuota({
      timeoutMs,
      ...(signal !== undefined ? { signal } : {}),
      ...(this.env !== undefined ? { env: this.env } : {}),
      ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
    });
    let adapters = report.adapters;
    if (quota !== null) {
      adapters = adapters.map((entry) =>
        entry.adapterId === 'codex' ? { ...entry, quota } : entry,
      );
    }
    adapters = await this.applyMultiEngineQuota(adapters, timeoutMs, signal);
    if (adapters === report.adapters) {
      return report;
    }
    return DoctorReportSchema.parse({ ...report, adapters });
  }

  /**
   * Returns the cached report when available, otherwise triggers (or joins) a scan on demand.
   * Used by `GET /api/doctor` so the first call never fails with `DOCTOR_NOT_SCANNED`.
   * An `includeQuota` request never returns a quota-less cache: it triggers a quota-bearing
   * scan (which reuses any in-flight base scan) instead.
   */
  async getOrScan(opts: DoctorScanOptions = {}): Promise<DoctorReport> {
    if (this.cached !== null && !(opts.includeQuota === true && !this.cachedIncludesQuota)) {
      return this.cached;
    }
    return this.scan(opts);
  }

  /**
   * Fire-and-forget startup scan. Never throws; a failed startup scan simply leaves the cache
   * empty so a later `GET /api/doctor` can retry on demand. Idempotent (only the first call
   * starts a scan).
   */
  startStartupScan(): Promise<DoctorReport> {
    if (this.startupScanStarted) {
      if (this.inflight !== null) {
        return this.inflight;
      }
      return this.cached !== null
        ? Promise.resolve(this.cached)
        : this.scan({ includeQuota: false });
    }
    this.startupScanStarted = true;
    const promise = this.inflight ?? this.scan({ includeQuota: false });
    promise.catch(() => {
      // Startup scan failures are non-fatal; the next GET /api/doctor retries on demand.
    });
    return promise;
  }

  /**
   * Aborts any in-flight base or quota doctor scans synchronously (invoked on daemon shutdown)
   * and returns a promise that resolves once all aborted probe child trees have been reaped.
   */
  dispose(): Promise<void> {
    this.disposed = true;
    this.disposalController.abort();
    this.inflightAbort?.abort();
    this.quotaInflightAbort?.abort();
    if (this.disposePromise !== null) {
      return this.disposePromise;
    }
    const signals = Array.from(this.activeScanSignals);
    const pendingScans = [this.inflight, this.quotaInflight].filter(
      (p): p is Promise<DoctorReport> => p !== null,
    );
    this.disposePromise = Promise.allSettled([
      ...signals.map((sig) => this.probeRunner.awaitAbortedProbes(sig, 2000)),
      ...pendingScans,
    ]).then(() => {});
    return this.disposePromise;
  }

  private async probeGit(timeoutMs: number, signal?: AbortSignal): Promise<GitDoctorStatus> {
    const executablePath = pathLikeBinary(this.gitBinary) ? this.gitBinary : 'git';
    const res = await this.probeRunner.runProbeCommand({
      binary: this.gitBinary,
      args: ['--version'],
      env: buildScrubbedEnv(undefined, this.env ?? process.env),
      cwd: this.probeCwd,
      timeoutMs,
      signal,
    });
    if (!res.ok) {
      if (res.code === 'ABORTED' || signal?.aborted === true) {
        return {
          installed: false,
          executablePath: null,
          version: null,
          error: 'git --version probe aborted (scan superseded by a stricter-budget caller).',
        };
      }
      if (res.code === 'TIMEOUT') {
        return {
          installed: false,
          executablePath: null,
          version: null,
          error: `git --version timed out after ${timeoutMs}ms.`,
        };
      }
      if (res.code === 'ENOENT') {
        return {
          installed: false,
          executablePath: null,
          version: null,
          error: `git executable not found (${this.gitBinary}).`,
        };
      }
      const errMsg = res.error ?? res.code;
      return {
        installed: false,
        executablePath: null,
        version: null,
        error: `git --version failed: ${errMsg.split('\n')[0] ?? errMsg}`,
      };
    }
    const match = /git version (\S+)/.exec(res.stdout);
    return {
      installed: true,
      executablePath,
      version: match?.[1] ?? res.stdout.trim(),
    };
  }

  private async performScan(opts: DoctorScanOptions, signal?: AbortSignal): Promise<DoctorReport> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const probeOpts = {
      timeoutMs,
      cwd: this.probeCwd,
      ...(this.env !== undefined ? { env: this.env } : {}),
      ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
    };

    // The ambient abort context lets probeCliVersion (in any driver) kill its probe child the
    // moment this scan is superseded, without changing the frozen DriverProbeOptions contract.
    const probeRound = (): Promise<AdapterDoctorStatus[]> =>
      signal !== undefined
        ? this.probeRunner.withProbeAbortSignal(signal, () => this.registry.probeAll(probeOpts))
        : this.registry.probeAll(probeOpts);
    const [adapters, git] = await Promise.all([probeRound(), this.probeGit(timeoutMs, signal)]);

    let enriched: AdapterDoctorStatus[] = adapters;
    if (opts.includeQuota && !signal?.aborted) {
      const quota = await this.quotaClient.fetchQuota({
        timeoutMs,
        ...(this.env !== undefined ? { env: this.env } : {}),
        ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      if (quota !== null) {
        enriched = adapters.map((entry) =>
          entry.adapterId === 'codex' ? { ...entry, quota } : entry,
        );
      }
      enriched = await this.applyMultiEngineQuota(enriched, timeoutMs, signal);
    }

    const readyAdapterCount = countReadyAdapters(enriched);
    const totalAdapterCount = enriched.length;
    const controlProbes = this.runControlProbes();
    const ok = computeDoctorOk({ git, adapters: enriched }) && controlProbes.ok;
    return DoctorReportSchema.parse({
      ok,
      scannedAt: this.now(),
      host: buildHostInfo(),
      supervisorBackend: this.supervisorBackend,
      sqliteWal: this.sqliteWal,
      stateDir: this.stateDir,
      git,
      adapters: enriched,
      readyAdapterCount,
      totalAdapterCount,
      controlProbes,
    });
  }
}

/**
 * Counts adapters that can actually accept a run: installed, authenticated and not blocked
 * by a probe error or a known exhausted quota.
 */
export function countReadyAdapters(adapters: readonly AdapterDoctorStatus[]): number {
  return adapters.filter((entry) => getEngineAvailability(entry).usable).length;
}

/**
 * `ok` ⇔ git is installed, all canonical adapters are reported, and at least 1 adapter is
 * installed without a probe error. Real workstations typically install 1–2 CLIs rather than all;
 * per-adapter availability is surfaced via `readyAdapterCount / totalAdapterCount`.
 */
export function computeDoctorOk(input: {
  readonly git: GitDoctorStatus;
  readonly adapters: readonly AdapterDoctorStatus[];
}): boolean {
  if (!input.git.installed) {
    return false;
  }
  if (input.adapters.length !== ADAPTER_IDS.length) {
    return false;
  }
  return countReadyAdapters(input.adapters) >= 1;
}

function pathLikeBinary(binary: string): boolean {
  return binary.includes('/') || binary.includes('\\');
}
