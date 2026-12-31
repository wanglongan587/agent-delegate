import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

function runPnpm(args) {
  const execPath = process.env.npm_execpath;
  if (execPath && /\.(?:c?js|mjs)$/i.test(execPath)) {
    run(process.execPath, [execPath, ...args]);
    return;
  }
  if (process.platform === 'win32') {
    run('cmd.exe', ['/d', '/s', '/c', ['pnpm', ...args].join(' ')]);
    return;
  }
  run(pnpm, args);
}

function run(command, args) {
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: childEnv,
    timeout: 240_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(
    result.error ?? null,
    null,
    `${command} ${args.join(' ')} failed to spawn: ${String(result.error)}`,
  );
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(' ')} exited ${result.status}\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
  );
}

function resolveContractsDistTestPath() {
  if (fs.existsSync(path.resolve('packages/contracts/package.json'))) {
    return 'packages/contracts/dist-test/drivers/availability.test.js';
  }
  return 'packages/contracts/dist-test/drivers/availability.test.js';
}

test(
  'execution resilience gate 1/4: build, test:compile, and isolated unit regressions',
  { timeout: 300_000 },
  () => {
    runPnpm(['-r', 'build']);
    runPnpm(['--filter', '@agent-delegate/contracts', 'run', 'test:compile']);
    runPnpm(['--filter', '@agent-delegate/daemon', 'run', 'test:compile']);
    runPnpm(['--filter', '@agent-delegate/web', 'run', 'test:compile']);

    run(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      '--test',
      resolveContractsDistTestPath(),
      'packages/daemon/dist-test/adapters/sqlite/channel-adapter-override.test.js',
      'packages/daemon/dist-test/domain/mobile/mobile-triage-policy.test.js',
      'packages/daemon/dist-test/transport/mobile/mobile-server.test.js',
      'packages/web/dist-test/client/shared/state/runtime-status.test.js',
      'packages/web/dist-test/client/shared/lib/engine-availability.test.js',
      'tests/e2e/harness/channel-sync.test.mjs',
    ]);
  },
);

test('execution resilience gate 2/4: isolated mobile daemon wiring', { timeout: 240_000 }, () => {
  run(process.execPath, [
    '--disable-warning=ExperimentalWarning',
    '--test',
    'packages/daemon/dist-test/transport/mobile/mobile-wiring.test.js',
  ]);
});

test('execution resilience gate 3/4: browser failover recovery', { timeout: 240_000 }, (t) => {
  if (process.env.AD_SKIP_BROWSER_RESILIENCE === '1') {
    t.skip('AD_SKIP_BROWSER_RESILIENCE=1');
    return;
  }
  run(process.execPath, [
    '--disable-warning=ExperimentalWarning',
    'tests/e2e/browser/executor-recovery.mjs',
  ]);
});

test('execution resilience gate 4/4: browser smoke', { timeout: 240_000 }, (t) => {
  if (process.env.AD_SKIP_BROWSER_RESILIENCE === '1') {
    t.skip('AD_SKIP_BROWSER_RESILIENCE=1');
    return;
  }
  run(process.execPath, [
    '--disable-warning=ExperimentalWarning',
    'tests/e2e/browser/browser-smoke.mjs',
  ]);
});
