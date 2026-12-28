import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { type AdapterId, ADAPTER_IDS, DoctorReportSchema } from '@agent-delegate/contracts';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import type { AgentDriver, DriverProbeOptions } from '../../adapters/drivers/core/types.js';
import { probeCliVersion } from '../../config/probe-runner.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from './doctor-service.js';
import { api, cleanupDir, makeIsolatedEnv, type IsolatedEnv } from '@agent-delegate/test-kit';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

const STUB_CAPABILITIES = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeInstalledStub(adapterId: AdapterId): AgentDriver {
  return {
    adapterId,
    capabilities: STUB_CAPABILITIES,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/usr/bin/${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: STUB_CAPABILITIES,
      };
    },
    startTurn() {
      throw new Error('not used by doctor budget tests');
    },
    async resolvePermission() {
      throw new Error('not used by doctor budget tests');
    },
    async disposeSession() {
      // No-op stub.
    },
  };
}

function childAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false; // ESRCH: fully reaped.
  }
}

async function waitReaped(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!childAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return !childAlive(pid);
}

/**
 * A driver whose probe spawns a REAL hung child through `probeCliVersion` — exactly the
 * production path (`pi --version` on a hung stub). The child appends its PID to `pidLog`
 * and then hangs; `probeCliVersion` bounds it by the probe budget and (via the ambient
 * `withProbeAbortSignal` context installed by DoctorService) kills it on supersede.
 */
function makeRealHungProbeStub(
  adapterId: AdapterId,
  tmp: string,
  pidLog: string,
): AgentDriver & { readonly probeCalls: DriverProbeOptions[] } {
  const probeCalls: DriverProbeOptions[] = [];
  const hungScript = path.join(tmp, `${adapterId}-hung-probe.cjs`);
  fs.writeFileSync(
    hungScript,
    [
      'const fs = require("node:fs");',
      'process.stdin.resume();',
      `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );
  return {
    adapterId,
    capabilities: STUB_CAPABILITIES,
    probeCalls,
    async probe(opts) {
      probeCalls.push(opts ?? {});
      const budget = opts?.timeoutMs ?? 10_000;
      const result = await probeCliVersion({
        binary: process.execPath,
        args: [hungScript],
        env: { PATH: process.env['PATH'] ?? '' },
        cwd: tmp,
        timeoutMs: budget,
      });
      if (result.ok) {
        throw new Error('hung probe stub must never succeed');
      }
      return {
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        capabilities: STUB_CAPABILITIES,
        error: result.error,
      };
    },
    startTurn() {
      throw new Error('not used by doctor budget tests');
    },
    async resolvePermission() {
      throw new Error('not used by doctor budget tests');
    },
    async disposeSession() {
      // No-op stub.
    },
  };
}

function readPidLog(pidLog: string): number[] {
  if (!fs.existsSync(pidLog)) {
    return [];
  }
  return fs
    .readFileSync(pidLog, 'utf8')
    .split('\n')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 1);
}

/** Reads the private single-flight slots for leak assertions without widening the public API. */
function flightSlots(service: DoctorService): { inflight: unknown; quotaInflight: unknown } {
  return {
    inflight: Reflect.get(service, 'inflight'),
    quotaInflight: Reflect.get(service, 'quotaInflight'),
  };
}

/**
 * M6 regression (F20-T2-02): `POST /api/doctor/scan {timeoutMs}` must bound the CALLER's wait,
 * and a superseded scan's probe children must be killed promptly (not left running to the
 * abandoned scan's looser budget).
 *
 * Pre-fix defect 1: `DoctorService.scan`/`scanWithQuota` joined any in-flight scan regardless
 * of budget → a `timeoutMs: 1500` request racing the default-budget startup scan waited the
 * full default budget and blew the caller's HTTP deadline.
 * Pre-fix defect 2 (exposed by fix 1): the superseded startup scan kept its hung `--version`
 * child alive to its own 10s budget → the E2E reap assertion (each logged PID reaped within
 * 4s of the now-fast scan returning) failed.
 */
describe(
  'M6: doctor scan joins are bounded by the caller timeoutMs; superseded probes are reaped',
  { timeout: 120_000 },
  () => {
    it('strict-budget scan supersedes the looser startup scan: caller bounded, superseded child reaped promptly, no cache clobber, no slot leak', async () => {
      const tmp = makeTempDir('ad-m6w2-budget-');
      const pidLog = path.join(tmp, 'hung-pids.log');
      try {
        const registry = new DriverRegistry();
        const hung = makeRealHungProbeStub('pi', tmp, pidLog);
        for (const id of ADAPTER_IDS) {
          registry.register(id === 'pi' ? hung : makeInstalledStub(id));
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
          // Shorter default so the test stays fast; the supersede semantics
          // (default 2500 vs caller 1500) are identical to the production 10000 vs 1500.
          defaultTimeoutMs: 2500,
        });

        // Default-budget startup scan with a REAL hung pi probe child in flight.
        const startup = service.startStartupScan();
        const spawnDeadline = Date.now() + 3000;
        while (readPidLog(pidLog).length < 1 && Date.now() < spawnDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const startupPids = readPidLog(pidLog);
        assert.equal(startupPids.length, 1, 'startup scan must have spawned its hung probe child');
        const startupChild = startupPids[0]!;
        assert.equal(childAlive(startupChild), true);

        // Stricter caller budget must NOT join the looser startup scan.
        const started = Date.now();
        const strict = await service.scan({ includeQuota: true, timeoutMs: 1500 });
        const elapsed = Date.now() - started;
        assert.ok(
          elapsed < 3000,
          `strict-budget scan must resolve within its budget, took ${elapsed}ms`,
        );
        DoctorReportSchema.parse(strict);
        assert.equal(strict.ok, true);
        assert.equal(strict.readyAdapterCount, 4);
        assert.equal(strict.totalAdapterCount, 5);
        const piEntry = strict.adapters.find((a) => a.adapterId === 'pi');
        assert.equal(piEntry?.installed, false);
        assert.match(piEntry?.error ?? '', /timed out after 1500ms/i);

        // Bounded concurrency: exactly TWO probe rounds (startup + strict), budgets respected.
        assert.equal(hung.probeCalls.length, 2);
        assert.deepEqual(
          hung.probeCalls.map((c) => c.timeoutMs),
          [2500, 1500],
        );

        // The SUPERSEDED startup child must be reaped within ~2s of the supersede — not at its
        // own 2500ms budget (which is still in the future when the strict scan returned).
        assert.equal(
          await waitReaped(startupChild, 2000),
          true,
          `superseded startup probe child ${startupChild} was not reaped promptly`,
        );

        // The superseded scan RESOLVES (does not hang) with an ABORTED diagnostic and does NOT
        // overwrite the newer cached report.
        const startupReport = await startup;
        assert.notEqual(startupReport, strict);
        assert.match(
          startupReport.adapters.find((a) => a.adapterId === 'pi')?.error ?? '',
          /aborted/i,
        );
        assert.equal(
          service.getCachedReport(),
          strict,
          'aborted superseded scan must not publish to the cache',
        );

        // No slot leak; every spawned child is reaped.
        const slots = flightSlots(service);
        assert.equal(slots.inflight, null);
        assert.equal(slots.quotaInflight, null);
        const allPids = readPidLog(pidLog);
        assert.equal(
          allPids.length,
          2,
          `expected exactly 2 hung children (startup + strict), got ${JSON.stringify(allPids)}`,
        );
        for (const pid of allPids) {
          assert.equal(await waitReaped(pid, 3000), true, `hung probe child ${pid} was not reaped`);
        }

        // A subsequent default scan works and produces a fresh round.
        const next = await service.scan();
        DoctorReportSchema.parse(next);
        assert.equal(hung.probeCalls.length, 3);
        assert.equal(service.getCachedReport(), next);
        assert.equal(flightSlots(service).inflight, null);
        for (const pid of readPidLog(pidLog)) {
          assert.equal(
            await waitReaped(pid, 3000),
            true,
            `probe child ${pid} leaked after the final scan`,
          );
        }
      } finally {
        for (const pid of readPidLog(pidLog)) {
          if (childAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          }
          await waitReaped(pid, 2000);
        }
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
      }
    });

    it('equal-or-looser caller budgets still JOIN the in-flight scan (single-flight preserved, probe invoked once, no abort)', async () => {
      const tmp = makeTempDir('ad-m6w2-join-');
      try {
        const registry = new DriverRegistry();
        let probeRounds = 0;
        for (const id of ADAPTER_IDS) {
          const stub = makeInstalledStub(id);
          if (id === 'claude-code') {
            const original = stub.probe.bind(stub);
            stub.probe = async (opts) => {
              probeRounds += 1;
              await new Promise((r) => setTimeout(r, 80));
              return original(opts);
            };
          }
          registry.register(stub);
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

        const startup = service.startStartupScan(); // default budget 10_000
        const looser = service.scan({ timeoutMs: 20_000 });
        const equal = service.scan({ timeoutMs: 10_000 });
        const [a, b, c] = await Promise.all([startup, looser, equal]);
        assert.equal(a, b, 'looser budget must join the in-flight scan');
        assert.equal(b, c, 'equal budget must join the in-flight scan');
        assert.equal(probeRounds, 1, 'joined callers must not start a second probe round');
        // Joined callers receive the FULL report — no abort diagnostics anywhere.
        assert.equal(a.ok, true);
        assert.equal(
          a.adapters.every((x) => x.installed && x.error === undefined),
          true,
        );
        assert.equal(flightSlots(service).inflight, null);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
      }
    });

    it('stricter quota caller supersedes the looser quota in-flight AND base: both resolve, children reaped, no slot leak; newer default scans still join', async () => {
      const tmp = makeTempDir('ad-m6w2-quota-budget-');
      const pidLog = path.join(tmp, 'hung-pids.log');
      try {
        const registry = new DriverRegistry();
        const hung = makeRealHungProbeStub('pi', tmp, pidLog);
        for (const id of ADAPTER_IDS) {
          registry.register(id === 'pi' ? hung : makeInstalledStub(id));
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
          defaultTimeoutMs: 2500,
        });

        // Quota-less base scan on the default budget, then a quota caller on the SAME budget
        // (joins the base per the M5 quota-race guarantee).
        const base = service.scan();
        const quotaDefault = service.scan({ includeQuota: true });
        const spawnDeadline = Date.now() + 3000;
        while (readPidLog(pidLog).length < 1 && Date.now() < spawnDeadline) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const basePids = readPidLog(pidLog);
        assert.equal(basePids.length, 1);
        const baseChild = basePids[0]!;

        // A stricter quota caller must not join either of those.
        const started = Date.now();
        const quotaStrict = await service.scan({ includeQuota: true, timeoutMs: 1500 });
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 3000, `strict quota scan took ${elapsed}ms`);
        assert.match(
          quotaStrict.adapters.find((a) => a.adapterId === 'pi')?.error ?? '',
          /timed out after 1500ms/i,
        );
        assert.equal(
          flightSlots(service).quotaInflight,
          null,
          'strict quota scan must clear quotaInflight',
        );

        // The superseded base child is reaped promptly (not at its 2500ms budget).
        assert.equal(
          await waitReaped(baseChild, 2000),
          true,
          `superseded base probe child ${baseChild} was not reaped promptly`,
        );

        // Both superseded callers RESOLVE (never hang) with ABORTED diagnostics; exactly two
        // bounded probe rounds exist — quotaDefault joined base, it did not spawn a third.
        const [baseReport, defaultReport] = await Promise.all([base, quotaDefault]);
        assert.equal(
          hung.probeCalls.length,
          2,
          'quotaDefault must JOIN the base round, not spawn a third',
        );
        assert.deepEqual(
          hung.probeCalls.map((c) => c.timeoutMs),
          [2500, 1500],
        );
        assert.match(
          baseReport.adapters.find((a) => a.adapterId === 'pi')?.error ?? '',
          /aborted/i,
        );
        assert.match(
          defaultReport.adapters.find((a) => a.adapterId === 'pi')?.error ?? '',
          /aborted/i,
        );
        assert.equal(
          service.getCachedReport(),
          quotaStrict,
          'superseded scans must not clobber the newer cache',
        );
        const slots = flightSlots(service);
        assert.equal(slots.inflight, null);
        assert.equal(slots.quotaInflight, null);

        // A newer default scan still joins a newer in-flight scan (single-flight after settling).
        const fresh1 = service.scan();
        const fresh2 = service.scan();
        const [f1, f2] = await Promise.all([fresh1, fresh2]);
        assert.equal(f1, f2);
        assert.equal(hung.probeCalls.length, 3);
        for (const pid of readPidLog(pidLog)) {
          assert.equal(await waitReaped(pid, 3000), true, `probe child ${pid} leaked`);
        }
      } finally {
        for (const pid of readPidLog(pidLog)) {
          if (childAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          }
          await waitReaped(pid, 2000);
        }
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
      }
    });

    it('HTTP: POST /api/doctor/scan {timeoutMs:1500} with a hung pi --version child answers 200 in < 8s; ALL probe children reaped within 4s of the response', async () => {
      const iso = makeIsolatedEnv('ad-m6w2-scan-http-');
      const pidLog = path.join(iso.tmp, 'hung-pi-pids.log');
      try {
        const stubPath = path.join(iso.tmp, 'pi-hung-ver');
        fs.writeFileSync(
          stubPath,
          [
            '#!/usr/bin/env node',
            'const fs = require("node:fs");',
            'process.stdin.resume();',
            `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
            'setInterval(() => {}, 1000);',
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
        fs.chmodSync(stubPath, 0o755);
        const handle = await startM5Daemon({
          ...iso,
          env: { ...iso.env, AGENT_DELEGATE_PI_BIN: stubPath },
        });
        try {
          // Let the fire-and-forget startup scan spawn its hung pi probe child first, so the
          // scan below genuinely races a default-budget (10s) in-flight scan.
          const spawnDeadline = Date.now() + 5000;
          while (readPidLog(pidLog).length < 1 && Date.now() < spawnDeadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.ok(
            readPidLog(pidLog).length >= 1,
            'startup scan must have spawned the hung pi probe child',
          );

          const started = Date.now();
          const res = await api<unknown>(handle, 'POST', '/api/doctor/scan', {
            includeQuota: true,
            timeoutMs: 1500,
          });
          const elapsed = Date.now() - started;
          assert.equal(res.status, 200);
          assert.ok(
            elapsed < 8000,
            `scan with timeoutMs:1500 took ${elapsed}ms (must not join the 10s startup scan)`,
          );
          const report = DoctorReportSchema.parse(res.body);
          const piEntry = report.adapters.find((a) => a.adapterId === 'pi');
          assert.ok(
            piEntry?.error !== undefined || piEntry?.installed === false,
            'hung pi must carry a timeout diagnostic',
          );
          assert.match(piEntry?.error ?? '', /1500ms/);

          // Bounded spawn count: startup child + this scan's child, nothing more.
          const allPids = readPidLog(pidLog);
          assert.equal(
            allPids.length,
            2,
            `expected exactly 2 hung probe children (startup + strict scan), got ${JSON.stringify(allPids)}`,
          );

          // EVERY spawned hung child is reaped within 4s of the response — including the
          // superseded startup child (the E2E F20-T2-02 reap contract).
          for (const pid of allPids) {
            assert.equal(
              await waitReaped(pid, 4000),
              true,
              `hung probe child ${pid} was not reaped within 4s of the scan response`,
            );
          }

          const health = await api<{ ok: boolean }>(handle, 'GET', '/api/health');
          assert.equal(health.status, 200);
          assert.equal(health.body.ok, true);
        } finally {
          await handle.shutdown();
        }
      } finally {
        for (const pid of readPidLog(pidLog)) {
          if (childAlive(pid)) {
            process.kill(pid, 'SIGKILL');
          }
        }
        await cleanupDir(iso.tmp);
      }
    });
  },
);
