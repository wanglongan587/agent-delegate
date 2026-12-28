import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  assertCleanCliResult,
  assertMode,
  collectTextDeltas,
  createSuiteDaemon,
  createTestWorld,
  discoverGrandchildPids,
  eventually,
  findSandboxMcpConfig,
  findZombieDescendants,
  getCanonicalEventsFromDetail,
  getProcessRun,
  installCliTrampoline,
  isProcessAlive,
  isProcessFullyReaped,
  parseGrandchildPidsFromLog,
  queryProcessRuns,
  runCli,
  startAndWaitForDriverRun,
  startDriverRunChecked,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  walkSandboxEntries,
  withOpenDb,
  withPreparedDaemon,
  writeTeeWrapperStub,
} from '../harness/index.mjs';

function buildEmptyExit0OpencodeStub() {
  return `
process.stdin.resume();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('opencode 2.0.0-empty\\n');
  process.exit(0);
}
if (args.includes('serve')) {
  process.stderr.write('unknown command: serve\\n');
  process.exit(2);
}
// Emit zero JSON lines and exit 0 (no sessionID, no step_start, no step_finish)
process.exit(0);
`;
}

function buildPoisonedSessionOpencodeStub() {
  return `
process.stdin.resume();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('opencode 2.0.0-poison\\n');
  process.exit(0);
}
if (args.includes('serve')) {
  process.stderr.write('unknown command: serve\\n');
  process.exit(2);
}
process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: '--inject' }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'text', sessionID: '--inject', part: { text: 'bad' } }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'step_finish', sessionID: '--inject', part: { reason: 'stop' } }) + '\\n');
process.exit(0);
`;
}

function buildPiStopReasonStub(modeFilePath) {
  return `
const fs = require('node:fs');
const path = require('node:path');
process.stdin.resume();

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('pi 0.9.0-stopreason\\n');
  process.exit(0);
}
if (args.includes('--list-models')) {
  process.stdout.write('fixture/deepseek-v3\\n');
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  process.exit(0);
}

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(modeFilePath)}, 'utf8'));
const sessIdx = args.indexOf('--session');
const sessPath = sessIdx >= 0 ? args[sessIdx + 1] : null;
const sid = cfg.sessionId === undefined ? 'pi_stop_sess_1' : cfg.sessionId;
if (sessPath && sid) {
  fs.mkdirSync(path.dirname(sessPath), { recursive: true });
  fs.appendFileSync(sessPath, JSON.stringify({ type: 'session', id: sid }) + '\\n', { mode: 0o600 });
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
if (sid !== null) {
  emit({ type: 'session', id: sid });
}
emit({ type: 'turn_start' });
emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial' } });
emit({
  type: 'agent_end',
  messages: [
    {
      role: 'assistant',
      stopReason: cfg.stopReason || 'stop',
      ...(cfg.errorMessage ? { errorMessage: cfg.errorMessage } : {}),
      content: [{ type: 'text', text: 'partial' }],
    },
  ],
});
process.exit(0);
`;
}

function buildPiEscapeWriteStub(modeFilePath) {
  return `
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
process.stdin.resume();

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('pi 0.9.0-escape\\n');
  process.exit(0);
}
if (args.includes('--list-models')) {
  process.stdout.write('fixture/deepseek-v3\\n');
  process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
  process.exit(0);
}

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(modeFilePath)}, 'utf8'));
const cwd = process.cwd();
if (cfg.mode === 'untracked') {
  fs.writeFileSync(path.join(cwd, 'allowed/a.txt'), 'ok-edit\\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'other/escape.txt'), 'untracked-escape\\n', 'utf8');
} else if (cfg.mode === 'tracked') {
  fs.writeFileSync(path.join(cwd, 'other/protected.txt'), 'modified-protected\\n', 'utf8');
} else if (cfg.mode === 'committed') {
  fs.writeFileSync(path.join(cwd, 'other/sneaky-committed.txt'), 'committed-escape\\n', 'utf8');
  const gitEnv = {
    PATH: process.env.PATH || '/usr/bin:/bin',
    GIT_AUTHOR_NAME: 'Pi Escape',
    GIT_AUTHOR_EMAIL: 'pi@escape.local',
    GIT_COMMITTER_NAME: 'Pi Escape',
    GIT_COMMITTER_EMAIL: 'pi@escape.local',
  };
  spawnSync('git', ['add', 'other/sneaky-committed.txt'], { cwd, env: gitEnv });
  spawnSync('git', ['commit', '-m', 'bypass status'], { cwd, env: gitEnv });
}

const sessIdx = args.indexOf('--session');
const sessPath = sessIdx >= 0 ? args[sessIdx + 1] : null;
const sid = 'pi_escape_sess_1';
if (sessPath) {
  fs.mkdirSync(path.dirname(sessPath), { recursive: true });
  fs.appendFileSync(sessPath, JSON.stringify({ type: 'session', id: sid }) + '\\n', { mode: 0o600 });
}
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
emit({ type: 'session', id: sid });
emit({ type: 'turn_start' });
emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } });
emit({
  type: 'agent_end',
  messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }],
});
process.exit(0);
`;
}

function buildHungVersionPiStub(pidLogPath) {
  return `
const fs = require('node:fs');
process.stdin.resume();
fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + '\\n');
setInterval(() => {}, 1000);
`;
}

function buildFaultyQuotaCodexStub(modeFilePath, pidLogPath) {
  return `
const fs = require('node:fs');
process.stdin.resume();
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.42.0-faulty-quota\\n');
  process.exit(0);
}
if (args.includes('app-server')) {
  fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + '\\n');
  const mode = fs.readFileSync(${JSON.stringify(modeFilePath)}, 'utf8').trim();
  if (mode === 'exit-early') {
    process.stderr.write('premature quota crash\\n');
    process.exit(1);
  }
  setInterval(() => {}, 1000);
  return;
}
process.exit(0);
`;
}

function resolveHostBinary(name) {
  const probeCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(probeCmd, [name], { encoding: 'utf8' });
  const candidate = (res.stdout || '').trim().split(/\r?\n/)[0]?.trim();
  if (candidate && fs.existsSync(candidate)) return candidate;
  if (process.platform !== 'win32') {
    for (const dir of ['/usr/bin', '/bin', '/usr/local/bin']) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

describe('[T2] Boundary, Negative & Resilience Tests for OpenCode, Pi & Doctor/API (F18-F20)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't2-f18-f20' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  describe('[T2][F18] opencode CLI Driver Negative & Edge Cases', () => {
    it('[T2][F18] F18-T2-01: fails on silent exit-0 semantic error ([scenario:exit0-error]) and zero-session empty exit-0 stdout', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-exit0-err' });

      const errRun = await startAndWaitForDriverRun(daemon, {
        adapterId: 'opencode',
        prompt: '[scenario:exit0-error] fail with error event',
        cwd: repo.repoDir,
      });
      assert.equal(errRun.detail.status, 'failed');
      assert.ok(errRun.detail.error);
      const errEvents = getCanonicalEventsFromDetail(errRun.detail);
      assert.equal(
        errEvents.some((e) => e.type === 'turn_completed'),
        false,
      );
      assert.ok(errEvents.some((e) => e.type === 'turn_failed' && e.reason === 'error'));

      await withPreparedDaemon(
        'f18-empty-exit0',
        (w) => {
          const stub = w.writeCliStub('opencode-empty', buildEmptyExit0OpencodeStub());
          return { binOverrides: { opencode: stub } };
        },
        async (freshDaemon, w) => {
          const r = w.createGitRepo({ label: 'f18-empty-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'opencode',
            prompt: 'empty exit 0 without sessionID',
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

    it('[T2][F18] F18-T2-02: completes cleanly when opencode run --format json exits 0 with streamed text and no step_finish ([scenario:opencode-no-step-finish])', async () => {
      await withPreparedDaemon(
        'f18-no-step-finish',
        (world) => {
          const tracePath = path.join(world.rootDir, 'oc-nostep-trace.jsonl');
          const noServe = writeTeeWrapperStub(world, {
            name: 'oc-no-serve-t2',
            targetBin: FAKE_BINS.opencode,
            tracePath,
            rejectSubcommands: ['serve'],
          });
          return { binOverrides: { opencode: noServe } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f18-nostep-repo' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'opencode',
            prompt: '[scenario:opencode-no-step-finish] stream text and exit 0 cleanly',
            cwd: repo.repoDir,
            trustMode: 'full_trust',
          });

          assert.equal(detail.status, 'completed');
          assert.ok(
            typeof detail.nativeSessionId === 'string' && detail.nativeSessionId.length > 0,
          );
          const events = getCanonicalEventsFromDetail(detail);
          assert.ok(events.some((e) => e.type === 'turn_completed'));
          assert.equal(
            events.some((e) => e.type === 'turn_failed'),
            false,
          );
          assert.ok(collectTextDeltas(events).length > 0, 'Expected preserved text_delta output');
        },
      );
    });

    it('[T2][F18] F18-T2-03: enforces interactive permission deny rejection and -prefixed sessionID injection defense', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-deny-inject' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'opencode',
        prompt: '[scenario:permission-hang] deny opencode',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId });
      const denyRes = await daemon.http.resolvePermission(request.requestId, {
        decision: 'deny',
        reason: 'Policy block',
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

      const badInbound = await daemon.http.startDriverRun({
        adapterId: 'opencode',
        prompt: 'hi',
        resumeNativeSessionId: '-x',
        cwd: repo.repoDir,
      });
      assert.equal(badInbound.status, 400);

      await withPreparedDaemon(
        'f18-poison-sid',
        (w) => {
          const stub = w.writeCliStub('oc-poison-sid', buildPoisonedSessionOpencodeStub());
          return { binOverrides: { opencode: stub } };
        },
        async (freshDaemon, w) => {
          const r = w.createGitRepo({ label: 'f18-poison-repo' });
          const { detail: badDetail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'opencode',
            prompt: 'poisoned sessionID',
            cwd: r.repoDir,
          });
          assert.equal(badDetail.status, 'failed');
          assert.equal(badDetail.nativeSessionId, null);
        },
      );
    });

    it('[T2][F18] F18-T2-04: classifies [scenario:rate-limit] as rate_limited and preserves OPENCODE_CONFIG sandbox', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-rl' });
      const sessionId = 'sess-oc-rl';

      const { detail } = await startAndWaitForDriverRun(daemon, {
        adapterId: 'opencode',
        sessionId,
        prompt: '[scenario:rate-limit] quota exhausted',
        cwd: repo.repoDir,
      });

      assert.equal(detail.status, 'failed');
      const failEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
      assert.ok(failEv);
      assert.equal(failEv.reason, 'rate_limited');
      assertMode(path.join(daemon.stateDir, 'sessions', sessionId), 0o700);
      const walked = walkSandboxEntries(daemon.stateDir, sessionId);
      assert.ok(
        walked.files.length >= 1,
        'Expected preserved OpenCode config files inside sandbox',
      );
    });

    it('[T2][F18] F18-T2-05: aborts active opencode serve run and reaps background HTTP server child cleanly ([scenario:hang])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-abort' });

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'opencode',
        prompt: '[scenario:hang] hang opencode serve',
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
        timeoutMs: 5000,
        message: `opencode serve PID ${procRow.pid} was not reaped after abort`,
      });
    });

    it('[T2][F18] F18-T2-06: survives mid-stream opencode crash and malformed NDJSON noise ([scenario:crash], [scenario:malformed-jsonl])', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f18-crash' });

      const crashed = await startAndWaitForDriverRun(daemon, {
        adapterId: 'opencode',
        prompt: '[scenario:crash] crash opencode',
        cwd: repo.repoDir,
      });
      assert.equal(crashed.detail.status, 'failed');
      assert.ok(
        getCanonicalEventsFromDetail(crashed.detail).some(
          (e) => e.type === 'turn_failed' && e.reason === 'error',
        ),
      );
      assert.equal((await daemon.http.getHealth()).status, 200);

      await withPreparedDaemon(
        'f18-malformed-fallback',
        (w) => {
          const tracePath = path.join(w.rootDir, 'oc-malformed.jsonl');
          const noServe = writeTeeWrapperStub(w, {
            name: 'oc-no-serve-malformed',
            targetBin: FAKE_BINS.opencode,
            tracePath,
            rejectSubcommands: ['serve'],
          });
          return { binOverrides: { opencode: noServe } };
        },
        async (freshDaemon, w) => {
          const r = w.createGitRepo({ label: 'f18-malformed-repo' });
          const { detail } = await startAndWaitForDriverRun(freshDaemon, {
            adapterId: 'opencode',
            prompt: '[scenario:malformed-jsonl] tolerate corrupt lines',
            cwd: r.repoDir,
            trustMode: 'full_trust',
          });
          assert.equal(detail.status, 'completed');
          assert.equal((await freshDaemon.http.getHealth()).status, 200);
        },
      );
    });
  });

  describe('[T2][F19] pi CLI Driver Negative & Guardrail Cases', () => {
    it('[T2][F19] F19-T2-01: detects silent exit-0 failure on agent_end stopReason (error, aborted, length, 429 rate_limited)', async () => {
      let modeFile = '';
      await withPreparedDaemon(
        'f19-stopreason',
        (world) => {
          modeFile = path.join(world.rootDir, 'pi-stop-mode.json');
          fs.writeFileSync(
            modeFile,
            JSON.stringify({ stopReason: 'error', errorMessage: 'Internal model error' }),
          );
          const stub = world.writeCliStub('pi-stop-stub', buildPiStopReasonStub(modeFile));
          return { binOverrides: { pi: stub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-stop-repo' });
          const cases = [
            {
              stopReason: 'error',
              errorMessage: 'Internal model error',
              expectedReason: 'error',
              sid: 'sess-pi-sr-err',
            },
            { stopReason: 'aborted', expectedReason: 'aborted', sid: 'sess-pi-sr-abort' },
            { stopReason: 'length', expectedReason: 'error', sid: 'sess-pi-sr-len' },
            {
              stopReason: 'error',
              errorMessage: 'HTTP 429 rate limit exceeded',
              expectedReason: 'rate_limited',
              sid: 'sess-pi-sr-429',
            },
          ];

          for (const tc of cases) {
            fs.writeFileSync(
              modeFile,
              JSON.stringify({ stopReason: tc.stopReason, errorMessage: tc.errorMessage }),
            );
            const { detail } = await startAndWaitForDriverRun(daemon, {
              adapterId: 'pi',
              sessionId: tc.sid,
              prompt: `trigger stopReason ${tc.stopReason}`,
              cwd: repo.repoDir,
            });
            assert.notEqual(
              detail.status,
              'completed',
              `stopReason=${tc.stopReason} must not complete`,
            );
            const events = getCanonicalEventsFromDetail(detail);
            assert.equal(
              events.some((e) => e.type === 'turn_completed'),
              false,
            );
            const failEv = events.find((e) => e.type === 'turn_failed');
            assert.ok(failEv, `Expected turn_failed for stopReason=${tc.stopReason}`);
            assert.equal(failEv.reason, tc.expectedReason);
          }

          const walked429 = walkSandboxEntries(daemon.stateDir, 'sess-pi-sr-429');
          assert.ok(
            walked429.files.some((f) => f.name.endsWith('.jsonl')),
            'Expected preserved session.jsonl after rate_limited failure',
          );
        },
      );
    });

    it('[T2][F19] F19-T2-02: rejects missing session_id on exit-0 and -prefixed session.id flag injection', async () => {
      let modeFile = '';
      await withPreparedDaemon(
        'f19-bad-sid',
        (world) => {
          modeFile = path.join(world.rootDir, 'pi-sid-mode.json');
          fs.writeFileSync(modeFile, JSON.stringify({ sessionId: null, stopReason: 'stop' }));
          const stub = world.writeCliStub('pi-sid-stub', buildPiStopReasonStub(modeFile));
          return { binOverrides: { pi: stub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-sid-repo' });

          fs.writeFileSync(modeFile, JSON.stringify({ sessionId: null, stopReason: 'stop' }));
          const missingRun = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: 'exit 0 without session event',
            cwd: repo.repoDir,
          });
          assert.equal(missingRun.detail.status, 'failed');
          assert.equal(missingRun.detail.nativeSessionId, null);
          assert.equal(
            getCanonicalEventsFromDetail(missingRun.detail).some(
              (e) => e.type === 'turn_completed',
            ),
            false,
          );
          assert.ok(
            getCanonicalEventsFromDetail(missingRun.detail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'error',
            ),
          );

          fs.writeFileSync(
            modeFile,
            JSON.stringify({ sessionId: '--no-sandbox', stopReason: 'stop' }),
          );
          const dashRun = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: 'exit 0 with dash session id',
            cwd: repo.repoDir,
          });
          assert.equal(dashRun.detail.status, 'failed');
          assert.equal(dashRun.detail.nativeSessionId, null);
          assert.ok(
            getCanonicalEventsFromDetail(dashRun.detail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'error',
            ),
          );
        },
      );
    });

    it('[T2][F19] F19-T2-03: catches untracked and unstaged out-of-scope writes via post-turn Git diff allow_paths guard', async () => {
      let modeFile = '';
      await withPreparedDaemon(
        'f19-diff-untracked',
        (world) => {
          modeFile = path.join(world.rootDir, 'pi-esc-mode.json');
          fs.writeFileSync(modeFile, JSON.stringify({ mode: 'untracked' }));
          const stub = world.writeCliStub('pi-esc-stub', buildPiEscapeWriteStub(modeFile));
          return { binOverrides: { pi: stub } };
        },
        async (daemon, world) => {
          const repo1 = world.createGitRepo({ label: 'f19-esc-untracked' });
          fs.writeFileSync(modeFile, JSON.stringify({ mode: 'untracked' }));
          const run1 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: 'create untracked other/escape.txt',
            cwd: repo1.repoDir,
            allowPaths: ['allowed'],
            trustMode: 'sandbox_smart',
          });
          assert.equal(run1.detail.status, 'failed');
          const fail1 = getCanonicalEventsFromDetail(run1.detail).find(
            (e) => e.type === 'turn_failed',
          );
          assert.ok(fail1 && fail1.reason === 'error');
          assert.match(fail1.message, /allow_paths|other\//i);

          const repo2 = world.createGitRepo({ label: 'f19-esc-tracked' });
          fs.writeFileSync(modeFile, JSON.stringify({ mode: 'tracked' }));
          const run2 = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: 'modify tracked other/protected.txt',
            cwd: repo2.repoDir,
            allowPaths: ['allowed'],
            trustMode: 'sandbox_smart',
          });
          assert.equal(run2.detail.status, 'failed');
          const fail2 = getCanonicalEventsFromDetail(run2.detail).find(
            (e) => e.type === 'turn_failed',
          );
          assert.ok(fail2 && fail2.reason === 'error');
          assert.match(fail2.message, /allow_paths|other\//i);
        },
      );
    });

    it('[T2][F19] F19-T2-04: catches staged & committed out-of-scope escapes via baseline-commit Git diff (git status clean)', async () => {
      let modeFile = '';
      await withPreparedDaemon(
        'f19-diff-committed',
        (world) => {
          modeFile = path.join(world.rootDir, 'pi-commit-esc.json');
          fs.writeFileSync(modeFile, JSON.stringify({ mode: 'committed' }));
          const stub = world.writeCliStub('pi-commit-stub', buildPiEscapeWriteStub(modeFile));
          return { binOverrides: { pi: stub } };
        },
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-commit-repo' });
          const { detail } = await startAndWaitForDriverRun(daemon, {
            adapterId: 'pi',
            prompt: 'commit other/sneaky-committed.txt to bypass git status',
            cwd: repo.repoDir,
            allowPaths: ['allowed'],
            trustMode: 'sandbox_smart',
          });

          assert.equal(
            repo.gitStatusPorcelain(),
            '',
            'Stub committed escape so porcelain status is empty',
          );
          assert.equal(detail.status, 'failed');
          const failEv = getCanonicalEventsFromDetail(detail).find((e) => e.type === 'turn_failed');
          assert.ok(failEv && failEv.reason === 'error');
          assert.match(failEv.message, /allow_paths|other\/sneaky-committed/i);
        },
      );
    });

    it('[T2][F19] F19-T2-05: enforces non-interactive capability boundary (interactiveApproval: false under strict trust)', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f19-strict-cap' });

      const docRes = await daemon.http.getDoctor();
      assert.equal(docRes.status, 200);
      const piCap = docRes.json.adapters.find((a) => a.adapterId === 'pi')?.capabilities;
      assert.equal(piCap?.interactiveApproval, false);

      const startRes = await daemon.http.startDriverRun({
        adapterId: 'pi',
        prompt: '[scenario:happy-tools] strict on non-interactive pi',
        cwd: repo.repoDir,
        trustMode: 'strict',
        readOnly: false,
        allowPaths: ['allowed'],
      });

      if (startRes.status === 202) {
        const detail = await waitForRunTerminal(daemon, startRes.json.runId, { timeoutMs: 10_000 });
        assert.notEqual(detail.status, 'awaiting_permission');
        assert.ok(['failed', 'completed'].includes(detail.status));
      } else {
        assert.equal(
          [400, 422].includes(startRes.status),
          true,
          `Expected 400/422 rejection or clean terminal run, got ${startRes.status}`,
        );
      }

      const badResolve = await daemon.http.resolvePermission('fake-pi-req', {
        decision: 'allow_once',
      });
      assert.equal(badResolve.status, 404);
    });

    it('[T2][F19] F19-T2-06: aborts hung pi turn and reaps setsid SIGTERM-ignoring grandchild cleanly ([scenario:hang], [scenario:orphan-grandchild])', async () => {
      await withPreparedDaemon(
        'f19-abort-orphan',
        () => ({
          supervisorBackend: process.platform === 'linux' ? 'subreaper' : 'process_group',
          ...(process.platform !== 'linux'
            ? {
                env: {
                  FAKE_CLI_SCENARIO: JSON.stringify({ delayMs: 30_000, orphanTtlMs: 30_000 }),
                },
              }
            : {}),
        }),
        async (daemon, world) => {
          const repo = world.createGitRepo({ label: 'f19-abort-repo' });

          // (a) Active mid-turn abort
          const hangStart = await startDriverRunChecked(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:hang] hang pi',
            cwd: repo.repoDir,
          });
          const hangRunning = await waitForRunStatus(daemon, hangStart.runId, 'running', {
            timeoutMs: 8000,
          });
          const hangProc = withOpenDb(daemon, (db) => getProcessRun(db, hangRunning.processRunId));
          assert.ok(hangProc?.pid);
          assert.equal((await daemon.http.abortDriverRun(hangStart.runId)).status, 200);
          const hangDetail = await waitForRunTerminal(daemon, hangStart.runId);
          assert.ok(
            getCanonicalEventsFromDetail(hangDetail).some(
              (e) => e.type === 'turn_failed' && e.reason === 'aborted',
            ),
          );
          await eventually(() => isProcessFullyReaped(hangProc.pid), {
            timeoutMs: 4000,
            message: `Hung pi PID ${hangProc.pid} survived abort`,
          });

          // (b) setsid SIGTERM-ignoring grandchild reaping
          const orphanStart = await startDriverRunChecked(daemon, {
            adapterId: 'pi',
            prompt: '[scenario:orphan-grandchild] pi rogue grandchild',
            cwd: repo.repoDir,
          });
          let supPid = null;
          let gcPids = [];
          await eventually(
            async () => {
              const r = await daemon.http.getDriverRun(orphanStart.runId);
              if (r.status !== 200 || !r.json?.processRunId) return false;
              const pr = withOpenDb(daemon, (db) => getProcessRun(db, r.json.processRunId));
              supPid = pr?.pid ?? null;
              const fromProc = discoverGrandchildPids(daemon.pid, supPid, world.tracker);
              const fromLog = parseGrandchildPidsFromLog(r.json.logPath);
              for (const p of fromLog) world.tracker.trackPid(p, p, 'pi-log-gc');
              const alive = [...new Set([...fromProc, ...fromLog])].filter((p) =>
                isProcessAlive(p),
              );
              if (alive.length > 0) {
                gcPids = alive;
                return true;
              }
              return false;
            },
            {
              timeoutMs: 8000,
              message: 'Expected live setsid grandchild under pi [scenario:orphan-grandchild]',
            },
          );

          await daemon.http.abortDriverRun(orphanStart.runId);
          await waitForRunTerminal(daemon, orphanStart.runId, { timeoutMs: 20_000 });
          for (const pid of [supPid, ...gcPids].filter(Boolean)) {
            await eventually(() => isProcessFullyReaped(pid), {
              timeoutMs: 10_000,
              message: `Pi grandchild/supervised PID ${pid} survived abort`,
            });
          }
          assert.deepEqual(findZombieDescendants(daemon.pid), []);
        },
      );
    });
  });

  describe('[T2][F20] Doctor, Quota & Daemon Driver API Negative & Security Cases', () => {
    it('[T2][F20] F20-T2-01: reports installed: false gracefully across Doctor API and CLI when all 4 CLIs are absent from PATH', async () => {
      let isolatedPath = '';
      await withPreparedDaemon(
        'f20-missing-clis',
        (world) => {
          const isolatedBinDir = path.join(world.rootDir, 'isolated-bin');
          fs.mkdirSync(isolatedBinDir, { recursive: true, mode: 0o700 });
          const gitBin = resolveHostBinary('git');
          const pyBin = resolveHostBinary('python3');
          assert.ok(gitBin, 'Host git binary must exist');
          if (process.platform === 'win32') {
            installCliTrampoline(process.execPath, path.join(isolatedBinDir, 'node.exe'));
            const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
            const sys32 = path.join(sysRoot, 'System32');
            isolatedPath = [
              isolatedBinDir,
              path.dirname(gitBin),
              ...(fs.existsSync(sys32) ? [sys32] : []),
            ].join(path.delimiter);
          } else {
            fs.symlinkSync(process.execPath, path.join(isolatedBinDir, 'node'));
            fs.symlinkSync(gitBin, path.join(isolatedBinDir, 'git'));
            if (pyBin) fs.symlinkSync(pyBin, path.join(isolatedBinDir, 'python3'));
            isolatedPath = isolatedBinDir;
          }
          return {
            useFakeClis: false,
            env: { PATH: isolatedPath },
          };
        },
        async (daemon) => {
          const getRes = await daemon.http.getDoctor();
          assert.equal(getRes.status, 200);
          const scanRes = await daemon.http.scanDoctor({ body: { includeQuota: false } });
          assert.equal(scanRes.status, 200);

          const cliRes = await daemon.runCli(['doctor', '--json'], {
            env: { PATH: isolatedPath },
          });
          assertCleanCliResult(cliRes, { expectedExit: 0 });
          assert.ok(cliRes.json);

          for (const report of [getRes.json, scanRes.json, cliRes.json]) {
            assert.equal(typeof report.ok, 'boolean');
            assert.equal(report.sqliteWal, true);
            assert.equal(report.git.installed, true);
            assert.equal(report.adapters.length, 5);
            for (const id of ['claude-code', 'codex', 'opencode', 'pi', 'antigravity']) {
              const entry = report.adapters.find((a) => a.adapterId === id);
              assert.ok(entry, `Missing adapter ${id} in Doctor report`);
              assert.equal(entry.installed, false);
              assert.equal(entry.executablePath, null);
              assert.equal(entry.version, null);
            }
          }
        },
      );
    });

    it('[T2][F20] F20-T2-02: enforces bounded timeoutMs and reaps hung --version & CodexQuotaClient probe children', async () => {
      let modeFile = '';
      let hungPidLog = '';
      await withPreparedDaemon(
        'f20-probe-timeout',
        (world) => {
          world.seedCliAuth({ codex: { access_token: 'quota-timeout-jwt' } });
          modeFile = path.join(world.rootDir, 'codex-quota-mode.txt');
          hungPidLog = path.join(world.rootDir, 'hung-probe-pids.log');
          fs.writeFileSync(modeFile, 'exit-early\n');
          const hungPi = world.writeCliStub('pi-hung-ver', buildHungVersionPiStub(hungPidLog));
          const faultyCodex = world.writeCliStub(
            'codex-faulty-quota',
            buildFaultyQuotaCodexStub(modeFile, hungPidLog),
          );
          return {
            binOverrides: { pi: hungPi, codex: faultyCodex },
            startupTimeoutMs: 20_000,
          };
        },
        async (daemon) => {
          for (const mode of ['exit-early', 'hang']) {
            fs.writeFileSync(modeFile, `${mode}\n`);
            const started = Date.now();
            const scanRes = await daemon.http.scanDoctor({
              body: { includeQuota: true, timeoutMs: 1500 },
              timeoutMs: 10_000,
            });
            const elapsed = Date.now() - started;
            assert.equal(scanRes.status, 200);
            assert.ok(elapsed < 8000, `Doctor scan (${mode}) took too long: ${elapsed}ms`);

            const piEntry = scanRes.json.adapters.find((a) => a.adapterId === 'pi');
            assert.ok(
              piEntry?.error || piEntry?.installed === false,
              'Expected timeout diagnostic on hung pi probe',
            );

            const codexEntry = scanRes.json.adapters.find((a) => a.adapterId === 'codex');
            assert.equal(
              codexEntry?.installed,
              true,
              `Expected codexEntry.installed === true in ${mode} mode, got ${JSON.stringify(codexEntry)}`,
            );
            assert.ok(
              codexEntry?.quota === undefined || Boolean(codexEntry?.error),
              `Expected codexEntry.quota === undefined or error diagnostic in ${mode} mode, got ${JSON.stringify(codexEntry)}`,
            );
          }

          assert.equal((await daemon.http.getHealth()).status, 200);

          assert.equal(
            fs.existsSync(hungPidLog),
            true,
            `Expected hung probe PID log to exist at ${hungPidLog}`,
          );
          const pids = fs
            .readFileSync(hungPidLog, 'utf8')
            .split('\n')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n > 1);
          assert.ok(
            pids.length >= 2,
            `Expected >= 2 recorded hung/faulty probe PIDs (pi + codex), got ${JSON.stringify(pids)}`,
          );
          for (const p of pids) {
            await eventually(() => isProcessFullyReaped(p), {
              timeoutMs: 4000,
              message: `Hung Doctor/Quota probe PID ${p} was not reaped`,
            });
          }
        },
      );
    });

    it('[T2][F20] F20-T2-03: enforces 404 Not Found and 409 Conflict double-resolve guard on driver-runs & permissions', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-404-409' });

      assert.equal((await daemon.http.getDriverRun('missing-run-id')).status, 404);
      assert.equal((await daemon.http.abortDriverRun('missing-run-id')).status, 404);
      assert.equal(
        (await daemon.http.resolvePermission('missing-req-id', { decision: 'allow_once' })).status,
        404,
      );

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        prompt: '[scenario:permission-hang] double resolve guard',
        cwd: repo.repoDir,
        trustMode: 'strict',
        allowPaths: ['allowed'],
      });
      const { request } = await waitForPendingPermission(daemon, { runId });

      const first = await daemon.http.resolvePermission(request.requestId, {
        decision: 'allow_once',
      });
      assert.equal(first.status, 200);
      assert.equal(first.json.status, 'approved');

      const second = await daemon.http.resolvePermission(request.requestId, { decision: 'deny' });
      assert.equal(second.status, 409);

      const detail = await waitForRunTerminal(daemon, runId);
      assert.equal(detail.status, 'completed');

      const dbRow = withOpenDb(daemon, (db) =>
        db
          .prepare('SELECT status, decision FROM permission_requests WHERE id = ?')
          .get(request.requestId),
      );
      assert.equal(dbRow?.status, 'approved');
      assert.equal(dbRow?.decision, 'allow_once');

      const resolvedEvents = getCanonicalEventsFromDetail(detail).filter(
        (e) => e.type === 'permission_resolved' && e.requestId === request.requestId,
      );
      assert.equal(resolvedEvents.length, 1, 'Must emit exactly 1 permission_resolved event');
    });

    it('[T2][F20] F20-T2-04: rejects invalid POST /api/driver-runs & /api/permissions/:id/resolve payloads with 400 Bad Request', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-400-zod' });
      const runsBefore = withOpenDb(daemon, (db) => queryProcessRuns(db).length);

      const invalidRuns = [
        { adapterId: 'deepseek', prompt: 'hi', cwd: repo.repoDir },
        { adapterId: 'pi', prompt: '   ', cwd: repo.repoDir },
        { adapterId: 'pi', prompt: 'hi', sessionId: '-bad', cwd: repo.repoDir },
        { adapterId: 'pi', prompt: 'hi', allowPaths: ['../escape'], cwd: repo.repoDir },
        { adapterId: 'pi', prompt: 'hi', allowPaths: ['.git/config'], cwd: repo.repoDir },
      ];
      for (const body of invalidRuns) {
        const res = await daemon.http.startDriverRun(body);
        assert.equal(
          res.status,
          400,
          `Expected 400 for ${JSON.stringify(body)}, got ${res.status}: ${res.text}`,
        );
        assert.ok(typeof res.json?.code === 'string' && typeof res.json?.message === 'string');
      }

      const badResolve = await daemon.http.resolvePermission('req-1', {
        decision: 'allow_forever',
      });
      assert.equal(badResolve.status, 400);
      assert.ok(
        typeof badResolve.json?.code === 'string' && typeof badResolve.json?.message === 'string',
      );

      assert.equal(
        withOpenDb(daemon, (db) => queryProcessRuns(db).length),
        runsBefore,
      );
      assert.equal((await daemon.http.getHealth()).status, 200);
    });

    it('[T2][F20] F20-T2-05: enforces dual-token separation (daemon_token vs sessionMcpToken) & Host/Origin 403 across all M5 endpoints', async () => {
      const { daemon, world } = suiteCtl;
      const repo = world.createGitRepo({ label: 'f20-dual-token' });
      const sessionId = 'sess-f20-sec';
      const masterToken = daemon.readToken();

      const { runId } = await startDriverRunChecked(daemon, {
        adapterId: 'claude-code',
        sessionId,
        prompt: '[scenario:hang] hold session token live',
        cwd: repo.repoDir,
        trustMode: 'sandbox_smart',
      });

      try {
        await waitForRunStatus(daemon, runId, ['running', 'starting']);
        const mcpCfg = await eventually(
          () =>
            findSandboxMcpConfig(daemon.stateDir, sessionId, {
              verifyMode: true,
              allowMissing: true,
            }),
          { timeoutMs: 6000 },
        );
        const sessTok = mcpCfg.sessionMcpToken;

        // (a) /mcp without auth -> 401
        assert.equal(
          (
            await daemon.http.mcpRequest(
              'POST',
              { jsonrpc: '2.0', id: 1, method: 'tools/list' },
              { omitAuth: true },
            )
          ).status,
          401,
        );
        // (b) /mcp with master daemon_token -> 401 or 403
        const mcpMaster = await daemon.http.mcpRequest(
          'POST',
          { jsonrpc: '2.0', id: 1, method: 'tools/list' },
          { sessionToken: masterToken },
        );
        assert.equal([401, 403].includes(mcpMaster.status), true);

        // (c) /api/* with sessionMcpToken -> 401
        assert.equal((await daemon.http.getDoctor({ token: sessTok })).status, 401);
        assert.equal(
          (await daemon.http.startDriverRun({ adapterId: 'pi', prompt: 'hi' }, { token: sessTok }))
            .status,
          401,
        );
        assert.equal((await daemon.http.listPermissions({ token: sessTok })).status, 401);

        // (d) Spoofed Host / evil Origin -> 403 across all M5 endpoints
        for (const hdrOpts of [
          { hostHeader: 'attacker.com' },
          { originHeader: 'https://evil.example' },
        ]) {
          assert.equal((await daemon.http.getDoctor(hdrOpts)).status, 403);
          assert.equal(
            (await daemon.http.startDriverRun({ adapterId: 'pi', prompt: 'hi' }, hdrOpts)).status,
            403,
          );
          assert.equal((await daemon.http.listPermissions(hdrOpts)).status, 403);
          assert.equal(
            (
              await daemon.http.mcpRequest(
                'POST',
                { jsonrpc: '2.0', id: 1, method: 'tools/list' },
                { sessionToken: sessTok, ...hdrOpts },
              )
            ).status,
            403,
          );
        }
      } finally {
        await daemon.http.abortDriverRun(runId).catch(() => {});
        await waitForRunTerminal(daemon, runId).catch(() => {});
      }
    });

    it('[T2][F20] F20-T2-06: returns clean non-zero thin CLI exits with zero ExperimentalWarning leakage across M5 error cases', async () => {
      const { daemon, world } = suiteCtl;
      const emptyWorld = createTestWorld({ label: 'f20-empty-cli' });

      try {
        const res1 = await runCli(['doctor', '--json'], {
          stateDir: emptyWorld.stateDir,
          env: { HOME: emptyWorld.fakeHome },
          tracker: emptyWorld.tracker,
        });
        assert.notEqual(res1.exitCode, 0);
        assert.equal(res1.stderr.includes('ExperimentalWarning'), false);

        const res2 = await daemon.runCli(['run', '--adapter', 'invalid-cli', '--prompt', 'hi']);
        assert.notEqual(res2.exitCode, 0);
        assert.equal(res2.stderr.includes('ExperimentalWarning'), false);

        const res3 = await daemon.runCli(['abort', 'no-such-run', '--json']);
        assert.notEqual(res3.exitCode, 0);
        assert.equal(res3.stderr.includes('ExperimentalWarning'), false);

        const res4 = await daemon.runCli([
          'approve',
          'no-such-req',
          '--decision',
          'allow_once',
          '--json',
        ]);
        assert.notEqual(res4.exitCode, 0);
        assert.equal(res4.stderr.includes('ExperimentalWarning'), false);

        const repo = world.createGitRepo({ label: 'f20-cli-exit0err' });
        const res5 = await daemon.runCli([
          'run',
          '--adapter',
          'pi',
          '--prompt',
          '[scenario:exit0-error] fail cli wait',
          '--cwd',
          repo.repoDir,
          '--wait',
          '--json',
        ]);
        assert.notEqual(res5.exitCode, 0);
        assert.equal(res5.stderr.includes('ExperimentalWarning'), false);
      } finally {
        await emptyWorld.cleanup();
      }
    });
  });
});
