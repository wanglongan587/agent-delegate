import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BYPASS_LABEL, evaluatePrNumstat } from './check-pr-size.mjs';

describe('tooling/checks/check-pr-size', () => {
  it('passes small PRs without warning and excludes lockfile / baseline JSON churn', () => {
    const numstat = [
      '120\t40\tpackages/daemon/src/domain/plan.ts',
      '5000\t200\tpnpm-lock.yaml',
      '1800\t0\ttooling/checks/size-baseline.json',
    ].join('\n');
    const res = evaluatePrNumstat(numstat);
    assert.equal(res.ok, true);
    assert.equal(res.added, 120);
    assert.equal(res.skippedGeneratedFiles, 2);
    assert.equal(res.warning, null);
  });

  it('emits advisory warning between 401 and 1500 lines, blocks >1500 lines with fix guidance, and honors large-change-approved label', () => {
    const medium = evaluatePrNumstat('650\t20\tpackages/web/src/feature.tsx\n');
    assert.equal(medium.ok, true);
    assert.match(medium.warning ?? '', /WARNING/);

    const hugeBlocked = evaluatePrNumstat('1650\t10\tpackages/daemon/src/big.ts\n');
    assert.equal(hugeBlocked.ok, false);
    assert.match(hugeBlocked.error ?? '', /How to fix:/);

    const hugeApproved = evaluatePrNumstat('1650\t10\tpackages/daemon/src/big.ts\n', {
      labels: [BYPASS_LABEL],
    });
    assert.equal(hugeApproved.ok, true);
  });

  it('uses netDelta (added - deleted) so structural refactors stay unblocked while 1650 - 10 = 1640 > 1500 still blocks', () => {
    const refactor = evaluatePrNumstat('450\t400\tpackages/daemon/src/moved.ts\n');
    assert.equal(refactor.ok, true);
    assert.equal(refactor.grossAdded, 450);
    assert.equal(refactor.netDelta, 50);
    assert.equal(refactor.netChanged, 50);
    assert.equal(refactor.warning, null);

    const netHuge = evaluatePrNumstat('1650\t10\tpackages/daemon/src/huge.ts\n');
    assert.equal(netHuge.ok, false);
    assert.equal(netHuge.grossAdded, 1650);
    assert.equal(netHuge.netDelta, 1640);
    assert.equal(netHuge.netChanged, 1640);
  });
});
