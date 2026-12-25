#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

const extraArgs = process.argv.slice(2);
const env = {
  ...process.env,
  ...(extraArgs.includes('--skip-browser') ? { AD_SKIP_BROWSER_RESILIENCE: '1' } : {}),
};

const result = spawnSync(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', '--test', 'tests/execution-resilience.gate.test.mjs'],
  { cwd: process.cwd(), stdio: 'inherit', env },
);
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);
