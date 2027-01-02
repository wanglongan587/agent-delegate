import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import { HARNESS_DIR } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterDoctorStatus,
  type AdapterId,
  ADAPTER_IDS,
  DoctorReportSchema,
} from '@agent-delegate/contracts';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import type { AgentDriver, DriverProbeOptions } from '../../adapters/drivers/core/types.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { computeDoctorOk, detectWsl, DoctorService } from './doctor-service.js';

const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');

const STUB_CAPABILITIES = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

interface StubDriverScript {
  readonly installed: boolean;
  readonly version?: string;
  readonly error?: string;
  readonly probeDelayMs?: number;
}

function makeStubDriver(
  adapterId: AdapterId,
  script: StubDriverScript,
): AgentDriver & {
  readonly probeCalls: DriverProbeOptions[];
} {
  const probeCalls: DriverProbeOptions[] = [];
  return {
    adapterId,
    capabilities: STUB_CAPABILITIES,
    probeCalls,
    async probe(opts) {
      probeCalls.push(opts ?? {});
      if (script.probeDelayMs !== undefined) {
        await new Promise((r) => setTimeout(r, script.probeDelayMs));
      }
      if (!script.installed) {
        return {
          adapterId,
          installed: false,
          executablePath: null,
          version: null,
          authStatus: 'unknown',
          availableModels: [],
          capabilities: STUB_CAPABILITIES,
          error: script.error ?? `${adapterId} binary not found.`,
        };
      }
      return {
        adapterId,
        installed: true,
        executablePath: `/usr/bin/${adapterId}`,
        version: script.version ?? '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: STUB_CAPABILITIES,
      };
    },
    startTurn() {
      throw new Error('not used by doctor tests');
    },
    async resolvePermission() {
      throw new Error('not used by doctor tests');
    },
    async disposeSession() {
      // No-op stub.
    },
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('F20 DoctorService', () => {
  it('reports all four installed adapters, git, host info and ok=true; forwards probe options to drivers', async () => {
    const tmp = makeTempDir('ad-doctor-ok-');
    try {
      const registry = new DriverRegistry();
      const drivers = ADAPTER_IDS.map((id) => makeStubDriver(id, { installed: true }));
      for (const d of drivers) {
        registry.register(d);
      }
      const nowCalls: string[] = [];
      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
        defaultTimeoutMs: 5000,
        now: () => {
          nowCalls.push('x');
          return '2026-01-02T03:04:05.000Z';
        },
      });

      assert.equal(service.getCachedReport(), null);
      const report = await service.scan();
      DoctorReportSchema.parse(report);

      assert.equal(report.ok, true);
      assert.equal(report.scannedAt, '2026-01-02T03:04:05.000Z');
      assert.equal(report.stateDir, tmp);
      assert.equal(report.sqliteWal, true);
      assert.equal(report.supervisorBackend, 'process_group');
      assert.equal(report.host.platform, process.platform);
      assert.equal(report.host.isWsl, detectWsl());
      assert.equal(report.git.installed, true);
      assert.match(report.git.version ?? '', /^git version|\d+\.\d+/);
      assert.equal(report.git.error, undefined);
      assert.deepEqual(
        report.adapters.map((a) => a.adapterId),
        ['claude-code', 'codex', 'opencode', 'pi', 'antigravity'],
      );
      assert.equal(
        report.adapters.every((a) => a.installed && !a.error),
        true,
      );
      assert.equal(
        report.adapters.every((a) => a.authStatus === 'authenticated'),
        true,
      );
      assert.equal(report.readyAdapterCount, 5);
      assert.equal(report.controlProbes?.ok, true);
      assert.deepEqual(
        report.controlProbes?.probes.map((p) => p.id),
        ['empty_diff_probe', 'planted_bug_probe'],
      );

      // Probe options (env, cwd, userHomeDir, timeoutMs) reach every driver.
      for (const d of drivers) {
        assert.equal(d.probeCalls.length, 1);
        assert.equal(d.probeCalls[0]?.cwd, tmp);
        assert.equal(d.probeCalls[0]?.userHomeDir, tmp);
        assert.equal(d.probeCalls[0]?.timeoutMs, 5000);
        assert.equal(d.probeCalls[0]?.env?.['PATH'], process.env['PATH']);
      }

      // Cached afterwards.
      assert.equal(service.getCachedReport(), report);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('marks ok=true when git and >=1 adapter are healthy (distinguishing readyAdapterCount/totalAdapterCount), and ok=false when 0 adapters or git are available', async () => {
    const tmp = makeTempDir('ad-doctor-missing-');
    try {
      const registry = new DriverRegistry();
      registry.register(makeStubDriver('claude-code', { installed: true }));
      registry.register(makeStubDriver('codex', { installed: false, error: 'codex: ENOENT' }));
      registry.register(makeStubDriver('opencode', { installed: true }));
      registry.register(makeStubDriver('pi', { installed: true }));
      registry.register(makeStubDriver('antigravity', { installed: true }));
      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });
      const report = await service.scan();
      assert.equal(report.ok, true);
      assert.equal(report.readyAdapterCount, 4);
      assert.equal(report.totalAdapterCount, 5);
      const codex = report.adapters.find((a) => a.adapterId === 'codex');
      assert.equal(codex?.installed, false);
      assert.equal(codex?.error, 'codex: ENOENT');
      assert.equal(codex?.executablePath, null);

      // All 4 adapters missing → ok=false, readyAdapterCount=0.
      const noneInstalled = new DriverRegistry();
      for (const id of ADAPTER_IDS) {
        noneInstalled.register(makeStubDriver(id, { installed: false, error: `${id}: ENOENT` }));
      }
      const noneService = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry: noneInstalled,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });
      const noneReport = await noneService.scan();
      assert.equal(noneReport.ok, false);
      assert.equal(noneReport.readyAdapterCount, 0);
      assert.equal(noneReport.totalAdapterCount, 5);

      // Git missing → ok=false even with all adapters installed.
      const allOk = new DriverRegistry();
      for (const id of ADAPTER_IDS) {
        allOk.register(makeStubDriver(id, { installed: true }));
      }
      const noGit = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry: allOk,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: tmp },
        userHomeDir: tmp,
        probeCwd: tmp,
        gitBinary: path.join(tmp, 'definitely-missing-git'),
      });
      const noGitReport = await noGit.scan();
      assert.equal(noGitReport.ok, false);
      assert.equal(noGitReport.git.installed, false);
      assert.equal(typeof noGitReport.git.error, 'string');
      assert.equal(
        noGitReport.adapters.every((a) => a.installed),
        true,
      );

      // Fewer than 4 adapters registered → ok=false (pure function check).
      assert.equal(
        computeDoctorOk({
          git: { installed: true, executablePath: 'git', version: '2.0' },
          adapters: [report.adapters[0] as AdapterDoctorStatus],
        }),
        false,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('single-flight: concurrent scans share one probe round; startup scan is fire-and-forget and idempotent', async () => {
    const tmp = makeTempDir('ad-doctor-singleflight-');
    try {
      const registry = new DriverRegistry();
      let probeRounds = 0;
      for (const id of ADAPTER_IDS) {
        registry.register(makeStubDriver(id, { installed: true, probeDelayMs: 40 }));
      }
      // Count probe rounds via the claude-code driver (one probe per scan round).
      const countingDriver = registry.get('claude-code')!;
      const originalProbe = countingDriver.probe.bind(countingDriver);
      countingDriver.probe = async (opts) => {
        probeRounds += 1;
        return originalProbe(opts);
      };

      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });

      const startup = service.startStartupScan();
      const startupAgain = service.startStartupScan();
      const joined = service.scan();
      const [a, b, c] = await Promise.all([startup, startupAgain, joined]);
      assert.equal(probeRounds, 1, 'all concurrent callers must join one in-flight scan');
      assert.equal(a, b);
      assert.equal(b, c);
      assert.equal(service.getCachedReport(), c);

      // After completion a new scan runs a fresh probe round.
      await service.scan();
      assert.equal(probeRounds, 2);
      assert.equal(service.getCachedReport()?.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('includeQuota enriches only the codex adapter (24% default, 300-min window, ISO resetsAt) using an isolated HOME auth.json', async () => {
    const tmp = makeTempDir('ad-doctor-quota-');
    try {
      const home = path.join(tmp, 'home');
      const codexHome = path.join(tmp, 'codex-home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'auth.json'), '{"OPENAI_API_KEY":"test"}\n');

      const registry = new DriverRegistry();
      for (const id of ADAPTER_IDS) {
        registry.register(makeStubDriver(id, { installed: true }));
      }
      const env: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '',
        HOME: home,
        TMPDIR: tmp,
        CODEX_HOME: codexHome,
        AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
      };
      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env,
        userHomeDir: home,
        probeCwd: tmp,
      });

      const report = await service.scan({ includeQuota: true, timeoutMs: 10_000 });
      const codex = report.adapters.find((a) => a.adapterId === 'codex');
      const others = report.adapters.filter((a) => a.adapterId !== 'codex');
      assert.equal(codex?.quota?.primary?.usedPercent, 24);
      assert.equal(codex?.quota?.primary?.windowDurationMins, 300);
      assert.equal(codex?.quota?.secondary?.usedPercent, 12);
      assert.equal(codex?.quota?.secondary?.windowDurationMins, 10080);
      assert.equal(codex?.quota?.blocked, false);
      assert.equal(codex?.quota?.recommendedMaxParallel, 4);
      assert.match(
        codex?.quota?.primary?.resetsAt ?? '',
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      assert.equal(Date.parse(codex?.quota?.primary?.resetsAt ?? '') > Date.now(), true);
      assert.equal(
        others.every((a) => a.quota === undefined),
        true,
      );
      assert.equal(report.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('includeQuota with the rate-limit scenario yields blocked:true and recommendedMaxParallel:0 without failing the scan', async () => {
    const tmp = makeTempDir('ad-doctor-quota-blocked-');
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}\n');

      const registry = new DriverRegistry();
      for (const id of ADAPTER_IDS) {
        registry.register(makeStubDriver(id, { installed: true }));
      }
      const env: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '',
        HOME: home,
        TMPDIR: tmp,
        FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
        FAKE_CLI_SCENARIO: JSON.stringify({ codex: { scenario: 'rate-limit' } }),
        AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
      };
      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env, userHomeDir: home }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env,
        userHomeDir: home,
        probeCwd: tmp,
      });

      const report = await service.scan({ includeQuota: true });
      const codex = report.adapters.find((a) => a.adapterId === 'codex');
      assert.equal(codex?.quota?.blocked, true);
      assert.equal(codex?.quota?.recommendedMaxParallel, 0);
      assert.equal(codex?.quota?.primary?.usedPercent, 100);
      assert.equal(typeof codex?.quota?.blockedReason, 'string');
      assert.equal(report.ok, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('quota race: includeQuota scan joining the in-flight startup scan still returns quota; quota callers single-flight; quota-less cache never answers a quota request', async () => {
    const tmp = makeTempDir('ad-doctor-quotarace-');
    try {
      const home = path.join(tmp, 'home');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"OPENAI_API_KEY":"test"}\n');

      const registry = new DriverRegistry();
      let probeRounds = 0;
      for (const id of ADAPTER_IDS) {
        registry.register(makeStubDriver(id, { installed: true, probeDelayMs: 60 }));
      }
      const countingDriver = registry.get('claude-code')!;
      const originalProbe = countingDriver.probe.bind(countingDriver);
      countingDriver.probe = async (opts) => {
        probeRounds += 1;
        return originalProbe(opts);
      };

      const env: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '',
        HOME: home,
        TMPDIR: tmp,
        FAKE_CLI_STATE_DIR: path.join(tmp, 'fake-state'),
        AGENT_DELEGATE_CODEX_BIN: FAKE_CODEX,
      };
      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env, userHomeDir: home }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env,
        userHomeDir: home,
        probeCwd: tmp,
      });

      // Fire-and-forget startup scan (quota-less), then TWO quota scans race it.
      const startup = service.startStartupScan();
      const quotaA = service.scan({ includeQuota: true });
      const quotaB = service.scan({ includeQuota: true });
      const [baseReport, reportA, reportB] = await Promise.all([startup, quotaA, quotaB]);

      // The base startup report has no quota; both quota callers get the enriched report.
      assert.equal(baseReport.adapters.find((a) => a.adapterId === 'codex')?.quota, undefined);
      assert.equal(reportA, reportB, 'concurrent quota callers must share one quota-bearing scan');
      const codex = reportA.adapters.find((a) => a.adapterId === 'codex');
      assert.equal(codex?.quota?.primary?.usedPercent, 24);
      assert.equal(
        reportA.adapters.filter((a) => a.adapterId !== 'codex').every((a) => a.quota === undefined),
        true,
      );
      assert.equal(
        probeRounds,
        1,
        'quota scan must reuse the in-flight base probe round, never duplicate it',
      );
      assert.equal(service.getCachedReport(), reportA, 'quota-enriched report becomes the cache');

      // getOrScan({includeQuota:true}) hits the quota-bearing cache without a new probe round.
      const cachedQuota = await service.getOrScan({ includeQuota: true });
      assert.equal(cachedQuota, reportA);
      assert.equal(probeRounds, 1);

      // A later quota-less scan overwrites the cache; a quota request must NOT be answered from it.
      await service.scan();
      assert.equal(probeRounds, 2);
      assert.equal(
        service.getCachedReport()?.adapters.find((a) => a.adapterId === 'codex')?.quota,
        undefined,
      );
      const refreshed = await service.getOrScan({ includeQuota: true });
      assert.equal(probeRounds, 3, 'quota-less cache must trigger a fresh quota-bearing scan');
      assert.equal(
        refreshed.adapters.find((a) => a.adapterId === 'codex')?.quota?.primary?.usedPercent,
        24,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('detectWsl is linux+microsoft-kernel only', () => {
    assert.equal(detectWsl('5.15.153.1-microsoft-standard-WSL2', 'linux'), true);
    assert.equal(detectWsl('6.8.0-generic', 'linux'), false);
    assert.equal(detectWsl('10.0.22631', 'win32'), false);
    assert.equal(detectWsl('Darwin Kernel 24', 'darwin'), false);
  });

  it('dispose() aborts and reaps in-flight hung probe subprocesses promptly', async () => {
    const tmp = makeTempDir('ad-doctor-dispose-');
    const pidLog = path.join(tmp, 'hung-pids.log');
    const readPids = (): number[] =>
      fs.existsSync(pidLog)
        ? fs
            .readFileSync(pidLog, 'utf8')
            .split(/\r?\n/)
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n > 1)
        : [];
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      const { probeCliVersion } = await import('../../config/probe-runner.js');
      const hungScript = path.join(tmp, 'hung-probe.cjs');
      fs.writeFileSync(
        hungScript,
        `require('node:fs').appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n'); setInterval(() => {}, 1000);`,
        'utf8',
      );

      const registry = new DriverRegistry();
      for (const id of ADAPTER_IDS) {
        if (id === 'pi') {
          registry.register({
            adapterId: 'pi',
            capabilities: STUB_CAPABILITIES,
            async probe(opts) {
              const r = await probeCliVersion({
                binary: process.execPath,
                args: [hungScript],
                env: { PATH: process.env['PATH'] ?? '' },
                cwd: tmp,
                timeoutMs: opts?.timeoutMs ?? 10_000,
              });
              return {
                adapterId: 'pi',
                installed: false,
                executablePath: null,
                version: null,
                authStatus: 'unknown',
                availableModels: [],
                capabilities: STUB_CAPABILITIES,
                error: r.ok ? undefined : r.error,
              };
            },
            startTurn() {
              throw new Error('unused');
            },
            async resolvePermission() {
              throw new Error('unused');
            },
            async disposeSession() {},
          });
        } else {
          registry.register(makeStubDriver(id, { installed: true }));
        }
      }

      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });

      const scanPromise = service.startStartupScan();
      const deadline = Date.now() + 3000;
      while (readPids().length < 1 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const pids = readPids();
      assert.equal(pids.length, 1);
      assert.equal(isAlive(pids[0]!), true);

      await service.dispose();
      await scanPromise;
      assert.equal(
        isAlive(pids[0]!),
        false,
        `DoctorService.dispose() must reap probe child ${pids[0]}`,
      );
    } finally {
      for (const pid of readPids()) {
        if (isAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already dead.
          }
        }
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runControlProbes executes deterministic empty-diff and planted-bug regression probes without I/O', () => {
    const tmp = makeTempDir('ad-doctor-probes-');
    try {
      const registry = new DriverRegistry();
      for (const id of ADAPTER_IDS) {
        registry.register(makeStubDriver(id, { installed: true }));
      }
      const service = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });

      const probes = service.runControlProbes();
      assert.equal(probes.ok, true);
      assert.deepEqual(
        probes.probes.map((p) => p.id),
        ['empty_diff_probe', 'planted_bug_probe'],
      );
      assert.equal(
        probes.probes.every((p) => p.ok),
        true,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
