import { execFile } from 'node:child_process';
import os from 'node:os';
import {
  type AdapterDoctorStatus,
  type DoctorHostInfo,
  DoctorReportSchema,
  type DoctorReport,
  type GitDoctorStatus,
  type ProcessBackend,
} from '@agent-delegate/shared';
import type { DriverRegistry } from '../drivers/core/driver-registry.js';
import type { CodexQuotaClient } from './codex-quota-client.js';

export const DEFAULT_DOCTOR_PROBE_TIMEOUT_MS = 10_000;

export interface DoctorServiceOptions {
  readonly registry: DriverRegistry;
  readonly quotaClient: CodexQuotaClient;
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

export function detectWsl(release: string = os.release(), platform: string = process.platform): boolean {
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
  private inflight: Promise<DoctorReport> | null = null;
  /** Effective probe budget (`timeoutMs`) of `inflight`; always set/cleared together with it. */
  private inflightTimeoutMs: number | null = null;
  private quotaInflight: Promise<DoctorReport> | null = null;
  /** Effective probe budget (`timeoutMs`) of `quotaInflight`; always set/cleared together with it. */
  private quotaInflightTimeoutMs: number | null = null;
  private startupScanStarted = false;

  constructor(options: DoctorServiceOptions) {
    this.registry = options.registry;
    this.quotaClient = options.quotaClient;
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

  /**
   * Runs (or joins) a scan. Concurrent callers share the same in-flight promise; `opts` of the
   * first caller win for a joined scan — EXCEPT that an `includeQuota` request never receives a
   * quota-less report: it waits for the in-flight base scan and then enriches it with a live
   * quota snapshot (so `POST /api/doctor/scan {includeQuota:true}` racing the fire-and-forget
   * startup scan still returns quota).
   *
   * A caller-specified `timeoutMs` bounds the caller's wait: an in-flight scan is joined ONLY
   * when the caller's effective budget is >= the in-flight scan's budget. A stricter budget
   * starts a NEW scan bounded by the caller's `timeoutMs` (the abandoned scan keeps running to
   * its own deadline and only refreshes the cache if it is still the latest report), so e.g. a
   * `timeoutMs: 1500` request racing the default-budget (10s) startup scan with a hung probe
   * answers in ~1.5s instead of joining the full 10s wait.
   */
  scan(opts: DoctorScanOptions = {}): Promise<DoctorReport> {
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
    const startedAt = this.now();
    const promise = this.performScan(opts).then((report) => {
      this.publishCacheIfNewest(report, startedAt, false);
      return report;
    });
    const tracked: Promise<DoctorReport> = promise.finally(() => {
      if (this.inflight === tracked) {
        this.inflight = null;
        this.inflightTimeoutMs = null;
      }
    });
    this.inflight = tracked;
    this.inflightTimeoutMs = timeoutMs;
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
    const base =
      this.inflight !== null && this.inflightTimeoutMs !== null && timeoutMs >= this.inflightTimeoutMs
        ? this.inflight
        : this.scan({ ...opts, includeQuota: false });
    const startedAt = this.now();
    const promise = base
      .then((report) => this.enrichWithQuota(report, opts))
      .then((report) => {
        this.publishCacheIfNewest(report, startedAt, true);
        return report;
      });
    const tracked: Promise<DoctorReport> = promise.finally(() => {
      if (this.quotaInflight === tracked) {
        this.quotaInflight = null;
        this.quotaInflightTimeoutMs = null;
      }
    });
    this.quotaInflight = tracked;
    this.quotaInflightTimeoutMs = timeoutMs;
    return tracked;
  }

  /**
   * Publishes a completed report to the cache unless a scan started LATER already published
   * (or the current cache was produced by a later scan). Keeps a superseded looser-budget scan
   * from clobbering the fresher report of the stricter-budget scan that replaced it, while
   * preserving the plain sequential last-writer-wins behaviour.
   */
  private publishCacheIfNewest(report: DoctorReport, startedAt: string, includesQuota: boolean): void {
    if (this.cached !== null && Date.parse(this.cached.scannedAt) > Date.parse(startedAt)) {
      return;
    }
    this.cached = report;
    this.cachedIncludesQuota = includesQuota;
  }

  private async enrichWithQuota(report: DoctorReport, opts: DoctorScanOptions): Promise<DoctorReport> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const quota = await this.quotaClient.fetchQuota({
      timeoutMs,
      ...(this.env !== undefined ? { env: this.env } : {}),
      ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
    });
    if (quota === null) {
      return report;
    }
    const adapters = report.adapters.map((entry) => (entry.adapterId === 'codex' ? { ...entry, quota } : entry));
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
      return this.cached !== null ? Promise.resolve(this.cached) : this.scan({ includeQuota: false });
    }
    this.startupScanStarted = true;
    const promise = this.inflight ?? this.scan({ includeQuota: false });
    promise.catch(() => {
      // Startup scan failures are non-fatal; the next GET /api/doctor retries on demand.
    });
    return promise;
  }

  private probeGit(timeoutMs: number): Promise<GitDoctorStatus> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (status: GitDoctorStatus): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(status);
        }
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({
          installed: false,
          executablePath: null,
          version: null,
          error: `git --version timed out after ${timeoutMs}ms.`,
        });
      }, timeoutMs);
      timer.unref?.();

      const executablePath = pathLikeBinary(this.gitBinary) ? this.gitBinary : 'git';
      const child = execFile(
        this.gitBinary,
        ['--version'],
        { cwd: this.probeCwd, env: this.env ?? process.env, timeout: 0 },
        (err, stdout) => {
          if (err) {
            const code = (err as NodeJS.ErrnoException).code;
            finish({
              installed: false,
              executablePath: null,
              version: null,
              error:
                code === 'ENOENT'
                  ? `git executable not found (${this.gitBinary}).`
                  : `git --version failed: ${err.message.split('\n')[0] ?? err.message}`,
            });
            return;
          }
          const match = /git version (\S+)/.exec(stdout);
          finish({
            installed: true,
            executablePath,
            version: match?.[1] ?? stdout.trim(),
          });
        },
      );
      child.once('error', (err: NodeJS.ErrnoException) => {
        finish({
          installed: false,
          executablePath: null,
          version: null,
          error:
            err.code === 'ENOENT'
              ? `git executable not found (${this.gitBinary}).`
              : `git --version failed: ${err.message}`,
        });
      });
    });
  }

  private async performScan(opts: DoctorScanOptions): Promise<DoctorReport> {
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
    const probeOpts = {
      timeoutMs,
      cwd: this.probeCwd,
      ...(this.env !== undefined ? { env: this.env } : {}),
      ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
    };

    const [adapters, git] = await Promise.all([
      this.registry.probeAll(probeOpts),
      this.probeGit(timeoutMs),
    ]);

    let enriched: AdapterDoctorStatus[] = adapters;
    if (opts.includeQuota) {
      const quota = await this.quotaClient.fetchQuota({
        timeoutMs,
        ...(this.env !== undefined ? { env: this.env } : {}),
        ...(this.userHomeDir !== undefined ? { userHomeDir: this.userHomeDir } : {}),
      });
      if (quota !== null) {
        enriched = adapters.map((entry) =>
          entry.adapterId === 'codex' ? { ...entry, quota } : entry,
        );
      }
    }

    const ok = computeDoctorOk({ git, adapters: enriched });
    return DoctorReportSchema.parse({
      ok,
      scannedAt: this.now(),
      host: buildHostInfo(),
      supervisorBackend: this.supervisorBackend,
      sqliteWal: this.sqliteWal,
      stateDir: this.stateDir,
      git,
      adapters: enriched,
    });
  }
}

/**
 * `ok` ⇔ git is installed, exactly the 4 canonical adapters are reported, and every adapter is
 * installed without a probe error. Authentication state is intentionally NOT part of `ok`
 * (drivers under an isolated HOME legitimately report `unauthenticated`/`unknown`).
 */
export function computeDoctorOk(input: {
  readonly git: GitDoctorStatus;
  readonly adapters: readonly AdapterDoctorStatus[];
}): boolean {
  if (!input.git.installed) {
    return false;
  }
  if (input.adapters.length !== 4) {
    return false;
  }
  return input.adapters.every((a) => a.installed && a.error === undefined);
}

function pathLikeBinary(binary: string): boolean {
  return binary.includes('/') || binary.includes('\\');
}
