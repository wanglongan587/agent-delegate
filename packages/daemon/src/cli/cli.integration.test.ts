import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DaemonListeningBannerSchema,
  DaemonStatusResponseSchema,
  EventEnvelopeSchema,
  HealthResponseSchema,
} from '@agent-delegate/contracts';
import {
  initializeStateRoot,
  isPosixPlatform,
  readDaemonInfo,
  writeDaemonInfo,
} from '../config/index.js';
import { SqliteStore } from '../adapters/sqlite/sqlite-store.js';
import { runDaemonServe, startDaemonRuntime } from '../composition/daemon-serve-runtime.js';
import { createDefaultCliRegistry, runCli } from './main.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(THIS_DIR, '../../bin/agent-delegate.js');

function createTempDir(prefix = 'ad-m3-cli-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runBinSync(
  args: readonly string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: options?.cwd,
    env: options?.env ?? process.env,
    encoding: 'utf8',
    timeout: options?.timeoutMs ?? 30_000,
  });
}

function runBinAsync(
  args: readonly string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status, signal) => {
      resolve({ status, signal, stdout, stderr });
    });
  });
}

async function runCliInMemory(
  argv: readonly string[],
  options?: {
    extraCommands?: Parameters<typeof createDefaultCliRegistry>[0];
    env?: NodeJS.ProcessEnv;
  },
) {
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdout = '';
  let stderr = '';
  stdoutStream.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  stderrStream.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  const code = await runCli(argv, {
    stdout: stdoutStream,
    stderr: stderrStream,
    env: options?.env ?? process.env,
    extraCommands: options?.extraCommands,
    binPath: BIN_PATH,
  });
  return { code, stdout, stderr };
}

describe('F12 Thin agent-delegate CLI & Daemon Lifecycle Suite', () => {
  it('verifies bin/agent-delegate.js permissions, zero static node:sqlite imports, and exact 0-byte stderr without --disable-warning', () => {
    if (isPosixPlatform()) {
      const stat = fs.statSync(BIN_PATH);
      assert.equal(stat.mode & 0o111, 0o111, 'bin/agent-delegate.js must be executable (0755)');
    }
    const binContent = fs.readFileSync(BIN_PATH, 'utf8');
    assert.ok(binContent.startsWith('#!/usr/bin/env node'));

    // Prove via module.registerHooks in an isolated child process (NO warning flags!) that loading
    // dist/cli/main.js and dist/cli/index.js NEVER resolves or imports node:sqlite!
    const mainModulePath = path.resolve(THIS_DIR, './main.js');
    const indexModulePath = path.resolve(THIS_DIR, './index.js');
    // M5 thin-CLI command modules must also stay sqlite-free (doctor/run/abort/approve + shared helpers).
    const m5ModulePath = path.resolve(THIS_DIR, './commands/client-commands.js');
    const m5SharedModulePath = path.resolve(THIS_DIR, './commands/command-helpers.js');
    const hookProbe = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { registerHooks } from 'node:module';
        registerHooks({
          resolve(specifier, ctx, nextResolve) {
            if (specifier === 'node:sqlite' || specifier === 'sqlite') {
              throw new Error('FORBIDDEN_SQLITE_IMPORT:' + specifier);
            }
            return nextResolve(specifier, ctx);
          },
        });
        await import(${JSON.stringify(pathToFileURL(mainModulePath).href)});
        await import(${JSON.stringify(pathToFileURL(indexModulePath).href)});
        await import(${JSON.stringify(pathToFileURL(m5ModulePath).href)});
        await import(${JSON.stringify(pathToFileURL(m5SharedModulePath).href)});
        console.log('SQLITE_FREE_OK');
        `,
      ],
      { encoding: 'utf8', timeout: 20_000 },
    );
    assert.equal(hookProbe.status, 0, hookProbe.stderr);
    assert.equal(hookProbe.stdout.trim(), 'SQLITE_FREE_OK');
    assert.equal(Buffer.byteLength(hookProbe.stderr, 'utf8'), 0);

    // Subprocess --help, --version, and daemon status --json without --disable-warning -> 0 stderr bytes!
    const tmpDir = createTempDir();
    try {
      const helpRes = runBinSync(['--help']);
      assert.equal(helpRes.status, 0);
      assert.equal(Buffer.byteLength(helpRes.stderr, 'utf8'), 0);
      assert.match(helpRes.stdout, /daemon serve/);
      assert.match(helpRes.stdout, /events watch/);

      const verRes = runBinSync(['--version', '--json']);
      assert.equal(verRes.status, 0);
      assert.equal(Buffer.byteLength(verRes.stderr, 'utf8'), 0);
      assert.deepEqual(JSON.parse(verRes.stdout), { version: '0.1.0' });

      const statusRes = runBinSync(['daemon', 'status', '--state-dir', tmpDir, '--json']);
      assert.equal(statusRes.status, 0);
      assert.equal(Buffer.byteLength(statusRes.stderr, 'utf8'), 0);
      const parsedStatus = DaemonStatusResponseSchema.parse(JSON.parse(statusRes.stdout));
      assert.equal(parsedStatus.running, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces strict argument parsing, global flag positioning, and M5 command registry extensibility', async () => {
    const tmpDir = createTempDir();
    try {
      // Global flags in leading, interleaved, trailing, and --state-dir=<path> positions all succeed.
      for (const argv of [
        ['--state-dir', tmpDir, '--json', 'daemon', 'status'],
        ['daemon', '--state-dir', tmpDir, 'status', '--json'],
        ['daemon', 'status', `--state-dir=${tmpDir}`, '--json'],
      ]) {
        const res = await runCliInMemory(argv);
        assert.equal(res.code, 0, `Failed for ${argv.join(' ')}: ${res.stderr}`);
        assert.equal(res.stderr, '');
        assert.equal(DaemonStatusResponseSchema.parse(JSON.parse(res.stdout)).stateDir, tmpDir);
      }

      // Usage errors MUST exit 2.
      for (const badArgv of [
        [],
        ['unknown-cmd'],
        ['daemon'],
        ['daemon', 'unknown-sub'],
        ['events'],
        ['health', '--bogus-flag'],
        ['health', 'unexpected-positional'],
        ['--state-dir', '--json', 'health'],
        ['--state-dir', '--', 'health'],
        ['--json=true', 'health'],
        ['daemon', 'serve', '--port', '--json'],
        ['events', 'watch', '--limit', '--replay-only'],
        ['events', 'watch', '--limit', '0'],
        ['events', 'watch', '--limit', '-1'],
        ['events', 'watch', '--limit', 'abc'],
        ['events', 'watch', '--limit', '9007199254740992'],
        ['events', 'watch', '--after-seq', '-1'],
        ['events', 'watch', '--after-seq', '1.5'],
        ['daemon', 'serve', '--port', '70000'],
      ]) {
        const res = await runCliInMemory(badArgv);
        assert.equal(
          res.code,
          2,
          `Expected exit 2 for ${JSON.stringify(badArgv)}, got ${res.code}`,
        );
      }

      // M5 extensibility proof: register mock `run` (`string[]` repeatable + prompt/resume/session-id)
      // & `approve` (positional + choice).
      let capturedRun: Record<string, unknown> | null = null;
      let capturedApprove: { pos: readonly string[]; decision: unknown } | null = null;
      const m5Extras = [
        {
          path: ['run'],
          summary: 'Mock M5 run',
          usage: 'run --adapter <id> --allow-path <path>...',
          options: [
            {
              name: 'adapter',
              type: 'string' as const,
              required: true,
              choices: ['claude-code', 'codex', 'opencode', 'pi'],
              description: 'Adapter',
            },
            { name: 'prompt', type: 'string' as const, description: 'Prompt text' },
            { name: 'resume', type: 'string' as const, description: 'Resume session ID' },
            { name: 'session-id', type: 'string' as const, description: 'Session ID' },
            { name: 'allow-path', type: 'string[]' as const, description: 'Allowed paths' },
          ],
          handler: (ctx: { options: Readonly<Record<string, unknown>> }) => {
            capturedRun = { ...ctx.options };
            return 0;
          },
        },
        {
          path: ['approve'],
          summary: 'Mock M5 approve',
          usage: 'approve <requestId> --decision <d>',
          minPositionals: 1,
          maxPositionals: 1,
          options: [
            {
              name: 'decision',
              type: 'string' as const,
              required: true,
              choices: ['allow_once', 'allow_session', 'deny'],
              description: 'Decision',
            },
          ],
          handler: (ctx: {
            positionals: readonly string[];
            options: Readonly<Record<string, unknown>>;
          }) => {
            capturedApprove = { pos: ctx.positionals, decision: ctx.options['decision'] };
            return 0;
          },
        },
      ];

      const runRes = await runCliInMemory(
        [
          'run',
          '--adapter',
          'codex',
          '--allow-path',
          'packages/shared',
          '--allow-path',
          'packages/daemon',
        ],
        { extraCommands: m5Extras },
      );
      assert.equal(runRes.code, 0);
      assert.deepEqual(capturedRun, {
        adapter: 'codex',
        'allow-path': ['packages/shared', 'packages/daemon'],
      });

      // Defect 7 regression: missing value followed by a registered flag MUST still exit 2.
      const missingBeforeFlag = await runCliInMemory(['run', '--adapter', '--prompt', 'hi'], {
        extraCommands: m5Extras,
      });
      assert.equal(missingBeforeFlag.code, 2);

      // Defect 7 regression: valid space-separated dash-prefixed string values parse cleanly!
      const dashPromptRes = await runCliInMemory(
        [
          'run',
          '--adapter',
          'codex',
          '--prompt',
          '--flag explain this',
          '--resume',
          '-evil',
          '--session-id',
          '-bad',
        ],
        { extraCommands: m5Extras },
      );
      assert.equal(dashPromptRes.code, 0, dashPromptRes.stderr);
      assert.deepEqual(capturedRun, {
        adapter: 'codex',
        prompt: '--flag explain this',
        resume: '-evil',
        'session-id': '-bad',
      });

      const shortDashPromptRes = await runCliInMemory(
        ['run', '--adapter', 'codex', '--prompt', '-a list files'],
        { extraCommands: m5Extras },
      );
      assert.equal(shortDashPromptRes.code, 0, shortDashPromptRes.stderr);
      assert.deepEqual(capturedRun, {
        adapter: 'codex',
        prompt: '-a list files',
      });

      const appRes = await runCliInMemory(['approve', 'req_123', '--decision', 'allow_once'], {
        extraCommands: m5Extras,
      });
      assert.equal(appRes.code, 0);
      assert.deepEqual(capturedApprove, { pos: ['req_123'], decision: 'allow_once' });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs daemon serve with startup crash reconciliation, single-line listening banner, and clean SIGTERM teardown', async () => {
    const tmpDir = createTempDir();
    try {
      // Pre-seed a dead non-terminal process_runs row BEFORE daemon serve starts!
      const { paths } = initializeStateRoot(tmpDir);
      const seedStore = new SqliteStore({ dbPath: paths.dbPath });
      seedStore.repos.processRuns.create({
        id: 'orphan_run_1',
        backend: 'process_group',
        status: 'running',
        pid: 9999999,
        pgid: 9999999,
        bootId: '00000000-0000-0000-0000-000000000000',
        processStartTicks: '1',
        command: ['sleep', '10'],
        cwd: tmpDir,
        logPath: path.join(paths.logsDir, 'orphan_run_1', 'agent.jsonl'),
        stderrPath: path.join(paths.logsDir, 'orphan_run_1', 'stderr.log'),
      });
      seedStore.close();

      const child = spawn(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          BIN_PATH,
          'daemon',
          'serve',
          '--state-dir',
          tmpDir,
          '--port',
          '0',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let bannerLine = '';
      let stderrOut = '';
      child.stderr.on('data', (c: Buffer) => {
        stderrOut += c.toString('utf8');
      });

      try {
        bannerLine = await new Promise<string>((resolve, reject) => {
          let buf = '';
          let settled = false;
          const finish = (err: Error | null, line?: string): void => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);
            child.stdout.off('data', onData);
            child.off('exit', onExit);
            child.off('error', onError);
            if (err !== null) {
              reject(err);
            } else {
              resolve(line!);
            }
          };
          const timer = setTimeout(
            () => finish(new Error(`Timed out waiting for banner. stderr=${stderrOut}`)),
            30_000,
          );
          const onData = (chunk: Buffer): void => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              finish(null, buf.slice(0, nl));
            }
          };
          const onExit = (code: number | null): void => {
            finish(new Error(`daemon serve exited early (${code}): ${stderrOut}`));
          };
          const onError = (err: Error): void => {
            finish(new Error(`daemon serve spawn error (${err.message}): ${stderrOut}`));
          };
          child.stdout.on('data', onData);
          child.once('exit', onExit);
          child.once('error', onError);
        });

        const banner = DaemonListeningBannerSchema.parse(JSON.parse(bannerLine));
        assert.equal(banner.pid, child.pid);
        assert.equal(banner.host, '127.0.0.1');
        assert.equal(banner.stateDir, tmpDir);

        if (isPosixPlatform()) {
          // Verify daemon.json and daemon_token modes are 0600.
          assert.equal(fs.lstatSync(paths.daemonInfoPath).mode & 0o777, 0o600);
          assert.equal(fs.lstatSync(paths.tokenPath).mode & 0o777, 0o600);
        }

        // Verify process.reconciled event is visible via health & events watch --replay-only --json!
        const healthRes = runBinSync(['health', '--state-dir', tmpDir, '--json']);
        assert.equal(healthRes.status, 0, healthRes.stderr);
        assert.equal(Buffer.byteLength(healthRes.stderr, 'utf8'), 0);
        const health = HealthResponseSchema.parse(JSON.parse(healthRes.stdout));
        assert.ok(health.latestSeqId >= 1);
        assert.equal(health.sqliteWal, true);

        const watchRes = runBinSync([
          'events',
          'watch',
          '--state-dir',
          tmpDir,
          '--after-seq',
          '0',
          '--replay-only',
          '--json',
        ]);
        assert.equal(watchRes.status, 0, watchRes.stderr);
        assert.equal(Buffer.byteLength(watchRes.stderr, 'utf8'), 0);
        const events = watchRes.stdout
          .trim()
          .split('\n')
          .map((l) => EventEnvelopeSchema.parse(JSON.parse(l)));
        assert.ok(
          events.some((e) => e.event_type === 'process.reconciled' && e.run_id === 'orphan_run_1'),
        );

        if (isPosixPlatform()) {
          // Send SIGTERM -> clean exit 0 & daemon.json removed!
          const exitCode = await new Promise<number | null>((resolve) => {
            child.once('exit', (code) => resolve(code));
            child.kill('SIGTERM');
          });
          assert.equal(exitCode, 0);
          assert.equal(readDaemonInfo(paths), null);
        } else {
          // On Windows, child.kill('SIGTERM') is TerminateProcess; stop cleanly via `daemon stop`.
          const stopRes = runBinSync(['daemon', 'stop', '--state-dir', tmpDir, '--json']);
          assert.equal(stopRes.status, 0, stopRes.stderr);
          const exitCode = await new Promise<number | null>((resolve) => {
            if (child.exitCode !== null) {
              resolve(child.exitCode);
              return;
            }
            child.once('exit', (code) => resolve(code));
          });
          assert.equal(exitCode, 0);
          assert.equal(readDaemonInfo(paths), null);
        }
      } finally {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers only the exact idle desktop orphan identified by the host', async () => {
    const stateDir = createTempDir();
    const args = ['--state-dir', stateDir, '--json'];
    try {
      const start = runBinSync(['daemon', 'start', ...args]);
      assert.equal(start.status, 0, start.stderr);
      const { paths } = initializeStateRoot(stateDir);
      const old = readDaemonInfo(paths);
      assert.ok(old);
      const recover = (startedAt: string) =>
        startDaemonRuntime({
          stateDir,
          port: 0,
          env: {
            ...process.env,
            AGENT_DELEGATE_DESKTOP_ORPHAN: `${old.pid}:${old.port}:${startedAt}`,
          },
        });
      await assert.rejects(recover('mismatched'), /already running/i);
      assert.deepEqual(readDaemonInfo(paths), old);
      const replacement = await recover(old.startedAt);
      try {
        assert.equal(readDaemonInfo(paths)?.pid, process.pid);
        assert.notEqual(old.pid, process.pid);
      } finally {
        await replacement.shutdown();
      }
    } finally {
      runBinSync(['daemon', 'stop', ...args]);
      fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('executes full subprocess daemon start -> health -> status -> stop lifecycle with 0 stderr bytes and CWD independence', () => {
    const tmpDir = createTempDir();
    try {
      const startRes = runBinSync([
        'daemon',
        'start',
        '--state-dir',
        tmpDir,
        '--port',
        '0',
        '--json',
      ]);
      assert.equal(startRes.status, 0, startRes.stderr);
      assert.equal(Buffer.byteLength(startRes.stderr, 'utf8'), 0);
      const started = JSON.parse(startRes.stdout) as {
        status: string;
        running: boolean;
        pid: number;
        port: number;
      };
      assert.equal(started.status, 'started');
      assert.equal(started.running, true);
      assert.ok(started.pid > 0);
      assert.ok(started.port > 0);

      try {
        const token = fs.readFileSync(path.join(tmpDir, 'daemon_token'), 'utf8').trim();

        // Run health --json from /tmp (CWD independence) with ZERO warning flags -> 0 stderr bytes!
        const healthRes = runBinSync(['health', '--state-dir', tmpDir, '--json'], {
          cwd: os.tmpdir(),
        });
        assert.equal(healthRes.status, 0, healthRes.stderr);
        assert.equal(Buffer.byteLength(healthRes.stderr, 'utf8'), 0);
        assert.equal(healthRes.stdout.includes(token), false);
        const health = HealthResponseSchema.parse(JSON.parse(healthRes.stdout));
        assert.equal(health.ok, true);
        assert.equal(health.pid, started.pid);
        assert.equal(health.sqliteWal, true);

        // Run daemon status --json -> 0 stderr bytes, valid DaemonStatusResponseSchema, no token leak.
        const statusRes = runBinSync(['daemon', 'status', '--state-dir', tmpDir, '--json']);
        assert.equal(statusRes.status, 0, statusRes.stderr);
        assert.equal(Buffer.byteLength(statusRes.stderr, 'utf8'), 0);
        assert.equal(statusRes.stdout.includes(token), false);
        const statusObj = DaemonStatusResponseSchema.parse(JSON.parse(statusRes.stdout));
        assert.equal(statusObj.running, true);
        assert.equal(statusObj.pid, started.pid);
        assert.equal(statusObj.port, started.port);

        // Second daemon start is idempotent (already_running, same PID).
        const startAgain = runBinSync(['daemon', 'start', '--state-dir', tmpDir, '--json']);
        assert.equal(startAgain.status, 0, startAgain.stderr);
        assert.equal(Buffer.byteLength(startAgain.stderr, 'utf8'), 0);
        const againJson = JSON.parse(startAgain.stdout) as { status: string; pid: number };
        assert.equal(againJson.status, 'already_running');
        assert.equal(againJson.pid, started.pid);

        // Explicit conflicting --port on already-running daemon -> exit 1 without killing daemon.
        const conflictPort = started.port === 65535 ? 65534 : started.port + 1;
        const conflictRes = runBinSync([
          'daemon',
          'start',
          '--state-dir',
          tmpDir,
          '--port',
          String(conflictPort),
        ]);
        assert.equal(conflictRes.status, 1);

        // Stop cleanly -> exit 0, 0 stderr bytes, daemon.json removed.
        const stopRes = runBinSync(['daemon', 'stop', '--state-dir', tmpDir, '--json']);
        assert.equal(stopRes.status, 0, stopRes.stderr);
        assert.equal(Buffer.byteLength(stopRes.stderr, 'utf8'), 0);
        const stopped = JSON.parse(stopRes.stdout) as { stopped: boolean; wasRunning: boolean };
        assert.equal(stopped.stopped, true);
        assert.equal(stopped.wasRunning, true);
        assert.equal(fs.existsSync(path.join(tmpDir, 'daemon.json')), false);

        // Second stop is idempotent (wasRunning: false, exit 0, 0 stderr bytes).
        const stopAgain = runBinSync(['daemon', 'stop', '--state-dir', tmpDir, '--json']);
        assert.equal(stopAgain.status, 0, stopAgain.stderr);
        assert.equal(Buffer.byteLength(stopAgain.stderr, 'utf8'), 0);
        assert.equal((JSON.parse(stopAgain.stdout) as { wasRunning: boolean }).wasRunning, false);
      } finally {
        runBinSync(['daemon', 'stop', '--state-dir', tmpDir]);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('propagates EADDRINUSE and disallowed --host 0.0.0.0 failures promptly on daemon start', async () => {
    const tmpDir = createTempDir();
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const busyPort = (blocker.address() as net.AddressInfo).port;
    try {
      const t0 = performance.now();
      const conflictRes = runBinSync([
        'daemon',
        'start',
        '--state-dir',
        tmpDir,
        '--port',
        String(busyPort),
      ]);
      const elapsed = performance.now() - t0;
      assert.equal(conflictRes.status, 1);
      assert.ok(elapsed < 5000, `Expected fast EADDRINUSE failure, took ${elapsed}ms`);
      assert.match(conflictRes.stderr, /EADDRINUSE/i);
      assert.equal(fs.existsSync(path.join(tmpDir, 'daemon.json')), false);

      // Disallowed bind host rejected immediately before spawning.
      const badHostRes = runBinSync([
        'daemon',
        'start',
        '--state-dir',
        tmpDir,
        '--host',
        '0.0.0.0',
      ]);
      assert.equal(badHostRes.status, 1);
      assert.match(badHostRes.stderr, /loopback|0\.0\.0\.0/i);

      // Early child startup crash (bogus supervisor backend) propagates child diagnostic stderr promptly.
      const badBackendRes = runBinSync(['daemon', 'start', '--state-dir', tmpDir, '--port', '0'], {
        env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'bogus_backend' },
      });
      assert.equal(badBackendRes.status, 1);
      assert.match(badBackendRes.stderr, /bogus_backend|supervisor/i);
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles stale daemon.json and recycled PIDs with ZERO OS signals to live bystander processes', async () => {
    const tmpDir = createTempDir();
    // Spawn a real live signal-trapping bystander process!
    const bystander = spawn(
      process.execPath,
      [
        '-e',
        `
        let gotSig = false;
        process.on('SIGTERM', () => { gotSig = true; process.stdout.write('GOT_SIGTERM\\n'); });
        process.stdout.write('READY\\n');
        setInterval(() => {}, 1000);
        `,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let bystanderOut = '';
    try {
      await new Promise<void>((resolve, reject) => {
        bystander.stdout.on('data', (c: Buffer) => {
          bystanderOut += c.toString('utf8');
          if (bystanderOut.includes('READY')) resolve();
        });
        bystander.once('exit', () => reject(new Error('bystander exited early')));
      });

      // Pick a guaranteed unused loopback port (bind and immediately close).
      const probeSock = net.createServer();
      await new Promise<void>((r) => probeSock.listen(0, '127.0.0.1', () => r()));
      const deadPort = (probeSock.address() as net.AddressInfo).port;
      await new Promise<void>((r) => probeSock.close(() => r()));

      const { paths } = initializeStateRoot(tmpDir);
      const staleInfo = {
        pid: bystander.pid!,
        host: '127.0.0.1',
        port: deadPort,
        startedAt: new Date().toISOString(),
        version: '0.1.0',
      };
      writeDaemonInfo(paths, staleInfo);

      // 1. daemon status reports stale WITHOUT deleting daemon.json.
      const statusRes = runBinSync(['daemon', 'status', '--state-dir', tmpDir, '--json']);
      assert.equal(statusRes.status, 0, statusRes.stderr);
      assert.equal(Buffer.byteLength(statusRes.stderr, 'utf8'), 0);
      const statusJson = JSON.parse(statusRes.stdout) as { running: boolean; stale: boolean };
      assert.equal(statusJson.running, false);
      assert.equal(statusJson.stale, true);
      assert.equal(fs.existsSync(paths.daemonInfoPath), true);

      // 2. daemon stop removes stale daemon.json with ZERO signals to bystander!
      const stopRes = runBinSync(['daemon', 'stop', '--state-dir', tmpDir, '--json']);
      assert.equal(stopRes.status, 0, stopRes.stderr);
      const stopJson = JSON.parse(stopRes.stdout) as { stopped: boolean; staleRemoved: boolean };
      assert.equal(stopJson.stopped, true);
      assert.equal(stopJson.staleRemoved, true);
      assert.equal(fs.existsSync(paths.daemonInfoPath), false);

      // 3. Re-plant stale daemon.json -> daemon start recovers and starts healthy daemon with ZERO signals to bystander!
      writeDaemonInfo(paths, staleInfo);
      const startRes = runBinSync([
        'daemon',
        'start',
        '--state-dir',
        tmpDir,
        '--port',
        '0',
        '--json',
      ]);
      assert.equal(startRes.status, 0, startRes.stderr);
      assert.equal(Buffer.byteLength(startRes.stderr, 'utf8'), 0);
      runBinSync(['daemon', 'stop', '--state-dir', tmpDir]);

      await new Promise((r) => setTimeout(r, 50));
      assert.equal(bystander.exitCode, null, 'Bystander must still be alive');
      assert.equal(bystanderOut.includes('GOT_SIGTERM'), false, 'Bystander must receive 0 signals');
    } finally {
      bystander.kill('SIGKILL');
      await new Promise<void>((r) => bystander.once('exit', () => r()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects missing or symlinked daemon.json / daemon_token safely without following or unlinking symlinks', () => {
    const tmpDir = createTempDir();
    try {
      // Missing daemon.json -> health exits 1 with 0 stdout bytes.
      const missingRes = runBinSync(['health', '--state-dir', tmpDir, '--json']);
      assert.equal(missingRes.status, 1);
      assert.equal(missingRes.stdout, '');
      assert.ok(missingRes.stderr.length > 0);

      if (isPosixPlatform()) {
        // Symlink daemon.json -> status/health/stop exit 1 and symlink stays intact.
        const victim = path.join(tmpDir, 'victim.json');
        fs.writeFileSync(victim, '{"keep":true}');
        fs.symlinkSync(victim, path.join(tmpDir, 'daemon.json'));
        for (const cmd of [
          ['health', '--state-dir', tmpDir],
          ['daemon', 'status', '--state-dir', tmpDir],
          ['daemon', 'stop', '--state-dir', tmpDir],
        ]) {
          const res = runBinSync(cmd);
          assert.equal(
            res.status,
            1,
            `Expected exit 1 for symlinked daemon.json on ${cmd.join(' ')}`,
          );
        }
        assert.equal(fs.lstatSync(path.join(tmpDir, 'daemon.json')).isSymbolicLink(), true);
        assert.equal(fs.readFileSync(victim, 'utf8'), '{"keep":true}');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises events watch: empty --replay-only, populated replay, --limit exact cutoff, live tail, replay_truncated, SIGINT, and auth error hygiene', async () => {
    const tmpDir = createTempDir();
    const handle = await startDaemonRuntime({ stateDir: tmpDir, host: '127.0.0.1', port: 0 });
    try {
      // 1. Empty DB with --replay-only --json -> 0 stdout lines, 0 stderr bytes, exit 0.
      const emptyRes = await runBinAsync([
        'events',
        'watch',
        '--state-dir',
        tmpDir,
        '--replay-only',
        '--json',
      ]);
      assert.equal(emptyRes.status, 0, emptyRes.stderr);
      assert.equal(emptyRes.stdout, '');
      assert.equal(Buffer.byteLength(emptyRes.stderr, 'utf8'), 0);

      // Seed 5 events.
      for (let i = 1; i <= 5; i += 1) {
        handle.eventBus.publish({ event_type: 'demo.step', payload: { step: i } });
      }

      // 2. Populated --after-seq 0 --replay-only --json -> exact 5 valid NDJSON EventEnvelope lines, 0 stderr bytes!
      const replay5 = await runBinAsync([
        'events',
        'watch',
        '--state-dir',
        tmpDir,
        '--after-seq',
        '0',
        '--replay-only',
        '--json',
      ]);
      assert.equal(replay5.status, 0, replay5.stderr);
      assert.equal(Buffer.byteLength(replay5.stderr, 'utf8'), 0);
      const parsed5 = replay5.stdout
        .trim()
        .split('\n')
        .map((line) => EventEnvelopeSchema.parse(JSON.parse(line)));
      assert.deepEqual(
        parsed5.map((e) => e.seq_id),
        [1, 2, 3, 4, 5],
      );

      // 3. Exact --limit 2 cutoff when 5 events exist -> exact 2 lines (never 3), 0 stderr bytes.
      const limit2 = await runBinAsync([
        'events',
        'watch',
        '--state-dir',
        tmpDir,
        '--after-seq',
        '0',
        '--limit',
        '2',
        '--json',
      ]);
      assert.equal(limit2.status, 0, limit2.stderr);
      assert.equal(Buffer.byteLength(limit2.stderr, 'utf8'), 0);
      const parsed2 = limit2.stdout
        .trim()
        .split('\n')
        .map((line) => EventEnvelopeSchema.parse(JSON.parse(line)));
      assert.deepEqual(
        parsed2.map((e) => e.seq_id),
        [1, 2],
      );

      // 4. Live tail mode (--limit 2 without --after-seq) waits for post-connect events 6 and 7.
      const livePromise = runBinAsync([
        'events',
        'watch',
        '--state-dir',
        tmpDir,
        '--limit',
        '2',
        '--json',
      ]);
      // Wait for subscriber to attach to EventBus before publishing live events!
      const subDeadline = Date.now() + 15_000;
      while (handle.eventBus.subscriberCount < 1 && Date.now() < subDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(handle.eventBus.subscriberCount, 1);
      handle.eventBus.publish({ event_type: 'demo.live', payload: { n: 6 } });
      handle.eventBus.publish({ event_type: 'demo.live', payload: { n: 7 } });
      handle.eventBus.publish({ event_type: 'demo.live', payload: { n: 8 } });
      const liveRes = await livePromise;
      assert.equal(liveRes.status, 0, liveRes.stderr);
      assert.equal(Buffer.byteLength(liveRes.stderr, 'utf8'), 0);
      const liveEvents = liveRes.stdout
        .trim()
        .split('\n')
        .map((l) => EventEnvelopeSchema.parse(JSON.parse(l)));
      assert.deepEqual(
        liveEvents.map((e) => e.seq_id),
        [6, 7],
      );

      // 5. Prune 1..4 -> replay_truncated notice on stderr + surviving 5..8 as valid NDJSON on stdout, exit 0!
      handle.store.repos.eventsLog.pruneBeforeSeq(5);
      const truncRes = await runBinAsync([
        'events',
        'watch',
        '--state-dir',
        tmpDir,
        '--after-seq',
        '0',
        '--replay-only',
        '--json',
      ]);
      assert.equal(truncRes.status, 0, truncRes.stderr);
      assert.match(truncRes.stderr, /truncated/i);
      const truncEvents = truncRes.stdout
        .trim()
        .split('\n')
        .map((l) => EventEnvelopeSchema.parse(JSON.parse(l)));
      assert.deepEqual(
        truncEvents.map((e) => e.seq_id),
        [5, 6, 7, 8],
      );

      // 6. Live watch interrupted with SIGINT exits 0 cleanly!
      const watchChild = spawn(
        process.execPath,
        [BIN_PATH, 'events', 'watch', '--state-dir', tmpDir, '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      try {
        const deadline = Date.now() + 15_000;
        while (handle.eventBus.subscriberCount < 1 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        const sigResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            watchChild.once('exit', (code, signal) => resolve({ code, signal }));
            watchChild.kill('SIGINT');
          },
        );
        if (isPosixPlatform()) {
          assert.equal(sigResult.code, 0);
        } else {
          assert.ok(
            sigResult.code === 0 || (sigResult.code === null && sigResult.signal === 'SIGINT'),
          );
        }
      } finally {
        if (watchChild.exitCode === null) {
          watchChild.kill('SIGKILL');
        }
      }

      // 7. Wrong daemon_token -> exits 1 without leaking token!
      const wrongTokenDir = createTempDir();
      try {
        const { paths: wrongPaths, daemonToken: wrongToken } = initializeStateRoot(wrongTokenDir);
        writeDaemonInfo(wrongPaths, handle.daemonInfo);
        const badAuthRes = await runBinAsync([
          'events',
          'watch',
          '--state-dir',
          wrongTokenDir,
          '--replay-only',
          '--json',
        ]);
        assert.equal(badAuthRes.status, 1);
        assert.equal(badAuthRes.stderr.includes(wrongToken), false);
        assert.equal(badAuthRes.stdout.includes(wrongToken), false);
      } finally {
        fs.rmSync(wrongTokenDir, { recursive: true, force: true });
      }
    } finally {
      await handle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reaps active managed child processes cleanly on idempotent double-shutdown before closing SQLite', async () => {
    const tmpDir = createTempDir();
    const handle = await startDaemonRuntime({ stateDir: tmpDir, host: '127.0.0.1', port: 0 });
    try {
      // Spawn a real supervised long-lived child process.
      const runId = `run_${crypto.randomUUID()}`;
      const managed = await handle.supervisor.spawnManaged({
        runId,
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1000)'],
        cwd: tmpDir,
        graceMs: 300,
      });
      assert.equal(handle.supervisor.activeCount, 1);
      const childPid = managed.pid!;

      // Trigger concurrent double-shutdown (idempotent).
      await Promise.all([handle.shutdown(), handle.shutdown()]);

      // Child process must be completely reaped & daemon.json removed.
      assert.equal(readDaemonInfo(handle.paths), null);
      let alive = true;
      try {
        process.kill(childPid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `Expected supervised child pid=${childPid} to be reaped`);

      // Re-open SQLite to confirm terminal 'stopped' row persisted cleanly before store.close()!
      const verifyStore = new SqliteStore({ dbPath: handle.paths.dbPath });
      try {
        const row = verifyStore.repos.processRuns.findById(runId);
        assert.notEqual(row, null);
        assert.equal(row?.status, 'stopped');
      } finally {
        verifyStore.close();
      }
    } finally {
      await handle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles piped EPIPE cleanly across 15 replay-only and 15 limit trials with exit 0 and exact 0 stderr bytes, plus zero listener leak on reused streams', async () => {
    const tmpDir = createTempDir();
    const handle = await startDaemonRuntime({ stateDir: tmpDir, host: '127.0.0.1', port: 0 });
    try {
      // Seed 120 events (larger than a tiny downstream reader window, single replay page burst).
      for (let i = 1; i <= 120; i += 1) {
        handle.eventBus.publish({
          event_type: 'pipe.burst',
          payload: { index: i, padding: 'x'.repeat(256) },
        });
      }

      const runPipedHeadTrial = (cliArgs: readonly string[]) =>
        new Promise<{ code: number | null; stderr: string; linesRead: number }>(
          (resolve, reject) => {
            const child = spawn(process.execPath, [BIN_PATH, ...cliArgs], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stderr = '';
            let stdoutBuf = '';
            let linesRead = 0;
            let pipeClosed = false;

            child.stderr.on('data', (c: Buffer) => {
              stderr += c.toString('utf8');
            });
            child.stdout.on('data', (c: Buffer) => {
              if (pipeClosed) {
                return;
              }
              stdoutBuf += c.toString('utf8');
              const lines = stdoutBuf.split('\n');
              if (lines.length - 1 >= 2) {
                linesRead = 2;
                pipeClosed = true;
                // Simulate `| head -n 2` closing the read end of the pipe immediately!
                child.stdout.destroy();
              }
            });
            child.on('error', reject);
            child.on('close', (code) => {
              resolve({ code, stderr, linesRead });
            });
          },
        );

      for (let trial = 1; trial <= 15; trial += 1) {
        const res = await runPipedHeadTrial([
          'events',
          'watch',
          '--state-dir',
          tmpDir,
          '--after-seq',
          '0',
          '--replay-only',
          '--json',
        ]);
        assert.equal(res.code, 0, `replay-only EPIPE trial ${trial} failed: stderr=${res.stderr}`);
        assert.equal(
          Buffer.byteLength(res.stderr, 'utf8'),
          0,
          `replay-only EPIPE trial ${trial} emitted stderr: ${res.stderr}`,
        );
        assert.equal(res.linesRead, 2);
      }

      for (let trial = 1; trial <= 15; trial += 1) {
        const res = await runPipedHeadTrial([
          'events',
          'watch',
          '--state-dir',
          tmpDir,
          '--after-seq',
          '0',
          '--limit',
          '100',
          '--json',
        ]);
        assert.equal(res.code, 0, `limit EPIPE trial ${trial} failed: stderr=${res.stderr}`);
        assert.equal(
          Buffer.byteLength(res.stderr, 'utf8'),
          0,
          `limit EPIPE trial ${trial} emitted stderr: ${res.stderr}`,
        );
        assert.equal(res.linesRead, 2);
      }

      // Reused in-memory stream must cleanly detach EPIPE/close/finish listeners after drain.
      const reusedOut = new PassThrough();
      reusedOut.resume();
      const errOut = new PassThrough();
      errOut.resume();
      const baseErrorListeners = reusedOut.listenerCount('error');
      const baseCloseListeners = reusedOut.listenerCount('close');
      for (let i = 0; i < 3; i += 1) {
        const code = await runCli(
          [
            'events',
            'watch',
            '--state-dir',
            tmpDir,
            '--after-seq',
            '115',
            '--replay-only',
            '--json',
          ],
          { stdout: reusedOut, stderr: errOut, binPath: BIN_PATH },
        );
        assert.equal(code, 0);
      }
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(reusedOut.listenerCount('error'), baseErrorListeners);
      assert.equal(reusedOut.listenerCount('close'), baseCloseListeners);
    } finally {
      await handle.shutdown();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('invokes configureServer strictly before server.start() and rolls back cleanly on configureServer or banner write failure', async () => {
    const tmpDir = createTempDir();
    try {
      let hookSawListening: boolean | null = null;
      let hookSawDaemonInfo: unknown = 'unset';

      const handle = await startDaemonRuntime({
        stateDir: tmpDir,
        host: '127.0.0.1',
        port: 0,
        configureServer: ({ server, paths }) => {
          hookSawListening = server.isListening;
          hookSawDaemonInfo = readDaemonInfo(paths);
          server.registerAuthenticatedRoute('GET', '/api/m5-prebound', (ctx) => {
            ctx.sendJson(200, { readyBeforeStart: true });
          });
        },
      });
      try {
        assert.equal(hookSawListening, false, 'configureServer must run BEFORE server.start()');
        assert.equal(
          hookSawDaemonInfo,
          null,
          'daemon.json must not exist yet inside configureServer',
        );

        const res = await fetch(`${handle.address.baseUrl}/api/m5-prebound`, {
          headers: { Authorization: `Bearer ${handle.daemonToken}` },
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { readyBeforeStart: true });
      } finally {
        await handle.shutdown();
      }

      // Throwing configureServer rolls back store and never writes daemon.json.
      const captured: { store: SqliteStore | null } = { store: null };
      await assert.rejects(
        () =>
          startDaemonRuntime({
            stateDir: tmpDir,
            host: '127.0.0.1',
            port: 0,
            configureServer: ({ store }) => {
              captured.store = store;
              throw new Error('configure failed');
            },
          }),
        /configure failed/,
      );
      assert.notEqual(captured.store, null);
      assert.equal(captured.store?.isOpen, false);
      assert.equal(fs.existsSync(path.join(tmpDir, 'daemon.json')), false);

      // Polish #11: synchronous stdout.write throw in runDaemonServe rolls back via handle.shutdown().
      const throwingStdout = new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      throwingStdout.write = (() => {
        throw new Error('injected stdout write failure');
      }) as unknown as Writable['write'];
      await assert.rejects(
        () =>
          runDaemonServe({
            stateDir: tmpDir,
            host: '127.0.0.1',
            port: 0,
            stdout: throwingStdout,
          }),
        /injected stdout write failure/,
      );
      assert.equal(fs.existsSync(path.join(tmpDir, 'daemon.json')), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
