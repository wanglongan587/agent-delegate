import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BASELINE_FILES,
  checkZeroBaselines,
  formatZeroBaselinesReport,
} from './check-zero-baselines.mjs';

function seedEmptyBaselines(root) {
  const contents = {
    'tooling/checks/hygiene-baseline.json': {
      docAndArtifactExemptions: [],
      legacyNamingExemptions: [],
      distPollutionExemptPackages: [],
      fixCssExemptions: [],
    },
    'tooling/checks/size-baseline.json': { modules: {} },
    '.depcruise-baseline.json': { violations: [] },
    'tooling/checks/quality-baseline.json': {
      eslintExemptions: {},
      stylelintExemptions: {},
      sourceTextTestExemptions: [],
    },
    'tooling/checks/unused-exports-baseline.json': { unusedExports: [] },
  };
  for (const rel of BASELINE_FILES) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(contents[rel], null, 2) + '\n', 'utf8');
  }
}

describe('tooling/checks/check-zero-baselines', () => {
  it('passes when all 5 governance baseline files exist and are empty', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-zero-baselines-ok-'));
    try {
      seedEmptyBaselines(root);
      const res = checkZeroBaselines({ repoRoot: root });
      assert.equal(res.ok, true);
      assert.equal(res.checkedFiles, 5);
      assert.equal(res.violations.length, 0);
      assert.match(formatZeroBaselinesReport(res), /zero-tolerance locked/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails with How to fix guidance when any baseline file contains exemptions', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-zero-baselines-nonempty-'));
    try {
      seedEmptyBaselines(root);
      fs.writeFileSync(
        path.join(root, 'tooling/checks/size-baseline.json'),
        JSON.stringify({ modules: { 'packages/daemon/src/big.ts': { lines: 900 } } }),
      );
      fs.writeFileSync(
        path.join(root, 'tooling/checks/unused-exports-baseline.json'),
        JSON.stringify({ unusedExports: ['packages/web/src/dead.ts#foo'] }),
      );
      const res = checkZeroBaselines({ repoRoot: root });
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 2);
      assert.ok(res.violations.every((v) => v.rule === 'non-empty-baseline'));
      const report = formatZeroBaselinesReport(res);
      assert.match(report, /How to fix:/);
      assert.match(report, /size-baseline\.json/);
      assert.match(report, /unused-exports-baseline\.json/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails with missing-baseline-file when a baseline file is deleted', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-zero-baselines-missing-'));
    try {
      seedEmptyBaselines(root);
      fs.unlinkSync(path.join(root, '.depcruise-baseline.json'));
      const res = checkZeroBaselines({ repoRoot: root });
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 1);
      assert.equal(res.violations[0].rule, 'missing-baseline-file');
      assert.match(formatZeroBaselinesReport(res), /How to fix:/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
