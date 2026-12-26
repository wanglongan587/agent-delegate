import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_DRIVER_CAPABILITIES,
  type DoctorReport,
  getEngineAvailability,
} from '@agent-delegate/contracts';
import { resolveConfiguredAgentAvailability } from './agent-availability.js';

function makeReport(
  adapters: ReadonlyArray<{
    adapterId: 'claude-code' | 'codex' | 'opencode' | 'pi';
    installed: boolean;
    authStatus: 'authenticated' | 'unauthenticated' | 'unknown';
    quotaBlocked?: boolean;
    error?: string;
  }>,
): DoctorReport {
  const adapterRows = adapters.map((a) => ({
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
    ...(a.error !== undefined ? { error: a.error } : {}),
  }));
  const readyAdapterCount = adapterRows.filter((row) => getEngineAvailability(row).usable).length;
  return {
    ok: true,
    scannedAt: '2026-12-16T00:00:00.000Z',
    readyAdapterCount,
    totalAdapterCount: adapterRows.length,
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
    adapters: adapterRows,
  } as DoctorReport;
}

describe('resolveConfiguredAgentAvailability conservative boundaries', () => {
  it('keeps configured members available when no report exists or zero engines are usable', () => {
    const agent = { adapterId: 'codex' as const };
    assert.deepEqual(resolveConfiguredAgentAvailability(null, agent), { available: true });

    const zeroUsable = makeReport([
      { adapterId: 'claude-code', installed: true, authStatus: 'unauthenticated' },
      { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
      { adapterId: 'opencode', installed: false, authStatus: 'unknown' },
      { adapterId: 'pi', installed: true, authStatus: 'unknown' },
    ]);
    assert.equal(zeroUsable.readyAdapterCount ?? 0, 0);
    assert.deepEqual(resolveConfiguredAgentAvailability(zeroUsable, agent), { available: true });
  });

  it('does not treat auth_unknown or missing adapter status as unavailable', () => {
    const report = makeReport([
      { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
      { adapterId: 'opencode', installed: true, authStatus: 'unknown' },
    ]);
    assert.deepEqual(
      resolveConfiguredAgentAvailability(report, { adapterId: 'opencode' }),
      { available: true },
    );
    assert.deepEqual(
      resolveConfiguredAgentAvailability(report, { adapterId: 'pi' }),
      { available: true },
    );
  });

  it('derives global usability from adapter rows even when readyAdapterCount is stale zero', () => {
    const report = makeReport([
      { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
      { adapterId: 'codex', installed: true, authStatus: 'authenticated', quotaBlocked: true },
    ]);
    const stale = { ...report, readyAdapterCount: 0 };
    assert.deepEqual(
      resolveConfiguredAgentAvailability(stale, { adapterId: 'codex' }),
      { available: false, reason: 'quota_blocked' },
    );
  });

  it('marks unauthenticated, quota-blocked, not-installed and probe-error adapters unavailable when another engine is ready', () => {
    const report = makeReport([
      { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
      { adapterId: 'codex', installed: true, authStatus: 'unauthenticated' },
      { adapterId: 'opencode', installed: true, authStatus: 'authenticated', quotaBlocked: true },
      { adapterId: 'pi', installed: false, authStatus: 'unknown' },
    ]);
    assert.deepEqual(
      resolveConfiguredAgentAvailability(report, { adapterId: 'codex' }),
      { available: false, reason: 'unauthenticated' },
    );
    assert.deepEqual(
      resolveConfiguredAgentAvailability(report, { adapterId: 'opencode' }),
      { available: false, reason: 'quota_blocked' },
    );
    assert.deepEqual(
      resolveConfiguredAgentAvailability(report, { adapterId: 'pi' }),
      { available: false, reason: 'not_installed' },
    );

    const probeErrorReport = makeReport([
      { adapterId: 'claude-code', installed: true, authStatus: 'authenticated' },
      {
        adapterId: 'codex',
        installed: true,
        authStatus: 'authenticated',
        error: 'probe crashed',
      },
    ]);
    assert.deepEqual(
      resolveConfiguredAgentAvailability(probeErrorReport, { adapterId: 'codex' }),
      { available: false, reason: 'probe_error' },
    );
  });
});
