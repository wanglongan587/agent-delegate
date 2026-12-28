import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type DoctorReport,
  type RosterAgent,
} from '@agent-delegate/contracts';
import { startDaemonRuntime } from '../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../composition/create-daemon-runtime.js';
import type { M5RuntimeBundle } from '../composition/runtime-types.js';
import { cleanupDir, makeIsolatedEnv } from '@agent-delegate/test-kit';

function makeDoctorReport(
  adapters: ReadonlyArray<{
    adapterId: 'claude-code' | 'codex' | 'opencode' | 'pi';
    installed: boolean;
    authStatus: 'authenticated' | 'unauthenticated' | 'unknown';
    quotaBlocked?: boolean;
  }>,
): DoctorReport {
  return {
    ok: true,
    scannedAt: '2026-12-16T00:00:00.000Z',
    host: {
      platform: process.platform,
      arch: process.arch,
      release: '6.6.0',
      nodeVersion: process.versions.node,
      isWsl: false,
    },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/tmp/fake-state',
    git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
    adapters: adapters.map((a) => ({
      adapterId: a.adapterId,
      installed: a.installed,
      executablePath: a.installed ? `/usr/bin/${a.adapterId}` : null,
      version: a.installed ? '1.0.0' : null,
      authStatus: a.authStatus,
      availableModels: [],
      capabilities: DEFAULT_DRIVER_CAPABILITIES[a.adapterId],
      ...(a.quotaBlocked === true
        ? {
            quota: {
              adapterId: a.adapterId,
              fetchedAt: '2026-12-16T00:00:00.000Z',
              primary: null,
              secondary: null,
              blocked: true,
            },
          }
        : {}),
    })),
    readyAdapterCount: 1,
    totalAdapterCount: adapters.length,
  } as DoctorReport;
}

describe('m5-serve-config production GroupService availability wiring', { timeout: 60_000 }, () => {
  it('wires resolveConfiguredAgentAvailability from the cached doctor report into GroupService with conservative boundaries', async () => {
    const iso = makeIsolatedEnv('ad-p1-wiring-');
    let bundle: M5RuntimeBundle | undefined;
    const handle = await startDaemonRuntime({
      stateDir: `${iso.tmp}/state`,
      host: '127.0.0.1',
      port: 0,
      env: iso.env,
      configureServer: (ctx) => {
        const configured = m5ConfigureServer({ env: iso.env, userHomeDir: iso.home })(ctx);
        bundle = configured.bundle;
        return configured;
      },
    });
    try {
      assert.ok(bundle !== undefined);
      const groups = bundle!.groups;
      const resolver = Reflect.get(groups, 'resolveAgentAvailability');
      assert.equal(
        typeof resolver,
        'function',
        'GroupService must receive resolveAgentAvailability from production wiring',
      );
      await bundle!.doctor.startStartupScan().catch(() => {});
      const call = (adapterId: RosterAgent['adapterId']): unknown =>
        Reflect.apply(resolver as (...args: unknown[]) => unknown, groups, [
          { enabled: true, adapterId },
        ]);

      const mixedReport = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
        { adapterId: 'opencode', installed: true, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);
      Reflect.set(bundle!.doctor, 'cached', mixedReport);
      assert.deepEqual(call('codex'), { available: false, reason: 'quota_blocked' });
      assert.deepEqual(call('opencode'), { available: true });
      assert.deepEqual(call('pi'), { available: false, reason: 'not_installed' });

      // A stale zero readyAdapterCount must not mask adapter rows that still prove another engine is usable.
      Reflect.set(bundle!.doctor, 'cached', { ...mixedReport, readyAdapterCount: 0 });
      assert.deepEqual(call('codex'), { available: false, reason: 'quota_blocked' });

      // Zero usable engines by actual adapter rows (e.g. fresh install) must keep configured members eligible.
      const zeroUsableReport = makeDoctorReport([
        { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
        { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
        { adapterId: 'opencode', installed: true, authStatus: 'unknown' },
        { adapterId: 'pi', installed: false, authStatus: 'unknown' },
      ]);
      Reflect.set(bundle!.doctor, 'cached', { ...zeroUsableReport, readyAdapterCount: 0 });
      assert.deepEqual(call('codex'), { available: true });

      // No cached report yet (cold boot) must also keep configured members eligible.
      Reflect.set(bundle!.doctor, 'cached', null);
      assert.deepEqual(call('codex'), { available: true });
    } finally {
      await handle.shutdown();
      await cleanupDir(iso.tmp);
    }
  });
});
