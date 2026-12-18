#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const extraArgs = process.argv.slice(2);
const testFiles = fs.globSync('dist/**/*.test.js').sort();

if (testFiles.length === 0) {
  process.stderr.write(
    `[run-tests] Error: No compiled test files matched "dist/**/*.test.js" in ${process.cwd()}.\n`,
  );
  process.exit(1);
}

const hasConcurrencyFlag = extraArgs.some(
  (arg) => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='),
);

const normalizedExtraArgs = extraArgs.map((arg) =>
  arg.startsWith('--concurrency=') ? `--test-concurrency=${arg.slice('--concurrency='.length)}` : arg,
);

const nodeArgs = [
  '--expose-gc',
  '--disable-warning=ExperimentalWarning',
  '--test',
  ...(!hasConcurrencyFlag && !normalizedExtraArgs.some((a) => a.startsWith('--test-concurrency='))
    ? ['--test-concurrency=4']
    : []),
  ...normalizedExtraArgs,
  ...testFiles,
];

const result = spawnSync(process.execPath, nodeArgs, { stdio: 'inherit' });
if (result.error) {
  process.stderr.write(`[run-tests] Failed to spawn test runner: ${result.error.message}\n`);
  process.exit(1);
}
if (result.signal) {
  process.stderr.write(`[run-tests] Test runner terminated by signal ${result.signal}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
