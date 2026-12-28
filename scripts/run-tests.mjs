#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const STDERR_MIRROR_REPORTER_URL = pathToFileURL(
  path.join(SCRIPT_DIR, 'stderr-mirror-reporter.mjs'),
).href;

function copyDaemonDriverMjsAssets(pkgDir, outDirName) {
  const bridgeSrc = path.join(pkgDir, 'src/adapters/drivers/core/mcp-stdio-bridge.mjs');
  if (fs.existsSync(bridgeSrc)) {
    const coreDest = path.join(pkgDir, outDirName, 'adapters/drivers/core');
    fs.mkdirSync(coreDest, { recursive: true });
    fs.copyFileSync(bridgeSrc, path.join(coreDest, 'mcp-stdio-bridge.mjs'));
  }
  const piSrcDir = path.join(pkgDir, 'src/adapters/drivers/pi');
  if (fs.existsSync(piSrcDir)) {
    const piDest = path.join(pkgDir, outDirName, 'adapters/drivers/pi');
    for (const file of ['approval-hook.mjs', 'selftest-extension.mjs']) {
      const src = path.join(piSrcDir, file);
      if (fs.existsSync(src)) {
        fs.mkdirSync(piDest, { recursive: true });
        fs.copyFileSync(src, path.join(piDest, file));
      }
    }
  }
}

export function compileCleanDistTest(pkgDir = process.cwd()) {
  const distTestDir = path.join(pkgDir, 'dist-test');
  const tsconfigTestPath = path.join(pkgDir, 'tsconfig.test.json');

  if (!fs.existsSync(tsconfigTestPath)) {
    process.stderr.write(
      `[run-tests] Error: Missing tsconfig.test.json in ${pkgDir}.\n` +
        'How to fix: Split tsconfig.build.json (outDir: "./dist") and tsconfig.test.json (outDir: "./dist-test").\n',
    );
    process.exit(1);
  }

  // Always wipe dist-test/ prior to compiling to prevent ghost *.test.js execution.
  fs.rmSync(distTestDir, { recursive: true, force: true });

  const tscRes = spawnSync(process.execPath, [TSC_BIN, '-p', tsconfigTestPath], {
    cwd: pkgDir,
    stdio: 'inherit',
  });
  if ((tscRes.status ?? 1) !== 0) {
    process.exit(tscRes.status ?? 1);
  }

  copyDaemonDriverMjsAssets(pkgDir, 'dist-test');
}

const rawArgs = process.argv.slice(2);
const compileOnly = rawArgs.includes('--compile-only');
const skipCompile = rawArgs.includes('--skip-compile');
const tapMode = rawArgs.includes('--tap');
const integrationOnly = rawArgs.includes('--integration');
const includeAll = rawArgs.includes('--all');

const passthroughArgs = rawArgs.filter(
  (arg) =>
    arg !== '--compile-only' &&
    arg !== '--skip-compile' &&
    arg !== '--tap' &&
    arg !== '--integration' &&
    arg !== '--all',
);

if (!skipCompile) {
  compileCleanDistTest(process.cwd());
}

if (compileOnly) {
  process.exit(0);
}

const allCompiledTests = fs.globSync('dist-test/**/*.test.js');
const selectedTests = includeAll
  ? allCompiledTests
  : integrationOnly
    ? allCompiledTests.filter((file) => file.endsWith('.integration.test.js'))
    : allCompiledTests.filter((file) => !file.endsWith('.integration.test.js'));

const testFiles = selectedTests
  .map((file) => ({ file, size: fs.statSync(file).size }))
  .sort((a, b) => b.size - a.size || a.file.localeCompare(b.file))
  .map((entry) => entry.file);

if (testFiles.length === 0) {
  const modeLabel = includeAll ? 'all' : integrationOnly ? 'integration' : 'unit';
  process.stderr.write(
    `[run-tests] Error: No compiled ${modeLabel} test files matched in ${process.cwd()}.\n` +
      'How to fix: Ensure tsconfig.test.json sets outDir to "./dist-test" and includes "src/**/*.test.ts(x)".\n',
  );
  process.exit(1);
}

const hasConcurrencyFlag = passthroughArgs.some(
  (arg) => arg === '--test-concurrency' || arg.startsWith('--test-concurrency='),
);

const normalizedExtraArgs = passthroughArgs.map((arg) =>
  arg.startsWith('--concurrency=')
    ? `--test-concurrency=${arg.slice('--concurrency='.length)}`
    : arg,
);

const hasReporterFlag = normalizedExtraArgs.some(
  (arg) => arg === '--test-reporter' || arg.startsWith('--test-reporter='),
);

const availableCpus =
  typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
const explicitConcurrency = Number(process.env['AD_TEST_CONCURRENCY']);
const DEFAULT_TEST_CONCURRENCY =
  Number.isInteger(explicitConcurrency) && explicitConcurrency > 0
    ? explicitConcurrency
    : integrationOnly
      ? process.platform === 'win32'
        ? Math.min(3, Math.max(2, availableCpus))
        : Math.min(8, Math.max(4, availableCpus * 2))
      : Math.min(8, Math.max(4, availableCpus));

const nodeArgs = [
  '--expose-gc',
  '--disable-warning=ExperimentalWarning',
  '--test',
  ...(!hasConcurrencyFlag && !normalizedExtraArgs.some((a) => a.startsWith('--test-concurrency='))
    ? [`--test-concurrency=${DEFAULT_TEST_CONCURRENCY}`]
    : []),
  ...(tapMode && !hasReporterFlag
    ? ['--test-reporter=tap']
    : !hasReporterFlag
      ? [
          '--test-reporter=spec',
          '--test-reporter-destination=stdout',
          `--test-reporter=${STDERR_MIRROR_REPORTER_URL}`,
          '--test-reporter-destination=stderr',
        ]
      : []),
  ...normalizedExtraArgs,
  ...testFiles,
];

const childEnv = { ...process.env };
delete childEnv.NODE_TEST_CONTEXT;
for (const key of [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
]) {
  delete childEnv[key];
}
if (childEnv['GIT_CONFIG_COUNT'] === undefined) {
  childEnv['GIT_CONFIG_COUNT'] = '1';
  childEnv['GIT_CONFIG_KEY_0'] = 'core.autocrlf';
  childEnv['GIT_CONFIG_VALUE_0'] = 'false';
}

const result = spawnSync(process.execPath, nodeArgs, {
  stdio: 'inherit',
  env: childEnv,
});
if (result.error) {
  process.stderr.write(`[run-tests] Failed to spawn test runner: ${result.error.message}\n`);
  process.exit(1);
}
if (result.signal) {
  process.stderr.write(`[run-tests] Test runner terminated by signal ${result.signal}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
