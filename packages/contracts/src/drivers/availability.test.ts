import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getEngineAvailability,
  selectAlternativeEngine,
  selectAvailableEngine,
} from './availability.js';

const engines = [
  {
    adapterId: 'claude-code',
    installed: true,
    authStatus: 'unauthenticated',
    error: null,
  },
  {
    adapterId: 'codex',
    installed: true,
    authStatus: 'authenticated',
    quota: { blocked: true },
    error: null,
  },
  {
    adapterId: 'opencode',
    installed: true,
    authStatus: 'unknown',
    error: null,
  },
  {
    adapterId: 'pi',
    installed: true,
    authStatus: 'authenticated',
    error: null,
  },
] as const;

describe('engine availability', () => {
  it('does not confuse installation with execution readiness', () => {
    assert.deepEqual(getEngineAvailability(engines[0]), {
      usable: false,
      reason: 'unauthenticated',
    });
    assert.deepEqual(getEngineAvailability(engines[1]), {
      usable: false,
      reason: 'quota_blocked',
    });
    assert.deepEqual(getEngineAvailability(engines[2]), {
      usable: false,
      reason: 'auth_unknown',
    });
    assert.deepEqual(getEngineAvailability(engines[3]), {
      usable: true,
      reason: 'ready',
    });
  });

  it('keeps a healthy explicit choice and only fails over when necessary', () => {
    assert.equal(selectAvailableEngine(engines, 'pi')?.adapterId, 'pi');
    assert.equal(selectAvailableEngine(engines, 'codex')?.adapterId, 'pi');
    assert.equal(selectAvailableEngine(engines, 'claude-code')?.adapterId, 'pi');
    assert.equal(selectAlternativeEngine(engines, 'codex')?.adapterId, 'pi');
    assert.equal(selectAlternativeEngine(engines, 'pi')?.adapterId ?? null, null);
    const withHealthyCodex = engines.map((engine) =>
      engine.adapterId === 'codex' ? { ...engine, quota: { blocked: false } } : engine,
    );
    assert.equal(selectAlternativeEngine(withHealthyCodex, 'codex')?.adapterId, 'pi');
    assert.equal(selectAvailableEngine([], 'codex'), null);
    assert.equal(
      selectAvailableEngine(
        engines.map((engine) => ({ ...engine, installed: false })),
        'codex',
      ),
      null,
    );
  });

  it('reports installation and probe failures before authentication or quota', () => {
    assert.equal(
      getEngineAvailability({
        adapterId: 'codex',
        installed: false,
        authStatus: 'unauthenticated',
      }).reason,
      'not_installed',
    );
    assert.equal(
      getEngineAvailability({
        adapterId: 'codex',
        installed: true,
        authStatus: 'authenticated',
        error: 'probe failed',
        quota: { blocked: true },
      }).reason,
      'probe_error',
    );
  });
});
