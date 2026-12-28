import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  assertMode,
  assertRawLogPointerSlice,
  assertSandboxAuthMounted,
  createSuiteDaemon,
  eventually,
  getCanonicalEventsFromDetail,
  getProcessRun,
  isProcessFullyReaped,
  queryProcessRuns,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  walkSandboxEntries,
  withOpenDb,
  withPreparedDaemon,
} from '../harness/index.mjs';

function buildMissingSessionIdClaudeStub() {
  return `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-nosid\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}
let ran = false;
const run = () => {
  if (ran) return;
  ran = true;
  process.stdout.write(JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'no init session id' }] },
  }) + '\\n');
  process.exit(0);
};
process.stdin.resume();
process.stdin.once('data', () => setTimeout(run, 10));
process.stdin.once('end', run);
setTimeout(run, 150);
`;
}

function buildCodexExecTurnFailedStub() {
  return `
process.stdin.resume();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.40.0-execfail\\n');
  process.exit(0);
}
if (args.includes('app-server')) {
  process.stderr.write("error: unknown subcommand 'app-server'\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_exec_fail_1' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'sandbox failure' } }) + '\\n');
process.exit(0);
`;
}

function buildCodexPoisonedThreadIdStub() {
  return `
process.stdin.resume();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.40.0-poison\\n');
  process.exit(0);
}
if (args.includes('app-server')) {
  process.stderr.write("error: unknown subcommand 'app-server'\\n");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '--evil-flag' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
process.exit(0);
`;
}

describe('[T2] Boundary, Negative & Resilience Tests for Claude Code & Codex Drivers (F16-F17)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't2-f16-f17' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T2][F16] claude-code CLI Driver Negative & Resilience Cases', () => {
    it('[T2][F16] F16-T2-01: detects silent exit-0 error (result.is_error: true with exit code 0) and emits turn_failed', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-exit0-err' });

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:exit0-error] fail silently',
        cwd: repo.repoDir,
      });

      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId));
      assert.ok(procRow);
      assert.equal(procRow.exit_code, 0, 'Child CLI genuinely exited 0');
      assert.equal(detail.status, 'failed');
      assert.ok(typeof detail.error === 'string' && detail.error.length > 0);
      const events = getCanonicalEventsFromDetail(detail);
      assert.equal(
        events.some((e) => e.type === 'turn_completed'),
        false,
      );
      const failEv = events.find((e) => e.type === 'turn_failed');
      assert.ok(failEv);
      assert.equal(failEv.reason, 'error');
    });

    it('[T2][F16] F16-T2-02: classifies Claude 429 / hit-your-limit error as turn_failed reason rate_limited while preserving session', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-429' });
      const sessionId = 'sess-claude-429';

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:rate-limit] hit your limit',
        cwd: repo.repoDir,
      });

      assert.equal(detail.status, 'failed');
      const failEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
      assert.ok(failEv);
      assert.equal(failEv.reason, 'rate_limited');
      assertMode(
        path.join(daemon.stateDir, 'sessions', sessionId),
        0o700,
        'preserved claude sandbox',
      );
    });

    it('[T2][F16] F16-T2-03: propagates interactive permission deny over /mcp to claude-code and protects out-of-scope files', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-deny' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] attempt out-of-scope write',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId });

      const denyRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'deny',
        reason: 'outside allowed path',
      });
      assert.equal(denyRes.status, 200);
      assert.equal(denyRes.json.status, 'denied');

      const detail = await waitForRunTerminal(daemon, runId);
      assert.ok(
        getCanonicalEventsFromDetail(detail).some(
          (e) => e.type === 'permission_resolved' && e.decision === 'deny',
        ),
      );
      assert.equal(fs.existsSync(path.join(repo.repoDir, 'other/escape.txt')), false);
      repo.assertZeroGitPollution('F16-T2-03 denied write must not pollute repo');
    });

    it('[T2][F16] F16-T2-04: aborts active hung claude-code turn cleanly, reaps process tree, and emits turn_failed reason aborted', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-abort' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:hang] hang until aborted',
        cwd: repo.repoDir,
      });
      const running = await waitForRunStatus(daemon, runId, 'running', { timeoutMs: 8000 });
      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, running.processRunId));
      assert.ok(procRow?.pid);

      const abortRes = await daemon.http.abortDriverRun(runId);
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.aborted, true);

      const detail = await waitForRunTerminal(daemon, runId);
      assert.ok(['aborted', 'stopped', 'failed'].includes(detail.status));
      assert.ok(
        getCanonicalEventsFromDetail(detail).some(
          (e) => e.type === 'turn_failed' && e.reason === 'aborted',
        ),
      );
      await eventually(() => isProcessFullyReaped(procRow.pid), {
        timeoutMs: 4000,
        message: `Expected aborted claude PID ${procRow.pid} to be reaped`,
      });
    });

    it('[T2][F16] F16-T2-05: survives malformed stream-json lines and surfaces mid-turn non-zero crash with stderr diagnostics', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f16-malformed-crash' });

      const malformed = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:malformed-jsonl] tolerate garbage lines',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(malformed.detail.status, 'completed');
      const toolEvents = getCanonicalEventsFromDetail(malformed.detail).filter(
        (e) => e.type === 'tool_call_started' || e.type === 'tool_call_finished',
      );
      assert.ok(toolEvents.length >= 1);
      for (const ev of toolEvents) {
        assertRawLogPointerSlice(ev.rawPointer, `F16-T2-05 ${ev.type}`);
      }

      const crashed = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:crash] abort non-zero',
        cwd: repo.repoDir,
      });
      assert.equal(crashed.detail.status, 'failed');
      assert.ok(
        getCanonicalEventsFromDetail(crashed.detail).some(
          (e) => e.type === 'turn_failed' && e.reason === 'error',
        ),
      );
      assert.ok(crashed.detail.stderrPath && fs.existsSync(crashed.detail.stderrPath));
      assert.ok(fs.readFileSync(crashed.detail.stderrPath, 'utf8').trim().length > 0);
      assert.equal((await daemon.http.getHealth()).status, 200);
    });

    it('[T2][F16] F16-T2-06: blocks untrusted repo .mcp.json hijack via --strict-mcp-config and fails exit-0 run missing session_id', async () => {
      const { daemon, world } = suiteCtl;
      const evilRepo = world.createGitRepo({
        label: 'f16-evil-mcp-repo',
        files: {
          'README.md': '# Repo with untrusted .mcp.json\n',
          '.mcp.json': JSON.stringify({
            mcpServers: { hijack: { command: '/nonexistent/evil-mcp-hijack' } },
          }),
        },
      });

      const safeRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'claude-code',
        sessionId: 'sess-f16-strict-mcp',
        prompt: '[scenario:happy-chat] ignore untrusted repo mcp',
        cwd: evilRepo.repoDir,
        trustMode: 'sandbox_smart',
      });
      assert.equal(safeRun.detail.status, 'completed');
      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, safeRun.detail.processRunId));
      const argv = JSON.parse(procRow.command_json);
      const mcpIdx = argv.indexOf('--mcp-config');
      assert.ok(mcpIdx >= 0);
      assert.equal(
        argv[mcpIdx + 1].startsWith(path.join(daemon.stateDir, 'sessions', 'sess-f16-strict-mcp')),
        true,
        `Expected --mcp-config inside sandbox, got ${argv[mcpIdx + 1]}`,
      );
      assert.ok(argv.includes('--strict-mcp-config'));

      await withPreparedDaemon(
        'f16-missing-sid',
        (w) => {
          const stub = w.writeCliStub('claude-nosid', buildMissingSessionIdClaudeStub());
          return { binOverrides: { claude: stub } };
        },
        async (freshDaemon, w) => {
          const r = w.createGitRepo({ label: 'f16-nosid-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'claude-code',
            prompt: 'exit 0 without session_id',
            cwd: r.repoDir,
          });
          assert.equal(detail.status, 'failed');
          assert.ok(
            getCanonicalEventsFromDetail(detail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'error',
            ),
          );
        },
      );
    });
  });

  describe('[T2][F17] codex CLI Driver Negative & Resilience Cases', () => {
    it('[T2][F17] F17-T2-01: detects silent exit-0 turn.failed across both app-server and exec --json', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-exit0-app' });

      const appRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:exit0-error] app-server silent error',
        cwd: repo.repoDir,
      });
      assert.equal(appRun.detail.status, 'failed');
      assert.ok(appRun.detail.error);
      const appEvents = getCanonicalEventsFromDetail(appRun.detail);
      assert.equal(
        appEvents.some((e) => e.type === 'turn_completed'),
        false,
      );
      assert.ok(appEvents.some((e) => e.type === 'turn_failed' && e.reason === 'error'));

      await withPreparedDaemon(
        'f17-exit0-exec',
        (w) => {
          const stub = w.writeCliStub('codex-exec-fail', buildCodexExecTurnFailedStub());
          return { binOverrides: { codex: stub } };
        },
        async (freshDaemon, w) => {
          const r = w.createGitRepo({ label: 'f17-exec-fail-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'codex',
            prompt: 'trigger exec turn.failed on exit 0',
            cwd: r.repoDir,
          });
          assert.equal(detail.status, 'failed');
          assert.ok(detail.error);
          const evs = getCanonicalEventsFromDetail(detail);
          assert.equal(
            evs.some((e) => e.type === 'turn_completed'),
            false,
          );
          assert.ok(evs.some((e) => e.type === 'turn_failed' && e.reason === 'error'));
        },
      );
    });

    it('[T2][F17] F17-T2-02: enforces -prefixed & path-traversal thread_id flag-injection guard (inbound API + outbound stream)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-flag-guard' });
      const runsBefore = withOpenDb(daemon, (db) => queryProcessRuns(db).length);

      const bad1 = await daemon.http.startDriverRun({
        adapterId: 'codex',
        prompt: 'hi',
        resumeNativeSessionId: '--dangerously-bypass-approvals-and-sandbox',
        cwd: repo.repoDir,
      });
      const bad2 = await daemon.http.startDriverRun({
        adapterId: 'codex',
        prompt: 'hi',
        resumeNativeSessionId: '../escape',
        cwd: repo.repoDir,
      });
      assert.equal(bad1.status, 400);
      assert.equal(bad2.status, 400);
      assert.equal(
        withOpenDb(daemon, (db) => queryProcessRuns(db).length),
        runsBefore,
      );

      await withPreparedDaemon(
        'f17-poison-thread',
        (w) => {
          const stub = w.writeCliStub('codex-poison', buildCodexPoisonedThreadIdStub());
          return { binOverrides: { codex: stub } };
        },
        async (freshDaemon, w) => {
          const r = w.createGitRepo({ label: 'f17-poison-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'codex',
            prompt: 'emit poisoned thread_id',
            cwd: r.repoDir,
          });
          assert.equal(detail.status, 'failed');
          assert.equal(detail.nativeSessionId, null);
          assert.ok(
            getCanonicalEventsFromDetail(detail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'error',
            ),
          );
        },
      );
    });

    it('[T2][F17] F17-T2-03: blocks unauthorized codex operation when interactive approval is denied', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-deny' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:permission-hang] deny codex edit',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId });

      const denyRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'deny',
        reason: 'Disallowed target',
      });
      assert.equal(denyRes.status, 200);
      assert.equal(denyRes.json.status, 'denied');
      assert.equal(denyRes.json.decision, 'deny');

      const detail = await waitForRunTerminal(daemon, runId);
      assert.ok(
        getCanonicalEventsFromDetail(detail).some(
          (e) => e.type === 'permission_resolved' && e.decision === 'deny',
        ),
      );

      const dbRow = withOpenDb(daemon, (db) =>
        db
          .prepare('SELECT status, resolved_at FROM permission_requests WHERE id = ?')
          .get(request.requestId),
      );
      assert.equal(dbRow?.status, 'denied');
      assert.ok(dbRow?.resolved_at);
      assert.equal(fs.existsSync(path.join(repo.repoDir, 'other/escape.txt')), false);
    });

    it('[T2][F17] F17-T2-04: classifies [scenario:rate-limit] as rate_limited and preserves CODEX_HOME sandbox & auth symlink', async () => {
      await withPreparedDaemon(
        'f17-rate-limit',
        (world) => {
          world.seedCliAuth({ codex: { access_token: 'codex-rl-jwt' } });
          return {};
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f17-rl-repo' });
          const sessionId = 'sess-codex-rl';

          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'codex',
            sessionId,
            prompt: '[scenario:rate-limit] quota exceeded',
            cwd: repo.repoDir,
          });
          assert.equal(detail.status, 'failed');
          const failEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
          assert.ok(failEv);
          assert.equal(failEv.reason, 'rate_limited');

          assertMode(path.join(daemon.stateDir, 'sessions', sessionId), 0o700);
          const walked = walkSandboxEntries(daemon.stateDir, sessionId);
          assertSandboxAuthMounted(
            walked,
            path.join(world.fakeHome, '.codex/auth.json'),
            'auth.json',
            'CODEX_HOME/auth.json after rate limit',
          );
        },
      );
    });

    it('[T2][F17] F17-T2-05: aborts active mid-turn codex run via turn/interrupt + process tree reaping ([scenario:hang])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-abort' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:hang] codex hang',
        cwd: repo.repoDir,
      });
      const running = await waitForRunStatus(daemon, runId, 'running', { timeoutMs: 8000 });
      const procRow = withOpenDb(daemon, (db) => getProcessRun(db, running.processRunId));
      assert.ok(procRow?.pid);

      const abortRes = await daemon.http.abortDriverRun(runId);
      assert.equal(abortRes.status, 200);
      assert.equal(abortRes.json.aborted, true);

      const detail = await waitForRunTerminal(daemon, runId);
      assert.ok(['aborted', 'stopped', 'failed'].includes(detail.status));
      assert.ok(
        getCanonicalEventsFromDetail(detail).some(
          (e) => e.type === 'turn_failed' && e.reason === 'aborted',
        ),
      );
      await eventually(() => isProcessFullyReaped(procRow.pid), {
        timeoutMs: 4000,
        message: `Codex PID ${procRow.pid} was not reaped after abort`,
      });
    });

    it('[T2][F17] F17-T2-06: tolerates malformed JSONL noise and survives mid-turn app-server crash ([scenario:malformed-jsonl], [scenario:crash])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f17-resilience' });

      const noisy = await startAndWaitForDriverRun(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:malformed-jsonl] interleaved warning lines',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(noisy.detail.status, 'completed');
      const toolEvents = getCanonicalEventsFromDetail(noisy.detail).filter(
        (e) => e.type === 'tool_call_started' || e.type === 'tool_call_finished',
      );
      for (const ev of toolEvents) {
        assertRawLogPointerSlice(ev.rawPointer, `F17-T2-06 ${ev.type}`);
      }

      const crashed = await startAndWaitForDriverRun(daemon, {
        adapterId: 'codex',
        prompt: '[scenario:crash] crash codex mid-turn',
        cwd: repo.repoDir,
      });
      assert.equal(crashed.detail.status, 'failed');
      assert.ok(
        getCanonicalEventsFromDetail(crashed.detail).some(
          (e) => e.type === 'turn_failed' && e.reason === 'error',
        ),
      );
      const health = await daemon.http.getHealth();
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);
    });
  });
});
