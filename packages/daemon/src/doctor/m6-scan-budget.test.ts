import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type AdapterId,
  ADAPTER_IDS,
  DoctorReportSchema,
} from '@agent-delegate/shared';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import type { AgentDriver, DriverProbeOptions } from '../drivers/core/types.js';
import { CodexQuotaClient } from './codex-quota-client.js';
import { DoctorService } from './doctor-service.js';
import { api, cleanupDir, makeIsolatedEnv, startM5Daemon } from '../server/m5-test-fixture.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARNESS_DIR = path.resolve(THIS_DIR, '../../test-harness');
const FAKE_CODEX = path.join(HARNESS_DIR, 'fake-codex');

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
        authStatus: 'unauthenticated',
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

/**
 * A driver whose probe models a genuinely hung `--version` child: it waits out the probe
 * budget (exactly what `probeCliVersion` does via the execFile timeout + SIGKILL) and then
 * reports the timeout diagnostic. Every invocation is recorded so tests can prove both the
 * bounded number of probe rounds and the per-round budget.
 */
function makeBudgetRespectingHungStub(adapterId: AdapterId): AgentDriver & {
  readonly probeCalls: DriverProbeOptions[];
} {
  const probeCalls: DriverProbeOptions[] = [];
  return {
    adapterId,
    capabilities: STUB_CAPABILITIES,
    probeCalls,
    async probe(opts) {
      probeCalls.push(opts ?? {});
      const budget = opts?.timeoutMs ?? 10_000;
      await new Promise((r) => setTimeout(r, budget));
      return {
        adapterId,
        installed: false,
        executablePath: null,
        version: null,
        authStatus: 'unknown',
        availableModels: [],
        capabilities: STUB_CAPABILITIES,
        error: `Probe timed out after ${budget}ms.`,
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

/** Reads the private single-flight slots for leak assertions without widening the public API. */
function flightSlots(service: DoctorService): { inflight: unknown; quotaInflight: unknown } {
  return {
    inflight: Reflect.get(service, 'inflight'),
    quotaInflight: Reflect.get(service, 'quotaInflight'),
  };
}

/**
 * M6 regression (F20-T2-02): `POST /api/doctor/scan {timeoutMs}` must bound the CALLER's wait.
 * Pre-fix, `DoctorService.scan`/`scanWithQuota` joined any in-flight scan regardless of its
 * budget, so a `timeoutMs: 1500` request racing the default-budget (10s) startup scan with a
 * hung probe waited the full 10s and blew the caller's HTTP deadline.
 */
describe('M6: doctor scan joins are bounded by the caller timeoutMs', { timeout: 120_000 }, () => {
  it('strict-budget quota scan does NOT join the looser startup scan; resolves within its budget; no slot leak; later default scan works', async () => {
    const tmp = makeTempDir('ad-m6w2-budget-');
    try {
      const registry = new DriverRegistry();
      const hung = makeBudgetRespectingHungStub('pi');
      for (const id of ADAPTER_IDS) {
        registry.register(id === 'pi' ? hung : makeInstalledStub(id));
      }
      const service = new DoctorService({
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });

      // Default-budget startup scan (10s) with the hung pi probe in flight.
      const startup = service.startStartupScan();

      // Stricter caller budget must NOT join the 10s startup scan.
      const started = Date.now();
      const strict = await service.scan({ includeQuota: true, timeoutMs: 1500 });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 3000, `strict-budget scan must resolve within its budget, took ${elapsed}ms`);
      DoctorReportSchema.parse(strict);
      assert.equal(strict.ok, false);
      const piEntry = strict.adapters.find((a) => a.adapterId === 'pi');
      assert.equal(piEntry?.installed, false);
      assert.match(piEntry?.error ?? '', /timed out after 1500ms/i);
      assert.equal(strict.adapters.find((a) => a.adapterId === 'codex')?.quota, undefined, 'quota fetch with no auth resolves null; scan still succeeds');

      // Bounded concurrency: exactly TWO probe rounds exist (startup 10s + strict 1.5s),
      // never an unbounded fan-out; the strict round used the caller's budget.
      assert.equal(hung.probeCalls.length, 2);
      assert.deepEqual(hung.probeCalls.map((c) => c.timeoutMs), [10_000, 1500]);

      // publishCacheIfNewest: the strict (newer) report is the cache right after it settles.
      assert.equal(service.getCachedReport(), strict, 'the fresher strict-budget report must be cached');

      // No slot leak on the strict path.
      const slotsAfterStrict = flightSlots(service);
      assert.equal(slotsAfterStrict.quotaInflight, null, 'quotaInflight must be cleared after the strict scan settles');
      assert.notEqual(slotsAfterStrict.inflight, null, 'the abandoned startup scan is still tracked until its own deadline');

      // The startup scan still completes on its OWN budget and reports its own diagnostic.
      const startupReport = await startup;
      assert.match(startupReport.adapters.find((a) => a.adapterId === 'pi')?.error ?? '', /timed out after 10000ms/i);
      // publishCacheIfNewest: the superseded (older-started) startup report must NOT clobber
      // the fresher strict report in the cache.
      assert.notEqual(startupReport, strict);
      assert.equal(service.getCachedReport(), strict, 'abandoned looser scan must not overwrite the newer cached report');
      const slotsAfterStartup = flightSlots(service);
      assert.equal(slotsAfterStartup.inflight, null, 'inflight must be cleared after the startup scan settles');
      assert.equal(slotsAfterStartup.quotaInflight, null);

      // A subsequent default scan works and produces a fresh round.
      const next = await service.scan();
      DoctorReportSchema.parse(next);
      assert.equal(hung.probeCalls.length, 3);
      assert.equal(flightSlots(service).inflight, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('equal-or-looser caller budgets still JOIN the in-flight scan (single-flight preserved, probe invoked once)', async () => {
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
      assert.equal(flightSlots(service).inflight, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('quota single-flight: stricter quota caller neither joins the looser quota in-flight nor waits on the looser base; no slot leak', async () => {
    const tmp = makeTempDir('ad-m6w2-quota-budget-');
    try {
      const registry = new DriverRegistry();
      const hung = makeBudgetRespectingHungStub('pi');
      for (const id of ADAPTER_IDS) {
        registry.register(id === 'pi' ? hung : makeInstalledStub(id));
      }
      const service = new DoctorService({
        registry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
        env: { PATH: process.env['PATH'] ?? '' },
        userHomeDir: tmp,
        probeCwd: tmp,
      });

      // Quota-less base scan on the default 10s budget, then a quota caller on the SAME
      // default budget (joins the base per the M5 quota-race guarantee).
      const base = service.scan();
      const quotaDefault = service.scan({ includeQuota: true });

      // A stricter quota caller must not join either of those.
      const started = Date.now();
      const quotaStrict = await service.scan({ includeQuota: true, timeoutMs: 1500 });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 3000, `strict quota scan took ${elapsed}ms`);
      assert.match(quotaStrict.adapters.find((a) => a.adapterId === 'pi')?.error ?? '', /timed out after 1500ms/i);
      assert.equal(flightSlots(service).quotaInflight, null, 'strict quota scan must clear quotaInflight');

      // Exactly three bounded rounds: base(10s) + strict(1.5s); quotaDefault joined base.
      const [baseReport, defaultReport] = await Promise.all([base, quotaDefault]);
      assert.equal(hung.probeCalls.length, 2, 'quotaDefault must JOIN the base round, not spawn a third');
      assert.deepEqual(hung.probeCalls.map((c) => c.timeoutMs), [10_000, 1500]);
      assert.match(baseReport.adapters.find((a) => a.adapterId === 'pi')?.error ?? '', /timed out after 10000ms/i);
      assert.match(defaultReport.adapters.find((a) => a.adapterId === 'pi')?.error ?? '', /timed out after 10000ms/i);
      const slots = flightSlots(service);
      assert.equal(slots.inflight, null);
      assert.equal(slots.quotaInflight, null);

      // A newer default scan still joins a newer in-flight scan (single-flight after settling).
      const fresh1 = service.scan();
      const fresh2 = service.scan();
      const [f1, f2] = await Promise.all([fresh1, fresh2]);
      assert.equal(f1, f2);
      assert.equal(hung.probeCalls.length, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('HTTP: POST /api/doctor/scan {timeoutMs:1500} with a hung pi --version child answers 200 in < 8s and reaps the child', async () => {
    const iso = makeIsolatedEnv('ad-m6w2-scan-http-');
    let hungChildPid: number | null = null;
    const childAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false; // ESRCH: fully reaped.
      }
    };
    try {
      const pidLog = path.join(iso.tmp, 'hung-pi-pids.log');
      const stubPath = path.join(iso.tmp, 'pi-hung-ver');
      fs.writeFileSync(
        stubPath,
        [
          'const fs = require("node:fs");',
          'process.stdin.resume();',
          `fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + "\\n");`,
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const handle = await startM5Daemon({
        ...iso,
        env: { ...iso.env, AGENT_DELEGATE_PI_BIN: stubPath },
      });
      try {
        // Let the fire-and-forget startup scan spawn its hung pi probe child first, so the
        // scan below genuinely races a default-budget (10s) in-flight scan.
        const spawnDeadline = Date.now() + 5000;
        while (Date.now() < spawnDeadline) {
          if (fs.existsSync(pidLog) && fs.readFileSync(pidLog, 'utf8').trim().length > 0) {
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        const pidsAfterStartup = fs
          .readFileSync(pidLog, 'utf8')
          .split('\n')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 1);
        assert.ok(pidsAfterStartup.length >= 1, 'startup scan must have spawned the hung pi probe child');

        const started = Date.now();
        const res = await api<unknown>(handle, 'POST', '/api/doctor/scan', { includeQuota: true, timeoutMs: 1500 });
        const elapsed = Date.now() - started;
        assert.equal(res.status, 200);
        assert.ok(elapsed < 8000, `scan with timeoutMs:1500 took ${elapsed}ms (must not join the 10s startup scan)`);
        const report = DoctorReportSchema.parse(res.body);
        const piEntry = report.adapters.find((a) => a.adapterId === 'pi');
        assert.ok(piEntry?.error !== undefined || piEntry?.installed === false, 'hung pi must carry a timeout diagnostic');
        assert.match(piEntry?.error ?? '', /1500ms/);

        // Bounded spawn count: startup child + this scan's child, nothing more.
        const allPids = fs
          .readFileSync(pidLog, 'utf8')
          .split('\n')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 1);
        assert.equal(allPids.length, 2, `expected exactly 2 hung probe children (startup + strict scan), got ${JSON.stringify(allPids)}`);
        hungChildPid = allPids[allPids.length - 1] ?? null;

        // Every spawned hung child is reaped (the strict scan's child at its 1500ms deadline,
        // the startup child at its own 10s deadline).
        const reapDeadline = Date.now() + 12_000;
        for (const pid of allPids) {
          while (childAlive(pid) && Date.now() < reapDeadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(childAlive(pid), false, `hung probe child ${pid} was not reaped`);
        }
        hungChildPid = null;

        const health = await api<{ ok: boolean }>(handle, 'GET', '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);
      } finally {
        await handle.shutdown();
      }
    } finally {
      if (hungChildPid !== null && childAlive(hungChildPid)) {
        process.kill(hungChildPid, 'SIGKILL');
      }
      await cleanupDir(iso.tmp);
    }
  });
});