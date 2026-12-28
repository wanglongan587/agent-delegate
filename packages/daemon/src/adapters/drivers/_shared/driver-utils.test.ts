import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { isDeadProcState, readProcStat } from '../../../config/index.js';
import { buildSystemdUnitName, detectBackendDetailed } from '../../supervisor/index.js';
import {
  assertStaysAlive,
  collect,
  createDriverHarnessWith,
  createLiveHarnessWith,
  DETERMINISTIC_REAP_BACKEND,
  type HarnessOptions,
  type HarnessOptions as LiveHarnessOptions,
  isPidAlive,
  REAP_WAIT_MS,
  TEST_TIMEOUT_MS,
  waitForCondition,
} from '@agent-delegate/test-kit';
import { ClaudeCodeDriver } from '../claude-code/claude-code-driver.js';
import {
  awaitAbortedProbes,
  probeCliVersion,
  runProbeCommand,
  withProbeAbortSignal,
} from '../../../config/probe-runner.js';
import {
  buildToolDescription,
  looksLikeAuthFile,
  normalizeToolResultContent,
  parseJsonlFrame,
  safeNonNegativeInt,
  safeNonNegativeNumber,
  type StdoutLineFrame,
  StderrTail,
  toRawLogPointer,
} from './driver-utils.js';
import { initializeStateRoot } from '../../../config/index.js';
import { SqliteStore } from '../../sqlite/index.js';
import { SessionOverlay } from '../../git-overlay/session-overlay.js';
import { type SessionOverlayOptions } from '../../git-overlay/types.js';
import { ProcessSupervisor } from '../../supervisor/index.js';
import { PermissionBroker } from '../core/permission-broker.js';
import { McpPermissionServer } from '../core/mcp-permission-server.js';

function createHarness(prefix: string, opts?: HarnessOptions) {
  return createDriverHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createBroker: ({ repository, onPermissionRequested }) =>
        new PermissionBroker({
          repository,
          onEvent: (ev) => {
            if (ev.type === 'permission_requested') onPermissionRequested(ev.requestId);
          },
        }),
      createMounter: (args) => new SessionOverlay(args),
      createMcpServer: (args) => new McpPermissionServer(args),
    },
    prefix,
    opts,
  );
}

function createLiveHarness(prefix: string, opts?: LiveHarnessOptions) {
  return createLiveHarnessWith(
    {
      initializeStateRoot,
      createMemoryStore: () => new SqliteStore({ dbPath: ':memory:' }),
      createSupervisor: (args) => new ProcessSupervisor(args),
      createMounter: (args) => {
        const mounterOptions: SessionOverlayOptions = args;
        return { mounter: new SessionOverlay(mounterOptions), mounterOptions };
      },
      createBroker: (repository) => new PermissionBroker({ repository }),
    },
    prefix,
    opts,
  );
}

function frame(line: string, overrides: Partial<StdoutLineFrame> = {}): StdoutLineFrame {
  return {
    filePath: '/tmp/logs/run_x/agent.jsonl',
    byteOffset: 0,
    byteLength: Buffer.byteLength(line, 'utf8'),
    line,
    terminatedBy: 'lf',
    ...overrides,
  };
}

describe('drivers/_shared/driver-utils (pure helpers)', () => {
  it('parseJsonlFrame: valid object → ok with rawPointer; junk / blank / non-object → not ok with reason', () => {
    const ok = parseJsonlFrame(
      frame('{"type":"result","is_error":false}', { byteOffset: 17, byteLength: 30 }),
    );
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.deepEqual(ok.value, { type: 'result', is_error: false });
      assert.deepEqual(ok.rawPointer, {
        filePath: '/tmp/logs/run_x/agent.jsonl',
        byteOffset: 17,
        byteLength: 30,
      });
    }

    const junk = parseJsonlFrame(frame('not-valid-json stray diagnostic banner'));
    assert.equal(junk.ok, false);
    if (!junk.ok) {
      assert.equal(junk.reason, 'invalid_json');
      assert.equal(junk.preview, 'not-valid-json stray diagnostic banner');
    }

    const unterminated = parseJsonlFrame(frame('{"type":"broken","unterminated":'));
    assert.equal(unterminated.ok, false);
    if (!unterminated.ok) {
      assert.equal(unterminated.reason, 'invalid_json');
    }

    const blank = parseJsonlFrame(frame(''));
    assert.equal(blank.ok, false);
    if (!blank.ok) {
      assert.equal(blank.reason, 'invalid_json');
      assert.equal(blank.preview, '');
    }

    const whitespace = parseJsonlFrame(frame('   '));
    assert.equal(whitespace.ok, false);

    const array = parseJsonlFrame(frame('[1,2,3]'));
    assert.equal(array.ok, false);
    if (!array.ok) {
      assert.equal(array.reason, 'not_an_object');
    }

    const number = parseJsonlFrame(frame('42'));
    assert.equal(number.ok, false);
    if (!number.ok) {
      assert.equal(number.reason, 'not_an_object');
    }
  });

  it('parseJsonlFrame: preview escapes control characters and truncates long lines', () => {
    const long = `x${'y'.repeat(500)}`;
    const res = parseJsonlFrame(frame(long));
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.preview.length < long.length);
      assert.ok(res.preview.endsWith('…'));
    }
    const control = parseJsonlFrame(frame('bad\x01line'));
    assert.equal(control.ok, false);
    if (!control.ok) {
      assert.equal(control.preview, 'bad\\x01line');
    }
  });

  it('toRawLogPointer strips frame to the exact pointer triple', () => {
    const f = frame('{}', { byteOffset: 99, byteLength: 2 });
    assert.deepEqual(toRawLogPointer(f), { filePath: f.filePath, byteOffset: 99, byteLength: 2 });
    assert.equal('line' in toRawLogPointer(f), false);
    assert.equal('terminatedBy' in toRawLogPointer(f), false);
  });

  it('normalizeToolResultContent: string / text blocks / nested content / object / empty', () => {
    assert.equal(normalizeToolResultContent('plain'), 'plain');
    assert.equal(
      normalizeToolResultContent([
        { type: 'text', text: 'a' },
        { type: 'text', text: 'b' },
      ]),
      'a\nb',
    );
    assert.equal(
      normalizeToolResultContent({ content: [{ type: 'text', text: 'inner' }] }),
      'inner',
    );
    assert.equal(normalizeToolResultContent({ foo: 'bar' }), '{"foo":"bar"}');
    assert.equal(normalizeToolResultContent(undefined), '');
    assert.equal(normalizeToolResultContent(null), '');
    assert.equal(normalizeToolResultContent([]), '[]');
    assert.equal(
      normalizeToolResultContent([{ type: 'image', data: 'AAA' }]),
      '[{"type":"image","data":"AAA"}]',
    );
    assert.equal(normalizeToolResultContent(42), '42');
  });

  it('safeNonNegativeInt / safeNonNegativeNumber accept only finite non-negative values', () => {
    assert.equal(safeNonNegativeInt(0), 0);
    assert.equal(safeNonNegativeInt(123), 123);
    assert.equal(safeNonNegativeInt(10n), 10);
    assert.equal(safeNonNegativeInt(-1), undefined);
    assert.equal(safeNonNegativeInt(1.5), undefined);
    assert.equal(safeNonNegativeInt(Number.NaN), undefined);
    assert.equal(safeNonNegativeInt(Number.POSITIVE_INFINITY), undefined);
    assert.equal(safeNonNegativeInt('5'), undefined);
    assert.equal(safeNonNegativeInt(null), undefined);
    assert.equal(safeNonNegativeNumber(0.0021), 0.0021);
    assert.equal(safeNonNegativeNumber(-0.5), undefined);
    assert.equal(safeNonNegativeNumber(Number.POSITIVE_INFINITY), undefined);
    assert.equal(safeNonNegativeNumber('1'), undefined);
  });

  it('buildToolDescription: command > targetPaths > cwdPaths > generic', () => {
    assert.equal(
      buildToolDescription('Bash', {
        targetPaths: [],
        cwdPaths: [],
        command: 'git push origin main',
      }),
      'Execute Bash: git push origin main',
    );
    assert.equal(
      buildToolDescription('Read', { targetPaths: ['README.md', 'src/x.ts'], cwdPaths: [] }),
      'Invoke Read on README.md, src/x.ts',
    );
    assert.equal(
      buildToolDescription('Bash', { targetPaths: [], cwdPaths: ['/repo'] }),
      'Invoke Bash in /repo',
    );
    assert.equal(
      buildToolDescription('Task', { targetPaths: [], cwdPaths: [] }),
      'Invoke tool Task',
    );
  });

  it('looksLikeAuthFile: existing regular file → authenticated; missing / directory → unauthenticated', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-authfile-'));
    try {
      const authFile = path.join(tmp, 'auth.json');
      assert.equal(looksLikeAuthFile(authFile), 'unauthenticated');
      fs.writeFileSync(authFile, '{}', 'utf8');
      assert.equal(looksLikeAuthFile(authFile), 'authenticated');
      assert.equal(looksLikeAuthFile(tmp), 'unauthenticated');
      assert.equal(looksLikeAuthFile(''), 'unauthenticated');
      assert.equal(looksLikeAuthFile(path.join(tmp, 'nope', 'auth.json')), 'unauthenticated');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('StderrTail keeps only the last 4 KiB of stderr', () => {
    const tail = new StderrTail();
    tail.append(Buffer.from('a'.repeat(3000), 'utf8'));
    tail.append('b'.repeat(3000));
    assert.equal(tail.value.length, 4096);
    assert.ok(tail.value.startsWith('a'));
    assert.ok(tail.value.endsWith('b'));
    assert.equal(new StderrTail(3).value, '');
  });

  it('probeCliVersion: ENOENT → installed:false code, non-zero exit → EXIT_1, empty output → EMPTY_OUTPUT, success → trimmed version (no shell)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-probe-'));
    try {
      const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'] ?? '' };

      const missing = await probeCliVersion({
        binary: path.join(tmp, 'definitely-missing-binary'),
        env,
        timeoutMs: 5000,
      });
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.equal(missing.code, 'ENOENT');
      }

      const okBin = path.join(tmp, 'ok-cli');
      fs.writeFileSync(okBin, '#!/usr/bin/env node\nprocess.stdout.write("9.9.9 (fake)\\n");\n', {
        mode: 0o755,
      });
      const ok = await probeCliVersion({ binary: okBin, env, timeoutMs: 5000 });
      assert.deepEqual(ok, { ok: true, version: '9.9.9 (fake)' });

      const failBin = path.join(tmp, 'fail-cli');
      fs.writeFileSync(failBin, '#!/usr/bin/env node\nprocess.exit(3);\n', { mode: 0o755 });
      const failed = await probeCliVersion({ binary: failBin, env, timeoutMs: 5000 });
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.code, 'EXIT_3');
      }

      const emptyBin = path.join(tmp, 'empty-cli');
      fs.writeFileSync(emptyBin, '#!/usr/bin/env node\n', { mode: 0o755 });
      const empty = await probeCliVersion({ binary: emptyBin, env, timeoutMs: 5000 });
      assert.equal(empty.ok, false);
      if (!empty.ok) {
        assert.equal(empty.code, 'EMPTY_OUTPUT');
      }

      const hangBin = path.join(tmp, 'hang-cli');
      fs.writeFileSync(hangBin, '#!/usr/bin/env node\nsetTimeout(() => {}, 60000);\n', {
        mode: 0o755,
      });
      const timedOut = await probeCliVersion({ binary: hangBin, env, timeoutMs: 300 });
      assert.equal(timedOut.ok, false);
      if (!timedOut.ok) {
        assert.equal(timedOut.code, 'TIMEOUT');
      }

      // `shell: false` → a binary name with shell metacharacters is never interpreted by a shell.
      const injected = await probeCliVersion({
        binary: 'echo pwned; echo',
        args: [],
        env,
        timeoutMs: 5000,
      });
      assert.equal(injected.ok, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it(
    'runProbeCommand + awaitAbortedProbes terminates and reaps hung probe child + detached grandchild on abort',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m3-probe-abort-'));
      const cleanupPids: number[] = [];
      try {
        const parentPidFile = path.join(tmp, 'parent.pid');
        const childPidFile = path.join(tmp, 'grandchild.pid');
        const gcScript = path.join(tmp, 'gc.cjs');
        fs.writeFileSync(
          gcScript,
          `require('node:fs').writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
          'utf8',
        );
        const probeBin = path.join(tmp, 'hung-probe');
        fs.writeFileSync(
          probeBin,
          [
            '#!/usr/bin/env node',
            'const fs = require("node:fs");',
            'const { spawn } = require("node:child_process");',
            `fs.writeFileSync(${JSON.stringify(parentPidFile)}, String(process.pid));`,
            `const gc = spawn(process.execPath, [${JSON.stringify(gcScript)}], { stdio: "ignore", detached: true, windowsHide: true });`,
            'gc.unref();',
            'setInterval(() => {}, 1000);',
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
        fs.chmodSync(probeBin, 0o755);

        const abortCtl = new AbortController();
        const probePromise = withProbeAbortSignal(abortCtl.signal, () =>
          runProbeCommand({
            binary: probeBin,
            args: ['--version'],
            env: { PATH: process.env['PATH'] ?? '' },
            cwd: tmp,
            timeoutMs: 15_000,
          }),
        );

        const hasPositivePid = (pidFile: string): boolean => {
          try {
            const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
            return Number.isInteger(parsed) && parsed > 0;
          } catch {
            return false;
          }
        };
        await waitForCondition(
          () => hasPositivePid(parentPidFile) && hasPositivePid(childPidFile),
          5000,
        );
        const parentPid = Number(fs.readFileSync(parentPidFile, 'utf8').trim());
        const gcPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
        cleanupPids.push(parentPid, gcPid);
        assert.equal(isPidAlive(parentPid), true);
        assert.equal(isPidAlive(gcPid), true);

        abortCtl.abort();
        await awaitAbortedProbes(abortCtl.signal, 2500);
        const res = await probePromise;
        assert.equal(res.ok, false);
        assert.equal(res.code, 'ABORTED');
        assert.equal(
          isPidAlive(parentPid),
          false,
          `Probe parent ${parentPid} must be reaped after awaitAbortedProbes`,
        );
        assert.equal(
          isPidAlive(gcPid),
          false,
          `Probe detached grandchild ${gcPid} must be reaped after awaitAbortedProbes`,
        );
      } finally {
        for (const pid of cleanupPids) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already dead.
            }
          }
        }
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});

describe('drivers/_shared/driver-test-harness (anti-flake primitives)', () => {
  it(
    'isPidAlive: live child → true; after exit+reap → false; never-alive/invalid pids → false',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      assert.equal(isPidAlive(0), false);
      assert.equal(isPidAlive(-1), false);
      assert.equal(isPidAlive(1.5), false);
      assert.equal(isPidAlive(Number.NaN), false);

      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000);'], {
        stdio: 'ignore',
      });
      try {
        const pid = child.pid;
        assert.notEqual(pid, undefined);
        assert.equal(isPidAlive(pid!), true);
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await exited;
        // `exit` fires once libuv has reaped the child, so the pid is gone for liveness purposes even
        // if the kernel entry lingers a moment.
        await waitForCondition(() => !isPidAlive(pid!), REAP_WAIT_MS);
        assert.equal(isPidAlive(pid!), false);
      } finally {
        child.kill('SIGKILL');
      }
    },
  );

  it(
    'isPidAlive: a process that has exited but is NOT reaped counts as dead on Linux (kill(pid,0) alone would say alive)',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      if (process.platform !== 'linux') {
        // No /proc on this platform: the signal-0 answer is the only one available.
        assert.equal(isPidAlive(process.pid), true);
        return;
      }
      // A process stays unreaped only while its parent declines to waitpid(); libuv always reaps, so
      // the forgetting parent must be outside libuv's control. A short-lived `sh` backgrounds a child,
      // prints its pid and exits WITHOUT waiting; the child is adopted by the WSL init, which does not
      // reap adopted children, so it lingers dead-but-unreaped.
      const reporter = spawn('sh', ['-c', 'sleep 0 & echo $!'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const reporterExit = new Promise<void>((resolve) => reporter.once('exit', () => resolve()));
      try {
        const deadPid = await new Promise<number>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('sh did not report the backgrounded pid')),
            REAP_WAIT_MS,
          );
          let out = '';
          reporter.stdout!.on('data', (chunk: Buffer) => {
            out += chunk.toString('utf8');
            const m = /^(\d+)$/m.exec(out);
            if (m?.[1]) {
              clearTimeout(timer);
              resolve(Number(m[1]));
            }
          });
          reporter.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        await reporterExit;
        // Poll the CONTRACT, not the kernel state: whether the entry is still a zombie or has already
        // been reaped away, the pid must read as dead. Reading /proc directly here would race the
        // reaper and throw ENOENT.
        await waitForCondition(() => !isPidAlive(deadPid), REAP_WAIT_MS);
        assert.equal(
          isPidAlive(deadPid),
          false,
          'an exited-but-unreaped process is dead for liveness assertions',
        );
        // Precondition proof without racing: signal 0 either still succeeds (zombie present) or the
        // entry is already gone (ESRCH). Both are consistent with "dead"; a LIVE process would keep
        // answering signal 0 forever, which the assertion above already excludes.
        const stat = readProcStat(deadPid);
        if (stat !== null) {
          assert.equal(
            isDeadProcState(stat.state),
            true,
            `expected a dead /proc state, got "${stat.state}"`,
          );
        }
      } finally {
        reporter.kill('SIGKILL');
        await reporterExit;
      }
    },
  );

  it('waitForCondition: resolves on an already-true predicate even with a 0ms budget; rejects when it never holds', async () => {
    await waitForCondition(() => true, 0);
    let calls = 0;
    await assert.rejects(
      () =>
        waitForCondition(() => {
          calls += 1;
          return false;
        }, 40),
      /Timed out after 40ms waiting for condition\./,
    );
    assert.ok(calls >= 1, 'the predicate must be evaluated at least once');
    let flips = 0;
    await waitForCondition(() => {
      flips += 1;
      return flips >= 3;
    }, REAP_WAIT_MS);
    assert.equal(flips, 3);
  });

  it(
    'assertStaysAlive: holds for a live child across the whole window; rejects promptly when it dies',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000);'], {
        stdio: 'ignore',
      });
      const pid = child.pid;
      assert.notEqual(pid, undefined);
      try {
        await assertStaysAlive(pid!, 60, 'child must survive the observation window');
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await exited;
        await assert.rejects(
          () => assertStaysAlive(pid!, 5000, 'child must survive the observation window'),
          /died within the 5000ms observation window/,
        );
      } finally {
        child.kill('SIGKILL');
      }
    },
  );

  it('DETERMINISTIC_REAP_BACKEND / REAP_WAIT_MS: explicit backend per platform, budget inside the test timeout', () => {
    if (process.platform === 'linux') {
      assert.equal(DETERMINISTIC_REAP_BACKEND, 'subreaper');
    } else if (process.platform === 'win32') {
      assert.equal(DETERMINISTIC_REAP_BACKEND, undefined);
    } else {
      assert.equal(DETERMINISTIC_REAP_BACKEND, 'process_group');
    }
    // The reap budget must leave room for the abort itself inside a single test timeout.
    assert.ok(REAP_WAIT_MS > 3000 + 1500, 'budget must cover grace + Tier-2 failsafe');
    assert.ok(REAP_WAIT_MS < TEST_TIMEOUT_MS / 2, 'budget must stay well inside the test timeout');
  });

  it(
    'createHarness defaults to the deterministic backend; explicit backend still wins; runId(label) is collision-free',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const h = await createHarness('ad-m5-contract-');
      const h2 = await createHarness('ad-m5-contract-');
      try {
        // DEFAULT (no options): the env handed to the supervisor and every child pins the
        // deterministic backend, so no transient systemd unit name is derived from a test runId.
        assert.equal(h.env['AGENT_DELEGATE_SUPERVISOR_BACKEND'], DETERMINISTIC_REAP_BACKEND);
        assert.equal(h.detectBackend(), DETERMINISTIC_REAP_BACKEND ?? 'process_group');

        // runId contract: `<label>_<8 hex>_<n>` — unique per call even for the same label, unique
        // ACROSS harnesses with the same label+sequence, and entirely inside the systemd unit-name
        // charset (sanitization cannot collapse two distinct ids onto one unit name).
        const a = h.runId('probe');
        const b = h.runId('probe');
        assert.notEqual(a, b);
        assert.match(a, /^probe_[0-9a-f]{8}_\d+$/);
        assert.match(b, /^probe_[0-9a-f]{8}_\d+$/);
        assert.notEqual(h2.runId('probe'), a);
        assert.equal(buildSystemdUnitName(a), `agent-delegate-${a}.service`);
        assert.notEqual(buildSystemdUnitName(a), buildSystemdUnitName(b));
      } finally {
        await h.cleanup();
        await h2.cleanup();
      }

      // Explicit backend option still wins over the default (process_group exists on every POSIX).
      if (process.platform !== 'win32') {
        const explicit = await createHarness('ad-m5-contract-pg-', { backend: 'process_group' });
        try {
          assert.equal(explicit.env['AGENT_DELEGATE_SUPERVISOR_BACKEND'], 'process_group');
          assert.equal(explicit.detectBackend(), 'process_group');
        } finally {
          await explicit.cleanup();
        }
      }
    },
  );

  it(
    'createLiveHarness defaults to the deterministic backend; explicit backend still wins; runId(label) is collision-free',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const h = createLiveHarness('ad-m5-live-contract-');
      const h2 = createLiveHarness('ad-m5-live-contract-');
      try {
        assert.equal(h.supervisor.detectBackend(), DETERMINISTIC_REAP_BACKEND ?? 'process_group');
        const a = h.runId('probe');
        const b = h.runId('probe');
        assert.notEqual(a, b);
        assert.match(a, /^probe_[0-9a-f]{8}_\d+$/);
        assert.notEqual(h2.runId('probe'), a);
        assert.equal(buildSystemdUnitName(a), `agent-delegate-${a}.service`);
        assert.notEqual(buildSystemdUnitName(a), buildSystemdUnitName(b));
      } finally {
        await h.cleanup();
        await h2.cleanup();
      }
      if (process.platform !== 'win32') {
        const explicit = createLiveHarness('ad-m5-live-contract-pg-', { backend: 'process_group' });
        try {
          assert.equal(explicit.supervisor.detectBackend(), 'process_group');
        } finally {
          await explicit.cleanup();
        }
      }
    },
  );

  // The ONLY serial test that pins `backend: 'auto'` in the driver suites: it proves the
  // documented auto-detection path still works end-to-end (on a Linux user bus it selects
  // Tier-1 systemd and the turn runs inside a real transient unit). It MUST use a
  // harness-unique runId — a fixed literal here would re-create the unit-name collision
  // this whole contract removes.
  it(
    'serial auto-detection: explicit backend:auto selects the auto tier and a unique-runId turn completes',
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const h = await createHarness('ad-m5-auto-', { backend: 'auto' });
      try {
        assert.equal(h.env['AGENT_DELEGATE_SUPERVISOR_BACKEND'], 'auto');
        const selected = h.detectBackend();
        if (process.platform === 'linux') {
          // Same probe inputs the supervisor uses: auto must pick the first AVAILABLE tier in
          // the documented priority order (systemd → subreaper → process_group).
          const report = detectBackendDetailed({ env: h.env });
          assert.equal(report.configured, 'auto');
          const expected = report.probes.systemd.available
            ? 'systemd'
            : report.probes.subreaper.available
              ? 'subreaper'
              : 'process_group';
          assert.equal(selected, expected);
        }
        const driver = new ClaudeCodeDriver({
          supervisor: h.supervisor,
          broker: h.broker,
          env: h.env,
        });
        const runId = h.runId('run_auto_detect');
        const handle = driver.startTurn({
          runId,
          sessionId: 'sess_auto',
          prompt: '[scenario:happy-chat] hello auto',
          cwd: h.repoDir,
          env: h.env,
        });
        const events = await collect(handle);
        const result = await handle.result;
        assert.equal(result.status, 'completed', result.errorMessage ?? '');
        assert.equal(result.processRunId, runId);
        assert.equal(h.supervisor.specs[0]!.runId, runId);
        assert.equal(events.at(-1)!.type, 'turn_completed');
      } finally {
        await h.cleanup();
      }
    },
  );
});
