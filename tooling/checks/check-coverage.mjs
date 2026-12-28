#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

export const DEFAULT_MIN_COVERAGE = 85;
const METRIC_KEYS = ['lines', 'statements', 'functions', 'branches'];

function collectMatchingTestFiles(rootDir, predicate, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) continue;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      collectMatchingTestFiles(full, predicate, out);
    } else if (ent.isFile() && predicate(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

export function evaluateCoverageSummary(summary, options = {}) {
  const minPct = Number(options.minPct ?? DEFAULT_MIN_COVERAGE);
  const repoRoot = options.repoRoot ? path.resolve(options.repoRoot) : DEFAULT_REPO_ROOT;
  const violations = [];

  if (!summary || typeof summary !== 'object' || !summary.total) {
    return {
      ok: false,
      minPct,
      fileCount: 0,
      totals: null,
      violations: [
        {
          rule: 'coverage-missing-summary',
          path: '.cache/coverage/coverage-summary.json',
          message: 'Coverage summary JSON is missing or lacks a "total" entry',
          fix: 'Run `pnpm run test:coverage` to regenerate V8 coverage via c8.',
        },
      ],
    };
  }

  const fileEntries = Object.entries(summary)
    .filter(([key]) => key !== 'total')
    .sort(([a], [b]) => a.localeCompare(b));

  if (fileEntries.length === 0) {
    return {
      ok: false,
      minPct,
      fileCount: 0,
      totals: summary.total,
      violations: [
        {
          rule: 'coverage-empty-scope',
          path: 'packages/daemon/dist-test/domain',
          message: 'Zero production modules matched the coverage include globs',
          fix: 'Verify `packages/daemon/dist-test` is compiled and check `check-coverage.mjs` include globs.',
        },
      ],
    };
  }

  const checkEntry = (label, metrics, rule) => {
    for (const key of METRIC_KEYS) {
      const m = metrics?.[key];
      const pct = typeof m?.pct === 'number' ? m.pct : Number.NaN;
      if (!Number.isFinite(pct) || pct < minPct) {
        violations.push({
          rule,
          path: label,
          message: `${key} coverage is ${Number.isFinite(pct) ? `${pct}%` : 'missing'} (< ${minPct}% required)`,
          fix: `Add focused unit tests covering uncovered ${key} in "${label}" until every metric reaches >= ${minPct}%.`,
        });
      }
    }
  };

  checkEntry(
    'total (domain + core orchestration)',
    summary.total,
    'coverage-total-below-threshold',
  );
  for (const [absFile, metrics] of fileEntries) {
    const rel = path.relative(repoRoot, absFile).replace(/\\/g, '/');
    checkEntry(rel, metrics, 'coverage-file-below-threshold');
  }

  return {
    ok: violations.length === 0,
    minPct,
    fileCount: fileEntries.length,
    totals: {
      lines: summary.total.lines?.pct ?? 0,
      statements: summary.total.statements?.pct ?? 0,
      functions: summary.total.functions?.pct ?? 0,
      branches: summary.total.branches?.pct ?? 0,
    },
    violations,
  };
}

export function checkCoverage(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const minPct = Number(options.minPct ?? DEFAULT_MIN_COVERAGE);
  const skipCompile = options.skipCompile ?? false;
  const cacheDir = path.join(repoRoot, '.cache/coverage');
  const v8TmpDir = path.join(cacheDir, 'v8-tmp');
  const summaryPath = path.join(cacheDir, 'coverage-summary.json');
  const daemonDir = path.join(repoRoot, 'packages/daemon');

  if (!skipCompile) {
    execFileSync(
      process.execPath,
      [path.join(repoRoot, 'scripts/run-tests.mjs'), '--compile-only'],
      { cwd: daemonDir, stdio: 'inherit' },
    );
  }

  const domainTests = collectMatchingTestFiles(path.join(daemonDir, 'dist-test/domain'), (name) =>
    name.endsWith('.test.js'),
  );
  const coreAppTests = [
    ...collectMatchingTestFiles(path.join(daemonDir, 'dist-test/application'), (name) =>
      /-(?:admission|policy|reducer)\.test\.js$/.test(name),
    ),
    path.join(daemonDir, 'dist-test/application/plans/plan-service-helpers.test.js'),
    path.join(daemonDir, 'dist-test/application/runs/pi-session-file.test.js'),
    path.join(daemonDir, 'dist-test/application/runs/run-cwd-and-skills.test.js'),
    path.join(daemonDir, 'dist-test/application/workspaces/agent-availability.test.js'),
    path.join(daemonDir, 'dist-test/application/workspaces/auto-title.test.js'),
  ].filter((p) => fs.existsSync(p));
  const testFiles = [...domainTests, ...coreAppTests].sort();

  if (testFiles.length === 0) {
    return evaluateCoverageSummary(null, { minPct, repoRoot });
  }

  fs.rmSync(cacheDir, { recursive: true, force: true });
  fs.mkdirSync(v8TmpDir, { recursive: true });

  const testIsolationFlag = process.allowedNodeEnvironmentFlags.has('--test-isolation')
    ? '--test-isolation=none'
    : '--experimental-test-isolation=none';
  const c8Bin = path.join(repoRoot, 'node_modules/c8/bin/c8.js');
  execFileSync(
    process.execPath,
    [
      c8Bin,
      '--temp-directory',
      v8TmpDir,
      '--reports-dir',
      cacheDir,
      '--reporter=text-summary',
      '--reporter=json-summary',
      '--include=packages/daemon/dist-test/domain/**',
      '--include=packages/daemon/dist-test/application/**/*-{admission,policy,reducer}.js',
      '--include=packages/daemon/dist-test/application/plans/plan-service-helpers.js',
      '--include=packages/daemon/dist-test/application/runs/pi-session-file.js',
      '--include=packages/daemon/dist-test/application/runs/run-cwd-and-skills.js',
      '--include=packages/daemon/dist-test/application/workspaces/agent-availability.js',
      '--include=packages/daemon/dist-test/application/workspaces/auto-title.js',
      '--exclude=**/*.test.js',
      '--all',
      process.execPath,
      '--disable-warning=ExperimentalWarning',
      '--test',
      testIsolationFlag,
      ...testFiles,
    ],
    { cwd: repoRoot, stdio: 'inherit' },
  );

  if (!fs.existsSync(summaryPath)) {
    return evaluateCoverageSummary(null, { minPct, repoRoot });
  }
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  return evaluateCoverageSummary(summary, { minPct, repoRoot });
}

export function formatCoverageReport(result) {
  if (result.ok) {
    const t = result.totals;
    return `[check-coverage] OK: ${result.fileCount} module(s) >= ${result.minPct}% (stmts ${t.statements}%, branch ${t.branches}%, funcs ${t.functions}%, lines ${t.lines}%).\n`;
  }
  const lines = [
    `[check-coverage] FAILED with ${result.violations.length} violation(s) (threshold >= ${result.minPct}%):`,
    '',
  ];
  for (const [idx, v] of result.violations.entries()) {
    lines.push(`  ${idx + 1}. [${v.rule}] ${v.path}`);
    lines.push(`     Problem: ${v.message}`);
    lines.push(`     How to fix: ${v.fix}`);
  }
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkCoverage();
  const report = formatCoverageReport(result);
  if (result.ok) {
    process.stdout.write(report);
    process.exit(0);
  } else {
    process.stderr.write(report);
    process.exit(1);
  }
}
