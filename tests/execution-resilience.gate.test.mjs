import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: process.env,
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

test(
  'execution resilience gate: build, unit regressions, engine failover UI and legacy browser smoke',
  { timeout: 300_000 },
  () => {
    runPnpm(['-r', 'build']);
    run(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      '--test',
      'packages/shared/dist/drivers/availability.test.js',
      'packages/daemon/dist/db/channel-adapter-override.test.js',
      'packages/web/dist/app-runtime-status.test.js',
      'packages/web/dist/engine-availability.test.js',
    ]);
    run(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      'tests/e2e-wave2/executor-recovery.mjs',
    ]);
    run(process.execPath, [
      '--disable-warning=ExperimentalWarning',
      'tests/e2e-wave2/browser-smoke.mjs',
    ]);
  },
);