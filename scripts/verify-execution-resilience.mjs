#!/usr/bin/env node
import { spawnSync } from 'node:child_process';

const result = spawnSync(
  process.execPath,
  ['--disable-warning=ExperimentalWarning', '--test', 'tests/execution-resilience.gate.test.mjs'],
  { cwd: process.cwd(), stdio: 'inherit', env: process.env },
);
if (result.error) {
  throw result.error;
}
process.exit(result.status ?? 1);