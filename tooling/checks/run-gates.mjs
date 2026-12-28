#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkCodeQuality, formatCodeQualityReport } from './check-code-quality.mjs';
import { checkDepcruise, formatDepcruiseReport } from './check-depcruise.mjs';
import {
  checkFeatureInterfaces,
  formatFeatureInterfacesReport,
} from './check-feature-interfaces.mjs';
import { checkRepoHygiene, formatHygieneReport } from './check-repo-hygiene.mjs';
import { checkSizeRatchet, formatSizeRatchetReport } from './check-size-ratchet.mjs';
import { checkUnusedExports, formatUnusedExportsReport } from './check-unused-exports.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');

export async function runAllStaticGates(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const checksDir = options.checksDir ?? SCRIPT_DIR;
  const steps = [];

  const runStep = async (name, fn, formatter) => {
    const t0 = performance.now();
    const res = await fn();
    const durationMs = Math.round(performance.now() - t0);
    const report = formatter(res);
    steps.push({ name, ok: res.ok, durationMs, report, violations: res.violations ?? [] });
  };

  await runStep('repo-hygiene', () => checkRepoHygiene({ repoRoot }), formatHygieneReport);
  await runStep('size-ratchet', () => checkSizeRatchet({ repoRoot }), formatSizeRatchetReport);
  await runStep('depcruise', () => checkDepcruise({ repoRoot }), formatDepcruiseReport);
  await runStep(
    'feature-interfaces',
    () => checkFeatureInterfaces({ repoRoot }),
    formatFeatureInterfacesReport,
  );
  await runStep(
    'unused-exports',
    () => checkUnusedExports({ repoRoot }),
    formatUnusedExportsReport,
  );
  await runStep(
    'code-quality',
    () =>
      checkCodeQuality({
        repoRoot,
        eslintConfigPath: fs.existsSync(path.join(repoRoot, 'eslint.config.mjs'))
          ? path.join(repoRoot, 'eslint.config.mjs')
          : path.join(DEFAULT_REPO_ROOT, 'eslint.config.mjs'),
        stylelintConfigPath: fs.existsSync(path.join(repoRoot, '.stylelintrc.json'))
          ? path.join(repoRoot, '.stylelintrc.json')
          : path.join(DEFAULT_REPO_ROOT, '.stylelintrc.json'),
        prettierConfigPath: fs.existsSync(path.join(repoRoot, '.prettierrc.json'))
          ? path.join(repoRoot, '.prettierrc.json')
          : undefined,
        prettierIgnorePath: fs.existsSync(path.join(repoRoot, '.prettierignore'))
          ? path.join(repoRoot, '.prettierignore')
          : undefined,
      }),
    formatCodeQualityReport,
  );

  // Dynamically run P1 check-docs.mjs and P2 check-contracts.mjs once present
  const checkDocsPath = path.join(checksDir, 'check-docs.mjs');
  if (fs.existsSync(checkDocsPath)) {
    const mod = await import(pathToFileURL(checkDocsPath).href);
    await runStep('docs', () => mod.checkDocs({ repoRoot }), mod.formatDocsReport);
  }

  const checkContractsPath = path.join(checksDir, 'check-contracts.mjs');
  if (fs.existsSync(checkContractsPath)) {
    const mod = await import(pathToFileURL(checkContractsPath).href);
    await runStep('contracts', () => mod.checkContracts({ repoRoot }), mod.formatContractsReport);
  }

  const checkZeroBaselinesPath = path.join(checksDir, 'check-zero-baselines.mjs');
  if (fs.existsSync(checkZeroBaselinesPath)) {
    const mod = await import(pathToFileURL(checkZeroBaselinesPath).href);
    await runStep(
      'zero-baselines',
      () => mod.checkZeroBaselines({ repoRoot }),
      mod.formatZeroBaselinesReport,
    );
  }

  const failedSteps = steps.filter((s) => !s.ok);
  return {
    ok: failedSteps.length === 0,
    steps,
    failedSteps,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const t0 = performance.now();
  const result = await runAllStaticGates();
  for (const step of result.steps) {
    const stream = step.ok ? process.stdout : process.stderr;
    stream.write(step.report);
  }
  const elapsedSec = ((performance.now() - t0) / 1000).toFixed(2);
  if (result.ok) {
    process.stdout.write(
      `[run-gates] ALL ${result.steps.length} STATIC ARCHITECTURE & HYGIENE GATES PASSED (${elapsedSec}s).\n`,
    );
    process.exit(0);
  } else {
    process.stderr.write(
      `[run-gates] FAILED (${result.failedSteps.length}/${result.steps.length} gate(s) failed in ${elapsedSec}s).\n` +
        'How to fix: Follow the "How to fix:" instructions printed above for each failing gate.\n',
    );
    process.exit(1);
  }
}
