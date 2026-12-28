import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  FAKE_BINS,
  assertCleanCliResult,
  assertMode,
  assertMonotonicEnvelopes,
  assertRawLogPointerSlice,
  collectTextDeltas,
  connectBrowserWs,
  createSuiteDaemon,
  createTestWorld,
  discoverGrandchildPids,
  eventually,
  extractCanonicalEvent,
  fakeCliEnv,
  findSandboxMcpConfig,
  findZombieDescendants,
  getCanonicalEventsFromDetail,
  getProcessRun,
  installWin32RogueOrphanClaudeWrapper,
  isProcessAlive,
  isProcessFullyReaped,
  openStateDb,
  parseGrandchildPidsFromLog,
  queryEventsLog,
  runCli,
  seedProcessRun,
  sleep,
  spawnCli,
  spawnInnocentProcess,
  startAndWaitForDriverRun,
  startDaemon,
  startDriverRunChecked,
  trackCliStartedDaemon,
  waitForPendingPermission,
  waitForRunStatus,
  waitForRunTerminal,
  withOpenDb,
  withPreparedDaemon,
  writeTeeWrapperStub,
} from '../harness/index.mjs';

function buildDynamicCodexQuotaStub(quotaFilePath) {
  return `
const fs = require('node:fs');
const readline = require('node:readline');
process.stdin.resume();

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('codex-cli 0.42.0-t316\\n');
  process.exit(0);
}
if (args.includes('app-server')) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch { return; }
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'codex-t316', version: '0.42.0' } } }) + '\\n');
    } else if (msg.method === 'account/rateLimits/read') {
      const st = JSON.parse(fs.readFileSync(${JSON.stringify(quotaFilePath)}, 'utf8'));
      const bucket = {
        primary: { usedPercent: st.usedPercent, windowDurationMins: 300, resetsAt: st.resetsAtUnixSec },
        secondary: null,
        ordinaryUsageAllowed: st.usedPercent < 95,
      };
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { rateLimits: bucket, rateLimitsByLimitId: { codex: bucket } },
      }) + '\\n');
    }
  });
  rl.on('close', () => process.exit(0));
  return;
}
process.exit(0);
`;
}

function buildGiantUtf8ClaudeStub() {
  return `
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('claude 1.0.0-giant\\n');
  process.exit(0);
}
if (args[0] === 'auth' || args.includes('--help') || args.includes('-h')) {
  process.exit(1);
}
function writeLine(str) {
  return new Promise((resolve, reject) => {
    if (process.stdout.write(str)) {
      resolve();
    } else {
      process.stdout.once('drain', resolve);
      process.stdout.once('error', reject);
    }
  });
}
let ran = false;
const run = async () => {
  if (ran) return;
  ran = true;
  const sid = 'claude_giant_utf8_01';
  const emit = (o) => writeLine(JSON.stringify(o) + '\\n');
  await writeLine('*** NON-JSON DIAGNOSTIC BANNER LINE ***\\n');
  await writeLine('{"truncated_garbage": [1, 2\\n');
  await emit({ type: 'system', subtype: 'init', session_id: sid });
  const giantPayload = '🚀测试'.repeat(30000);
  await emit({
    type: 'assistant',
    session_id: sid,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tc_giant_1', name: 'Read', input: { note: giantPayload } }],
    },
  });
  await emit({
    type: 'user',
    session_id: sid,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'tc_giant_1', content: 'after-giant-ok-中文🧪', is_error: false }],
    },
  });
  await emit({
    type: 'assistant',
    session_id: sid,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Completed giant line stream.' }] },
  });
  await emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sid,
    duration_ms: 25,
    usage: { input_tokens: 100, output_tokens: 50 },
    result: 'ok',
  });
  process.stdout.end(() => process.exit(0));
};
process.stdin.resume();
process.stdin.once('data', () => setTimeout(() => { run().catch(() => process.exit(1)); }, 10));
process.stdin.once('end', () => { run().catch(() => process.exit(1)); });
setTimeout(() => { run().catch(() => process.exit(1)); }, 150);
`;
}

describe('[T3] Cross-Feature Combinations: Recovery, Replay, Supervisor & CLI (T3-13..T3-24)', () => {
  const suiteCtl = createSuiteDaemon({ label: 't3-02-rec-replay' });

  before(async () => {
    await suiteCtl.start();
  });

  after(async () => {
    await suiteCtl.stop();
  });

  it('[T3][F7][F10][F11][F16] T3-13: replays gaplessly without duplicates after mid-burst WS disconnect and verifies multi-byte UTF-8 RawLogPointers', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-13-replay' });
    const baselineSeq = await daemon.latestSeqId();

    const { ws: ws1 } = await connectBrowserWs(daemon, { afterSeq: baselineSeq });
    const run1Start = await startDriverRunChecked(daemon, {
      adapterId: 'claude-code',
      prompt: '[scenario:happy-tools] 中文🚀多字节流式工具指针校验🧪',
      cwd: repo.repoDir,
      trustMode: 'full_trust',
    });

    const ws1Events = [];
    for (let i = 0; i < 2; i += 1) {
      const f = await ws1.waitForFrame((m) => m?.type === 'event', 8_000);
      ws1Events.push(f.json.event);
    }
    const cutoffSeq = ws1Events[ws1Events.length - 1].seq_id;
    ws1.destroy();

    const run2Start = await startDriverRunChecked(daemon, {
      adapterId: 'claude-code',
      prompt: '[scenario:happy-tools] concurrent live burst during replay',
      cwd: repo.repoDir,
      trustMode: 'full_trust',
    });

    const { ws: ws2, replay } = await connectBrowserWs(daemon, { afterSeq: cutoffSeq });
    try {
      const [detail1, detail2] = await Promise.all([
        waitForRunTerminal(daemon, run1Start.runId),
        waitForRunTerminal(daemon, run2Start.runId),
      ]);
      assert.equal(detail1.status, 'completed');
      assert.equal(detail2.status, 'completed');

      const latestNow = await daemon.latestSeqId();
      const ws2Events = [...replay.events];
      await eventually(
        async () => {
          while (ws2.frames.length > 0) {
            const f = ws2.frames.shift();
            if (f?.json?.type === 'event' && f.json.event) ws2Events.push(f.json.event);
          }
          const lastSeq = ws2Events.length > 0 ? ws2Events[ws2Events.length - 1].seq_id : cutoffSeq;
          if (lastSeq >= latestNow) return true;
          try {
            const next = await ws2.nextFrame(250);
            if (next?.json?.type === 'event' && next.json.event) ws2Events.push(next.json.event);
          } catch {}
          const updatedLast =
            ws2Events.length > 0 ? ws2Events[ws2Events.length - 1].seq_id : cutoffSeq;
          return updatedLast >= latestNow;
        },
        {
          timeoutMs: 8_000,
          intervalMs: 20,
          message: `ws2 did not catch up to latestSeq=${latestNow}`,
        },
      );

      const combined = [...ws1Events, ...ws2Events].filter((e) => e.seq_id <= latestNow);
      assertMonotonicEnvelopes(combined, { expectedFirstSeq: baselineSeq + 1 });
      const dbEnvs = withOpenDb(daemon, (db) =>
        queryEventsLog(db, { afterSeq: baselineSeq, limit: 2000 }),
      ).filter((e) => e.seq_id <= latestNow);
      assert.deepEqual(
        combined.map((e) => e.seq_id),
        dbEnvs.map((e) => e.seq_id),
      );

      for (const ev of getCanonicalEventsFromDetail(detail1)) {
        if (ev.type === 'tool_call_started' || ev.type === 'tool_call_finished') {
          assertRawLogPointerSlice(ev.rawPointer, `T3-13 UTF-8 ${ev.type}`);
        }
      }
    } finally {
      await ws2.close(1000, 'done');
    }
  });

  it('[T3][F5][F6][F15][F20] T3-14: reaps setsid SIGTERM-ignoring orphan grandchild on abort with terminal process_runs and turn_failed(aborted)', async () => {
    await withPreparedDaemon(
      't3-14-setsid-reap',
      (world) => ({
        supervisorBackend: process.platform === 'linux' ? 'subreaper' : 'process_group',
        ...(process.platform !== 'linux'
          ? { binOverrides: { claude: installWin32RogueOrphanClaudeWrapper(world) } }
          : {}),
      }),
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't3-14-repo' });
        const { runId } = await startDriverRunChecked(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:orphan-grandchild] spawn setsid sigterm-ignoring grandchild',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });

        let procId = null;
        let supervisedPid = null;
        let grandchildPids = [];
        await eventually(
          async () => {
            const res = await daemon.http.getDriverRun(runId);
            if (res.status !== 200 || !res.json?.processRunId) return false;
            procId = res.json.processRunId;
            const pr = withOpenDb(daemon, (db) => getProcessRun(db, procId));
            supervisedPid = pr?.pid ?? null;
            const fromProc = discoverGrandchildPids(daemon.pid, supervisedPid, world.tracker);
            const fromLog = parseGrandchildPidsFromLog(res.json.logPath);
            for (const p of fromLog) world.tracker.trackPid(p, p, 't314-log-gc');
            const alive = [...new Set([...fromProc, ...fromLog])].filter((p) => isProcessAlive(p));
            if (alive.length > 0) {
              grandchildPids = alive;
              return true;
            }
            return false;
          },
          { timeoutMs: 8000, message: 'Expected live setsid grandchild under T3-14' },
        );

        const abortRes = await daemon.http.abortDriverRun(runId);
        assert.equal(abortRes.status, 200);
        assert.equal(abortRes.json.aborted, true);

        const detail = await waitForRunTerminal(daemon, runId, { timeoutMs: 20_000 });
        assert.ok(
          getCanonicalEventsFromDetail(detail).some(
            (e) => e.type === 'turn_failed' && e.reason === 'aborted',
          ),
        );

        for (const pid of [supervisedPid, ...grandchildPids].filter(Boolean)) {
          await eventually(() => isProcessFullyReaped(pid), {
            timeoutMs: 10_000,
            message: `PID ${pid} was not reaped in T3-14`,
          });
        }
        assert.deepEqual(findZombieDescendants(daemon.pid), []);

        const procAfter = withOpenDb(daemon, (db) => getProcessRun(db, procId));
        assert.equal(procAfter.stop_requested, 1);
        assert.equal(procAfter.status, 'stopped');
        assert.ok(procAfter.finished_at);
      },
    );
  });

  it('[T3][F13][F14][F16][F17] T3-15: preserves sandbox across rate_limited failure and recovers via resumeNativeSessionId on claude-code & codex', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-15-rl-resume' });

    for (const adapterId of ['claude-code', 'codex']) {
      const sessionId = `sess-t315-${adapterId}`;
      const turn1 = await startAndWaitForDriverRun(daemon, {
        adapterId,
        sessionId,
        prompt: '[scenario:resume-memory] seed context MEM-77',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn1.detail.status, 'completed');
      const nativeId = turn1.detail.nativeSessionId;
      assert.ok(nativeId);

      const turn2 = await startAndWaitForDriverRun(daemon, {
        adapterId,
        sessionId,
        resumeNativeSessionId: nativeId,
        prompt: '[scenario:rate-limit] hit 429',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn2.detail.status, 'failed');
      const failEv = getCanonicalEventsFromDetail(turn2.detail).find(
        (e) => e.type === 'turn_failed',
      );
      assert.ok(failEv && failEv.reason === 'rate_limited');
      assertMode(path.join(daemon.stateDir, 'sessions', sessionId), 0o700);

      const turn3 = await startAndWaitForDriverRun(daemon, {
        adapterId,
        sessionId,
        resumeNativeSessionId: nativeId,
        prompt: '[scenario:resume-memory] verify MEM-77 preserved',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(turn3.detail.status, 'completed');
      assert.equal(
        collectTextDeltas(getCanonicalEventsFromDetail(turn3.detail)).includes('MEM-77'),
        true,
        `${adapterId} Turn 3 must recall MEM-77 after rate limit`,
      );
    }
    repo.assertZeroGitPollution('T3-15 rate-limit resume');
  });

  it('[T3][F4][F15][F17][F20] T3-16: combines Doctor overrides, missing host CLI, and dynamic Codex quota admission transitions (75% -> 96% blocked)', async () => {
    let quotaFile = '';
    await withPreparedDaemon(
      't3-16-doctor-quota',
      (world) => {
        world.seedCliAuth({
          claude: { claudeAiOauth: { accessToken: 't316-claude' } },
          codex: { access_token: 't316-codex' },
        });
        quotaFile = path.join(world.rootDir, 't316-quota.json');
        fs.writeFileSync(
          quotaFile,
          JSON.stringify({
            usedPercent: 75,
            resetsAtUnixSec: Math.floor((Date.now() + 2 * 3600_000) / 1000),
          }),
        );
        const codexStub = world.writeCliStub('codex-t316', buildDynamicCodexQuotaStub(quotaFile));
        return {
          binOverrides: {
            claude: FAKE_BINS.claude,
            codex: codexStub,
            opencode: '/nonexistent/missing-opencode-cli',
            pi: FAKE_BINS.pi,
          },
        };
      },
      async (daemon) => {
        const scan1 = await daemon.http.scanDoctor({
          body: { includeQuota: true, timeoutMs: 5000 },
        });
        assert.equal(scan1.status, 200);
        const byId1 = Object.fromEntries(scan1.json.adapters.map((a) => [a.adapterId, a]));
        assert.equal(byId1.opencode.installed, false);
        assert.equal(byId1.opencode.executablePath, null);
        assert.equal(byId1['claude-code'].installed, true);
        assert.equal(byId1['claude-code'].executablePath, FAKE_BINS.claude);
        assert.equal(byId1['claude-code'].authStatus, 'authenticated');
        assert.equal(byId1.pi.installed, true);
        assert.ok(byId1.pi.availableModels.length >= 1);
        assert.equal(byId1.codex.installed, true);
        assert.equal(byId1.codex.quota?.primary?.usedPercent, 75);
        assert.equal(byId1.codex.quota?.blocked, false);
        assert.equal(byId1.codex.quota?.recommendedMaxParallel, 2);

        fs.writeFileSync(
          quotaFile,
          JSON.stringify({
            usedPercent: 96,
            resetsAtUnixSec: Math.floor((Date.now() + 2 * 3600_000) / 1000),
          }),
        );
        const scan2 = await daemon.http.scanDoctor({
          body: { includeQuota: true, timeoutMs: 5000 },
        });
        assert.equal(scan2.status, 200);
        const codex2 = scan2.json.adapters.find((a) => a.adapterId === 'codex');
        assert.equal(codex2?.quota?.primary?.usedPercent, 96);
        assert.equal(codex2?.quota?.blocked, true);
        assert.equal(codex2?.quota?.recommendedMaxParallel, 0);
      },
    );
  });

  it('[T3][F9][F11][F12][F20] T3-17: drives daemon start|status|stop, doctor, run --wait, events watch, approve, and abort strictly via Thin CLI', async () => {
    const world = createTestWorld({ label: 't3-17-thin-cli' });
    const repo = world.createGitRepo({ label: 't3-17-repo' });
    const cliEnv = {
      ...fakeCliEnv(world.fakeHome),
      AGENT_DELEGATE_PI_ALLOW_LEGACY_WRITABLE: '1',
    };
    let watcher = null;

    try {
      const startRes = await runCli(['daemon', 'start', '--port', '0', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(startRes, { expectedExit: 0 });
      const bgPid = trackCliStartedDaemon(world, world.stateDir, startRes.json);

      const statusRes = await runCli(['daemon', 'status', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(statusRes, { expectedExit: 0 });
      assert.equal(statusRes.json?.running, true);

      const healthRes = await runCli(['health', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(healthRes, { expectedExit: 0 });
      assert.equal(healthRes.json?.ok, true);

      const docRes = await runCli(['doctor', '--refresh', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(docRes, { expectedExit: 0 });
      assert.equal(Array.isArray(docRes.json?.adapters), true);

      watcher = spawnCli(['events', 'watch', '--after-seq', '0', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });

      const waitRun = await runCli(
        [
          'run',
          '--adapter',
          'claude-code',
          '--prompt',
          '[scenario:happy-chat] hello cli',
          '--cwd',
          repo.repoDir,
          '--wait',
          '--json',
        ],
        { stateDir: world.stateDir, env: cliEnv, tracker: world.tracker },
      );
      assertCleanCliResult(waitRun, { expectedExit: 0 });
      assert.equal(waitRun.json?.status, 'completed');

      const permRun = await runCli(
        [
          'run',
          '--adapter',
          'claude-code',
          '--prompt',
          '[scenario:permission-hang] approve via cli',
          '--cwd',
          repo.repoDir,
          '--trust-mode',
          'strict',
          '--json',
        ],
        { stateDir: world.stateDir, env: cliEnv, tracker: world.tracker },
      );
      assertCleanCliResult(permRun, { expectedExit: 0 });
      const permRunId = permRun.json?.runId;
      assert.ok(permRunId);

      const permLine = await watcher.waitForLine((line) => {
        try {
          const parsed = JSON.parse(line);
          const ex = extractCanonicalEvent(parsed);
          return ex?.runId === permRunId && ex?.canonicalType === 'permission_requested';
        } catch {
          return false;
        }
      }, 10_000);
      const reqId = extractCanonicalEvent(JSON.parse(permLine)).event.requestId;
      assert.ok(reqId);

      const approveRes = await runCli(['approve', reqId, '--decision', 'allow_once', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(approveRes, { expectedExit: 0 });
      await watcher.waitForLine((line) => {
        try {
          const ex = extractCanonicalEvent(JSON.parse(line));
          return ex?.runId === permRunId && ex?.canonicalType === 'turn_completed';
        } catch {
          return false;
        }
      }, 10_000);

      const hangRun = await runCli(
        [
          'run',
          '--adapter',
          'pi',
          '--prompt',
          '[scenario:hang] abort via cli',
          '--cwd',
          repo.repoDir,
          '--json',
        ],
        { stateDir: world.stateDir, env: cliEnv, tracker: world.tracker },
      );
      assertCleanCliResult(hangRun, { expectedExit: 0 });
      const hangRunId = hangRun.json?.runId;
      const abortRes = await runCli(['abort', hangRunId, '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(abortRes, { expectedExit: 0 });
      await watcher.waitForLine((line) => {
        try {
          const ex = extractCanonicalEvent(JSON.parse(line));
          return (
            ex?.runId === hangRunId &&
            ex?.canonicalType === 'turn_failed' &&
            ex?.event?.reason === 'aborted'
          );
        } catch {
          return false;
        }
      }, 10_000);

      assert.equal(watcher.getStderr(), '');
      watcher.kill('SIGTERM');
      await watcher.waitForExit(4000);
      watcher = null;

      const stopRes = await runCli(['daemon', 'stop', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(stopRes, { expectedExit: 0 });
      await eventually(() => isProcessFullyReaped(bgPid), {
        timeoutMs: 5000,
        message: `Background daemon PID ${bgPid} did not exit after daemon stop`,
      });

      const statusAfter = await runCli(['daemon', 'status', '--json'], {
        stateDir: world.stateDir,
        env: cliEnv,
        tracker: world.tracker,
      });
      assertCleanCliResult(statusAfter, { expectedExit: 0 });
      assert.equal(statusAfter.json?.running, false);
    } finally {
      if (watcher) {
        watcher.kill('SIGKILL');
      }
      await world.cleanup();
    }
  });

  it('[T3][F5][F6][F8][F11][F20] T3-18: self-heals stale process_runs after SIGKILL crash without signaling recycled innocent PID', async () => {
    const world = createTestWorld({ label: 't3-18-sigkill' });
    const repo = world.createGitRepo({ label: 't3-18-repo' });
    let daemon1 = null;
    let daemon2 = null;

    try {
      daemon1 = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
      });
      const innocent = await spawnInnocentProcess({
        tempDir: world.rootDir,
        tracker: world.tracker,
      });

      const { runId } = await startDriverRunChecked(daemon1, {
        adapterId: 'pi',
        prompt: '[scenario:hang] interrupted by daemon sigkill',
        cwd: repo.repoDir,
      });
      const running = await waitForRunStatus(daemon1, runId, 'running', { timeoutMs: 8000 });
      const hangProc = withOpenDb(daemon1, (db) => getProcessRun(db, running.processRunId));
      assert.ok(hangProc?.pid);
      world.tracker.trackPid(hangProc.pid, hangProc.pgid ?? hangProc.pid, 't318-hang');

      await daemon1.kill9();
      daemon1 = null;
      await world.tracker.killProcessTree(hangProc.pid, {
        pgid: hangProc.pgid ?? hangProc.pid,
        graceMs: 150,
      });

      const recycledRowId = 'pr-recycled-innocent-t318';
      const db = openStateDb(world.stateDir, { readOnly: false, tracker: world.tracker });
      try {
        seedProcessRun(db, {
          id: recycledRowId,
          status: 'running',
          pid: innocent.pid,
          pgid: innocent.pgid,
          boot_id: innocent.bootId,
          process_start_ticks: '1',
        });
      } finally {
        db.close();
      }

      daemon2 = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
      });

      assert.equal(innocent.isAlive(), true, 'Recycled innocent process must stay alive!');
      assert.equal(
        innocent.wasSignaled(),
        false,
        'Recycled innocent process must NEVER be signaled!',
      );

      const [reconciledHang, reconciledInnocent] = withOpenDb(daemon2, (roDb) => [
        getProcessRun(roDb, running.processRunId),
        getProcessRun(roDb, recycledRowId),
      ]);
      assert.ok(['failed', 'stopped'].includes(reconciledHang?.status));
      assert.ok(reconciledHang?.finished_at);
      assert.ok(['failed', 'stopped'].includes(reconciledInnocent?.status));
      assert.ok(reconciledInnocent?.finished_at);

      const postBootEvents = withOpenDb(daemon2, (roDb) =>
        queryEventsLog(roDb, { afterSeq: 0, limit: 500 }),
      );
      assert.ok(
        postBootEvents.some((e) => /reconcil|failed|stopped/i.test(e.event_type)),
        'Expected reconciliation event persisted to events_log',
      );

      const freshRun = await startAndWaitForDriverRun(daemon2, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] post-crash run',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(freshRun.detail.status, 'completed');
      await innocent.stop();
    } finally {
      if (daemon1) await daemon1.stop().catch(() => {});
      if (daemon2) await daemon2.stop().catch(() => {});
      await world.cleanup();
    }
  });

  it('[T3][F11][F12][F17][F18] T3-19: exercises codex exec --json & opencode run --format json fallbacks with paginated CLI events watch --replay-only', async () => {
    await withPreparedDaemon(
      't3-19-fallbacks-cli',
      (world) => {
        const codexTrace = path.join(world.rootDir, 't319-codex.jsonl');
        const ocTrace = path.join(world.rootDir, 't319-oc.jsonl');
        return {
          binOverrides: {
            codex: writeTeeWrapperStub(world, {
              name: 'codex-fb-t319',
              targetBin: FAKE_BINS.codex,
              tracePath: codexTrace,
              rejectSubcommands: ['app-server'],
            }),
            opencode: writeTeeWrapperStub(world, {
              name: 'oc-fb-t319',
              targetBin: FAKE_BINS.opencode,
              tracePath: ocTrace,
              rejectSubcommands: ['serve'],
            }),
          },
        };
      },
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't3-19-repo' });
        const c1 = await startAndWaitForDriverRun(daemon, {
          adapterId: 'codex',
          sessionId: 'sess-t319-codex',
          prompt: '[scenario:happy-chat] codex exec turn 1',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(c1.detail.status, 'completed');

        const c2 = await startAndWaitForDriverRun(daemon, {
          adapterId: 'codex',
          sessionId: 'sess-t319-codex',
          resumeNativeSessionId: c1.detail.nativeSessionId,
          prompt: '[scenario:happy-chat] codex exec turn 2',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(c2.detail.status, 'completed');

        const oc1 = await startAndWaitForDriverRun(daemon, {
          adapterId: 'opencode',
          prompt: '[scenario:happy-chat] opencode run fallback',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(oc1.detail.status, 'completed');

        const page1 = await daemon.runCli([
          'events',
          'watch',
          '--after-seq',
          '0',
          '--replay-only',
          '--limit',
          '4',
          '--json',
        ]);
        assertCleanCliResult(page1, { expectedExit: 0 });
        assert.equal(page1.ndjson.length, 4);
        assertMonotonicEnvelopes(page1.ndjson, { expectedFirstSeq: 1 });

        const page1Last = page1.ndjson[page1.ndjson.length - 1].seq_id;
        const page2 = await daemon.runCli([
          'events',
          'watch',
          '--after-seq',
          String(page1Last),
          '--replay-only',
          '--json',
        ]);
        assertCleanCliResult(page2, { expectedExit: 0 });
        assert.ok(page2.ndjson.length >= 1);
        assertMonotonicEnvelopes([...page1.ndjson, ...page2.ndjson], { expectedFirstSeq: 1 });
      },
    );
  });

  it('[T3][F7][F15][F16][F18] T3-20: streams malformed JSONL + >256 KiB multi-byte UTF-8 lines with zero RawLogPointer byte-offset drift', async () => {
    await withPreparedDaemon(
      't3-20-giant-utf8',
      (world) => {
        const giantClaude = world.writeCliStub('claude-giant-utf8', buildGiantUtf8ClaudeStub());
        const ocTrace = path.join(world.rootDir, 'oc-t320.jsonl');
        const ocFb = writeTeeWrapperStub(world, {
          name: 'oc-fb-t320',
          targetBin: FAKE_BINS.opencode,
          tracePath: ocTrace,
          rejectSubcommands: ['serve'],
        });
        return { binOverrides: { claude: giantClaude, opencode: ocFb } };
      },
      async (daemon, world) => {
        const repo = world.createGitRepo({ label: 't3-20-repo' });
        const claudeRun = await startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: 'stream giant utf8 tool call',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(claudeRun.detail.status, 'completed');

        const events = getCanonicalEventsFromDetail(claudeRun.detail);
        const giantStart = events.find(
          (e) => e.type === 'tool_call_started' && e.toolCallId === 'tc_giant_1',
        );
        const giantEnd = events.find(
          (e) => e.type === 'tool_call_finished' && e.toolCallId === 'tc_giant_1',
        );
        assert.ok(
          giantStart && giantEnd,
          'Expected giant tool_call_started and subsequent tool_call_finished',
        );
        assert.ok(
          giantStart.rawPointer.byteLength > 256 * 1024,
          `Expected >256 KiB slice, got ${giantStart.rawPointer.byteLength}`,
        );

        const slicedStart = assertRawLogPointerSlice(
          giantStart.rawPointer,
          'T3-20 giant >256KiB slice',
        );
        assert.ok(slicedStart.text.includes('🚀测试'));
        const slicedEnd = assertRawLogPointerSlice(giantEnd.rawPointer, 'T3-20 post-giant slice');
        assert.ok(slicedEnd.text.includes('after-giant-ok-中文🧪'));

        const ocMalformed = await startAndWaitForDriverRun(daemon, {
          adapterId: 'opencode',
          prompt: '[scenario:malformed-jsonl] opencode noisy stream',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        });
        assert.equal(ocMalformed.detail.status, 'completed');
        assert.equal((await daemon.http.getHealth()).status, 200);
      },
    );
  });

  it('[T3][F10][F11][F16] T3-21: isolates fast WS subscriber from paused slow consumer and recovers gaplessly via after_seq', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-21-backpressure' });
    const seqBefore = await daemon.latestSeqId();

    const { ws: wsFast } = await connectBrowserWs(daemon, { afterSeq: seqBefore });
    const { ws: wsSlow } = await connectBrowserWs(daemon, { afterSeq: seqBefore });

    try {
      wsSlow.pauseSocket();

      const burstRuns = await Promise.all([
        startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] burst 1',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        }),
        startAndWaitForDriverRun(daemon, {
          adapterId: 'claude-code',
          prompt: '[scenario:happy-tools] burst 2',
          cwd: repo.repoDir,
          trustMode: 'full_trust',
        }),
      ]);
      for (const r of burstRuns) assert.equal(r.detail.status, 'completed');

      const headSeq = await daemon.latestSeqId();
      const fastEnvs = [];
      await eventually(
        async () => {
          while (wsFast.frames.length > 0) {
            const f = wsFast.frames.shift();
            if (f?.json?.type === 'event' && f.json.event) fastEnvs.push(f.json.event);
          }
          if (fastEnvs.length > 0 && fastEnvs[fastEnvs.length - 1].seq_id >= headSeq) return true;
          try {
            const next = await wsFast.nextFrame(250);
            if (next?.json?.type === 'event' && next.json.event) fastEnvs.push(next.json.event);
          } catch {}
          return fastEnvs.length > 0 && fastEnvs[fastEnvs.length - 1].seq_id >= headSeq;
        },
        {
          timeoutMs: 8000,
          intervalMs: 20,
          message: 'Fast WS subscriber was head-of-line blocked by slow consumer',
        },
      );
      assertMonotonicEnvelopes(fastEnvs, { expectedFirstSeq: seqBefore + 1 });
      assert.equal((await daemon.http.getHealth()).status, 200);

      wsSlow.resumeSocket();
      await sleep(250);

      const slowEnvs = [];
      while (wsSlow.frames.length > 0) {
        const f = wsSlow.frames.shift();
        if (f?.json?.type === 'event' && f.json.event) slowEnvs.push(f.json.event);
      }
      if (!wsSlow.isClosed()) {
        await eventually(
          async () => {
            while (wsSlow.frames.length > 0) {
              const f = wsSlow.frames.shift();
              if (f?.json?.type === 'event' && f.json.event) slowEnvs.push(f.json.event);
            }
            if (wsSlow.isClosed()) return true;
            if (slowEnvs.length > 0 && slowEnvs[slowEnvs.length - 1].seq_id >= headSeq) return true;
            try {
              const next = await wsSlow.nextFrame(200);
              if (next?.json?.type === 'event' && next.json.event) slowEnvs.push(next.json.event);
            } catch {}
            return (
              wsSlow.isClosed() ||
              (slowEnvs.length > 0 && slowEnvs[slowEnvs.length - 1].seq_id >= headSeq)
            );
          },
          { timeoutMs: 5000, intervalMs: 25 },
        );
      }

      const lastSlowSeq = slowEnvs.length > 0 ? slowEnvs[slowEnvs.length - 1].seq_id : seqBefore;
      if (lastSlowSeq < headSeq) {
        const { ws: wsSlow2, replay } = await connectBrowserWs(daemon, { afterSeq: lastSlowSeq });
        try {
          const recovered = [...slowEnvs, ...replay.events].filter((e) => e.seq_id <= headSeq);
          assertMonotonicEnvelopes(recovered, { expectedFirstSeq: seqBefore + 1 });
          assert.equal(recovered[recovered.length - 1].seq_id, headSeq);
        } finally {
          await wsSlow2.close(1000, 'done');
        }
      } else {
        assertMonotonicEnvelopes(
          slowEnvs.filter((e) => e.seq_id <= headSeq),
          { expectedFirstSeq: seqBefore + 1 },
        );
      }
    } finally {
      await wsFast.close(1000, 'done');
      await wsSlow.close(1000, 'done');
    }
  });

  it('[T3][F9][F10][F14][F20] T3-22: blocks DNS rebinding, cross-origin CSRF, and unauthenticated WS frames across active M5 endpoints without mutating state', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-22-perimeter' });
    const sessionId = 'sess-t322-sec';

    const { runId } = await startDriverRunChecked(daemon, {
      adapterId: 'claude-code',
      sessionId,
      prompt: '[scenario:permission-hang] protect active approval',
      cwd: repo.repoDir,
      trustMode: 'strict',
      allowPaths: ['allowed'],
    });

    try {
      const { request } = await waitForPendingPermission(daemon, { runId });
      const mcpCfg = findSandboxMcpConfig(daemon.stateDir, sessionId, { verifyMode: true });

      for (const badHdrs of [
        { hostHeader: 'evil.rebind.test' },
        { originHeader: 'https://evil.csrf.test' },
      ]) {
        assert.equal(
          (await daemon.http.startDriverRun({ adapterId: 'pi', prompt: 'hi' }, badHdrs)).status,
          403,
        );
        assert.equal((await daemon.http.abortDriverRun(runId, {}, badHdrs)).status, 403);
        assert.equal(
          (
            await daemon.http.resolvePermission(
              request.requestId,
              { decision: 'allow_once' },
              badHdrs,
            )
          ).status,
          403,
        );
        assert.equal((await daemon.http.scanDoctor(badHdrs)).status, 403);
        assert.equal(
          (
            await daemon.http.mcpRequest(
              'POST',
              { jsonrpc: '2.0', id: 1, method: 'tools/list' },
              { sessionToken: mcpCfg.sessionMcpToken, ...badHdrs },
            )
          ).status,
          403,
        );
        const wsBlocked = await daemon.connectWs(badHdrs);
        assert.equal(wsBlocked.upgraded, false);
        assert.equal(wsBlocked.status, 403);
      }

      const wsUnauth = await daemon.connectWs({ omitAuth: true });
      assert.equal(wsUnauth.upgraded, true);
      wsUnauth.sendJson({ type: 'subscribe', after_seq: 0 });
      const closeInfo = await wsUnauth.waitForClose(3000);
      assert.equal(closeInfo.code, 1008);

      // Confirm zero state mutation occurred
      const stillPending = await daemon.http.listPermissions({ status: 'pending', runId });
      assert.equal(
        stillPending.json.requests.some((r) => r.requestId === request.requestId),
        true,
      );

      // Legitimate same-origin resolve succeeds
      const legit = await daemon.http.resolvePermission(
        request.requestId,
        { decision: 'allow_once' },
        { originHeader: `http://127.0.0.1:${daemon.port}` },
      );
      assert.equal(legit.status, 200);
      assert.equal((await waitForRunTerminal(daemon, runId)).status, 'completed');
    } finally {
      await daemon.http.abortDriverRun(runId).catch(() => {});
    }
  });

  it('[T3][F4][F5][F11][F16][F20] T3-23: preserves daemon_token and monotonic AUTOINCREMENT seq_id continuity across graceful restart', async () => {
    const world = createTestWorld({ label: 't3-23-restart' });
    const repo = world.createGitRepo({ label: 't3-23-repo' });
    let daemon1 = null;
    let daemon2 = null;

    try {
      daemon1 = await startDaemon({
        stateDir: world.stateDir,
        fakeHome: world.fakeHome,
        tracker: world.tracker,
      });
      const token1 = daemon1.readToken();
      const run1 = await startAndWaitForDriverRun(daemon1, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-tools] before restart',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(run1.detail.status, 'completed');
      const seqAfter1 = await daemon1.latestSeqId();
      assert.ok(seqAfter1 >= 3);

      daemon2 = await daemon1.restart();
      daemon1 = null;
      assert.equal(daemon2.readToken(), token1);
      assertMode(path.join(daemon2.stateDir, 'daemon_token'), 0o600);

      const run2 = await startAndWaitForDriverRun(daemon2, {
        adapterId: 'claude-code',
        prompt: '[scenario:happy-chat] after restart',
        cwd: repo.repoDir,
        trustMode: 'full_trust',
      });
      assert.equal(run2.detail.status, 'completed');
      const seqAfter2 = await daemon2.latestSeqId();
      assert.ok(
        seqAfter2 > seqAfter1,
        `Expected seqAfter2 (${seqAfter2}) > seqAfter1 (${seqAfter1})`,
      );

      const { ws, replay } = await connectBrowserWs(daemon2, { afterSeq: 0 });
      try {
        assertMonotonicEnvelopes(replay.events, { expectedFirstSeq: 1 });
        assert.equal(replay.events[replay.events.length - 1].seq_id, seqAfter2);
        assert.ok(replay.events.some((e) => e.run_id === run1.runId));
        assert.ok(replay.events.some((e) => e.run_id === run2.runId));
      } finally {
        await ws.close(1000, 'done');
      }
    } finally {
      if (daemon1) await daemon1.stop().catch(() => {});
      if (daemon2) await daemon2.stop().catch(() => {});
      await world.cleanup();
    }
  });

  it('[T3][F6][F7][F14][F16][F20] T3-24: enforces per-run timeoutMs deadline, reaps process tree, updates process_runs & preserves 0600 stderr.log', async () => {
    const { daemon, world } = suiteCtl;
    const repo = world.createGitRepo({ label: 't3-24-timeout' });

    const startedAt = Date.now();
    const { runId } = await startDriverRunChecked(daemon, {
      adapterId: 'claude-code',
      prompt: '[scenario:hang] timeout deadline test',
      cwd: repo.repoDir,
      timeoutMs: 650,
    });

    const detail = await waitForRunTerminal(daemon, runId, { timeoutMs: 8_000 });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 6000, `Expected timeoutMs=650 run to terminate quickly, took ${elapsed}ms`);
    assert.ok(
      ['timed_out', 'failed', 'aborted'].includes(detail.status),
      `Unexpected status: ${detail.status}`,
    );
    assert.ok(getCanonicalEventsFromDetail(detail).some((e) => e.type === 'turn_failed'));

    const procRow = withOpenDb(daemon, (db) => getProcessRun(db, detail.processRunId));
    assert.ok(procRow);
    assert.ok(['timed_out', 'stopped', 'failed'].includes(procRow.status));
    assert.ok(procRow.finished_at);
    if (procRow.pid) {
      await eventually(() => isProcessFullyReaped(procRow.pid), {
        timeoutMs: 4000,
        message: `Timed-out run PID ${procRow.pid} was not reaped`,
      });
    }

    assert.ok(detail.stderrPath && fs.existsSync(detail.stderrPath));
    assertMode(detail.stderrPath, 0o600, 'T3-24 stderr.log');
  });
});
