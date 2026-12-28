import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MIN_COVERAGE,
  evaluateCoverageSummary,
  formatCoverageReport,
} from './check-coverage.mjs';

const REPO_ROOT = '/repo';

function makeMetrics(pct) {
  return { total: 100, covered: pct, skipped: 0, pct };
}

describe('tooling/checks/check-coverage', () => {
  it('passes when total and every module meet or exceed threshold', () => {
    const summary = {
      total: {
        lines: makeMetrics(96),
        statements: makeMetrics(96),
        functions: makeMetrics(100),
        branches: makeMetrics(92),
      },
      '/repo/packages/daemon/src/domain/plan/plan-readiness.ts': {
        lines: makeMetrics(100),
        statements: makeMetrics(100),
        functions: makeMetrics(100),
        branches: makeMetrics(90),
      },
    };
    const res = evaluateCoverageSummary(summary, {
      minPct: DEFAULT_MIN_COVERAGE,
      repoRoot: REPO_ROOT,
    });
    assert.equal(res.ok, true, formatCoverageReport(res));
    assert.equal(res.fileCount, 1);
    assert.match(formatCoverageReport(res), /OK:/);
  });

  it('blocks aggregate or per-file coverage below threshold with fix guidance', () => {
    const summary = {
      total: {
        lines: makeMetrics(88),
        statements: makeMetrics(88),
        functions: makeMetrics(90),
        branches: makeMetrics(80),
      },
      '/repo/packages/daemon/src/domain/plan/dag-reducer.ts': {
        lines: makeMetrics(84.5),
        statements: makeMetrics(84.5),
        functions: makeMetrics(90),
        branches: makeMetrics(86),
      },
    };
    const res = evaluateCoverageSummary(summary, {
      minPct: 85,
      repoRoot: REPO_ROOT,
    });
    assert.equal(res.ok, false);
    const rules = new Set(res.violations.map((v) => v.rule));
    assert.ok(rules.has('coverage-total-below-threshold'));
    assert.ok(rules.has('coverage-file-below-threshold'));
    const report = formatCoverageReport(res);
    assert.match(report, /How to fix:/);
    assert.match(report, /dag-reducer\.ts/);
  });

  it('reports missing summary or empty matched scope clearly', () => {
    const missing = evaluateCoverageSummary(null, { minPct: 85, repoRoot: REPO_ROOT });
    assert.equal(missing.ok, false);
    assert.equal(missing.violations[0].rule, 'coverage-missing-summary');

    const empty = evaluateCoverageSummary(
      {
        total: {
          lines: makeMetrics(100),
          statements: makeMetrics(100),
          functions: makeMetrics(100),
          branches: makeMetrics(100),
        },
      },
      { minPct: 85, repoRoot: REPO_ROOT },
    );
    assert.equal(empty.ok, false);
    assert.equal(empty.violations[0].rule, 'coverage-empty-scope');
  });
});
