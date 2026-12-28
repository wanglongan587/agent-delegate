import assert from 'node:assert/strict';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AbortDriverRunResponseSchema,
  DoctorReportSchema,
  DriverRunDetailResponseSchema,
  ResolvePermissionResponseSchema,
} from '@agent-delegate/contracts';
import { runCli } from './main.js';
import { M5_CLI_COMMANDS } from './commands/client-commands.js';
import { RUN_WAIT_EXIT_CODES } from './commands/run.js';
import {
  api,
  cleanupDir,
  getRun,
  isTerminal,
  listEvents,
  makeIsolatedEnv,
  type IsolatedEnv,
  waitForNewRunId,
  waitForRunStatus,
} from '@agent-delegate/test-kit';
import {
  startDaemonRuntime,
  type RunningDaemonHandle,
} from '../composition/daemon-serve-runtime.js';
import { m5ConfigureServer } from '../composition/create-daemon-runtime.js';

function startM5Daemon(iso: IsolatedEnv): Promise<RunningDaemonHandle> {
  return startDaemonRuntime({
    stateDir: path.join(iso.tmp, 'state'),
    host: '127.0.0.1',
    port: 0,
    env: iso.env,
    configureServer: m5ConfigureServer({ env: iso.env, userHomeDir: iso.home }),
  });
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(THIS_DIR, '../../bin/agent-delegate.js');

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCliInMemory(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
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
    env,
    binPath: BIN_PATH,
    extraCommands: M5_CLI_COMMANDS,
  });
  return { code, stdout, stderr };
}

function parseJsonLines<T>(stdout: string): T[] {
  return stdout
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);
}

describe(
  'F20 M5 thin CLI (doctor / run / abort / approve) against an ephemeral M5 daemon',
  { timeout: 120_000 },
  () => {
    it('doctor --json returns the DoctorReport (exit 0) and --refresh rescans; human mode prints a summary', async () => {
      const iso = makeIsolatedEnv('ad-m5cli-doctor-');
      const handle = await startM5Daemon(iso);
      try {
        const res = await runCliInMemory(
          ['doctor', '--json', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(res.code, 0, res.stderr);
        assert.equal(res.stderr, '');
        const [report] = parseJsonLines<unknown>(res.stdout);
        const parsed = DoctorReportSchema.parse(report);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.adapters.length, 5);
        assert.equal(
          parsed.adapters.every((a) => a.installed),
          true,
        );
        assert.equal(parsed.readyAdapterCount, 0);
        assert.equal(res.stdout.includes(handle.daemonToken), false);

        const refresh = await runCliInMemory(
          ['doctor', '--refresh', '--json', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(refresh.code, 0, refresh.stderr);
        const refreshed = DoctorReportSchema.parse(parseJsonLines<unknown>(refresh.stdout)[0]);
        assert.equal(refreshed.ok, false);
        assert.ok(Date.parse(refreshed.scannedAt) >= Date.parse(parsed.scannedAt));

        const human = await runCliInMemory(
          ['doctor', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(human.code, 0, human.stderr);
        assert.match(human.stdout, /doctor ok=false/);
        assert.match(human.stdout, /claude-code: installed/);
        assert.equal(human.stdout.includes(handle.daemonToken), false);
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('run --wait --json completes with exit 0 and a DriverRunDetailResponse; non-wait prints the 202 body', async () => {
      const iso = makeIsolatedEnv('ad-m5cli-run-');
      const handle = await startM5Daemon(iso);
      try {
        const wait = await runCliInMemory(
          [
            'run',
            '--adapter',
            'claude-code',
            '--prompt',
            '[scenario:happy-chat] hello',
            '--wait',
            '--json',
            '--state-dir',
            handle.paths.stateDir,
          ],
          iso.env,
        );
        assert.equal(wait.code, 0, wait.stderr);
        const detail = DriverRunDetailResponseSchema.parse(parseJsonLines<unknown>(wait.stdout)[0]);
        assert.equal(detail.status, 'completed');
        assert.equal(detail.adapterId, 'claude-code');
        assert.ok(detail.nativeSessionId !== null);
        assert.ok(detail.events.some((e) => e.type === 'turn_started'));
        assert.ok(detail.events.some((e) => e.type === 'text_delta'));

        const noWait = await runCliInMemory(
          [
            'run',
            '--adapter',
            'pi',
            '--prompt',
            '[scenario:happy-tools] hi',
            '--json',
            '--state-dir',
            handle.paths.stateDir,
          ],
          iso.env,
        );
        assert.equal(noWait.code, 0, noWait.stderr);
        const accepted = parseJsonLines<{
          runId: string;
          sessionId: string;
          adapterId: string;
          status: string;
        }>(noWait.stdout)[0]!;
        assert.equal(accepted.adapterId, 'pi');
        assert.equal(accepted.status, 'starting');
        const final = await waitForRunStatus(handle, accepted.runId, (s) => isTerminal(s));
        assert.equal(final.status, 'completed');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('run --wait exit codes: exit0-error -> 2; abort while waiting -> 3; timed_out maps to 4', async () => {
      const iso = makeIsolatedEnv('ad-m5cli-codes-');
      const handle = await startM5Daemon(iso);
      try {
        const failed = await runCliInMemory(
          [
            'run',
            '--adapter',
            'claude-code',
            '--prompt',
            '[scenario:exit0-error] boom',
            '--wait',
            '--json',
            '--state-dir',
            handle.paths.stateDir,
          ],
          iso.env,
        );
        assert.equal(failed.code, 2, failed.stderr);
        assert.equal(
          DriverRunDetailResponseSchema.parse(parseJsonLines<unknown>(failed.stdout)[0]).status,
          'failed',
        );

        // Start a hanging run without --wait, wait until it is running, then `abort` it.
        const noWait = await runCliInMemory(
          [
            'run',
            '--adapter',
            'claude-code',
            '--prompt',
            '[scenario:hang] wait forever',
            '--json',
            '--state-dir',
            handle.paths.stateDir,
          ],
          iso.env,
        );
        assert.equal(noWait.code, 0, noWait.stderr);
        const accepted = parseJsonLines<{ runId: string }>(noWait.stdout)[0]!;
        await waitForRunStatus(
          handle,
          accepted.runId,
          (s) => s === 'running' || s === 'awaiting_permission',
        );

        const abortRes = await runCliInMemory(
          ['abort', accepted.runId, '--json', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(abortRes.code, 0, abortRes.stderr);
        const aborted = AbortDriverRunResponseSchema.parse(
          parseJsonLines<unknown>(abortRes.stdout)[0],
        );
        assert.deepEqual(aborted, { runId: accepted.runId, aborted: true, status: 'aborted' });

        // Second abort on a terminal run: aborted:false, still exit 0.
        const abortAgain = await runCliInMemory(
          ['abort', accepted.runId, '--json', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(abortAgain.code, 0);
        assert.equal(
          AbortDriverRunResponseSchema.parse(parseJsonLines<unknown>(abortAgain.stdout)[0]).aborted,
          false,
        );

        // Unknown run -> 404 -> exit 1.
        const abortMissing = await runCliInMemory(
          ['abort', 'run_does_not_exist', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(abortMissing.code, 1);
        assert.match(abortMissing.stderr, /404|not found/i);

        // Exit code table for --wait terminal statuses (PROJECT.md): completed 0 / failed 2 / aborted 3 / timed_out 4.
        assert.deepEqual(RUN_WAIT_EXIT_CODES, {
          completed: 0,
          failed: 2,
          aborted: 3,
          timed_out: 4,
        });

        // `run --wait` observing an aborted run exits 3.
        const waiting = runCliInMemory(
          [
            'run',
            '--adapter',
            'claude-code',
            '--prompt',
            '[scenario:hang] wait forever again',
            '--wait',
            '--json',
            '--poll-ms',
            '50',
            '--state-dir',
            handle.paths.stateDir,
          ],
          iso.env,
        );
        const bgRunId = await waitForNewRunId(handle, [accepted.runId]);
        await waitForRunStatus(handle, bgRunId, (s) => s === 'running');
        const abortBg = await runCliInMemory(
          ['abort', bgRunId, '--json', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(abortBg.code, 0, abortBg.stderr);
        const waited = await waiting;
        assert.equal(
          waited.code,
          3,
          `expected exit 3 for aborted --wait run, stdout=${waited.stdout} stderr=${waited.stderr}`,
        );
        assert.equal(
          DriverRunDetailResponseSchema.parse(parseJsonLines<unknown>(waited.stdout)[0]).status,
          'aborted',
        );
        assert.equal((await getRun(handle, bgRunId)).status, 'aborted');
        // Sanity: the aborted run published run.aborted on the bus.
        assert.ok(
          (await listEvents(handle)).some(
            (e) => e.event_type === 'run.aborted' && e.run_id === bgRunId,
          ),
        );
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('approve resolves a pending permission (allow_once) and 409/404 map to exit 1', async () => {
      const iso = makeIsolatedEnv('ad-m5cli-approve-');
      const handle = await startM5Daemon(iso);
      try {
        const created = await api<{ runId: string }>(handle, 'POST', '/api/driver-runs', {
          adapterId: 'claude-code',
          prompt: '[scenario:permission-hang] try bash',
          trustMode: 'strict',
        });
        assert.equal(created.status, 202);
        const accepted = created.body;

        let requestId: string | null = null;
        const deadline = Date.now() + 30_000;
        while (requestId === null && Date.now() < deadline) {
          const page = await api<{ requests: Array<{ requestId: string; runId: string }> }>(
            handle,
            'GET',
            '/api/permissions?status=pending',
          );
          const match = page.body.requests.find((r) => r.runId === accepted.runId);
          if (match !== undefined) {
            requestId = match.requestId;
          } else {
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        assert.notEqual(requestId, null, 'expected a pending permission request');

        const approved = await runCliInMemory(
          [
            'approve',
            requestId!,
            '--decision',
            'allow_once',
            '--reason',
            'looks safe',
            '--json',
            '--state-dir',
            handle.paths.stateDir,
          ],
          iso.env,
        );
        assert.equal(approved.code, 0, approved.stderr);
        const body = ResolvePermissionResponseSchema.parse(
          parseJsonLines<unknown>(approved.stdout)[0],
        );
        assert.deepEqual(body, { requestId, decision: 'allow_once', status: 'approved' });

        const again = await runCliInMemory(
          ['approve', requestId!, '--decision', 'deny', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(again.code, 1);
        assert.match(again.stderr, /already resolved/i);

        const missing = await runCliInMemory(
          ['approve', 'perm_nope', '--decision', 'deny', '--state-dir', handle.paths.stateDir],
          iso.env,
        );
        assert.equal(missing.code, 1);
        assert.match(missing.stderr, /not found/i);

        const detail = await waitForRunStatus(handle, accepted.runId, (s) => isTerminal(s));
        assert.equal(detail.status, 'completed');
      } finally {
        await handle.shutdown();
        await cleanupDir(iso.tmp);
      }
    });

    it('usage errors exit 2 and a down daemon exits 1', async () => {
      const iso = makeIsolatedEnv('ad-m5cli-usage-');
      try {
        for (const argv of [
          ['run', '--prompt', 'x'],
          ['run', '--adapter', 'codex'],
          ['run', '--adapter', 'bogus', '--prompt', 'x'],
          ['run', '--adapter', 'codex', '--prompt', 'x', 'unexpected'],
          ['approve', 'req_1'],
          ['approve', 'req_1', '--decision', 'maybe'],
          ['abort'],
          ['abort', 'a', 'b'],
          ['doctor', '--bogus'],
        ]) {
          const res = await runCliInMemory([...argv, '--state-dir', iso.tmp], iso.env);
          assert.equal(
            res.code,
            2,
            `expected exit 2 for ${argv.join(' ')}, got ${res.code}: ${res.stderr}`,
          );
        }

        // Daemon down (no daemon.json) -> exit 1 for every M5 command.
        for (const argv of [
          ['doctor', '--json'],
          ['run', '--adapter', 'codex', '--prompt', 'x', '--json'],
          ['abort', 'run_x', '--json'],
          ['approve', 'perm_x', '--decision', 'deny', '--json'],
        ]) {
          const res = await runCliInMemory([...argv, '--state-dir', iso.tmp], iso.env);
          assert.equal(res.code, 1, `expected exit 1 for ${argv.join(' ')}, got ${res.code}`);
          assert.equal(res.stdout, '');
          assert.ok(res.stderr.length > 0);
        }
      } finally {
        await cleanupDir(iso.tmp);
      }
    });
  },
);
