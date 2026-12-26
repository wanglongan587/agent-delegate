import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { QuotaSnapshot } from '@agent-delegate/contracts';
import {
  computeAdapterMaxParallel,
  computeQuotaRescheduleTargetMs,
  evaluateSubtaskConcurrencyAdmission,
} from './concurrency-admission.js';

function makeQuota(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    adapterId: 'codex',
    fetchedAt: '2026-12-25T00:00:00.000Z',
    primary: null,
    secondary: null,
    blocked: false,
    blockedReason: null,
    recommendedMaxParallel: 4,
    blockPercent: 95,
    ...overrides,
  };
}

describe('application/plans/concurrency-admission', () => {
  it('computes adapter max parallel respecting codex blocked flag and recommendedMaxParallel cap', () => {
    assert.equal(
      computeAdapterMaxParallel({
        adapterId: 'claude-code',
        globalMaxParallel: 4,
        codexQuota: makeQuota({ blocked: true }),
      }),
      4,
    );
    assert.equal(
      computeAdapterMaxParallel({ adapterId: 'codex', globalMaxParallel: 4, codexQuota: null }),
      4,
    );
    assert.equal(
      computeAdapterMaxParallel({
        adapterId: 'codex',
        globalMaxParallel: 4,
        codexQuota: makeQuota({ blocked: true }),
      }),
      0,
    );
    assert.equal(
      computeAdapterMaxParallel({
        adapterId: 'codex',
        globalMaxParallel: 4,
        codexQuota: makeQuota({ recommendedMaxParallel: 2 }),
      }),
      2,
    );
    assert.equal(
      computeAdapterMaxParallel({
        adapterId: 'codex',
        globalMaxParallel: 3,
        codexQuota: makeQuota({ recommendedMaxParallel: 8 }),
      }),
      3,
    );
    assert.equal(
      computeAdapterMaxParallel({
        adapterId: 'codex',
        globalMaxParallel: 3,
        codexQuota: makeQuota({ recommendedMaxParallel: undefined }),
      }),
      3,
    );
  });

  it('evaluates global, missing-adapter, quota-blocked, and per-adapter admission boundaries', () => {
    assert.deepEqual(
      evaluateSubtaskConcurrencyAdmission({
        adapterId: 'claude-code',
        totalActiveCount: 4,
        activeForAdapterCount: 0,
        globalMaxParallel: 4,
        codexQuota: null,
      }),
      { action: 'stop_global_cap' },
    );

    assert.deepEqual(
      evaluateSubtaskConcurrencyAdmission({
        adapterId: null,
        totalActiveCount: 1,
        activeForAdapterCount: 0,
        globalMaxParallel: 4,
        codexQuota: null,
      }),
      { action: 'skip_missing_adapter' },
    );

    assert.deepEqual(
      evaluateSubtaskConcurrencyAdmission({
        adapterId: 'codex',
        totalActiveCount: 0,
        activeForAdapterCount: 0,
        globalMaxParallel: 4,
        codexQuota: makeQuota({ blocked: true }),
      }),
      { action: 'skip_adapter_cap', blockedByCodexQuota: true },
    );

    assert.deepEqual(
      evaluateSubtaskConcurrencyAdmission({
        adapterId: 'codex',
        totalActiveCount: 2,
        activeForAdapterCount: 2,
        globalMaxParallel: 4,
        codexQuota: makeQuota({ recommendedMaxParallel: 2 }),
      }),
      { action: 'skip_adapter_cap', blockedByCodexQuota: false },
    );

    assert.deepEqual(
      evaluateSubtaskConcurrencyAdmission({
        adapterId: 'codex',
        totalActiveCount: 1,
        activeForAdapterCount: 1,
        globalMaxParallel: 4,
        codexQuota: makeQuota({ recommendedMaxParallel: 2 }),
      }),
      { action: 'admit' },
    );
  });

  it('computes quota reschedule target ms across blocked high windows, soft windows, and expired/invalid dates', () => {
    const nowMs = Date.parse('2026-12-25T12:00:00.000Z');
    const tPlus10m = '2026-12-25T12:10:00.000Z';
    const tPlus60m = '2026-12-25T13:00:00.000Z';
    const tPast = '2026-12-25T11:59:00.000Z';
    const tExactNow = '2026-12-25T12:00:00.000Z';

    // No future valid windows -> null
    assert.equal(
      computeQuotaRescheduleTargetMs(
        makeQuota({
          primary: { usedPercent: 99, windowDurationMins: 60, resetsAt: tPast },
          secondary: { usedPercent: 99, windowDurationMins: 300, resetsAt: tExactNow },
        }),
        nowMs,
      ),
      null,
    );
    assert.equal(
      computeQuotaRescheduleTargetMs(
        makeQuota({
          primary: { usedPercent: 99, windowDurationMins: 60, resetsAt: 'not-a-date' },
          secondary: null,
        }),
        nowMs,
      ),
      null,
    );

    // Two future windows both >= blockPercent (95 default) -> Math.max
    assert.equal(
      computeQuotaRescheduleTargetMs(
        makeQuota({
          blockPercent: undefined,
          primary: { usedPercent: 95, windowDurationMins: 60, resetsAt: tPlus10m },
          secondary: { usedPercent: 98, windowDurationMins: 300, resetsAt: tPlus60m },
        }),
        nowMs,
      ),
      Date.parse(tPlus60m),
    );

    // Two future windows both < blockPercent -> Math.min
    assert.equal(
      computeQuotaRescheduleTargetMs(
        makeQuota({
          blockPercent: 90,
          primary: { usedPercent: 89, windowDurationMins: 60, resetsAt: tPlus10m },
          secondary: { usedPercent: 50, windowDurationMins: 300, resetsAt: tPlus60m },
        }),
        nowMs,
      ),
      Date.parse(tPlus10m),
    );
  });
});
